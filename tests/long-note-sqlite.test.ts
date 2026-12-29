import { beforeEach, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db, Store, useStore } from '../src/store';
import { controlMemory, correctMemory, acceptExternalNoteEdit, commitMemory, memoryRevisions } from '../src/memory-commit';
import { compareLegacyLongNotes, selectedLongNoteBackend, publishLongNote } from '../src/wake/long-note-sqlite';
import { ensureMemory, longNote, longNotes, remember, setLongNoteBackend, deferMemoryEffects } from '../src/wake/memory';
import { previewForget, permanentForget } from '../src/governance/forget';
import { sessionReadProblem } from '../src/governance/read-ledger';
import { createTask } from '../src/engine/create';

const actor={device:'local',scope:'full' as const};
let root:string,path:string,old:string|undefined,task:string;
const pathOf=(id:string)=>join(root,'long','notes',id+'.md');
const entries=()=>db().db.query('SELECT id,version,receipt FROM long_note_revision ORDER BY version').all();
const save=(text:string,sourceRef='row:1')=>remember(task,{key:'memo',text,scope:'long',origin:'person',visibility:'global',sourceRef});
function restart(){db().close();useStore(new Store(path));}
beforeEach(()=>{
  old=process.env.VICBOT_MEMORY_DIR;
  root=mkdtempSync(join(tmpdir(),'vic-note-switch-'));path=join(root,'db');
  process.env.VICBOT_MEMORY_DIR=root;useStore(new Store(path));ensureMemory();
  task=createTask({goal:'Review entries',route:'explore',role:'chat',effort:'quick',cwd:root,meta:{actorScope:'full',actorDevice:'local'}}).id;
});
afterEach(()=>{db().close();if(old===undefined)delete process.env.VICBOT_MEMORY_DIR;else process.env.VICBOT_MEMORY_DIR=old;rmSync(root,{recursive:true,force:true});});

test('import and rollback keep the same id and version, even across a restart',()=>{
  const file=save('original');const raw=readFileSync(file,'utf8');
  expect(selectedLongNoteBackend(root)).toBe('files');setLongNoteBackend('sqlite');
  expect(compareLegacyLongNotes(root).equal).toBeTrue();expect(readFileSync(file,'utf8')).toBe(raw);
  const base=longNote('memo')!;
  expect(publishLongNote({...base,text:'changed'},1,root,'edit:1')).toMatchObject({ok:true,version:2,replayed:false});
  expect(publishLongNote({...base,text:'changed'},1,root,'edit:1')).toMatchObject({ok:true,version:2,replayed:true});
  expect(publishLongNote({...base,text:'different'},1,root,'edit:1').ok).toBeFalse();
  expect(publishLongNote({...base,text:'stale'},1,root,'edit:2').ok).toBeFalse();
  expect(entries()).toHaveLength(2);restart();expect(longNote('memo')?.text).toBe('changed');
  expect(sessionReadProblem({kind:'note',id:'memo',version:'1'})).toBeTruthy();
  expect(compareLegacyLongNotes(root).equal).toBeFalse();setLongNoteBackend('files');
  expect(longNote('memo')).toMatchObject({version:2,text:'changed'});expect(compareLegacyLongNotes(root).equal).toBeTrue();
  expect(()=>publishLongNote(base,2,root)).toThrow('Inactive');setLongNoteBackend('sqlite');expect(entries()).toHaveLength(2);
});

test('intake rollback removes the note, revision, receipt and ledger, accepted operation survives once',()=>{
  setLongNoteBackend('sqlite');
  const write=()=>commitMemory(task,[{key:'memo',text:'approved',scope:'long',visibility:'global'}],actor,{requireDone:false,origin:'person',sourceRef:'row:1'});
  expect(()=>deferMemoryEffects(()=>db().tx(()=>{write();expect(longNote('memo')).toBeTruthy();throw Error('cancel intake');}))).toThrow('cancel intake');
  restart();expect(entries()).toHaveLength(0);expect(longNotes()).toHaveLength(0);
  expect(db().db.query("SELECT 1 FROM ledger WHERE action='memory.commit'").get()).toBeNull();
  expect(write()).toHaveLength(1);restart();expect(longNote('memo')?.text).toBe('approved');
  expect(save('approved')).toBe(pathOf('memo'));expect(entries()).toHaveLength(1);
  expect(()=>save('conflict')).toThrow('conflict');expect(entries()).toHaveLength(1);
});

test('manual body edits require an exact base and a full operator, unresolved conflicts block rollback',()=>{
  const file=save('original');setLongNoteBackend('sqlite');
  const raw=readFileSync(file,'utf8');writeFileSync(file,raw.replace('original','external'));
  expect(()=>setLongNoteBackend('files')).toThrow('conflict');expect(()=>correctMemory('memo','stale overwrite',actor)).toThrow('conflict');
  expect(()=>acceptExternalNoteEdit('memo',1,{device:'guest',scope:'standard'})).toThrow();
  expect(()=>acceptExternalNoteEdit('memo',2,actor)).toThrow();expect(longNote('memo')?.text).toBe('original');
  acceptExternalNoteEdit('memo',1,actor);restart();expect(longNote('memo')).toMatchObject({text:'external',version:2});
  controlMemory('memo',{recall:false},actor);expect(longNote('memo')?.recall).toBeFalse();
  expect(memoryRevisions('memo').map(r=>r.action)).toContain('correct');
  setLongNoteBackend('files');expect(longNote('memo')?.recall).toBeFalse();
});

test('unbound files, symbolic links and pending effects cannot become authoritative by accident',()=>{
  const file=save('legacy');writeFileSync(pathOf('foreign'),'unscoped');
  expect(()=>setLongNoteBackend('sqlite')).toThrow();expect(entries()).toHaveLength(0);
  rmSync(pathOf('foreign'));symlinkSync(file,pathOf('foreign'));expect(()=>setLongNoteBackend('sqlite')).toThrow();
  expect(longNote('foreign')).toBeNull();rmSync(pathOf('foreign'));
  db().putMemoryEffect({id:'fx_wait',kind:'write',target:'long/notes/memo.md',root,rootReal:null,baseHash:null,source:task,content:'unresolved',status:'pending',attempts:0,createdAt:Date.now(),error:null});
  expect(()=>setLongNoteBackend('sqlite')).toThrow('Pending');expect(selectedLongNoteBackend(root)).toBe('files');
});

test('crash before commit leaves no receipt and two connections publishing the same base get one winner',async()=>{
  save('original');setLongNoteBackend('sqlite');
  const base=longNote('memo')!;
  const worker=(text:string)=>Bun.spawn([process.execPath,'-e',`
    import { Store, useStore, db } from './src/store';
    import { publishLongNote } from './src/wake/long-note-sqlite';
    useStore(new Store(${JSON.stringify(path)}));
    const text=${JSON.stringify(text)};
    const publish=()=>publishLongNote({...${JSON.stringify(base)},text},1,${JSON.stringify(root)},text);
    if(text==='crash') db().db.transaction(()=>{ if(publish().ok)process.exit(74); }).immediate();
    const result=publish();process.stdout.write(JSON.stringify(result));db().close();
  `],{cwd:join(import.meta.dir,'..'),stdout:'pipe',stderr:'pipe',env:{...process.env,VICBOT_HOME:root}});
  expect(await worker('crash').exited).toBe(74);restart();expect(entries()).toHaveLength(1);
  expect(longNote('memo')?.text).toBe('original');
  const results=await Promise.all(['writer1','writer2'].map(async label=>{
    const proc=worker(label);
    if(await proc.exited!==0)throw Error(await new Response(proc.stderr).text());
    return JSON.parse(await new Response(proc.stdout).text());
  }));
  expect(results.filter(r=>r.ok)).toHaveLength(1);
  expect(results.filter(r=>r.reason==='conflict')).toHaveLength(1);
  restart();expect(entries()).toHaveLength(2);expect(longNote('memo')?.version).toBe(2);
});

test('permanent forget removes all SQL revisions and prevents a stale mirror from being reimported',()=>{
  const file=save('private phrase');const original=readFileSync(file,'utf8');setLongNoteBackend('sqlite');
  correctMemory('memo','replacement phrase',actor);expect(entries()).toHaveLength(2);
  const target={kind:'note' as const,id:'memo'};
  permanentForget({target,confirm:true,digest:previewForget(target).digest},actor);
  restart();expect(entries()).toHaveLength(0);expect(longNote('memo')).toBeNull();
  writeFileSync(file,original);expect(()=>setLongNoteBackend('files')).toThrow();expect(longNotes()).toHaveLength(0);
});

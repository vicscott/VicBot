import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { db } from '../store';
import { noteForgotten, sourceRefForgotten } from '../governance/tombstones';
import { memoryObjectId, publishMemoryRevision, revokeMemoryObject } from '../memory/core';
import { parseNote, writeAtomic, type LongNote } from './memory';

export type LongNoteBackend = 'files' | 'sqlite';
type Head = {id:string;version:number;raw:string;mirror_hash:string|null;receipt:string};
type Outcome = {ok:true;receipt:string;version:number;replayed:boolean} | {ok:false;reason:'forgotten'|'conflict'};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const identity=(n:LongNote)=>hash(JSON.stringify([n.key,n.project,n.visibility]));
const headSql=`SELECT h.id,h.version,h.mirror_hash,r.raw,r.receipt FROM long_note_head h
  LEFT JOIN long_note_revision r ON r.id=h.id AND r.version=h.version`;
function head(id:string) {return db().db.query(headSql+' WHERE h.id=?').get(id) as Head|null;}
function heads() {return db().db.query(headSql+' ORDER BY h.id').all() as Head[];}
function current(row:Head) {
  if(!row.raw || row.receipt!==receipt(row.id,row.version,row.raw)) throw Error('Missing or corrupt committed note');
  return parseNote(row.id,row.raw);
}
function receipt(id:string,version:number,raw:string) {return `note:${id}:v${version}:${hash(raw)}`;}
function erased(id:string) {return !!db().db.query('SELECT 1 FROM long_note_erasure WHERE id=?').get(id);}
function pathFor(root:string,id:string) {
  if(!/^[a-z0-9][a-z0-9_-]{0,119}$/iu.test(id))throw Error('Invalid note identity');
  const dir=join(resolve(root),'long','notes');
  if(realpathSync(dir)!==join(realpathSync(root),'long','notes'))throw Error('Note directory changed');
  return join(dir,id+'.md');
}
function file(root:string,id:string) {
  const path=pathFor(root,id);
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile() || stat.nlink!==1 || stat.size>1024*1024)throw Error('Invalid note file');
  return readFileSync(path,'utf8');
}
function fileHash(root:string,id:string) {const raw=file(root,id);return raw===null?null:hash(raw);}

// The main Store's transaction owns the request, note revisions and receipts.
// Never cache a mode across commits, restarts or changes to the memory root.
export function selectedLongNoteBackend(root:string):LongNoteBackend {
  const row=db().db.query('SELECT root,backend FROM long_note_control WHERE singleton=1').get() as {root:string;backend:LongNoteBackend}|null;
  if(row?.backend==='sqlite' && row.root!==realpathSync(root))throw Error('Long note store does not match this library');
  return row?.backend??'files';
}
export function sqliteLongNotes() {return heads().map(current);}
export function sqliteLongNote(id:string) {const row=head(id);return row?current(row):null;}
export function committedNoteText(id:string) {const row=head(id);if(!row)throw Error('Missing note');current(row);return row.raw;}
export function formatNote(n:LongNote) {
  const {text,legacy,...data}=n;
  const lines=Object.entries(data).map(([k,v])=>{
    if(/[\r\n]/u.test(String(v)))throw Error('Invalid note metadata');
    return `${k}: ${v??''}`;
  });
  return `---\n${lines.join('\n')}\n---\n${text}\n`;
}
function put(note:LongNote,raw:string,mirror:string|null,operation:string|null,digest:string) {
  const sql=db().db;
  const ref=receipt(note.id,note.version,raw);
  const now=Date.now();
  sql.query('INSERT INTO long_note_revision(id,version,raw,receipt,operation,digest,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(note.id,note.version,raw,ref,operation,digest,now);
  sql.query(`INSERT INTO long_note_head(id,identity,version,mirror_hash) VALUES(?,?,?,?) ON CONFLICT(id)
    DO UPDATE SET version=excluded.version,identity=excluded.identity,mirror_hash=excluded.mirror_hash`)
    .run(note.id,identity(note),note.version,mirror);
  const scope=note.visibility==='global' || note.project==='global' || note.project==='general' ? 'global' : `project:${note.project}`;
  publishMemoryRevision({
    id: note.id,
    kind: 'note',
    retention: 'long',
    scope,
    project: note.project,
    version: note.version,
    digest: hash(raw),
    locator: `long/notes/${note.id}.md`,
    recordedAt: now,
    meta: { topic: note.topic },
  });
  return ref;
}

function inventory(root:string) {
  const found=new Map<string,string>();
  const issues:string[]=[];
  const keys=new Set<string>();
  for(const entry of readdirSync(join(root,'long','notes')).sort()) {
    if(!entry.endsWith('.md'))continue;
    const id=entry.slice(0,-3);
    try {
      const raw=file(root,id)!;
      const n=parseNote(id,raw);
      const metadata=/^---\n([\s\S]*?)\n---\n/u.exec(raw)?.[1]??'';
      const fields=new Map(metadata.split('\n').map(line=>[line.split(':')[0],line.slice(line.indexOf(':')+1).trim()]));
      if(n.legacy || !n.key || !n.text || !n.source || !n.project || fields.get('id')!==id || fields.get('version')!==String(n.version) ||
         fields.size!==metadata.split('\n').length || !['project','global'].includes(fields.get('visibility')??'') ||
         !['true','false'].includes(fields.get('recall')??'') || !Number.isSafeInteger(n.version) || erased(id) ||
         sourceRefForgotten('note',id) || noteForgotten(n) || keys.has(identity(n)))throw Error('Unverified legacy note');
      keys.add(identity(n));found.set(id,raw);
    } catch {issues.push(entry);}
  }
  return {found,issues};
}
export function compareLegacyLongNotes(root:string) {
  const {found,issues}=inventory(root);
  const differences=[...issues];
  for(const row of heads()) {
    current(row);
    if(found.get(row.id)!==row.raw)differences.push(row.id);
    found.delete(row.id);
  }
  differences.push(...found.keys());
  return {equal:!differences.length,differences};
}

/** Operator-only cutover on a quiescent library. No model tool exposes this. */
export function selectLongNoteBackend(backend:LongNoteBackend,root:string) {
  const sql=db().db;
  if(sql.inTransaction)throw Error('Cannot switch note authority during a request');
  sql.transaction(()=>{
    if(selectedLongNoteBackend(root)===backend)return;
    if(sql.query("SELECT 1 FROM memory_effects WHERE status='pending' AND target LIKE 'long/%'").get())throw Error('Pending memory effects must settle before switching');
    const {found,issues}=inventory(root);
    if(issues.length)throw Error('Unverified note files: '+issues.join(', '));
    if(backend==='sqlite') {
      for(const row of heads()) {
        current(row);
        if(found.get(row.id)!==row.raw)throw Error('Note changed since rollback. Reconcile its version before switching.');
        found.delete(row.id);
      }
      for(const [id,raw] of found)put(parseNote(id,raw),raw,hash(raw),null,hash(raw));
    } else {
      // Validate the entire export before replacing any file. If killed in
      // between renames, the still-active SQL heads allow an idempotent retry.
      const rows=heads();
      for(const row of rows) {
        current(row);
        const disk=found.get(row.id)??null;
        if(disk!==row.raw && (disk===null?null:hash(disk))!==row.mirror_hash)throw Error('External note edit conflicts with rollback');
        found.delete(row.id);
      }
      if(found.size)throw Error('Unimported note files prevent rollback');
      for(const row of rows) {
        const digest=fileHash(root,row.id);
        if(digest!==hash(row.raw)) {
          if(digest!==row.mirror_hash)throw Error('Concurrent external edit');
          writeAtomic(pathFor(root,row.id),row.raw);
        }
        sql.query('UPDATE long_note_head SET mirror_hash=? WHERE id=?').run(hash(row.raw),row.id);
      }
    }
    if(!compareLegacyLongNotes(root).equal)throw Error('Note comparison failed');
    sql.query('INSERT OR REPLACE INTO long_note_control VALUES(1,?,?,?)').run(realpathSync(root),backend,Date.now());
    db().ledger({action:'memory.backend',initiator:'engine',device:null,taskId:null,runId:null,detail:{backend,count:heads().length}});
  }).immediate();
}

export function publishLongNote(note:LongNote,expected:number|null,root:string,operation?:string):Outcome {
  return publishLongNoteText(note.id,formatNote({...note,version:(expected??0)+1}),expected,root,operation);
}
export function publishLongNoteText(id:string,raw:string,expected:number|null,root:string,operation?:string,externalHash?:string):Outcome {
  const sql=db().db;
  return sql.transaction(():Outcome=>{
    if(selectedLongNoteBackend(root)!=='sqlite')throw Error('Inactive SQLite writer');
    if(erased(id))return {ok:false,reason:'forgotten'};
    const row=head(id), n=parseNote(id,raw);
    const digest=hash(JSON.stringify({...n,updated:'',version:0}));
    const key=operation?hash(JSON.stringify([id,operation])):null;
    if(key){
      const prior=sql.query('SELECT version,receipt,digest FROM long_note_revision WHERE operation=?').get(key) as {version:number;receipt:string;digest:string}|null;
      if(prior)return prior.digest===digest?{ok:true,version:prior.version,receipt:prior.receipt,replayed:true}:{ok:false,reason:'conflict'};
    }
    if(row)current(row);
    if(n.id!==id || n.legacy || !n.text || n.version!==(expected??0)+1 || (row?.version??null)!==expected ||
       fileHash(root,id)!==(externalHash??row?.mirror_hash??null))return {ok:false,reason:'conflict'};
    return {ok:true,version:n.version,replayed:false,receipt:put(n,raw,externalHash??row?.mirror_hash??null,key,digest)};
  }).immediate();
}

// A human edit may supply only a body. Even a valid Markdown header is not a
// grant to change visibility, source, deletion status or recall permissions.
export function externalNoteBody(id:string,root:string,version:number) {
  const row=head(id),raw=file(root,id);
  if(!row || !raw || current(row).version!==version || row.mirror_hash!==hash(row.raw) ||
     !raw.startsWith(row.raw.slice(0,row.raw.indexOf('\n---\n')+5)))throw Error('External note base or metadata changed');
  const n=parseNote(id,raw);
  if(!n.text || n.text.length>2000 || n.deleted)throw Error('Invalid external edit');
  return {body:n.text,digest:hash(raw)};
}

export function forgetLongNote(id:string,root:string) {
  const sql=db().db;
  sql.query("DELETE FROM memory_effects WHERE target IN (?,?)").run(`long/notes/${id}.md`,`long/history/${id}.md`);
  revokeMemoryObject(memoryObjectId('note',id),{status:'forgotten',reason:'permanent forget'});
  if(!head(id) && selectedLongNoteBackend(root)==='files')return;
  sql.query('INSERT OR IGNORE INTO long_note_erasure VALUES(?)').run(id);
  sql.query('DELETE FROM long_note_head WHERE id=?').run(id);
  sql.query('DELETE FROM long_note_revision WHERE id=?').run(id);
}

import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../store';
import type { Task } from '../types';
import { chairAuthority, resolveBinding } from '../workspace/binding';

export type Manager={kind:'host'|'task-chair'|'branch-chair';talk:string;instance:string;generation:number};
export const digest=(s:string)=>new Bun.CryptoHasher('sha256').update(s).digest('hex');

// The existing Host binding still controls dispatch and admission. State ownership
// is scoped to the execution, including a single-step task with no planning run.
export function stateManager(task:Task):Manager|null {
  const binding=resolveBinding(task);
  if(!binding) return null;
  const {talkId:talk,instanceId:instance,generation}=binding;
  if(binding.kind==='branch') {
    if(binding.rootTaskId!==task.rootId || !chairAuthority(talk,binding)) return null;
    return {kind:'branch-chair',talk,instance,generation};
  }
  if(binding.kind==='standalone' || (!task.parentId && task.role==='chat' && task.meta.deliveryCoverage!=='1'))
    return {kind:'host',talk,instance,generation};
  return {kind:'task-chair',talk,instance:task.id,generation};
}

type Node={owner:string;parent:string|null;manager:Manager|null;goal:string;contract:string;status:string;
  revision:number;basis:string;dependsOn:string[];result:string|null;questions:number;unavailable:boolean};

// The index is updated by the Chair in the same transaction as its own state.
// It has no local message, hypothesis, note, filename or result body. Goal and
// contract are references to the existing host-owned brief, not extra copies.
export function reportToHost(t:Task,manager:Manager|null,revision:number,basis:string,unavailable:boolean) {
  const summary:Node={owner:t.id,parent:t.parentId??null,manager,revision,basis,unavailable,
    goal:digest(t.goal),contract:digest(JSON.stringify(t.contract)),status:t.status,
    dependsOn:t.dependsOn??[],result:!unavailable && t.status==='done' && t.result?digest(t.result):null,
    questions:unavailable?0:db().cards({taskId:t.id,open:true}).filter(c=>c.kind==='question').length};
  return db().db.query(`INSERT INTO host_tree(owner,root,parent,summary) VALUES(?,?,?,?)
    ON CONFLICT(owner) DO UPDATE SET root=excluded.root,parent=excluded.parent,summary=excluded.summary
    WHERE root<>excluded.root OR summary<>excluded.summary`).run(t.id,t.rootId||t.id,t.parentId,JSON.stringify(summary)).changes>0;
}

export function hostTree(root:string) {
  const rows=db().db.query(`SELECT h.summary FROM host_tree h JOIN tasks t ON t.id=h.owner AND t.root_id=h.root
    WHERE h.root=? ORDER BY h.owner`).all(root) as {summary:string}[];
  return {root,nodes:rows.map(row=>JSON.parse(row.summary) as Node)};
}
export function treePath(root:string) {return join(db().path+'.host',digest(root),'tree.md');}
export function statePath(owner:string) {return join(db().path+'.host',digest(owner),'state.md');}

// Materialize only committed values. Private directories must not be symlinks.
export function materialize(owner:string,file:string,document:string) {
  const store=db();
  if(store.path===':memory:' || store.db.inTransaction) return;
  for(const dir of [store.path+'.host',join(store.path+'.host',digest(owner))]) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    const stat=lstatSync(dir);
    if(!stat.isDirectory()) throw Error('Invalid state directory');
    if(stat.mode & 0o077) chmodSync(dir,0o700);
  }
  try {
    const stat=lstatSync(file);
    if(stat.isFile() && stat.nlink===1 && stat.size===Buffer.byteLength(document) && readFileSync(file,'utf8')===document) {
      if(stat.mode & 0o077) chmodSync(file,0o600);
      return;
    }
  } catch(e) {if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;}
  const tmp=file+'.'+crypto.randomUUID();
  try {
    writeFileSync(tmp,document,{flag:'wx',mode:0o600});
    renameSync(tmp,file);
    if(readFileSync(file,'utf8')!==document) throw Error('State publication failed');
  } finally {rmSync(tmp,{force:true});}
}
export function publishTree(root:string) {
  if(db().path===':memory:' || db().db.inTransaction) return;
  const tree=hostTree(root);
  materialize(root,treePath(root),'# Host task tree\n\n```json\n'+JSON.stringify(tree,null,2)+'\n```\n');
}

import { bus } from '../bus';
import { db } from '../store';
import { publishHostState, type StateLease } from './host-state';

// The durable mailbox lives in SQLite. This listener only accelerates delivery
// to running local adapters and never carries user text or new permissions.
const active=new Map<string,{lease:StateLease;notify:()=>void}>();
export function watchState(run:string,lease:StateLease,notify:()=>void) {
  active.set(run,{lease,notify});
  return ()=>active.delete(run);
}
export function startHostPublisher() {
  const store=db();
  const pending=new Set<string>();
  let closed=false;
  function queue(owner?:string|null) {
    if(!owner || pending.has(owner)) return;
    pending.add(owner);
    queueMicrotask(()=>{
      pending.delete(owner);
      if(closed) return;
      try {
        const task=store.task(owner);
        if(!task || task.meta.kind?.startsWith('semantic-')) return;
        if(!store.db.query('SELECT 1 FROM host_state WHERE owner=?').get(owner) && task.role!=='chat' && !task.planKey && !task.meta.talkFrameId && task.meta.deliveryCoverage!=='1') return;
        const latest=publishHostState(owner);
        for(const [id,{lease,notify}] of active) {
          const bound=lease.owner===owner?lease:lease.ancestors?.find(link=>link.owner===owner) ?? (lease.parent?.owner===owner?lease.parent:null);
          if(!bound || bound.revision===latest?.revision) continue;
          active.delete(id);
          notify();
        }
      } catch {
        // Synchronous checkout still verifies every source before use.
        console.warn('Host state refresh deferred to next checkout');
      }
    });
  }
  const off=bus.on(m=>{
    if(m.type==='thread' && m.row.author==='person') queue(m.row.taskId);
    if(m.type==='note') queue(m.note.taskId);
    if(m.type==='card') queue(m.card.taskId);
    if(m.type==='attachment') queue(m.rootId);
    if(m.type==='task') queue(m.task.id);
  });
  return ()=>{closed=true;off();};
}

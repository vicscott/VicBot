import { db } from './store';
import type { Actor } from './engine/tasks';

// A pending message is not a thread row yet. It must not enter Host context, acquire
// permissions or bind files until the ordinary intake transaction commits.
type State = 'queued' | 'running' | 'failed' | 'cancelled' | 'applied';
type RecordRow = {
  id: string; client: string; device: string; scope: Actor['scope']; digest: string;
  conversation: string; target: string | null; payload: string | null; state: State;
  reason: string | null; attempt: number; accepted: number;
};
type Process = (body: Record<string, unknown>, actor: Actor, signal: AbortSignal, target: string | null) => Promise<unknown>;
const active = new Map<string, AbortController>();
const lanes = new Set<string>();
const read = (id: string) => db().db.query('SELECT * FROM pending_say WHERE id=?').get(id) as RecordRow | null;
function originalId(id:string) {
  return (db().db.query('SELECT original FROM pending_say_alias WHERE id=?').get(id) as {original:string}|null)?.original ?? id;
}
export function reservedMessage(id:string,client:string) {
  return !!db().db.query('SELECT 1 FROM pending_say WHERE id=? OR client=?').get(originalId(id),client);
}
const receipt = (r: RecordRow) => ({ receipt: { id: r.client, state: r.state, reason: r.reason, attempt: r.attempt, accepted: r.accepted } });
export function stillAuthorized(actor: Actor) {
  return actor.device === 'local' ? process.env.VICBOT_LOCAL_TRUST !== '0' :
    db().devices().some(d => d.id === actor.device && !d.revoked && d.scope === actor.scope);
}
function update(id: string, state: State, reason: string | null = null) {
  db().tx(() => {
    const now = Date.now();
    db().db.query(`UPDATE pending_say SET state=?,reason=?,updated=?,payload=CASE WHEN ? IN ('applied','cancelled') THEN NULL ELSE payload END WHERE id=?`).run(state,reason,now,state,id);
    if (state !== 'queued') db().db.query(`UPDATE pending_say_attempt SET ended=?,state=?,reason=?
      WHERE message=? AND ended IS NULL`).run(now,state,reason,id);
  });
}
function pump(process: Process) {
  while (active.size < 4) {
    // A cancelled handler can still be unwinding. Keep its conversation serial
    // without making it the head of the queue for unrelated conversations.
    const busy = [...lanes];
    const exclude = busy.length ? `AND conversation NOT IN (${busy.map(() => '?').join(',')})` : '';
    const next = db().db.query(`SELECT * FROM pending_say WHERE state='queued' AND conversation NOT IN
      (SELECT conversation FROM pending_say WHERE state='running') ${exclude} ORDER BY updated,rowid LIMIT 1`).get(...busy) as RecordRow | null;
    if (!next) return;
    void run(next, process).catch(() => { /* restart reconciles an interrupted database operation */ });
  }
}
async function run(row: RecordRow, process: Process) {
  const controller = new AbortController();
  active.set(row.id,controller);
  lanes.add(row.conversation);
  try {
    db().tx(() => {
      const now = Date.now();
      db().db.query(`INSERT INTO pending_say_attempt(message,attempt,queued,started,state)
        SELECT id,attempt+1,updated,?,'running' FROM pending_say WHERE id=?`).run(now,row.id);
      db().db.query(`UPDATE pending_say SET state='running',started=?,attempt=attempt+1 WHERE id=?`).run(now,row.id);
    });
    const actor = {device:row.device,scope:row.scope};
    if (!stillAuthorized(actor)) return update(row.id,'failed','authorization');
    const delivered = db().delivery(row.id,row.digest);
    if (delivered.state === 'new') await process(JSON.parse(row.payload!),actor,controller.signal,row.target);
    if (db().delivery(row.id,row.digest).state === 'replay') update(row.id,'applied');
    else if (!controller.signal.aborted) update(row.id,'failed','conflict');
  } catch (error) {
    // The intake transaction may already have committed before its caller threw.
    if (db().delivery(row.id,row.digest).state === 'replay') update(row.id,'applied');
    else if (!controller.signal.aborted) {
      const failure = error as { deliveryCode?: string; intakeReason?: string } | null;
      const reason = failure?.intakeReason;
      // Expose only a bounded failure category. Provider details can contain user text.
      if (reason === 'invalid-output' || reason === 'unknown-id') update(row.id,'failed','invalid-output');
      else if (reason === 'authorization') update(row.id,'failed','authorization');
      else if (failure?.deliveryCode === 'intake_timeout') update(row.id,'failed','timeout');
      else if (failure?.deliveryCode === 'intake_unavailable') update(row.id,'failed','unavailable');
      else update(row.id,'failed','revalidate');
    }
  } finally {
    lanes.delete(row.conversation);
    active.delete(row.id);
    setImmediate(() => pump(process));
  }
}
export function recoverMessages(process: Process) {
  // Only after the daemon has acquired exclusive ownership. Planning is read-only.
  // applyEvent stores its delivery atomically with all writes, including outbox effects.
  db().tx(() => {
    const now = Date.now();
    db().db.query(`UPDATE pending_say_attempt SET ended=?,state='interrupted' WHERE ended IS NULL`).run(now);
    db().db.query(`UPDATE pending_say SET state='queued',updated=? WHERE state='running'`).run(now);
  });
  setImmediate(() => pump(process));
}
export function acceptMessage(input: {id:string; client:string; digest:string; actor:Actor; conversation:string; target:string|null; body:Record<string,unknown>}, validate:()=>void, process:Process) {
  const {id,client,digest,actor,conversation,target,body} = input;
  const saved = db().db.transaction(() => {
    const matches = db().db.query('SELECT * FROM pending_say WHERE id=? OR client=?').all(originalId(id),client) as RecordRow[];
    if (matches.length) {
      const r = matches[0]!;
      if (matches.length !== 1 || r.client!==client || r.digest!==digest || r.device!==actor.device || r.scope!==actor.scope || r.conversation!==conversation) return null;
      if (r.id!==id) db().db.query('INSERT OR IGNORE INTO pending_say_alias(id,original) VALUES(?,?)').run(id,r.id);
      return r;
    }
    validate();
    const now = Date.now();
    db().db.query(`INSERT INTO pending_say(id,client,device,scope,digest,conversation,target,payload,state,accepted,updated,attempt)
      VALUES(?,?,?,?,?,?,?,?,'queued',?,?,0)`).run(id,client,actor.device,actor.scope,digest,conversation,target,JSON.stringify(body),now,now);
    return read(id);
  }).immediate();
  if (!saved) return null;
  if (saved.state==='queued') setImmediate(() => pump(process));
  return receipt(saved);
}
export function messageStatus(id:string, actor:Actor, action:unknown, attempt:unknown, process:Process, check:(conversation:string)=>void) {
  id=originalId(id);
  const row=read(id);
  if (!row || row.device!==actor.device || row.scope!==actor.scope) return null;
  check(row.conversation);
  const prior=db().delivery(id,row.digest);
  if (prior.state==='replay') return prior.response;
  if (action==='cancel' && (row.attempt===attempt || row.state==='running' && row.attempt===1 && attempt===0) && row.state!=='applied') {
    update(id,'cancelled');
    active.get(id)?.abort();
    setImmediate(() => pump(process));
  } else if (action==='retry' && row.state==='failed' && row.attempt===attempt && prior.state==='new') {
    update(id,'queued');
    setImmediate(() => pump(process));
  }
  return receipt(read(id)!);
}

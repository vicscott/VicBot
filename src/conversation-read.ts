import { db } from './store';
import type { Actor } from './engine/tasks';
import type { Conversation } from './conversations';

export interface ReadState {
  unread: number;
  latest: number;
  revision: number;
}

// The same public conversation id is used by history, search and the viewport.
// An acknowledgement for one row never implies that older rows were displayed.
export const HOST_REPLY_SQL = `v.author='host' AND v.kind IN ('say','report','card') AND v.delivery='sent'`;
const slots = (ids: readonly unknown[]) => ids.map(() => '?').join(',');

/** The read-state permission for one conversation: an explicit project Talk needs full scope. */
export function canRead(c: Pick<Conversation, 'project'>, actor: Actor) {
  return actor.scope === 'full' || (actor.scope === 'standard' && !c.project);
}

export function withReadState<T extends Conversation>(page: T[], actor: Actor): (T & {readState?:ReadState})[] {
  const ids = page.filter(c => canRead(c, actor)).map(c => c.id);
  if (!ids.length) return page;
  const values = db().db.query(`SELECT v.conv_id id, count(*) - count(r.seq) unread,
      max(v.id) latest, coalesce(max(r.seq),0) revision
    FROM visible_thread v LEFT JOIN conversation_read r
      ON r.device=? AND r.conversation_id=v.conv_id AND r.row_id=v.id
    WHERE ${HOST_REPLY_SQL} AND v.conv_id IN (${slots(ids)}) GROUP BY v.conv_id`)
    .all(actor.device, ...ids) as (ReadState & {id:string})[];
  const states = new Map(values.map(({id, ...state}) => [id, state]));
  return page.map(c => canRead(c, actor) ? {...c, readState:states.get(c.id) ?? {unread:0,latest:0,revision:0}} : c);
}

export function readPage(c: Conversation, actor: Actor, after: number, rows?: number[]) {
  if (!canRead(c, actor)) throw Error('This device cannot acknowledge this conversation.');
  const page = db().db.query(`SELECT r.seq,r.row_id rowId,r.read_at readAt FROM conversation_read r
    JOIN visible_thread v ON v.id=r.row_id AND v.conv_id=r.conversation_id
    WHERE r.device=? AND r.conversation_id=? AND r.seq>? AND ${HOST_REPLY_SQL}
    ${rows ? `AND r.row_id IN (${slots(rows)})` : ''} ORDER BY r.seq LIMIT 200`)
    .all(actor.device,c.id,after,...(rows ?? [])) as {seq:number,rowId:number,readAt:number}[];
  const current = withReadState([c],actor)[0]!;
  return {conversationId:c.id,readState:current.readState!,
    receipts:page.map(({rowId,readAt}) => ({rowId,readAt})),next:page.at(-1)?.seq ?? after};
}

export function acknowledgeRows(c: Conversation, actor: Actor, rows: number[]) {
  if (!canRead(c,actor)) throw Error('This device cannot acknowledge this conversation.');
  // Body parsing is asynchronous. Check the device again before the write.
  if (actor.device.startsWith('d_') && !db().devices().some(d => d.id===actor.device && !d.revoked && d.scope===actor.scope))
    throw Error('Device permissions changed.');
  const sql = db().db;
  const found = sql.query(`SELECT v.id FROM visible_thread v WHERE v.conv_id=? AND ${HOST_REPLY_SQL} AND v.id IN (${slots(rows)})`).all(c.id,...rows);
  if (found.length!==rows.length) throw Error('Expected visible replies in this conversation.');
  const insert = sql.query(`INSERT INTO conversation_read(device,conversation_id,row_id,read_at)
    SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM conversation_read WHERE device=? AND conversation_id=? AND row_id=?)`);
  const at = Date.now();
  for (const row of rows) insert.run(actor.device,c.id,row,at,actor.device,c.id,row);
  return readPage(c,actor,0,rows);
}

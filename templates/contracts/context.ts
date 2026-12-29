import { Type } from 'typebox';
import { choices, count, flag, id, nullable, record, text } from './fields';

const file = { path: text, exists: flag, sha256: nullable(text), bytes: nullable(count) };
const receipt = Type.Partial(record({ ...file, exitCode: nullable(Type.Integer()), timedOut: flag }), {additionalProperties:false});
/** Only metadata and receipt fields. No space for a note body, model transcript or permission override. */
export const sourceRef = record({order:count, kind:choices('url','doi','library','message','attachment'), label:text, ref:Type.String({minLength:1,maxLength:4096})});
export const talkV1 = record({
  version:Type.Literal(1), id, sourceConversationId:id, sourceTaskId:nullable(id), sourceRevision:count, targetRootId:id,
  goal:text, goalRevision:id, purpose:Type.Literal('talk-to-task'), project:nullable(text),
  actor:record({userId:id,device:id,channel:id,scope:choices('full','standard'),grantRevision:count,grantDigest:id}),
  items:Type.Array(record({rowId:count, order:count, author:choices('person','host'), kind:choices('say','report','status'), text, at:count})),
  sources:Type.Array(sourceRef), omitted:nullable(record({count,rowIds:Type.Array(count),reason:text})),chars:count,createdAt:count,
});
export const contextV1 = record({
  version: Type.Literal(1), sourceTaskId: id, sourceTaskTitle: text, briefRevision: nullable(count),
  grantRevision: count, grantDigest: id, digest: id, project: record({ id, label: text, scope: id }),
  tasks: Type.Array(record({ id, title: text, status: id, updatedAt: count })),
  notes: Type.Array(record({ id, key: text, subject: text, version: count, visibility: text, area: text })),
  pages: Type.Array(record({ id, title: text, kind: text, version: count, edited: flag, partial: flag })),
  decisions: Type.Array(record({topicId:id, title:text, refs: Type.Array(text)})),
  sources: Type.Array(record({id, title:text, updatedAt:count})),
  checks: Type.Array(record({ id:count, checkId:id, kind:id, ok:flag, attempt:count, ts:count, receipt:nullable(receipt) })),
  artifacts: Type.Array(record(file)),
});

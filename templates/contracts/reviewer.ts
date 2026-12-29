import { Type } from 'typebox';
import { choices, count, flag, id, nullable, record, text } from './fields';

const evidence = record({ seq:count, source:id, ref:text, detail:Type.Optional(text), status:Type.Optional(choices('done','pass')), ts:Type.Optional(count) });
const requirement = record({
  kind: choices('deliverable','check','constraint','amendment','brief'), id:text, text,
  state: choices('covered','omitted','unverified'),
  action: choices('produce','run-check','confirm','wait-for-person'), evidence:Type.Array(evidence),
});
const goal = record({
  version:Type.Literal(1), status:choices('open','unavailable','empty','covered','unverified','omitted'),
  goal:nullable(text), revision:nullable(count), latestRevision:nullable(count), superseded:flag,
  final:nullable(record({seq:count,source:id,ref:text,status:choices('done','pass'),ts:count})),
  requirements:count,covered:count,omitted:count,unverified:count,revoked:count,
  items:Type.Array(requirement,{maxItems:8}),truncated:flag,text,
});
/** Audit observations only. An item.action describes a missing receipt, never a command. */
export const reviewerV1 = record({
  version:Type.Literal(1), authority:Type.Literal('reviewer'), recordOnly:Type.Literal(true), changesStatus:Type.Literal(false),
  scope:record({conversationId:id,taskId:nullable(id),firstSeq:count,lastSeq:count}), taskId:Type.Optional(id), observations:count, failures:count,
  unconfirmedInInterval:count, lastStatus:nullable(text), goalReview:Type.Optional(goal),
  evidence:Type.Array(evidence,{maxItems:20}), text,
});

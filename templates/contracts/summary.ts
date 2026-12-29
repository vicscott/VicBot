import { Type } from 'typebox';
import { STATUSES } from '../../src/types';
import { choices, count, flag, id, nullable, record, text } from './fields';

const items = Type.Array(record({ text, kind: choices('observation','computation','inference','unknown'), ref: Type.Optional(text) }));
const lines = Type.Array(text);
const workspaceRead = record({ domain:id, ref:id, version:count, digest:id, bytes:count, state:choices('used','stale','revoked') });
export const summaryV1 = record({
  version:Type.Literal(1), id, taskId:id, rootId:id, step:id, attemptId:nullable(id), briefVersion:nullable(count), briefHash:id,
  authorRole:choices('engine','executor','reviewer'), status:choices(...STATUSES), goal:text, constraints:lines,
  completed:items, results:items, unresolved:items, next:lines,
  files:Type.Array(record({path:id, exists:flag, bytes:nullable(count), sha256:nullable(text), source:choices('contract','check','event')}), {maxItems:30}),
  checks:Type.Array(record({id,scope:text,result:choices('passed','failed','unknown'),attempt:count,detail:text,sha256:nullable(text)}),{maxItems:30}),
  stages:record({planned:lines,draft:lines,executed:lines,verified:lines}), omitted:lines, createdAt:count,
  /** Workspace material the run read, at the recorded versions. Optional on older summaries. */
  workspace: Type.Optional(Type.Array(workspaceRead, {maxItems:30})),
});

import { Type } from 'typebox';
import { choices, count, flag, id, nullable, record, text } from './fields';
import { summaryV1 } from './summary';
import { sourceRef } from './context';

const lines = Type.Array(Type.String({ maxLength: 200 }), {maxItems: 10});
/** Canonical worker brief after decoding. Host owns routing, grants and receipts. */
export const handoffV1 = record({
  goal: Type.String({ minLength: 1, maxLength: 600, pattern: '\\S' }),
  done_when: Type.String({ maxLength: 400 }), constraints: lines, artifacts: lines,
  tried: lines, open_questions: lines, browser: Type.Optional(Type.Boolean()),
});
const actor = {taskId:id,step:id,authorRole:id,grantDigest:id,revision:count};
const list = Type.Array(text);
const amount = Type.Number({minimum:0});
export const transferV1 = record({
  version:Type.Literal(1), id, rootTaskId:id, from:record({...actor,harness:nullable(text)}), to:record(actor),
  purpose:choices('plan-part','route-switch'),targetVersion:id,refs:Type.Array(sourceRef,{maxItems:24}),summary:summaryV1,
  requirements:record({goal:idOrGoal(),doneWhen:list,constraints:list,artifacts:list,acceptance:list}),
  permissionCeiling:record({scopes:list,caps:record({read:flag,retrieve:flag,cite:flag,write:flag,network:flag,external:flag,handoff:flag}),knowledge:flag}),
  budget:record({toolCalls:amount,minutes:amount,cost:amount,remainingToolCalls:amount,remainingMinutes:amount,remainingCost:amount}),createdAt:count,digest:id,
});
function idOrGoal() { return Type.String({minLength:1}); }

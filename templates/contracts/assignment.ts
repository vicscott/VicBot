import { Type, type Static } from 'typebox';
import { count, id, record, text } from './fields';

/**
 * One logical file a run may read, bound to the exact version it was granted.
 *
 * The reference is a logical name such as `task:goal`, never a host path. A run that is handed a
 * newer version later receives a new assignment; it does not silently follow the head pointer.
 */
const readRef = record({ ref: id, version: count });

/** assignment.v1: the closed record a bot starts from. Shape validation never confers authority. */
export const assignmentV1 = record({
  schema: Type.Literal('assignment.v1'),
  id,
  revision: count,
  rootTaskId: id,
  talkId: id,
  botId: id,
  briefRevision: count,
  requiredReads: Type.Array(readRef, { maxItems: 24 }),
  optionalReads: Type.Array(readRef, { maxItems: 24 }),
  teamRef: Type.Union([id, Type.Null()]),
  permissionsRef: Type.Union([id, Type.Null()]),
  deliverables: Type.Array(text, { maxItems: 24 }),
});
export type AssignmentV1 = Static<typeof assignmentV1>;

/** A resolved read, as the host hands it to the run. The digest is the version's identity. */
export const workspaceRefV1 = record({
  domain: id,
  ref: id,
  version: count,
  digest: id,
  bytes: count,
  required: Type.Boolean(),
});

/**
 * The transport-neutral view a run receives. `text` is an inline rendering of only the granted
 * objects; `entries` names their versions for the read ledger, never a directory to enumerate.
 */
export const workspaceViewV1 = record({
  version: Type.Literal(1),
  runId: id,
  assignmentId: id,
  assignmentRevision: count,
  entries: Type.Array(workspaceRefV1, { maxItems: 48 }),
  text: Type.String({ maxLength: 64 * 1024 }),
});
export type WorkspaceViewV1 = Static<typeof workspaceViewV1>;

/**
 * Controlled task-workspace entry points.
 *
 * Integration contract:
 * - call `workspaceForRun(task, runId)` after the run id exists and before the harness starts; it
 *   binds that run to the current assignment, publishes the task's own `task:*` refs when needed,
 *   records the exact versions delivered, and returns an inline view. The model never gets a
 *   directory or host path.
 * - call `workspaceProblem(task, runId)` before a start/resume; a non-null answer blocks the run.
 * - non-conversation tasks are supported: their talk id and bot id are derived from the root/task.
 */
export {
  WORKSPACE_VIEW_MARKER,
  workspaceForRun,
  workspaceProblem,
  workspaceTaskProblem,
  workspaceRunRefs,
  workspaceHeadFor,
  workspaceHostRead,
  type WorkspaceRunView,
  type WorkspaceViewRef,
} from "./projection";
export {
  publishRevision,
  publishIfChanged,
  readRevision,
  publishGrant,
  revokeGrant,
  activeGrant,
  workspaceGrants,
  revokeRevision,
  revokeWorkspaceRoot,
  workspaceHead,
  workspaceRevision,
  workspaceRevisions,
  workspaceUsage,
  reclaimWorkspace,
  recordWorkspaceArtifacts,
  recordWorkspaceRead,
  workspaceArtifactsFor,
  workspaceReadsForRun,
  workspaceReadsForTask,
  workspaceSessionProblem,
  workspaceRefKey,
  WORKSPACE_ACTIONS,
  type WorkspaceAction,
  type WorkspaceRevision,
  type WorkspaceReadRow,
  type ReadRevisionInput,
  type ReadRevisionResult,
  type PublishRevisionInput,
  type PublishGrantInput,
  type WorkspaceArtifactRow,
} from "./revisions";
export {
  latestAssignment,
  assignmentByRevision,
  prepareAssignment,
  publishAssignment,
  taskBriefHash,
  assignmentIdFor,
  type AssignmentReadRef,
  type StoredAssignment,
  type PreparedAssignment,
} from "./assignment";
export { WORKSPACE_LIMITS, workspaceObjectLimit, validWorkspaceName } from "./limits";
export { ensureWorkspaceSchema, WorkspaceError, type WorkspaceErrorCode } from "./schema";

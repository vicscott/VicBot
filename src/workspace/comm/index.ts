/**
 * Task-mode communication (P3) and its waits (P4).
 *
 * The engine asks three questions: who is on this task (`teamFor`), what is this run told
 * (`communicationForRun`), and what did this run send (`submitCommunication`). Everything else exists
 * for the scheduler and the record: parking and resuming a blocked work item, sweeping deadlines and
 * lost recipients, rebuilding delivery files after a crash, and withdrawing a message that has not
 * been acted on.
 *
 * The tables are created by this module and by the store's migration; the activity index is written by
 * `src/activity.ts`, which rides the existing Reviewer cursor.
 */
export {
  HOST_INSTANCE,
  contactFor,
  identityForTask,
  joinTeam,
  leaveTeam,
  memberEntry,
  memberRow,
  roleForTask,
  rootIdOf,
  talkOf,
  teamFor,
} from './members';
export type { Identity, JoinResult, RosterEntry, TeamMemberInput, TeamView } from './members';

export { communicationForRun, inboundMessages, readDelivery, readInboxForRun } from './compose';
export type { InboundOptions } from './compose';

export { escalate, messagePage, submitCommunication, withdrawMessage } from './submit';
export { revokeReference } from './revoke';
export type { RevokeInput, RevokeReport } from './revoke';
export type { SubmitResult } from './submit';

export {
  closeWait,
  cycleIfAsked,
  openWaits,
  parkBlockingWait,
  pumpCommunication,
  recentWaits,
  recoverCommunication,
  resumeWait,
  waitDepth,
  waitDepthThrough,
  waitForAsk,
  waitingAskFor,
} from './waits';

export { deliveryRow, inboxDir, inboxFiles, messageRow, messageView, projectDelivery, workspaceRoot } from './delivery';
export type { DeliveredMessage, MessageView } from './delivery';

export { COMM_LIMITS } from './limits';
export { ensureCommunicationSchema } from './schema';
export type { DeliveryRow, DeliveryState, MemberRole, MemberRow, MemberStatus, MessageKind, MessageRow, MessageState, WaitRow, WaitState } from './schema';

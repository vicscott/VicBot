/**
 * Public surface of the Host answer path.
 *
 * A channel calls `answerHostTurn` with the turn's grant and the structured `HostQuestion` the
 * semantic decision produced; a worker handoff consumes the snapshot id and `buildSynthesisBrief`.
 * Nothing here owns transport, model execution or natural-language classification.
 */
export { answerHostTurn, type HostAnswer, type HostAnswerInput, type HostQuestion } from "./decide";
export { configuredMemoryEpoch, setMemoryEpochSource, type MemoryEpochSource } from "./epoch";
export { configuredSourceStatus, setAnswerSourceStatusSource, type AnswerSourceStatusSource } from "./status";
export { collectPersonalHistory, readPersonalHistory, type PersonalHistoryCollection, type PersonalHistoryFilter, type ReadingHistoryOptions } from "./history";
export { readLibrary, listSnapshotItems, readSnapshotSource, snapshotSourceId, type LibraryReadOptions } from "./library";
export {
  ANSWER_SELECTION_TTL_MS,
  ANSWER_SNAPSHOT_TTL_MS,
  clearAnswerState,
  clearSelection,
  completeSelection,
  completedAction,
  latestSnapshot,
  latestSnapshotAny,
  readSelection,
  readSnapshot,
  rememberAction,
  rememberSelection,
  rememberSnapshot,
  selectionUsable,
  snapshotValidity,
} from "./store";
export { assessFieldSufficiency, assessObjectSufficiency, assessSufficiency, gapSentence } from "./sufficiency";
export { buildSynthesisBrief, renderHistory, renderLibrary, renderSnapshotList, renderSourceLookup } from "./render";
export {
  clausesOf,
  containsTerm,
  excludedBy,
  expandTopic,
  literalExpansion,
  literalTerms,
  matchCount,
  matchedClauseCount,
  matchesClauses,
  normalizeTitle,
  subjectMatchScore,
  textTerms,
  type LexicalCombine,
  type LexicalQuery,
  type TopicExpansion,
} from "./topic";
export { planAnswer, type AnswerPlanInput, type PlanOptions } from "./plan";
export { recommendationItems, type RecommendationQuery } from "./recommendations";
export { sourceFields, messageFields, mergeFields, itemCitations, EXAMINED_FIELDS, fieldLabel } from "./fields";
export { buildResearchBrief, renderFieldComparison, researchReply, resolveResearchObjects, type ResearchReadOptions, type ResearchResolution } from "./research";
export { deliveryFallback, verifyAnswerDelivery, type DeliveryCheckInput } from "./verify";
export {
  PRIOR_LIMIT,
  PRIOR_ROOTS,
  priorConversationHits,
  priorConversationRecall,
  priorRecallMaterial,
  renderPriorRecall,
  type PriorConversationHit,
  type PriorRecallOutcome,
  type PriorRecallRequest,
} from "./cross-conversation";
export {
  checkTalkDelivery,
  talkGapReply,
  talkNeedsMaterial,
  talkRisks,
  type TalkDeliveryCheck,
  type TalkIssue,
  type TalkIssueCode,
  type TalkMaterial,
  type TalkRisk,
} from "./talk-check";
export { talkLanguage, talkTurnMaterial, talkDelivery, type TalkDeliveryResult, type TalkTurnMaterial } from "./talk-material";
export {
  NO_TALK_REPLY,
  NO_TALK_REQUEST,
  decideTalkRequestSemantics,
  decideTalkTurnSemantics,
  type TalkReplySemantics,
  type TalkRequestSemantics,
  type TalkSemanticsFailure,
  type TalkSemanticsResult,
  type TalkTurnSemantics,
} from "./talk-semantic";
export {
  evidenceStanding,
  hasPrimary,
  isPersonView,
  standingLabel,
  type SourceStanding,
  type SourceTier,
  type SourceVoice,
} from "../knowledge/source-standing";
export { buildAnswerPresentation, hasDeliverableContent, hasUnparsedProtocol, renderAnswerPresentation, requestMentionsProtocol, sanitizeDeliveredText, sourceViewsForSnapshot, stripProtocolBlocks, stripVerdictMarkers, type AnswerPresentationInput, type SanitizeOptions } from "./presentation";
export { synthesisCurrent, synthesisState, type SynthesisState } from "./synthesis";
export type * from "./types";

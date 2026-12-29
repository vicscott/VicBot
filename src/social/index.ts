/**
 * The social module: a shared post from X or Xiaohongshu, and what the product does with it.
 *
 * Three pieces, each with one job:
 *
 * - `links.ts` answers "is this the same link a previous save already holds?" without fetching.
 * - `intake.ts` is the one bookmark method every channel calls: read an X post, save it with its
 *   author and original address, or save a Xiaohongshu note from the link and text the person sent.
 * - `xhs.ts` is the one Xiaohongshu path: bookmark first, then an independent reader, with a readable
 *   downgrade when the page cannot be read. `xhs-reader.ts` is its bounded platform seam.
 * - `reply.ts` holds the two-step reply: a plan the person can check, then an explicit confirmation
 *   that is recomputed against the post as X reports it now. Nothing in this module sends on its own.
 *
 * The parser itself lives in `src/share-intake.ts`, shared with the other channels, so a paste is
 * read identically no matter which door it came through.
 */

export { canonicalShareUrl, shareDedupeKey, xhsNoteIdOf, xhsNoteUrl } from "./links";
export { collectShared, saveXPost, saveXiaohongshuShare, type CollectedShare, type CollectOptions, type CollectOutcome, type SocialSaveOptions } from "./intake";
export {
  handleXhsShareText,
  readSavedXhsShare,
  saveXhsShare,
  saveXhsShareText,
  xhsCanonicalUrl,
  xhsCardShare,
  xhsReadReply,
  xhsReadShares,
  xhsReceiptText,
  xhsSavedReply,
  xhsShareMessage,
  xhsSharesIn,
  type SavedXhsShare,
  type XhsCardShare,
  type XhsHandleMode,
  type XhsHandleOptions,
  type XhsHandleResult,
  type XhsReadOptions,
  type XhsReadStatus,
  type XhsReadView,
  type XhsSaveOptions,
} from "./xhs";
export type { XhsReadResult } from "./xhs-reader";
export { planReply, replyTargetOf, sendPlannedReply, type ReplyDeps, type ReplyPlan, type ReplyTarget, type SentReply } from "./reply";

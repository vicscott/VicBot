import { quotedAmount, recapMismatch } from './output-request';
import { activeAttachments } from '../context/active-attachments';
import { ATTACHMENTS, orderedFiles } from "../attachments";
import { capabilityRequestId } from "../capabilities/registry";
import { effectiveConversation } from '../context/talk-frame';
import { grantForTask } from "../context/scope";
import { db } from "../store";
import type { Task } from "../types";
import { hasPrimary, type SourceStanding } from "../knowledge/source-standing";
import { projectForTask } from "../wake/memory";
import {
  priorConversationRecall,
  priorRecallMaterial,
  renderPriorRecall,
  type PriorConversationHit,
  type PriorRecallOutcome,
} from "./cross-conversation";
import { checkTalkDelivery, talkGapReply, talkRisks, type TalkDeliveryCheck, type TalkMaterial, type TalkRisk } from "./talk-check";
import { decideTalkRequestSemantics, decideTalkTurnSemantics, NO_TALK_REQUEST, type TalkReplySemantics, type TalkRequestSemantics } from "./talk-semantic";

/**
 * What one Talk turn can actually answer from.
 *
 * This is the read half of the chat delivery check: the person's own messages, the files and images
 * that arrived with the message being answered, and the authorized recall from other conversations.
 * It reads the record and nothing else — no prompt, no model output — so the check compares the
 * reply with what was supplied instead of with what the reply claims.
 *
 * Which of those shapes the message expects is a semantic decision (`talk-semantic.ts`). The read
 * itself is deterministic: a file either produced text or it did not, and the grant either covers a
 * conversation or it does not. When the decision is unavailable, nothing is inferred: the record
 * still supplies what it actually contains, and no missing file, image or recall is invented.
 */

/** How much of one attached text is handed to the check. */
const EXCERPT_CHARS = 1_200;
/** How many of the person's own messages are read. */
const PERSON_ROWS = 40;
/** How many images one message can carry; the same bound the reading pipeline uses. */
const IMAGE_LIMIT = 10;

export interface TalkTurnMaterial {
  material: TalkMaterial;
  prior: PriorConversationHit[];
  language: "zh" | "en";
  /** The request reading this turn used; all false when the decision failed. */
  semantics: TalkRequestSemantics;
  /** Why the request reading was unavailable, or null. */
  semanticFailure: string | null;
  /** Why the authorized prior recall was unavailable, or null. */
  recallFailure: string | null;
}

function rootOf(task: Task): Task {
  return task.parentId && task.planKey || task.rootId === task.id ? task : db().task(task.rootId) ?? task;
}

export function talkLanguage(task: Task, request: string): "zh" | "en" {
  return /[\u3400-\u9fff]/u.test(`${request}\n${task.goal}`) ? "zh" : "en";
}

/** The same narrowing the engine applies: an unknown scope is standard, never full. */
function actorOf(task: Task): { device: string; scope: "full" | "standard" | "notify" } {
  const scope = task.meta.actorScope === "full" || task.meta.actorScope === "notify" ? task.meta.actorScope : "standard";
  return { device: task.meta.actorDevice || "local", scope };
}

/** Free text on a question lives on the card, not in a second say row. Read it through
 * its visible thread row so approval choices and unrelated cards cannot become messages. */
export function talkPersonInputs(root: Task) {
  return (effectiveConversation(root)?.rows ?? []).slice(-PERSON_ROWS).map(row => ({text:row.text.trim(),at:row.ts,cardId:row.cardId}));
}

/** A human verdict displays only its question. State the checked attachment gap there,
 * without exposing the discarded draft, the verdict reason, or stale file status. */
export function missingUploadQuestion(task:Task, request:string, reading:TalkRequestSemantics|null, ask?:string) {
  if (!reading?.refersToFile || task.parentId || task.meta.articleReading || task.meta.talkFrameId ||
      db().attachmentsForRoot(task.id,1).length) return;
  const rows=effectiveConversation(task)?.rows;
  if (rows?.length!==1 || rows[0]!.attachments?.length || rows[0]!.text.trim()!==request.trim()) return;
  const zh=talkLanguage(task,request)==='zh';
  const notice=zh ? '当前对话里没有收到附件，暂时无法按附件作答。' : 'I haven’t received an attachment in this conversation, so I can’t answer from it yet.';
  // Malformed protocol fields and Unicode replacement characters are not user-facing questions.
  const question=ask?.trim();
  return notice+'\n'+(question && !/\uFFFD|\bask\s*[:：]/iu.test(question) ? question :
    zh ? '请上传文件，或直接贴出相关内容。' : 'Please upload it or paste the relevant content.');
}

/** Restore bounded prior replies as quoted person data on later turns, including a cold restart. */
export function priorTalkAnswers(root: Task, current: string): string {
  const inputs = talkPersonInputs(root);
  const latest = inputs.at(-1);
  if (latest?.cardId && latest.text === current) inputs.pop();
  return inputs.filter(input => input.cardId).slice(-4).map(input => input.text.slice(0, 1500)).join("\n\n");
}

/**
 * What this conversation's files say, and where they fall short.
 *
 * The whole conversation is read, not only the message being answered: the prompt supplies every
 * file the conversation holds, so an answer may legitimately quote a document the person sent one
 * turn earlier, and a check that only knew the newest message would call that an invention. The
 * bound is the one the prompt's own excerpts use, so the check reads what the model read.
 *
 * A file that produced no text is not skipped: "I could not read it" and "you did not send it" are
 * different answers, and only this distinction lets the reply say which one applies.
 */
function conversationFiles(root: Task): {
  supplied: string[];
  unreadImages: number;
  failed: string[];
  imageRead: boolean;
  fileRead: boolean;
} {
  const files = orderedFiles(activeAttachments(root.id, ATTACHMENTS.maxFilesPerTask));
  const supplied: string[] = [];
  const failed: string[] = [];
  let unreadImages = 0;
  let imageRead = false;
  let fileRead = false;
  for (const file of files) {
    const text = file.textChars ? db().storedAttachment(file.id)?.text?.trim() ?? "" : "";
    if (text) {
      if (file.mime.startsWith("image/")) imageRead = true;
      else fileRead = true;
      if (supplied.length < ATTACHMENTS.maxExcerptFiles) supplied.push(text.slice(0, EXCERPT_CHARS));
      continue;
    }
    if (file.mime.startsWith("image/")) {
      unreadImages += 1;
      continue;
    }
    if (file.status === "failed" || file.status === "empty") failed.push(file.name || "附件");
  }
  return { supplied, unreadImages: Math.min(unreadImages, IMAGE_LIMIT), failed, imageRead, fileRead };
}

/** True when the message being answered carried an image of its own. */
function messageHasImage(task: Task): boolean {
  const latest = effectiveConversation(task)?.rows.at(-1);
  return (latest?.attachments ?? []).some((ref) => ref.mime.startsWith("image/"));
}

/**
 * Everything this turn may answer from, plus the prior-conversation hits and their rendered block.
 *
 * The prior recall is authorized by the turn's own grant, in the same project, and is attempted only
 * when the message's semantic reading points at an earlier conversation. `render` is empty when
 * nothing was recalled, so a caller can skip the prompt block without another check.
 */
export async function talkTurnMaterial(
  task: Task,
  request: string,
  decided?: TalkRequestSemantics,
  suppliedRecall?:PriorRecallOutcome,
): Promise<TalkTurnMaterial & { render: string }> {
  const root = rootOf(task);
  const language = talkLanguage(task, request);
  const files = conversationFiles(root);
  const actor = actorOf(task);
  const grant = grantForTask(root, actor.scope);
  const decision = decided ? { ok: true as const, value: decided } : await decideTalkRequestSemantics(task, request);
  const semantics = decision.ok ? decision.value : NO_TALK_REQUEST;
  const semanticFailure = decision.ok ? null : decision.reason;
  let prior: PriorConversationHit[] = [];
  let recallFailure: string | null = null;
  if (semantics.recallEarlierConversation) {
    const recall = suppliedRecall ?? await priorConversationRecall({
      grant,
      actor,
      projectId: projectForTask(root).id,
      excludeRootId: root.id,
      query: request,
      taskId: task.id,
      requestId: capabilityRequestId(task),
    });
    prior = recall.hits;
    recallFailure = recall.state === "failed" ? recall.reason ?? "failed" : null;
  }
  const aboutImage = semantics.wantsImage || messageHasImage(task);
  const unavailable = [...files.failed];
  // The message points at material the conversation does not hold readably. An unread image is
  // already counted as one; a file named but never sent is missing outright.
  if (semantics.refersToFile && !(semantics.wantsImage ? files.imageRead : files.fileRead) && !(semantics.wantsImage && files.unreadImages > 0)) {
    unavailable.push(semantics.wantsImage ? "图片" : "附件");
  }
  const standings: SourceStanding[] = [
    ...files.supplied.map(() => ({ tier: "primary" as const, voice: "external" as const })),
    ...prior.map((hit) => ({ tier: hit.tier, voice: hit.author })),
  ];
  const material: TalkMaterial = {
    request,
    personStatements: talkPersonInputs(task).map(input => input.text),
    supplied: [...files.supplied, ...priorRecallMaterial(prior)],
    // Talk has no numbered sources. A reply that cites one invented the citation.
    evidence: [],
    // An unread image matters only to a question about an image; counting one the person did not
    // ask about would accuse an unrelated answer.
    unreadImages: aboutImage ? files.unreadImages : 0,
    unavailable,
    // What the turn supplied, in the same vocabulary the recall and the answer use: an attachment's
    // own text is the original, a person's message is their words, a delivered answer is our summary.
    primaryAvailable: hasPrimary(standings),
    priorIsSummary: prior.some((hit) => hit.tier === "secondary"),
  };
  return { material, prior, language, semantics, semanticFailure, recallFailure, render: renderPriorRecall(prior, language) };
}

// A wording difference alone cannot contradict a verified replacement.
// Require the entire reply to be an exact original excerpt with just the
// bound amount changed. Do not apply this to an older or ambiguous edit.
function exactEditedExcerpt(task:Task,request:string,reply:string,source:string,claim:string,amount:string) {
  if(task.role!=='chat' || task.parentId || task.meta.talkFrameId)return false;
  const view=effectiveConversation(task), latest=view?.inputs.at(-1);
  if(!view || view.omitted || view.edits.unresolved.length || view.corrections.length!==1 ||
      latest?.text!==request || latest.row!==view.rows.at(-1)?.id)return false;
  const change=view.corrections[0]!, edit=change.edit;
  if(change.row!==latest.row || change.scope!=='conversation' || edit?.operation!=='replace' || !edit.replacement)return false;
  const {previous,replacement}=edit;
  const original=view.inputs.find(input=>input.row===previous.row)?.text;
  const field=original?.slice(previous.start,previous.end);
  const old=original && field && quotedAmount(original,field);
  if(!original || !field || !old || old===amount || !request.slice(replacement.start,replacement.end).includes(source))return false;
  const revised=field.replace(old,amount);
  if(revised!==claim || quotedAmount(reply,revised)!==amount)return false;
  const start=previous.start-reply.indexOf(revised);
  const prior=reply.replace(revised,field), end=start+prior.length;
  if(start<0 || original.slice(start,end)!==prior || original.indexOf(prior)!==original.lastIndexOf(prior))return false;
  // Do not accept a fragment cut out of a larger field or a negated label.
  const boundary=(c:string)=>!c || /[\s，,；;。|：:!?！？]/u.test(c);
  return boundary(original.slice(start-1,start)) && boundary(original.slice(end,end+1));
}

function restatementIssue(task:Task,request:string,reply:string,reading:TalkReplySemantics) {
  const {conflictingFieldSource:source,conflictingFieldClaim:claim,repeatRequest}=reading;
  const label=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}]/gu,'');
  if (source && claim && !request.includes(claim) && !reply.includes(source) && label(source)!==label(claim)) {
    const amount=quotedAmount(request,source);
    if (amount && amount===quotedAmount(reply,claim) && !exactEditedExcerpt(task,request,reply,source,claim,amount))
      return 'The reply attached a supplied quantity to a different field. Preserve the exact source order and keep the quantity with its original field. If the source is ambiguous, preserve the original wording.';
  }
  if (repeatRequest && /\p{L}/u.test(repeatRequest) && !/[\p{Decimal_Number}<>\r\n]/u.test(repeatRequest) && request.includes(repeatRequest))
    return recapMismatch({repeatNumbers:repeatRequest},request,reply) ?? undefined;
}

export interface TalkDeliveryResult {
  /** A source-bound conflict in this turn's requested restatement. */
  rework?:string;
  /** The Host should leave this turn open until the requested material arrives. */
  needsInput: boolean;
  check: TalkDeliveryCheck;
  /** The reply to deliver: the text itself, or the gap reply when the text invented missing content. */
  text: string;
}

/**
 * Check one chat reply against the material this turn supplied, and decide what is delivered.
 *
 * Material gaps take precedence over numeric repair. A restatement conflict goes back to the
 * caller for bounded rework. Other findings remain advisory. A failed semantic decision is
 * explicit in `check.degraded` and never counts as a passed check.
 */
export async function talkDelivery(
  task: Task,
  request: string,
  reply: string,
  decided?: TalkRequestSemantics,
  suppliedRecall?:PriorRecallOutcome,
  calculation=false,
): Promise<TalkDeliveryResult> {
  const decision = await decideTalkTurnSemantics(task, request, reply, decided);
  if (!decision.ok) {
    return {
      check: { applicable: false, risks: [], issues: [], degraded: decision.reason },
      needsInput: false,
      text: reply,
    };
  }
  const semantics = decision.value;
  // A reply-side classifier cannot impose a verbatim-only instruction on a request
  // already bound to a calculation or drawing from recalled earlier records.
  // Still check conflicting field attributions.
  const suppressRepeat = calculation || decided?.calculatedCount || decided?.recallEarlierConversation || (suppliedRecall?.hits.length ?? 0) > 0;
  const rework = restatementIssue(task,request,reply,suppressRepeat ? {...semantics.reply,repeatRequest:undefined} : semantics.reply);
  const risks: TalkRisk[] = talkRisks(request, reply, semantics);
  if (!risks.length) {
    return {
      check: { applicable: false, risks: [], issues: [], degraded: null },
      ...(rework ? {rework} : {}),
      needsInput: false,
      text: reply,
    };
  }
  const turn = await talkTurnMaterial(task, request, semantics.request, suppliedRecall);
  const check = checkTalkDelivery({ request, reply, material: turn.material, semantics, risks });
  const invented = check.issues.some((entry) => entry.blocks);
  const asksForMaterial = semantics.reply.asksForMaterial;
  const reportsGap = semantics.reply.reportsGap;
  const needsInput = invented || (asksForMaterial && reportsGap && (
    turn.material.unreadImages > 0 ||
    turn.material.unavailable.length > 0 ||
    semantics.request.needsMaterial
  ));
  return { check, needsInput, ...(!needsInput && rework ? {rework} : {}), text: invented ? talkGapReply(turn.language, turn.material) : reply };
}

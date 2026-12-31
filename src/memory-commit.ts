import { createHash } from "node:crypto";
import { contentHash } from "./hash";
import { cleanKnowledgeText } from "./knowledge/text";
import { redactCredentials } from "./log";
import { db } from "./store";
import type { MemoryArea, MemoryCandidate, MemoryOrigin, MemoryRevision, MemoryWrite, Task } from "./types";
import { correctionScopeOf } from './context/effective-inputs';
import { independentStorageSpans } from './semantics/storage-spans';
import type { SemanticMemory, SemanticMemoryCorrectionTarget } from "./semantics/types";
import { digestContent, invalidateMemoryDependents, memoryObjectId, publishMemoryRevision, revokeMemoryObject } from "./memory/core";
import { invalidateContextCache, invalidateWorkingStateForDependency } from "./context/manager";
import { topicMatchScore } from './memory/topic';
import { memoryOwner, ownsMemory } from './memory/owner';
import { committedNoteText, externalNoteBody, selectedLongNoteBackend, publishLongNoteText } from "./wake/long-note-sqlite";
import { correctedNoteLabels, facts, longNotes, memoryDir, projectForTask, projectIdForLabel, rebuildManifest, remember, safe, writeAtomic, type LongNote } from "./wake/memory";
import { invalidateKnowledgeSource } from "./knowledge/graph";
import { basename, join, relative } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { terms } from "./semantic";

export interface MemoryActor {
  device: string;
  scope: string;
}

const REMEMBER = /^(?:(?:(?:请帮我|请帮忙|麻烦你|帮我|帮忙|麻烦|劳驾|请)\s*)*(?:(?:长期|永久|务必|一定|千万|永远)\s*)*(?:记住|记下|记一下|记录一下|记着|存到记忆|保存到记忆)|(?:please\s+)?(?:remember(?:\s+(?:that|this)\b|\s*:)|keep\s+in\s+mind\b|don['’]?t\s+forget\b))/iu;
const RECALL_QUESTION = /[?？]\s*$|^(?:请\s*)?(?:记住了|记下了)|^(?:please\s+)?remember\s+that\s+(?:time|day)\b/iu;
/** A message that replaces an earlier personal memory rather than adding a second one. */
const CORRECTION = /^(?:(?:请帮我|请帮忙|麻烦你|帮我|帮忙|麻烦|劳驾|请)\s*)*(?:(?:我\s*)?(?:记错了|说错了|弄错了)[，,：:]?\s*)?(?:更正|纠正|改正|修正)(?:一下)?/iu;
const CORRECTION_WORDS = /更正|纠正|改正|修正|修改|更新|替换|取代|覆盖|改为|改成|correct|replace|change|update|fix/iu;
const EXPLICIT_REPLACEMENT = /(?:改为|改成|更正为|纠正为|修改为|更新为|替换为|替换掉|取代|correct(?:ed)?\s+to|change(?:d)?\s+to|update(?:d)?\s+to|replace(?:d)?\s+with|instead\s+of)/iu;
const PROJECT_CONVENTION = /^(?:请)?(?:纠正|更正|修订)([^，。；：:\n]{2,48}的长期约定)[：:]\s*\S/u;

function stagedWrites(value: unknown): MemoryWrite[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is MemoryWrite =>
    !!entry && typeof entry === "object" &&
    typeof (entry as MemoryWrite).key === "string" &&
    !!(entry as MemoryWrite).key.trim() &&
    typeof (entry as MemoryWrite).text === "string" &&
    !!(entry as MemoryWrite).text.trim() &&
    ((entry as MemoryWrite).scope === "short" || (entry as MemoryWrite).scope === "long"),
  );
}

/** True when the message is one project-convention replacement, handled by `previousRule`. */
function projectConvention(text: string): RegExpExecArray | null {
  return PROJECT_CONVENTION.exec(text.trim());
}

/** Numbers and quoted values named in one clause, used to identify the value being retired. */
function valueTokens(phrases: readonly string[]): string[] {
  const out = new Set<string>();
  for (const phrase of phrases) {
    for (const match of phrase.matchAll(/\d+(?:[.,]\d+)?/g)) out.add(match[0]);
    for (const match of phrase.matchAll(/[“"「『]([^”"」』]{1,40})[”"」』]/g)) if (match[1]) out.add(match[1]);
  }
  return [...out];
}

/**
 * The values a correction names: the clause after an update marker is the new value, and the clause
 * after a removal marker ("replace", "instead of", "原来") is the value it retires. Both are read as
 * bounded tokens, never as an interpretation of the sentence.
 */
function correctionValues(text: string): { next: string[]; retired: string[] } {
  const next: string[] = [];
  const retired: string[] = [];
  for (const match of text.matchAll(/(?:更正为|纠正为|改正为|修正为|修改为|更新为|替换为|改为|改成|correct(?:ed)?\s+to|change(?:d)?\s+to|update(?:d)?\s+to|replace(?:d)?\s+with)\s*[：:]?\s*([^\s，。；;,]{1,40})/giu)) {
    if (match[1]) next.push(match[1]);
  }
  for (const match of text.matchAll(/(?:替换|取代|覆盖|代替|而不是|不是|原来(?:的)?|之前(?:的)?|旧(?:的)?|instead\s+of|replacing)\s*(?![为和])[：:]?\s*([^\s，。；;,]{1,40})/giu)) {
    if (match[1]) retired.push(match[1]);
  }
  // “A 改为 B” names the retired value before the update verb. The value is the number or quoted
  // token the person wrote; the unit between it and the verb is not part of the value.
  for (const match of text.matchAll(/(\d+(?:[.,]\d+)?|[“"「『][^”"」』]{1,40}[”"」』])\s*[^\s，。；;,]{0,6}\s*(?:改为|改成|更正为|纠正为|修正为|更新为|替换为|替换成|corrected\s+to|changed\s+to|updated\s+to|replaced\s+with)/giu)) {
    if (match[1]) retired.push(match[1]);
  }
  return { next: valueTokens(next), retired: valueTokens(retired) };
}

/** The person-authored notes in this conversation eligible for an authorized semantic update. */
export function conversationPersonNotes(task: Task): LongNote[] {
  const project = task.meta.projectBound === "1" ? projectForTask(task).id : null;
  return longNotes().filter((note) =>
    note.origin === "person" &&
    !note.deleted &&
    sameConversation(note, task) &&
    (!project || note.visibility === "global" || note.project === project),
  );
}

/** A grant to read a note never makes it an editable candidate. */
export function eligibleCorrectionPersonNotes(
  task: Task | null,
  text: string,
  actor: MemoryActor,
  limit = 8,
  projectScopeTask?: Task | null,
): { candidates: LongNote[]; inConversationIds: Set<string>; hasRelevanceSignal: boolean } {
  const inConv = task ? conversationPersonNotes(task) : [];
  const inConversationIds = new Set(inConv.map((note) => note.id));
  return { candidates: inConv.slice(0, limit), inConversationIds, hasRelevanceSignal: inConv.length > 0 };
}

/** Offer the user a route back to a matching note, separately from writable candidates. */
export function readOnlyCorrectionSources(task:Task|null, execution:Task, text:string, actor:MemoryActor) {
  const scope=task ?? execution;
  if(actor.scope!=='full' || scope.meta.conversationOnly==='1' || scope.meta.workspaceOnly==='1') return [];
  const project=projectForTask(scope);
  const query=new Set(terms(text));
  // Older owner notes can have a project derived solely from the working
  // directory. Allow topic disambiguation in an unscoped Talk only when the
  // source still proves that mapping. Never inherit a named project.
  function directoryTopic(note:LongNote) {
    if(task || project.id!=='general' || scope.meta.projectBound==='1') return false;
    const source=db().task(note.source);
    if(!source || source.meta.customCwd!=='1' || source.meta.projectBound==='1' || source.meta.project ||
        source.meta.projectLabel || source.meta.projectId || source.meta.actorScope!=='full' ||
        source.meta.workspaceOnly==='1' || source.meta.conversationOnly==='1') return false;
    return note.project===projectForTask({cwd:source.cwd,meta:{customCwd:'1'}}).id;
  }
  return longNotes().filter(n=>n.origin==='person' && n.recall && !n.deleted &&
    (n.visibility==='global' || n.project===project.id || directoryTopic(n)) && (!task || !ownsMemory(task.id,n)) && memoryOwner(n.source))
    .filter(n=>topicMatchScore(text,n.topic)>=2 || [...new Set(terms(n.text))].filter(k=>query.has(k)).length>=3)
    .slice(0,4).map(n=>{
      const anchor=Number(/^row:(\d+)$/.exec(n.sourceRef ?? '')?.[1]);
      const row=anchor && db().threadRow(anchor);
      return {id:n.id,version:String(n.version),topic:n.topic, row:row && row.delivery==='sent' && row.taskId===n.source && !db().withdrawnBeforeDelivery([row]).size ? row.id : null};
    });
}

function sameConversation(note: LongNote, task: Task): boolean {
  return ownsMemory(task.id, note);
}

/**
 * The person authored a correction of a fact they saved in this conversation.
 *
 * The target must be unambiguous: either exactly one earlier person note carries the retired value,
 * or exactly one shares at least two of the correction's distinctive terms. A missing or ambiguous
 * target is not a fact to save; the semantic decision still owns asking which record was meant.
 * The returned text is the current fact. When the retired value can be replaced in the old wording,
 * the old sentence is kept and only that value changes, so recall never returns both values.
 *
 * `authoritative` is set only after the semantic decision named this turn a correction. The lexical
 * gate below is then skipped because the decision, not a keyword, owns that judgment; the remaining
 * checks still resolve one bounded target and return nothing when the target is missing or ambiguous.
 */
export function personMemoryCorrection(
  task: Task,
  text: string,
  notes: LongNote[] = longNotes(),
  authoritative = false,
): { note: LongNote; text: string; subject: string } | null {
  if (!authoritative && !CORRECTION_WORDS.test(text)) return null;
  if (RECALL_QUESTION.test(text.trim())) return null;
  // "修改"/"更新"/"替换" is ordinary task wording. A remembered fact is only rewritten by an
  // explicit correction, a named retired value, or an explicit replacement clause; a plain
  // "remember that I should update my CV" is a new request, not a rewrite of an older note.
  if (!authoritative && !CORRECTION.test(text) && !EXPLICIT_REPLACEMENT.test(text) && !correctionValues(text).retired.length) return null;
  const candidates = notes.filter((note) => note.origin === "person" && !note.deleted && sameConversation(note, task));
  if (!candidates.length) return null;
  const { next, retired } = correctionValues(text);
  if (retired.length) {
    if (retired.length !== 1 || next.length > 1) return null;
    const matching = candidates.filter((note) => retired.some((token) => replaceToken(note.text, token, "") !== note.text));
    if (matching.length !== 1) return null;
    const target = matching[0]!;
    const replacements = next.filter((token) => token && !retired.includes(token));
    let corrected = target.text;
    for (const token of retired) {
      for (const value of replacements) {
        corrected = replaceToken(corrected, token, value);
      }
    }
    if (corrected !== target.text) {
      let subject = target.subject;
      for (const token of retired) {
        for (const value of replacements) subject = replaceToken(subject, token, value);
      }
      return { note: target, text: corrected.slice(0, 2000), subject: subject.slice(0, 120) };
    }
    const stripped = strippedCorrection(text);
    return stripped ? { note: target, text: stripped, subject: stripped.slice(0, 120) } : null;
  }
  const wanted = new Set(terms(text).filter((term) => term.length >= 2 && !/^\d+$/u.test(term)));
  const shared = candidates.filter((note) => {
    const have = new Set(terms(note.text));
    return [...wanted].filter((term) => have.has(term)).length >= 2;
  });
  if (shared.length !== 1) return null;
  const stripped = strippedCorrection(text);
  return stripped ? { note: shared[0]!, text: stripped, subject: stripped.slice(0, 120) } : null;
}

/** A numeric value is replaced only where it is a whole number, not inside a date or another value. */
function replaceToken(text: string, token: string, value: string): string {
  if (!/^\d+(?:[.,]\d+)?$/u.test(token)) return text.split(token).join(value);
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\d.,])${escaped}(?![\\d.,])`, "gu"), value);
}

/** The correction's own sentence without the command verb and the retired-value clause. */
function strippedCorrection(text: string): string {
  let out = text.trim().replace(CORRECTION, "").trim();
  out = out.replace(/^(?:为|成|是|：|:|，|,)\s*/u, "").trim();
  const cut = out.search(/(?:[,，;；]\s*)?(?:并|并且|且|然后)?\s*(?:替换|取代|覆盖|代替|删掉|删除|去掉|replace|instead\s+of)/iu);
  if (cut > 0) out = out.slice(0, cut).trim().replace(/[,，;；]$/u, "");
  return out.replace(/[,，;；]\s*(?:请)?(?:长期|永久)?记住(?:这点|这一点)?[。.!！]?$/u, "").slice(0, 2000);
}

/**
 * Legacy keyword parser for old direct callers. Production channels and the engine use the
 * validated `understand.memory` structure through `commitSemanticPersonMemory`; do not add a
 * production caller here, because a keyword may not decide a memory write.
 */
export function personMemoryRequest(task: Task, text: string): MemoryWrite | null {
  const request = text.trim();
  const projectCorrection = projectConvention(request);
  if (projectCorrection && /[?？]/u.test(request)) return null;
  const correction = !projectCorrection && CORRECTION.test(request);
  if ((!REMEMBER.test(request) && !projectCorrection && !correction) || RECALL_QUESTION.test(request)) return null;
  // A bare correction must name exactly one earlier person note. It is never saved as a new fact.
  if (correction && !personMemoryCorrection(task, request)) return null;
  const body = request.slice(0, 2000);
  const preference = /(?:偏好|以后|总是|每次|喜欢|习惯|prefer|always|from now on)/iu.test(text);
  return {
    key: `person-${contentHash(body).slice(0, 16)}`,
    subject: projectCorrection?.[1] ?? (task.title || "Person's own words"),
    text: body,
    scope: /(?:这次|本轮|先记着|this (?:turn|conversation)|for now)/iu.test(text) ? "short" : "long",
    visibility: preference && !projectCorrection ? "global" : "project",
    area: areaFor(task, { key: "person", text: body, scope: "long" }, body),
    origin: "person",
    recall: true,
  };
}

function areaFor(task: Task | null, write: MemoryWrite, text: string): MemoryArea {
  if (write.area === "general" || write.area === "research" || write.area === "life") return write.area;
  if (/(?:续租|租房|房东|旅行|机票|酒店|健身|食谱|家人|生活|lease|landlord|flight|hotel|workout|recipe)/iu.test(text)) return "life";
  if (/(?:论文|文献|科研|研究|实验|数据集|paper|research|study|dataset|experiment)/iu.test(text)) return "research";
  if (task?.meta.research === "1" || task?.meta.kind === "article") return "research";
  return "general";
}

// Bind “the previous rule” only to the immediately preceding personal request in this conversation.
// The same explicit preference target must appear in both requests. Never infer a link from the title.
function previousRule(task: Task, write: MemoryWrite, notes: LongNote[], sourceRef: string): string | undefined {
  const correction = /^(?:请)?(?:纠正|更正|修订)([^，。；：:\n]{2,48}的长期约定)[：:]/u.exec(write.text);
  let target: (text: string) => string | undefined;
  if (correction && write.visibility === "project") {
    target = (text) => text.match(/^(?:请)?(?:记住|纠正|更正|修订)([^，。；：:\n]{2,48}的长期约定)[：:]/u)?.[1];
  } else {
    if (write.visibility !== "global" || !/[，。；,;]\s*(?:之前|前面|上面|上一)(?:那一?条|条)规则作废[。！!]?$/u.test(write.text)) return;
    target = (text) => text.match(/以后(?:我的)?([^，。；,;\n]{2,32}?)(?:统一用|统一采用|默认用|默认采用)/u)?.[1];
  }
  const subject = target(write.text);
  if (!subject) return;
  const sourceId = Number(/^row:(\d+)$/.exec(sourceRef)?.[1]);
  const rows = db().threadFor([task.id], 40);
  const prior = rows.reverse().find((row) => row.author === "person" && (!sourceId || row.id < sourceId));
  if (!prior || prior.kind !== "say" || prior.delivery !== "sent" || target(prior.text) !== subject ||
      db().withdrawnBeforeDelivery([prior]).has(prior.id)) return;
  const matches = notes.filter((note) => note.origin === "person" && note.visibility === write.visibility && note.recall &&
    (note.visibility === "global" || note.project === projectForTask(task).id) &&
    note.area === write.area && note.source === safe(task.id) && note.text === prior.text.trim() && note.key.startsWith("person-"));
  const old = matches[0];
  if (!old || matches.length !== 1) return;
  return old.id + "@v" + old.version + "#" + prior.id;
}

/** Legacy direct commit for old callers and tests; production memory writes use the semantic plan. */
export function commitPersonMemory(task: Task, text: string, actor: MemoryActor, sourceRef: string): string[] {
  const write = personMemoryRequest(task, text);
  if (!write) return [];
  const notes = write.scope === "long" ? longNotes() : [];
  // A convention replacement is a separate note tied to the old version by `previousRule`; every
  // other correction rewrites the one note it unambiguously names, so recall cannot return both.
  const correction = write.scope === "long" && !projectConvention(write.text)
    ? personMemoryCorrection(task, write.text, notes)
    : null;
  const effective: MemoryWrite = correction
    ? { ...write, key: correction.note.key, subject: correction.subject || write.subject,
        text: correction.text, scope: "long", visibility: correction.note.visibility, area: correction.note.area }
    : write;
  const project = projectForTask(task).id;
  if (notes.some((note) =>
    note.key === effective.key &&
    note.text === effective.text &&
    note.visibility === effective.visibility &&
    (effective.visibility === "global" || note.project === project),
  )) return [];
  if (effective.scope === "short" && facts(task.id).includes(`${effective.key}:`)) return [];
  const corrects = effective.scope === "long" ? previousRule(task, effective, notes, sourceRef) : undefined;
  return commitMemory(task.id, [effective], actor, { origin: "person", sourceRef, requireDone: false, corrects });
}

/**
 * The semantic memory instruction, not a keyword list, decides whether and how to remember.
 *
 * The program still checks the one thing the model cannot be trusted with: the remembered words must
 * be a substring of the person's own message. The caller separately restricts this to the owner's
 * authorized devices, so an external customer or an external document cannot become the owner's memory.
 *
 * `memory.correction` is the semantic decision that these words replace an earlier note. A false
 * or absent flag always writes a new note, even when the wording looks like a correction; a true
 * flag never writes when no single earlier note can be resolved.
 */
export function commitSemanticPersonMemory(
  task: Task,
  memory: SemanticMemory | null | undefined,
  message: string,
  actor: MemoryActor,
  sourceRef: string,
  resolved?: SemanticMemoryCorrectionTarget | null,
): string[] {
  const live = db().task(task.id);
  if (!memory || memory.scope !== 'long' || !live || live.status === 'cancelled' || live.meta.mergedInto ||
      task.meta.conversationOnly === '1' || live.meta.conversationOnly === '1' || live.meta.actorScope === 'notify' ||
      (actor.scope !== 'standard' && actor.scope !== 'full')) return [];
  const normalize = (input: string) => input.replace(/\s+/g, " ").trim();
  const semanticCorrection = memory.correction === true;
  if (semanticCorrection && resolved !== undefined) {
    // Pure semantic correction path: target and replacement were resolved from authorized
    // candidates and grounded against the person's message without any regex heuristics.
    if (!resolved) return [];
    const inConv = conversationPersonNotes(live).find((note) =>
      note.id === resolved.noteId && note.key === resolved.noteKey && note.version === resolved.baseVersion);
    const liveCandidate = inConv;
    const project = live.meta.projectBound === "1" ? projectForTask(live).id : null;
    const targetNote = liveCandidate &&
      liveCandidate.origin === "person" &&
      !liveCandidate.deleted &&
      liveCandidate.key === resolved.noteKey &&
      liveCandidate.version === resolved.baseVersion &&
      (!project || liveCandidate.visibility === "global" || liveCandidate.project === project)
      ? liveCandidate
      : null;
    if (!targetNote) return [];
    const updated = resolved.updatedText.trim();
    if (!updated || updated.length > 2000 || !resolved.changedTo || !message.includes(resolved.changedTo) || !updated.includes(resolved.changedTo)) return [];
    const topic = resolved.topic?.trim() || memory.topic?.trim() || targetNote.topic;
    if (resolved.mode === "update") {
      const effective: MemoryWrite = {
        key: targetNote.key,
        subject: updated.slice(0, 120),
        topic,
        text: updated,
        scope: "long",
        visibility: targetNote.visibility,
        ...(targetNote.visibility === "project" ? { projectId: targetNote.project, project: targetNote.projectLabel } : {}),
        area: targetNote.area,
        origin: "person",
        recall: true,
      };
      return commitMemory(task.id, [effective], actor, { origin: "person", sourceRef, requireDone: false });
    }
    if (resolved.mode === "supersede") {
      const body = memory.text.trim();
      if (!body || body.length > 2000 || normalize(updated) !== normalize(body)) return [];
      const priorRow = targetNote.sourceRef?.startsWith("row:") ? targetNote.sourceRef.slice(4) : "0";
      const corrects = `${targetNote.id}@v${targetNote.version}#${priorRow}`;
      const write: MemoryWrite = {
        key: `person-${contentHash(body).slice(0, 16)}`,
        subject: body.slice(0, 120),
        topic,
        text: body,
        scope: "long",
        visibility: targetNote.visibility,
        ...(targetNote.visibility === "project" ? { projectId: targetNote.project, project: targetNote.projectLabel } : {}),
        area: targetNote.area,
        origin: "person",
        recall: true,
      };
      return commitMemory(task.id, [write], actor, { origin: "person", sourceRef, requireDone: false, corrects });
    }
    return [];
  }
  const instruction = memory.storageRequest?.trim();
  if (!instruction || instruction.length > 300 || !message.includes(instruction) ||
      !independentStorageSpans(message,instruction,memory.text)) return [];
  const body = memory.text.trim();
  if (!body || body.length>2000 || !normalize(message).includes(normalize(body))) return [];
  const write: MemoryWrite = {
    key: `person-${contentHash(body).slice(0, 16)}`,
    // A task title can include private, unrelated parts of a mixed request.
    subject: body.slice(0, 120),
    ...(memory.topic ? { topic: memory.topic } : {}),
    text: body,
    scope: memory.scope,
    visibility: memory.visibility,
    area: memory.area,
    origin: "person",
    recall: true,
  };
  const notes = write.scope === "long" ? longNotes() : [];
  const convention = !!projectConvention(write.text);
  // A model may copy only the new value as the remembered words. The person's full message still
  // names the correction, so it is the fallback when the memory text alone names no target.
  const correction = write.scope === "long" && !convention && semanticCorrection
    ? personMemoryCorrection(task, write.text, notes, true)
      ?? (normalize(write.text) === normalize(message)
        ? null
        : personMemoryCorrection(task, message, notes, true))
    : null;
  if (!correction) {
    // A semantic correction that names no single note must not be saved as a second fact. When the
    // flag is false the same words are a new note, because the validated decision owns that call.
    if (write.scope === "long" && !convention && semanticCorrection) return [];
    // `previousRule` retires an older note. Only the semantic correction flag, never a matching
    // convention phrase, may turn this write into a retirement. A correction that resolves no
    // target writes nothing, including a convention whose prior rule is absent.
    const corrects = write.scope === "long" && semanticCorrection ? previousRule(task, write, notes, sourceRef) : undefined;
    if (write.scope === "long" && semanticCorrection && !corrects) return [];
    return commitMemory(task.id, [write], actor, { origin: "person", sourceRef, requireDone: false, corrects });
  }
  const effective: MemoryWrite = {
    ...write, key: correction.note.key, subject: correction.subject || write.subject,
    text: correction.text, scope: "long", visibility: correction.note.visibility, area: correction.note.area,
  };
  const corrects = previousRule(task, effective, notes, sourceRef);
  return commitMemory(task.id, [effective], actor, { origin: "person", sourceRef, requireDone: false, corrects });
}

function oneLine(text: string, max: number): string {
  return redactCredentials(text).replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, max);
}

function candidateDetails(task: Task, write: MemoryWrite) {
  const text = redactCredentials(cleanKnowledgeText(write.text)).slice(0, 2000);
  const area = areaFor(task, write, text);
  const visibility = write.visibility === "global" ? "global" as const : "project" as const;
  const project = write.project ? projectIdForLabel(write.project) : projectForTask(task);
  const identity = JSON.stringify([memoryOwner(task.id) ?? task.id, visibility === "global" ? "global" : project.id, area, text.replace(/\s+/g, " ")]);
  const id = `mc_${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
  return { id, text, area, visibility, project };
}

export function memoryProposalDecision(task: Task, write: MemoryWrite): "accept" | "reject" | null {
  const { id } = candidateDetails(task, write);
  return db().memoryCandidateDecision(id);
}

function proposeLongMemory(task: Task, write: MemoryWrite, origin: MemoryOrigin, sourceRef: string): void {
  const { id, text, area, visibility, project } = candidateDetails(task, write);
  const key = oneLine(write.key, 120);
  if (!key || !text || write.recall === false) return;
  const source = oneLine(sourceRef, 300) || task.id;
  const candidate: MemoryCandidate = {
    id, taskId: task.id, createdAt: Date.now(),
    write: {
      key, subject: oneLine(write.subject ?? key, 120), text, scope: "long", visibility,
      project: write.project ? project.label : undefined, area, origin, sourceRef: source,
    },
  };
  if (db().putMemoryCandidate(candidate)) {
    db().event(task.id, null, { kind: "memory", action: "candidate", id, key, origin, area, source: task.id });
  }
}

export function reviewMemoryCandidate(
  id: string,
  review: { action: "accept" | "reject"; text?: string; area?: MemoryArea; visibility?: "project" | "global" },
  actor: MemoryActor,
): void {
  const store = db();
  store.tx(() => {
    const candidate = store.memoryCandidate(id);
    if (!candidate) return null;
    const { taskId, write } = candidate;
    const rowId = /^row:(\d+)$/.exec(write.sourceRef)?.[1];
    const row = rowId ? store.threadRow(Number(rowId)) : null;
    const resolvedTaskId = row?.taskId ?? taskId;
    const task = store.task(resolvedTaskId);
    let savedKey: string | null = null;
    if (review.action === "accept") {
      if (!task || !ownsMemory(taskId,{source:resolvedTaskId,sourceRef:write.sourceRef})) throw new Error("the source conversation is unavailable");
      const text = redactCredentials(cleanKnowledgeText(review.text ?? write.text)).slice(0, 2000);
      if (!text) throw new Error("the memory text is empty");
      const visibility = review.visibility ?? write.visibility;
      const area = review.area ?? write.area;
      const project = visibility === "global" ? "global" : write.project ? projectIdForLabel(write.project).id : projectForTask(task).id;
      const notes = longNotes().filter((note) => note.project === project && note.visibility === visibility);
      const identical = notes.find((note) => ownsMemory(taskId,note) && note.text.trim() === text && note.area === area && note.recall);
      savedKey = identical?.key ?? (notes.some((note) => note.key === write.key) ? `${write.key.slice(0, 90)}-${id.slice(3, 19)}` : write.key);
      if (!identical) {
        if (notes.some((note) => note.key === savedKey)) throw new Error("an existing memory has this key");
        const origin = text === write.text ? write.origin ?? "model" : "person";
        const paths = commitMemory(resolvedTaskId, [{ ...write, key: savedKey, text, area, visibility }], actor, {
          origin, sourceRef: write.sourceRef, requireDone: false, approved: true,
        });
        if (!paths.length || !longNotes().some((note) => note.id === basename(paths[0]!, ".md") && note.text.trim() === text && note.recall)) {
          throw new Error("the memory could not be saved");
        }
      }
    }
    const source = write.sourceRef.startsWith("library:") ? store.savedSource(write.sourceRef.slice(8)) : null;
    if (source?.articleMemory?.status === "review" && source.articleMemory.key === write.key) {
      const { saveArticleMemoryState } = require("./article-memory") as typeof import("./article-memory");
      saveArticleMemoryState(source, {
        status: savedKey ? "saved" : "not_requested", key: savedKey,
        updatedAt: Date.now(), verifiedAt: null, queries: [], error: null,
      });
    }
    store.resolveMemoryCandidate(id, review.action);
    store.ledger({ taskId: resolvedTaskId, runId: null, action: `memory.candidate.${review.action}`, initiator: "person", device: actor.device, detail: { id } });
  });
}

/** A journaled target is written with the same separators the platform used at intake. */
function normalizedTarget(value: string): string {
  return value.split(/[\\/]+/).join("/");
}

/** The effect is durable in the journal even when the transaction has not applied the file yet. */
function pendingMemoryTarget(path: string): boolean {
  try {
    const target = normalizedTarget(relative(memoryDir(), path));
    return db().memoryEffects("pending", 1_000).some((row) => normalizedTarget(row.target) === target);
  } catch {
    return false;
  }
}

/**
 * A person's memory is acknowledged only after the words are either visible in the store or durable in
 * the effect journal. `remember` returns a path before a deferred transaction writes it, and a skipped
 * effect leaves the old note untouched; neither may be reported as "remembered".
 */
function personWriteAccepted(taskId: string, write: MemoryWrite, path: string): boolean {
  const text = redactCredentials(cleanKnowledgeText(write.text)).slice(0, 2000).trim();
  if (write.scope === "short") {
    return facts(taskId).includes(`${safe(write.key)}: ${text.replace(/\n/g, " ")}`) || pendingMemoryTarget(path);
  }
  const id = basename(path, ".md");
  if (longNotes().some((note) => note.id === id && note.text.trim() === text)) return true;
  return pendingMemoryTarget(path);
}

export function commitMemory(taskId: string, writes: MemoryWrite[], actor: MemoryActor, opts: { origin?: MemoryOrigin; sourceRef?: string; requireDone?: boolean; approved?: boolean; corrects?: string } = {}): string[] {
  if(!db().db.inTransaction && writes.some(w=>w.scope==='long') && selectedLongNoteBackend(memoryDir())==='sqlite')
    return db().db.transaction(()=>commitMemory(taskId,writes,actor,opts)).immediate();
  const task = db().task(taskId);
  const requireDone = opts.requireDone ?? true;
  if (!task || !memoryOwner(taskId) || (requireDone && task.status !== 'done')) return [];
  // Local corrections already belong to versioned conversation state.
  // A second, unversioned task fact could outlive an override or reintroduce
  // retired values. Check the host's source, not a model-proposed reference.
  if (writes.length && (opts.origin ?? 'model') === 'model') {
    const source = opts.sourceRef?.match(/^row:(\d+)$/);
    const row = source ? db().threadRow(Number(source[1])) : db().threadFor([taskId], 40)
      .findLast(r => r.author === 'person' && r.kind !== 'card' && r.delivery !== 'suppressed');
    const scope = row?.taskId === taskId ? correctionScopeOf(row) : undefined;
    if (scope === 'turn' || scope === 'conversation') return [];
  }
  const committed: string[] = [];
  let short=0;
  const origin=opts.origin ?? 'model';
  for (const write of writes) {
    if (!write.text.trim()) continue;
    // Standalone Talk already has versioned short-term state. A second copy
    // in the task facts file cannot track subsequent corrections or removals.
    if (origin==='model' && write.scope==='short' && task?.role==='chat' && !task.parentId) continue;
    const visibility = write.visibility ?? (write.scope === "long" ? "project" : write.visibility);
    const sourceRef = opts.sourceRef ?? write.sourceRef ?? taskId;
    if (!ownsMemory(taskId, {source:taskId, sourceRef})) continue;
    if (write.scope === "long" && origin !== "person" && !opts.approved) {
      if (task) proposeLongMemory(task, write, origin, sourceRef);
      continue;
    }
    const stored: MemoryWrite = {
      ...write,
      visibility,
      area: areaFor(task, write, write.text),
      origin,
      sourceRef,
      recall: write.recall !== false,
    };
    const path = remember(taskId, stored, origin === "person" ? opts.corrects : undefined);
    if (path && (origin !== "person" || personWriteAccepted(taskId, stored, path))) {
      committed.push(path);
      if (write.scope==='short') short++;
      db().event(taskId, null, {
        kind: "memory",
        action: "commit",
        id: write.scope === "long" ? basename(path, ".md") : write.key,
        key: write.key,
        origin,
        area: areaFor(task, write, write.text),
        source: taskId,
        ...(sourceRef ? { reason: sourceRef } : {}),
      });
    }
  }
  if (committed.length) {
    const initiator=origin==='person' || (opts.approved && actor.device!=='engine') ? 'person' : 'engine';
    db().ledger({ taskId, runId:null, action:'memory.commit', initiator, device:actor.device,
      detail:{count:committed.length,origin,short,long:committed.length-short} });
  }
  return committed;
}

/** Candidates wait in host-owned task meta until the producing work is accepted. */
export function stageMemory(task: Task, writes: MemoryWrite[], sourceRef: string, origin: MemoryOrigin = "model"): void {
  const current = db().task(task.id) ?? task;
  let previous: MemoryWrite[] = [];
  try {
    previous = stagedWrites((JSON.parse(current.meta.pendingMemory ?? "{}") as { writes?: unknown }).writes);
  } catch {}
  const merged = new Map<string, MemoryWrite>();
  for (const write of [...previous, ...stagedWrites(Array.isArray(writes) ? writes : [])]) {
    if (!write.text.trim()) continue;
    const fromPrevious = previous.includes(write);
    const normalized = {
      ...write, text: redactCredentials(cleanKnowledgeText(write.text)).slice(0, 2000),
      origin: fromPrevious ? (write.origin === 'plugin' ? 'plugin' as const : 'model' as const) : origin,
      sourceRef: fromPrevious || origin === "plugin" ? write.sourceRef ?? sourceRef : sourceRef,
      recall: write.recall !== false,
    };
    const project = normalized.visibility === "global" ? "global" : normalized.project ?? projectForTask(current).id;
    merged.set(JSON.stringify([normalized.key, normalized.scope, project]), normalized);
  }
  const accepted = [...merged.values()];
  if (!accepted.length) {
    if (!current.meta.pendingMemory) return;
    const meta = { ...current.meta };
    delete meta.pendingMemory;
    db().patchTask(task.id, { meta });
    return;
  }
  db().patchTask(task.id, { meta: { ...current.meta, pendingMemory: JSON.stringify({ writes: accepted, origin, sourceRef }) } });
}

export function commitStagedMemory(taskId: string, actor: MemoryActor): string[] {
  const task = db().task(taskId);
  if (!task?.meta.pendingMemory || task.status !== "done") return [];
  let pending: { writes?: MemoryWrite[]; origin?: MemoryOrigin; sourceRef?: string };
  try {
    pending = JSON.parse(task.meta.pendingMemory) as typeof pending;
  } catch {
    const meta = { ...task.meta };
    delete meta.pendingMemory;
    db().patchTask(taskId, { meta });
    return [];
  }
  const writes = stagedWrites(pending.writes);
  const committed = writes.flatMap((write) => commitMemory(taskId, [write], actor, {
    origin: write.origin === "plugin" || pending.origin === "plugin" && !write.origin ? "plugin" : "model",
    // Only plugin entries can carry a host-supplied library or capability reference.
    // Model proposals must keep the envelope's trusted source.
    sourceRef: write.origin === 'plugin' ? write.sourceRef ?? pending.sourceRef : pending.sourceRef,
  }));
  const meta = { ...task.meta };
  delete meta.pendingMemory;
  db().patchTask(taskId, { meta });
  return committed;
}

function notePath(id: string): string | null {
  const note = longNotes().find((item) => item.id === id);
  return note ? join(memoryDir(), "long", "notes", `${note.id}.md`) : null;
}

function replaceMeta(raw: string, values: Record<string, string>): string {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  if (!match) throw new Error("this memory note has no editable metadata");
  const lines = match[1]!.split("\n").map((line) => {
    const at = line.indexOf(":");
    if (at < 0) return line;
    const key = line.slice(0, at).trim();
    return values[key] === undefined ? line : `${key}: ${values[key]}`;
  });
  for (const [key, value] of Object.entries(values)) if (!lines.some((line) => line.startsWith(`${key}:`))) lines.push(`${key}: ${value}`);
  return `---\n${lines.join("\n")}\n---\n${raw.slice(match[0].length)}`;
}

function revise(id: string, values: Record<string, string>, text: string | null, actor: MemoryActor, actions: MemoryRevision["action"] | MemoryRevision["action"][], externalHash?:string): void {
  const sqlite=selectedLongNoteBackend(memoryDir())==='sqlite';
  if(sqlite && !db().db.inTransaction) return db().db.transaction(()=>revise(id,values,text,actor,actions,externalHash)).immediate();
  const priorNote = longNotes().find(item => item.id === id);
  if (!priorNote) throw new Error("no such memory note");
  const path = notePath(id);
  if (!path) throw new Error("no such memory note");
  const current = sqlite ? committedNoteText(id) : readFileSync(path, "utf8");
  const changed = [...new Set(Array.isArray(actions) ? actions : [actions])];
  const action = changed[0]!;
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(current);
  if (!match) throw new Error("this memory note has no editable metadata");
  if (priorNote.deleted && action !== "restore") throw new Error("restore the deleted note before editing");
  if (action === "restore" && !priorNote.deleted) throw new Error("the note has not been deleted");
  const body = text === null ? current.slice(match[0].length) : `${text.trim().slice(0, 2000)}\n`;
  const history = join(memoryDir(), "long", "history", `${id}.md`);
  const prior = !sqlite && existsSync(history) ? readFileSync(history, "utf8") : "";
  const at = new Date().toISOString();
  if (!sqlite) writeAtomic(history, prior + changed.map((entry) => `## ${at} · ${entry} by ${actor.device}\n\n${current.trim()}\n\n`).join(""));
  // Mask derived evidence and invalidate cursors before publishing a changed file.
  invalidateNoteKnowledge(priorNote, `memory.${changed.join("+")}`);
  // Answer snapshots and task briefs are copies of the old wording; drop them with the graph.
  try {
    const { dropDerivedCaches } = require("./governance/rebuild") as typeof import("./governance/rebuild");
    dropDerivedCaches(id);
  } catch {}
  // Derived body excerpts belong only to note metadata, never to the action ledger.
  const labels=text===null ? {} : correctedNoteLabels(priorNote,body.trim());
  const revised = replaceMeta(current.slice(0, match[0].length) + body, { ...labels, ...values, updated: new Date().toISOString(), version: String(Number(/version:\s*(\d+)/.exec(current)?.[1] ?? 1) + 1) });
  if (sqlite) {
    const published = publishLongNoteText(id, revised, priorNote.version, memoryDir(),undefined,externalHash);
    if (!published.ok) throw new Error(`memory changed during revise: ${published.reason}`);
  } else {
    writeAtomic(path, revised);
    const nextVersion = Number(/version:\s*(\d+)/.exec(revised)?.[1] ?? priorNote.version + 1);
    const vis = values.visibility ?? priorNote.visibility;
    const proj = values.project ?? priorNote.project;
    const scope = vis === "global" || proj === "global" || proj === "general" ? "global" : `project:${proj}`;
    try {
      publishMemoryRevision({
        id,
        kind: "note",
        retention: "long",
        scope,
        project: proj,
        version: nextVersion,
        digest: digestContent(revised),
        locator: `long/notes/${id}.md`,
      });
    } catch {}
  }
  const finalDeleted = values.deleted !== undefined ? values.deleted === "true" : !!priorNote.deleted;
  const finalRecall = values.recall !== undefined ? values.recall === "true" : priorNote.recall;
  const nextNoteVersion = String(priorNote.version + 1);
  if (finalDeleted || !finalRecall) {
    revokeMemoryObject(memoryObjectId("note", id), {
      status: "withdrawn",
      reason: `memory.${changed.join("+")}`,
    });
  } else {
    try {
      invalidateMemoryDependents(memoryObjectId("note", id), {
        action: "update",
        reason: `memory.${changed.join("+")}`,
      });
    } catch {}
  }
  // Propagate transitive invalidation to all dependent session working-state facts & warm caches (Layer 1 / BUG-04, BUG-08).
  try {
    invalidateWorkingStateForDependency("note", id, `memory.${changed.join("+")}`, {
      hardBlock: finalDeleted || !finalRecall,
      newVersion: nextNoteVersion,
    });
    invalidateContextCache();
  } catch {}
  const source = /^source:\s*(\S+)/m.exec(current)?.[1] ?? "";
  const taskId = db().task(source) ? source : null;
  for (const entry of changed) db().ledger({ taskId, runId: null, action: `memory.${entry}`, initiator: "person", device: actor.device, detail: { id, ...values, ...(sqlite?{backend:'sqlite',version:priorNote.version+1}:{}) } });
  const origin = /^origin:\s*(.+)$/m.exec(revised)?.[1];
  const area = /^area:\s*(.+)$/m.exec(revised)?.[1];
  db().event(taskId ?? "", null, { kind: "memory", action: action === "correct" ? "correct" : "recall-control", id, key: /^key:\s*(.+)$/m.exec(revised)?.[1] ?? id, origin: origin === "person" || origin === "plugin" ? origin : "legacy", area: area === "research" || area === "life" ? area : "general", source, reason: changed.map((entry) => `memory.${entry}`).join(", ") });
  if(!sqlite) rebuildManifest();
  // Rebuild only after invalidation, so an old quote cannot survive an edit or a recall change.
  try {
    const { indexKnowledgeNote } = require("./knowledge/extract") as typeof import("./knowledge/extract");
    indexKnowledgeNote(id, { force: true });
    const { ingestKnowledgeGraph } = require("./knowledge/ingest") as typeof import("./knowledge/ingest");
    ingestKnowledgeGraph({ source: { kind: "note", id } });
  } catch {}
  const note = longNotes().find((item) => item.id === id);
  if (note) {
    const { notifyMemoryRevision } = require("./capabilities/registry") as typeof import("./capabilities/registry");
    notifyMemoryRevision(note);
  }
}

/**
 * Invalidates what was derived from one long note.
 *
 * A migrated Wiki page cites the note's source task, not the note, so the task is passed as a related
 * source; `retirePageEvidence` only accepts it for a page whose current revision came from the
 * migration. Other pages that cite the same task are left alone.
 */
function invalidateNoteKnowledge(note: LongNote, reason: string): void {
  invalidateKnowledgeSource({
    sourceKind: "note", sourceId: note.id,
    relatedSources: note.source ? [{ kind: "task", id: note.source }] : [], reason,
  });
}

export function acceptExternalNoteEdit(id:string,baseVersion:number,actor:MemoryActor) {
  if(actor.scope!=='full' || selectedLongNoteBackend(memoryDir())!=='sqlite') throw Error('Full access and SQLite notes required');
  db().db.transaction(()=>{
    const {body,digest}=externalNoteBody(id,memoryDir(),baseVersion);
    revise(id,{origin:'person',sourceRef:''},redactCredentials(cleanKnowledgeText(body)),actor,'correct',digest);
  }).immediate();
}

export function correctMemory(id: string, text: string, actor: MemoryActor): void {
  text = cleanKnowledgeText(text);
  if (!text.trim()) throw new Error("the corrected memory is empty");
  revise(id, { origin: "person", sourceRef: "" }, text, actor, "correct");
}

export function memoryRevisions(id: string): MemoryRevision[] {
  const note = longNotes().find((item) => item.id === id);
  if (!note) throw new Error("no such memory note");
  const revisions: MemoryRevision[] = [];
  const events=db().db.query(`SELECT id,ts,action,device FROM ledger WHERE action IN
    ('memory.correct','memory.scope','memory.recall','memory.area','memory.delete','memory.restore')
    AND json_extract(detail,'$.id')=? AND json_extract(detail,'$.backend')='sqlite'`).all(id) as
    {id:number;ts:number;action:string;device:string}[];
  for(const event of events)revisions.push({id:`${id}-sql-${event.id}`,at:event.ts,action:event.action.slice(7) as MemoryRevision['action'],device:event.device,before:null,after:null});
  try {
    const raw = readFileSync(join(memoryDir(), "long", "history", `${note.id}.md`), "utf8");
    for (const match of raw.matchAll(/^## (.+?) · (correct|scope|recall|area|delete|restore) by (.+)$/gmu)) {
      const at = Date.parse(match[1]!);
      if (!Number.isFinite(at)) continue;
      revisions.push({ id: `${note.id}-${at}-${revisions.length}`, action: match[2] as MemoryRevision["action"], at, device: match[3]!, before: null, after: null });
    }
  } catch { /* No legacy revisions for a note created in SQLite. */ }
  return revisions.sort((a,b)=>b.at-a.at);
}

/** Restore keeps recall off until the person reviews scope and explicitly enables it. */
export function setMemoryDeleted(id: string, deleted: boolean, actor: MemoryActor): void {
  if (actor.scope !== "full") throw new Error("full access required");
  revise(id, { deleted: String(deleted), recall: "false" }, null, actor, deleted ? "delete" : "restore");
}

export function controlMemory(id: string, patch: { recall?: boolean; visibility?: "project" | "global"; area?: MemoryArea }, actor: MemoryActor): void {
  const note = longNotes().find((item) => item.id === id);
  if (!note) throw new Error("no such memory note");
  const values: Record<string, string> = {};
  const actions: MemoryRevision["action"][] = [];
  if (patch.recall !== undefined) values.recall = String(patch.recall);
  if (patch.recall !== undefined && patch.recall !== note.recall) actions.push("recall");
  if (patch.visibility) {
    values.visibility = patch.visibility;
    const path = notePath(id);
    if (!path) throw new Error("no such memory note");
    const currentProject = note.project;
    const sourceProject = note.source ? db().task(note.source) : null;
    const project = currentProject && currentProject !== "global"
      ? { id: currentProject, label: note.projectLabel }
      : sourceProject ? projectForTask(sourceProject) : { id: "general", label: "General" };
    values.project = patch.visibility === "global" ? "global" : project.id;
    values.projectLabel = patch.visibility === "global" ? "Global" : project.label;
    if (patch.visibility !== note.visibility) actions.push("scope");
  }
  if (patch.area) {
    values.area = patch.area;
    if (patch.area !== note.area) actions.push("area");
  }
  if (!actions.length) return;
  revise(id, values, null, actor, actions);
}

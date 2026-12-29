/**
 * One authorized reading of a person's own record for a personal question.
 *
 * The answer path has several owners of "what do we know about me": standing instructions, long
 * notes, the knowledge graph, previous conversations, their task summaries and the recommendations
 * an earlier answer made. They store different things with different authority. This module reads
 * them through one grant and returns the same small evidence contract instead of teaching every
 * caller how each store spells "the person said this".
 *
 * Three rules are load-bearing.
 *
 * - A record's own metadata decides whether it is the person's words, a record of something they
 *   did, or a model's conclusion. No sentence is classified here: a note carries `origin`, a message
 *   carries `author`, a graph claim carries `statement.attribution`, and a topic finding carries
 *   `origin` plus `basis`. A personal question is therefore visible from the record's role, not from
 *   a question-mark test.
 * - Nothing is returned until it is re-read against the current grant and the current version of
 *   the record. A note, message, source, graph object, wiki page or topic that changed after the
 *   retriever saw it is dropped rather than returned with a stale locator.
 * - A future semantic retriever may propose ids only. Its ids go through the same revalidation, so a
 *   vector hit cannot turn a missing record into evidence or widen a scope.
 */
import { allows, type Grant } from "../context/scope";
import { contentHash } from "../hash";
import { knowledgeNode, knowledgeQuery, type KnowledgeNode } from "../knowledge/graph";
import { retrieve, type RetrievalHit } from "../knowledge/retrieve";
import { authorizeResearchSource } from "../knowledge/source-service";
import { conversationScope, personalScope, projectScope, readTopic, recentTopics, verifyTopic, type RecentTopic } from "../recent-topic";
import { db } from "../store";
import type { SavedSource, Task, ThreadRow } from "../types";
import { instructionsBody, longNote, projectIdForLabel, type LongNote } from "../wake/memory";
import { readablePages, type WikiPage } from "../wiki";
import { taskVisible } from "./history";
import { recommendationItems } from "./recommendations";
import { matchCount } from "./topic";

export type PersonalEvidenceBasis = "explicit" | "observed" | "derived";

/** What the evidence is about, from the record's own kind rather than from the question. */
export type PersonalEvidenceKind = "profile" | "opinion" | "recommendation" | "question" | "activity" | "record";

/** The store the evidence came from; `record` is the precise object a revalidation opens. */
export type PersonalEvidenceRecord = "profile" | "note" | "message" | "source" | "graph" | "wiki" | "topic" | "task" | "recommendation";

export type PersonalEvidenceAuthor = "user" | "vicbot" | "model" | "plugin" | "source" | "inferred" | "unknown";

export type PersonalEvidenceVerification =
  | "confirmed"
  | "recorded"
  | "inferred"
  | "proposed"
  | "disputed"
  | "rejected"
  | "reported"
  | "synthesized"
  | "external"
  | "superseded"
  | "unconfirmed"
  | "unknown";

/**
 * One item of personal evidence.
 *
 * `text` is a bounded excerpt of the record, never a new summary. `basis` says how the record knows
 * it; the extra fields keep the provenance a plan or a renderer needs to distinguish an old assistant
 * guess from the person's own writing without inspecting the words.
 */
export interface PersonalEvidence {
  /** Stable locator. The prefix names the record a verifier must reopen. */
  id: string;
  text: string;
  /** `explicit` is the person's own writing or confirmed statement; `observed` is an activity; `derived` is a model conclusion. */
  basis: PersonalEvidenceBasis;
  /** The store name, suitable for display diagnostics. */
  source: string;
  at?: number;
  kind?: PersonalEvidenceKind;
  record?: PersonalEvidenceRecord;
  author?: PersonalEvidenceAuthor;
  /** The record's own origin/attribution string, kept verbatim for audit. */
  origin?: string;
  /** The record's own role, kept verbatim (`question`, `decision`, `conclusion`, `note`, ...). */
  role?: string;
  verification?: PersonalEvidenceVerification;
  /** True only when the record itself marks a question; never inferred from the wording. */
  question?: boolean;
  /** True only when the record's own basis says it asserts something. */
  assertive?: boolean;
  scope?: string;
  /** The version a later read must still match. */
  version?: string;
  taskId?: string;
  row?: number;
  ref?: string;
  /** The activity this record proves, when it proves one. */
  activity?: string;
  /** True for a saved library row; a save is not a reading. */
  saved?: boolean;
  revision?: number;
  grantRevision?: number;
  /** Retrieval's own reason, when the evidence came from the unified search. */
  why?: string[];
  /** Retrieval's own score, when one exists. Never used as a permission signal. */
  score?: number;
}

/** A retriever may propose only an id; the canonical record is read back before it is returned. */
export type PersonalEvidenceProposal = Pick<PersonalEvidence, "id"> & Partial<PersonalEvidence>;

export interface PersonalEvidenceInput {
  text: string;
  grant: Grant;
  /** The channel's own visibility rule, applied after the grant, never instead of it. */
  allowTask: (task: Task | null) => boolean;
  terms: string[];
  limit?: number;
}

export interface PersonalRetrieverContext {
  text: string;
  terms: string[];
  grant: Grant;
  allowTask: (task: Task | null) => boolean;
  limit: number;
  now: number;
}

/**
 * A named source of personal evidence.
 *
 * `retrieve` is the ordinary path. `recall` is the optional future semantic path: it may return
 * evidence with only an id, but every id is revalidated against its record before the collector keeps
 * it. A retriever may also add its own `verify` check; the collector runs both.
 */
export interface PersonalRetriever {
  id: string;
  retrieve?(context: PersonalRetrieverContext): PersonalEvidenceProposal[] | Promise<PersonalEvidenceProposal[]>;
  recall?(context: PersonalRetrieverContext): PersonalEvidenceProposal[] | Promise<PersonalEvidenceProposal[]>;
  verify?(evidence: PersonalEvidenceProposal, context: PersonalRetrieverContext): boolean | Promise<boolean>;
}

export interface PersonalEvidenceOptions {
  /** Replace the default readers, for a test or a host that owns a different record. */
  retrievers?: readonly PersonalRetriever[];
  /** Optional semantic recall. Its ids are revalidated exactly like every other id. */
  semantic?: PersonalRetriever;
  now?: number;
}

export interface PersonalEvidenceVerifyInput {
  grant: Grant;
  allowTask?: (task: Task | null) => boolean;
  /** Used only to reopen a recommendation entry from its host row. */
  text?: string;
  terms?: string[];
}

export interface PersonalEvidenceVerificationResult {
  ok: boolean;
  id: string;
  reason: string | null;
  grantRevision: number;
  /** The canonical current record, when the check passed. */
  current?: PersonalEvidence;
}

interface ResolveInput {
  grant: Grant;
  allowTask: (task: Task | null) => boolean;
  text: string;
  terms: string[];
}

interface Candidate {
  evidence: PersonalEvidence;
  order: number;
}

const MAX_EVIDENCE = 50;
const DEFAULT_LIMIT = 12;

function limitOf(value: number | undefined): number {
  const wanted = value === undefined || !Number.isFinite(value) ? DEFAULT_LIMIT : Math.floor(value);
  return Math.max(1, Math.min(wanted, MAX_EVIDENCE));
}

/** Flatten a record excerpt without turning line structure into added facts. */
function oneLine(value: string, max = 600): string {
  let text = value.replaceAll("\r", " ").replaceAll("\n", " ").replaceAll("\t", " ").trim();
  while (text.includes("  ")) text = text.replaceAll("  ", " ");
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function authorOf(origin: string): PersonalEvidenceAuthor {
  switch (origin) {
    case "person":
    case "user":
    case "confirmed-term":
      return "user";
    case "host":
    case "worker":
      return "vicbot";
    case "article":
      return "source";
    case "model":
      return "model";
    case "plugin":
      return "plugin";
    case "source":
    case "external":
      return "source";
    case "inferred":
    case "inferred-term":
      return "inferred";
    default:
      return "unknown";
  }
}

function basisOf(origin: string): PersonalEvidenceBasis {
  return origin === "person" || origin === "user" || origin === "confirmed-term" ? "explicit" : "derived";
}

function graphVerification(value: KnowledgeNode["verification"]): PersonalEvidenceVerification {
  return value;
}

function noteScopes(note: Pick<LongNote, "visibility" | "project" | "projectLabel">, owner: string): string[] {
  if (note.visibility === "global" || note.project === "general" || note.project === "global") return [personalScope(owner)];
  const scopes = [projectScope(note.project)];
  if (note.projectLabel) {
    try {
      if (projectIdForLabel(note.projectLabel).id === note.project) scopes.push(projectScope(note.projectLabel));
    } catch {}
  }
  return [...new Set(scopes)];
}

function noteVisible(note: LongNote, grant: Grant): string | null {
  if (note.deleted || !note.recall) return null;
  return noteScopes(note, grant.userId).find((scope) => grant.scopes.includes(scope)) ?? null;
}

/** A scope the evidence can actually carry: never one the grant does not hold. */
function scopeForTask(task: Task | null, grant: Grant): string {
  const personal = personalScope(grant.userId);
  if (grant.scopes.includes(personal)) return personal;
  if (task) {
    const root = task.rootId || task.id;
    for (const scope of [conversationScope(root), conversationScope(task.id)]) {
      if (scope && grant.scopes.includes(scope)) return scope;
    }
    const project = (task.meta.project ?? "").trim();
    if (project && grant.scopes.includes(projectScope(project))) return projectScope(project);
  }
  return grant.scopes[0] ?? "";
}

function profileEvidence(grant: Grant): PersonalEvidence | null {
  if (!allows(grant, { scope: personalScope(grant.userId), capability: "read" })) return null;
  const text = instructionsBody();
  if (!text) return null;
  return {
    id: "profile:instructions",
    text: oneLine(text, 2000),
    basis: "explicit",
    source: "profile",
    kind: "profile",
    record: "profile",
    author: "user",
    origin: "person",
    role: "instruction",
    verification: "confirmed",
    question: false,
    assertive: true,
    scope: personalScope(grant.userId),
    version: contentHash(text),
    grantRevision: grant.revision,
  };
}

function noteEvidence(note: LongNote, grant: Grant): PersonalEvidence | null {
  const scope = noteVisible(note, grant);
  if (!scope) return null;
  const origin = note.origin;
  return {
    id: `note:${note.id}`,
    text: oneLine(note.text || note.subject || note.key, 2000),
    basis: basisOf(origin),
    source: "note",
    kind: note.area === "life" ? "profile" : "opinion",
    record: "note",
    author: authorOf(origin),
    origin,
    role: "note",
    verification: origin === "person" ? "confirmed" : "recorded",
    question: false,
    assertive: true,
    scope,
    version: String(note.version),
    at: Date.parse(note.updated) || undefined,
    ref: note.id,
    grantRevision: grant.revision,
  };
}

function messageEvidence(row: ThreadRow, grant: Grant, allowTask: (task: Task | null) => boolean): PersonalEvidence | null {
  if (row.delivery !== "sent") return null;
  if (db().withdrawnBeforeDelivery([row]).has(row.id)) return null;
  const task = row.taskId ? db().task(row.taskId) : null;
  if (!taskVisible(task, grant, allowTask)) return null;
  const origin = row.author;
  return {
    id: `message:${row.id}`,
    text: oneLine(row.text, 2000),
    basis: origin === "person" ? "explicit" : "derived",
    source: "message",
    kind: "record",
    record: "message",
    author: authorOf(origin),
    origin,
    role: row.kind,
    verification: origin === "person" ? "recorded" : "reported",
    scope: scopeForTask(task, grant),
    version: String(row.id),
    at: row.ts,
    taskId: row.taskId ?? undefined,
    row: row.id,
    grantRevision: grant.revision,
  };
}

/** A saved row is evidence that a save happened; the library's own display path stays with the caller. */
function sourceEvidence(source: SavedSource, grant: Grant, allowTask: (task: Task | null) => boolean): PersonalEvidence | null {
  const auth = authorizeResearchSource(source, grant, allowTask);
  if (!auth.allowed) return null;
  const rootTask = source.rootId ? db().task(source.rootId) : null;
  const title = typeof source.title === "string" ? source.title.trim() : "";
  const note = typeof source.note === "string" ? source.note.trim() : "";
  const text = [title, note].filter(Boolean).join(" ") || source.url;
  const scope = grant.scopes.includes(auth.scope) ? auth.scope : scopeForTask(rootTask, grant);
  const savedByUser = source.origin === "manual";
  return {
    id: `source:${source.id}`,
    text: oneLine(text, 2000),
    basis: savedByUser ? "observed" : "derived",
    source: "library",
    kind: "record",
    record: "source",
    author: savedByUser ? "user" : "vicbot",
    origin: source.origin,
    role: "saved",
    verification: "external",
    question: false,
    assertive: false,
    activity: "saved",
    saved: true,
    scope,
    version: String(source.updatedAt || source.createdAt),
    at: source.createdAt,
    ref: source.id,
    grantRevision: grant.revision,
  };
}

function graphEvidence(node: KnowledgeNode, grant: Grant): PersonalEvidence {
  const statement = node.statement;
  const role = statement?.role ?? (node.kind === "event" ? "activity" : node.kind === "claim" ? "claim" : "concept");
  // A node may carry a confirmed lifecycle while its statement was inferred. The statement's
  // attribution is the authorship; verification only says whether the record is current.
  const attribution = node.verification === "inferred"
    ? "inferred-term"
    : statement?.attribution ?? (node.legacyManaged ? "confirmed-term" : "graph");
  const question = role === "question";
  // An event records what happened; its actor is authorship, not the basis. A save stays observed
  // even when the person is the actor, while their own preference stays explicit.
  const basis = role === "activity" ? "observed" : basisOf(attribution);
  return {
    id: `graph:${node.id}`,
    text: oneLine(node.label),
    basis,
    source: "graph",
    kind: question ? "question" : role === "activity" ? "activity" : statement ? "opinion" : "record",
    record: "graph",
    author: authorOf(attribution),
    origin: attribution,
    role,
    verification: graphVerification(node.verification),
    question,
    assertive: statement ? !question : false,
    scope: node.scope,
    version: String(node.version),
    at: node.updatedAt,
    ref: node.id,
    grantRevision: grant.revision,
  };
}

function wikiEvidence(page: WikiPage, grant: Grant): PersonalEvidence {
  // A page the person edited is their own adopted wording; an unedited page is a controlled service's
  // synthesis. The flag is the distinction, not a comparison of the page with a model output.
  const edited = page.edited === true;
  return {
    id: `wiki:${page.id}`,
    text: oneLine(`${page.title} ${page.body}`, 2000),
    basis: edited ? "explicit" : "derived",
    source: "wiki",
    kind: page.kind === "me" ? "profile" : "opinion",
    record: "wiki",
    author: edited ? "user" : "vicbot",
    origin: edited ? "person" : "synthesis",
    role: "synthesis",
    verification: edited ? "confirmed" : "synthesized",
    question: false,
    assertive: true,
    scope: page.scope,
    version: String(page.version),
    at: page.updated,
    ref: page.id,
    grantRevision: grant.revision,
  };
}

function firstRowId(refs: readonly { kind: string; id: string }[] | undefined): number | null {
  if (!refs) return null;
  for (const ref of refs) {
    if (ref.kind !== "message") continue;
    const id = Number(ref.id);
    if (Number.isInteger(id) && id > 0) return id;
  }
  return null;
}

type TopicEvidenceRole = "finding" | "decision" | "pending" | "completed";

function topicEvidence(topic: RecentTopic, role: TopicEvidenceRole, index: number, grant: Grant, allowTask: (task: Task | null) => boolean, verified = false): PersonalEvidence | null {
  if (!grant.scopes.includes(topic.scopeId)) return null;
  const task = db().task(topic.rootId);
  if (!taskVisible(task, grant, allowTask)) return null;
  if (!verified) {
    const check = verifyTopic(topic);
    if (!check.verified) return null;
  }
  if (role === "decision") {
    const decision = topic.decisions[index];
    if (!decision) return null;
    const rowId = firstRowId(decision.refs);
    const row = rowId ? db().threadRow(rowId) : null;
    if (row && db().withdrawnBeforeDelivery([row]).has(row.id)) return null;
    return {
      id: `topic:${topic.topicId}:decision:${index}`,
      text: oneLine(decision.text),
      basis: "explicit",
      source: "conversation",
      kind: "opinion",
      record: "topic",
      author: "user",
      origin: "person",
      role: "decision",
      verification: "confirmed",
      question: false,
      assertive: true,
      scope: topic.scopeId,
      version: topic.sourceWatermark || String(topic.revision),
      revision: topic.revision,
      // A decision is dated by the message it cites. `lastActiveAt` belongs to the whole topic,
      // so using it as a fallback would move an old decision to the newest activity's time.
      at: row?.ts,
      taskId: topic.rootId,
      row: rowId ?? undefined,
      ref: topic.topicId,
      grantRevision: grant.revision,
    };
  }
  if (role === "pending" || role === "completed") {
    const text = oneLine(topic[role][index] ?? "");
    if (!text) return null;
    return {
      id: `topic:${topic.topicId}:${role}:${index}`,
      text,
      // A snapshot's pending/completed list is the host's reading of task state, not the person's
      // own words. It may orient an answer but never becomes an explicit personal statement.
      basis: "derived",
      source: "conversation",
      kind: "record",
      record: "topic",
      author: "vicbot",
      origin: "host",
      role,
      verification: "recorded",
      question: false,
      assertive: true,
      scope: topic.scopeId,
      version: topic.sourceWatermark || String(topic.revision),
      revision: topic.revision,
      taskId: topic.rootId,
      ref: topic.topicId,
      grantRevision: grant.revision,
    };
  }
  const finding = topic.findings[index];
  if (!finding) return null;
  const rowId = firstRowId(finding.refs);
  const row = rowId ? db().threadRow(rowId) : null;
  // A question or statement the person withdrew is not evidence, even though the topic snapshot
  // still remembers the quote.
  if (row && db().withdrawnBeforeDelivery([row]).has(row.id)) return null;
  const origin = finding.origin;
  const question = origin === "person" && finding.basis === "mention";
  return {
    id: `topic:${topic.topicId}:finding:${index}`,
    text: oneLine(finding.text),
    basis: basisOf(origin),
    source: "conversation",
    kind: question ? "question" : origin === "article" ? "record" : "opinion",
    record: "topic",
    author: authorOf(origin),
    origin,
    role: finding.basis ?? origin,
    verification: finding.unconfirmed ? "unconfirmed" : origin === "person" ? "recorded" : "reported",
    question,
    assertive: question ? false : origin === "person" || finding.basis === "conclusion",
    scope: topic.scopeId,
    version: topic.sourceWatermark || String(topic.revision),
    revision: topic.revision,
    // As above: a finding without its own message keeps no date rather than borrowing one.
    at: row?.ts,
    taskId: topic.rootId,
    row: rowId ?? undefined,
    ref: topic.topicId,
    grantRevision: grant.revision,
  };
}

/** A finished task's own result is a report, never the person's assertion. */
function taskEvidence(task: Task, grant: Grant, allowTask: (task: Task | null) => boolean): PersonalEvidence | null {
  if (!task.result || !task.result.trim()) return null;
  if (!taskVisible(task, grant, allowTask)) return null;
  return {
    id: `task:${task.id}`,
    text: oneLine(task.result, 2000),
    basis: "derived",
    source: "task",
    kind: "record",
    record: "task",
    author: "vicbot",
    origin: "host",
    role: "result",
    verification: "reported",
    question: false,
    assertive: false,
    scope: scopeForTask(task, grant),
    version: String(task.updatedAt),
    at: task.updatedAt,
    taskId: task.id,
    ref: task.id,
    grantRevision: grant.revision,
  };
}

function recommendationEvidence(row: ThreadRow, task: Task, index: number, input: ResolveInput, found?: ReturnType<typeof recommendationItems>): PersonalEvidence | null {
  if (row.author !== "host" || row.delivery !== "sent") return null;
  if (!taskVisible(task, input.grant, input.allowTask)) return null;
  const items = found ?? recommendationItems(row, task, { include: [] });
  const item = items[index];
  if (!item) return null;
  const quote = item.activities[0]?.quote ?? item.title;
  return {
    id: `recommendation:${row.id}:${index}`,
    text: oneLine(quote),
    basis: "derived",
    source: "recommendation",
    kind: "recommendation",
    record: "recommendation",
    author: "vicbot",
    origin: "host",
    role: "recommendation",
    verification: "reported",
    question: false,
    assertive: false,
    activity: "recommended",
    scope: scopeForTask(task, input.grant),
    version: String(row.id),
    at: row.ts,
    taskId: row.taskId ?? undefined,
    row: row.id,
    ref: item.key,
    grantRevision: input.grant.revision,
  };
}

function noteById(id: string): LongNote | null {
  try {
    return longNote(id);
  } catch {
    return null;
  }
}

function messageById(id: number): ThreadRow | null {
  try {
    return db().threadRow(id);
  } catch {
    return null;
  }
}

function sourceById(id: string): SavedSource | null {
  try {
    return db().savedSource(id);
  } catch {
    return null;
  }
}

function wikiById(id: string, grant: Grant): WikiPage | null {
  const key = id.startsWith("wiki:") ? id.slice(5) : id;
  try {
    return readablePages(grant).find((page) => page.id === key || page.id === id) ?? null;
  } catch {
    return null;
  }
}

function parseTopicId(id: string): { topicId: string; role: TopicEvidenceRole; index: number } | null {
  const prefix = "topic:";
  if (!id.startsWith(prefix)) return null;
  for (const role of ["finding", "decision", "pending", "completed"] as const) {
    const marker = id.indexOf(`:${role}:`);
    if (marker < 0) continue;
    const topicId = id.slice(prefix.length, marker);
    const index = Number(id.slice(marker + role.length + 2));
    if (!topicId || !Number.isInteger(index) || index < 0) return null;
    return { topicId, role, index };
  }
  return null;
}

function parseRecommendationId(id: string): { rowId: number; index: number } | null {
  const prefix = "recommendation:";
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length).split(":");
  if (rest.length !== 2) return null;
  const rowId = Number(rest[0]);
  const index = Number(rest[1]);
  if (!Number.isInteger(rowId) || rowId <= 0 || !Number.isInteger(index) || index < 0) return null;
  return { rowId, index };
}

/**
 * Reopen one id against the current record. This is the only way an evidence object becomes current;
 * a retriever's text and metadata are never enough on their own.
 */
function resolvePersonalEvidence(id: string, input: ResolveInput): PersonalEvidence | null {
  try {
    return resolveCurrentEvidence(id, input);
  } catch {
    return null;
  }
}

function resolveCurrentEvidence(id: string, input: ResolveInput): PersonalEvidence | null {
  if (id === "profile:instructions") return profileEvidence(input.grant);
  if (id.startsWith("note:")) {
    const note = noteById(id.slice(5));
    return note ? noteEvidence(note, input.grant) : null;
  }
  if (id.startsWith("message:")) {
    const rowId = Number(id.slice(8));
    const row = Number.isInteger(rowId) && rowId > 0 ? messageById(rowId) : null;
    return row ? messageEvidence(row, input.grant, input.allowTask) : null;
  }
  if (id.startsWith("source:")) {
    const source = sourceById(id.slice(7));
    return source ? sourceEvidence(source, input.grant, input.allowTask) : null;
  }
  if (id.startsWith("graph:")) {
    const node = knowledgeNode(id.slice(6), input.grant);
    return node ? graphEvidence(node, input.grant) : null;
  }
  if (id.startsWith("wiki:")) {
    const page = wikiById(id, input.grant);
    return page ? wikiEvidence(page, input.grant) : null;
  }
  const topic = parseTopicId(id);
  if (topic) {
    const record = readTopic(topic.topicId);
    return record ? topicEvidence(record, topic.role, topic.index, input.grant, input.allowTask) : null;
  }
  if (id.startsWith("task:")) {
    const task = db().task(id.slice(5));
    return task ? taskEvidence(task, input.grant, input.allowTask) : null;
  }
  const recommendation = parseRecommendationId(id);
  if (recommendation) {
    const row = messageById(recommendation.rowId);
    const task = row?.taskId ? db().task(row.taskId) : null;
    return row && task ? recommendationEvidence(row, task, recommendation.index, input) : null;
  }
  return null;
}

function verifyId(evidence: PersonalEvidenceProposal, input: PersonalEvidenceVerifyInput): PersonalEvidenceVerificationResult {
  const allowTask = input.allowTask ?? (() => true);
  if (!evidence || typeof evidence.id !== "string" || !evidence.id) {
    return { ok: false, id: evidence?.id ?? "", reason: "the evidence has no id", grantRevision: input.grant.revision };
  }
  if (!input.grant.caps.read) {
    return { ok: false, id: evidence.id, reason: "this grant cannot read personal records", grantRevision: input.grant.revision };
  }
  if (evidence.grantRevision !== undefined && evidence.grantRevision !== input.grant.revision) {
    return { ok: false, id: evidence.id, reason: "the permission revision changed after this evidence was read", grantRevision: input.grant.revision };
  }
  if (evidence.scope && !input.grant.scopes.includes(evidence.scope)) {
    return { ok: false, id: evidence.id, reason: "this evidence's scope is no longer in the grant", grantRevision: input.grant.revision };
  }
  const current = resolvePersonalEvidence(evidence.id, {
    grant: input.grant,
    allowTask,
    text: input.text ?? "",
    terms: input.terms ?? [],
  });
  if (!current) {
    return { ok: false, id: evidence.id, reason: "the record behind this evidence is gone, changed version or is no longer visible", grantRevision: input.grant.revision };
  }
  if (current.scope && !input.grant.scopes.includes(current.scope)) {
    return { ok: false, id: evidence.id, reason: "the record is not in a scope this grant holds", grantRevision: input.grant.revision };
  }
  if (evidence.version !== undefined && current.version !== evidence.version) {
    return { ok: false, id: evidence.id, reason: "the record changed version after this evidence was read", grantRevision: input.grant.revision };
  }
  return { ok: true, id: evidence.id, reason: null, grantRevision: input.grant.revision, current };
}

/**
 * Check one evidence object against the current grant and the current record. A caller can use this
 * on anything a retriever or a semantic index proposed; a truthy `ok` always carries the canonical
 * current evidence, so the caller need not trust the proposed text or metadata.
 */
export function verifyPersonalEvidence(evidence: PersonalEvidenceProposal, input: PersonalEvidenceVerifyInput): PersonalEvidenceVerificationResult;
export function verifyPersonalEvidence(evidence: PersonalEvidenceProposal, grant: Grant, allowTask?: (task: Task | null) => boolean): PersonalEvidenceVerificationResult;
export function verifyPersonalEvidence(evidence: PersonalEvidenceProposal, input: PersonalEvidenceVerifyInput | Grant, allowTask?: (task: Task | null) => boolean): PersonalEvidenceVerificationResult {
  return verifyId(evidence, "grant" in input ? input : { grant: input, ...(allowTask ? { allowTask } : {}) });
}

type RetrievalEvidenceId = string | null;

function evidenceIdForHit(hit: RetrievalHit): RetrievalEvidenceId {
  switch (hit.kind) {
    case "note": return `note:${hit.ref}`;
    case "message": return `message:${hit.ref}`;
    case "concept": return `graph:${hit.ref}`;
    case "wiki": return `wiki:${hit.id}`;
    case "source": return hit.id.startsWith("source:") ? hit.id : `source:${hit.ref}`;
    default: return null;
  }
}

function profileRetriever(): PersonalRetriever {
  return {
    id: "personal-profile",
    retrieve(context) {
      const evidence = profileEvidence(context.grant);
      // Standing instructions are context for every personal question, not a search result that
      // disappears when the question does not repeat their wording. The caller can rank or omit it.
      return evidence ? [evidence] : [];
    },
  };
}

function recordRetriever(): PersonalRetriever {
  return {
    id: "personal-records",
    retrieve(context) {
      if (!context.text && !context.terms.length) return [];
      const query = [context.text, ...context.terms].filter(Boolean).join(" ").trim();
      let found;
      try {
        found = retrieve(query, "current", context.grant, {
          limit: Math.min(MAX_EVIDENCE, Math.max(8, context.limit * 3)),
          chars: Math.max(1200, context.limit * 400),
          candidates: 240,
        });
      } catch {
        return [];
      }
      const out: PersonalEvidence[] = [];
      for (const hit of found.hits) {
        const id = evidenceIdForHit(hit);
        if (!id) continue;
        const evidence = resolvePersonalEvidence(id, context);
        if (!evidence) continue;
        out.push({
          ...evidence,
          why: hit.why,
          score: hit.score,
          ...(hit.kind === "source" ? { activity: "saved", saved: true } : {}),
        });
      }
      return out;
    },
  };
}

function graphClaimRetriever(): PersonalRetriever {
  return {
    id: "personal-graph",
    retrieve(context) {
      if (!context.grant.knowledge || !context.grant.caps.read) return [];
      if (!context.text && !context.terms.length) return [];
      let found;
      try {
        found = knowledgeQuery({
          query: context.text || context.terms.join(" "),
          grant: context.grant,
          terms: context.terms.length ? context.terms : undefined,
          intent: "current",
          limit: Math.min(20, Math.max(4, context.limit)),
          hops: 1,
          includeStarts: true,
        });
      } catch {
        return [];
      }
      if (!found.available) return [];
      const ids = new Set<string>();
      for (const path of [...found.starts, ...found.paths]) ids.add(path.node.id);
      const out: PersonalEvidence[] = [];
      for (const id of ids) {
        const evidence = resolvePersonalEvidence(`graph:${id}`, context);
        if (!evidence) continue;
        // The unified record retriever already carries flat concepts. This reader is for claims and
        // events, whose statement metadata is what makes an opinion or a personal question
        // distinguishable from a vocabulary term.
        if (evidence.record !== "graph" || (evidence.assertive !== true && evidence.question !== true)) continue;
        out.push(evidence);
      }
      return out;
    },
  };
}

function topicRetriever(): PersonalRetriever {
  return {
    id: "personal-topics",
    retrieve(context) {
      let topics: RecentTopic[];
      try {
        topics = recentTopics({
          scopes: context.grant.scopes,
          limit: Math.max(12, Math.min(200, context.limit * 8)),
          includeOld: true,
          now: context.now,
        });
      } catch {
        return [];
      }
      const out: PersonalEvidence[] = [];
      for (const topic of topics) {
        const task = db().task(topic.rootId);
        if (!taskVisible(task, context.grant, context.allowTask)) continue;
        const haystack = [
          topic.title,
          topic.objective,
          ...topic.findings.map((finding) => finding.text),
          ...topic.decisions.map((decision) => decision.text),
          ...topic.pending,
          ...topic.completed,
          topic.nextAction ?? "",
        ].join("\n");
        // A term may name the topic/project without appearing in each decision. Once the topic
        // itself matches, its decisions, questions and recorded state are the context that makes
        // the answer checkable; an unrelated topic was already excluded.
        if (context.terms.length && matchCount(haystack, context.terms) === 0) continue;
        try {
          if (!verifyTopic(topic).verified) continue;
        } catch {
          continue;
        }
        const entries: PersonalEvidence[] = [];
        for (const role of ["finding", "decision", "pending", "completed"] as const) {
          const count = role === "finding" ? topic.findings.length
            : role === "decision" ? topic.decisions.length
              : topic[role].length;
          for (let index = 0; index < count; index++) {
            const evidence = topicEvidence(topic, role, index, context.grant, context.allowTask, true);
            if (evidence) entries.push(evidence);
          }
        }
        entries.sort((left, right) => (left.at ?? Number.POSITIVE_INFINITY) - (right.at ?? Number.POSITIVE_INFINITY));
        out.push(...entries);
      }
      return out;
    },
  };
}

function taskRetriever(): PersonalRetriever {
  return {
    id: "personal-task-results",
    retrieve(context) {
      const out: PersonalEvidence[] = [];
      try {
        for (const task of db().rootTasks()) {
          if (task.parentId) continue;
          if (!taskVisible(task, context.grant, context.allowTask)) continue;
          const evidence = taskEvidence(task, context.grant, context.allowTask);
          if (!evidence) continue;
          if (context.terms.length && matchCount(evidence.text, context.terms) === 0) continue;
          out.push(evidence);
          if (out.length >= context.limit) break;
        }
      } catch {
        return [];
      }
      return out;
    },
  };
}

function recommendationRetriever(): PersonalRetriever {
  return {
    id: "personal-recommendations",
    retrieve(context) {
      const roots: Task[] = [];
      try {
        // Task rows are metadata. A row is filtered by the grant and the channel before any message
        // inside it is read, so an unauthorized conversation never reaches the row scan below.
        for (const task of db().rootTasks()) {
          if (task.parentId) continue;
          if (!taskVisible(task, context.grant, context.allowTask)) continue;
          roots.push(task);
          if (roots.length >= 40) break;
        }
      } catch {
        return [];
      }
      const out: PersonalEvidence[] = [];
      for (const task of roots) {
        let rows: ThreadRow[];
        try {
          rows = db().threadFor([task.id], 24);
        } catch {
          continue;
        }
        for (const row of rows) {
          if (row.author !== "host" || row.delivery !== "sent") continue;
          let items;
          try {
            items = recommendationItems(row, task, { include: [] });
          } catch {
            continue;
          }
          for (let index = 0; index < items.length; index++) {
            const evidence = recommendationEvidence(row, task, index, context, items);
            if (!evidence) continue;
            if (context.terms.length && matchCount(row.text, context.terms) === 0) continue;
            out.push(evidence);
          }
        }
      }
      return out;
    },
  };
}

/** The readers a normal collect call uses. They are exported so a host can wrap or replace one. */
export function defaultPersonalRetrievers(): PersonalRetriever[] {
  return [recordRetriever(), taskRetriever(), recommendationRetriever(), graphClaimRetriever(), topicRetriever(), profileRetriever()];
}

/**
 * Collect the personal evidence a question may use.
 *
 * The grant is checked here and again for every item. If a retriever returns a stale or unauthorized
 * record, the canonical record wins and the item is either refreshed or dropped; a semantic retriever
 * gets no special trust. The result is bounded by `limit` after deduplication by id.
 */
export async function collectPersonalEvidence(input: PersonalEvidenceInput, options?: PersonalEvidenceOptions): Promise<PersonalEvidence[]>;
export async function collectPersonalEvidence(input: PersonalEvidenceInput, semantic: PersonalRetriever): Promise<PersonalEvidence[]>;
export async function collectPersonalEvidence(input: PersonalEvidenceInput, options: PersonalEvidenceOptions | PersonalRetriever = {}): Promise<PersonalEvidence[]> {
  if (!input || !input.grant || !input.grant.caps?.read) return [];
  const directRetriever = "id" in options && !("retrievers" in options) && !("semantic" in options) && !("now" in options);
  const resolved: PersonalEvidenceOptions = directRetriever
    ? { semantic: options as PersonalRetriever }
    : options as PersonalEvidenceOptions;
  const text = typeof input.text === "string" ? input.text.trim() : "";
  const terms = Array.isArray(input.terms) ? input.terms.map((term) => term.trim()).filter(Boolean) : [];
  if (!text && !terms.length) return [];
  const allowTask = input.allowTask ?? (() => true);
  const limit = limitOf(input.limit);
  const context: PersonalRetrieverContext = {
    text,
    terms,
    grant: input.grant,
    allowTask,
    limit,
    now: resolved.now ?? Date.now(),
  };
  const retrievers = resolved.retrievers ?? defaultPersonalRetrievers();
  const candidates: Candidate[] = [];
  const seen = new Set<string>();

  const add = async (proposed: PersonalEvidenceProposal, retriever: PersonalRetriever): Promise<void> => {
    const checked = verifyPersonalEvidence(proposed, {
      grant: input.grant,
      allowTask,
      text,
      terms,
    });
    if (!checked.ok || !checked.current) return;
    if (retriever.verify) {
      let extra = false;
      try {
        extra = await retriever.verify(proposed, context);
      } catch {
        extra = false;
      }
      if (!extra) return;
    }
    const current = checked.current;
    if (seen.has(current.id)) return;
    seen.add(current.id);
    candidates.push({
      evidence: {
        ...current,
        ...(proposed.why ? { why: proposed.why } : {}),
        ...(proposed.score !== undefined ? { score: proposed.score } : {}),
      },
      order: candidates.length,
    });
  };

  for (const retriever of retrievers) {
    if (!retriever.retrieve) continue;
    let found: PersonalEvidenceProposal[] = [];
    try {
      found = await retriever.retrieve(context);
    } catch {
      found = [];
    }
    for (const proposed of found) await add(proposed, retriever);
  }

  if (resolved.semantic) {
    const semantic = resolved.semantic;
    let found: PersonalEvidenceProposal[] = [];
    try {
      found = semantic.recall ? await semantic.recall(context) : semantic.retrieve ? await semantic.retrieve(context) : [];
    } catch {
      found = [];
    }
    for (const proposed of found) await add(proposed, semantic);
  }

  candidates.sort((left, right) => left.order - right.order);
  // Retrieval is asynchronous: a later retriever can take long enough for a record read by an
  // earlier one to change. Reopen every accepted candidate once more before returning, so the
  // result is a set of records that were still current when collection finished, not a snapshot
  // taken at different times. A now-stale item alone is dropped; the others stay usable.
  const current: Candidate[] = [];
  for (const candidate of candidates) {
    const checked = verifyPersonalEvidence(candidate.evidence, {
      grant: input.grant,
      allowTask,
      text,
      terms,
    });
    if (!checked.ok || !checked.current) continue;
    current.push({
      evidence: {
        ...checked.current,
        ...(candidate.evidence.why ? { why: candidate.evidence.why } : {}),
        ...(candidate.evidence.score !== undefined ? { score: candidate.evidence.score } : {}),
      },
      order: candidate.order,
    });
  }
  return current.slice(0, limit).map((candidate) => candidate.evidence);
}

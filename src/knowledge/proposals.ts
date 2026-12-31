import { createHash } from "node:crypto";
import { flag } from "../flags";
import { grantForTask } from "../context/scope";
import { correctMemory } from "../memory-commit";
import { db } from "../store";
import { ownsMemory } from '../memory/owner';
import { ownerId } from "../recent-topic";
import type { LongNote } from "../wake/memory";
import { longNotes } from "../wake/memory";
import { reportProblem, readPage, slugFor, validateSuggestion, writePage, type Suggestion, type WikiKind, type WikiPage, type WikiSource } from "../wiki";
import { checkWikiSource, projectSourceAllowed } from "../wiki-sources";

/**
 * Agent proposals that need a person's decision.
 *
 * A model may propose a correction or a wiki page. It may not write either one. The proposal is
 * stored here, shown to a person, and applied only by the human review entry point. A librarian may
 * record an independent recommendation, but `recommendProposal` never moves a proposal out of
 * `pending`, and the same task that proposed it may not review it.
 */

export type AgentProposalKind = "correction" | "wiki";
export type AgentProposalStatus = "pending" | "approved" | "rejected";

export interface AgentProposalContext {
  taskId: string;
  attemptId: string;
}

export interface AgentProposalReview {
  taskId: string;
  recommendation: "accept" | "reject";
  note: string;
  at: number;
}

export interface AgentProposalSummary {
  id: string;
  kind: AgentProposalKind;
  taskId: string;
  attemptId: string;
  createdAt: number;
  status: AgentProposalStatus;
  scope: string;
  project: string;
  /** A short human-facing excerpt, never the full body. */
  excerpt: string;
  subject: string;
  review: AgentProposalReview | null;
  /** Present when automatic maintenance filed this page suggestion; it is still only a proposal. */
  maintenance: { reason: "report-advanced" | "source-advanced"; pageId: string } | null;
}

interface ProposalRow {
  id: string;
  kind: AgentProposalKind;
  task_id: string;
  attempt_id: string;
  created_at: number;
  status: AgentProposalStatus;
  data: string;
  review: string | null;
}

interface CorrectionData {
  kind: "correction";
  noteId: string;
  noteKey: string;
  expectedVersion: number;
  text: string;
  sourceRef: string;
  scope: string;
  project: string;
}

export interface WikiMaintenanceSource {
  kind: WikiSource["kind"];
  id: string;
  citedVersion: string;
  currentVersion: string | null;
  state: string;
}

/** Why automatic maintenance asked for a page update. Kept with the proposal for review. */
export interface WikiMaintenanceInfo {
  reason: "report-advanced" | "source-advanced";
  pageId: string;
  /** The page version the suggestion was built from; review refuses a later version. */
  pageVersion: number;
  sources: WikiMaintenanceSource[];
  /** Present when the update body came from a delivered report rather than a version refresh. */
  reportTaskId?: string;
  reportThreadId?: number;
}

interface WikiData {
  kind: "wiki";
  suggestion: Suggestion;
  /** The page version read when the proposal was filed. `null` means no page existed. */
  baseVersion?: number | null;
  /** The page's sources at proposal time, for the reviewer's diff; review checks the version, not this. */
  baseSources?: WikiSource[];
  /** A digest of the page body read at proposal time, so a same-version rewrite is still detected. */
  baseHash?: string | null;
  maintenance?: WikiMaintenanceInfo;
}

type ProposalData = CorrectionData | WikiData;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_proposal (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  task_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  data TEXT NOT NULL,
  review TEXT
);
CREATE INDEX IF NOT EXISTS agent_proposal_pending ON agent_proposal(status, created_at DESC);
`;

let ensured: unknown = null;

function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    ensured = h;
  }
  return h;
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function identifier(kind: AgentProposalKind, taskId: string, key: string): string {
  return `ap_${createHash("sha256").update(`${kind}\0${taskId}\0${key}`).digest("hex").slice(0, 24)}`;
}

function parseRow(row: ProposalRow): { proposal: AgentProposalSummary; data: ProposalData } {
  const data = JSON.parse(row.data) as ProposalData;
  const review = row.review ? (JSON.parse(row.review) as AgentProposalReview) : null;
  const excerpt = data.kind === "correction" ? oneLine(data.text, 240) : oneLine(data.suggestion.body, 240);
  const subject = data.kind === "correction" ? data.noteKey : data.suggestion.title;
  const scope = data.kind === "correction" ? data.scope : data.suggestion.scope;
  const project = data.kind === "correction" ? data.project : (data.suggestion.project ?? "");
  return {
    proposal: {
      id: row.id,
      kind: row.kind,
      taskId: row.task_id,
      attemptId: row.attempt_id,
      createdAt: row.created_at,
      status: row.status,
      scope,
      project,
      excerpt,
      subject,
      review,
      maintenance: data.kind === "wiki" && data.maintenance
        ? { reason: data.maintenance.reason, pageId: data.maintenance.pageId }
        : null,
    },
    data,
  };
}

function insert(kind: AgentProposalKind, data: ProposalData, context: AgentProposalContext, key: string, now = Date.now()): AgentProposalSummary {
  const id = identifier(kind, context.taskId, key);
  const existing = handle().query("SELECT * FROM agent_proposal WHERE id = ?").get(id) as ProposalRow | null;
  if (existing) return parseRow(existing).proposal;
  handle()
    .query("INSERT OR IGNORE INTO agent_proposal (id, kind, task_id, attempt_id, created_at, status, data, review) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)")
    .run(id, kind, context.taskId, context.attemptId, now, JSON.stringify(data));
  return parseRow(handle().query("SELECT * FROM agent_proposal WHERE id = ?").get(id) as ProposalRow).proposal;
}

function noteScope(note: LongNote): string {
  return note.visibility === "global" || note.project === "general" || note.project === "global" ? `personal:${ownerId()}` : `proj:${note.project}`;
}

/** Propose a correction to a note the caller just read. The version is checked again at review. */
export function proposeCorrection(input: {
  note: LongNote;
  expectedVersion: number;
  text: string;
  sourceRef?: string;
}, context: AgentProposalContext): AgentProposalSummary {
  const text = input.text.trim();
  if (!text) throw new Error("a correction needs a body");
  if (input.expectedVersion !== input.note.version) throw new Error(`the note changed (expected v${input.expectedVersion}, found v${input.note.version})`);
  if (!ownsMemory(context.taskId, input.note)) throw Error('Memory is read-only outside its original conversation');
  if (input.note.deleted) throw new Error("restore the deleted note before proposing a correction");
  const data: CorrectionData = {
    kind: "correction",
    noteId: input.note.id,
    noteKey: input.note.key,
    expectedVersion: input.expectedVersion,
    text: text.slice(0, 2000),
    sourceRef: (input.sourceRef ?? "").trim().slice(0, 300),
    scope: noteScope(input.note),
    project: input.note.project,
  };
  return insert("correction", data, context, `${input.note.id}@${input.expectedVersion}\0${data.text}`);
}

/** The page a suggestion would write, read from its current file. */
function pageForSuggestion(suggestion: Suggestion): WikiPage | null {
  return readPage(suggestion.kind, slugFor(suggestion.title, suggestion.project ?? ""));
}

function bodyDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

/**
 * The version and source checks that make a proposal reviewable rather than a blind overwrite.
 *
 * This runs in the same synchronous step as the write. A page that changed after the proposal, or a
 * cited source that moved, is refused with a message the reviewer can act on; the proposal stays
 * pending so the next maintenance pass can refresh it. A source with no recorded version cannot be
 * compared and is not silently treated as current.
 */
function proposalStillApplies(data: WikiData): void {
  const suggestion = data.suggestion;
  const page = pageForSuggestion(suggestion);
  const expected = data.baseVersion === undefined ? suggestion.expectedVersion ?? null : data.baseVersion;
  if (expected === null) {
    if (page) throw new Error("the page was created after this proposal; re-read it and propose again");
  } else if (!page || page.version !== expected) {
    throw new Error(`the page changed since this proposal (expected v${expected}, found ${page ? `v${page.version}` : "no page"})`);
  }
  if (page && (page.scope !== suggestion.scope || page.project !== (suggestion.project ?? ''))) throw new Error('the page scope changed');
  if (page && data.baseSources && JSON.stringify(page.sources) !== JSON.stringify(data.baseSources)) throw new Error('the page sources changed');
  if (page && data.baseHash && bodyDigest(page.body) !== data.baseHash) {
    throw new Error("the page text changed since this proposal");
  }
  for (const source of suggestion.sources) {
    if (data.maintenance && !projectSourceAllowed(source,suggestion.scope)) throw new Error('a cited source is no longer readable in this project');
    if (!source.version) continue;
    const check = checkWikiSource(source);
    if (check.state === "unverifiable") throw new Error(`a source this proposal cites cannot be verified (${source.kind}:${source.id})`);
    if (check.state !== "current") throw new Error(`a source this proposal cites changed (${source.kind}:${source.id})`);
  }
  if (data.maintenance?.reportTaskId && data.maintenance.reportThreadId) {
    const binding = { taskId: data.maintenance.reportTaskId, threadId: data.maintenance.reportThreadId };
    const source = db().task(binding.taskId);
    const latest = db().db.query("SELECT MAX(id) AS id FROM thread WHERE task_id=? AND author='host' AND kind='report' AND delivery='sent'").get(binding.taskId) as {id:number|null};
    if (!source || source.parentId || source.meta.mergedInto || source.resultInvalid || source.meta.deliveryInvalid === '1' ||
        source.meta.actorScope === 'notify' || (data.maintenance.pageVersion === 0 && source.meta.actorScope !== 'full') ||
        latest.id !== binding.threadId) throw new Error('the report changed or is no longer eligible');
    const problem = reportProblem(binding, suggestion.body, suggestion);
    if (problem) throw new Error(problem);
  }
}

/** Propose a wiki page. `validateSuggestion` is the only shape accepted; review applies it. */
export function proposeWiki(input: { suggestion: unknown; taskId: string; attemptId: string }): AgentProposalSummary {
  const validated = validateSuggestion(input.suggestion);
  if (!validated.suggestion) throw new Error(validated.problem ?? "the page proposal is not valid");
  const suggestion = validated.suggestion;
  const page = pageForSuggestion(suggestion);
  if (suggestion.expectedVersion !== undefined && (page?.version ?? 0) !== suggestion.expectedVersion) {
    throw new Error(`the page changed (expected v${suggestion.expectedVersion}, found ${page ? `v${page.version}` : "no page"})`);
  }
  const data: WikiData = {
    kind: "wiki",
    suggestion,
    baseVersion: page?.version ?? null,
    baseSources: (page?.sources ?? []).map((source) => ({ ...source })),
    baseHash: page ? bodyDigest(page.body) : null,
  };
  return insert("wiki", data, { taskId: input.taskId, attemptId: input.attemptId }, `${suggestion.kind}\0${suggestion.title}\0${suggestion.project ?? ""}`);
}

function maintenanceIdentifier(data: WikiData): string {
  const maintenance = data.maintenance!;
  const marks = [
    "wiki-maintenance",
    maintenance.reason,
    maintenance.pageId,
    String(maintenance.pageVersion),
    data.suggestion.scope,
    data.suggestion.project ?? "",
    data.suggestion.body,
    maintenance.reportThreadId ? String(maintenance.reportThreadId) : "",
    ...maintenance.sources.map((source) => `${source.kind}:${source.id}@${source.citedVersion}>${source.currentVersion ?? ""}:${source.state}`).sort(),
  ].join("\0");
  return `ap_${createHash("sha256").update(marks).digest("hex").slice(0, 24)}`;
}

/** A pending maintenance proposal for one page, if one already exists. */
function pendingMaintenanceFor(pageId: string): ProposalRow | null {
  return handle().query(`SELECT * FROM agent_proposal WHERE status='pending' AND kind='wiki'
    AND CASE WHEN json_valid(data) THEN json_extract(data,'$.maintenance.pageId') END = ?
    ORDER BY created_at ASC, id LIMIT 1`).get(pageId) as ProposalRow | null;
}

/**
 * File a maintenance update for human review. This never writes a page.
 *
 * The identity is derived from the page, its version, the new body and the source states, so a repeated
 * scan is one proposal. If an older maintenance proposal for the same page is still pending, its data
 * is refreshed in place rather than stacking a second suggestion that could never apply. A rejected
 * suggestion is not re-filed for the same state; a moved page or source produces a new identity.
 */
export function proposeWikiMaintenance(input: {
  suggestion: Suggestion;
  maintenance: WikiMaintenanceInfo;
  taskId: string;
  attemptId?: string;
  now?: number;
}): { proposal: AgentProposalSummary; created: boolean; refreshed: boolean } {
  const validated = validateSuggestion(input.suggestion);
  if (!validated.suggestion) throw new Error(validated.problem ?? "the maintenance update is not valid");
  const suggestion = validated.suggestion;
  const task = db().task(input.taskId);
  if (!task) throw new Error("the maintenance task no longer exists");
  const grant = grantForTask(task);
  if (!grant.knowledge || task.meta.knowledgeMaintenance !== '1' || task.meta.actorScope !== 'full' ||
      task.status === 'cancelled' || task.meta.mergedInto || suggestion.scope !== `proj:${task.meta.project}`) throw new Error('this task may not file a wiki maintenance update');
  if (!grant.scopes.includes(suggestion.scope)) throw new Error("the update scope is not in this task's grant");
  if (!flag("wiki.write")) throw new Error("wiki.write is off");
  const page = pageForSuggestion(suggestion);
  if (input.maintenance.pageVersion !== (page?.version ?? 0)) {
    throw new Error("the page changed while maintenance was preparing an update");
  }
  if (page && page.id !== input.maintenance.pageId) throw new Error("the maintenance update names another page");
  const data: WikiData = {
    kind: "wiki",
    suggestion,
    baseVersion: page?.version ?? null,
    baseSources: (page?.sources ?? []).map((source) => ({ ...source })),
    baseHash: page ? bodyDigest(page.body) : null,
    maintenance: input.maintenance,
  };
  const identity = maintenanceIdentifier(data);
  const existing = handle().query("SELECT * FROM agent_proposal WHERE id = ?").get(identity) as ProposalRow | null;
  if (existing) return { proposal: parseRow(existing).proposal, created: false, refreshed: false };
  const pending = pendingMaintenanceFor(input.maintenance.pageId);
  if (pending) {
    const previous = parseRow(pending).data;
    if (previous.kind === 'wiki' && previous.maintenance?.reportTaskId && input.maintenance.reportTaskId &&
        previous.maintenance.reportTaskId !== input.maintenance.reportTaskId) {
      throw new Error('another task already proposed this topic');
    }
    // Rotate the review URL too. An open dialog may only approve the exact version it displayed.
    handle()
      .query("UPDATE agent_proposal SET id = ?, data = ?, task_id = ?, attempt_id = ?, created_at = ?, review = NULL WHERE id = ? AND status = 'pending'")
      .run(identity, JSON.stringify(data), input.taskId, input.attemptId ?? "wiki-maintenance", input.now ?? Date.now(), pending.id);
    return { proposal: getProposal(identity)!, created: false, refreshed: true };
  }
  handle()
    .query("INSERT INTO agent_proposal (id, kind, task_id, attempt_id, created_at, status, data, review) VALUES (?, 'wiki', ?, ?, ?, 'pending', ?, NULL)")
    .run(identity, input.taskId, input.attemptId ?? "wiki-maintenance", input.now ?? Date.now(), JSON.stringify(data));
  return { proposal: getProposal(identity)!, created: true, refreshed: false };
}

/** Full proposed text is only served for a pending human review, never to agent listing tools. */
export function pendingProposalDetail(id: string) {
  const row = handle().query("SELECT * FROM agent_proposal WHERE id = ? AND status = 'pending'").get(id) as ProposalRow | null;
  if (!row) return null;
  const { proposal, data } = parseRow(row);
  return {
    proposal,
    text: data.kind === 'correction' ? data.text : data.suggestion.body,
    sources: data.kind === 'correction' ? [data.sourceRef] : data.suggestion.sources.map(s => `${s.kind} ${s.id} @${s.version}`),
    expectedVersion: data.kind === 'correction' ? data.expectedVersion : (data.baseVersion ?? data.suggestion.expectedVersion),
    baseVersion: data.kind === 'correction' ? null : data.baseVersion ?? null,
    baseSources: data.kind === 'wiki' ? data.baseSources ?? [] : [],
    maintenance: data.kind === 'wiki' ? data.maintenance ?? null : null,
  };
}

export function getProposal(id: string): AgentProposalSummary | null {
  handle();
  const row = handle().query("SELECT * FROM agent_proposal WHERE id = ?").get(id) as ProposalRow | null;
  return row ? parseRow(row).proposal : null;
}

export function listProposals(input: { status?: AgentProposalStatus; limit?: number } = {}): AgentProposalSummary[] {
  handle();
  const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
  const rows = input.status
    ? (handle().query("SELECT * FROM agent_proposal WHERE status = ? ORDER BY created_at DESC, id LIMIT ?").all(input.status, limit) as ProposalRow[])
    : (handle().query("SELECT * FROM agent_proposal ORDER BY created_at DESC, id LIMIT ?").all(limit) as ProposalRow[]);
  return rows.map((row) => parseRow(row).proposal);
}

/**
 * An independent review recommendation. It is recorded beside the proposal and leaves it pending:
 * recommendation is not approval, and the person's review endpoint is the only writer.
 */
export function recommendProposal(id: string, input: { taskId: string; recommendation: "accept" | "reject"; note: string }, now = Date.now()): AgentProposalSummary | null {
  const row = handle().query("SELECT * FROM agent_proposal WHERE id = ?").get(id) as ProposalRow | null;
  if (!row) return null;
  if (row.status !== "pending") throw new Error(`the proposal is ${row.status}, not pending`);
  if (row.task_id === input.taskId) throw new Error("a task may not review its own proposal");
  const proposalTask = db().task(row.task_id);
  const reviewer = db().task(input.taskId);
  if (proposalTask && reviewer && proposalTask.rootId === reviewer.rootId) throw new Error("a proposal must be reviewed outside the conversation that produced it");
  if (row.review) throw new Error("this proposal already carries a review recommendation");
  const review: AgentProposalReview = {
    taskId: input.taskId,
    recommendation: input.recommendation,
    note: oneLine(input.note, 1000),
    at: now,
  };
  handle().query("UPDATE agent_proposal SET review = ? WHERE id = ? AND status = 'pending' AND review IS NULL").run(JSON.stringify(review), id);
  db().ledger({ taskId: input.taskId, runId: null, action: "memory.proposal.recommended", initiator: "agent", device: null, detail: { id, recommendation: input.recommendation } });
  return getProposal(id);
}

export interface ProposalReviewResult {
  proposal: AgentProposalSummary;
  applied: boolean;
}

/**
 * The person's decision. This is the only path that applies a correction or writes a proposed page.
 * A page a person edited is a conflict, not an overwrite; a stale correction is refused.
 */
export function reviewProposal(id: string, action: "accept" | "reject", actor: { device: string; scope: string }, note?: string, now = Date.now()): ProposalReviewResult {
  const row = handle().query("SELECT * FROM agent_proposal WHERE id = ?").get(id) as ProposalRow | null;
  if (!row) throw new Error("no such proposal");
  if (row.status !== "pending") throw new Error(`the proposal is ${row.status}`);
  const parsed = parseRow(row);
  let applied = false;
  if (action === "accept") {
    if (parsed.data.kind === "correction") {
      const correction = parsed.data;
      const current = longNotes().find((entry) => entry.id === correction.noteId);
      if (!current) throw new Error("the note this correction names no longer exists");
      if (current.version !== correction.expectedVersion) throw new Error(`the note changed (expected v${correction.expectedVersion}, found v${current.version})`);
      if (!ownsMemory(row.task_id,current)) throw Error('Memory is read-only outside its original conversation');
      correctMemory(correction.noteId, correction.text, actor);
      applied = true;
    } else {
      if (parsed.data.maintenance) {
        if (!flag('wiki.write')) throw new Error('wiki.write is off');
        const task = db().task(row.task_id);
        const grant = task && grantForTask(task);
        if (!task || !['done','working'].includes(task.status) || task.meta.mergedInto || task.meta.knowledgeMaintenance !== '1' ||
            task.meta.actorScope !== 'full' || !grant?.knowledge || !grant.scopes.includes(parsed.data.suggestion.scope)) {
          throw new Error('the maintenance task is no longer authorized');
        }
      }
      proposalStillApplies(parsed.data);
      const written = writePage({
        kind: parsed.data.suggestion.kind as WikiKind,
        title: parsed.data.suggestion.title,
        body: parsed.data.suggestion.body,
        scope: parsed.data.suggestion.scope,
        project: parsed.data.suggestion.project,
        sources: parsed.data.suggestion.sources as WikiSource[],
        origin: parsed.data.maintenance?.reportThreadId ? 'reviewed-report' : 'person',
        expectedVersion: parsed.data.baseVersion ?? parsed.data.suggestion.expectedVersion,
        now,
      });
      if (!written.page) throw new Error(written.problem ?? "the wiki page was refused");
      applied = true;
    }
  }
  const status: AgentProposalStatus = action === "accept" ? "approved" : "rejected";
  handle().query("UPDATE agent_proposal SET status = ? WHERE id = ? AND status = 'pending'").run(status, id);
  db().ledger({ taskId: row.task_id, runId: null, action: `memory.proposal.${status}`, initiator: "person", device: actor.device, detail: { id, note: note ? oneLine(note, 500) : null } });
  return { proposal: getProposal(id)!, applied };
}

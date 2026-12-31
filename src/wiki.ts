import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { db } from "./store";
import { hashAnswer, observationForReport } from "./delivery-check";
import { flag } from "./flags";
import { sampleReplaced } from "./sample-correction";
import { sourceRefForgotten, wikiForgotten } from "./governance/tombstones";
import type { Grant } from "./context/scope";
import { talkAllowsRoot } from './context/talk-history';
import { sourceVisibleByGrant } from './knowledge/source-service';
import { matchesSelectedProject, noteScope } from './knowledge/note-scope';
import { digestContent, memoryObjectId, publishMemoryRevision, recordMemoryDependency, revokeMemoryObject, versionRef } from "./memory/core";
import { longNotes } from './wake/memory';
import { allows, grantForTask } from "./context/scope";

/**
 * The long-term wiki: what we currently think, with the evidence that says so.
 *
 * The raw records — conversations, papers, runs — stay the authority. A page is a dated reading of
 * them, written by a controlled service rather than by a model, and every page lists the sources it
 * rests on. That is what makes "we changed our mind" answerable: the page has a version, the version
 * has sources, and a source that is withdrawn can be seen to remove a claim rather than quietly
 * change it.
 */

export type WikiKind = "me" | "projects" | "topics" | "papers" | "ideas";

export interface WikiSource {
  /** A stable id: task, thread row, saved source, concept, note, person or another page. */
  id: string;
  kind: "task" | "message" | "source" | "concept" | "person" | "note" | "wiki";
  version: string;
}

export interface WikiPage {
  id: string;
  kind: WikiKind;
  slug: string;
  title: string;
  scope: string;
  project: string;
  version: number;
  updated: number;
  /** A person edited this page; a generated change must stop and ask rather than overwrite. */
  edited: boolean;
  /** Some evidence was withdrawn; the page is still readable and says which claims are weaker. */
  partial: boolean;
  sources: WikiSource[];
  body: string;
}

export interface WikiJob {
  id: string;
  pageId: string;
  reason: "task-done" | "decision" | "article" | "remember" | "idle" | "migrate";
  payload: string;
  status: "queued" | "applied" | "skipped" | "conflict" | "failed";
  attempts: number;
  createdAt: number;
  updatedAt: number;
  problem: string | null;
  /** The memory revision when this job was queued; a later revision makes the payload stale. */
  epoch: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wiki_page (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL,
  scope TEXT NOT NULL, project TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL,
  updated INTEGER NOT NULL, edited INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL DEFAULT 0,
  sources TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(kind, slug)
);
CREATE TABLE IF NOT EXISTS wiki_revision (
  page_id TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL, source TEXT NOT NULL,
  body TEXT NOT NULL, sources TEXT NOT NULL, PRIMARY KEY (page_id, version)
);
CREATE TABLE IF NOT EXISTS wiki_job (
  id TEXT PRIMARY KEY, page_id TEXT NOT NULL, reason TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, problem TEXT, epoch INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS wiki_job_queue ON wiki_job(status, created_at);
`;

let ensured: unknown = null;

function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    const columns = new Set((h.query("PRAGMA table_info(wiki_job)").all() as { name: string }[]).map((column) => column.name));
    if (!columns.has("epoch")) h.exec("ALTER TABLE wiki_job ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0");
    ensured = h;
  }
  return h;
}

/** Creates the wiki tables on the current store; migrations write through the same schema. */
export function ensureWikiSchema(): void {
  handle();
}

export function wikiDir(): string {
  return join(process.env.VICBOT_HOME ?? join(homedir(), ".vicbot"), "memory", "wiki");
}

function pagePath(page: Pick<WikiPage, "kind" | "slug">): string {
  return join(wikiDir(), page.kind, `${page.slug}.md`);
}

function slugify(title: string): string {
  const ascii = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (ascii.length >= 3) return ascii.slice(0, 60);
  return createHash("sha256").update(title).digest("hex").slice(0, 10);
}

export function pageId(kind: WikiKind, slug: string): string {
  return `wiki:${kind}:${slug}`;
}

/**
 * The file name a page gets.
 *
 * A project page carries its project in the slug, so the same subject in two projects is two pages
 * rather than one page two people can see. Merging them would be a permission decision made by a file
 * name; keeping them apart is the only arrangement where "visible scope" means anything.
 */
export function slugFor(title: string, project = ""): string {
  const base = slugify(title);
  if (!project.trim()) return base;
  return `${slugify(project) || "project"}-${base}`;
}

function frontMatter(page: WikiPage): string {
  const lines = [
    "---",
    `id: ${page.id}`,
    `kind: ${page.kind}`,
    `title: ${page.title.replace(/\n/g, " ")}`,
    `scope: ${page.scope}`,
    `project: ${page.project}`,
    `version: ${page.version}`,
    `updated: ${new Date(page.updated).toISOString()}`,
    `edited: ${page.edited}`,
    `partial: ${page.partial}`,
    `sources: ${page.sources.map((source) => `${source.kind}:${source.id}@${source.version}`).join(", ")}`,
    "---",
    "",
  ];
  return lines.join("\n");
}

function parsePage(raw: string, fallback: { id: string; kind: WikiKind; slug: string }): WikiPage | null {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
  if (!match) return null;
  const meta = new Map<string, string>();
  for (const line of match[1]!.split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) meta.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  const sources = (meta.get("sources") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [ref, version] = entry.split("@");
      const [kind, ...rest] = (ref ?? "").split(":");
      return { kind: (kind ?? "task") as WikiSource["kind"], id: rest.join(":"), version: version ?? "" };
    })
    .filter((source) => source.id);
  return {
    id: meta.get("id") ?? fallback.id,
    kind: (meta.get("kind") as WikiKind) ?? fallback.kind,
    slug: fallback.slug,
    title: meta.get("title") ?? fallback.slug,
    scope: meta.get("scope") ?? "",
    project: meta.get("project") ?? "",
    version: Number(meta.get("version") ?? "1") || 1,
    updated: Date.parse(meta.get("updated") ?? "") || Date.now(),
    edited: meta.get("edited") === "true",
    partial: meta.get("partial") === "true",
    sources,
    body: match[2]!.trim(),
  };
}

export function readPage(kind: WikiKind, slug: string): WikiPage | null {
  const path = pagePath({ kind, slug });
  if (!existsSync(path)) return null;
  return parsePage(readFileSync(path, "utf8"), { id: pageId(kind, slug), kind, slug });
}

/** A page by its stable id (`wiki:<kind>:<slug>`), as used by retrieval and the read ledger. */
export function pageById(id: string): WikiPage | null {
  const match = /^wiki:(me|projects|topics|papers|ideas):(.+)$/u.exec(id);
  if (!match) return null;
  return readPage(match[1] as WikiKind, match[2]!);
}

/**
 * Permanent removal of one page: file, live row, every revision body and any queued job.
 *
 * Its tombstone is written by the governance service rather than here, so a caller cannot delete a
 * page through this helper and accidentally leave a generated rebuild free to recreate it.
 */
export function deleteWikiPage(id: string): WikiPage | null {
  const page = pageById(id);
  const row = handle().query("SELECT * FROM wiki_page WHERE id = ?").get(id) as Record<string, unknown> | null;
  if (!page && !row) return null;
  if (page) {
    try {
      rmSync(pagePath(page), { force: true });
    } catch {}
  }
  handle().query("DELETE FROM wiki_revision WHERE page_id = ?").run(id);
  handle().query("DELETE FROM wiki_job WHERE page_id = ?").run(id);
  handle().query("DELETE FROM wiki_page WHERE id = ?").run(id);
  try {
    revokeMemoryObject(memoryObjectId("wiki", id), { status: "withdrawn", reason: "wiki page deleted" });
  } catch {}
  if (page) return page;
  return {
    id,
    kind: row!.kind as WikiKind,
    slug: String(row!.slug),
    title: String(row!.title),
    scope: String(row!.scope),
    project: String(row!.project ?? ""),
    version: Number(row!.version ?? 1),
    updated: Number(row!.updated ?? Date.now()),
    edited: row!.edited === 1,
    partial: row!.partial === 1,
    sources: (() => { try { return JSON.parse(String(row!.sources)) as WikiSource[]; } catch { return []; } })(),
    body: String(row!.body ?? ""),
  };
}

export function listPages(): WikiPage[] {
  const root = wikiDir();
  if (!existsSync(root)) return [];
  const pages: WikiPage[] = [];
  for (const kind of readdirSync(root, { withFileTypes: true })) {
    if (!kind.isDirectory()) continue;
    for (const file of readdirSync(join(root, kind.name), { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      const page = readPage(kind.name as WikiKind, file.name.slice(0, -3));
      if (page) pages.push(page);
    }
  }
  return pages.sort((a, b) => b.updated - a.updated);
}

function dbPage(page: WikiPage): void {
  handle()
    .query(
      `INSERT INTO wiki_page (id, kind, slug, title, scope, project, version, updated, edited, partial, sources, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, scope = excluded.scope, project = excluded.project,
         version = excluded.version, updated = excluded.updated, edited = excluded.edited, partial = excluded.partial,
         sources = excluded.sources, body = excluded.body`,
    )
    .run(page.id, page.kind, page.slug, page.title, page.scope, page.project, page.version, page.updated, page.edited ? 1 : 0, page.partial ? 1 : 0, JSON.stringify(page.sources), page.body);
}

function writeFile(page: WikiPage): void {
  mkdirSync(join(wikiDir(), page.kind), { recursive: true, mode: 0o700 });
  writeFileSync(pagePath(page), `${frontMatter(page)}${page.body}\n`, { mode: 0o600 });
}

export interface WriteRequest {
  kind: WikiKind;
  title: string;
  body: string;
  scope: string;
  project?: string;
  sources: WikiSource[];
  /** Who asked: a job reason, or "person" for a manual edit. */
  origin: string;
  /** The version the writer read; a mismatch is a conflict, not an overwrite. */
  expectedVersion?: number;
  now?: number;
}

/**
 * Writes a page, or refuses to.
 *
 * The refusals are the point. A body with no source is not written (a claim nobody can check). A page
 * a person edited is not overwritten by a generated one (the person wins, and the job is marked
 * conflict). A version mismatch re-reads rather than clobbers (two writers, one page).
 */
function syncWikiMemory(page: WikiPage): void {
  const pub = publishMemoryRevision({
    id: page.id,
    kind: "wiki",
    retention: "long",
    scope: page.scope,
    project: page.project,
    version: page.version,
    digest: digestContent(page.body),
    locator: pagePath(page),
    recordedAt: page.updated,
  });
  if (!pub.ok) return;
  for (const source of page.sources) {
    if (source.kind !== "note" && source.kind !== "wiki" && source.kind !== "source" && source.kind !== "message") continue;
    const ver = Number(source.version);
    if (!Number.isSafeInteger(ver) || ver < 1) continue;
    recordMemoryDependency({
      resultRef: pub.ref,
      relation: "cites",
      sourceRef: versionRef(memoryObjectId(source.kind, source.id), ver),
      scope: page.scope,
      mode: "current",
      now: page.updated,
    });
  }
}

export function writePage(request: WriteRequest): { page: WikiPage | null; problem: string | null } {
  if (!request.sources.length) return { page: null, problem: "no sources: a page without evidence is a rumour" };
  const project = (request.project ?? "").trim();
  const slug = slugFor(request.title, project);
  const id = pageId(request.kind, slug);
  if (request.origin !== "person") {
    if (wikiForgotten(id)) return { page: null, problem: "the page was permanently forgotten; only a person can write it again" };
    const stale = request.sources.find((source) => sourceRefForgotten(source.kind, source.id));
    if (stale) return { page: null, problem: `a source this page cites (${stale.kind}:${stale.id}) was permanently forgotten` };
  }
  const existing = readPage(request.kind, slug);
  if (existing?.edited && request.origin !== "person") return { page: null, problem: "the page was edited by hand; read it and merge" };
  const version = (existing?.version ?? 0) + 1;
  if (request.expectedVersion !== undefined && existing && existing.version !== request.expectedVersion) {
    return { page: null, problem: `the page changed (expected v${request.expectedVersion}, found v${existing.version})` };
  }
  const page: WikiPage = {
    id: pageId(request.kind, slug),
    kind: request.kind,
    slug,
    title: request.title,
    scope: request.scope,
    project,
    version,
    updated: request.now ?? Date.now(),
    edited: request.origin === "person",
    partial: existing?.partial ?? false,
    sources: dedupeSources([...(existing?.sources ?? []), ...request.sources]),
    body: request.body.trim(),
  };
  writeFile(page);
  dbPage(page);
  handle()
    .query("INSERT OR REPLACE INTO wiki_revision (page_id, version, at, source, body, sources) VALUES (?, ?, ?, ?, ?, ?)")
    .run(page.id, page.version, page.updated, request.origin, page.body, JSON.stringify(page.sources));
  syncWikiMemory(page);
  // A page is a material whose title and citations are graph relations. Index after the page and its
  // revision are durable; a failure here is a derived-index failure, not a failed page write.
  try {
    const { ingestKnowledgeGraph } = require("./knowledge/ingest") as typeof import("./knowledge/ingest");
    ingestKnowledgeGraph({ now: page.updated, source: { kind: "wiki", id: page.id } });
  } catch {}
  return { page, problem: null };
}

function dedupeSources(sources: WikiSource[]): WikiSource[] {
  const seen = new Map<string, WikiSource>();
  for (const source of sources) seen.set(`${source.kind}:${source.id}`, source);
  return [...seen.values()];
}

export function history(pageIdValue: string): { version: number; at: number; source: string; body: string }[] {
  return handle().query("SELECT version, at, source, body FROM wiki_revision WHERE page_id = ? ORDER BY version DESC").all(pageIdValue) as { version: number; at: number; source: string; body: string }[];
}

/** Rolls a page back to an earlier revision, as a new revision. Nothing is deleted. */
export function revert(pageIdValue: string, version: number, now = Date.now()): WikiPage | null {
  const row = handle().query("SELECT body, sources FROM wiki_revision WHERE page_id = ? AND version = ?").get(pageIdValue, version) as { body: string; sources: string } | null;
  const page = handle().query("SELECT * FROM wiki_page WHERE id = ?").get(pageIdValue) as { kind: WikiKind; slug: string; title: string; scope: string; project: string; version: number } | null;
  if (!row || !page) return null;
  const restored: WikiPage = {
    id: pageIdValue,
    kind: page.kind,
    slug: page.slug,
    title: page.title,
    scope: page.scope,
    project: page.project,
    version: page.version + 1,
    updated: now,
    edited: true,
    partial: false,
    sources: JSON.parse(row.sources) as WikiSource[],
    body: row.body,
  };
  writeFile(restored);
  dbPage(restored);
  syncWikiMemory(restored);
  handle().query("INSERT OR REPLACE INTO wiki_revision (page_id, version, at, source, body, sources) VALUES (?, ?, ?, ?, ?, ?)").run(restored.id, restored.version, now, "revert", restored.body, JSON.stringify(restored.sources));
  return restored;
}

function memoryEpochNow(): number {
  try {
    return (require("./knowledge/graph") as typeof import("./knowledge/graph")).memoryEpoch();
  } catch {
    return 0;
  }
}

/** The queue: writes happen off the answer path, once, and with a bounded number of attempts. */
export function enqueueWikiJob(input: { pageId: string; reason: WikiJob["reason"]; payload: string }, now = Date.now()): WikiJob {
  const epoch = memoryEpochNow();
  const job: WikiJob = { id: `wj_${createHash("sha256").update(`${input.pageId}:${input.reason}:${input.payload}`).digest("hex").slice(0, 12)}`, pageId: input.pageId, reason: input.reason, payload: input.payload, status: "queued", attempts: 0, createdAt: now, updatedAt: now, problem: null, epoch };
  handle()
    .query("INSERT OR IGNORE INTO wiki_job (id, page_id, reason, payload, status, attempts, created_at, updated_at, epoch) VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?)")
    .run(job.id, job.pageId, job.reason, job.payload, now, now, epoch);
  return job;
}

export function queuedJobs(limit = 20): WikiJob[] {
  return (handle().query("SELECT * FROM wiki_job WHERE status = 'queued' ORDER BY created_at LIMIT ?").all(limit) as Record<string, unknown>[]).map(toJob);
}

function toJob(row: Record<string, unknown>): WikiJob {
  return {
    id: row.id as string,
    pageId: row.page_id as string,
    reason: row.reason as WikiJob["reason"],
    payload: row.payload as string,
    status: row.status as WikiJob["status"],
    attempts: row.attempts as number,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
    problem: (row.problem as string | null) ?? null,
    epoch: Number(row.epoch ?? 0),
  };
}

export interface Suggestion {
  kind: WikiKind;
  title: string;
  body: string;
  sources: WikiSource[];
  scope: string;
  project?: string;
  expectedVersion?: number;
}

/** The only shape a model may submit: a page, its sources, and a version it read. */
export function validateSuggestion(raw: unknown): { suggestion: Suggestion | null; problem: string | null } {
  if (!raw || typeof raw !== "object") return { suggestion: null, problem: "not an object" };
  const value = raw as Record<string, unknown>;
  const kinds: WikiKind[] = ["me", "projects", "topics", "papers", "ideas"];
  if (!kinds.includes(value.kind as WikiKind)) return { suggestion: null, problem: "unknown page kind" };
  if (typeof value.title !== "string" || value.title.trim().length < 2) return { suggestion: null, problem: "a page needs a title" };
  if (typeof value.body !== "string" || value.body.trim().length < 10) return { suggestion: null, problem: "a page needs a body" };
  if (!Array.isArray(value.sources) || !value.sources.length) return { suggestion: null, problem: "a page needs sources" };
  const sources = value.sources.filter((source): source is WikiSource => !!source && typeof source === "object" && typeof (source as WikiSource).id === "string" && (source as WikiSource).id.length > 0);
  if (!sources.length) return { suggestion: null, problem: "a page needs sources with ids" };
  if (/(?:password|api[_-]?key|secret)\s*[:=]/i.test(value.body)) return { suggestion: null, problem: "a secret is not a wiki claim" };
  return {
    suggestion: {
      kind: value.kind as WikiKind,
      title: value.title.trim(),
      body: value.body.trim(),
      sources,
      scope: typeof value.scope === "string" ? value.scope : "",
      project: typeof value.project === "string" ? value.project : "",
      expectedVersion: typeof value.expectedVersion === "number" ? value.expectedVersion : undefined,
    },
    problem: null,
  };
}

export interface DrainReport {
  applied: number;
  conflicts: number;
  skipped: number;
  failed: number;
  remaining: number;
}

/** The delivered report a queued page says it came from. */
export interface ReportBinding {
  taskId: string;
  threadId: number;
}

export function reportPageBody(title: string, body: string, binding: ReportBinding): string {
  return `## ${title}\n\n${body.slice(0, 2400)}\n\n_Report from task ${binding.taskId}, message #${binding.threadId}._`;
}

/** The report row a generated page says it came from, read from the page's own footer. */
export function reportBindingFromBody(body: string): ReportBinding | null {
  const match = /\n_Report from task ([^,\s]+), message #(\d+)\._$/u.exec(body);
  if (!match) return null;
  const threadId = Number(match[2]);
  return Number.isInteger(threadId) && threadId > 0 ? { taskId: match[1]!, threadId } : null;
}

/**
 * Why a queued report may not become a page, or null when it may.
 *
 * A page says "this is what we currently think", so the answer it rests on has to be the one this
 * task delivered: the same row, the same task, the same words. And the check on that answer has to
 * have compared it with the record and found it consistent. Everything else is a claim with no
 * owner — a row of another task, a row the person never saw, a body that does not carry the words
 * that were delivered, or a delivery the check could not attribute to one run. Each is refused with
 * its own reason rather than assumed fine: "I could not check this" is not "this is consistent".
 *
 * The check is read here, not frozen into the payload when the page was queued. A record can be
 * corrected between the delivery and the drain, and the queue is drained after the person already has
 * their answer — the moment a candidate becomes a page is the moment to look.
 */
export function reportProblem(binding: unknown, body: string, page?: Suggestion): string | null {
  if (!binding || typeof binding !== "object") return "the page names no report row";
  const value = binding as Record<string, unknown>;
  const taskId = typeof value.taskId === "string" ? value.taskId.trim() : "";
  const threadId = Number(value.threadId);
  if (!taskId || !Number.isInteger(threadId) || threadId <= 0) return "the page names no report row";
  const task = db().task(taskId);
  if (!task || task.status !== "done") return "the report task is missing or no longer done";
  const grant = grantForTask(task);
  if (!grant.knowledge) return "the report task no longer has knowledge access";
  if (page) {
    const scope = grant.scopes.find((s) => s.startsWith("proj:")) ?? grant.scopes.find((s) => s.startsWith("personal:")) ?? "conv:" + taskId;
    if (page.scope !== scope || page.project !== (task.meta.project ?? "").trim() || page.kind !== "topics" ||
        page.title !== (task.title || task.goal).trim().slice(0, 80)) return "the report page no longer matches the task scope or title";
  }
  const row = db().threadRow(threadId);
  if (!row) return "report row #" + threadId + " does not exist";
  if (row.taskId !== taskId) return "report row #" + threadId + " belongs to another task";
  if (row.author !== "host" || row.kind !== "report") return "row #" + threadId + " is not a report";
  if (row.delivery !== "sent" || db().withdrawnBeforeDelivery([row]).has(threadId)) return "report #" + threadId + " was not delivered to the person";
  if (!flag("wiki.write")) return "wiki.write is off";
  const words = row.text.trim();
  if (words.length < 80) return "report #" + threadId + " is too short to be a page";
  if (page && (page.sources.length !== 1 || page.sources[0]?.kind !== "task" || page.sources[0].id !== taskId)) return "the report source does not match its task";
  const expected = page ? reportPageBody(page.title, words, { taskId, threadId }) : words;
  if (body !== expected) return "the page body does not match the delivered report";
  const observation = observationForReport(taskId, threadId);
  if (!observation) return "report #" + threadId + " has no delivered-answer check";
  if (observation.verdict === "conflict") {
    const figures = observation.current || observation.stated ? ` (record ${observation.current ?? "?"}, answer ${observation.stated ?? "?"})` : "";
    return "the delivered answer conflicts with the record" + figures;
  }
  if (observation.verdict !== "consistent") return "the delivered answer could not be compared with the record";
  // Standard completion reports add one heading. A shortened or rewritten result cannot inherit
  // the check on the full answer, even if both came from the same run.
  const header = words.startsWith("Done: #" + taskId + " " + task.title + "\n") ? words.indexOf("\n") : -1;
  if (hashAnswer(words) !== observation.answerHash &&
      (header < 0 || hashAnswer(words.slice(header + 1)) !== observation.answerHash)) {
    return "the delivered text differs from the checked answer";
  }
  if (sampleReplaced(taskId, threadId, words)) return "the person corrected the sample size after this report";
  return null;
}

/** Applies queued jobs. Every path ends by recording why, so a stuck page can be explained. */
export function drainWikiQueue(limit = 10, now = Date.now()): DrainReport {
  const jobs = queuedJobs(limit);
  const report: DrainReport = { applied: 0, conflicts: 0, skipped: 0, failed: 0, remaining: 0 };
  for (const job of jobs) {
    try {
      const currentEpoch = memoryEpochNow();
      if (job.epoch > 0 && currentEpoch > 0 && job.epoch !== currentEpoch) {
        finish(job, "skipped", "memory changed after this page was queued; read the current record and propose again", now);
        report.skipped += 1;
        continue;
      }
      const parsed = JSON.parse(job.payload) as unknown;
      const result = validateSuggestion(parsed);
      if (!result.suggestion) {
        finish(job, "skipped", result.problem, now);
        report.skipped += 1;
        continue;
      }
      // Removing a report binding must not turn an existing task job into a manual suggestion.
      const binding = (parsed as Record<string, unknown>).report;
      if (job.reason === "task-done" || binding !== undefined) {
        const problem = reportProblem(binding, result.suggestion.body, result.suggestion);
        if (problem) {
          const status = problem.startsWith("the delivered answer conflicts") ? "conflict" : "skipped";
          finish(job, status, problem, now);
          if (status === "conflict") report.conflicts += 1;
          else report.skipped += 1;
          continue;
        }
      }
      const written = writePage({ ...result.suggestion, origin: job.reason, now });
      if (written.problem) {
        const status = written.problem.includes("edited by hand") || written.problem.includes("page changed") ? "conflict" : "skipped";
        finish(job, status, written.problem, now);
        if (status === "conflict") report.conflicts += 1;
        else report.skipped += 1;
        continue;
      }
      finish(job, "applied", null, now);
      report.applied += 1;
    } catch (error) {
      finish(job, "failed", error instanceof Error ? error.message : String(error), now);
      report.failed += 1;
    }
  }
  report.remaining = (handle().query("SELECT COUNT(*) AS c FROM wiki_job WHERE status = 'queued'").get() as { c: number }).c;
  return report;
}

function finish(job: WikiJob, status: WikiJob["status"], problem: string | null, now: number): void {
  handle().query("UPDATE wiki_job SET status = ?, attempts = attempts + 1, updated_at = ?, problem = ? WHERE id = ?").run(status, now, problem, job.id);
}

/**
 * Removes the sources that match a dependency and marks the page partial.
 *
 * A page is a claim about evidence. When the evidence is corrected or withdrawn the page is not
 * rewritten behind the person's back — it keeps its body, loses the source, and says so. The next
 * reviewed write can rebuild it. `match` sees the page and each of its sources, so an old migrated
 * page can be recognised by its revision origin as well as by the source it cites.
 */
export function retirePageEvidence(
  match: (page: WikiPage, source: WikiSource) => boolean,
  now = Date.now(),
  reason = "invalid-source",
): number {
  let touched = 0;
  for (const page of listPages()) {
    const kept = page.sources.filter((source) => !match(page, source));
    if (kept.length === page.sources.length) continue;
    const next: WikiPage = { ...page, version: page.version + 1, updated: now, partial: true, sources: kept };
    writeFile(next);
    dbPage(next);
    handle()
      .query("INSERT OR REPLACE INTO wiki_revision (page_id, version, at, source, body, sources) VALUES (?, ?, ?, ?, ?, ?)")
      .run(next.id, next.version, now, reason, next.body, JSON.stringify(next.sources));
    touched += 1;
  }
  return touched;
}

/** A withdrawn source removes its support immediately, and says so on the page. */
export function forgetSource(sourceId: string, now = Date.now()): number {
  return retirePageEvidence((_page, source) => source.id === sourceId, now, "forget-source");
}

/** Which process wrote a page revision: a migration, a person, a report or an invalidation. */
export function revisionOrigin(pageIdValue: string, version: number): string | null {
  const row = handle()
    .query("SELECT source FROM wiki_revision WHERE page_id = ? AND version = ?")
    .get(pageIdValue, version) as { source?: string } | null;
  return row?.source ?? null;
}

/** Pages this grant may read. A page is visible only inside the scope it was written for. */
/** The same live check gates Wiki text, graph traversal and reuse of an old vector hit. */
export function reviewedReportState(page: WikiPage): 'current' | 'superseded' | 'unavailable' {
  if (revisionOrigin(page.id, page.version) !== 'reviewed-report') return 'current';
  const ref = reportBindingFromBody(page.body);
  if (!ref || page.partial || wikiForgotten(page.id) || sourceRefForgotten('task',ref.taskId)) return 'unavailable';
  const {taskId,threadId} = ref;
  const source = db().task(taskId);
  const row = db().threadRow(threadId);
  if (!source || source.meta.mergedInto || source.status !== 'done' || source.meta.actorScope === 'notify' ||
      source.resultInvalid || source.meta.deliveryInvalid === '1' || !grantForTask(source).knowledge ||
      `proj:${source.meta.project}` !== page.scope || !row || row.taskId !== taskId || row.kind !== 'report' ||
      row.author !== 'host' || row.delivery !== 'sent' || db().withdrawnBeforeDelivery([row]).has(threadId) ||
      reportPageBody(page.title,row.text.trim(),ref) !== page.body) return 'unavailable';
  const newer = handle().query("SELECT 1 FROM thread WHERE task_id=? AND kind='report' AND author='host' AND delivery='sent' AND id>? LIMIT 1").get(taskId,threadId);
  if (newer || !page.sources.some(s => s.kind === 'task' && s.id === taskId && s.version === String(source.updatedAt)) ||
      sampleReplaced(taskId,threadId,row.text)) return 'superseded';
  return 'current';
}

/** A generated report can outlive the short-term topic. Keep its file and revisions intact.
 * The scope filter precedes all source checks. No correction text crosses into a page's scope. */
export function readablePages(grant: Grant, history = false): (WikiPage & { superseded?: boolean })[] {
  if (!allows(grant, { knowledge: true })) return [];
  const visible: (WikiPage & { superseded?: boolean })[] = [];
  const taskProjects = new Map<string, string | null>();
  const currentProject = (id: string) => {
    if (!taskProjects.has(id)) {
      const task = db().task(id);
      const root = task && task.rootId && task.rootId !== task.id ? db().task(task.rootId) : task;
      taskProjects.set(id, root ? `proj:${(root.meta.project ?? "").trim()}` : null);
    }
    return taskProjects.get(id);
  };
  for (const page of listPages()) {
    if (!grant.scopes.includes(page.scope)) continue;
    if (grant.talkRecall !== undefined && page.sources.some(source => {
      if (source.kind !== 'task' && source.kind !== 'message') return false;
      const row = source.kind==='message' ? db().threadRow(Number(source.id)) : null;
      if (row && (row.delivery!=='sent' || db().withdrawnBeforeDelivery([row]).has(row.id))) return true;
      const id = source.kind==='task' ? source.id : row?.taskId;
      const task = id && db().task(id);
      return !task || !talkAllowsRoot(grant,task.rootId || task.id);
    })) continue;
    // A stale copy may still be inspected by its owner in the revision UI, never by recall.
    if (page.partial && revisionOrigin(page.id, page.version)?.startsWith("knowledge.")) continue;
    // A generated project summary must not outlive its tasks' project membership.
    // Check the current root too: a child task may still carry the old project label.
    if (!page.edited && page.kind === "topics" && page.scope.startsWith("proj:")) {
      const stale = page.sources.some(source => source.kind === "task" && currentProject(source.id) !== page.scope);
      // A migration copied a scoped note, sometimes from an earlier installation with no task DB.
      // Its project belongs to the note. Only the exact migrated revision has that provenance.
      if (stale && !handle().query(`SELECT 1 FROM wiki_revision WHERE page_id = ? AND version = ?
        AND source = 'migrate' AND body = ?`).get(page.id, page.version, page.body)) continue;
    }
    const state = reviewedReportState(page);
    if (state !== 'current') {
      if (history && state === 'superseded') visible.push({...page,superseded:true});
      continue;
    }
    const ref = !page.edited && page.kind === "topics" ? reportBindingFromBody(page.body) : null;
    if (ref && page.sources.some(s => s.kind === "task" && s.id === ref.taskId)) {
      const taskId = ref.taskId;
      const threadId = ref.threadId;
      const row = db().threadRow(threadId);
      if (!row || row.taskId !== taskId || row.kind !== "report" || row.author !== "host" || row.delivery !== "sent") continue;
      if (db().withdrawnBeforeDelivery([row]).has(threadId)) continue;
      if (sampleReplaced(taskId, threadId, row.text)) {
        if (history) visible.push({ ...page, superseded: true });
        continue;
      }
    }
    visible.push(page);
  }
  // Project, library and Talk recall share the same dependency checks.
  // A derived page may cite a page that failed the checks above. Follow only
  // in-scope, current revisions. A missing dependency or a cycle fails closed.
  const pages = new Map(visible.map(page => [page.id, page]));
  const allowed = new Map<string,boolean>();
  let notes:ReturnType<typeof longNotes> | undefined;
  function supported(page:WikiPage, depth=0):boolean {
    if(depth>=128 || (depth>0 && page.partial))return false;
    if (allowed.has(page.id)) return allowed.get(page.id)!;
    allowed.set(page.id, false);
    const ok = page.sources.every(source => {
      if (source.kind==='wiki') {
        const parent=pages.get(source.id);
        return !!parent && String(parent.version)===source.version && supported(parent,depth+1);
      }
      if (source.kind==='note') {
        const note=(notes ??= longNotes()).find(n=>n.id===source.id);
        return !!note && !note.deleted && note.recall && String(note.version)===source.version &&
          matchesSelectedProject(note,grant) && grant.scopes.includes(noteScope(note,grant.userId));
      }
      if (source.kind==='source') {
        const material=db().savedSource(source.id);
        return !!material && String(material.updatedAt)===source.version && sourceVisibleByGrant(material,grant);
      }
      return ['task','message','person','concept'].includes(source.kind);
    });
    allowed.set(page.id,ok);
    return ok;
  }
  // Keep a withdrawn page discoverable as an incomplete catalogue entry.
  // No claim text or derivation can be recovered from the old body here.
  return visible.filter(page=>supported(page)).map(page=>page.partial
    ? {...page,body:`# ${page.title}\n\n部分来源已撤回，原文暂不可用。`} : page);
}

export const WIKI_KINDS: readonly WikiKind[] = ["me", "projects", "topics", "papers", "ideas"];

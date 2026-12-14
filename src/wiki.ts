import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { db } from "./store";
import type { Grant } from "./context/scope";
import { allows } from "./context/scope";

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
  /** A stable id: task, thread row, saved source, concept. */
  id: string;
  kind: "task" | "message" | "source" | "concept" | "person";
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
  updated_at INTEGER NOT NULL, problem TEXT
);
CREATE INDEX IF NOT EXISTS wiki_job_queue ON wiki_job(status, created_at);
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
export function writePage(request: WriteRequest): { page: WikiPage | null; problem: string | null } {
  if (!request.sources.length) return { page: null, problem: "no sources: a page without evidence is a rumour" };
  const project = (request.project ?? "").trim();
  const slug = slugFor(request.title, project);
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
  handle().query("INSERT OR REPLACE INTO wiki_revision (page_id, version, at, source, body, sources) VALUES (?, ?, ?, ?, ?, ?)").run(restored.id, restored.version, now, "revert", restored.body, JSON.stringify(restored.sources));
  return restored;
}

/** The queue: writes happen off the answer path, once, and with a bounded number of attempts. */
export function enqueueWikiJob(input: { pageId: string; reason: WikiJob["reason"]; payload: string }, now = Date.now()): WikiJob {
  const job: WikiJob = { id: `wj_${createHash("sha256").update(`${input.pageId}:${input.reason}:${input.payload}`).digest("hex").slice(0, 12)}`, pageId: input.pageId, reason: input.reason, payload: input.payload, status: "queued", attempts: 0, createdAt: now, updatedAt: now, problem: null };
  handle()
    .query("INSERT OR IGNORE INTO wiki_job (id, page_id, reason, payload, status, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', 0, ?, ?)")
    .run(job.id, job.pageId, job.reason, job.payload, now, now);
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

/** Applies queued jobs. Every path ends by recording why, so a stuck page can be explained. */
export function drainWikiQueue(limit = 10, now = Date.now()): DrainReport {
  const jobs = queuedJobs(limit);
  const report: DrainReport = { applied: 0, conflicts: 0, skipped: 0, failed: 0, remaining: 0 };
  for (const job of jobs) {
    try {
      const parsed = JSON.parse(job.payload) as unknown;
      const result = validateSuggestion(parsed);
      if (!result.suggestion) {
        finish(job, "skipped", result.problem, now);
        report.skipped += 1;
        continue;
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

/** A withdrawn source removes its support immediately, and says so on the page. */
export function forgetSource(sourceId: string, now = Date.now()): number {
  const pages = listPages();
  let touched = 0;
  for (const page of pages) {
    if (!page.sources.some((source) => source.id === sourceId)) continue;
    const next: WikiPage = { ...page, version: page.version + 1, updated: now, partial: true, sources: page.sources.filter((source) => source.id !== sourceId) };
    writeFile(next);
    dbPage(next);
    handle().query("INSERT OR REPLACE INTO wiki_revision (page_id, version, at, source, body, sources) VALUES (?, ?, ?, ?, ?, ?)").run(next.id, next.version, now, "forget-source", next.body, JSON.stringify(next.sources));
    touched += 1;
  }
  return touched;
}

/** Pages this grant may read. A page is visible only inside the scope it was written for. */
export function readablePages(grant: Grant): WikiPage[] {
  if (!allows(grant, { knowledge: true })) return [];
  return listPages().filter((page) => grant.scopes.includes(page.scope));
}

export const WIKI_KINDS: readonly WikiKind[] = ["me", "projects", "topics", "papers", "ideas"];

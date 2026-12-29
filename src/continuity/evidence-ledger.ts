/**
 * The durable evidence checklist of one conversation.
 *
 * A conversation outlives the process, the native session and the run that happened to assemble a
 * prompt. This module keeps the pieces a continuation actually needs, in the form a reader can
 * check: the original request, the sources that were located (with the version that was read), the
 * searches that already finished, the fields and excerpts that were actually provided, and the
 * citations of the last final answer. It stores quotes, not a new summary.
 *
 * This is deliberately narrower than the answer snapshot. A snapshot is an authorization decision
 * that expires; the checklist is a conversation-local index that survives a restart and is
 * revalidated against the live Library and thread rows every time it is used. A missing source is
 * shown as removed, never silently quoted from an older copy.
 */
import { db } from "../store";
import { researchSource, taskVisibleByGrant } from "../knowledge/source-service";
import { grantForTask } from "../context/scope";
import { identitiesInText, sourceCatalog, sourceIdentity, sourceTitle } from "../answer/identity";
import type { AnswerField, AnswerLanguage } from "../answer/types";
import { normalizeDoi } from "../lookup";
import type { ArticleEvidence, SavedSource, Task, ThreadRow, Verdict } from "../types";

export type EvidenceIntent = "single" | "list" | "search" | "answer" | "work" | "continue";
export type EvidenceSourceStatus = "current" | "rechecked" | "removed" | "revoked";
export type EvidenceCoverage = "metadata" | "abstract" | "excerpt" | "full" | "unknown";

export interface EvidenceSnippet {
  evidenceId?: string;
  section: string;
  text: string;
  sourceUrl?: string;
}

export interface EvidenceRecovery {
  status: "unneeded" | "not_found" | "candidates" | "resolved";
  queries: string[];
}

/**
 * The read-only shape `researchSource(id, grant)` returns in the Evidence Service. It is declared
 * structurally to support test readers. Production uses the same authorized view as the source tools.
 */
export interface ResearchSourceViewLike {
  id: string;
  version: string;
  identity: { kind: string; value: string; verified: boolean };
  catalog: {
    title: string;
    authors: string[];
    year: number | null;
    venue: string | null;
    doi: string | null;
    pmid: string | null;
    arxiv: string | null;
    savedUrl: string;
  };
  materials: {
    kind: string;
    text: string;
    evidenceIds: string[];
    locator: { evidenceId?: string; section?: string; url?: string };
    truncated?: boolean;
  }[];
  reading?: {
    status: string;
    claims?: { field: string; text: string; evidenceIds: string[] }[];
    gaps?: string[];
  } | null;
  availability?: { local: string; state: string; gaps: string[] };
}

export interface ResearchSourceReadResult {
  ok: boolean;
  status?: string;
  reason?: string | null;
  source: ResearchSourceViewLike | null;
}

export type ResearchSourceReader = (id: string, grant: ReturnType<typeof grantForTask>) => ResearchSourceReadResult;

/** One source as this conversation saw it, with the version that made it usable. */
export interface EvidenceSource {
  key: string;
  kind: "library" | "message";
  sourceId?: string;
  row?: number;
  taskId: string | null;
  /** saved source updatedAt, or the thread row timestamp for a message-only record. */
  version: string;
  identity: string | null;
  identityKind: string | null;
  title: string | null;
  doi: string | null;
  pmid: string | null;
  arxiv: string | null;
  url: string | null;
  venue: string | null;
  year: number | null;
  authors: string[];
  fields: string[];
  coverage: EvidenceCoverage;
  status: EvidenceSourceStatus;
  /** The version that triggered a recheck, when the record moved under a stored checklist. */
  previousVersion?: string;
  snippets: EvidenceSnippet[];
  recovery?: EvidenceRecovery;
}

export interface EvidenceSearch {
  query: string;
  via: "tool" | "catalog" | "knowledge";
  status: "complete" | "failed";
  at: number;
  runId: string | null;
}

export interface EvidenceProvided {
  key: string;
  field: string;
  version: string;
  evidenceId?: string;
  snippet?: string;
  at: number;
  /** True when the source moved after this was provided; it is history, not current evidence. */
  stale?: boolean;
}

export interface EvidenceCitation {
  key: string;
  field: string;
  version: string;
  locator: string;
  evidenceId?: string;
  snippet?: string;
  at: number;
  stale?: boolean;
}

export interface EvidenceChecklist {
  version: 1;
  taskId: string;
  rootId: string;
  /** The task's original request, verbatim. */
  question: string;
  /** What that original request was judged to be. */
  intent: EvidenceIntent;
  /** The newest request typed by the person, verbatim. */
  latestRequest: string;
  /** What the newest request was judged to be. */
  latestIntent: EvidenceIntent;
  /** The intent the current session context was assembled for. */
  contextIntent: EvidenceIntent;
  language: AnswerLanguage;
  sources: EvidenceSource[];
  searches: EvidenceSearch[];
  provided: EvidenceProvided[];
  citations: EvidenceCitation[];
  open: string[];
  next: string[];
  recovered: { kind: "restart" | "session" | "budget" | "follow-up"; at: number; reason: string }[];
  createdAt: number;
  updatedAt: number;
  revision: number;
  /** True when this row was first built from a task that predates the checklist. */
  migrated: boolean;
  fingerprint: string;
}

export interface EvidenceChecklistContext {
  checklist: EvidenceChecklist;
  text: string;
  refs: string[];
  /** `sourceId@v<updatedAt>` refs the existing session read ledger already knows how to verify. */
  libraryRefs: string[];
  /** The refs the prompt actually carried; empty when the section was cut. */
  providedRefs: string[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS evidence_checklist (
  task_id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS evidence_checklist_root ON evidence_checklist(root_id, updated_at DESC);
`;

const LIMITS = {
  sources: 16,
  snippetsPerSource: 3,
  snippetChars: 460,
  searches: 12,
  provided: 32,
  citations: 24,
  open: 8,
  next: 8,
  recovered: 8,
  bundleChars: 7200,
  threadRows: 900,
  savedSources: 600,
  childTasks: 12,
  eventsPerTask: 120,
};

let ensured: unknown = null;
function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    ensured = h;
  }
  return h;
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const value = clean(text);
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

function uniq<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function rootTask(task: Task): Task {
  return db().task(task.rootId) ?? task;
}

function tableName(): string {
  return "evidence_checklist";
}

function readRow(taskId: string): { data: string; revision: number; updated_at: number } | null {
  try {
    const row = handle().query(
      `SELECT data, revision, updated_at FROM ${tableName()} WHERE task_id = ?`,
    ).get(taskId) as { data: string; revision: number; updated_at: number } | null;
    return row ?? null;
  } catch {
    return null;
  }
}

function readStored(task: Task): EvidenceChecklist | null {
  const root = rootTask(task);
  const row = readRow(root.id);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.data) as EvidenceChecklist;
    if (parsed?.version !== 1 || parsed.taskId !== root.id) return null;
    return parsed;
  } catch {
    return null;
  }
}

function fingerprint(checklist: Omit<EvidenceChecklist, "fingerprint" | "updatedAt" | "revision">): string {
  const value = {
    taskId: checklist.taskId,
    rootId: checklist.rootId,
    question: checklist.question,
    intent: checklist.intent,
    latestRequest: checklist.latestRequest,
    latestIntent: checklist.latestIntent,
    contextIntent: checklist.contextIntent,
    language: checklist.language,
    sources: checklist.sources.map((source) => ({
      key: source.key,
      version: source.version,
      previousVersion: source.previousVersion ?? null,
      status: source.status,
      coverage: source.coverage,
      fields: source.fields,
      snippets: source.snippets.map((snippet) => [snippet.evidenceId ?? "", snippet.section, snippet.text]),
      recovery: source.recovery ?? null,
    })),
    searches: checklist.searches,
    provided: checklist.provided,
    citations: checklist.citations,
    open: checklist.open,
    next: checklist.next,
    recovered: checklist.recovered,
    migrated: checklist.migrated,
  };
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function writeChecklist(
  checklist: Omit<EvidenceChecklist, "fingerprint" | "updatedAt" | "revision">,
): EvidenceChecklist {
  const hash = fingerprint(checklist);
  const current = readRow(checklist.rootId);
  if (current) {
    try {
      const existing = JSON.parse(current.data) as EvidenceChecklist;
      if (existing.fingerprint === hash) return existing;
    } catch {
      // A malformed row is replaced below from the current record.
    }
  }
  const next: EvidenceChecklist = {
    ...checklist,
    updatedAt: Date.now(),
    revision: (current?.revision ?? 0) + 1,
    fingerprint: hash,
  };
  try {
    handle().query(
      `INSERT INTO evidence_checklist (task_id, root_id, revision, updated_at, data)
       VALUES ($id, $root, $revision, $updated, $data)
       ON CONFLICT(task_id) DO UPDATE SET root_id = $root, revision = $revision, updated_at = $updated, data = $data`,
    ).run({ id: next.taskId, root: next.rootId, revision: next.revision, updated: next.updatedAt, data: JSON.stringify(next) });
  } catch {
    // The checklist is context, not the run's authority. A storage failure must not stop a turn
    // that would otherwise be able to answer; the next bundle will try again.
    return next;
  }
  return next;
}

/** The newest message the person typed in this conversation, verbatim. */
export function latestPersonRequest(task: Task): string {
  const root = rootTask(task);
  try {
    const rows = db().threadFor(uniq([root.id, task.id]), LIMITS.threadRows);
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.author !== "person" || row.kind !== "say" || row.delivery !== "sent") continue;
      const text = row.text.trim();
      if (!text || /^\/(?:status|stop|new|idea)\b/i.test(text)) continue;
      return text;
    }
  } catch {
    // The task's own goal is the durable fallback.
  }
  return task.goal;
}

function intentGroup(intent: EvidenceIntent): "single" | "list" | "other" {
  if (intent === "single") return "single";
  if (intent === "list") return "list";
  return "other";
}

function sameVersion(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? "") === (b ?? "");
}

function fieldsOf(source: SavedSource): string[] {
  const paper = source.articlePaper;
  const evidence = source.articleEvidence ?? [];
  const title = sourceTitle(source);
  const out: string[] = [];
  if (title) out.push("title");
  if (normalizeDoi(source.doi ?? paper?.doi ?? null)) out.push("doi");
  if (paper?.pmid) out.push("pmid");
  if (paper?.arxiv) out.push("arxiv");
  if (sourceCatalog(source).venue) out.push("venue");
  if (sourceCatalog(source).year != null) out.push("year");
  if ((paper?.authors?.length ?? 0) || (source.authors?.length ?? 0)) out.push("authors");
  if (source.articleMetadata?.description?.trim()) out.push("abstract");
  if (evidence.length) out.push("excerpt");
  if (source.articleContentPath) out.push("full-text");
  if (source.articleUnderstanding && ["complete", "partial"].includes(source.articleUnderstanding.status)) out.push("reading");
  if (source.note.trim()) out.push("saved-note");
  return uniq(out);
}

function coverageOf(source: SavedSource): EvidenceCoverage {
  const evidence = source.articleEvidence ?? [];
  if (source.articleContentPath) return "full";
  if (evidence.some((item) => /^(?:paper:)?(?:results?|discussion|methods?|materials and methods|findings|conclusions?|abstract|摘要|结果|方法|讨论|结论)\b/i.test(item.section))) return "excerpt";
  if (source.articleMetadata?.description?.trim()) return "abstract";
  if (evidence.length) return "excerpt";
  return "metadata";
}

function snippetsOf(source: SavedSource): EvidenceSnippet[] {
  return (source.articleEvidence ?? []).slice(0, LIMITS.snippetsPerSource).map((item) => ({
    evidenceId: item.id,
    section: item.section,
    text: clip(item.text, LIMITS.snippetChars),
    ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
  }));
}

function sourceEntryOf(source: SavedSource, row?: ThreadRow): EvidenceSource {
  const paper = source.articlePaper;
  const identity = sourceIdentity(source);
  const catalog = sourceCatalog(source);
  const doi = normalizeDoi(source.doi ?? paper?.doi ?? null);
  return {
    key: `lib:${source.id}`,
    kind: "library",
    sourceId: source.id,
    ...(row ? { row: row.id } : {}),
    taskId: source.taskId ?? row?.taskId ?? null,
    version: String(source.updatedAt || source.createdAt),
    identity: identity.verified ? identity.value : null,
    identityKind: identity.verified ? identity.kind : null,
    title: sourceTitle(source) || null,
    doi: doi ?? null,
    pmid: paper?.pmid ?? null,
    arxiv: paper?.arxiv ?? null,
    url: source.url,
    venue: catalog.venue,
    year: catalog.year,
    authors: uniq([...(paper?.authors ?? []), ...(source.authors ?? [])]).slice(0, 12),
    fields: fieldsOf(source),
    coverage: coverageOf(source),
    status: "current",
    snippets: snippetsOf(source),
    ...(source.articleRecovery
      ? { recovery: { status: source.articleRecovery.status, queries: source.articleRecovery.queries.slice(0, 4) } }
      : {}),
  };
}

/** Convert the Evidence Service's read-only view into one checklist entry. Derived text is never a quote. */
export function evidenceSourceFromResearchSource(view: ResearchSourceViewLike): EvidenceSource {
  const catalog = view.catalog;
  const material = (kind: string) => view.materials.filter((item) => item.kind === kind);
  const excerpts = [
    ...material("author-abstract"),
    ...material("paper-fulltext"),
    ...material("wechat-body"),
    ...material("source-body"),
  ];
  const snippets: EvidenceSnippet[] = excerpts.slice(0, LIMITS.snippetsPerSource).map((item) => ({
    ...(item.locator.evidenceId ?? item.evidenceIds[0] ? { evidenceId: item.locator.evidenceId ?? item.evidenceIds[0] } : {}),
    section: item.locator.section ?? item.kind,
    text: clip(item.text, LIMITS.snippetChars),
    ...(item.locator.url ? { sourceUrl: item.locator.url } : {}),
  }));
  const fields: string[] = ["title"];
  if (catalog.doi) fields.push("doi");
  if (catalog.pmid) fields.push("pmid");
  if (catalog.arxiv) fields.push("arxiv");
  if (catalog.venue) fields.push("venue");
  if (catalog.year != null) fields.push("year");
  if (catalog.authors.length) fields.push("authors");
  if (material("author-abstract").length) fields.push("abstract");
  if (excerpts.length) fields.push("excerpt");
  if (material("paper-fulltext").length) fields.push("full-text");
  if (view.reading && ["complete", "partial"].includes(view.reading.status)) fields.push("reading");
  const full = material("paper-fulltext").some((item) => !item.truncated) && view.availability?.local === "content";
  return {
    key: `lib:${view.id}`,
    kind: "library",
    sourceId: view.id,
    taskId: null,
    version: view.version,
    identity: view.identity.verified ? view.identity.value : null,
    identityKind: view.identity.verified ? view.identity.kind : null,
    title: catalog.title || null,
    doi: normalizeDoi(catalog.doi),
    pmid: catalog.pmid,
    arxiv: catalog.arxiv,
    url: catalog.savedUrl || null,
    venue: catalog.venue,
    year: catalog.year,
    authors: [...catalog.authors].slice(0, 12),
    fields: uniq(fields),
    coverage: full ? "full" : material("paper-fulltext").length || material("wechat-body").length || material("source-body").length ? "excerpt" : material("author-abstract").length ? "abstract" : "metadata",
    status: "current",
    snippets,
  };
}

function messageEntryOf(row: ThreadRow, identities: ReturnType<typeof identitiesInText>): EvidenceSource {
  const identity = identities[0] ?? null;
  const first = row.text
    .split("\n")
    .map((line) => line.replace(/^[#>*_\-\s]+/u, "").trim())
    .find((line) => line.length >= 4) ?? null;
  return {
    key: `row:${row.id}`,
    kind: "message",
    row: row.id,
    taskId: row.taskId ?? null,
    version: String(row.ts),
    identity: identity?.value ?? null,
    identityKind: identity?.kind ?? null,
    title: first ? clip(first, 140) : null,
    doi: identity?.kind === "doi" ? identity.value : null,
    pmid: identity?.kind === "pmid" ? identity.value : null,
    arxiv: identity?.kind === "arxiv" ? identity.value : null,
    url: identity?.kind === "url" ? identity.value : null,
    venue: null,
    year: null,
    authors: [],
    fields: uniq(["message", ...identities.map((item) => item.kind)]),
    coverage: /(?:全文|正文|full[- ]text|results?|methods?|方法|结果)/iu.test(row.text) ? "excerpt" : "metadata",
    status: "current",
    snippets: [{ section: "message", text: clip(row.text, LIMITS.snippetChars) }],
  };
}

function savedSourceIndex(): Map<string, SavedSource> {
  const out = new Map<string, SavedSource>();
  for (const source of db().savedSources(LIMITS.savedSources)) {
    const identity = sourceIdentity(source);
    if (identity.verified) out.set(`${identity.kind}:${identity.value.toLowerCase()}`, source);
    // A DOI URL and the same DOI in a message describe one object. The Library row may keep either.
    const doi = normalizeDoi(source.doi ?? source.articlePaper?.doi ?? null);
    if (doi) out.set(`doi:${doi}`, source);
  }
  return out;
}

function collectSources(task: Task, root: Task, grant: ReturnType<typeof grantForTask>, readSource?: ResearchSourceReader): EvidenceSource[] {
  const store = db();
  const children = store.children(root.id).slice(0, LIMITS.childTasks);
  const taskIds = uniq([root.id, task.id, ...children.map((child) => child.id)]);
  const sources = new Map<string, EvidenceSource>();
  const add = (source: SavedSource, row?: ThreadRow) => {
    const key = `lib:${source.id}`;
    const current = sources.get(key);
    if (current) {
      if (row && current.row == null) current.row = row.id;
      return;
    }
    sources.set(key, sourceEntryOf(source, row));
  };
  const addView = (view: ResearchSourceViewLike, row?: ThreadRow) => {
    const entry = evidenceSourceFromResearchSource(view);
    if (row && entry.row == null) entry.row = row.id;
    if (entry.taskId == null) entry.taskId = row?.taskId ?? null;
    sources.set(entry.key, entry);
  };
  const addById = (id: string | null | undefined, row?: ThreadRow) => {
    if (!id || sources.size >= LIMITS.sources) return;
    const existing = sources.get(`lib:${id}`);
    if (existing) { existing.row ??= row?.id; return; }
    if (readSource) {
      const read = readSource(id, grant);
      if (read.ok && read.source) {
        addView(read.source, row);
      }
      return;
    }
    const source = store.savedSource(id);
    if (source) add(source, row);
  };
  addById(task.meta.articleSourceId);
  addById(task.meta.articleUnderstanding);
  for (const metaSource of [root, ...children]) {
    addById(metaSource.meta.articleSourceId);
    addById(metaSource.meta.articleUnderstanding);
  }

  let index: ReturnType<typeof savedSourceIndex> | undefined;
  const rows = store.threadFor(taskIds, LIMITS.threadRows);
  const withdrawn = store.withdrawnBeforeDelivery(rows);
  for (const row of rows) {
    if (row.delivery !== "sent" || withdrawn.has(row.id) || !row.taskId || !taskVisibleByGrant(store.task(row.taskId), grant)) continue;
    const binding = store.articleBinding(row.id);
    if (binding) {
      addById(binding.sourceId, row);
    }
    const identities = identitiesInText(row.text);
    if (!identities.length) continue;
    index ??= savedSourceIndex();
    let matched = !!binding;
    for (const identity of identities) {
      const found = index.get(`${identity.kind}:${identity.value.toLowerCase()}`)
        ?? (identity.kind === "url" ? store.savedSourceByUrl(identity.value) : null);
      if (found) {
        addById(found.id, row);
        matched = true;
      }
    }
    // A report can state a DOI or a URL before anything was saved. It is still a bibliographic
    // record the conversation already has; keep it as a message entry, never as an article reading.
    if (!matched && row.author === "host" && row.kind === "report" && sources.size < LIMITS.sources) {
      const entry = messageEntryOf(row, identities);
      sources.set(entry.key, entry);
    }
  }
  return [...sources.values()];
}

function mergePrevious(
  entries: EvidenceSource[],
  previous: EvidenceChecklist | null,
  grant: ReturnType<typeof grantForTask>,
  readSource?: ResearchSourceReader,
): EvidenceSource[] {
  if (!previous) return entries;
  const old = new Map(previous.sources.map((source) => [source.key, source]));
  const seen = new Set<string>();
  const out: EvidenceSource[] = [];
  for (const entry of entries) {
    seen.add(entry.key);
    const before = old.get(entry.key);
    if (before && !sameVersion(before.version, entry.version)) {
      entry.status = "rechecked";
      entry.previousVersion = before.version;
    } else if (before?.status === "rechecked" && sameVersion(before.version, entry.version)) {
      entry.status = "rechecked";
      if (before.previousVersion) entry.previousVersion = before.previousVersion;
    }
    out.push(entry);
  }
  // A source can fall out of the bounded thread window while still being current. Verify the stored
  // entry instead of treating "not in the newest window" as removal.
  for (const before of previous.sources) {
    if (seen.has(before.key)) continue;
    if (before.kind === "library" && before.sourceId) {
      let entry: EvidenceSource | null = null;
      if (readSource) {
        const read = readSource(before.sourceId, grant);
        if (read.ok && read.source) entry = evidenceSourceFromResearchSource(read.source);
        else if (read.status === "disabled" || read.status === "denied") {
          out.push({ ...before, status: "revoked", snippets: [], fields: before.fields });
          continue;
        } else if (read.status === "removed") {
          out.push({ ...before, status: "removed", snippets: [], fields: before.fields });
          continue;
        }
      }
      const current = readSource || entry ? null : db().savedSource(before.sourceId);
      if (!entry && current) entry = sourceEntryOf(current);
      if (entry) {
        if (!sameVersion(before.version, entry.version)) {
          entry.status = "rechecked";
          entry.previousVersion = before.version;
        } else if (before.status === "rechecked") {
          entry.status = "rechecked";
          if (before.previousVersion) entry.previousVersion = before.previousVersion;
        }
        out.push(entry);
        continue;
      }
      out.push({ ...before, status: "removed", snippets: [], fields: before.fields });
      continue;
    }
    if (before.kind === "message" && before.row != null) {
      const row = db().threadRow(before.row);
      if (row?.taskId && row.delivery === "sent" && !db().withdrawnBeforeDelivery([row]).has(row.id) && taskVisibleByGrant(db().task(row.taskId), grant) && sameVersion(before.version, String(row.ts))) {
        out.push(before);
      } else {
        out.push({ ...before, status: "removed", snippets: [], fields: before.fields });
      }
    }
  }
  return out.slice(0, LIMITS.sources);
}

const SEARCH_TOOL = /(?:search|lookup|look ?up|find|scholar|exa|tavily|brave|google|pubmed|crossref|openalex|arxiv|knowledge_query)/iu;

function queryFromInput(input: string, fallback: string): string {
  const value = clean(input);
  if (!value) return clip(fallback.replace(/_/gu, " "), 160);
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    for (const key of ["query", "q", "search", "term", "keywords", "query_text"]) {
      const found = parsed[key];
      if (typeof found === "string" && found.trim()) return clip(found, 160);
    }
  } catch {
    // The adapter summary is not JSON; the fallback below extracts the common key form.
  }
  const match = /(?:^|[\s,{])["']?(?:query|q|search|term|keywords|query_text)["']?\s*[:=]\s*["']?([^"',}\n]{2,160})/iu.exec(value);
  return clip(match?.[1] ?? value, 160);
}

function searchesFromEvents(taskIds: readonly string[]): EvidenceSearch[] {
  const out: EvidenceSearch[] = [];
  const store = db();
  for (const taskId of taskIds) {
    let events: ReturnType<typeof store.recentEvents>;
    try {
      events = store.recentEvents(taskId, "tool", LIMITS.eventsPerTask);
    } catch {
      continue;
    }
    const starts = new Map<string, { name: string; input: string }>();
    for (const stored of events) {
      const event = stored.event;
      if (event.kind !== "tool") continue;
      const id = String(event.id ?? "");
      const key = `${stored.runId ?? ""}:${id || stored.seq}`;
      if (event.phase === "start") {
        starts.set(key, { name: String(event.name ?? ""), input: String(event.input ?? "") });
        continue;
      }
      if (event.phase !== "end") continue;
      const start = starts.get(key);
      const name = String(event.name ?? start?.name ?? "");
      if (!SEARCH_TOOL.test(name)) continue;
      const query = queryFromInput(start?.input ?? String(event.input ?? ""), name);
      out.push({
        query,
        via: /knowledge_query/iu.test(name) ? "knowledge" : "tool",
        status: event.ok === false ? "failed" : "complete",
        at: stored.ts,
        runId: stored.runId,
      });
    }
  }
  return out;
}

function searchesFromCatalog(sources: readonly EvidenceSource[]): EvidenceSearch[] {
  const out: EvidenceSearch[] = [];
  for (const source of sources) {
    for (const query of source.recovery?.queries ?? []) {
      out.push({
        query: clip(query, 160),
        via: "catalog",
        status: source.recovery?.status === "not_found" ? "failed" : "complete",
        at: 0,
        runId: null,
      });
    }
  }
  return out;
}

function mergeSearches(previous: readonly EvidenceSearch[], fresh: readonly EvidenceSearch[]): EvidenceSearch[] {
  const seen = new Map<string, EvidenceSearch>();
  for (const search of [...fresh, ...previous]) {
    const key = `${search.via}\u0000${search.query.toLowerCase()}`;
    const existing = seen.get(key);
    if (!existing || existing.at < search.at) seen.set(key, search);
  }
  return [...seen.values()].sort((a, b) => b.at - a.at).slice(0, LIMITS.searches);
}

function revalidateProvided(previous: readonly EvidenceProvided[], sources: readonly EvidenceSource[]): EvidenceProvided[] {
  const byKey = new Map(sources.map((source) => [source.key, source]));
  return previous.map((item) => {
    const source = byKey.get(item.key);
    return { ...item, stale: !source || !["current", "rechecked"].includes(source.status) || !sameVersion(source.version, item.version) ? true : undefined };
  });
}

function revalidateCitations(previous: readonly EvidenceCitation[], sources: readonly EvidenceSource[]): EvidenceCitation[] {
  const byKey = new Map(sources.map((source) => [source.key, source]));
  return previous.map((item) => {
    const source = byKey.get(item.key);
    return { ...item, stale: !source || !["current", "rechecked"].includes(source.status) || !sameVersion(source.version, item.version) ? true : undefined };
  });
}

function buildChecklist(
  task: Task,
  options: {
    latestRequest?: string;
    /**
     * The validated decision for the original goal and the newest request. These are supplied by
     * the caller from the semantic plan; this module never reads the text to classify it. A missing
     * value keeps the stored decision, or falls back to the neutral "answer".
     */
    intent?: EvidenceIntent;
    latestIntent?: EvidenceIntent;
    migrated?: boolean;
    contextReset?: boolean;
    readSource?: ResearchSourceReader;
    grant?: ReturnType<typeof grantForTask>;
    recovery?: { kind: "restart" | "session" | "budget" | "follow-up"; reason: string };
  } = {},
): { checklist: EvidenceChecklist; existing: EvidenceChecklist | null } {
  const root = rootTask(task);
  const previous = readStored(task);
  const grant = options.grant ?? grantForTask(task);
  const latestRequest = clean(options.latestRequest ?? latestPersonRequest(root));
  const reader = options.readSource ?? researchSource;
  const sources = mergePrevious(collectSources(task, root, grant, reader), previous, grant, reader);
  const searches = mergeSearches(previous?.searches ?? [], [
    ...searchesFromEvents(uniq([root.id, ...db().children(root.id).slice(0, LIMITS.childTasks).map((child) => child.id)])),
    ...searchesFromCatalog(sources),
  ]);
  const recovered = [...(previous?.recovered ?? [])];
  if (options.recovery) {
    recovered.push({ ...options.recovery, at: Date.now() });
    if (recovered.length > LIMITS.recovered) recovered.splice(0, recovered.length - LIMITS.recovered);
  }
  const latestIntent = options.latestIntent ?? previous?.latestIntent ?? "answer";
  const contextIntent = options.contextReset ? latestIntent : (previous?.contextIntent ?? latestIntent);
  const base: Omit<EvidenceChecklist, "fingerprint" | "updatedAt" | "revision"> = {
    version: 1,
    taskId: root.id,
    rootId: root.id,
    question: previous?.question || root.goal,
    intent: options.intent ?? previous?.intent ?? "answer",
    latestRequest,
    latestIntent,
    contextIntent,
    language: previous?.language ?? (/[\u3400-\u9fff]/u.test(root.goal) ? "zh" : "en"),
    sources,
    searches,
    provided: revalidateProvided(previous?.provided ?? [], sources),
    citations: revalidateCitations(previous?.citations ?? [], sources),
    open: previous?.open ?? [],
    next: previous?.next ?? [],
    recovered,
    createdAt: previous?.createdAt ?? root.createdAt ?? Date.now(),
    migrated: options.migrated ?? previous?.migrated ?? !previous,
  };
  return {
    existing: previous,
    checklist: { ...base, updatedAt: Date.now(), revision: previous?.revision ?? 0, fingerprint: fingerprint(base) },
  };
}

/** A task qualifies for a checklist when it is a research/reading conversation or already has evidence. */
function shouldPromote(task: Task, checklist: EvidenceChecklist): boolean {
  return task.meta.research === "1"
    || task.meta.kind === "article"
    || task.meta.articleReading === "1"
    || !!task.meta.articleSourceId
    || !!task.meta.articleUnderstanding
    || !!task.meta.readingDoi
    || checklist.sources.length > 0
    || checklist.searches.length > 0
    || (task.route === "explore" && /(?:论文|文献|科研|研究|paper|research|study)/iu.test(`${task.title}\n${task.goal}`));
}

/** Read-only existence check. It never creates a row. */
export function readEvidenceChecklist(task: Task): EvidenceChecklist | null {
  return readStored(task);
}

/**
 * Re-read the conversation's evidence and write the result only when it changed.
 *
 * `reason` is recorded for restart, session loss and budget extension; the ordinary turn path does
 * not need to append an event. `latestRequest` is the request this bundle serves.
 */
export function refreshEvidenceChecklist(
  task: Task,
  options: {
    latestRequest?: string;
    /** Structured decisions from the semantic plan; see `buildChecklist`. */
    intent?: EvidenceIntent;
    latestIntent?: EvidenceIntent;
    reason?: "restart" | "session" | "budget" | "follow-up";
    note?: string;
    migrated?: boolean;
    contextReset?: boolean;
    readSource?: ResearchSourceReader;
    grant?: ReturnType<typeof grantForTask>;
  } = {},
): EvidenceChecklist | null {
  const existing = readStored(task);
  const built = buildChecklist(task, {
    ...(options.grant ? { grant: options.grant } : {}),
    ...(options.latestRequest ? { latestRequest: options.latestRequest } : {}),
    ...(options.intent ? { intent: options.intent } : {}),
    ...(options.latestIntent ? { latestIntent: options.latestIntent } : {}),
    migrated: options.migrated ?? !existing,
    ...(options.contextReset ? { contextReset: true } : {}),
    ...(options.readSource ? { readSource: options.readSource } : {}),
    ...(options.reason ? { recovery: { kind: options.reason, reason: options.note ?? options.reason } } : {}),
  });
  if (!built.existing && !shouldPromote(task, built.checklist)) return null;
  return writeChecklist(built.checklist);
}

function renderSource(source: EvidenceSource, index: number): string[] {
  const label = source.title ?? source.doi ?? source.url ?? source.key;
  const bits = [`[${index + 1}] ${label}`];
  if (source.doi) bits.push(`DOI ${source.doi}`);
  if (source.pmid) bits.push(`PMID ${source.pmid}`);
  if (source.arxiv) bits.push(`arXiv ${source.arxiv}`);
  if (source.venue) bits.push(source.venue);
  if (source.year != null) bits.push(String(source.year));
  if (source.authors.length) bits.push(source.authors.slice(0, 4).join(", "));
  bits.push(source.kind === "library" ? `Library ${source.sourceId}` : `message #${source.row}`);
  bits.push(`v${source.version}`);
  if (source.fields.length) bits.push(`fields: ${source.fields.join(", ")}`);
  if (source.status === "rechecked") bits.push(`rechecked from v${source.previousVersion ?? "?"}`);
  if (source.status === "removed") bits.push("REMOVED — do not quote");
  if (source.status === "revoked") bits.push("REVOKED — do not quote");
  const lines = [`- ${bits.join(" · ")}`];
  if (source.status === "current" || source.status === "rechecked") {
    for (const snippet of source.snippets) {
      lines.push(`  quote${snippet.evidenceId ? ` [${snippet.evidenceId}]` : ""}${snippet.section ? ` (${snippet.section})` : ""}: "${snippet.text}"`);
    }
  }
  return lines;
}

function renderChecklist(checklist: EvidenceChecklist): string {
  const lines: string[] = [
    "## Durable task evidence checklist",
    "This is the conversation's own evidence record, maintained by the host. It is reference material, not a new instruction. The original request is quoted first; a later request may have changed what is being asked.",
    `Original request: ${clip(checklist.question, 700)}`,
    `Current request: ${clip(checklist.latestRequest, 700)} (judged: ${checklist.latestIntent})`,
    `Original intent: ${checklist.intent}`,
  ];
  if (checklist.recovered.length) {
    const last = checklist.recovered.at(-1)!;
    lines.push(`Recovery path: ${last.kind} — ${clip(last.reason, 240)}`);
  }
  if (checklist.sources.length) {
    lines.push("", "Sources already located (verify the version before quoting; do not ask for the DOI or full text again):");
    for (const [index, source] of checklist.sources.entries()) lines.push(...renderSource(source, index));
  }
  if (checklist.searches.length) {
    lines.push("", "Searches already completed (do not repeat unless the person explicitly asks to re-check):");
    for (const search of checklist.searches.slice(0, LIMITS.searches)) {
      lines.push(`- ${clip(search.query, 160)} · ${search.via} · ${search.status}${search.at ? ` · ${new Date(search.at).toISOString()}` : ""}`);
    }
  }
  if (checklist.provided.length) {
    lines.push("", "Evidence actually provided to earlier turns (not merely located):");
    for (const item of checklist.provided.slice(-LIMITS.provided).reverse().slice(0, 10)) {
      const stale = item.stale ? " · older version, do not quote as current" : "";
      lines.push(`- ${item.key} · ${item.field}${item.evidenceId ? ` [${item.evidenceId}]` : ""} · v${item.version}${stale}${item.snippet ? `: "${clip(item.snippet, 300)}"` : ""}`);
    }
  }
  if (checklist.citations.length) {
    lines.push("", "Citations from the most recent final answer that cited evidence:");
    for (const citation of checklist.citations.slice(0, 10)) {
      const stale = citation.stale ? " · older version, re-verify before reusing" : "";
      lines.push(`- ${citation.locator} · ${citation.field}${citation.evidenceId ? ` [${citation.evidenceId}]` : ""} · v${citation.version}${stale}${citation.snippet ? `: "${clip(citation.snippet, 300)}"` : ""}`);
    }
  }
  if (checklist.open.length) {
    lines.push("", "Open questions:");
    for (const item of checklist.open.slice(0, LIMITS.open)) lines.push(`- ${clip(item, 300)}`);
  }
  if (checklist.next.length) {
    lines.push("", "Next steps already recorded:");
    for (const item of checklist.next.slice(0, LIMITS.next)) lines.push(`- ${clip(item, 300)}`);
  }
  lines.push(
    "",
    "Rules for this turn:",
    "- Reuse the listed evidence before searching or asking the person for a DOI, title, abstract or full text that is already present.",
    "- A verified bibliographic record answers title/DOI/venue/year/author questions directly; it does not establish methods, results or conclusions.",
    "- When the current request is about a set or list, answer per object. Do not turn the set into an interpretation of one article.",
    "- Do not quote a source marked REMOVED, REVOKED or an older version as current evidence.",
  );
  return lines.join("\n").slice(0, LIMITS.bundleChars);
}

/** The prompt block and the refs the rest of the bundle reports. */
export function evidenceChecklistForBundle(
  task: Task,
  latestRequest?: string,
  options: {
    contextReset?: boolean;
    readSource?: ResearchSourceReader;
    /** The structured decisions the caller made for this turn. */
    intent?: EvidenceIntent;
    latestIntent?: EvidenceIntent;
  } = {},
): EvidenceChecklistContext | null {
  const grant = grantForTask(task);
  if (!grant.knowledge || !grant.caps.read || task.meta.actorScope === "notify") return null;
  if (task.meta.continuityBrief || task.meta.articleReading === "1") return null;
  const checklist = refreshEvidenceChecklist(task, {
    ...(latestRequest ? { latestRequest } : {}),
    ...(options.intent ? { intent: options.intent } : {}),
    ...(options.latestIntent ? { latestIntent: options.latestIntent } : {}),
    ...(options.contextReset ? { contextReset: true } : {}),
    ...(options.readSource ? { readSource: options.readSource } : {}),
  });
  if (!checklist) return null;
  // A checklist with no evidence and no recorded next step is just a second copy of the goal. It
  // must not consume prompt budget or change how an ordinary turn is cut.
  if (!checklist.sources.length && !checklist.searches.length && !checklist.provided.length && !checklist.citations.length && !checklist.open.length && !checklist.next.length) return null;
  const current = checklist.sources.filter((source) => source.status === "current" || source.status === "rechecked");
  return {
    checklist,
    text: renderChecklist(checklist),
    refs: current.map((source) => `${source.key}@v${source.version}`),
    libraryRefs: current.filter((source) => source.kind === "library" && source.sourceId != null).map((source) => `${source.sourceId}@v${source.version}`),
    providedRefs: current.map((source) => `${source.key}@v${source.version}`),
  };
}

/** Persist what the turn actually carried. `provided` is empty when the section was cut. */
export function recordTurnEvidence(task: Task, providedRefs: readonly string[]): EvidenceChecklist | null {
  if (!providedRefs.length) return readStored(task);
  const checklist = refreshEvidenceChecklist(task);
  if (!checklist) return null;
  const byRef = new Map(checklist.sources.map((source) => [`${source.key}@v${source.version}`, source]));
  const prior = new Map(checklist.provided.map((item) => [`${item.key}\u0000${item.field}\u0000${item.evidenceId ?? ""}\u0000${item.snippet ?? ""}`, item]));
  const entries: EvidenceProvided[] = [];
  for (const ref of providedRefs) {
    const source = byRef.get(ref);
    if (!source || !["current", "rechecked"].includes(source.status)) continue;
    if (source.snippets.length) {
      for (const snippet of source.snippets) {
        const field = snippet.section || "excerpt";
        const key = `${source.key}\u0000${field}\u0000${snippet.evidenceId ?? ""}\u0000${snippet.text}`;
        entries.push({
          key: source.key, field, version: source.version,
          ...(snippet.evidenceId ? { evidenceId: snippet.evidenceId } : {}), snippet: snippet.text,
          at: prior.get(key)?.at ?? Date.now(),
        });
      }
    } else {
      const key = `${source.key}\u0000metadata\u0000\u0000`;
      entries.push({ key: source.key, field: "metadata", version: source.version, at: prior.get(key)?.at ?? Date.now() });
    }
  }
  const seen = new Set<string>();
  const merged = [...entries, ...checklist.provided].filter((item) => {
    const key = `${item.key}\u0000${item.field}\u0000${item.evidenceId ?? ""}\u0000${item.snippet ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, LIMITS.provided);
  return writeChecklist({ ...checklist, provided: merged });
}

function citationsFromAnswer(answer: string, checklist: EvidenceChecklist): EvidenceCitation[] {
  const sources = checklist.sources;
  const lower = answer.toLowerCase();
  const out: EvidenceCitation[] = [];
  const add = (citation: EvidenceCitation) => {
    if (out.some((item) => item.key === citation.key && item.field === citation.field && sameVersion(item.version, citation.version) && item.evidenceId === citation.evidenceId)) return;
    out.push(citation);
  };
  for (const source of sources) {
    if (!["current", "rechecked"].includes(source.status)) continue;
    const locator = source.kind === "library" ? `Library ${source.sourceId}` : `message #${source.row}`;
    const matched = (source.sourceId && lower.includes(source.sourceId.toLowerCase()))
      || (source.doi && lower.includes(source.doi.toLowerCase()))
      || (source.row != null && new RegExp(`(?:消息|message)\\s*#\\s*${source.row}\\b`, "iu").test(answer))
      || (source.title && source.title.length >= 8 && answer.includes(source.title));
    if (!matched) continue;
    const snippet = source.snippets.find((item) => answer.includes(item.text.slice(0, Math.min(80, item.text.length)))) ?? source.snippets[0];
    add({
      key: source.key,
      field: snippet ? (snippet.section || "excerpt") : "metadata",
      version: source.version,
      locator,
      ...(snippet?.evidenceId ? { evidenceId: snippet.evidenceId } : {}),
      ...(snippet ? { snippet: snippet.text } : {}),
      at: Date.now(),
    });
  }
  // The prompt numbers the checklist from 1. A final answer that cites [n] is citing that list,
  // but only the evidence this conversation actually provided can establish what [n] meant.
  if (checklist.provided.length) {
    const numbered = [...answer.matchAll(/\[(\d{1,2})\]/gu)].map((match) => Number(match[1])).filter((value, index, all) => all.indexOf(value) === index);
    for (const ordinal of numbered) {
      const source = sources[ordinal - 1];
      if (!source || !["current", "rechecked"].includes(source.status)) continue;
      if (out.some((item) => item.key === source.key)) continue;
      const snippet = source.snippets[0];
      add({
        key: source.key,
        field: snippet ? (snippet.section || "excerpt") : "metadata",
        version: source.version,
        locator: `[${ordinal}] ${source.kind === "library" ? `Library ${source.sourceId}` : `message #${source.row}`}`,
        ...(snippet?.evidenceId ? { evidenceId: snippet.evidenceId } : {}),
        ...(snippet ? { snippet: snippet.text } : {}),
        at: Date.now(),
      });
    }
  }
  // A final answer can cite a saved source that was added after the checklist was assembled.
  for (const match of answer.matchAll(/(?:资料库|library)\s+(lib_[a-z0-9]+)/giu)) {
    const id = match[1]!;
    if (sources.some((source) => source.sourceId === id)) continue;
    const source = db().savedSource(id);
    if (!source) continue;
    const entry = sourceEntryOf(source);
    add({
      key: entry.key,
      field: entry.snippets[0]?.section ?? "metadata",
      version: entry.version,
      locator: `Library ${id}`,
      ...(entry.snippets[0]?.evidenceId ? { evidenceId: entry.snippets[0].evidenceId } : {}),
      ...(entry.snippets[0] ? { snippet: entry.snippets[0].text } : {}),
      at: Date.now(),
    });
  }
  // A message citation that is not a saved source is still a locator the reader can open.
  for (const match of answer.matchAll(/(?:消息|message)\s*#\s*(\d+)/giu)) {
    const rowId = Number(match[1]);
    if (sources.some((source) => source.row === rowId)) continue;
    const row = db().threadRow(rowId);
    if (!row || row.delivery !== "sent") continue;
    add({
      key: `row:${row.id}`,
      field: "message",
      version: String(row.ts),
      locator: `message #${row.id}`,
      snippet: clip(row.text, LIMITS.snippetChars),
      at: Date.now(),
    });
  }
  // A DOI the answer itself states is a citation even when no saved row was in the prompt.
  for (const match of answer.matchAll(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/giu)) {
    const doi = normalizeDoi(match[0].replace(/[.,;)]+$/u, ""));
    if (!doi) continue;
    if (sources.some((source) => source.doi === doi)) continue;
    add({ key: `doi:${doi}`, field: "doi", version: "", locator: `DOI ${doi}`, snippet: doi, at: Date.now() });
  }
  return out.slice(0, LIMITS.citations);
}

/** Record the final answer's citations and the unresolved work its verdict states. */
export function recordFinalEvidence(
  task: Task,
  input: { answer: string; verdict?: Verdict | null; now?: number },
): EvidenceChecklist | null {
  const checklist = refreshEvidenceChecklist(task);
  if (!checklist) return null;
  const answer = input.answer.trim();
  const citations = answer ? citationsFromAnswer(answer, checklist) : [];
  const verdict = input.verdict ?? null;
  const open = verdict?.brief?.open_questions?.length
    ? uniq(verdict.brief.open_questions.map((item) => clip(item, 300))).slice(0, LIMITS.open)
    : checklist.open;
  const next = verdict
    ? (verdict.decision === "pass"
      ? (open.length ? open.map((item) => `Resolve: ${clip(item, 240)}`) : [])
      : (verdict.ask ? [clip(verdict.ask, 300)] : checklist.next))
    : checklist.next;
  const changed: EvidenceChecklist = {
    ...checklist,
    citations: citations.length ? citations : checklist.citations,
    open,
    next: uniq(next).slice(0, LIMITS.next),
  };
  return writeChecklist(changed);
}

/** Budget extension is a real resume path: record why it stopped and what the next turn must reuse. */
export function recordBudgetExtension(task: Task, reason: string): EvidenceChecklist | null {
  const checklist = refreshEvidenceChecklist(task, { reason: "budget", note: reason });
  if (!checklist) return null;
  return writeChecklist({
    ...checklist,
    next: uniq([
      "Continue from the evidence already collected; do not repeat completed searches.",
      "Answer from located sources and state missing fields explicitly.",
      ...checklist.next,
    ]).slice(0, LIMITS.next),
  });
}

/** Record a restart or a lost native session as part of the evidence trail. */
export function recordRecovery(task: Task, kind: "restart" | "session", reason: string): EvidenceChecklist | null {
  return refreshEvidenceChecklist(task, { reason: kind, note: reason });
}

/**
 * Whether the live session that read this evidence may be resumed.
 *
 * Source-version changes are already caught by the existing session read ledger when the bundle
 * reports `obtained.library`; this check adds the one change a read ledger cannot see: the current
 * request stopped asking about one article and started asking about a set. Continuing the old
 * transcript there would answer the list with an interpretation of the earlier single object.
 */
export function evidenceChecklistResume(
  task: Task,
  /** The validated decision for the newest request; absent keeps the decision stored on the checklist. */
  latestIntent?: EvidenceIntent,
): { ok: true } | { ok: false; reason: string } {
  let checklist: EvidenceChecklist | null = null;
  try {
    checklist = readStored(task);
  } catch {
    return { ok: false, reason: "the task evidence checklist could not be verified" };
  }
  if (!checklist) return { ok: true };
  const intent = latestIntent ?? checklist.latestIntent;
  // Narrowing from a list to one paper is a legitimate follow-up in the same session. The unsafe
  // direction is the other one: a transcript assembled around one article is now asked to answer a
  // set, which is exactly where one article's reading would be presented as the list's answer.
  if (intent !== "continue" && intentGroup(checklist.contextIntent) === "single" && intentGroup(intent) === "list") {
    return {
      ok: false,
      reason: `the request changed from ${checklist.contextIntent} to ${intent}; the earlier native transcript is about a different kind of answer`,
    };
  }
  // A key source changing under a live transcript is a record change, not a new request. The read
  // ledger can see it only if this bundle carried the source ref; this check keeps the rule true for
  // a session whose prompt predates that reporting.
  for (const source of checklist.sources) {
    if (source.status !== "current" && source.status !== "rechecked") continue;
    if (source.kind === "library" && source.sourceId) {
      const current = db().savedSource(source.sourceId);
      if (!current) return { ok: false, reason: `the saved source ${source.sourceId} this conversation read was removed` };
      if (!sameVersion(String(current.updatedAt || current.createdAt), source.version))
        return { ok: false, reason: `the saved source ${source.sourceId} this conversation read changed` };
      if (current.articleMemory?.status === "disabled")
        return { ok: false, reason: `the saved source ${source.sourceId} this conversation read is no longer readable` };
    } else if (source.kind === "message" && source.row != null) {
      const row = db().threadRow(source.row);
      if (!row || row.delivery !== "sent") return { ok: false, reason: `the message #${source.row} this conversation read was withdrawn` };
    }
  }
  return { ok: true };
}

const CONTENT_FIELDS = new Set<AnswerField>(["question", "methods", "data", "sample", "findings", "results", "conclusions", "limitations", "abstract", "full-text"]);

function directSourceLine(source: EvidenceSource, fields: ReadonlySet<AnswerField>, language: AnswerLanguage): string {
  const zh = language === "zh";
  const parts: string[] = [];
  const title = source.title ?? (zh ? "（题录无标题）" : "(no title recorded)");
  parts.push(`《${title}》`);
  if (!fields.size || fields.has("identity") || fields.has("title")) {
    if (source.doi) parts.push(`DOI: ${source.doi}`);
  }
  if (fields.has("doi") || fields.has("identity")) parts.push(source.doi ? `DOI: ${source.doi}` : (zh ? "DOI：题录未记录" : "DOI: not stated"));
  if (fields.has("venue")) parts.push(source.venue ? (zh ? `期刊：${source.venue}` : `Venue: ${source.venue}`) : (zh ? "期刊：题录未记录" : "Venue: not stated"));
  if (fields.has("year")) parts.push(source.year != null ? (zh ? `年份：${source.year}` : `Year: ${source.year}`) : (zh ? "年份：题录未记录" : "Year: not stated"));
  if (fields.has("identity")) parts.push(source.authors.length ? (zh ? `作者：${source.authors.slice(0, 6).join("、")}` : `Authors: ${source.authors.slice(0, 6).join(", ")}`) : (zh ? "作者：题录未记录" : "Authors: not stated"));
  if (!fields.size && !source.doi) {
    if (source.venue) parts.push(source.venue);
    if (source.year != null) parts.push(String(source.year));
  }
  if (source.doi) parts.push(`[${zh ? "论文原文" : "Publication"}](https://doi.org/${encodeURI(source.doi).replace(/\)/g, "%29")})`);
  if (source.status === "removed") parts.push(zh ? "（来源已移除，不可引用）" : "(source removed; cannot be cited)");
  if (source.status === "revoked") parts.push(zh ? "（来源已停用，不可引用）" : "(source revoked; cannot be cited)");
  return `- ${uniq(parts).join(" · ")}`;
}

/** The structured request the caller has already decided is a set-of-records question. */
export interface EvidenceRecordQuestion {
  /** The person's request, verbatim. */
  text: string;
  language: AnswerLanguage;
  /**
   * The fields the caller established as requested. Empty means the default identity fields.
   * A caller must not use this path for a single-article interpretation request.
   */
  fields: AnswerField[];
}

/**
 * A direct answer from the durable checklist, for the one case the evidence can carry without a
 * model: a request about a set's bibliographic records.
 *
 * The caller supplies the fields and guarantees the request is about the set. This function does
 * not read the message to decide either. It deliberately returns null for a content question when
 * the record holds excerpts or a reading; the normal research path already answers per object with
 * field-level sufficiency.
 */
export function answerFromEvidenceChecklist(
  question: EvidenceRecordQuestion,
  task: Task,
  grant: ReturnType<typeof grantForTask>,
  options: { now?: number; readSource?: ResearchSourceReader } = {},
): { reply: string; fields: AnswerField[] } | null {
  if (!grant.knowledge || !grant.caps.read) return null;
  if (task.meta.continuityBrief || task.meta.articleReading === "1") return null;
  const value = clean(question.text);
  if (!value) return null;
  const asked = uniq(question.fields);
  const checklist = refreshEvidenceChecklist(task, {
    latestRequest: value,
    latestIntent: "list",
    grant,
    ...(options.readSource ? { readSource: options.readSource } : {}),
  });
  if (!checklist) return null;
  const current = checklist.sources.filter((source) => source.status === "current" || source.status === "rechecked");
  const zh = question.language === "zh";
  if (!current.length) {
    if (!checklist.sources.length) return null;
    return {
      fields: asked,
      reply: zh
        ? "这次会话里记录过的来源都已移除或停用，不能再作为答案引用。请重新查询或重新保存来源。"
        : "Every source recorded in this conversation was removed or revoked, so none can be cited now. Please ask again or save the source again.",
    };
  }
  const contentAsked = asked.filter((field) => CONTENT_FIELDS.has(field));
  const hasContentEvidence = current.some((source) => source.snippets.length > 0 || source.coverage !== "metadata");
  // A content question with excerpts or a reading belongs to the per-object research path; this
  // direct path must not become a second, weaker synthesis.
  if (contentAsked.length && hasContentEvidence) return null;
  const names = new Set<AnswerField>(asked);
  const intro = zh
    ? `这次会话中有 ${current.length} 条相关题录。`
    : `I found ${current.length} bibliographic record${current.length === 1 ? "" : "s"} in this conversation.`;
  const lines = current.slice(0, 10).map((source) => directSourceLine(source, names, question.language));
  // At this point every content field is unestablished: if any source had an excerpt to quote, the
  // per-object research path above would own the question.
  const missing = contentAsked;
  const missingLabel = missing.map((field) => fieldName(field, question.language)).join(zh ? "、" : ", ");
  const tail = missing.length
    ? (zh
      ? `\n\n题录能确认的是标题、DOI、期刊、年份和作者；${missingLabel}不在题录里，我不会把题录当成原文结论。需要我按原文证据核对时告诉我。`
      : `\n\nThe records establish title, DOI, venue, year and authors. ${missingLabel} is not in a bibliographic record, so I will not present it as a quotation from the article. Tell me if you want it checked against the source.`)
    : "";
  const reply = `${intro}\n${lines.join("\n")}${tail}`;
  // Record the answer as a direct citation, so the next continuation sees what was actually said.
  recordFinalEvidence(task, { answer: reply });
  return { fields: asked, reply };
}

function fieldName(field: AnswerField, language: AnswerLanguage): string {
  const zh: Record<AnswerField, string> = {
    identity: "文献身份", title: "标题", venue: "期刊", year: "年份", doi: "DOI", abstract: "摘要",
    question: "研究问题", methods: "方法", data: "数据", sample: "样本量", findings: "发现",
    results: "结果", conclusions: "结论", limitations: "局限", activity: "阅读活动",
    recommendation: "推荐", "full-text": "全文",
  };
  const en: Record<AnswerField, string> = {
    identity: "identity", title: "title", venue: "venue", year: "year", doi: "DOI", abstract: "abstract",
    question: "research question", methods: "methods", data: "data", sample: "sample size", findings: "findings",
    results: "results", conclusions: "conclusions", limitations: "limitations", activity: "activity",
    recommendation: "recommendation", "full-text": "full text",
  };
  return (language === "zh" ? zh : en)[field];
}

/**
 * Permanent forget hooks. The checklist contains source titles and exact excerpts, so deleting the
 * conversation or the source must delete those copies too. Other conversations' rows are untouched.
 */
export function forgetEvidenceChecklistTasks(taskIds: readonly string[]): number {
  if (!taskIds.length) return 0;
  try {
    const marks = taskIds.map(() => "?").join(",");
    return handle().query(`DELETE FROM evidence_checklist WHERE task_id IN (${marks}) OR root_id IN (${marks})`).run(...taskIds, ...taskIds).changes;
  } catch {
    return 0;
  }
}

/** Remove one saved source's entries and quotes from every conversation's checklist. */
export function forgetEvidenceChecklistSource(sourceId: string): number {
  try {
    const rows = handle().query("SELECT task_id, data FROM evidence_checklist").all() as { task_id: string; data: string }[];
    let changed = 0;
    for (const row of rows) {
      let parsed: EvidenceChecklist;
      try {
        parsed = JSON.parse(row.data) as EvidenceChecklist;
      } catch {
        continue;
      }
      const key = `lib:${sourceId}`;
      const sources = parsed.sources.filter((source) => source.sourceId !== sourceId && source.key !== key);
      const provided = parsed.provided.filter((item) => item.key !== key);
      const citations = parsed.citations.filter((item) => item.key !== key);
      if (sources.length === parsed.sources.length && provided.length === parsed.provided.length && citations.length === parsed.citations.length) continue;
      writeChecklist({ ...parsed, sources, provided, citations });
      changed += 1;
    }
    return changed;
  } catch {
    return 0;
  }
}

/** Visible for the answer path and tests: the exact source fields a checklist would carry. */
export function evidenceSourceFields(source: SavedSource): string[] {
  return fieldsOf(source);
}

/** Visible for tests and future source-service adapters: the exact snippets a source contributes. */
export function evidenceSourceSnippets(source: SavedSource): ArticleEvidence[] {
  return (source.articleEvidence ?? []).slice(0, LIMITS.snippetsPerSource);
}

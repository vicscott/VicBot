import { indexRefs } from "./attachments";
import { db, type TaskHitRow, type ThreadHitRow } from "./store";
import { conversationName } from "./conversation-name";
import { librarySourceLabel, librarySourceText, librarySourcesMatchingTerms } from "./engine/library-intent";
import type { SearchSnippetPart, SearchView, Status, Task, ThreadContextView, ThreadPageView } from "./types";

/**
 * Local search over conversations, messages and saved Library sources.
 *
 * The index is FTS5 with the trigram tokenizer, so a term matches any substring of three or more
 * characters and Chinese/Japanese/Korean text matches whole character runs. The trigram tokenizer
 * cannot match a two-character term at all, so any query containing a shorter term is answered by a
 * bounded LIKE scan instead of pretending the word index is complete. Both paths are read-only,
 * local, and exclude suppressed thread rows. Library matching reads saved metadata only, never a
 * page body, and is sliced to the same per-group limit as conversations and messages.
 */
export const SEARCH_MIN_CHARS = 2;
export const SEARCH_MAX_CHARS = 200;
export const SEARCH_MAX_TERMS = 8;
export const SEARCH_DEFAULT_LIMIT = 10;
export const SEARCH_MAX_LIMIT = 25;
export const SEARCH_CONTEXT_BEFORE = 30;
export const SEARCH_CONTEXT_AFTER = 30;
export const SEARCH_CONTEXT_MAX = 100;
export const THREAD_PAGE_MAX = 200;

const SNIPPET_RADIUS = 60;

/** A client-facing refusal; `status` is applied by the server's api wrapper. */
export class SearchError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SearchError";
  }
}

/** Query terms, stripped of quote characters so FTS5 operators cannot be smuggled in. */
export function searchTerms(query: string): string[] {
  return query
    .replace(/"/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Every term is a quoted phrase with a prefix marker; FTS5 operators inside a phrase are literal. */
export function buildSearchMatch(terms: string[]): string {
  return terms.map((t) => `"${t}"*`).join(" AND ");
}

/** A LIKE pattern that treats `%`, `_` and the escape character as literal text. */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** True when a term is too short for the trigram index. Counts code points, not UTF-16 units. */
export function tooShortForIndex(term: string): boolean {
  return [...term].length < 3;
}

/** Splits FTS5 snippet markers into plain parts. The markers never reach a client. */
export function splitSnippet(raw: string): SearchSnippetPart[] {
  return raw
    .split(/(\u0001[\s\S]*?\u0002)/)
    .filter(Boolean)
    .map((part) => {
      const hit = part.startsWith("\u0001") && part.endsWith("\u0002");
      return { text: (hit ? part.slice(1, -1) : part).replace(/\s+/g, " "), hit };
    });
}

interface Span {
  start: number;
  end: number;
}

/** Marks every occurrence of every term in a snippet, merging overlaps, then adds ellipses. */
function markTerms(text: string, terms: string[], lead: boolean): SearchSnippetPart[] {
  const lower = text.toLowerCase();
  const spans: Span[] = [];
  for (const term of terms) {
    const t = term.toLowerCase();
    if (!t) continue;
    let at = 0;
    while (at <= lower.length - t.length) {
      const found = lower.indexOf(t, at);
      if (found < 0) break;
      spans.push({ start: found, end: found + t.length });
      at = found + Math.max(1, t.length);
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  const parts: SearchSnippetPart[] = lead ? [{ text: "…", hit: false }] : [];
  let at = 0;
  for (const span of merged) {
    if (span.start > at) parts.push({ text: text.slice(at, span.start), hit: false });
    parts.push({ text: text.slice(span.start, span.end), hit: true });
    at = span.end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

/**
 * A plain excerpt for the LIKE path. It centres on the earliest matching term, collapses
 * whitespace, and marks matches as text only. If nothing in `text` matches (the term matched a
 * sibling field), it returns a leading excerpt without pretending there is a hit.
 */
export function plainSnippet(text: string, terms: string[]): SearchSnippetPart[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const lower = clean.toLowerCase();
  let at = -1;
  let length = 0;
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found >= 0 && (at < 0 || found < at)) {
      at = found;
      length = term.length;
    }
  }
  if (at < 0) {
    const cut = clean.slice(0, SNIPPET_RADIUS * 2);
    return [{ text: cut + (clean.length > cut.length ? "…" : ""), hit: false }];
  }
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(clean.length, at + length + SNIPPET_RADIUS);
  const parts = markTerms(clean.slice(start, end), terms, start > 0);
  const tail = end < clean.length;
  if (tail) {
    const last = parts[parts.length - 1];
    if (last && !last.hit) last.text += "…";
    else parts.push({ text: "…", hit: false });
  }
  return parts;
}

function limitOf(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined || raw === "") return SEARCH_DEFAULT_LIMIT;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) throw new SearchError(400, "limit must be a number");
  return Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(n)));
}

function hitSnippet(row: { snippetRaw: string; goal: string }, terms: string[], indexed: boolean): SearchSnippetPart[] {
  const parts = indexed ? splitSnippet(row.snippetRaw) : plainSnippet(row.goal, terms);
  return parts.length ? parts : plainSnippet(row.goal, terms);
}

function conversationHits(rows: TaskHitRow[], limit: number, terms: string[], indexed: boolean, display: Map<string, string>) {
  return rows.slice(0, limit).map((row) => ({
    id: row.id,
    title: row.title || "(untitled conversation)",
    displayName: display.get(row.id),
    status: row.status as Status,
    updatedAt: row.updatedAt,
    latestRowId: db().latestThreadId(row.id),
    snippet: hitSnippet(row, terms, indexed),
  }));
}

function messageHits(rows: ThreadHitRow[], limit: number, terms: string[], indexed: boolean, display: Map<string, string>) {
  return rows.slice(0, limit).map(({ row, snippetRaw, conversationId, conversationTitle, conversationStatus }) => ({
    rowId: row.id,
    ts: row.ts,
    author: row.author,
    kind: row.kind,
    conversationId,
    conversationTitle,
    displayName: conversationId ? display.get(conversationId) : undefined,
    conversationStatus: conversationStatus as Status | null,
    snippet: indexed ? splitSnippet(snippetRaw) : plainSnippet(row.text, terms),
  }));
}

function libraryHits(rows: ReturnType<typeof librarySourcesMatchingTerms>["items"], terms: string[]) {
  return rows.map((item) => ({
    id: item.id,
    title: librarySourceLabel(item),
    url: item.url,
    status: item.status,
    tags: item.tags,
    updatedAt: item.updatedAt,
    snippet: plainSnippet(librarySourceText(item), terms),
  }));
}

export function searchView(q: string, limitRaw?: string | number | null): SearchView {
  const query = q.trim();
  const chars = [...query].length;
  if (chars < SEARCH_MIN_CHARS) throw new SearchError(400, "type at least two characters");
  if (chars > SEARCH_MAX_CHARS) throw new SearchError(400, `search is limited to ${SEARCH_MAX_CHARS} characters`);
  const all = searchTerms(query);
  if (!all.length) throw new SearchError(400, "search needs at least one word");
  const terms = all.slice(0, SEARCH_MAX_TERMS);
  const limit = limitOf(limitRaw);
  const indexed = !terms.some(tooShortForIndex);
  const patterns = terms.map(likePattern);
  const fetch = limit + 1;

  const conversationRows = indexed ? db().searchTaskFts(buildSearchMatch(terms), fetch) : db().searchTaskLike(patterns, fetch);
  const messageRows = indexed ? db().searchThreadFts(buildSearchMatch(terms), fetch) : db().searchThreadLike(patterns, fetch);
  const displayIds = new Set([
    ...conversationRows.slice(0, limit).map((row) => row.id),
    ...messageRows.slice(0, limit).flatMap((row) => row.conversationId ? [row.conversationId] : []),
  ]);
  const display = new Map(db().tasksByIds([...displayIds]).map((task) => [task.id, conversationName(task)]));
  const library = librarySourcesMatchingTerms(terms, limit);

  const notes: string[] = [];
  if (!indexed) notes.push("A term shorter than three characters means this search used a local substring scan instead of the word index.");
  else if (/[㐀-鿿぀-ヿ가-힯]/.test(query)) {
    notes.push("Chinese, Japanese and Korean text matches character runs of three or more characters; a shorter run needs the substring scan.");
  }
  if (all.length > SEARCH_MAX_TERMS) notes.push(`Only the first ${SEARCH_MAX_TERMS} of ${all.length} terms are matched.`);

  return {
    query,
    limit,
    conversations: conversationHits(conversationRows, limit, terms, indexed, display),
    messages: messageHits(messageRows, limit, terms, indexed, display),
    library: libraryHits(library.items, terms),
    truncated: conversationRows.length > limit || messageRows.length > limit || library.truncated,
    note: notes.length ? notes.join(" ") : null,
  };
}

function intIn(raw: string | null, fallback: number, min: number, max: number, label: string): number {
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new SearchError(400, `${label} must be a number`);
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function pageInt(raw: string | null, fallback: number, min: number, max: number, label: string): number {
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new SearchError(400, `${label} must be an integer between ${min} and ${max}`);
  }
  return n;
}

/** One older page. `anchor` is the exclusive oldest id already loaded; zero starts at the newest rows. */
export function threadPage(params: URLSearchParams): ThreadPageView {
  const before = pageInt(params.get("before"), 40, 1, THREAD_PAGE_MAX, "before");
  const anchor = pageInt(params.get("anchor"), 0, 0, Number.MAX_SAFE_INTEGER, "anchor");
  if (params.has("after") || params.has("afterId")) throw new SearchError(400, "after is not supported; anchor is the exclusive oldest loaded id");
  const conversationId = params.get("conversation") ?? params.get("task");
  const standalone = params.get("standalone") === "1";
  if (standalone && conversationId) throw new SearchError(400, "standalone history cannot specify a conversation");
  const older = db().threadBefore(anchor || Number.MAX_SAFE_INTEGER, null, before, standalone, conversationId);
  const ids = new Set<string>(conversationId ? [conversationId] : []);
  for (const row of older.rows) if (row.taskId) ids.add(row.taskId);
  for (const task of db().tasksByIds([...ids])) if (task.rootId && !task.planKey) ids.add(task.rootId);
  const tasks = db().tasksByIds([...ids]);
  // Message chips show the file's number in its conversation; the window carries it like the live feed.
  return { rows: indexRefs(older.rows), tasks, before, hasOlder: older.hasOlder, olderId: older.hasOlder ? older.rows[0]?.id ?? null : null, conversationId };
}

/** Rows around one message, with the tasks a client needs to resolve its conversation. */
export function threadContext(q: string | undefined, beforeRaw?: string | null, afterRaw?: string | null): ThreadContextView {
  const id = Number(q);
  if (!Number.isInteger(id) || id <= 0) throw new SearchError(400, "message id must be a positive integer");
  const found = db().threadContextOf(id);
  if (!found || found.row.delivery === "suppressed") throw new SearchError(404, "no such message");
  const before = intIn(beforeRaw ?? null, SEARCH_CONTEXT_BEFORE, 0, SEARCH_CONTEXT_MAX, "before");
  const after = intIn(afterRaw ?? null, SEARCH_CONTEXT_AFTER, 0, SEARCH_CONTEXT_MAX, "after");
  const conversationId = found.conversationId;
  const window = db().threadWindow(id, conversationId, before, after);

  const ids = new Set<string>();
  if (conversationId) ids.add(conversationId);
  for (const row of window.rows) if (row.taskId) ids.add(row.taskId);
  for (const task of db().tasksByIds([...ids])) if (!task.planKey) ids.add(task.rootId);
  const tasks: Task[] = db().tasksByIds([...ids]);

  return {
    anchorId: id,
    conversationId,
    conversationTitle: found.conversationTitle,
    rows: indexRefs(window.rows),
    tasks,
    hasOlder: window.hasOlder,
    hasNewer: window.hasNewer,
    olderId: window.olderId,
    newerId: window.newerId,
  };
}

/** Construct a parameter for the existing authorized FTS search. */
export function matchSearchQuery(query: string) {
  return buildSearchMatch(searchTerms(query));
}

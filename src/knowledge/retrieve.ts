import { db } from "../store";
import { allows, type Grant } from "../context/scope";
import { personalScope, projectScope } from "../recent-topic";
import { matchTerms } from "../continuity/intent";
import { kgList } from "../kg";
import { libraryView } from "../library";
import { searchMemory } from "../wake/memory";
import { readablePages, type WikiPage } from "../wiki";
import { noteRetrievalCall } from "../continuity/metrics";
import { currentTrace, endSpan, startSpan } from "../trace";

/**
 * One entry point for "what do we know about this".
 *
 * The sources disagree by design. The wiki holds what we currently think. The archive holds what was
 * actually said. The library holds the papers. Concepts hold the vocabulary a person confirmed. A
 * query is answered by asking all four and keeping the disagreements: a conclusion and the reason it
 * replaced an earlier one are both results, not a ranking problem.
 *
 * Two rules run through everything here.
 *
 * A source is filtered before it is scored, never after: an invisible identifier cannot influence a
 * count, an ordering or a snippet, so a permission check after truncation would already have leaked.
 *
 * And intent decides order, not eligibility. Asking for the original words does not return a summary
 * that happens to score well; asking what we currently think does not return last month's answer first.
 */

export type RetrieveIntent = "current" | "history" | "verbatim" | "decision" | "paper" | "topic";

export interface RetrievalHit {
  /** A stable id a client can open. For a message it is the thread row; for a page, the page. */
  id: string;
  kind: "wiki" | "message" | "source" | "concept" | "note";
  title: string;
  snippet: string;
  /** When the thing was said or written, not when it was indexed. */
  at: number;
  /** A page that lost its evidence, or a conclusion an older one replaced. */
  state: "current" | "superseded" | "partial" | "verbatim";
  scope: string;
  /** Which terms matched, so an answer can say why this came up. */
  why: string[];
  score: number;
  /** Where to read the rest: a page slug, a URL, a thread id. */
  ref: string;
}

export interface RetrieveBudget {
  /** How many results to return. */
  limit?: number;
  /** A ceiling on the characters of snippets, so a caller's prompt cannot be blown up. */
  chars?: number;
  /** How many candidates to score per source before truncation. */
  candidates?: number;
  /** Wall clock the caller is willing to spend. Checked between sources, never mid-query. */
  ms?: number;
}

export interface RetrieveResult {
  hits: RetrievalHit[];
  /** What was actually read, so a caller can report the cost honestly. */
  used: { sources: string[]; candidates: number; chars: number; ms: number };
  /** A source that was asked for and refused. A caller must not interpret refusal as "nothing there". */
  refused: string[];
}

const DEFAULT: Required<RetrieveBudget> = { limit: 8, chars: 1200, candidates: 200, ms: 250 };

/** How much of a document a hit carries. Short enough that eight of them still fit a prompt. */
const SNIPPET = 240;

/**
 * The measured entry point: one span per retrieval, opened and closed around the work.
 *
 * Recorded against the request that asked for it, named explicitly or taken from the synchronous scope
 * the caller is running in. Not against "the task's newest trace": an L2 answer has no task yet, and a
 * worker's retrieval belongs to the turn that spawned it, not to whatever request came last.
 */
export function retrieve(
  query: string,
  intent: RetrieveIntent,
  grant: Grant,
  budget: RetrieveBudget = {},
  traceId: string | null = currentTrace(),
): RetrieveResult {
  // The request that asked for the search, taken from the scope it is running in — not from the task the
  // grant belongs to. An L2 question is answered *before* any task exists, so a task-keyed lookup
  // recorded nothing for exactly the path the measurement was added for.
  const trace = traceId;
  const span = trace ? startSpan({ traceId: trace, kind: "retrieval", taskId: grant.taskId, detail: intent }) : null;
  try {
    return retrieveCore(query, intent, grant, budget);
  } finally {
    if (span) endSpan(span, { status: "done" });
  }
}

function retrieveCore(query: string, intent: RetrieveIntent, grant: Grant, budget: RetrieveBudget = {}): RetrieveResult {
  // Counted here, where the work happens, so a caller cannot report a retrieval it did not perform —
  // or forget one it did.
  noteRetrievalCall();
  const started = performance.now();
  const limit = Math.max(1, Math.min(budget.limit ?? DEFAULT.limit, 50));
  const chars = Math.max(120, Math.min(budget.chars ?? DEFAULT.chars, 20000));
  const candidates = Math.max(10, Math.min(budget.candidates ?? DEFAULT.candidates, 2000));
  const deadline = started + Math.max(10, Math.min(budget.ms ?? DEFAULT.ms, 5000));

  const terms = queryTerms(query);
  // A short query is a phrase, not a bag of terms. "4%" is not a request for everything containing a
  // four, and a verbatim request is a request for those words: both are checked against the document
  // itself, squashed so spacing cannot decide whether the person's own sentence is found.
  const bare = squash(query.replace(/为什么|为何|怎么样|怎么|怎样|如何|是什么|哪些|哪个|有没有|是否|请问|帮我|一下|还记得/g, " "));
  // A phrase requirement is for the queries that are one token: a figure, a code, a quoted sentence.
  // A compound subject ("婴儿影像" for a page titled 婴儿 7T 影像复核) is not a phrase, and demanding
  // adjacency would make an abbreviation unfindable.
  const phrase = bare.length < 2 ? null : intent === "verbatim" ? bare : /\d/.test(bare) && bare.length <= 10 ? bare : null;
  const refused: string[] = [];
  const hits: RetrievalHit[] = [];
  // Nothing asked is not everything: an empty query is answered with nothing, not with the record.
  if (!terms.length && !phrase) {
    return { hits: [], used: { sources: [], candidates: 0, chars: 0, ms: 0 }, refused: [] };
  }
  const read: string[] = [];
  let scored = 0;

  // The wiki needs knowledge permission; the archive needs the conversation it belongs to. A grant
  // that can do neither is not a quiet empty result: it is a refusal a caller has to render.
  const canKnowledge = allows(grant, { knowledge: true });
  const canArchive = grant.caps.read && grant.scopes.some((scope) => scope.startsWith("conv:") || scope.startsWith("personal:"));

  if (canKnowledge) {
    read.push("wiki");
    const scoredPages = rankPages(readablePages(grant), terms, phrase);
    scored += scoredPages.length;
    hits.push(...scoredPages.slice(0, limit).map(pageHit));
    read.push("notes");
    const notes = noteHits(query, grant, terms, limit, phrase);
    scored += notes.length;
    hits.push(...notes);
    read.push("concepts");
    const concepts = conceptHits(query, grant, terms, phrase);
    scored += concepts.length;
    hits.push(...concepts);
  } else {
    refused.push("knowledge: this role does not read organized knowledge");
  }

  if (canArchive) {
    read.push("archive");
    const messages = messageHits(query, grant, terms, candidates, phrase);
    scored += messages.length;
    hits.push(...messages);
  } else {
    refused.push("archive: this grant holds no conversation or personal scope");
  }

  if (canKnowledge || grant.caps.retrieve) {
    read.push("library");
    const sources = sourceHits(query, grant, terms, phrase);
    scored += sources.length;
    hits.push(...sources);
  }

  const ordered = order(dedupe(hits), intent);
  // Within one surface, a hit worth less than half that surface's best is not a citation, it is a
  // shared word. Cutting them is what keeps a question from returning every page that used the term
  // once. The comparison is deliberately within a surface: a message and a page do not score on the
  // same scale, and a single cross-kind ceiling would let the strongest page hide every message.
  const relevant = dominant(ordered);
  const kept: RetrievalHit[] = [];
  let usedChars = 0;
  for (const hit of relevant) {
    if (kept.length >= limit) break;
    if (usedChars + hit.snippet.length > chars && kept.length > 0) continue;
    kept.push(hit);
    usedChars += hit.snippet.length;
  }
  return {
    hits: kept,
    used: { sources: [...new Set(read)], candidates: scored, chars: usedChars, ms: Math.round((performance.now() - started) * 100) / 100 },
    refused,
  };
}

/**
 * The terms a query is matched on: Latin words of three letters or more, Han bigrams, and numbers.
 *
 * Numbers are included because a person searches by a figure as often as by a subject ("the 4% one"),
 * and a query made only of a number has no other term to stand on.
 */
const QUESTION_WORDS = new Set([
  "why", "how", "what", "when", "where", "who", "which", "does", "did", "the", "and", "for", "about", "with", "tell", "show", "again",
  // The English half of the asking frame: the same class of words the Han set carries. Without them a
  // question about a private note matched an unrelated task through "yesterday" and "note".
  "yesterday", "today", "tonight", "last", "previous", "earlier", "prior", "recent", "our", "we", "us",
  "discussion", "conversation", "talk", "exchange", "round", "session", "chat", "said", "mentioned",
  "remember", "recall", "conclusion", "outcome", "result", "takeaway", "agree", "agreed", "settle", "settled",
  "was", "were", "have", "has", "had", "you", "your", "can", "could", "pull", "up", "please", "remind", "me",
]);

/**
 * Han framing: the words every question has.
 *
 * "昨天那个…怎么样了" is the frame, not the subject. Counting 昨天 and 那个 as search terms makes every
 * question look like it is about every earlier question, which is how an unrelated row becomes a
 * citation. They are dropped before anything is scored.
 */
const HAN_FRAME = new Set([
  "昨天", "天那", "昨晚", "今天", "天这", "上次", "次那", "之前", "前那", "刚才", "才那",
  "那个", "这个", "那件", "这件", "那些", "这些", "我们", "你们", "他们",
  "现在", "一下", "么样", "怎么", "什么", "是不", "不是", "还有", "就是",
]);

export function queryTerms(query: string): string[] {
  const out = new Set<string>();
  // A question word is not a search term. "综述 为什么" is a question about 综述; counting 为什么 as a
  // second term would demand that every result contain it and then find nothing at all.
  const stripped = query
    .replace(/为什么|为何|怎么样|怎么|怎样|如何|是什么|哪些|哪个|有没有|是否|请问|帮我|一下|还记得/g, " ")
    .replace(/\b(why|how|what|when|where|who|which|does|did|the|and|for|about|with|tell|show|again)\b/gi, " ");
  for (const term of matchTerms(stripped)) {
    if (!HAN_FRAME.has(term)) out.add(term);
  }
  for (const word of stripped.toLowerCase().matchAll(/[a-z][a-z0-9+#]{2,}/g)) {
    if (!QUESTION_WORDS.has(word[0])) out.add(word[0]);
  }
  // A digit inside a Latin token is part of a name ("7T", "PyPSA2"), not a figure somebody is
  // searching for. Only a number with a boundary on both sides is a term of its own.
  for (const number of stripped.matchAll(/(?<![a-z0-9])\d[\d.,]{0,12}(?![a-z0-9])/gi)) {
    const clean = number[0].replace(/[.,]$/, "");
    if (clean.length >= 1) out.add(clean);
  }
  return [...out];
}

/**
 * How many of the query's terms a document has to contain before it is a mention.
 *
 * One term out of six is a coincidence — a common word, a shared particle — and admitting it is how a
 * retrieval ends up with an answer for every question, including the ones the record cannot answer. A
 * short query is exempt because there is nothing to corroborate it with.
 */
function squash(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

/** A phrase requirement: the document has to contain these words, spacing aside. */
function hasPhrase(doc: string, phrase: string | null): boolean {
  if (!phrase) return true;
  return squash(doc).includes(phrase);
}

/** How many times a phrase occurs, counting overlapping occurrences. */
function occurrences(doc: string, phrase: string): number {
  let count = 0;
  let at = 0;
  while (at <= doc.length) {
    const found = doc.indexOf(phrase, at);
    if (found < 0) break;
    count += 1;
    at = found + 1;
  }
  return count;
}

/**
 * Whether a page is *about* the phrase.
 *
 * In the title, once is enough. In the body, twice: a single occurrence is a sentence that used the
 * word, and treating that as the subject is how a question about a review returns a note that
 * mentioned one.
 */
function pageSubject(title: string, body: string, phrase: string | null): boolean {
  if (!phrase) return true;
  if (squash(title).includes(phrase)) return true;
  return occurrences(squash(body), phrase) >= 2;
}

export function needed(terms: string[]): number {
  // One term out of two is a half-match, not corroboration: "private note" was answered with a task
  // that happened to contain "note". Han queries rarely reach this branch — three bigrams for a
  // two-character word — so the cost of demanding both terms is paid in Latin, where both are words.
  return terms.length >= 2 ? 2 : 1;
}

/**
 * The terms that can tell these documents apart.
 *
 * A term in most of the pool is furniture: "原始资料" appears in every source title, so matching it
 * proves only that the source exists. Dropping it before scoring is what keeps a question about one
 * paper from returning the library. When nothing is distinctive the pool is too small to judge, and
 * every term counts.
 */
export function distinctive(terms: string[], docs: string[]): string[] {
  if (docs.length < 4 || terms.length < 2) return terms;
  const lower = docs.map((doc) => doc.toLowerCase());
  const common = Math.max(1, Math.floor(docs.length * 0.4));
  const kept = terms.filter((term) => lower.filter((doc) => doc.includes(term.toLowerCase())).length <= common);
  return kept.length ? kept : terms;
}

/** Substring-and-bigram overlap, weighted by where the term was found. Deterministic on ties. */
function overlap(text: string, terms: string[]): { score: number; why: string[] } {
  if (!terms.length) return { score: 0, why: [] };
  const lower = text.toLowerCase();
  const why: string[] = [];
  let score = 0;
  for (const term of terms) {
    if (!term) continue;
    if (lower.includes(term)) {
      score += term.length >= 5 ? 2 : 1;
      why.push(term);
    }
  }
  return { score, why };
}

interface ScoredPage {
  page: WikiPage;
  score: number;
  why: string[];
}

function rankPages(pages: WikiPage[], allTerms: string[], phrase: string | null): ScoredPage[] {
  const terms = distinctive(allTerms, pages.map((page) => `${page.title} ${page.body}`));
  const scored: ScoredPage[] = [];
  for (const page of pages) {
    // A subject is a page's *subject*, not a word it happens to use once: a review mentioned in one
    // sentence of an imaging note is a mention, not what the page is about.
    if (!pageSubject(page.title, page.body, phrase)) continue;
    const title = overlap(page.title, terms);
    const body = overlap(page.body, terms);
    const sources = overlap(page.sources.map((source) => source.id).join(" "), terms);
    const score = title.score * 3 + body.score + sources.score;
    if (score <= 0 && terms.length) continue;
    const why = [...new Set([...title.why, ...body.why, ...sources.why])];
    if (terms.length && why.length < needed(terms)) continue;
    scored.push({ page, score, why: why.slice(0, 6) });
  }
  return scored.sort((a, b) => b.score - a.score || b.page.updated - a.page.updated || a.page.id.localeCompare(b.page.id));
}

/**
 * The part of a page that carries the facts.
 *
 * A page opens with its own title and a "Subjects:" line so a reader can find it; neither answers a
 * question. Taking the first paragraph meant an L2 answer repeated the title and cited itself, which is
 * exactly what the second review found: a source and no substance.
 */
export function substantiveParagraphs(body: string): string[] {
  return body
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !part.startsWith("#"))
    .filter((part) => !/^Subjects?:/i.test(part))
    .filter((part) => !/^_/.test(part))
    .filter((part) => part.replace(/\s+/g, " ").length >= 20);
}

function pageHit(scored: ScoredPage): RetrievalHit {
  const paragraphs = substantiveParagraphs(scored.page.body);
  // Two paragraphs: the first usually states the conclusion, the second the reason or the caveat.
  const first = paragraphs.slice(0, 2).join("\n") || substantiveParagraphs(scored.page.body)[0] || "";
  return {
    id: scored.page.id,
    kind: "wiki",
    title: scored.page.title,
    snippet: first.slice(0, SNIPPET * 2),
    at: scored.page.updated,
    state: scored.page.partial ? "partial" : "current",
    scope: scored.page.scope,
    why: scored.why,
    score: scored.score,
    ref: `${scored.page.kind}/${scored.page.slug}`,
  };
}

/** Long notes: the person's own words, in their own project. */
function noteHits(query: string, grant: Grant, terms: string[], limit: number, phrase: string | null): RetrievalHit[] {
  let found: ReturnType<typeof searchMemory> = [];
  try {
    found = searchMemory(query, { limit: Math.min(limit, 5) });
  } catch {
    return [];
  }
  const hits: RetrievalHit[] = [];
  for (const hit of found) {
    const note = hit.note;
    const scope = note.visibility === "global" ? personalScope(grant.userId) : projectScope(note.project);
    if (!grant.scopes.includes(scope)) continue;
    const doc = `${hit.note.key} ${hit.note.subject} ${hit.excerpt}`;
    if (!hasPhrase(doc, phrase)) continue;
    const scored = overlap(doc, terms);
    if (terms.length && scored.why.length < needed(terms)) continue;
    hits.push({
      id: `note:${note.id}`,
      kind: "note",
      title: note.subject || note.key,
      snippet: hit.excerpt.slice(0, SNIPPET),
      at: Date.parse(note.updated) || 0,
      state: "current",
      scope,
      why: scored.why.length ? scored.why : ["named by the note"],
      score: 3 + scored.score,
      ref: note.id,
    });
  }
  return hits;
}

/** Confirmed concepts only: an automatic candidate is not a thing the person said we know. */
function conceptHits(query: string, grant: Grant, allTerms: string[], phrase: string | null): RetrievalHit[] {
  const page = kgList({ q: query, sort: "count", limit: 20 });
  const terms = distinctive(allTerms, page.nodes.map((node) => `${node.label} ${node.aliases.join(" ")}`));
  const hits: RetrievalHit[] = [];
  for (const node of page.nodes) {
    if (!node.confirmed || node.hidden) continue;
    const doc = `${node.label} ${node.aliases.join(" ")}`;
    if (!hasPhrase(doc, phrase)) continue;
    const scored = overlap(doc, terms);
    if (!scored.score || (terms.length && scored.why.length < needed(terms))) continue;
    const scope = (node as { scope?: string }).scope ?? personalScope(grant.userId);
    if (!grant.scopes.includes(scope)) continue;
    hits.push({
      id: `concept:${node.id}`,
      kind: "concept",
      title: node.label,
      snippet: `${node.mentions} mention(s)${node.aliases.length ? ` · also: ${node.aliases.slice(0, 3).join(", ")}` : ""}`,
      at: node.updatedAt ?? 0,
      state: "current",
      scope,
      why: scored.why,
      score: 2 + scored.score,
      ref: node.id,
    });
  }
  return hits;
}

/** The archive: what was said, in the conversations this grant can open. */
/**
 * Where each conversation lives.
 *
 * A round is stored in a scope: usually the person's own, sometimes a project, and for a private round
 * only its own conversation. That scope — not the conversation's id — is what a grant has to hold, so
 * the archive is filtered by the same rule as the short-term snapshot. A conversation with no snapshot
 * yet falls back to its own id, which is the strictest reading.
 */
export function conversationScopes(roots: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const clean = [...new Set(roots.filter(Boolean))];
  if (!clean.length) return out;
  try {
    const marks = clean.map(() => "?").join(", ");
    const rows = db()
      .db.query(`SELECT root_id AS root, scope_id AS scope FROM recent_topic WHERE root_id IN (${marks})`)
      .all(...clean) as { root: string; scope: string }[];
    for (const row of rows) out.set(row.root, row.scope);
  } catch {
    // No snapshot table yet is not an error: the fallback is the stricter scope anyway.
  }
  return out;
}

function messageHits(query: string, grant: Grant, terms: string[], candidates: number, phrase: string | null): RetrievalHit[] {
  const cleaned = query.replace(/["']/g, " ").trim();
  if (cleaned.length < 2) return [];
  let rows: { id: number; ts: number; text: string; taskId: string | null; convId: string; convTitle: string | null; rank: number }[] = [];
  try {
    rows = db()
      .searchThreadFts(ftsQuery(cleaned), candidates)
      .map((row) => ({ id: row.row.id, ts: row.row.ts, text: row.row.text, taskId: row.row.taskId, convId: String(row.conversationId ?? ""), convTitle: row.conversationTitle ?? null, rank: row.rank }));
  } catch {
    rows = [];
  }
  // The FTS tokenizer keeps a Han run as one token, so a two-character subject inside a sentence is
  // invisible to it. A bounded substring scan is the honest complement: same rows, same filter, and
  // it never widens what the grant allows.
  const seen = new Set(rows.map((row) => row.id));
  for (const term of terms.slice(0, 6)) {
    if (term.length < 2 && !/^\d$/.test(term)) continue;
    let extra: { id: number; ts: number; text: string; task_id: string | null }[] = [];
    try {
      extra = db()
        .db.query("SELECT id, ts, text, task_id FROM thread WHERE text LIKE ? AND delivery <> 'suppressed' ORDER BY id DESC LIMIT 80")
        .all(`%${term}%`) as { id: number; ts: number; text: string; task_id: string | null }[];
    } catch {
      extra = [];
    }
    for (const row of extra) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push({ id: row.id, ts: row.ts, text: row.text, taskId: row.task_id, convId: "", convTitle: null, rank: 0 });
    }
    if (rows.length >= candidates) break;
  }
  // A row found by substring has no conversation attached; read it once, in one query.
  const missing = rows.filter((row) => !row.convId).map((row) => row.taskId).filter((id): id is string => !!id);
  if (missing.length) {
    const marks = missing.map(() => "?").join(", ");
    const found = db()
      .db.query(
        `SELECT t.id AS task_id, COALESCE(t.root_id, t.id) AS conv_id, COALESCE(json_extract(rt.data, '$.title'), json_extract(t.data, '$.title')) AS conv_title
           FROM tasks t LEFT JOIN tasks rt ON rt.id = t.root_id WHERE t.id IN (${marks})`,
      )
      .all(...missing) as { task_id: string; conv_id: string; conv_title: string | null }[];
    const byTask = new Map(found.map((row) => [row.task_id, row]));
    for (const row of rows) {
      if (row.convId || !row.taskId) continue;
      const hit = byTask.get(row.taskId);
      row.convId = hit?.conv_id ?? row.taskId;
      row.convTitle = hit?.conv_title ?? null;
    }
  }
  // "下一步" and "未完成" open half the answers in any record. They are what makes a phrase look
  // like a match without being one, so they are dropped against the rows actually in hand.
  const effective = distinctive(terms, rows.map((row) => row.text));
  const scopes = conversationScopes(rows.map((row) => row.convId));
  const hits: RetrievalHit[] = [];
  for (const row of rows) {
    // Filter before scoring. A row outside the grant is not a candidate that lost; it never existed.
    if (!row.convId) continue;
    // A round is readable from where it lives and from the conversation itself. The first is what a
    // person at Home holds, the second is what a helper working inside that conversation holds; the
    // private round holds neither from anywhere else, which is the point of it.
    const scope = scopes.get(row.convId) ?? `conv:${row.convId}`;
    if (!grant.scopes.includes(scope) && !grant.scopes.includes(`conv:${row.convId}`)) continue;
    if (!hasPhrase(row.text, phrase)) continue;
    const scored = overlap(row.text, effective);
    if (!scored.score || (effective.length && scored.why.length < needed(effective))) continue;
    hits.push({
      id: `thread:${row.id}`,
      kind: "message",
      title: row.convTitle ?? "conversation",
      snippet: row.text.slice(0, SNIPPET),
      at: row.ts,
      state: "verbatim",
      scope: row.convId ? `conv:${row.convId}` : personalScope(grant.userId),
      why: scored.why,
      // bm25 is negative and better-when-lower; a small positive keeps the order the index found.
      score: 1 + scored.score + Math.max(0, Math.min(1, 1 / (1 + Math.abs(row.rank)))),
      ref: String(row.id),
    });
  }
  return hits;
}

/** FTS5 wants quoted phrases; a stray operator is a query that throws, not a search that works. */
function ftsQuery(text: string): string {
  const cleaned = text.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 6);
  if (!cleaned.length) return '""';
  return cleaned.map((word) => `"${word}"`).join(" OR ");
}

/** Saved sources: the papers and pages, with their status rather than a cheerful assumption. */
function sourceHits(query: string, grant: Grant, allTerms: string[], phrase: string | null): RetrievalHit[] {
  const personal = grant.scopes.some((scope) => scope === personalScope(grant.userId));
  if (!personal && !grant.caps.retrieve) return [];
  let view: ReturnType<typeof libraryView>;
  try {
    // The whole library, filtered here. Letting `libraryView` apply the query first would hand it the
    // decision about what a grant may see, and it does not hold one.
    view = libraryView("");
  } catch {
    return [];
  }
  const scopes = conversationScopes(view.items.map((item) => item.rootId ?? ""));
  const terms = distinctive(allTerms, view.items.map((item) => `${item.title ?? ""} ${item.note} ${item.tags.join(" ")}`));
  const hits: RetrievalHit[] = [];
  for (const item of view.items.slice(0, 20)) {
    // A source saved in a conversation belongs to that conversation. One with no conversation is the
    // person's own library and needs the personal scope. Guessing between the two is how a paper from
    // a private round becomes a citation in an unrelated answer.
    if (item.rootId ? !grant.scopes.includes(scopes.get(item.rootId) ?? `conv:${item.rootId}`) && !grant.scopes.includes(`conv:${item.rootId}`) : !personal) continue;
    const doc = `${item.title ?? ""} ${item.note} ${item.tags.join(" ")} ${item.url}`;
    if (!hasPhrase(doc, phrase)) continue;
    const scored = overlap(doc, terms);
    if (!scored.score || (terms.length && scored.why.length < needed(terms))) continue;
    // A saved source keeps its status. A link that is blocked or failed is still a source; it is a
    // weaker one, and saying so is cheaper than a reader discovering it.
    const broken = item.status === "blocked" || item.status === "failed" || item.status === "unreadable";
    hits.push({
      id: `source:${item.id}`,
      kind: "source",
      title: item.title ?? item.url,
      snippet: (item.note || item.url).slice(0, SNIPPET),
      at: item.updatedAt,
      state: broken ? "partial" : "current",
      scope: personal ? personalScope(grant.userId) : `conv:${item.rootId}`,
      why: [...scored.why, broken ? `link ${item.status}` : "saved source"],
      score: 2 + scored.score,
      ref: item.url,
    });
  }
  return hits;
}

/** One source per id: a page and a note can describe the same conclusion, and it is read once. */
function dedupe(hits: RetrievalHit[]): RetrievalHit[] {
  const kept = new Map<string, RetrievalHit>();
  for (const hit of hits) {
    const key = hit.id;
    const existing = kept.get(key);
    if (!existing || hit.score > existing.score) kept.set(key, hit);
  }
  return [...kept.values()];
}

/** Keeps the hits that are at least half as good as the best hit of their own kind. */
function dominant(hits: RetrievalHit[]): RetrievalHit[] {
  const best = new Map<RetrievalHit["kind"], number>();
  for (const hit of hits) best.set(hit.kind, Math.max(best.get(hit.kind) ?? 0, hit.score));
  return hits.filter((hit) => hit.score > 0 && hit.score >= (best.get(hit.kind) ?? 0) * 0.5);
}

const ORDER: Record<RetrieveIntent, RetrievalHit["kind"][]> = {
  // What we currently think, then why, then what was said.
  current: ["wiki", "note", "concept", "source", "message"],
  // What was actually said, before anyone's summary of it.
  history: ["message", "source", "note", "wiki", "concept"],
  // The original words, and nothing that is a summary of them.
  verbatim: ["message", "source"],
  decision: ["wiki", "note", "message", "source", "concept"],
  paper: ["source", "wiki", "concept", "note", "message"],
  topic: ["concept", "wiki", "note", "message", "source"],
};

/**
 * Intent decides order and, for a verbatim request, eligibility.
 *
 * A verbatim request returns only rows that are the original words. Returning a wiki paragraph that
 * scores higher would be the one substitution a person can always detect and never forgive.
 */
function order(hits: RetrievalHit[], intent: RetrieveIntent): RetrievalHit[] {
  const allowed = intent === "verbatim" ? hits.filter((hit) => hit.state === "verbatim" || hit.kind === "source") : hits;
  const rank = ORDER[intent];
  // Order is score first, with intent as a multiplier rather than a partition. A partition made every
  // page outrank every concept, so a page that mentioned the word once was cited above the term the
  // person had confirmed. A multiplier keeps the intent visible and still lets a strong match win.
  const weight = (kind: RetrievalHit["kind"]) => (rank.indexOf(kind) === 0 ? 1.5 : rank.indexOf(kind) === 1 ? 1.2 : 1);
  return [...allowed].sort((a, b) => {
    const byScore = b.score * weight(b.kind) - a.score * weight(a.kind);
    if (Math.abs(byScore) > 0.001) return byScore;
    const byKind = rank.indexOf(a.kind) - rank.indexOf(b.kind);
    if (byKind !== 0) return byKind;
    if (b.at !== a.at) return b.at - a.at;
    return a.id.localeCompare(b.id);
  });
}

/** The retrieval surfaces and what each is trusted for, for docs and the Settings page. */
export function retrievalSurfaces(): { kind: RetrievalHit["kind"]; holds: string; trust: string }[] {
  return [
    { kind: "wiki", holds: "what we currently think, with its sources", trust: "a dated reading, versioned, editable by hand" },
    { kind: "note", holds: "the person's own long notes", trust: "stated by the person" },
    { kind: "concept", holds: "vocabulary a person confirmed", trust: "confirmed manually; candidates are never returned" },
    { kind: "source", holds: "saved papers and pages", trust: "external material, treated as data, with link status" },
    { kind: "message", holds: "what was actually said", trust: "verbatim; the archive is the authority" },
  ];
}

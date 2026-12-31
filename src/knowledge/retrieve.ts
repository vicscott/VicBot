import { linkEvidence, type Evidence, type EvidenceLink } from "./evidence";
import { db } from "../store";
import { sampleChange } from "../sample-correction";
import { matchesSelectedProject } from './note-scope';
import { historyAccess } from '../context/history-access';
import { memoryOwner } from '../memory/owner';
import { talkAllowsRoot } from '../context/talk-history';
import { allows, type Grant } from "../context/scope";
import {CHANGE_VERBS} from '../change-verbs';
import { assertsState, decisionSubject, pendingSampleChanges, personalScope, projectScope, sampleSubject, statesChange, topicForRoot, TOPIC_PROJECT_MATCH } from "../recent-topic";
import { matchTerms } from "../continuity/intent";
import { kgList } from "../kg";
import { flag } from "../flags";
import { knowledgeQuery, type KnowledgePath } from "./graph";
import { libraryView } from "../library";
import { longNotes, projectIdForLabel, safe, searchMemory, supersededRules, supersededSampleNote, withNoteSnapshot, type LongNote } from "../wake/memory";
import { readablePages, type WikiPage } from "../wiki";
import { noteRetrievalCall } from "../continuity/metrics";
import { currentTrace, endSpan, startSpan } from "../trace";
import { recordRetrievedReads } from "../governance/read-ledger";
import { authorizeResearchSource, researchSourceTitle, sourceSearchCorpus, sourceVisibleByGrant, visibleArticleBindings } from "./source-service";
import { matchedSnippet } from "./text";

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
  /** Optional for older saved hits. Missing authorship must stay unknown. */
  evidence?: Evidence;
  links?: EvidenceLink[];
  /** Set only on a KAG path hit. Two-hop hits are already evidence-checked; do not prune them twice. */
  graphHops?: 0 | 1 | 2;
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

/**
 * Structured hints a caller's semantic layer may supply.
 *
 * Retrieval does not parse a question into a phrase, a subject or a set of synonyms. A caller that
 * already knows the vocabulary of the record can offer it here; without hints, the query is matched
 * lexically against every surface.
 */
export interface RetrievalHints {
  /** Words the caller resolved to this record's vocabulary (bilingual spellings and equivalents). */
  terms?: readonly string[];
  /** The analysis or subject the question is about, in the record's own spelling. */
  subject?: string | null;
  /** The caller read the question as asking where a record came from. */
  provenance?: boolean;
  /** A memory tool returns only notes and (for a local recipient) messages. */
  memorySearch?: 'notes' | 'notes-and-messages';
}

/** One source's completion state. A zero-hit source that finished is not an unread one. */
export interface RetrieveSourceReport {
  source: "wiki" | "notes" | "concepts" | "graph" | "archive" | "library";
  status: "complete" | "partial" | "unavailable" | "denied" | "not-attempted";
  detail?: string;
  count?: number;
}

export interface RetrieveResult {
  hits: RetrievalHit[];
  /** What was actually read, so a caller can report the cost honestly. */
  used: { sources: string[]; candidates: number; chars: number; ms: number };
  /** A source that was asked for and refused. A caller must not interpret refusal as "nothing there". */
  refused: string[];
  /**
   * Sources that never started because the wall clock was already spent.
   *
   * The deadline is **soft and per source**: it is checked before a source starts, never inside one query, so
   * a single slow source may overrun it. Once it has passed, no further source is started at all — a partial
   * sweep is reported, not widened. An empty `hits` alongside a non-empty `unfinished` means "this was not
   * read", and must never be rendered as "the record has nothing".
   */
  unfinished: string[];
  /**
   * True when any source did not run or did not finish. A graph that failed, a graph bounded before
   * every relation was read, and a source skipped for time are all incomplete; none of them is a
   * zero result. `unfinished` stays specifically the sources the time gate never started.
   */
  incomplete: boolean;
  /**
   * What every surface actually did. Callers render these gaps instead of turning `hits: []` into
   * "the record has nothing". A source with `status: "complete"` and `count: 0` is a real zero.
   */
  sourceReports: RetrieveSourceReport[];
  /** The budget actually applied, after clamping — so a caller can say what it asked for. */
  applied: { ms: number; limit: number; chars: number; candidates: number };
}

const DEFAULT: Required<RetrieveBudget> = { limit: 8, chars: 1200, candidates: 200, ms: 250 };

/**
 * The monotonic clock the deadline is measured with.
 *
 * Replaceable so a test can prove the budget behaviour without waiting: a wall clock in a test is a brittle
 * assertion, and a simulated one is the same code path. Nothing in the product sets it.
 */
let retrievalClock: () => number = () => performance.now();

/** Test-only: swap the clock the deadline uses. `null` restores `performance.now`. */
export function setRetrievalClock(next: (() => number) | null): () => number {
  const previous = retrievalClock;
  retrievalClock = next ?? (() => performance.now());
  return previous;
}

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
  hints: RetrievalHints = {},
  traceId: string | null = currentTrace(),
): RetrieveResult {
  // The request that asked for the search, taken from the scope it is running in — not from the task the
  // grant belongs to. An L2 question is answered *before* any task exists, so a task-keyed lookup
  // recorded nothing for exactly the path the measurement was added for.
  const trace = traceId;
  const span = trace ? startSpan({ traceId: trace, kind: "retrieval", taskId: grant.taskId, detail: intent }) : null;
  try {
    return withNoteSnapshot(() => retrieveCore(query, intent, grant, budget, hints));
  } finally {
    if (span) endSpan(span, { status: "done" });
  }
}

function retrieveCore(query: string, intent: RetrieveIntent, grant: Grant, budget: RetrieveBudget = {}, hints: RetrievalHints = {}): RetrieveResult {
  // Counted here, where the work happens, so a caller cannot report a retrieval it did not perform —
  // or forget one it did.
  noteRetrievalCall();
  const started = retrievalClock();
  const limit = Math.max(1, Math.min(budget.limit ?? DEFAULT.limit, 50));
  const chars = Math.max(120, Math.min(budget.chars ?? DEFAULT.chars, 20000));
  const candidates = Math.max(10, Math.min(budget.candidates ?? DEFAULT.candidates, 2000));
  const ms = Math.max(10, Math.min(budget.ms ?? DEFAULT.ms, 5000));
  const deadline = started + ms;
  const applied = { ms, limit, chars, candidates };

  const terms = retrievalTerms(query, hints);
  const references = new Map<RetrievalHit, EvidenceLink[]>();
  const refused: string[] = [];
  const hits: RetrievalHit[] = [];
  // Nothing asked is not everything: an empty query is answered with nothing, not with the record.
  if (!terms.length) {
    return { hits: [], used: { sources: [], candidates: 0, chars: 0, ms: 0 }, refused: [], unfinished: [], incomplete: false, sourceReports: [], applied };
  }
  const read: string[] = [];
  const sourceReports: RetrieveSourceReport[] = [];
  let scored = 0;
  /** Sources that never started because the deadline passed first. */
  const unfinished: string[] = [];
  let stopped = false;
  /**
   * The one place a source is allowed to begin.
   *
   * The deadline is checked *here*, between sources — never inside one query, which is what makes it soft: a
   * source that starts will finish, and the worst-case overshoot is that source's own duration. Once it has
   * passed, everything after it is reported as unfinished and nothing further is started. A permission the
   * grant does not hold is not "unfinished" either: that stays in `refused`.
   */
  const gate = (name: string, permitted: boolean): boolean => {
    // Restrict before ranking or recording reads. A tool must not consult
    // unrelated sources just to discard those hits from its final response.
    if (hints.memorySearch && name!=='notes' && !(name==='archive' && hints.memorySearch==='notes-and-messages')) return false;
    if (!permitted) return false;
    if (stopped || retrievalClock() >= deadline) {
      stopped = true;
      unfinished.push(name);
      return false;
    }
    read.push(name);
    return true;
  };

  // The wiki needs knowledge permission; the archive needs the conversation it belongs to. A grant
  // that can do neither is not a quiet empty result: it is a refusal a caller has to render.
  const canKnowledge = allows(grant, { knowledge: true, capability: "read" });
  const canArchive = grant.caps.read && grant.scopes.some((scope) => scope.startsWith("conv:") || scope.startsWith("personal:"));

  if (!canKnowledge) refused.push("knowledge: this role does not read organized knowledge");
  if (gate("wiki", canKnowledge && flag("wiki.read"))) {
    const scoredPages = rankPages(readablePages(grant, intent === "history"), terms);
    scored += scoredPages.length;
    hits.push(...scoredPages.slice(0, limit).map(page => pageHit(page, references)));
    sourceReports.push({ source: "wiki", status: "complete", count: scoredPages.length });
  } else if (!canKnowledge || !flag("wiki.read")) {
    sourceReports.push({ source: "wiki", status: "not-attempted", detail: canKnowledge ? "wiki.read is off" : "this role does not read organized knowledge" });
  }
  if (gate("notes", canKnowledge)) {
    const notes = noteHits(query, grant, terms, limit, intent === "history", references);
    scored += notes.length;
    hits.push(...notes);
    sourceReports.push({ source: "notes", status: "complete", count: notes.length });
  } else if (!canKnowledge) {
    sourceReports.push({ source: "notes", status: "denied", detail: "this role does not read organized knowledge" });
  }
  if (gate("concepts", canKnowledge)) {
    const concepts = conceptHits(query, grant, terms);
    scored += concepts.length;
    hits.push(...concepts);
    sourceReports.push({ source: "concepts", status: "complete", count: concepts.length });
    // KAG runs inside the same source gate and budget. It adds one- and two-hop objects that the
    // Conversation-only grants cannot expand into organized knowledge via a graph edge.
    const organized = grant.scopes.some(scope => scope.startsWith("personal:") || scope.startsWith("proj:"));
    if (flag("knowledge.graph") && grant.caps.read && organized && intent !== "verbatim") {
      const graph = graphHits(query, intent, grant, terms, limit, hints);
      scored += graph.hits.length;
      hits.push(...graph.hits);
      sourceReports.push(graph.report);
    } else {
      sourceReports.push({ source: "graph", status: organized ? "not-attempted" : "denied", detail: organized ? "knowledge.graph is off or this read is verbatim" : "conversation-only grant" });
    }
  } else if (!canKnowledge) {
    sourceReports.push({ source: "concepts", status: "denied", detail: "this role does not read organized knowledge" });
    sourceReports.push({ source: "graph", status: "denied", detail: "this role does not read organized knowledge" });
  }

  if (!canArchive) refused.push("archive: this grant holds no conversation or personal scope");
  if (gate("archive", canArchive)) {
    const retired = intent === "current" && canKnowledge && grant.scopes.includes(personalScope(grant.userId))
      ? supersededRules(longNotes()) : undefined;
    const messages = messageHits(query, grant, terms, candidates, references, hints, retired, canKnowledge ? intent : undefined);
    scored += messages.length;
    hits.push(...messages);
    sourceReports.push({ source: "archive", status: "complete", count: messages.length });
  } else if (!canArchive) {
    sourceReports.push({ source: "archive", status: "denied", detail: "this grant holds no conversation or personal scope" });
  }

  if (gate("library", canKnowledge || grant.caps.retrieve)) {
    const sources = sourceHits(query, grant, terms, intent);
    scored += sources.length;
    hits.push(...sources);
    sourceReports.push({ source: "library", status: "complete", count: sources.length });
  }

  // A source skipped at the deadline is reported by name. It never becomes a zero, and it stays
  // distinct from a source that ran and honestly returned no hits.
  for (const name of unfinished) {
    sourceReports.push({ source: name as RetrieveSourceReport["source"], status: "not-attempted", detail: "the time budget was spent before this source started" });
  }
  for (const refusal of refused) {
    const name = refusal.startsWith("archive") ? "archive" : "notes";
    if (!sourceReports.some((report) => report.source === name && report.status !== "complete")) {
      sourceReports.push({ source: name, status: "denied", detail: refusal });
    }
  }
  if (!sourceReports.some((report) => report.source === "graph")) {
    sourceReports.push({ source: "graph", status: "not-attempted", detail: "the concepts source did not start, so the graph was not asked" });
  }
  const graphFailure = sourceReports.some((report) => report.source === "graph" && (report.status === "unavailable" || report.status === "partial"));
  const ordered = order(dedupe(hits), intent);
  // Within one surface, a hit worth less than half that surface's best is not a citation, it is a
  // shared word. Cutting them is what keeps a question from returning every page that used the term
  // once. The comparison is deliberately within a surface: a message and a page do not score on the
  // same scale, and a single cross-kind ceiling would let the strongest page hide every message.
  const relevant = dominant(ordered);
  // An explicitly named historical version outranks generic manuals. Keep other versions available
  // for comparisons, without allowing a partial match (v3 in v30 or v3.1) to promote them.
  if (intent === 'history') {
    const versions = (s: string) => s.toLowerCase().match(/(?<![a-z0-9])v\d+(?:\.\d+)*(?![a-z0-9]|\.\d)/g) ?? [];
    const requested = new Set(versions(query));
    if (requested.size) {
      const exact = new Set(relevant.filter(hit => versions(`${hit.title}\n${hit.snippet}`).some(v => requested.has(v))));
      relevant.sort((a, b) => Number(exact.has(b)) - Number(exact.has(a)));
    }
  }
  const kept: RetrievalHit[] = [];
  let usedChars = 0;
  for (const hit of relevant) {
    if (kept.length >= limit) break;
    if (usedChars + hit.snippet.length > chars && kept.length > 0) continue;
    kept.push(hit);
    usedChars += hit.snippet.length;
  }
  linkEvidence(kept, references);
  // memory_search has a second, recipient-specific projection. Its gateway records
  // just the rows that survived the disclosure filter and final result limit.
  if (!hints.memorySearch) recordRetrievedReads(kept);
  return {
    hits: kept,
    used: { sources: [...new Set(read)], candidates: scored, chars: usedChars, ms: Math.round((retrievalClock() - started) * 100) / 100 },
    refused,
    unfinished,
    incomplete: unfinished.length > 0 || graphFailure,
    sourceReports,
    applied,
  };
}

/**
 * The terms a query is matched on: Latin words of three letters or more, Han bigrams, and numbers.
 *
 * Numbers are included because a person searches by a figure as often as by a subject ("the 4% one"),
 * and a query made only of a number has no other term to stand on. The words of a question are not a
 * special vocabulary: they are terms like any other, and rarity and corroboration decide whether they
 * count as a mention.
 */
export function queryTerms(query: string): string[] {
  const out = new Set<string>();
  for (const term of matchTerms(query)) out.add(term);
  // A digit inside a Latin token is part of a name ("7T", "PyPSA2"), not a figure somebody is
  // searching for. Only a number with a boundary on both sides is a term of its own. A figure keeps
  // the unit written beside it ("4%" or "4 名"), so two different quantities do not match each other.
  for (const number of query.matchAll(/(?<![a-z0-9])\d[\d.,]{0,12}(?![a-z0-9])/gi)) {
    const clean = number[0].replace(/[.,]$/, "");
    if (!clean.length) continue;
    let end = number.index + number[0].length;
    while (end < query.length && space(query[end]!)) end += 1;
    const next = query[end] ?? "";
    const code = next.charCodeAt(0);
    const unit = next === "%" ? "%" : code >= 0x3400 && code <= 0x9fff ? next : "";
    out.add(clean + unit);
    if (unit) out.add(clean);
  }
  return [...out];
}

/** The query's own lexical terms, plus vocabulary a structured caller already resolved. */
function retrievalTerms(query: string, hints: RetrievalHints): string[] {
  const out = new Set(queryTerms(query));
  for (const term of [hints.subject ?? "", ...(hints.terms ?? [])]) {
    for (const token of queryTerms(term)) out.add(token);
  }
  return [...out];
}

/** The whitespace a written figure may use between itself and its unit. */
function space(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\u00a0" || ch === "\u3000";
}

function digit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

/** Text with every whitespace character removed, for number-and-unit matching only. */
function compact(text: string): string {
  let out = "";
  for (const ch of text) if (!space(ch)) out += ch;
  return out;
}

/**
 * Whether a term occurs as a term.
 *
 * A Latin word or a number must not match inside a different word ("4" inside "2019", "review" inside
 * "reviewer"). A Han bigram is matched as a substring because the record does not delimit words.
 */
function containsTerm(text: string, term: string): boolean {
  if (!term) return false;
  const hay = text.toLowerCase();
  const needle = term.toLowerCase();
  const asciiWord = (ch: string): boolean => {
    const code = ch.charCodeAt(0);
    return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  };
  const match = (text: string): boolean => {
    let at = text.indexOf(needle);
    while (at >= 0) {
      const before = at > 0 ? text[at - 1]! : "";
      const after = text[at + needle.length] ?? "";
      if (!asciiWord(before) && !asciiWord(after)) return true;
      at = text.indexOf(needle, at + 1);
    }
    return false;
  };
  if (match(hay)) return true;
  // A figure and its unit may be written with or without a space ("4 名" / "4名").
  let numeric = false;
  for (const ch of needle) if (digit(ch)) { numeric = true; break; }
  return numeric && match(compact(hay));
}

export function needed(terms: string[]): number {
  // One term out of two is a half-match, not corroboration: "private note" was answered with a task
  // that happened to contain "note". Han queries rarely reach this branch — three bigrams for a
  // two-character word — so the cost of demanding both terms is paid in Latin, where both are words.
  return terms.length >= 2 ? 2 : 1;
}

/**
 * How many terms a candidate must actually match.
 *
 * The count is taken after furniture has been removed and before terms that no candidate carries are
 * dropped: a short, distinctive query can be one subject plus its asking frame, while a longer one
 * still needs two different words to corroborate it.
 */
function corroboration(distinct: string[], usable: string[]): number {
  if (distinct.length >= 4) return 2;
  return needed(usable);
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
  const common = Math.max(1, Math.floor(docs.length * 0.4));
  const kept = terms.filter((term) => docs.filter((doc) => containsTerm(doc, term)).length <= common);
  return kept.length ? kept : terms;
}

/** Terms that can occur in at least one candidate; a term no candidate has cannot corroborate. */
function present(terms: string[], docs: readonly string[]): string[] {
  if (!terms.length || !docs.length) return terms;
  const kept = terms.filter((term) => docs.some((doc) => containsTerm(doc, term)));
  return kept.length ? kept : terms;
}

/** Substring-and-bigram overlap, weighted by where the term was found. Deterministic on ties. */
function overlap(text: string, terms: string[]): { score: number; why: string[] } {
  if (!terms.length) return { score: 0, why: [] };
  const why: string[] = [];
  let score = 0;
  for (const term of terms) {
    if (!term) continue;
    if (containsTerm(text, term)) {
      score += term.length >= 5 ? 2 : 1;
      why.push(term);
    }
  }
  return { score, why };
}

interface ScoredPage {
  page: WikiPage & { superseded?: boolean };
  score: number;
  why: string[];
}

function rankPages(pages: WikiPage[], allTerms: string[]): ScoredPage[] {
  const docs = pages.map((page) => `${page.title} ${page.body}`);
  const distinct = distinctive(allTerms, docs);
  const terms = present(distinct, docs);
  const required = corroboration(distinct, terms);
  const scored: ScoredPage[] = [];
  for (const page of pages) {
    const title = overlap(page.title, terms);
    const body = overlap(page.body, terms);
    const sources = overlap(page.sources.map((source) => source.id).join(" "), terms);
    const score = title.score * 3 + body.score + sources.score;
    if (score <= 0 && terms.length) continue;
    const why = [...new Set([...title.why, ...body.why, ...sources.why])];
    if (terms.length && why.length < required) continue;
    scored.push({ page, score, why: why.slice(0, 6) });
  }
  return scored.sort((a, b) => b.score - a.score || b.page.updated - a.page.updated || a.page.id.localeCompare(b.page.id));
}

/**
 * The page's own words, paragraph by paragraph.
 *
 * A page opens with its own title and a "Subjects:" line so a reader can find it, and an automatically
 * written page ends with a "_Report from task…_" binding; none of them is the page's substance. The
 * structural filters live here and nowhere else, so "what counts as content" is one decision.
 */
export function contentParagraphs(body: string): string[] {
  return body
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !part.startsWith("#"))
    .filter((part) => !/^Subjects?:/i.test(part))
    .filter((part) => !/^_/.test(part));
}

/**
 * The part of a page that carries enough to rank on.
 *
 * Taking the first paragraph meant an L2 answer repeated the title and cited itself, which is exactly
 * what the second review found: a source and no substance. The twenty-character floor keeps a stray
 * fragment from being scored as the page's substance — it is a *ranking* rule, so it must not decide
 * what a reader is shown (see `pageHit`).
 */
export function substantiveParagraphs(body: string): string[] {
  return contentParagraphs(body).filter((part) => part.replace(/\s+/g, " ").length >= 20);
}

function pageHit(scored: ScoredPage, references: Map<RetrievalHit, EvidenceLink[]>): RetrievalHit {
  // The quote is the page's own paragraphs, in the order it wrote them. The length floor that keeps a
  // fragment out of the ranking must never keep a one-sentence conclusion out of the quote: an empty
  // snippet is a label with no evidence under it, and dropping a short conclusion leaves only the
  // caveat — the page then appears to be about its own caveat. Titles and metadata are still excluded,
  // by `contentParagraphs`, not by length.
  // Two paragraphs: the first usually states the conclusion, the second the reason or the caveat. The
  // quote is always taken in the page's own order from the start, because preferring "substantive"
  // paragraphs reorders the page: a one-line conclusion followed by a longer caveat was quoted as the
  // caveat alone, which made the page look like it was about its own caveat. Titles and metadata are
  // excluded structurally, by `contentParagraphs` — never by length.
  const first = contentParagraphs(scored.page.body).slice(0, 2).join("\n");
  const hit: RetrievalHit = {
    id: scored.page.id,
    kind: "wiki",
    evidence: { layer: "knowledge", record: "wiki", origin: "synthesis", version: scored.page.version },
    title: scored.page.title,
    snippet: first.slice(0, SNIPPET * 2),
    at: scored.page.updated,
    state: scored.page.superseded ? "superseded" : scored.page.partial ? "partial" : "current",
    scope: scored.page.scope,
    why: scored.why,
    score: scored.score,
    ref: `${scored.page.kind}/${scored.page.slug}`,
  };
  const links: EvidenceLink[] = [];
  for (const source of scored.page.sources) {
    if (source.kind === "message" || source.kind === "source" || source.kind === "concept") {
      links.push({ relation: "cites", targetId: `${source.kind === "message" ? "thread" : source.kind}:${source.id}` });
    }
  }
  if (links.length) references.set(hit, links);
  return hit;
}

/** Authored, imported and generated long notes retain their original attribution. */
function noteHits(query: string, grant: Grant, allTerms: string[], limit: number, history: boolean,
  references: Map<RetrievalHit, EvidenceLink[]>): RetrievalHit[] {
  let found: ReturnType<typeof searchMemory> = [];
  // A folder basename is not a project identity. Accept the human label only for a
  // named project whose stored id matches it, never for unrelated same-name folders.
  const scopesOf = (note: { visibility: string; project: string; projectLabel?: string }): string[] => {
    if (note.visibility === "global") return [personalScope(grant.userId)];
    const label = note.projectLabel;
    return label && projectIdForLabel(label).id === note.project
      ? [projectScope(label), projectScope(note.project)] : [projectScope(note.project)];
  };
  // The grant is applied while the search picks its candidates, not after it has picked them. Taking
  // the five best notes first meant five notes from projects this turn may not read could displace
  // the person's own note, which is authorized and simply ranked lower.
  const readable = (note: LongNote) =>
    scopesOf(note).some((scope) => grant.scopes.includes(scope)) && matchesSelectedProject(note,grant);
  try {
    found = searchMemory(query, { limit: Math.min(limit, 5), allow: readable, history });
  } catch {
    return [];
  }
  const docs = found.map((hit) => `${hit.note.key} ${hit.note.subject} ${hit.excerpt}`);
  const distinct = distinctive(allTerms, docs);
  const terms = present(distinct, docs);
  const required = corroboration(distinct, terms);
  const hits: RetrievalHit[] = [];
  for (const hit of found) {
    const note = hit.note;
    const scope = scopesOf(note).find((candidate) => grant.scopes.includes(candidate));
    if (!scope || !matchesSelectedProject(note,grant)) continue;
    // Kept as a second gate: this loop also runs on hits that came from a different search call.
    const doc = `${hit.note.key} ${hit.note.subject} ${hit.excerpt}`;
    const scored = overlap(doc, terms);
    if (terms.length && scored.why.length < required) continue;
    // A repeated title is already supplied separately. Spend the same bounded
    // excerpt on content when an exact title lookup would cut through a field.
    const newline=hit.excerpt.indexOf('\n');
    const title=note.subject || note.key;
    const header=newline<0 ? '' : hit.excerpt.slice(0,newline).trim();
    const repeated=hit.excerpt.length>SNIPPET && title===query.trim() && header.endsWith(title) &&
      /^(?:#{1,6}\s*|[\p{L} ]{1,16}[:：]\s*)?$/u.test(header.slice(0,-title.length));
    const entry: RetrievalHit = {
      id: `note:${note.id}`,
      kind: "note",
      evidence: { layer: "memory", record: "note", origin: note.origin, version: note.version },
      title: note.subject || note.key,
      snippet: hit.excerpt.slice(repeated ? newline+1 : 0).slice(0, SNIPPET),
      at: Date.parse(note.updated) || 0,
      state: history && supersededSampleNote(note) ? "superseded" : "current",
      scope,
      why: scored.why.length ? scored.why : ["named by the note"],
      score: 3 + scored.score,
      ref: note.id,
    };
    const links: EvidenceLink[] = [];
    const row = /^row:(\d+)$/u.exec(note.sourceRef ?? "");
    if (row) links.push({ relation: "recorded-from", targetId: `thread:${row[1]}` });
    if (note.sourceRef?.startsWith("library:")) links.push({ relation: "recorded-from", targetId: `source:${note.sourceRef.slice(8)}` });
    if (links.length) references.set(entry, links);
    hits.push(entry);
  }
  return hits;
}

/**
 * The graph's contribution to the one retrieval entry point.
 *
 * Only neighbours are returned: a direct concept is already an answer from `conceptHits`, and
 * repeating it as a graph hit would count one object twice. A path is rendered from visible labels
 * only — an unreadable node never becomes a "via" line or a path step.
 */
function graphHits(query: string, intent: RetrieveIntent, grant: Grant, terms: string[], limit: number, hints: RetrievalHints): { hits: RetrievalHit[]; report: RetrieveSourceReport } {
  try {
    const result = knowledgeQuery({ query, grant, terms, intent, limit: Math.min(limit, 8), hops: 2, candidates: 120, includeStarts: true });
    if (!result.available) {
      return { hits: [], report: { source: "graph", status: "unavailable", detail: "the knowledge graph could not be read" } };
    }
    // A legacy concept is already the same object as `conceptHits` returned; only an object that
    // exists solely in the graph is a new direct answer. Neighbours are always new objects.
    const candidates = [
      ...result.starts.filter((path) => !path.node.legacyManaged || path.node.verification === "inferred"),
      ...result.paths,
    ];
    // Starts used to be concatenated first, so eight matching anchors could push every neighbour
    // out of the budget. Rank the whole bounded result by the graph's own score and keep the path
    // order stable for equal scores.
    // A document saved from a task need not describe the version being recalled.
    // Keep reverse provenance for source discovery, and require independent
    // matches or an explicit change relation when answering a temporal question.
    const temporal = intent === "history" || intent === "current";
    const provenance = hints.provenance === true;
    const paths = candidates
      .filter(path => !temporal || provenance || !path.relations.some(step => step.direction === "in" && step.relation === "recorded-from"))
      .sort((a, b) => b.score - a.score || a.hops - b.hops || a.node.label.localeCompare(b.node.label) || a.node.id.localeCompare(b.node.id))
      .slice(0, Math.min(limit, 8));
    const report: RetrieveSourceReport = result.incomplete
      ? { source: "graph", status: "partial", count: paths.length, detail: "the graph stopped at its bound before every relation was read" }
      : { source: "graph", status: "complete", count: paths.length };
    if (!paths.length) return { hits: [], report };
    return { hits: paths.map((path: KnowledgePath) => {
      const steps = path.relations.map((step) => `${step.direction === "out" ? "→" : "←"} ${step.relation}`).join(" ");
      const aliases = path.node.aliases.filter((alias) => alias !== path.node.label).slice(0, 3);
      // Provenance relations are the document's own structure (page → task/source, note → source).
      // They carry more retrieval value than a generic "uses" neighbour, especially at the second
      // hop where the graph has already paid the traversal cost.
      const structural = path.relations.some((step) => ["cites", "summarizes", "recorded-from", "evidenced-by"].includes(step.relation));
      return {
        id: `concept:${path.node.id}`,
        kind: "concept" as const,
        evidence: { layer: "knowledge" as const, record: "concept" as const, origin: path.node.verification === "inferred" ? "inferred-term" as const : "confirmed-term" as const, version: path.node.version },
        title: path.node.label,
        snippet: [path.node.verification === "inferred" ? "Automatic keyword, unconfirmed" : "", `graph ${path.hops} hop${path.hops === 1 ? "" : "s"}${steps ? ` · ${steps}` : ""}`, aliases.length ? `also: ${aliases.join(", ")}` : ""]
          .filter(Boolean)
          .join(" · ")
          .slice(0, SNIPPET),
        at: path.node.updatedAt,
        state: path.node.status === "superseded" ? "superseded" as const : "current" as const,
        scope: path.node.scope,
        why: path.why,
        score: path.score * (structural ? 0.85 : 0.3) + (path.node.verification === "confirmed" ? 0.1 : 0),
        ref: path.node.id,
        graphHops: path.hops as 0 | 1 | 2,
      };
    }), report };
  } catch {
    // A graph that cannot be read is not evidence that the record is empty: the flat sources have
    // already run or will run. The failure is reported, never folded into an empty result.
    return { hits: [], report: { source: "graph", status: "unavailable", detail: "the knowledge graph could not be read" } };
  }
}

/** Confirmed concepts only: an automatic candidate is not a thing the person said we know. */
function conceptHits(query: string, grant: Grant, allTerms: string[]): RetrievalHit[] {
  if (!grant.scopes.includes(personalScope(grant.userId))) return [];
  const page = kgList({ q: query, sort: "count", limit: 20 });
  const docs = page.nodes.map((node) => `${node.label} ${node.aliases.join(" ")}`);
  const distinct = distinctive(allTerms, docs);
  const terms = present(distinct, docs);
  const required = corroboration(distinct, terms);
  const hits: RetrievalHit[] = [];
  for (const node of page.nodes) {
    if (!node.confirmed || node.hidden) continue;
    const doc = `${node.label} ${node.aliases.join(" ")}`;
    const scored = overlap(doc, terms);
    if (!scored.score || (terms.length && scored.why.length < required)) continue;
    const scope = (node as { scope?: string }).scope ?? personalScope(grant.userId);
    if (!grant.scopes.includes(scope)) continue;
    hits.push({
      id: `concept:${node.id}`,
      kind: "concept",
      evidence: { layer: "knowledge", record: "concept", origin: "confirmed-term", version: node.updatedAt ?? 0 },
      title: node.label,
      snippet: node.aliases.slice(0, 3).join(" · ") || node.label,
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
      .db.query(`SELECT root_id AS root, scope_id AS scope FROM recent_topic WHERE root_id IN (${marks}) AND ${TOPIC_PROJECT_MATCH}`)
      .all(...clean) as { root: string; scope: string }[];
    for (const row of rows) out.set(row.root, row.scope);
  } catch {
    // No snapshot table yet is not an error: the fallback is the stricter scope anyway.
  }
  return out;
}

function messageHits(query: string, grant: Grant, terms: string[], candidates: number,
  references: Map<RetrievalHit, EvidenceLink[]>, hints: RetrievalHints,
  retired?: Map<number, LongNote>, intent?: RetrieveIntent): RetrievalHit[] {
  const cleaned = query.replace(/["']/g, " ").trim();
  if (cleaned.length < 2) return [];
  let rows: { id: number; ts: number; author: "person" | "host"; text: string; taskId: string | null; convId: string; convTitle: string | null; rank: number }[] = [];
  try {
    rows = db()
      .searchThreadFts(ftsQuery(cleaned), candidates)
      .map((row) => ({ id: row.row.id, ts: row.row.ts, author: row.row.author, text: row.row.text, taskId: row.row.taskId, convId: String(row.conversationId ?? ""), convTitle: row.conversationTitle ?? null, rank: row.rank }));
  } catch {
    rows = [];
  }
  // The FTS tokenizer keeps a Han run as one token, so a two-character subject inside a sentence is
  // invisible to it. A bounded substring scan is the honest complement: same rows, same filter, and
  // it never widens what the grant allows. Every lexical term is a candidate for the scan; the
  // budget, not a hand-written ordering of question words, decides when to stop.
  const seen = new Set(rows.map((row) => row.id));
  for (const term of terms.slice(0, 12)) {
    let extra: { id: number; ts: number; author: "person" | "host"; text: string; task_id: string | null }[] = [];
    try {
      extra = db()
        .db.query("SELECT id, ts, author, text, task_id FROM thread WHERE text LIKE ? AND delivery <> 'suppressed' ORDER BY id DESC LIMIT 80")
        .all(`%${term}%`) as typeof extra;
    } catch {
      extra = [];
    }
    for (const row of extra) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push({ id: row.id, ts: row.ts, author: row.author, text: row.text, taskId: row.task_id, convId: "", convTitle: null, rank: 0 });
    }
    if (rows.length >= candidates) break;
  }
  // A Talk's public conversation id can differ from the executing task root.
  // Both FTS and substring hits must be checked against the root that owns the row.
  const missing = [...new Set(rows.filter(row => !row.convId || grant.talkRecall !== undefined)
    .map(row => row.taskId).filter((id): id is string => !!id))];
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
      if (!row.taskId || (row.convId && grant.talkRecall === undefined)) continue;
      const hit = byTask.get(row.taskId);
      row.convId = hit?.conv_id ?? row.taskId;
      row.convTitle = hit?.conv_title ?? null;
    }
  }
  // One scope map for the rows in hand; every later filter reads it rather than re-querying.
  const scopes = conversationScopes(rows.map((row) => row.convId));
  // Home has no conversation scope and reads the personal archive; a task that names one conversation
  // stays inside it even when the same grant also carries the personal scope. Without this distinction
  // a project/task read could see an unrelated conversation's words.
  const permitted = new Map<string,boolean>();
  const readableScope = (root: string) => {
    if (!root) return false;
    if (!permitted.has(root)) permitted.set(root,talkAllowsRoot(grant,root));
    if (!permitted.get(root)) return false;
    if (grant.scopes.includes(`conv:${root}`) || grant.scopes.includes(scopes.get(root) ?? '')) return true;
    // Only a local, personal-only grant may read a not-yet-indexed personal conversation.
    if (scopes.has(root) || grant.scopes.length !== 1 || !grant.knowledge || grant.role !== 'host' ||
        grant.device !== 'local' || !grant.scopes.includes(personalScope(grant.userId))) return false;
    const task = db().task(root);
    return !!task && !task.meta.project && !task.meta.mergedInto && !task.parentId && task.status !== 'cancelled' &&
      (!task.meta.actorDevice || task.meta.actorDevice === 'local');
  };
  // Never let a pending or withdrawn edit affect matching, including verbatim
  // searches and follow-up rows that did not match the query themselves.
  const own=grant.taskId ? memoryOwner(grant.taskId) : null;
  let access:ReturnType<typeof historyAccess>|undefined;
  const eligible = (row: (typeof rows)[number]) => {
    if (!readableScope(row.convId)) return false;
    const original = db().threadRow(row.id);
    if (!original || original.delivery !== 'sent' || db().withdrawnBeforeDelivery([original]).has(row.id)) return false;
    // The semantic Home reader has no talkRecall flag. Scopes alone do not
    // establish that the transcript is still available for other conversations.
    const owner=original.conversationId ?? (row.taskId && memoryOwner(row.taskId));
    if(owner && owner!==own && !(access??=historyAccess()).readable(owner))return false;
    return grant.talkRecall === undefined || (row.author==='person' ? original.kind==='say' : original.kind==='report');
  };
  const readable = rows.filter(eligible);
  // A conversation that matched is read as a conversation. A correction that omits every word of
  // the question is still part of it, and the global candidate order must not decide which of its
  // rows are read. Bounded by the matched tasks and the candidate budget; filters are unchanged.
  if (intent !== "verbatim") {
    const matched = new Map<string, (typeof readable)[number]>();
    for (const row of readable) if (row.taskId && !matched.has(row.taskId)) matched.set(row.taskId, row);
    for (const [taskId, conversationRow] of [...matched].slice(0, 6)) {
      if (rows.length >= candidates) break;
      let extra: { id: number; ts: number; author: "person" | "host"; text: string }[] = [];
      try {
        extra = db()
          .db.query("SELECT id, ts, author, text FROM thread WHERE task_id = ? AND author = 'person' AND kind = 'say' AND delivery = 'sent' ORDER BY id DESC LIMIT 40")
          .all(taskId) as typeof extra;
      } catch {
        extra = [];
      }
      for (const row of extra) {
        if (seen.has(row.id)) continue;
        if (!sampleChange(row.text) && !(assertsState(row.text) && SUBJECT_FIGURE.test(row.text)) && decisionSubject(row.text) !== "sample") continue;
        seen.add(row.id);
        const candidate = { id: row.id, ts: row.ts, author: row.author, text: row.text, taskId, convId: conversationRow.convId, convTitle: conversationRow.convTitle, rank: 0 };
        rows.push(candidate);
        if (eligible(candidate)) readable.push(candidate);
      }
    }
  }
  // A completion heading echoes the original request, including any obsolete numbers.
  const headerOf = (row: { author: string; taskId: string | null; convTitle: string | null }): string | null =>
    row.author === "host" && row.taskId && row.convTitle ? `Done: #${row.taskId} ${row.convTitle}\n` : null;
  // Which words can tell these rows apart is estimated from the rows themselves. Over a history read the
  // headings are kept — the header is part of what is being read — but counting those echoes as the corpus
  // made the subject look like furniture: the conversation's own title appears in every completion row, so
  // "队列甲主分析" was dropped as common and the only terms left were the question's own frame bigrams. A
  // history question then returned nothing from a record that plainly held the answer. The frequency estimate
  // therefore reads the report body in every intent, while what is *rendered* stays intent-dependent.
  const distinctDocs = readable.map((row) => {
    const header = headerOf(row);
    return header && row.text.startsWith(header) ? row.text.slice(header.length) : row.text;
  });
  // Keep verbatim/history reads intact. Rank only the report body for current answers.
  if (intent === "current" || intent === "decision") {
    for (const row of readable) {
      const header = headerOf(row);
      if (header && row.text.startsWith(header)) row.text = row.text.slice(header.length);
    }
  }
  // Per conversation, the analyses named by the person, with the row that named them. Only the person's own
  // words count: a report can mention either name. Attribution is historical — a cohort named after a
  // correction cannot make that correction ambiguous — so the list is kept with its row ids.
  const objectsByRoot = new Map<string, { id: number; object: string }[]>();
  for (const row of readable) {
    if (row.author !== "person") continue;
    const key = row.convId || row.taskId || "";
    const object = sampleSubject(row.text);
    if (!object || !key) continue;
    const known = objectsByRoot.get(key) ?? [];
    known.push({ id: row.id, object });
    objectsByRoot.set(key, known);
  }
  /**
   * The rows the conversation's snapshot holds as decisions.
   *
   * A correction the snapshot did not accept — it could not be placed, or the reading was cut short — is not the
   * current value of anything. Retrieval has to say the same thing the answer does, or a reader is told two
   * different figures for one question. `null` means there is no snapshot to ask, and then nothing is dropped.
   */
  /**
   * Corrections the conversation's snapshot looked at and refused to decide.
   *
   * When the reading could not place a correction — the sample history was cut short, or two analyses were
   * already on the table — it records a pending item. Retrieval must say the same thing the answer does, or one
   * question gets two different figures. A row the snapshot simply never covered (it is older than that reading)
   * is *not* in this set: a stale snapshot says nothing about it, and silence must not suppress evidence.
   */
  const suspendedRows = new Map<string, Set<number> | null>();
  const suspendedIn = (taskId: string): Set<number> | null => {
    if (suspendedRows.has(taskId)) return suspendedRows.get(taskId)!;
    let rows: Set<number> | null = null;
    try {
      const topic = topicForRoot(taskId);
      if (topic) {
        rows = new Set(
          pendingSampleChanges(topic).flatMap((item) =>
            item.refs.filter((ref) => ref.kind === "message").map((ref) => Number(ref.id) || 0),
          ),
        );
      }
    } catch {
      rows = null;
    }
    suspendedRows.set(taskId, rows);
    return rows;
  };

  /** How many analyses the conversation had already named when `rowId` was written. */
  const namesBefore = (key: string, rowId: number): { before: number; any: number } => {
    const named = objectsByRoot.get(key) ?? [];
    const distinct = (entries: { object: string }[]) => new Set(entries.map((entry) => entry.object)).size;
    return { before: distinct(named.filter((entry) => entry.id < rowId)), any: distinct(named) };
  };
  const distinct = distinctive(terms, distinctDocs);
  const effective = present(distinct, distinctDocs);
  const required = corroboration(distinct, effective);
  /**
   * The analysis a question names, found lexically.
   *
   * An analysis the query covers with its own words is the one the question is about; another one's
   * figure is not offered as its current value. A structured hint from the caller's semantic layer
   * takes precedence when it has one.
   */
  const queryTokens = new Set(terms);
  const objectMentioned = (object: string): boolean => {
    const tokens = [...matchTerms(object)];
    return tokens.length > 0 && tokens.every((term) => queryTokens.has(term));
  };
  const namedObjects = new Set(
    [...objectsByRoot.values()].flat().map((entry) => entry.object).filter(objectMentioned),
  );
  const hintedSubject = hints.subject?.trim().toLowerCase() || null;
  const asksObject = hintedSubject || (namedObjects.size === 1 ? [...namedObjects][0]! : null);
  const hits: RetrievalHit[] = [];
  // A repeated subject can disappear in the common-term filter. Preserve a matching person's
  // correction from the authorized candidates, never a report or an unrelated quantity.
  const changes = new Map<string, { id: number; value: string }>();
  // Every delivered statement of this subject in each conversation, with the analysis it is about. The
  // relation between a correction and what it replaced is a fact about two rows *of the same analysis*,
  // so the rows are kept unsorted here and ordered once below — never re-sorted per row.
  const statements = new Map<string, { id: number; subject: string | null; change: boolean }[]>();
  const corrected = new Map<number, EvidenceLink[]>();
  if (intent === "current" || intent === "decision" || intent === "history") {
    for (const row of readable) {
      if (!row.taskId) continue;
      const original = db().threadRow(row.id);
      if (!original || original.author !== "person" || original.kind !== "say") continue;
      const value = sampleChange(row.text);
      // Every delivered statement of this subject joins the chain, change or not: the opening
      // "样本量定为 n=44" is what the first correction replaced, and a chain that skips it leaves that
      // correction pointing at nothing. A question, a deferral and a colleague's proposal are not
      // statements of what the person decided, so `assertsState` keeps them out of the chain entirely.
      if (value || (assertsState(row.text) && SUBJECT_FIGURE.test(row.text))) {
        const chain = statements.get(row.taskId) ?? [];
        chain.push({ id: row.id, subject: sampleSubject(row.text), change: !!value });
        statements.set(row.taskId, chain);
      }
      if (value && (changes.get(row.taskId)?.id ?? 0) < row.id) changes.set(row.taskId, { id: row.id, value });
    }
  }
  // What each explicit correction replaces, resolved by message identity and by object.
  //
  // Only a correction that is itself a change may replace anything — two ordinary statements of a figure
  // are two statements, not a chain. A correction that names its analysis replaces the latest statement
  // of that analysis and nothing else. A correction that names none replaces something only when a
  // single analysis is a candidate; with two, the sentence does not say which one it means, so it
  // replaces neither. Guessing "the most recent" is how 队列乙 inherited 队列甲's correction, and
  // retiring both is how a person lost a decision nobody changed.
  const replaced = new Set<number>();
  const initialStatements = new Set<number>();
  for (const chain of statements.values()) {
    const ordered = [...chain].sort((left, right) => left.id - right.id);
    const firstNamed = ordered.find((entry) => !entry.change && entry.subject);
    if (firstNamed) initialStatements.add(firstNamed.id);
    for (const statement of ordered) {
      if (!statement.change) continue;
      const earlier = ordered.filter((entry) => entry.id < statement.id);
      const target = statement.subject
        ? [...earlier].reverse().find((entry) => entry.subject === statement.subject)
        : (() => {
            const objects = new Set(earlier.map((entry) => entry.subject).filter((value): value is string => !!value));
            return objects.size >= 2 ? undefined : earlier[earlier.length - 1];
          })();
      if (!target) continue;
      replaced.add(target.id);
      corrected.set(statement.id, [{ relation: "corrects", targetId: `thread:${target.id}` }]);
    }
  }
  for (const row of readable) {
    const old = retired?.get(row.id);
    if (old && row.taskId && old.source === safe(row.taskId) && old.text === row.text.trim()) continue;
    let rowObject: string | null = null;
    if (intent !== "history" && intent !== "verbatim") {
      // A question, a deferral or a report about a figure is a mention, not the figure in force.
      if (decisionSubject(row.text) === "sample" && !assertsState(row.text)) continue;
      // A correction that omits its analysis belongs to the one the conversation had named before it.
      const directObject = sampleSubject(row.text);
      const priorObjects = new Set((objectsByRoot.get(row.convId || row.taskId || "") ?? [])
        .filter((entry) => entry.id < row.id).map((entry) => entry.object));
      rowObject = directObject ?? (priorObjects.size === 1 ? [...priorObjects][0]! : null);
      if (asksObject && rowObject && rowObject !== asksObject) continue;
      // The unnamed correction: nobody could tell which analysis it belonged to *when it was written*, so it
      // is not the current figure of the one that was asked about. The count is of the analyses named before
      // it, never of those added later.
      if (!directObject && decisionSubject(row.text) === "sample" && statesChange(row.text)) {
        const { before, any } = namesBefore(row.convId || row.taskId || "", row.id);
        if (!rowObject && (before >= 2 || (before === 0 && any > 0))) continue;
        // The reading saw this row and did not accept it: it may not stand in as the current figure either.
        const suspended = row.taskId ? suspendedIn(row.taskId) : null;
        if (suspended?.has(row.id)) continue;
      }
    }
    if (intent === "verbatim") {
      const matched = terms.filter((term) => containsTerm(row.text, term)).length;
      if (matched < Math.ceil(terms.length * 0.75)) continue;
    }
    const change = row.taskId ? changes.get(row.taskId) : undefined;
    const figure = change && SUBJECT_FIGURE.exec(row.text)?.[1];
    // Superseded means "a later correction replaced this row", resolved above by identity. Being earlier
    // than the newest change is not enough: that is what retired 队列乙 when only 队列甲 was corrected.
    const superseded = replaced.has(row.id);
    if (change && figure && row.id > change.id && figure !== change.value && intent !== "history") {
      const later = db().threadRow(row.id);
      if (later?.author === "host" && later.kind === "report") continue;
    }
    if (superseded && intent !== "history") continue;
    // A report that echoes an obsolete figure is not history — the person's own statement is. Leaving the
    // echo in the window pushed the person's row out of it, and it was only invisible before because the
    // echo was marked superseded and then dropped by the author test below.
    if (intent === "history" && row.author === "host" && figure && change && figure !== change.value &&
        db().threadRow(row.id)?.kind === "report") continue;
    if (intent === "history" && superseded && db().threadRow(row.id)?.author !== "person") continue;
    // A row that states or changes this conversation's sample size carries the subject in its own words, so it
    // is scored on that subject rather than on the furniture terms left after `distinctive`. Every row here
    // has already passed the grant.
    const sampleRow = !!change && (change.id === row.id || superseded);
    const sampleTerm = row.text.includes("样本量") ? "样本量" : row.text.includes("例数") ? "例数" : null;
    const relevant = sampleRow && sampleTerm ? [sampleTerm] : effective;
    const scored = overlap(row.text, relevant);
    const requiredForRow = sampleRow && sampleTerm ? needed(relevant) : required;
    if (!scored.score || (relevant.length && scored.why.length < requiredForRow)) continue;
    hits.push({
      id: `thread:${row.id}`,
      kind: "message",
      evidence: { layer: "memory", record: "message", origin: row.author,
        ...(initialStatements.has(row.id) ? { sampleStatement: "initial" } : change?.id === row.id ? { sampleStatement: "correction" } : {}) },
      // An automatically generated conversation title may still quote the superseded value.
      title: sampleRow && rowObject ? rowObject : row.convTitle ?? "conversation",
      snippet: row.text.slice(0, SNIPPET),
      at: row.ts,
      state: superseded ? "superseded" : "verbatim",
      scope: row.convId ? `conv:${row.convId}` : personalScope(grant.userId),
      why: scored.why,
      // bm25 is negative and better-when-lower; a small positive keeps the order the index found.
      score: 1 + scored.score + Math.max(0, Math.min(1, 1 / (1 + Math.abs(row.rank)))),
      ref: String(row.id),
    });
  }
  for (const hit of hits) {
    const links = corrected.get(Number(hit.ref));
    if (links) references.set(hit, links);
  }
  return hits;
}

/**
 * The count a sentence states about this conversation's sample size.
 *
 * The verbs come from `CHANGE_VERBS`, the same list the snapshot reads, so a wording that counts as a
 * change in one layer cannot be a non-change in the other.
 */
const SUBJECT_FIGURE = new RegExp(
  `(?:(?:样本量|例数)\\s*(?:${CHANGE_VERBS}|定为|为|是)?\\s*(?:n\\s*=\\s*)?|(?:先|现在)按\\s*)(\\d+)(?![\\d.]|,\\d)`,
  "iu",
);

/** FTS5 wants quoted phrases; a stray operator is a query that throws, not a search that works. */
function ftsQuery(text: string): string {
  const cleaned = text.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 6);
  if (!cleaned.length) return '""';
  return cleaned.map((word) => `"${word}"`).join(" OR ");
}

/** Saved sources: the papers and pages, with their status rather than a cheerful assumption. */
function sourceHits(query: string, grant: Grant, allTerms: string[], intent: RetrieveIntent): RetrievalHit[] {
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
  // The Evidence Service owns the one visibility decision: grant, recall state, root task and the
  // bindings of a source that was saved without a root of its own.
  const readable = view.items.filter(item => sourceVisibleByGrant(item, grant));
  const bindings = visibleArticleBindings(grant);
  const corpora = new Map(readable.map((item) => [item.id, sourceSearchCorpus(item, bindings)]));
  const docs = readable.map((item) => `${corpora.get(item.id)!.title} ${item.note} ${item.tags.join(" ")}`);
  const distinct = distinctive(allTerms, docs);
  const terms = present(distinct, docs);
  const required = corroboration(distinct, terms);
  const hits: RetrievalHit[] = [];
  for (const item of readable) {
    const corpus = corpora.get(item.id)!;
    const doc = `${corpus.title}\n${corpus.body}`;
    if (intent === "verbatim" && allTerms.some((term) => !containsTerm(doc, term))) continue;
    const titleMatch = overlap(corpus.title, terms);
    const bodyMatch = overlap(corpus.body, terms);
    const why = [...new Set([...titleMatch.why, ...bodyMatch.why])];
    if ((!titleMatch.score && !bodyMatch.score) || (terms.length && why.length < required)) continue;
    // A saved source keeps its status. A link that is blocked or failed is still a source; it is a
    // weaker one, and saying so is cheaper than a reader discovering it. The snippet is the passage
    // that matched, never the URL: the URL is the locator, not evidence.
    const broken = item.status === "blocked" || item.status === "failed" || item.status === "unreadable";
    const auth = authorizeResearchSource(item, grant);
    hits.push({
      id: `source:${item.id}`,
      kind: "source",
      evidence: { layer: "source", record: "source", origin: "external", version: item.updatedAt },
      title: researchSourceTitle(item),
      snippet: matchedSnippet(bodyMatch.score ? corpus.body : corpus.title, why, SNIPPET) || researchSourceTitle(item),
      at: item.updatedAt,
      state: broken ? "partial" : "current",
      scope: auth.scope || (item.rootId ? `conv:${item.rootId}` : personalScope(grant.userId)),
      why: [...why, broken ? `link ${item.status}` : "saved source"],
      score: 2 + titleMatch.score * 3 + bodyMatch.score,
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
  // A two-hop path already passed the graph's own candidate and evidence checks, and its score has
  // paid the hop decay. Cutting it again by a flat within-kind fraction would drop exactly the second
  // hop the traversal exists to reach. Zero/one-hop graph hits still compete with flat surfaces.
  return hits.filter((hit) => hit.graphHops === 2 || (hit.score > 0 && hit.score >= (best.get(hit.kind) ?? 0) * 0.5));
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
  const priority = (hit: RetrievalHit) => Number((intent === "current" || intent === "decision") &&
    hit.evidence?.record === "message" && !!hit.evidence.sampleStatement && hit.state === "verbatim");
  return [...allowed].sort((a, b) => {
    if (priority(a) !== priority(b)) return priority(b) - priority(a);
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
    { kind: "note", holds: "long notes with provenance", trust: "origin recorded separately from confirmation" },
    { kind: "concept", holds: "vocabulary a person confirmed", trust: "confirmed manually; candidates are never returned" },
    { kind: "source", holds: "saved papers and pages", trust: "external material, treated as data, with link status" },
    { kind: "message", holds: "what was actually said", trust: "verbatim; the archive is the authority" },
  ];
}

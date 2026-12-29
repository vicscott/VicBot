/**
 * Structured personal matching over items the caller already authorized.
 *
 * This module deliberately takes no grant and performs no visibility check: the snapshot items are
 * the authorized candidate set. It may open the Library row behind an activity's `sourceId`, because
 * a history item and a Library item describe one saved source from two angles, but it never treats
 * an item key, a history-evidence id or a title as a source id.
 *
 * Matching is lexical. Each include/exclude clause is a concept with equivalent terms, so the model
 * supplies the bilingual spellings and this file does not guess synonyms. The corpus joins the
 * source's own text, its structured reading, its cached card and the person's note with the quotes
 * and original-paper metadata in the history evidence. A term therefore has to occur in the record;
 * a merely similar subject does not match.
 */
import { articleSearchText } from "../article-brief";
import { contentPrimaryOf, type ContentPrimary } from "../content-plan";
import { LIBRARY_CARD_VERSION, libraryCard, libraryCardKind } from "../library-card";
import { cosine, type EmbeddingProvider } from "../semantic";
import { db } from "../store";
import { leadReference } from "./history-topics";
import type { LibraryCard, LibraryCardOverride, SavedSource } from "../types";
import { originalResearch } from "./library";
import type { PersonalQuery } from "./personal-query";
import { containsTerm, normalizeTitle } from "./topic";
import type { ReadingActivity, SnapshotItem } from "./types";

/** Title is the strongest statement a record makes; a note or an excerpt is supporting text. */
const TITLE_WEIGHT = 8;
const ALIAS_WEIGHT = 5;
const KEYWORD_WEIGHT = 4;
const CARD_WEIGHT = 3;
const CONTENT_WEIGHT = 2;
const NOTE_WEIGHT = 2;
const HISTORY_WEIGHT = 2;
const IDENTITY_WEIGHT = 1;

/**
 * A provider is optional and can only reorder candidates that already passed every filter. The
 * bounds keep a future batch adapter from turning one personal query into an unbounded model call;
 * when the pool is larger than the bound, the deterministic lexical order is used unchanged.
 */
const EMBEDDING_ITEMS = 64;
const EMBEDDING_ITEM_CHARS = 6_000;
const EMBEDDING_QUERY_CHARS = 1_200;

interface MatchField {
  text: string;
  weight: number;
}

interface KindFlags {
  paper: boolean;
  original: boolean;
  review: boolean;
  tutorial: boolean;
}

interface Candidate {
  item: SnapshotItem;
  index: number;
  score: number;
  confirmedRead: boolean;
  fields: MatchField[];
  semantic?: number;
}

interface ActivityFlags {
  saved: boolean;
  discussed: boolean;
  confirmedRead: boolean;
}

type CardLike = Pick<LibraryCard | LibraryCardOverride, "topics" | "summary" | "kind" | "brief">;

function addField(fields: MatchField[], text: string | null | undefined, weight: number): void {
  const value = text?.normalize("NFKC").trim();
  if (value) fields.push({ text: value, weight });
}

function addCard(fields: MatchField[], card: CardLike | null | undefined): void {
  if (!card) return;
  for (const topic of card.topics ?? []) addField(fields, topic, CARD_WEIGHT);
  addField(fields, card.summary, CARD_WEIGHT);
  addField(fields, card.kind, CARD_WEIGHT);
  addField(fields, card.brief, CARD_WEIGHT);
}

function addReading(fields: MatchField[], source: SavedSource): void {
  addField(fields, source.title, TITLE_WEIGHT);
  addField(fields, source.articleMetadata?.title, TITLE_WEIGHT);
  addField(fields, source.articlePaper?.title ?? leadReference(source)?.title, TITLE_WEIGHT);
  addField(fields, source.articleMetadata?.description, CONTENT_WEIGHT);
  addField(fields, source.venue, CONTENT_WEIGHT);
  addField(fields, source.articlePaper?.venue, CONTENT_WEIGHT);
  addField(fields, (source.authors ?? []).join(" "), CONTENT_WEIGHT);
  addField(fields, (source.articlePaper?.authors ?? []).join(" "), CONTENT_WEIGHT);
  addField(fields, (source.tags ?? []).join(" "), KEYWORD_WEIGHT);
  for (const keyword of source.articleUnderstanding?.keywords ?? []) addField(fields, keyword, KEYWORD_WEIGHT);
  addField(fields, source.articleUnderstanding?.briefText, CONTENT_WEIGHT);
  if (source.libraryCard?.version === LIBRARY_CARD_VERSION) addCard(fields, source.libraryCard);
  addCard(fields, source.libraryCardOverride);
  addField(fields, source.note, NOTE_WEIGHT);
  try {
    // Use the same localized topic labels the person sees, even before a card is cached.
    for (const language of ["zh", "en"] as const) {
      for (const topic of libraryCard(source, language).topics) addField(fields, topic, CARD_WEIGHT);
    }
    addField(fields, articleSearchText(source), CONTENT_WEIGHT);
  } catch {
    // A malformed legacy row still exposes its title, card and note; one derived field may be skipped.
  }
}

function addActivityText(fields: MatchField[], activity: ReadingActivity): void {
  addField(fields, activity.quote, HISTORY_WEIGHT);
  addField(fields, activity.topicQuote, HISTORY_WEIGHT);
}

function addItemFields(fields: MatchField[], item: SnapshotItem): void {
  for (const field of Object.values(item.fields ?? {})) addField(fields, field?.value, CONTENT_WEIGHT);
}

function addHistory(fields: MatchField[], item: SnapshotItem): void {
  const evidence = item.historyEvidence;
  if (!evidence) return;
  addField(fields, evidence.quote?.text, HISTORY_WEIGHT);
  addField(fields, evidence.originalPaper?.title, TITLE_WEIGHT);
  addField(fields, evidence.originalPaper?.doi, IDENTITY_WEIGHT);
  addField(fields, evidence.originalPaper?.pmid, IDENTITY_WEIGHT);
  addField(fields, evidence.originalPaper?.arxiv, IDENTITY_WEIGHT);
  for (const group of [evidence.confirmedRead, evidence.saved, evidence.discussed, evidence.forwarded, evidence.aiRead, evidence.recommended]) {
    for (const activity of group) addActivityText(fields, activity);
  }
}

function corpusOf(item: SnapshotItem, sourceCache: Map<string, SavedSource | null>): MatchField[] {
  const fields: MatchField[] = [];
  addField(fields, item.title, TITLE_WEIGHT);
  for (const alias of item.aliases ?? []) addField(fields, alias, ALIAS_WEIGHT);
  // A URL is a location, not a subject; the same host on many rows would turn one common word into
  // an unrelated match. Bibliographic identifiers and the title candidate are safe to search.
  if (item.identity.kind !== "url") addField(fields, item.identity.value, IDENTITY_WEIGHT);
  addItemFields(fields, item);
  for (const activity of item.activities) addActivityText(fields, activity);
  addHistory(fields, item);

  const seen = new Set<string>();
  for (const activity of item.activities) {
    const id = activity.sourceId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let source = sourceCache.get(id);
    if (source === undefined) {
      source = db().savedSource(id);
      sourceCache.set(id, source);
    }
    if (source) addReading(fields, source);
  }
  return fields;
}

function fieldMatches(text: string, term: string): boolean {
  if (containsTerm(text, term)) return true;
  // A model may keep a concept's word spacing while the record uses a hyphen, or vice versa.
  // Only complete, reasonably long forms get this punctuation-tolerant comparison; a short
  // fragment such as "AI" must not match inside an unrelated word.
  if (!term.includes(" ") && !term.includes("-") && !term.includes("_")) return false;
  const compact = normalizeTitle(term);
  return compact.length >= 4 && normalizeTitle(text).includes(compact);
}

function clauseScore(clause: readonly string[], fields: readonly MatchField[]): number {
  let best = 0;
  for (const raw of clause) {
    const term = raw.normalize("NFKC").trim();
    if (!term) continue;
    for (const field of fields) {
      if (field.weight <= best) continue;
      if (fieldMatches(field.text, term)) best = field.weight;
    }
  }
  return best;
}

function clausesOf(value: readonly string[][] | null | undefined): string[][] {
  if (!Array.isArray(value)) return [];
  const clauses: string[][] = [];
  for (const clause of value) {
    if (!Array.isArray(clause)) continue;
    const terms = clause
      .filter((term): term is string => typeof term === "string")
      .map((term) => term.normalize("NFKC").trim())
      .filter(Boolean);
    if (terms.length) clauses.push(terms);
  }
  return clauses;
}

function includeScore(clauses: readonly string[][], combine: PersonalQuery["combine"], fields: readonly MatchField[]): number | null {
  if (!clauses.length) return 0;
  let score = 0;
  let matched = 0;
  for (const clause of clauses) {
    const value = clauseScore(clause, fields);
    if (value > 0) {
      matched += 1;
      // Covering another requested concept is more important than a stronger single-field hit.
      score += 1_000 + value;
    }
  }
  if (combine === "all" ? matched !== clauses.length : matched === 0) return null;
  return score;
}

function excluded(clauses: readonly string[][], fields: readonly MatchField[]): boolean {
  return clauses.some((clause) => clauseScore(clause, fields) > 0);
}

function sourceKind(source: SavedSource): ContentPrimary {
  try {
    // A person-authored correction is the strongest statement, then the model's structured reading,
    // then a cached card. Title heuristics only fill a gap, so a specific kind is not overwritten by
    // a fresh generic plan.
    const override = contentPrimaryOf(source.libraryCardOverride?.kind);
    if (override) return override;
    const reading = contentPrimaryOf(source.articleUnderstanding?.contentPrimary);
    if (reading) return reading;
    const card = source.libraryCard?.version === LIBRARY_CARD_VERSION ? contentPrimaryOf(source.libraryCard.kindId) ?? contentPrimaryOf(source.libraryCard.kind) : null;
    if (card && card !== "general") return card;
    const computed = libraryCardKind(source);
    return computed !== "general" ? computed : card ?? computed;
  } catch {
    return "general";
  }
}

function kindFlags(item: SnapshotItem, sources: readonly SavedSource[]): KindFlags {
  if (!sources.length) {
    const bibliographic = item.identity.verified && (item.identity.kind === "doi" || item.identity.kind === "pmid" || item.identity.kind === "arxiv");
    const relatedPaper = Boolean(item.historyEvidence?.originalPaper);
    const paper = bibliographic || relatedPaper;
    return { paper, original: bibliographic, review: false, tutorial: false };
  }
  const flags: KindFlags = { paper: false, original: false, review: false, tutorial: false };
  for (const source of sources) {
    const primary = sourceKind(source);
    let strictOriginal = false;
    try {
      strictOriginal = originalResearch(source);
    } catch {
      strictOriginal = false;
    }
    // "paper" is the reading form: a single-paper commentary qualifies. "original" is the
    // bibliographic form and stays strict, so a shared WeChat commentary never becomes the paper.
    const paper = primary === "paper" || (primary === "general" && (strictOriginal || (!source.libraryCardOverride?.kind && !!leadReference(source))));
    const original = strictOriginal && primary !== "review" && primary !== "tutorial" && primary !== "resources";
    flags.paper = flags.paper || paper || Boolean(item.historyEvidence?.originalPaper);
    flags.original = flags.original || original;
    flags.review = flags.review || primary === "review";
    flags.tutorial = flags.tutorial || primary === "tutorial";
  }
  return flags;
}

function passesKind(query: PersonalQuery["kind"], flags: KindFlags): boolean {
  switch (query) {
    case "paper": return flags.paper;
    case "original": return flags.original;
    case "review": return flags.review;
    case "tutorial": return flags.tutorial;
    default: return true;
  }
}

function activityFlags(item: SnapshotItem): ActivityFlags {
  const evidence = item.historyEvidence;
  const saved = item.activities.some((activity) => activity.kind === "saved")
    || Boolean(evidence?.saved.length);
  // A discussion is the person's act. A VicBot explanation is not the person's discussion.
  const discussed = item.activities.some((activity) => activity.kind === "discussed" && activity.actor === "user")
    || Boolean(evidence?.discussed.some((activity) => activity.actor === "user"));
  // Only an explicit person statement confirms reading. A save, a discussion, a recommendation
  // and a bot read are kept as separate evidence and never promoted to "the person read this".
  const confirmedRead = item.activities.some((activity) => activity.kind === "confirmed-read" && activity.actor === "user")
    || Boolean(evidence?.confirmedRead.some((activity) => activity.actor === "user"))
    || evidence?.personRead === true;
  return { saved, discussed, confirmedRead };
}

function passesActivity(query: PersonalQuery["activity"], flags: ActivityFlags): boolean {
  switch (query) {
    case "saved": return flags.saved;
    case "discussed": return flags.discussed;
    // A read query retains every candidate that passed the other filters. The snapshot can carry
    // saved, discussed or bot-read evidence without that being the person's own reading; those
    // candidates are ranked after a human-confirmed reading, never relabelled as one.
    case "read": return true;
    default: return true;
  }
}

function sourcesOf(item: SnapshotItem, sourceCache: Map<string, SavedSource | null>): SavedSource[] {
  const sources: SavedSource[] = [];
  const seen = new Set<string>();
  for (const activity of item.activities) {
    const id = activity.sourceId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let source = sourceCache.get(id);
    if (source === undefined) {
      source = db().savedSource(id);
      sourceCache.set(id, source);
    }
    if (source) sources.push(source);
  }
  return sources;
}

async function semanticScores(
  candidates: readonly Candidate[],
  query: PersonalQuery,
  provider: EmbeddingProvider | undefined,
): Promise<Map<Candidate, number> | null> {
  if (!provider || candidates.length < 2 || candidates.length > EMBEDDING_ITEMS) return null;
  const queryText = clausesOf(query.include).flat().join(" ").slice(0, EMBEDDING_QUERY_CHARS).trim();
  if (!queryText) return null;
  const docs = candidates.map((candidate) =>
    candidate.fields.map((field) => field.text).join("\n").slice(0, EMBEDDING_ITEM_CHARS));
  try {
    const queryVectors = await provider.embed([queryText], "query");
    const documentVectors = await provider.embed(docs, "document");
    const queryVector = queryVectors[0];
    if (!queryVector || queryVector.length !== provider.dimensions) return null;
    if (documentVectors.length !== candidates.length) return null;
    const scores = new Map<Candidate, number>();
    for (const [index, candidate] of candidates.entries()) {
      const vector = documentVectors[index];
      if (!vector || vector.length !== provider.dimensions) return null;
      const score = cosine(queryVector, vector);
      if (!Number.isFinite(score)) return null;
      scores.set(candidate, score);
    }
    return scores;
  } catch {
    // An adapter that times out, rejects or returns a different coordinate system must leave the
    // deterministic lexical result intact rather than fail the query.
    return null;
  }
}

/**
 * Filter and order the authorized snapshot items for one structured personal query.
 *
 * Include clauses are concepts with equivalent spellings. `any` requires one clause, `all`
 * requires every clause, and an exclusion always wins. Kind and activity filters run before the
 * optional embedding rerank, so a provider can only change the order of eligible candidates.
 * Covering more include clauses ranks first; within the same coverage a title hit outranks a note.
 * The input array and its items are read, never sorted or rewritten; equal lexical scores keep the
 * caller's order.
 */
export async function matchPersonalItems(
  items: SnapshotItem[],
  query: PersonalQuery,
  provider?: EmbeddingProvider,
  allowUnknownKind = false,
): Promise<SnapshotItem[]> {
  const include = clausesOf(query.include);
  const exclude = clausesOf(query.exclude);
  const sourceCache = new Map<string, SavedSource | null>();
  const candidates: Candidate[] = [];

  for (const [index, item] of items.entries()) {
    const sources = sourcesOf(item, sourceCache);
    if (!passesKind(query.kind, kindFlags(item, sources))) {
      if (!allowUnknownKind || query.kind === "original" || !sources.length || sources.some(source => sourceKind(source) !== "general")) continue;
    }
    const activity = activityFlags(item);
    if (!passesActivity(query.activity, activity)) continue;
    const fields = corpusOf(item, sourceCache);
    const score = includeScore(include, query.combine, fields);
    if (score === null) continue;
    if (excluded(exclude, fields)) continue;
    candidates.push({ item, index, score, confirmedRead: activity.confirmedRead, fields });
  }

  const semantic = await semanticScores(candidates, query, provider);
  candidates.sort((left, right) => {
    if (query.activity === "read" && left.confirmedRead !== right.confirmedRead) return left.confirmedRead ? -1 : 1;
    if (semantic) {
      const leftScore = semantic.get(left) ?? Number.NEGATIVE_INFINITY;
      const rightScore = semantic.get(right) ?? Number.NEGATIVE_INFINITY;
      if (leftScore !== rightScore) return rightScore - leftScore;
    }
    return right.score - left.score || left.index - right.index;
  });
  return candidates.map((candidate) => candidate.item);
}

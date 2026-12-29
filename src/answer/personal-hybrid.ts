/**
 * Hybrid personal recall over an already authorized snapshot.
 *
 * The caller supplies the exact `SnapshotItem` rows it has already authorized for this turn. This
 * module never selects a record outside that array and never widens it. Hard topic, exclusion, kind
 * and activity conditions are evaluated by the ordinary personal matcher against those same rows;
 * that matcher may reopen the Library row named by an activity's `sourceId` to establish a reading
 * kind, which is a check on a supplied item, not a new candidate. The hybrid layer only adds ranking
 * evidence: exact identifiers, soft clue spellings, a local vector, and optional graph/behavior/time
 * proposals.
 *
 * `clues` are deliberately soft. They may bridge a spelling the hard query did not contain, but an
 * item that lacks every clue is still returned when it satisfies the hard conditions. A proposal or
 * vector can therefore change an order, never an authorization decision.
 *
 * The vector encoder is local by default. A replacement is used only when the caller passes one, is
 * bounded to the eligible pool, and is rechecked after its asynchronous call against the item
 * version and withdrawal state recorded before that call. A provider failure degrades to the local
 * encoder; a caller cancellation is rethrown instead of being turned into a degraded result.
 *
 * A repeated row for one key is ranked once, and a requested `timeRange` reports undated and
 * out-of-range rows separately: a row with no timestamp is not proven to be outside the window.
 */
import { cosine, embedBatch, localEmbedding, type EmbeddingProvider } from "../semantic";
import { matchPersonalItems } from "./personal-match";
import type { PersonalQuery } from "./personal-query";
import { clausesOf, containsTerm, normalizeTitle } from "./topic";
import type { AnswerIdentity, ReadingActivity, SnapshotItem } from "./types";

const MAX_GROUPS = 8;
// Validated planner output is still capped separately. Host-side bilingual
// discipline expansion may add narrower subjects to each approved group.
const MAX_TERMS_PER_GROUP = 32;
const MAX_TOTAL_TERMS = MAX_GROUPS * MAX_TERMS_PER_GROUP;
const MAX_TERM_CHARS = 120;
const MAX_IDS = 40;
const MAX_METADATA_VALUES = 20;
const DEFAULT_MAX_PROPOSALS = 40;
const MAX_PROPOSALS = 200;
const DEFAULT_MAX_VECTOR_ITEMS = 64;
const MAX_VECTOR_ITEMS = 256;
const DEFAULT_RRF_K = 60;
const MAX_QUERY_CHARS = 1_200;
const MAX_DOCUMENT_CHARS = 6_000;
const PROPOSAL_SCAN_FACTOR = 4;

const TITLE_WEIGHT = 8;
const ALIAS_WEIGHT = 5;
const CONTENT_WEIGHT = 3;
const NOTE_WEIGHT = 2;
const IDENTITY_WEIGHT = 2;
const INCLUDE_CLAUSE_BONUS = 1_000;
const CLUE_CLAUSE_BONUS = 100;

const BEHAVIOR_WEIGHT: Partial<Record<ReadingActivity["kind"], number>> = {
  "confirmed-read": 4,
  discussed: 3,
  saved: 2,
  forwarded: 1,
};

const OBJECT_KINDS: readonly SnapshotItem["objectKind"][] = ["research", "message", "library", "recommendation"];
const IDENTITY_KINDS: readonly AnswerIdentity["kind"][] = ["doi", "pmid", "arxiv", "url", "title"];
const QUERY_KINDS: readonly PersonalQuery["kind"][] = ["any", "paper", "original", "review", "tutorial"];
const QUERY_ACTIVITIES: readonly PersonalQuery["activity"][] = ["any", "saved", "read", "discussed"];

/**
 * A partial personal query plus the ranking-only additions.
 *
 * `Partial<PersonalQuery>` makes a complete PersonalQuery directly assignable. `include`, `exclude`,
 * `combine`, `kind` and `activity` keep their ordinary hard meaning. `clues` are additional groups
 * that can only raise a candidate in the lexical ranking.
 */
export type PersonalHybridQuery = Partial<PersonalQuery> & {
  /** Soft spelling/bridge groups. Never required for a candidate to be returned. */
  clues?: readonly (readonly string[])[];
  /** Exact `SnapshotItem.key` values. A non-empty list is a hard filter; unknown ids add nothing. */
  ids?: readonly string[];
  /** Hard metadata conditions. An empty array means no condition. */
  metadata?: PersonalHybridMetadata;
};

export interface PersonalHybridMetadata {
  /** The kind of snapshot row, not a source's reading type. */
  objectKinds?: readonly SnapshotItem["objectKind"][];
  identityKinds?: readonly AnswerIdentity["kind"][];
  /** Case-insensitive exact venue names. */
  venues?: readonly string[];
  years?: readonly number[];
}

export interface PersonalHybridTimeRange {
  /** Inclusive lower bound in epoch milliseconds. */
  from?: number | null;
  /** Inclusive upper bound in epoch milliseconds. */
  to?: number | null;
}

/**
 * One authorized key. It must be a `SnapshotItem.key` from the supplied array; a source id,
 * evidence id, graph node id or title is not a proposal and is discarded.
 */
export interface PersonalHybridProposal {
  key: string;
}

export interface PersonalHybridProposalContext {
  query: PersonalHybridQuery;
  /** Authorized rows that already passed every hard filter, in the caller's order. */
  items: readonly SnapshotItem[];
  /** Maximum keys the proposer should return. */
  limit: number;
  now: number;
}

export type PersonalHybridProposalSource =
  | readonly PersonalHybridProposal[]
  | ((context: PersonalHybridProposalContext) =>
      readonly PersonalHybridProposal[] | Promise<readonly PersonalHybridProposal[]>);

/** Graph has no default. Behavior and time default to the frozen activities unless set to false. */
export type PersonalHybridProposalOption = PersonalHybridProposalSource | false;

export interface PersonalHybridProposals {
  graph?: PersonalHybridProposalOption;
  behavior?: PersonalHybridProposalOption;
  time?: PersonalHybridProposalOption;
}

export interface PersonalHybridOptions {
  /**
   * Inclusive activity-time bounds. A dated item must have at least one activity in the range;
   * an item with no activity has no date evidence and is excluded. This filters activities only;
   * publication years belong in `metadata.years`.
   */
  timeRange?: PersonalHybridTimeRange | null;
  /** Defaults to the local hashed encoder. A bad provider falls back to that encoder. */
  provider?: EmbeddingProvider;
  /** Bind an optional restricted encoder to the exact filtered batch in order. */
  batchProvider?: (items: readonly SnapshotItem[]) => EmbeddingProvider | undefined;
  /** Cancels proposal and vector work. A cancelled ranking throws instead of returning a degraded list. */
  signal?: AbortSignal;
  /** Bounded graph/behavior/time evidence. A false entry disables that built-in channel. */
  proposals?: PersonalHybridProposals;
  /** Maximum accepted proposals per source. Default 40, clamped to 1..200. */
  maxProposals?: number;
  /** Maximum eligible candidates sent to the vector provider. Default 64, clamped to 2..256. */
  maxVectorItems?: number;
  /** Maximum returned items. Absent means every eligible item. */
  limit?: number;
  /** Reciprocal-rank-fusion constant. Default 60. */
  rrfK?: number;
  /** Clock passed to proposal sources. Default `Date.now()`; it does not widen a timeRange. */
  now?: number;
}

export type PersonalHybridChannel = "exact" | "lexical" | "vector" | "graph" | "behavior" | "time";
export type PersonalHybridProposalChannel = "graph" | "behavior" | "time";

export interface PersonalHybridRank {
  key: string;
  item: SnapshotItem;
  /** Reciprocal rank fusion sum. Unranked items have zero and follow every ranked item. */
  score: number;
  /** One-based position in each channel that ranked this item. */
  ranks: Partial<Record<PersonalHybridChannel, number>>;
}

export interface PersonalHybridProposalReport {
  accepted: number;
  rejected: number;
  error: string | null;
}

export type PersonalHybridVectorSkip = "no-query" | "pool-too-small" | "pool-too-large" | "provider-failed";

export interface PersonalHybridVectorReport {
  /** The provider the caller requested, before fallback. */
  provider: string;
  /** The version of the provider the caller requested, or null when it declares none. */
  requestedVersion: string | null;
  /** The provider whose vectors were used, or null. */
  used: string | null;
  /** The version of the encoder whose vectors were used, or null. */
  usedVersion: string | null;
  /** Why a custom provider was replaced by the local encoder. */
  fallback: string | null;
  skipped: PersonalHybridVectorSkip | null;
}

export interface PersonalHybridDiagnostics {
  authorized: number;
  withdrawn: number;
  /** Repeated rows for a key the caller already supplied; the first row is the one ranked. */
  duplicates: number;
  /** Rows dropped by a requested `timeRange` because no activity carries a timestamp at all. */
  undated: number;
  /** Rows dropped by a requested `timeRange` because every dated activity fell outside it. */
  outsideTimeRange: number;
  /** Eligible rows that became withdrawn or changed version while a proposal or vector call ran. */
  invalidated: number;
  eligible: number;
  returned: number;
  channels: PersonalHybridChannel[];
  proposals: Record<PersonalHybridProposalChannel, PersonalHybridProposalReport>;
  vector: PersonalHybridVectorReport;
}

export interface PersonalHybridResult {
  items: SnapshotItem[];
  ranks: PersonalHybridRank[];
  diagnostics: PersonalHybridDiagnostics;
}

interface MatchField {
  text: string;
  weight: number;
}

interface NormalizedMetadata {
  objectKinds: SnapshotItem["objectKind"][];
  identityKinds: AnswerIdentity["kind"][];
  venues: string[];
  years: number[];
}

interface NormalizedQuery {
  include: string[][];
  exclude: string[][];
  clues: string[][];
  combine: "any" | "all";
  kind: PersonalQuery["kind"];
  activity: PersonalQuery["activity"];
  ids: string[];
  metadata: NormalizedMetadata;
}

interface ProposalRun {
  keys: string[];
  report: PersonalHybridProposalReport;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : null;
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function optionalCount(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function cleanTerm(value: string): string {
  return value.normalize("NFKC").trim().slice(0, MAX_TERM_CHARS);
}

function normalizeClauses(value: readonly (readonly string[])[] | null | undefined): string[][] {
  const out: string[][] = [];
  let total = 0;
  for (const clause of clausesOf(value)) {
    if (out.length >= MAX_GROUPS || total >= MAX_TOTAL_TERMS) break;
    const terms: string[] = [];
    for (const raw of clause) {
      if (terms.length >= MAX_TERMS_PER_GROUP || total >= MAX_TOTAL_TERMS) break;
      const term = cleanTerm(raw);
      if (term && !terms.includes(term)) {
        terms.push(term);
        total += 1;
      }
    }
    if (terms.length) out.push(terms);
  }
  return out;
}

function normalizeIds(value: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

function stringValues(value: readonly string[] | null | undefined, normalize: (text: string) => string): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const text = normalize(raw);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= MAX_METADATA_VALUES) break;
  }
  return out;
}

function normalizeLabel(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function normalizeMetadata(value: PersonalHybridMetadata | null | undefined): NormalizedMetadata {
  const objectKinds: SnapshotItem["objectKind"][] = [];
  for (const kind of Array.isArray(value?.objectKinds) ? value.objectKinds : []) {
    const parsed = oneOf(kind, OBJECT_KINDS);
    if (parsed && !objectKinds.includes(parsed)) objectKinds.push(parsed);
    if (objectKinds.length >= MAX_METADATA_VALUES) break;
  }
  const identityKinds: AnswerIdentity["kind"][] = [];
  for (const kind of Array.isArray(value?.identityKinds) ? value.identityKinds : []) {
    const parsed = oneOf(kind, IDENTITY_KINDS);
    if (parsed && !identityKinds.includes(parsed)) identityKinds.push(parsed);
    if (identityKinds.length >= MAX_METADATA_VALUES) break;
  }
  const years: number[] = [];
  for (const year of Array.isArray(value?.years) ? value.years : []) {
    if (typeof year !== "number" || !Number.isFinite(year)) continue;
    const parsed = Math.floor(year);
    if (!years.includes(parsed)) years.push(parsed);
    if (years.length >= MAX_METADATA_VALUES) break;
  }
  return {
    objectKinds,
    identityKinds,
    venues: stringValues(value?.venues, normalizeLabel),
    years,
  };
}

function normalizeQuery(query: PersonalHybridQuery | null | undefined): NormalizedQuery {
  return {
    include: normalizeClauses(query?.include),
    exclude: normalizeClauses(query?.exclude),
    clues: normalizeClauses(query?.clues),
    combine: query?.combine === "all" ? "all" : "any",
    kind: oneOf(query?.kind, QUERY_KINDS) ?? "any",
    activity: oneOf(query?.activity, QUERY_ACTIVITIES) ?? "any",
    ids: normalizeIds(query?.ids),
    metadata: normalizeMetadata(query?.metadata),
  };
}

function timeRangeOf(value: PersonalHybridTimeRange | null | undefined): { from: number | null; to: number | null } | null {
  if (!value) return null;
  const from = typeof value.from === "number" && Number.isFinite(value.from) ? value.from : null;
  const to = typeof value.to === "number" && Number.isFinite(value.to) ? value.to : null;
  return from === null && to === null ? null : { from, to };
}

function passesTimeRange(item: SnapshotItem, range: { from: number | null; to: number | null } | null): boolean {
  if (!range) return true;
  return item.activities.some((activity) =>
    Number.isFinite(activity.at) &&
    (range.from === null || activity.at >= range.from) &&
    (range.to === null || activity.at <= range.to));
}

function passesMetadata(item: SnapshotItem, metadata: NormalizedMetadata): boolean {
  if (metadata.objectKinds.length && !metadata.objectKinds.includes(item.objectKind)) return false;
  if (metadata.identityKinds.length && !metadata.identityKinds.includes(item.identity.kind)) return false;
  if (metadata.venues.length) {
    const venue = typeof item.venue === "string" ? normalizeLabel(item.venue) : "";
    if (!venue || !metadata.venues.includes(venue)) return false;
  }
  if (metadata.years.length && (item.year === null || item.year === undefined || !metadata.years.includes(item.year))) return false;
  return true;
}

function addField(fields: MatchField[], text: string | null | undefined, weight: number): void {
  if (typeof text !== "string") return;
  const value = text.normalize("NFKC").trim();
  if (value) fields.push({ text: value, weight });
}

function addActivityText(fields: MatchField[], activity: ReadingActivity): void {
  addField(fields, activity.quote, CONTENT_WEIGHT);
  addField(fields, activity.topicQuote, CONTENT_WEIGHT);
}

function corpusOf(item: SnapshotItem): MatchField[] {
  const fields: MatchField[] = [];
  addField(fields, item.title, TITLE_WEIGHT);
  for (const alias of item.aliases ?? []) addField(fields, alias, ALIAS_WEIGHT);
  // A URL is a location, not a subject. A bibliographic identifier is safe to search.
  if (item.identity.kind !== "url") addField(fields, item.identity.value, IDENTITY_WEIGHT);
  addField(fields, item.venue, NOTE_WEIGHT);
  if (item.year !== null && item.year !== undefined && Number.isFinite(item.year)) addField(fields, String(item.year), NOTE_WEIGHT);
  for (const [name, field] of Object.entries(item.fields ?? {})) {
    addField(fields, field?.value, CONTENT_WEIGHT);
    addField(fields, name, IDENTITY_WEIGHT);
  }
  for (const activity of item.activities) addActivityText(fields, activity);

  const evidence = item.historyEvidence;
  if (!evidence) return fields;
  addField(fields, evidence.quote?.text, CONTENT_WEIGHT);
  addField(fields, evidence.originalPaper?.title, TITLE_WEIGHT);
  addField(fields, evidence.originalPaper?.doi, IDENTITY_WEIGHT);
  addField(fields, evidence.originalPaper?.pmid, IDENTITY_WEIGHT);
  addField(fields, evidence.originalPaper?.arxiv, IDENTITY_WEIGHT);
  for (const group of [evidence.confirmedRead, evidence.saved, evidence.discussed, evidence.forwarded, evidence.aiRead, evidence.recommended]) {
    for (const activity of group) addActivityText(fields, activity);
  }
  return fields;
}

function fieldMatches(text: string, term: string): boolean {
  if (containsTerm(text, term)) return true;
  // A caller may keep a concept's word spacing while the record uses a hyphen, or vice versa.
  // Only complete, reasonably long forms get this punctuation-tolerant comparison; a short
  // fragment such as "AI" must not match inside an unrelated word.
  if (!term.includes(" ") && !term.includes("-") && !term.includes("_")) return false;
  const compact = normalizeTitle(term);
  return compact.length >= 4 && normalizeTitle(text).includes(compact);
}

function clauseScore(clause: readonly string[], fields: readonly MatchField[]): number {
  let best = 0;
  for (const raw of clause) {
    const term = cleanTerm(raw);
    if (!term) continue;
    for (const field of fields) {
      if (field.weight <= best) continue;
      if (fieldMatches(field.text, term)) best = field.weight;
    }
  }
  return best;
}

function lexicalScore(fields: readonly MatchField[], query: NormalizedQuery): number {
  let score = 0;
  for (const clause of query.include) {
    const best = clauseScore(clause, fields);
    if (best > 0) score += INCLUDE_CLAUSE_BONUS + best;
  }
  for (const clause of query.clues) {
    const best = clauseScore(clause, fields);
    if (best > 0) score += CLUE_CLAUSE_BONUS + best;
  }
  return score;
}

function uniqueKeys(keys: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function lexicalRanking(items: readonly SnapshotItem[], query: NormalizedQuery): string[] {
  const ranked = items.map((item, index) => {
    const local = lexicalScore(corpusOf(item), query);
    // The hard matcher may have matched text that a frozen snapshot only carries in its Library
    // row. Keep those candidates in the lexical channel at the lowest rank rather than dropping
    // them from ranking altogether.
    const score = local === 0 && query.include.length ? 1 : local;
    return { key: item.key, index, score };
  }).filter((entry) => entry.score > 0);
  ranked.sort((left, right) => right.score - left.score || left.index - right.index);
  return uniqueKeys(ranked.map((entry) => entry.key));
}

function exactRanking(items: readonly SnapshotItem[], query: NormalizedQuery): string[] {
  const byKey = new Map<string, SnapshotItem>();
  for (const item of items) if (!byKey.has(item.key)) byKey.set(item.key, item);

  const keys: string[] = [];
  for (const id of query.ids) {
    const item = byKey.get(id);
    if (item) keys.push(item.key);
  }
  if (query.ids.length) return uniqueKeys(keys);

  const terms = [...query.include.flat(), ...query.clues.flat()]
    .map(cleanTerm)
    .filter(Boolean);
  if (!terms.length) return [];
  for (const item of items) {
    const title = normalizeTitle(item.title);
    const aliases = (item.aliases ?? []).map(normalizeTitle);
    const identity = item.identity.kind === "url" ? "" : normalizeLabel(item.identity.value);
    const found = terms.some((term) => {
      const compact = normalizeTitle(term);
      return (compact.length > 0 && compact === title) ||
        aliases.includes(compact) ||
        (identity.length > 0 && identity === normalizeLabel(term));
    });
    if (found) keys.push(item.key);
  }
  return uniqueKeys(keys);
}

function hasUserActivity(item: SnapshotItem, kind: ReadingActivity["kind"]): boolean {
  if (item.activities.some((activity) => activity.actor === "user" && activity.kind === kind)) return true;
  const evidence = item.historyEvidence;
  if (!evidence) return false;
  switch (kind) {
    case "confirmed-read": return evidence.confirmedRead.some((activity) => activity.actor === "user");
    case "saved": return evidence.saved.some((activity) => activity.actor === "user");
    case "discussed": return evidence.discussed.some((activity) => activity.actor === "user");
    case "forwarded": return evidence.forwarded.some((activity) => activity.actor === "user");
    default: return false;
  }
}

function localKindMatches(item: SnapshotItem, kind: PersonalQuery["kind"]): boolean {
  if (kind === "any") return true;
  const bibliographic = item.identity.verified &&
    (item.identity.kind === "doi" || item.identity.kind === "pmid" || item.identity.kind === "arxiv");
  const related = Boolean(item.historyEvidence?.originalPaper);
  switch (kind) {
    case "paper": return bibliographic || related || item.objectKind === "research";
    case "original": return bibliographic || item.historyEvidence?.originalPaper?.paperText === true;
    // A frozen snapshot has no source card. Without the ordinary matcher's source row, a review
    // or tutorial cannot be established, so the conservative fallback keeps no item.
    default: return false;
  }
}

function localHardMatch(item: SnapshotItem, query: NormalizedQuery): boolean {
  const fields = corpusOf(item);
  if (query.include.length) {
    const matched = query.include.filter((clause) => clauseScore(clause, fields) > 0).length;
    if (query.combine === "all" ? matched !== query.include.length : matched === 0) return false;
  }
  if (query.exclude.some((clause) => clauseScore(clause, fields) > 0)) return false;
  if (query.activity === "saved" && !hasUserActivity(item, "saved")) return false;
  if (query.activity === "discussed" && !hasUserActivity(item, "discussed")) return false;
  return localKindMatches(item, query.kind);
}

async function hardFilter(items: readonly SnapshotItem[], query: NormalizedQuery): Promise<SnapshotItem[]> {
  const needsMatcher = query.include.length > 0 || query.exclude.length > 0 || query.kind !== "any" ||
    query.activity === "saved" || query.activity === "discussed";
  if (!needsMatcher) return [...items];
  const hardQuery: PersonalQuery = {
    operation: "search",
    scope: "all",
    combine: query.combine,
    include: query.include,
    exclude: query.exclude,
    activity: query.activity,
    kind: query.kind,
    ordinal: null,
  };
  try {
    const matched = await matchPersonalItems([...items], hardQuery);
    const accepted = new Set(matched);
    return items.filter((item) => accepted.has(item));
  } catch {
    // The ordinary matcher may need a source row this caller did not initialize. Fall back to the
    // conditions the frozen snapshot can prove; never broaden them.
    return items.filter((item) => localHardMatch(item, query));
  }
}

function behaviorRanking(items: readonly SnapshotItem[]): string[] {
  const ranked = items.map((item, index) => {
    let weight = 0;
    let at = 0;
    const consider = (kind: ReadingActivity["kind"], actor: ReadingActivity["actor"], time: number): void => {
      if (actor !== "user") return;
      const value = BEHAVIOR_WEIGHT[kind] ?? 0;
      if (!value) return;
      if (value > weight || (value === weight && time > at)) {
        weight = value;
        at = Number.isFinite(time) ? time : 0;
      }
    };
    for (const activity of item.activities) consider(activity.kind, activity.actor, activity.at);
    const evidence = item.historyEvidence;
    if (evidence) {
      for (const group of [evidence.confirmedRead, evidence.discussed, evidence.saved, evidence.forwarded]) {
        for (const activity of group) consider(activity.kind, activity.actor, activity.at);
      }
      if (evidence.personRead) {
        let latest = 0;
        for (const activity of evidence.confirmedRead) {
          if (Number.isFinite(activity.at) && activity.at > latest) latest = activity.at;
        }
        consider("confirmed-read", "user", latest);
      }
    }
    return { key: item.key, index, weight, at };
  }).filter((entry) => entry.weight > 0);
  ranked.sort((left, right) => right.weight - left.weight || right.at - left.at || left.index - right.index);
  return uniqueKeys(ranked.map((entry) => entry.key));
}

function yearTime(year: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime();
}

function timeRanking(items: readonly SnapshotItem[]): string[] {
  const ranked = items.map((item, index) => {
    let at: number | null = null;
    for (const activity of item.activities) {
      if (!Number.isFinite(activity.at)) continue;
      if (at === null || activity.at > at) at = activity.at;
    }
    if (at === null && item.year !== null && item.year !== undefined && Number.isFinite(item.year)) {
      at = yearTime(item.year);
    }
    return { key: item.key, index, at };
  }).filter((entry): entry is { key: string; index: number; at: number } => entry.at !== null);
  ranked.sort((left, right) => right.at - left.at || left.index - right.index);
  return uniqueKeys(ranked.map((entry) => entry.key));
}

function boundedKeys(raw: readonly string[], allowed: ReadonlySet<string>, max: number): ProposalRun {
  const keys: string[] = [];
  let rejected = 0;
  const inspected = raw.slice(0, Math.max(max, max * PROPOSAL_SCAN_FACTOR));
  for (const key of inspected) {
    if (keys.length >= max) break;
    if (typeof key !== "string" || !allowed.has(key)) {
      rejected += 1;
      continue;
    }
    if (!keys.includes(key)) keys.push(key);
  }
  return { keys, report: { accepted: keys.length, rejected, error: null } };
}

async function runProposals(
  source: PersonalHybridProposalOption,
  context: PersonalHybridProposalContext,
  allowed: ReadonlySet<string>,
  max: number,
  signal?: AbortSignal,
): Promise<ProposalRun> {
  if (source === false) return { keys: [], report: { accepted: 0, rejected: 0, error: null } };
  let raw: readonly PersonalHybridProposal[];
  try {
    raw = typeof source === "function" ? await source(context) : source;
  } catch (error) {
    if (signal?.aborted) throw error;
    return { keys: [], report: { accepted: 0, rejected: 0, error: messageOf(error) } };
  }
  signal?.throwIfAborted();
  if (!Array.isArray(raw)) {
    return { keys: [], report: { accepted: 0, rejected: 0, error: "the proposal source returned a non-array" } };
  }
  const keys: string[] = [];
  let rejected = 0;
  const inspected = raw.slice(0, Math.max(max, max * PROPOSAL_SCAN_FACTOR));
  for (const proposal of inspected) {
    if (keys.length >= max) break;
    const key = proposal && typeof proposal === "object" && typeof (proposal as PersonalHybridProposal).key === "string"
      ? (proposal as PersonalHybridProposal).key.trim()
      : "";
    if (!key || !allowed.has(key)) {
      rejected += 1;
      continue;
    }
    if (!keys.includes(key)) keys.push(key);
  }
  return { keys, report: { accepted: keys.length, rejected, error: null } };
}

interface VectorRun {
  keys: string[];
  report: PersonalHybridVectorReport;
}

async function embedScores(
  provider: EmbeddingProvider,
  queryText: string,
  documents: readonly string[],
  signal?: AbortSignal,
): Promise<{ scores: number[]; version: string | null }> {
  const batch = await embedBatch(provider, {
    queries: [queryText],
    documents,
    ...(signal ? { signal } : {}),
  });
  const queryVector = batch.queries[0];
  if (!queryVector) throw new Error("the query encoder returned no vector");
  const scores: number[] = [];
  for (const vector of batch.documents) {
    const score = cosine(queryVector, vector);
    if (!Number.isFinite(score)) throw new Error("the vector provider returned a non-finite score");
    scores.push(score);
  }
  return { scores, version: batch.space.version };
}

function vectorRanking(
  items: readonly SnapshotItem[],
  query: NormalizedQuery,
  provider: EmbeddingProvider | undefined,
  maxVectorItems: number,
  signal?: AbortSignal,
): Promise<VectorRun> {
  const requested = provider ?? localEmbedding;
  const report = (used: string | null, usedVersion: string | null, fallback: string | null, skipped: PersonalHybridVectorSkip | null): VectorRun =>
    ({
      keys: [],
      report: {
        provider: requested.id,
        requestedVersion: requested.version ?? null,
        used,
        usedVersion,
        fallback,
        skipped,
      },
    });

  const queryText = [...query.include.flat(), ...query.clues.flat()].join(" ").slice(0, MAX_QUERY_CHARS).trim();
  if (!queryText) return Promise.resolve(report(null, null, null, "no-query"));
  if (items.length < 2) return Promise.resolve(report(null, null, null, "pool-too-small"));
  if (items.length > maxVectorItems) return Promise.resolve(report(null, null, null, "pool-too-large"));

  const documents = items.map((item) =>
    corpusOf(item).map((field) => field.text).join("\n").slice(0, MAX_DOCUMENT_CHARS));

  const rank = async (encoder: EmbeddingProvider): Promise<VectorRun> => {
    const { scores, version } = await embedScores(encoder, queryText, documents, signal);
    signal?.throwIfAborted();
    const ranked = items.map((item, index) => ({ key: item.key, index, score: scores[index] ?? Number.NEGATIVE_INFINITY }))
      .filter((entry) => Number.isFinite(entry.score) && entry.score > 0);
    ranked.sort((left, right) => right.score - left.score || left.index - right.index);
    return {
      keys: uniqueKeys(ranked.map((entry) => entry.key)),
      report: {
        provider: requested.id,
        requestedVersion: requested.version ?? null,
        used: encoder.id,
        usedVersion: version,
        fallback: null,
        skipped: null,
      },
    };
  };

  return rank(requested).catch((error) => {
    // A transport cancellation is not a provider failure: never replace it with a local result.
    if (signal?.aborted) throw error;
    if (requested === localEmbedding) return report(null, null, null, "provider-failed");
    return rank(localEmbedding).catch((fallbackError) => {
      if (signal?.aborted) throw fallbackError;
      return report(null, null, null, "provider-failed");
    }).then((run) => ({
      keys: run.keys,
      report: { ...run.report, fallback: messageOf(error) },
    }));
  });
}

/**
 * Filter and rank one authorized snapshot. The array and every item are read, never sorted or
 * rewritten. All hard conditions run before any ranking evidence, so a proposal cannot introduce an
 * item, a withdrawn row, an exact id outside the list, or a candidate outside the date/metadata
 * bounds. Ties keep the caller's order.
 */
export async function rankPersonalHybrid(
  items: readonly SnapshotItem[],
  query: PersonalHybridQuery | null | undefined,
  options: PersonalHybridOptions = {},
): Promise<PersonalHybridResult> {
  options.signal?.throwIfAborted();
  const normalized = normalizeQuery(query);
  const range = timeRangeOf(options.timeRange);
  const maxProposals = boundedInt(options.maxProposals, DEFAULT_MAX_PROPOSALS, 1, MAX_PROPOSALS);
  const maxVectorItems = boundedInt(options.maxVectorItems, DEFAULT_MAX_VECTOR_ITEMS, 2, MAX_VECTOR_ITEMS);
  const limit = optionalCount(options.limit);
  const rrfK = boundedInt(options.rrfK, DEFAULT_RRF_K, 1, 1_000);
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();

  const withdrawn = items.filter((item) => item.state === "withdrawn").length;
  const idSet = normalized.ids.length ? new Set(normalized.ids) : null;
  let undated = 0;
  let outsideTimeRange = 0;
  const candidates = items.filter((item) => {
    if (item.state === "withdrawn") return false;
    if (idSet && !idSet.has(item.key)) return false;
    if (!passesMetadata(item, normalized.metadata)) return false;
    if (!range) return true;
    // A row with no timestamp is not "outside" the requested window: it has no date evidence at
    // all, and the caller needs that difference to describe the window honestly.
    if (!item.activities.some((activity) => Number.isFinite(activity.at))) {
      undated += 1;
      return false;
    }
    if (passesTimeRange(item, range)) return true;
    outsideTimeRange += 1;
    return false;
  });
  // One row per key: a repeated row is the same snapshot item, so it must not occupy a second
  // result slot or receive a second rank ballot.
  const bounded: SnapshotItem[] = [];
  const seenKeys = new Set<string>();
  let duplicates = 0;
  for (const item of candidates) {
    if (seenKeys.has(item.key)) {
      duplicates += 1;
      continue;
    }
    seenKeys.add(item.key);
    bounded.push(item);
  }

  // Capture the authorized version before the asynchronous matcher runs. A row that is edited or
  // withdrawn while it awaits must not be admitted as though the caller had authorized the new one.
  const authorizedVersions = new Map(bounded.map((item) => [item.key, item.version]));
  const stillAuthorized = (item: SnapshotItem): boolean =>
    item.state !== "withdrawn" && authorizedVersions.get(item.key) === item.version;
  const filtered = await hardFilter(bounded, normalized);
  options.signal?.throwIfAborted();
  const eligible = filtered.filter(stillAuthorized);
  let invalidated = filtered.length - eligible.length;
  const current = (): SnapshotItem[] => eligible.filter(stillAuthorized);

  const allowed = new Set(eligible.map((item) => item.key));
  const context: PersonalHybridProposalContext = { query: query ?? {}, items: current(), limit: maxProposals, now };

  const graph = options.proposals?.graph === undefined
    ? { keys: [] as string[], report: { accepted: 0, rejected: 0, error: null } }
    : await runProposals(options.proposals.graph, context, allowed, maxProposals, options.signal);
  const behavior = options.proposals?.behavior === false
    ? { keys: [] as string[], report: { accepted: 0, rejected: 0, error: null } }
    : options.proposals?.behavior !== undefined
      ? await runProposals(options.proposals.behavior, context, allowed, maxProposals, options.signal)
      : boundedKeys(behaviorRanking(eligible), allowed, maxProposals);
  const time = options.proposals?.time === false
    ? { keys: [] as string[], report: { accepted: 0, rejected: 0, error: null } }
    : options.proposals?.time !== undefined
      ? await runProposals(options.proposals.time, context, allowed, maxProposals, options.signal)
      : boundedKeys(timeRanking(eligible), allowed, maxProposals);
  options.signal?.throwIfAborted();

  const vectorItems = current();
  const encoder = options.provider ?? options.batchProvider?.(vectorItems);
  const vector = await vectorRanking(vectorItems, normalized, encoder, maxVectorItems, options.signal);
  options.signal?.throwIfAborted();
  const rankedItems = current();
  invalidated += eligible.length - rankedItems.length;

  const channels: { channel: PersonalHybridChannel; keys: readonly string[] }[] = [
    { channel: "exact", keys: exactRanking(rankedItems, normalized) },
    { channel: "lexical", keys: lexicalRanking(rankedItems, normalized) },
    { channel: "vector", keys: vector.keys },
    { channel: "graph", keys: graph.keys },
    { channel: "behavior", keys: behavior.keys },
    { channel: "time", keys: time.keys },
  ];

  const rankMaps = new Map<PersonalHybridChannel, Map<string, number>>();
  for (const channel of channels) {
    const ranks = new Map<string, number>();
    for (const [index, key] of channel.keys.entries()) if (!ranks.has(key)) ranks.set(key, index + 1);
    if (ranks.size) rankMaps.set(channel.channel, ranks);
  }

  const ranks: PersonalHybridRank[] = rankedItems.map((item) => {
    const positions: Partial<Record<PersonalHybridChannel, number>> = {};
    let score = 0;
    for (const [channel, map] of rankMaps) {
      const rank = map.get(item.key);
      if (rank === undefined) continue;
      positions[channel] = rank;
      score += 1 / (rrfK + rank);
    }
    return { key: item.key, item, score, ranks: positions };
  });
  const order = new Map(rankedItems.map((item, index) => [item.key, index]));
  ranks.sort((left, right) =>
    right.score - left.score ||
    (order.get(left.key) ?? 0) - (order.get(right.key) ?? 0));
  const selected = limit === undefined ? ranks : ranks.slice(0, limit);

  return {
    items: selected.map((entry) => entry.item),
    ranks: selected,
    diagnostics: {
      authorized: items.length,
      withdrawn,
      duplicates,
      undated,
      outsideTimeRange,
      invalidated,
      eligible: rankedItems.length,
      returned: selected.length,
      channels: [...rankMaps.keys()],
      proposals: { graph: graph.report, behavior: behavior.report, time: time.report },
      vector: vector.report,
    },
  };
}

/**
 * Drop-in adapter for callers that only need ordered snapshot items. Prefer `rankPersonalHybrid`
 * when the caller needs the channels, ranks or the provider fallback reason.
 */
export async function matchPersonalItemsHybrid(
  items: readonly SnapshotItem[],
  query: PersonalHybridQuery | null | undefined,
  options: PersonalHybridOptions = {},
): Promise<SnapshotItem[]> {
  return (await rankPersonalHybrid(items, query, options)).items;
}

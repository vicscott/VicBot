/**
 * The conversation window an answer follow-up resolves against.
 *
 * A delivered answer is addressable after the turn that produced it: "the second one", "those two",
 * "no, the other one". The chat transcript holds the words but not what was on screen, which snapshot
 * an ordinal belonged to, or what the person was comparing. This module keeps that bounded, structured
 * record: a small stack of delivered answer topics, the item in focus, the last comparison set, one
 * temporary answer preference, the references that did not resolve, and the corrections that moved the
 * focus with a real position.
 *
 * Three rules shape it.
 *
 * It stores identifiers and positions, never message text. A topic is a snapshot id plus the 1-based
 * positions the delivered body showed. A label for a projection is read back from the snapshot after
 * it revalidates, so a withdrawn message, a removed source or a narrowed grant cannot be quoted from
 * this store. No position, snapshot id or item is ever invented: an ordinal that does not exist in the
 * recorded snapshot stays unresolved instead of being clamped or resolved against a newer list.
 *
 * A list and a detail over the same snapshot are different delivered answers and keep separate
 * topics. Repeated deliveries of the same kind over one snapshot update that answer's one slot:
 * opening item after item in a list cannot crowd the list itself out of the stack, and a list
 * re-presented in another layout replaces its list slot instead of taking a second one.
 *
 * The window is partitioned by owner, device, channel, parallel lane and conversation, and it belongs
 * to one memory revision. A different device, a different surface, another parallel lane, another
 * conversation or a moved knowledge epoch is a different window; the old one is closed rather than
 * reused. Every read rechecks the grant, the memory revision, the snapshot lifetime and each item's
 * source and message versions.
 *
 * Writes are read-modify-write against the stored row, guarded by its revision, so two processes
 * answering at once merge into one window instead of replacing each other's topics.
 */
import type { Grant } from "../context/scope";
import { db } from "../store";
import type { Task } from "../types";
import { configuredMemoryEpoch } from "./epoch";
import { readSnapshot, snapshotValidity } from "./store";
import type { AnswerIntent, AnswerLanguage, AnswerSnapshot, SnapshotItem } from "./types";

export const CONVERSATION_STATE_VERSION = 1;

/**
 * Every cap is a hard bound, so a long conversation cannot turn into an unbounded prompt or row.
 * The stack is short on purpose: a reference to "the answer before last" is useful, a reference to
 * an answer from an hour ago is a question about the record, not about the screen.
 */
export const CONVERSATION_LIMITS = {
  topics: 4,
  positionsPerTopic: 8,
  comparisonPositions: 6,
  unresolved: 4,
  corrections: 4,
  projectionTopics: 3,
  projectionItems: 6,
  projectionTitleChars: 120,
  projectionChars: 1200,
  retentionMs: 7 * 24 * 3_600_000,
  preferenceMs: 10 * 60_000,
  preferenceMaxMs: 60 * 60_000,
  preferenceUses: 1,
  preferenceMaxUses: 5,
} as const;

/** What kind of answer reached the person. It is the `HostAnswer.kind` a delivery already carries. */
export type ConversationAnswerKind = "reading-history" | "library" | "list-followup" | "source-lookup" | "research";

/** The structured follow-ups a caller may ask this window to resolve. */
export type ConversationReference =
  | { kind: "focus" }
  | { kind: "ordinal"; ordinal: number }
  | { kind: "topic"; offset: number }
  | { kind: "comparison" }
  | { kind: "comparison-member"; index: number }
  | { kind: "correction"; ordinal: number };

export type ConversationReferenceKind = ConversationReference["kind"];

/**
 * Why a reference did not resolve. The snapshot reasons are the delivery check's own vocabulary, so
 * a caller can explain an expired view, a narrowed grant and a deleted source differently.
 */
export type ReferenceFailure =
  | "no-focus"
  | "no-comparison"
  | "out-of-range"
  | "snapshot-missing"
  | "expired"
  | "authorization-changed"
  | "memory-changed"
  | "article-identity-changed"
  | "scope-revoked"
  | "source-removed"
  | "source-revoked"
  | "source-version-changed"
  | "message-removed"
  | "message-moved"
  | "conversation-removed"
  | "snapshot-invalid";

const VALIDITY_REASONS: ReadonlySet<string> = new Set<ReferenceFailure>([
  "expired",
  "authorization-changed",
  "memory-changed",
  "article-identity-changed",
  "scope-revoked",
  "source-removed",
  "source-revoked",
  "source-version-changed",
  "message-removed",
  "message-moved",
  "conversation-removed",
]);

/** The value a temporary preference carries. Closed on purpose: a preference is not free text. */
export type AnswerPreferenceValue =
  | { kind: "language"; value: AnswerLanguage }
  | { kind: "brevity"; value: "brief" };

export interface TemporaryAnswerPreference {
  value: AnswerPreferenceValue;
  /** Wall clock after which the preference no longer applies. */
  expiresAt: number;
  /** How many further answers it may still shape. */
  remaining: number;
  at: number;
}

/** One delivered answer, as the conversation can address it later. */
export interface ConversationTopic {
  /** The frozen view the answer was made from. It is the only list an ordinal may resolve against. */
  snapshotId: string;
  /** What the person was shown: a listing, a single source, a comparison. */
  kind: ConversationAnswerKind;
  /** The snapshot's own intent, kept separate from the presentation kind. */
  intent: AnswerIntent;
  language: AnswerLanguage;
  /**
   * The 1-based positions the delivered body showed, in display order. Empty means the answer claimed
   * no particular position; a reference then resolves against the view's own items.
   */
  positions: number[];
  at: number;
  /**
   * Set when this view failed its recheck. The slot stays in the stack on purpose: removing it would
   * shift every older answer's offset, so "the answer before last" would silently name another list.
   */
  unavailable?: ReferenceFailure;
}

/** What "it" means right now: the newest addressed answer, narrowed to one item when it was. */
export interface ConversationFocus {
  snapshotId: string;
  kind: ConversationAnswerKind;
  intent: AnswerIntent;
  /** The item the conversation narrowed to; null while the focus is still the list. */
  position: number | null;
  at: number;
  unavailable?: ReferenceFailure;
}

/** The objects a comparison answer put side by side. */
export interface ConversationComparison {
  snapshotId: string;
  positions: number[];
  at: number;
  unavailable?: ReferenceFailure;
}

/** A follow-up that named something, with the reason it could not be resolved. */
export interface UnresolvedConversationReference {
  reference: ConversationReferenceKind;
  snapshotId: string | null;
  /** The 1-based position asked for: a snapshot position, or the index inside a comparison. */
  position: number | null;
  /** The stack offset asked for, for a `topic` reference. */
  offset: number | null;
  reason: ReferenceFailure;
  at: number;
}

/** A resolved change of mind: "no, the second one". It moved the focus and is kept as history. */
export interface ConversationCorrection {
  snapshotId: string;
  position: number;
  previous: number | null;
  at: number;
  unavailable?: ReferenceFailure;
}

export interface AnswerConversationState {
  version: typeof CONVERSATION_STATE_VERSION;
  key: string;
  owner: string;
  device: string;
  channel: string;
  context: string;
  /** The memory revision the window was recorded under. A moved revision closes it. */
  memoryEpoch: string;
  /** Incremented on every content change, and the guard a concurrent writer compares. */
  revision: number;
  updatedAt: number;
  /** Newest first. Bounded by `CONVERSATION_LIMITS.topics`. */
  topics: ConversationTopic[];
  focus: ConversationFocus | null;
  comparison: ConversationComparison | null;
  preference: TemporaryAnswerPreference | null;
  /** Newest first. Bounded by `CONVERSATION_LIMITS.unresolved`. */
  unresolved: UnresolvedConversationReference[];
  /** Newest first. Bounded by `CONVERSATION_LIMITS.corrections`. */
  corrections: ConversationCorrection[];
}

export interface ConversationWindow {
  /** The opaque storage key: owner, device, channel, context and parallel lane, digested. */
  key: string;
  owner: string;
  device: string;
  channel: string;
  context: string;
  parallel: string;
}

export interface ConversationStateInput {
  grant: Grant;
  /** The conversation the turn happened in; null or absent is Home. */
  contextTaskId?: string | null;
  /** The surface that displayed the answer. Empty uses the generic host surface. */
  talkWindow?: string;
  channel?: string | null;
  /** The client's parallel lane. A turn in another lane cannot address this window. */
  parallel?: string | null;
  /** The memory revision this turn answers under; defaults to the host's configured one. */
  memoryEpoch?: string | null;
  now?: number;
  /** The channel's own visibility rule, applied after the grant to every revalidated snapshot. */
  allowTask?: (task: Task | null) => boolean;
}

/**
 * A recorded reference that failed its recheck. Its slot stays in the state, marked `unavailable`, so
 * later answers keep their offsets; this list is the flat report a caller may act on.
 */
export interface DroppedConversationReference {
  scope: "topic" | "focus" | "comparison" | "correction";
  snapshotId: string;
  reason: ReferenceFailure;
}

export interface ConversationStateRead {
  window: ConversationWindow;
  /**
   * The rechecked window. A reference that failed its recheck keeps its slot and carries
   * `unavailable`, so removing it can never renumber the answers around it.
   */
  state: AnswerConversationState;
  /** Set when the stored window was closed instead of used. */
  closed: ReferenceFailure | null;
  dropped: DroppedConversationReference[];
  /** True when the returned state was derived from a stored window in the current memory revision. */
  restored: boolean;
}

/** One item a reference resolved to. It is a real snapshot item, never a rewritten or new one. */
export interface ResolvedConversationItem {
  snapshotId: string;
  /** The 1-based position in the snapshot. */
  position: number;
  key: string;
  title: string;
  objectKind: SnapshotItem["objectKind"];
  scope: string;
}

export interface ConversationResolution {
  ok: boolean;
  reason: ReferenceFailure | null;
  snapshotId: string | null;
  intent: AnswerIntent | null;
  /** In display order, deduplicated. Empty when the reference did not resolve. */
  items: ResolvedConversationItem[];
}

/** A resolution plus the window after its unresolved or correction bookkeeping was written. */
export interface ConversationReferenceOutcome extends ConversationResolution {
  reference: ConversationReference;
  state: ConversationStateRead;
}

export interface AnswerDeliveryObservation {
  /** The delivered answer's snapshot. Missing or unusable deliveries clear the focus and add no topic. */
  snapshotId?: string | null;
  kind: ConversationAnswerKind;
  language: AnswerLanguage;
  /**
   * The 1-based positions the delivered body showed, in display order. Omitted means the view itself;
   * an explicit empty list claims no position, and an out-of-range position is dropped.
   */
  positions?: readonly number[] | null;
  /** The 1-based positions the answer compared. At least two make a new comparison set. */
  comparison?: readonly number[] | null;
  /** When the answer reached the person. Defaults to the window clock. */
  at?: number;
}

export interface TemporaryPreferenceRequest {
  value: AnswerPreferenceValue;
  /** How many further answers it may shape. One by default, bounded by `preferenceMaxUses`. */
  uses?: number;
  /** How long it may wait for that answer. Bounded by `preferenceMaxMs`. */
  ttlMs?: number;
  /** When the person asked for it. Defaults to the window clock. */
  at?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS answer_conversation_state (
  key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  device TEXT NOT NULL,
  channel TEXT NOT NULL,
  context TEXT NOT NULL,
  memory_epoch TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS answer_conversation_recent ON answer_conversation_state(owner, device, updated_at DESC);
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

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const value = clean(text);
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

function partition(value: string | null | undefined, fallback: string, max: number): string {
  const part = (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  return part || fallback;
}

/** The window a turn belongs to. Another device, surface, parallel lane or conversation is another window. */
export function conversationWindow(input: ConversationStateInput): ConversationWindow {
  const owner = partition(input.grant.userId, "unknown", 120);
  const device = partition(input.grant.device, "unknown", 120);
  const channel = partition(input.channel, "host", 60);
  const context = input.talkWindow ? `talk:${new Bun.CryptoHasher('sha256').update(input.talkWindow).digest('hex')}` : partition(input.contextTaskId, "home", 120);
  // A parallel lane is a client isolation boundary, not a display preference. Two lanes on one
  // device and conversation must not address each other's on-screen answer.
  const parallel = partition(input.parallel, "-", 64);
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify([owner, device, channel, context, input.parallel ?? null])).digest("hex");
  return { key: `acs1:${digest.slice(0, 32)}`, owner, device, channel, context, parallel };
}

function epochOf(input: ConversationStateInput): string {
  const explicit = input.memoryEpoch?.trim();
  if (explicit) return explicit;
  return configuredMemoryEpoch()?.trim() || "0";
}

function emptyState(window: ConversationWindow, memoryEpoch: string, now: number): AnswerConversationState {
  return {
    version: CONVERSATION_STATE_VERSION,
    key: window.key,
    owner: window.owner,
    device: window.device,
    channel: window.channel,
    context: window.context,
    memoryEpoch,
    revision: 0,
    updatedAt: now,
    topics: [],
    focus: null,
    comparison: null,
    preference: null,
    unresolved: [],
    corrections: [],
  };
}

interface StoredRow {
  data: string;
  revision: number;
}

function storedRow(key: string): StoredRow | null {
  const row = handle()
    .query("SELECT data, revision FROM answer_conversation_state WHERE key = ?")
    .get(key) as { data: string; revision: number } | null;
  return row ? { data: String(row.data), revision: Number(row.revision) } : null;
}

/** A row that does not parse, or belongs to another key, is not a window this module can use. */
function storedState(window: ConversationWindow, row: StoredRow): AnswerConversationState | null {
  try {
    const state = JSON.parse(row.data) as AnswerConversationState;
    if (state?.version !== CONVERSATION_STATE_VERSION || state.key !== window.key) return null;
    return { ...state, revision: row.revision };
  } catch {
    return null;
  }
}

function closeStored(window: ConversationWindow, epoch: string): void {
  handle()
    .query("DELETE FROM answer_conversation_state WHERE key = ? AND memory_epoch = ?")
    .run(window.key, epoch);
}

function failureOf(reason: string | null): ReferenceFailure {
  return reason && VALIDITY_REASONS.has(reason) ? (reason as ReferenceFailure) : "snapshot-invalid";
}

interface ValidSnapshot {
  snapshot: AnswerSnapshot;
}

interface InvalidSnapshot {
  reason: ReferenceFailure;
}

function validSnapshot(input: ConversationStateInput, snapshotId: string, now: number, epoch: string): ValidSnapshot | InvalidSnapshot {
  const snapshot = readSnapshot(snapshotId);
  if (!snapshot) return { reason: "snapshot-missing" };
  const validity = snapshotValidity(snapshot, input.grant, epoch, now, input.allowTask);
  if (!validity.valid) return { reason: failureOf(validity.reason) };
  return { snapshot };
}

function inRange(position: number, count: number): boolean {
  return Number.isInteger(position) && position >= 1 && position <= count;
}

function uniquePositions(values: readonly number[], count: number, limit: number): number[] {
  const out: number[] = [];
  for (const value of values) {
    if (!inRange(value, count) || out.includes(value) || out.length >= limit) continue;
    out.push(value);
  }
  return out;
}

/** The positions to record. An absent list means the delivered view itself; a bogus one is dropped. */
/** Kinds that are a delivered list rather than one opened item or a comparison. */
const LIST_ANSWER_KINDS: ReadonlySet<ConversationAnswerKind> = new Set(["library", "list-followup", "reading-history"]);

/** Whether two recorded views show the same frozen list, in the same order, at the same positions. */
function sameShownList(entry: ConversationTopic, positions: readonly number[], snapshot: AnswerSnapshot): boolean {
  if (!LIST_ANSWER_KINDS.has(entry.kind) || entry.unavailable) return false;
  if (entry.positions.length !== positions.length) return false;
  const known = readSnapshot(entry.snapshotId);
  if (!known || known.intent !== snapshot.intent || known.ordering !== snapshot.ordering) return false;
  if (known.total !== snapshot.total || known.matched !== snapshot.matched || known.unit !== snapshot.unit) return false;
  return entry.positions.every((position, index) => {
    const left = known.items[position - 1];
    const right = snapshot.items[positions[index]! - 1];
    return !!left && !!right && left.key === right.key && left.version === right.version && left.title === right.title;
  });
}

function recordedPositions(values: readonly number[] | null | undefined, count: number, limit: number): number[] {
  if (values == null) {
    const all: number[] = [];
    for (let position = 1; position <= Math.min(count, limit); position += 1) all.push(position);
    return all;
  }
  return uniquePositions(values, count, limit);
}

function livePreference(preference: TemporaryAnswerPreference | null, now: number): TemporaryAnswerPreference | null {
  if (!preference || preference.expiresAt <= now || preference.remaining <= 0) return null;
  return preference;
}

function consumedPreference(preference: TemporaryAnswerPreference | null, now: number): TemporaryAnswerPreference | null {
  const live = livePreference(preference, now);
  if (!live) return null;
  const remaining = live.remaining - 1;
  return remaining > 0 ? { ...live, remaining } : null;
}

interface RevalidatedWindow {
  state: AnswerConversationState;
  dropped: DroppedConversationReference[];
}

/**
 * Rechecks every recorded snapshot before it can be used again.
 *
 * The check is the delivery check itself, not a lighter one: a snapshot whose grant, memory revision,
 * scope, source version or message row moved is marked unavailable whole. The whole view is refused
 * deliberately — resolving "the second one" against the surviving items would silently renumber the
 * list — and its slot is kept so the answers around it keep their offsets.
 *
 * A stored window written before the one-slot-per-kind rule may hold several deliveries of one answer.
 * The newest of them keeps the slot; the older duplicates are not carried forward, so a repeated
 * detail cannot keep crowding the view the person is trying to return to.
 */
function revalidate(stored: AnswerConversationState, input: ConversationStateInput, now: number, epoch: string): RevalidatedWindow {
  const checks = new Map<string, ValidSnapshot | InvalidSnapshot>();
  const dropped: DroppedConversationReference[] = [];
  const seen = new Set<string>();
  const drop = (scope: DroppedConversationReference["scope"], snapshotId: string, reason: ReferenceFailure) => {
    const id = `${scope}:${snapshotId}:${reason}`;
    if (seen.has(id)) return;
    seen.add(id);
    dropped.push({ scope, snapshotId, reason });
  };
  const snapshotOf = (snapshotId: string): ValidSnapshot | InvalidSnapshot => {
    const known = checks.get(snapshotId);
    if (known) return known;
    const valid = validSnapshot(input, snapshotId, now, epoch);
    checks.set(snapshotId, valid);
    return valid;
  };

  const topics: ConversationTopic[] = [];
  const topicSlots = new Set<string>();
  for (const topic of stored.topics.slice(0, CONVERSATION_LIMITS.topics * 2)) {
    if (topics.length >= CONVERSATION_LIMITS.topics) break;
    const slot = `${topic.snapshotId}\u0000${topic.kind}`;
    if (topicSlots.has(slot)) continue;
    topicSlots.add(slot);
    const valid = snapshotOf(topic.snapshotId);
    if ("reason" in valid) {
      drop("topic", topic.snapshotId, valid.reason);
      topics.push({
        snapshotId: topic.snapshotId,
        kind: topic.kind,
        intent: topic.intent,
        language: topic.language,
        positions: topic.positions,
        at: topic.at,
        unavailable: valid.reason,
      });
      continue;
    }
    topics.push({
      snapshotId: topic.snapshotId,
      kind: topic.kind,
      intent: topic.intent,
      language: topic.language,
      positions: uniquePositions(topic.positions, valid.snapshot.items.length, CONVERSATION_LIMITS.positionsPerTopic),
      at: topic.at,
    });
  }

  let focus: ConversationFocus | null = null;
  if (stored.focus) {
    const valid = snapshotOf(stored.focus.snapshotId);
    if ("reason" in valid) {
      drop("focus", stored.focus.snapshotId, valid.reason);
      focus = { ...stored.focus, unavailable: valid.reason };
    } else if (stored.focus.position != null && !inRange(stored.focus.position, valid.snapshot.items.length)) {
      drop("focus", stored.focus.snapshotId, "out-of-range");
      focus = { ...stored.focus, unavailable: "out-of-range" };
    } else focus = stored.focus;
  }

  let comparison: ConversationComparison | null = null;
  if (stored.comparison) {
    const valid = snapshotOf(stored.comparison.snapshotId);
    if ("reason" in valid) {
      drop("comparison", stored.comparison.snapshotId, valid.reason);
      comparison = { ...stored.comparison, unavailable: valid.reason };
    } else if (stored.comparison.positions.some((position) => !inRange(position, valid.snapshot.items.length))) {
      drop("comparison", stored.comparison.snapshotId, "out-of-range");
      comparison = { ...stored.comparison, unavailable: "out-of-range" };
    } else comparison = stored.comparison;
  }

  const corrections: ConversationCorrection[] = [];
  for (const correction of stored.corrections.slice(0, CONVERSATION_LIMITS.corrections)) {
    const valid = snapshotOf(correction.snapshotId);
    if ("reason" in valid) {
      drop("correction", correction.snapshotId, valid.reason);
      corrections.push({ ...correction, unavailable: valid.reason });
      continue;
    }
    if (!inRange(correction.position, valid.snapshot.items.length)) {
      drop("correction", correction.snapshotId, "out-of-range");
      corrections.push({ ...correction, unavailable: "out-of-range" });
      continue;
    }
    corrections.push(correction);
  }

  return {
    state: {
      ...stored,
      topics,
      focus,
      comparison,
      preference: livePreference(stored.preference, now),
      unresolved: stored.unresolved.slice(0, CONVERSATION_LIMITS.unresolved),
      corrections,
    },
    dropped,
  };
}

/** Reads and rechecks the window against the current grant and memory revision. */
export function readConversationState(input: ConversationStateInput): ConversationStateRead {
  const window = conversationWindow(input);
  const now = input.now ?? Date.now();
  const epoch = epochOf(input);
  const row = storedRow(window.key);
  const stored = row ? storedState(window, row) : null;
  if (!stored) return { window, state: emptyState(window, epoch, now), closed: null, dropped: [], restored: false };
  if (stored.memoryEpoch !== epoch) {
    closeStored(window, stored.memoryEpoch);
    return { window, state: emptyState(window, epoch, now), closed: "memory-changed", dropped: [], restored: false };
  }
  const checked = revalidate(stored, input, now, epoch);
  return { window, state: checked.state, closed: null, dropped: checked.dropped, restored: true };
}

function fingerprint(state: AnswerConversationState): string {
  const { revision, updatedAt, ...rest } = state;
  return JSON.stringify(rest);
}

function pruneRetention(now: number): void {
  handle()
    .query("DELETE FROM answer_conversation_state WHERE updated_at < ?")
    .run(now - CONVERSATION_LIMITS.retentionMs);
}

/**
 * Applies one change to the stored window.
 *
 * The mutation runs on a freshly read state, and the write is guarded by the row's revision. Two
 * writers that answered at the same moment therefore merge: the loser re-reads, applies its change to
 * the other writer's topics and keeps them. `mutate` returns its argument unchanged for a no-op.
 */
function updateState(
  input: ConversationStateInput,
  mutate: (current: AnswerConversationState) => AnswerConversationState,
): ConversationStateRead {
  const window = conversationWindow(input);
  const now = input.now ?? Date.now();
  const epoch = epochOf(input);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const row = storedRow(window.key);
    const stored = row ? storedState(window, row) : null;
    if (row && !stored) {
      // A row this module cannot parse is replaced, but only at the revision that was read.
      handle().query("DELETE FROM answer_conversation_state WHERE key = ? AND revision = ?").run(window.key, row.revision);
    }
    let closed: ReferenceFailure | null = null;
    let base: AnswerConversationState;
    let dropped: DroppedConversationReference[] = [];
    if (stored && stored.memoryEpoch !== epoch) {
      closeStored(window, stored.memoryEpoch);
      closed = "memory-changed";
      base = emptyState(window, epoch, now);
    } else if (stored) {
      const checked = revalidate(stored, input, now, epoch);
      base = checked.state;
      dropped = checked.dropped;
    } else {
      base = emptyState(window, epoch, now);
    }

    const next = mutate(base);
    const restored = Boolean(stored) && closed === null;
    if (next === base) return { window, state: base, closed, dropped, restored };
    if (restored && stored && fingerprint(base) === fingerprint(next)) {
      return { window, state: base, closed, dropped, restored };
    }

    const revision = (restored && stored ? stored.revision : 0) + 1;
    const saved: AnswerConversationState = {
      ...next,
      version: CONVERSATION_STATE_VERSION,
      key: window.key,
      owner: window.owner,
      device: window.device,
      channel: window.channel,
      context: window.context,
      memoryEpoch: epoch,
      revision,
      updatedAt: now,
    };
    const applied = restored && stored
      ? Number(
          handle()
            .query(
              `UPDATE answer_conversation_state SET memory_epoch = ?, revision = ?, updated_at = ?, data = ?
               WHERE key = ? AND revision = ?`,
            )
            .run(epoch, revision, now, JSON.stringify(saved), window.key, stored.revision).changes,
        ) > 0
      : Number(
          handle()
            .query(
              `INSERT OR IGNORE INTO answer_conversation_state
                 (key, owner, device, channel, context, memory_epoch, revision, updated_at, data)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(window.key, window.owner, window.device, window.channel, window.context, epoch, revision, now, JSON.stringify(saved)).changes,
        ) > 0;
    if (applied) {
      pruneRetention(now);
      return { window, state: saved, closed, dropped, restored };
    }
    // Another writer moved the row between the read and the guarded write. Re-read and merge.
  }
  return readConversationState(input);
}

/**
 * Records a delivered answer. This is the post-delivery call: the conversation's focus becomes what
 * the person is now looking at, and the previous answer stays on the stack as an addressable topic.
 *
 * A delivery with no snapshot, or one whose snapshot no longer revalidates, still moves the focus: an
 * ordinal typed next refers to what is on screen, not to an older list the person has left behind.
 */
export function recordAnswerDelivery(input: ConversationStateInput, delivery: AnswerDeliveryObservation): ConversationStateRead {
  const now = input.now ?? Date.now();
  const at = delivery.at ?? now;
  const epoch = epochOf(input);
  return updateState(input, (current) => {
    const preference = consumedPreference(current.preference, now);
    const snapshotId = delivery.snapshotId?.trim() ?? "";
    const cleared = preference === current.preference && !current.focus && !current.comparison;
    if (!snapshotId) return cleared ? current : { ...current, focus: null, comparison: null, preference };
    const valid = validSnapshot(input, snapshotId, now, epoch);
    if ("reason" in valid) return cleared ? current : { ...current, focus: null, comparison: null, preference };
    const snapshot = valid.snapshot;
    const compared = delivery.comparison ? uniquePositions(delivery.comparison, snapshot.items.length, CONVERSATION_LIMITS.comparisonPositions) : [];
    // A comparison's body showed the compared items, not the whole list, so they are what the topic
    // records when the caller did not name the shown positions itself.
    const shown = delivery.positions ?? (compared.length >= 2 ? compared : null);
    const positions = recordedPositions(shown, snapshot.items.length, CONVERSATION_LIMITS.positionsPerTopic);
    const topic: ConversationTopic = {
      snapshotId: snapshot.id,
      kind: delivery.kind,
      intent: snapshot.intent,
      language: delivery.language,
      positions,
      at,
    };
    // One delivered answer is one addressable topic. A list and a detail over the same snapshot
    // are different answers, but a repeat of either kind updates its own slot instead of adding a
    // new one. Without that, opening several items of one list fills the bounded stack with detail
    // slots and evicts the lists the person is moving between.
    //
    // A list re-presented in another layout is a new frozen snapshot with the same ordering, items
    // and shown positions. It is still the same list, so it replaces the old list slot instead of
    // taking a second one; an unavailable slot is never replaced or re-pointed this way.
    const duplicate = current.topics.findIndex((entry) =>
      (entry.snapshotId === snapshot.id && entry.kind === topic.kind) || sameShownList(entry, positions, snapshot),
    );
    const topics = [topic, ...current.topics.filter((_, index) => index !== duplicate)].slice(0, CONVERSATION_LIMITS.topics);
    const focus: ConversationFocus = {
      snapshotId: snapshot.id,
      kind: delivery.kind,
      intent: snapshot.intent,
      position: positions.length === 1 ? positions[0]! : null,
      at,
    };
    const comparison = compared.length >= 2 ? { snapshotId: snapshot.id, positions: compared, at } : null;
    return { ...current, topics, focus, comparison, preference };
  });
}

function preferenceValueIsValid(value: AnswerPreferenceValue): boolean {
  if (value.kind === "language") return value.value === "zh" || value.value === "en";
  return value.kind === "brevity" && value.value === "brief";
}

/** Records a preference for the next answer only. It is consumed by the next delivery or by time. */
export function recordTemporaryAnswerPreference(input: ConversationStateInput, request: TemporaryPreferenceRequest): ConversationStateRead {
  if (!request?.value || !preferenceValueIsValid(request.value)) return readConversationState(input);
  const now = input.now ?? Date.now();
  const at = request.at ?? now;
  const uses = Math.max(
    1,
    Math.min(Math.trunc(Number(request.uses ?? CONVERSATION_LIMITS.preferenceUses)) || 1, CONVERSATION_LIMITS.preferenceMaxUses),
  );
  const ttl = Math.max(1, Math.min(Math.trunc(Number(request.ttlMs ?? CONVERSATION_LIMITS.preferenceMs)) || CONVERSATION_LIMITS.preferenceMs, CONVERSATION_LIMITS.preferenceMaxMs));
  return updateState(input, (current) => ({
    ...current,
    preference: { value: request.value, expiresAt: at + ttl, remaining: uses, at },
  }));
}

/** The positions the delivered answer actually showed for this snapshot. */
function shownPositions(state: AnswerConversationState, snapshotId: string, kind: ConversationAnswerKind): number[] {
  const list = state.topics.find((topic) => topic.snapshotId === snapshotId && !topic.unavailable && LIST_ANSWER_KINDS.has(topic.kind));
  if (list?.positions.length) return list.positions;
  return state.topics.find((topic) => topic.snapshotId === snapshotId && topic.kind === kind && !topic.unavailable)?.positions ?? [];
}

/** Whether a position is one the answer displayed, not merely one the snapshot happens to hold. */
function displayedPosition(state: AnswerConversationState, snapshotId: string, kind: ConversationAnswerKind, position: number): boolean {
  const shown = shownPositions(state, snapshotId, kind);
  return !shown.length || shown.includes(position);
}

function resolvedItem(snapshot: AnswerSnapshot, position: number): ResolvedConversationItem | null {
  const item = snapshot.items[position - 1];
  if (!item) return null;
  return { snapshotId: snapshot.id, position, key: item.key, title: item.title, objectKind: item.objectKind, scope: item.scope };
}

function failure(
  input: ConversationStateInput,
  read: ConversationStateRead,
  reference: ConversationReference,
  reason: ReferenceFailure,
  snapshotId: string | null,
  position: number | null,
  offset: number | null,
  now: number,
): ConversationReferenceOutcome {
  // A closed window has no state to record into. Writing an old snapshot id into a new memory
  // revision would make the next read claim a reference the person never made in it.
  if (read.closed) {
    return { reference, ok: false, reason, snapshotId, intent: null, items: [], state: read };
  }
  const entry: UnresolvedConversationReference = { reference: reference.kind, snapshotId, position, offset, reason, at: now };
  const state = updateState(input, (current) => {
    const same = (existing: UnresolvedConversationReference) =>
      existing.reference === entry.reference &&
      existing.snapshotId === entry.snapshotId &&
      existing.position === entry.position &&
      existing.offset === entry.offset &&
      existing.reason === entry.reason;
    const unresolved = [entry, ...current.unresolved.filter((existing) => !same(existing))].slice(0, CONVERSATION_LIMITS.unresolved);
    return { ...current, unresolved };
  });
  return { reference, ok: false, reason, snapshotId, intent: null, items: [], state };
}

/**
 * Resolves one structured follow-up against the recorded window and records what happened.
 *
 * The caller supplies the reference the semantic decision produced; this function never reads the
 * person's words. A failed reference is recorded (bounded, deduplicated on its target and reason) so
 * the next turn can see that "the fourth one" did not exist. A resolved correction moves the focus
 * and is kept as history. No position is clamped and no newer snapshot is substituted.
 */
export function resolveConversationReference(
  input: ConversationStateInput,
  reference: ConversationReference,
): ConversationReferenceOutcome {
  const now = input.now ?? Date.now();
  const read = readConversationState(input);
  if (read.closed) {
    return { reference, ok: false, reason: read.closed, snapshotId: null, intent: null, items: [], state: read };
  }
  const state = read.state;

  let snapshotId: string | null = null;
  let position: number | null = null;
  let positions: number[] = [];

  switch (reference.kind) {
    case "focus": {
      if (!state.focus) return failure(input, read, reference, "no-focus", null, null, null, now);
      if (state.focus.unavailable) return failure(input, read, reference, state.focus.unavailable, state.focus.snapshotId, null, null, now);
      snapshotId = state.focus.snapshotId;
      position = state.focus.position;
      if (position != null) positions = [position];
      else {
        const sameKind = state.topics.find((topic) => topic.snapshotId === snapshotId && topic.kind === state.focus?.kind);
        const newest = sameKind ?? state.topics.find((topic) => topic.snapshotId === snapshotId);
        positions = newest?.positions ?? [];
      }
      break;
    }
    case "ordinal": {
      if (!state.focus) return failure(input, read, reference, "no-focus", null, reference.ordinal, null, now);
      if (state.focus.unavailable) {
        return failure(input, read, reference, state.focus.unavailable, state.focus.snapshotId, reference.ordinal, null, now);
      }
      snapshotId = state.focus.snapshotId;
      position = reference.ordinal;
      if (!displayedPosition(state, snapshotId, state.focus.kind, position)) {
        return failure(input, read, reference, "out-of-range", snapshotId, position, null, now);
      }
      break;
    }
    case "topic": {
      if (!Number.isInteger(reference.offset) || reference.offset < 1) {
        return failure(input, read, reference, "out-of-range", null, null, reference.offset, now);
      }
      const topic = state.topics[reference.offset - 1];
      if (!topic) {
        return failure(input, read, reference, state.topics.length ? "out-of-range" : "no-focus", null, null, reference.offset, now);
      }
      if (topic.unavailable) {
        return failure(input, read, reference, topic.unavailable, topic.snapshotId, null, reference.offset, now);
      }
      snapshotId = topic.snapshotId;
      positions = [...topic.positions];
      break;
    }
    case "comparison": {
      if (!state.comparison) return failure(input, read, reference, "no-comparison", null, null, null, now);
      if (state.comparison.unavailable) {
        return failure(input, read, reference, state.comparison.unavailable, state.comparison.snapshotId, null, null, now);
      }
      snapshotId = state.comparison.snapshotId;
      positions = [...state.comparison.positions];
      break;
    }
    case "comparison-member": {
      if (!state.comparison) return failure(input, read, reference, "no-comparison", null, null, null, now);
      if (state.comparison.unavailable) {
        return failure(input, read, reference, state.comparison.unavailable, state.comparison.snapshotId, reference.index, null, now);
      }
      snapshotId = state.comparison.snapshotId;
      const target = Number.isInteger(reference.index) && reference.index >= 1 ? state.comparison.positions[reference.index - 1] : undefined;
      if (target == null) return failure(input, read, reference, "out-of-range", snapshotId, reference.index, null, now);
      position = target;
      positions = [target];
      break;
    }
    case "correction": {
      if (!state.focus) return failure(input, read, reference, "no-focus", null, reference.ordinal, null, now);
      if (state.focus.unavailable) {
        return failure(input, read, reference, state.focus.unavailable, state.focus.snapshotId, reference.ordinal, null, now);
      }
      snapshotId = state.focus.snapshotId;
      position = reference.ordinal;
      if (!displayedPosition(state, snapshotId, state.focus.kind, position)) {
        return failure(input, read, reference, "out-of-range", snapshotId, position, null, now);
      }
      break;
    }
  }

  const snapshot = snapshotId ? readSnapshot(snapshotId) : null;
  if (!snapshot) return failure(input, read, reference, "snapshot-missing", snapshotId, position, reference.kind === "topic" ? reference.offset : null, now);

  const wanted = position != null ? [position] : positions;
  if (!wanted.length) {
    const all: number[] = [];
    for (let index = 1; index <= Math.min(snapshot.items.length, CONVERSATION_LIMITS.positionsPerTopic); index += 1) all.push(index);
    wanted.push(...all);
  }
  const items: ResolvedConversationItem[] = [];
  for (const wantedPosition of wanted) {
    if (!inRange(wantedPosition, snapshot.items.length)) {
      return failure(input, read, reference, "out-of-range", snapshot.id, wantedPosition, reference.kind === "topic" ? reference.offset : null, now);
    }
    const item = resolvedItem(snapshot, wantedPosition);
    if (!item) return failure(input, read, reference, "out-of-range", snapshot.id, wantedPosition, reference.kind === "topic" ? reference.offset : null, now);
    if (!items.some((existing) => existing.position === item.position)) items.push(item);
  }

  const offset = reference.kind === "topic" ? reference.offset : null;
  let stateRead = read;
  if (reference.kind === "correction" && position != null) {
    const previous = state.focus?.position ?? null;
    const correction: ConversationCorrection = { snapshotId: snapshot.id, position, previous, at: now };
    stateRead = updateState(input, (current) => {
      const corrections = [
        correction,
        ...current.corrections.filter(
          (existing) => !(existing.snapshotId === correction.snapshotId && existing.position === correction.position && existing.previous === correction.previous),
        ),
      ].slice(0, CONVERSATION_LIMITS.corrections);
      const focus = current.focus && current.focus.snapshotId === snapshot.id ? { ...current.focus, position, at: now } : current.focus;
      return { ...current, corrections, focus };
    });
  } else {
    // A reference that now resolves is no longer unresolved; the stale entry must not keep warning
    // the planner about a target the person has since named successfully. An entry recorded when the
    // target was unknown (no snapshot, no focus) is cleared by the reference and position alone.
    const snapshotOfTarget = snapshot.id;
    stateRead = updateState(input, (current) => {
      const unresolved = current.unresolved.filter(
        (existing) =>
          !(
            existing.reference === reference.kind &&
            existing.position === position &&
            existing.offset === offset &&
            (existing.snapshotId == null || existing.snapshotId === snapshotOfTarget)
          ),
      );
      return unresolved.length === current.unresolved.length ? current : { ...current, unresolved };
    });
  }

  return { reference, ok: true, reason: null, snapshotId: snapshot.id, intent: snapshot.intent, items, state: stateRead };
}

export interface ProjectionItem {
  /** The 1-based position in the snapshot. */
  position: number;
  /** The snapshot's own label, clipped. It is not new text and not a message body. */
  title: string;
  /** A verified bibliographic identity (`doi:...`), never a URL or a title, when the record has one. */
  identity?: string;
}

export interface ProjectionTopic {
  snapshotId: string;
  kind: ConversationAnswerKind;
  intent: AnswerIntent;
  positions: number[];
  /** How many items the recorded view held, so "these 13" can be checked against it. */
  total: number | null;
  at: number;
  items: ProjectionItem[];
  /** Set when the view is still in the stack but no longer usable. It contributes no titles. */
  unavailable?: ReferenceFailure;
}

export interface ProjectionComparison {
  snapshotId: string;
  positions: number[];
  items: ProjectionItem[];
  unavailable?: ReferenceFailure;
}

export interface ProjectionUnresolved {
  reference: ConversationReferenceKind;
  position: number | null;
  offset: number | null;
  reason: ReferenceFailure;
}

/**
 * The bounded form a planner may receive.
 *
 * It names what is on screen well enough to turn "the second one" or "those two" into a structured
 * reference, and nothing else: snapshot ids, 1-based positions, the record's own titles, the live
 * preference and the unresolved targets. There is no message body and no excerpt, and `truncated`
 * says when the bound cut something.
 */
export interface ConversationProjection {
  window: ConversationWindow;
  memoryEpoch: string;
  topics: ProjectionTopic[];
  focus: {
    snapshotId: string;
    /** The delivered answer kind the focus belongs to; a list and its detail share a snapshot. */
    kind: ConversationAnswerKind;
    position: number | null;
    title: string | null;
    unavailable?: ReferenceFailure;
  } | null;
  comparison: ProjectionComparison | null;
  preference: TemporaryAnswerPreference | null;
  unresolved: ProjectionUnresolved[];
  text: string;
  truncated: boolean;
}

function projectionItems(snapshot: AnswerSnapshot, positions: readonly number[], cut: () => void): ProjectionItem[] {
  const out: ProjectionItem[] = [];
  for (const position of positions.slice(0, CONVERSATION_LIMITS.projectionItems)) {
    const item = snapshot.items[position - 1];
    if (!item) continue;
    const title = clip(item.title, CONVERSATION_LIMITS.projectionTitleChars);
    if (title.length < clean(item.title).length) cut();
    const identity = item.identity.verified && item.identity.kind !== "url" && item.identity.kind !== "title"
      ? `${item.identity.kind}:${item.identity.value}`
      : null;
    out.push({ position, title, ...(identity ? { identity } : {}) });
  }
  return out;
}

export function conversationProjection(input: ConversationStateInput): ConversationProjection {
  const read = readConversationState(input);
  const state = read.state;
  let truncated = state.topics.length > CONVERSATION_LIMITS.projectionTopics;

  const topics: ProjectionTopic[] = [];
  for (const topic of state.topics.slice(0, CONVERSATION_LIMITS.projectionTopics)) {
    if (topic.unavailable) {
      // An unusable view keeps its slot and its id, but contributes no title: a withdrawn message or a
      // removed source must not be quoted from the window that recorded it.
      topics.push({
        snapshotId: topic.snapshotId,
        kind: topic.kind,
        intent: topic.intent,
        positions: [...topic.positions],
        total: null,
        at: topic.at,
        items: [],
        unavailable: topic.unavailable,
      });
      continue;
    }
    const snapshot = readSnapshot(topic.snapshotId);
    const positions = topic.positions.length
      ? topic.positions
      : snapshot
        ? snapshot.items.slice(0, CONVERSATION_LIMITS.projectionItems).map((_, index) => index + 1)
        : [];
    if (topic.positions.length > CONVERSATION_LIMITS.projectionItems) truncated = true;
    const items = snapshot ? projectionItems(snapshot, positions, () => { truncated = true; }) : [];
    if (items.length < positions.length) truncated = true;
    topics.push({
      snapshotId: topic.snapshotId,
      kind: topic.kind,
      intent: topic.intent,
      positions,
      total: snapshot ? snapshot.items.length : null,
      at: topic.at,
      items,
    });
  }

  let focus: ConversationProjection["focus"] = null;
  if (state.focus) {
    if (state.focus.unavailable) {
      focus = {
        snapshotId: state.focus.snapshotId,
        kind: state.focus.kind,
        position: state.focus.position,
        title: null,
        unavailable: state.focus.unavailable,
      };
    } else {
      const snapshot = readSnapshot(state.focus.snapshotId);
      const item = snapshot && state.focus.position != null ? snapshot.items[state.focus.position - 1] : undefined;
      focus = {
        snapshotId: state.focus.snapshotId,
        kind: state.focus.kind,
        position: state.focus.position,
        title: item ? clip(item.title, CONVERSATION_LIMITS.projectionTitleChars) : null,
      };
    }
  }

  let comparison: ProjectionComparison | null = null;
  if (state.comparison) {
    if (state.comparison.unavailable) {
      comparison = {
        snapshotId: state.comparison.snapshotId,
        positions: [...state.comparison.positions],
        items: [],
        unavailable: state.comparison.unavailable,
      };
    } else {
      const snapshot = readSnapshot(state.comparison.snapshotId);
      comparison = {
        snapshotId: state.comparison.snapshotId,
        positions: [...state.comparison.positions],
        items: snapshot ? projectionItems(snapshot, state.comparison.positions, () => { truncated = true; }) : [],
      };
      if (comparison.items.length < state.comparison.positions.length) truncated = true;
    }
  }

  const unresolved: ProjectionUnresolved[] = state.unresolved.slice(0, CONVERSATION_LIMITS.unresolved).map((entry) => ({
    reference: entry.reference,
    position: entry.position,
    offset: entry.offset,
    reason: entry.reason,
  }));

  const text = projectionText({ topics, focus, comparison, preference: state.preference, unresolved }, () => {
    truncated = true;
  });

  return {
    window: read.window,
    memoryEpoch: state.memoryEpoch,
    topics,
    focus,
    comparison,
    preference: state.preference,
    unresolved,
    text,
    truncated,
  };
}

function projectionText(
  projection: Pick<ConversationProjection, "topics" | "focus" | "comparison" | "preference" | "unresolved">,
  cut: () => void,
): string {
  let budget = CONVERSATION_LIMITS.projectionChars;
  const lines: string[] = [];
  const push = (line: string) => {
    if (budget <= 0) {
      cut();
      return;
    }
    const next = line.length > budget ? `${line.slice(0, Math.max(0, budget - 1))}…` : line;
    if (next.length < line.length) cut();
    lines.push(next);
    budget -= next.length + 1;
  };
  const positions = (values: readonly number[]) => values.map((value) => `#${value}`).join(", ");
  if (!projection.topics.length && !projection.preference && !projection.unresolved.length) return "";
  if (projection.topics.length) {
    push("Last answers (newest first):");
    projection.topics.forEach((topic, index) => {
      if (topic.unavailable) {
        push(`  ${index + 1}. ${topic.kind} · ${topic.intent} · unavailable (${topic.unavailable}) · ${topic.snapshotId}`);
        return;
      }
      const size = topic.total != null ? ` of ${topic.total}` : "";
      const shown = topic.positions.length ? `shows ${positions(topic.positions)}${size}` : `whole view${size}`;
      push(`  ${index + 1}. ${topic.kind} · ${topic.intent} · ${shown} · ${topic.snapshotId}`);
      for (const item of topic.items) push(`     #${item.position} ${item.title}`);
    });
  }
  if (projection.focus) {
    if (projection.focus.unavailable) {
      push(`Focus: unavailable (${projection.focus.unavailable}) · ${projection.focus.snapshotId}`);
    } else {
      const at = projection.focus.position != null ? `#${projection.focus.position}` : "list";
      push(`Focus: ${at} of ${projection.focus.snapshotId}${projection.focus.title ? ` · ${projection.focus.title}` : ""}`);
    }
  }
  if (projection.comparison) {
    if (projection.comparison.unavailable) {
      push(`Comparison: unavailable (${projection.comparison.unavailable}) · ${projection.comparison.snapshotId}`);
    } else {
      push(`Comparison: ${positions(projection.comparison.positions)} of ${projection.comparison.snapshotId}`);
      for (const item of projection.comparison.items) push(`     #${item.position} ${item.title}`);
    }
  }
  if (projection.preference) {
    const value = projection.preference.value;
    const label = value.kind === "language" ? `language=${value.value}` : `brevity=${value.value}`;
    push(`Temporary preference: ${label} (${projection.preference.remaining} answer(s) left)`);
  }
  for (const entry of projection.unresolved) {
    const target = entry.position != null ? `#${entry.position}` : entry.offset != null ? `offset ${entry.offset}` : "target";
    push(`Unresolved: ${entry.reference} ${target} (${entry.reason})`);
  }
  return lines.join("\n");
}

/** For tests and a controlled reset: removes this window (optionally only at one memory revision). */
export function clearConversationState(input: ConversationStateInput): void {
  const window = conversationWindow(input);
  const epoch = input.memoryEpoch?.trim();
  if (epoch) {
    handle().query("DELETE FROM answer_conversation_state WHERE key = ? AND memory_epoch = ?").run(window.key, epoch);
    return;
  }
  handle().query("DELETE FROM answer_conversation_state WHERE key = ?").run(window.key);
}

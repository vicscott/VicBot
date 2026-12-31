/**
 * Client-side send outbox. A message is written to IndexedDB before its network attempt, so a
 * reload, a closed tab or a lost response leaves a visible record instead of a vanished draft.
 *
 * Retrying always uses the same idempotency id and the original, immutable request. An item is
 * bound to the device id that composed or first attempted it; re-pairing therefore cannot replay
 * the message under a different device. Interrupts and other authority-changing events are not
 * queued. There is no background sync: a person presses Retry.
 */

export const OUTBOX_VERSION = 1;
export const OUTBOX_LIMIT = 20;
export const OUTBOX_ITEM_BYTES = 150_000;
export const OUTBOX_TOTAL_BYTES = 1_500_000;
export const OUTBOX_TEXT_CHARS = 100_000;

export type OutboxState = "pending" | "sending" | "uncertain" | "rejected" | "blocked";

/** The complete `/v1/events` say payload, preserved exactly as first composed. */
export interface OutboxPayload {
  type: "say";
  text: string;
  /** A share-sheet item: the server files its links instead of turning the text into a task. */
  source?: "share";
  [key: string]: unknown;
}

export interface OutboxItem {
  receipt?: { id: string; state: 'queued' | 'running' | 'failed' | 'cancelled'; attempt: number; reason?: string | null };
  version: 1;
  /** Server idempotency id. Never regenerated on retry. */
  id: string;
  /** Incremented by each successful storage update; compare-and-set rejects a stale tab. */
  revision: number;
  createdAt: number;
  updatedAt: number;
  state: OutboxState;
  payload: OutboxPayload;
  /** Actor device id bound at queue time, or null until the first attempt can learn it. */
  device: string | null;
  /** True once a request may have reached the daemon. */
  attempted: boolean;
  /** Human-readable destination captured when the message was written. */
  target: string;
  /** Display names only; the attachment ids live in the payload. */
  attachmentNames: string[];
  error: string | null;
}

export interface NewOutboxItem {
  id: string;
  payload: OutboxPayload;
  target: string;
  device: string | null;
  attachmentNames?: string[];
  now?: number;
}

export type IdentityCheck = { ok: true; bind: boolean } | { ok: false; reason: string };

const STATES: readonly OutboxState[] = ["pending", "sending", "uncertain", "rejected", "blocked"];

function bytes(text: string): number {
  try {
    return new TextEncoder().encode(text).byteLength;
  } catch {
    return text.length;
  }
}

function itemBytes(item: OutboxItem): number {
  try {
    return bytes(JSON.stringify(item));
  } catch {
    return OUTBOX_ITEM_BYTES + 1;
  }
}

export function outboxBytes(items: readonly OutboxItem[]): number {
  return items.reduce((sum, item) => sum + itemBytes(item), 0);
}

/** Why a payload cannot be queued, or null when it can. */
export function outboxProblem(payload: OutboxPayload, opts: { interrupt?: boolean } = {}): string | null {
  if (opts.interrupt) return "Interrupts are sent immediately and are not queued.";
  if (!payload || payload.type !== "say") return "Only ordinary messages can be queued.";
  if (typeof payload.text !== "string" || !payload.text.trim()) return "The message is empty.";
  if (payload.text.length > OUTBOX_TEXT_CHARS) return `The message is longer than ${OUTBOX_TEXT_CHARS.toLocaleString()} characters.`;
  let encoded = "";
  try {
    encoded = JSON.stringify(payload);
  } catch {
    return "The message could not be serialized.";
  }
  if (bytes(encoded) > OUTBOX_ITEM_BYTES) return "The message is too large to keep in the outbox.";
  return null;
}

function clonePayload(payload: OutboxPayload): OutboxPayload {
  try {
    return structuredClone(payload);
  } catch {
    return JSON.parse(JSON.stringify(payload)) as OutboxPayload;
  }
}

export function createOutboxItem(input: NewOutboxItem): OutboxItem {
  const now = input.now ?? Date.now();
  const item: OutboxItem = {
    version: OUTBOX_VERSION,
    id: input.id,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    state: "pending",
    payload: clonePayload(input.payload),
    device: input.device,
    attempted: false,
    target: input.target.slice(0, 300),
    attachmentNames: (input.attachmentNames ?? []).filter((name) => typeof name === "string").slice(0, 20).map((name) => name.slice(0, 200)),
    error: null,
  };
  const problem = outboxProblem(item.payload);
  if (problem) throw new Error(problem);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(item.id)) throw new Error("the outbox id is invalid");
  if (itemBytes(item) > OUTBOX_ITEM_BYTES) throw new Error("The message is too large to keep in the outbox.");
  return item;
}

/** Validates one stored row. A malformed row is ignored rather than guessed at. */
export function readOutboxItem(raw: unknown): OutboxItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== OUTBOX_VERSION) return null;
  if (typeof r.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(r.id)) return null;
  const revision = r.revision === undefined ? 0 : r.revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) return null;
  if (!Number.isFinite(r.createdAt) || (r.createdAt as number) <= 0) return null;
  if (!Number.isFinite(r.updatedAt) || (r.updatedAt as number) < (r.createdAt as number)) return null;
  if (typeof r.state !== "string" || !STATES.includes(r.state as OutboxState)) return null;
  if (!r.payload || typeof r.payload !== "object" || Array.isArray(r.payload)) return null;
  const payload = r.payload as Record<string, unknown>;
  if (payload.type !== "say" || typeof payload.text !== "string" || !payload.text.trim()) return null;
  if (payload.text.length > OUTBOX_TEXT_CHARS) return null;
  if (r.device !== null && (typeof r.device !== "string" || r.device.length > 200)) return null;
  if (typeof r.attempted !== "boolean") return null;
  if (typeof r.target !== "string") return null;
  if (!Array.isArray(r.attachmentNames) || r.attachmentNames.some((name) => typeof name !== "string")) return null;
  if (r.error !== null && typeof r.error !== "string") return null;
  const item: OutboxItem = {
    version: OUTBOX_VERSION,
    id: r.id,
    revision: revision as number,
    createdAt: r.createdAt as number,
    updatedAt: r.updatedAt as number,
    ...(r.receipt && typeof r.receipt === 'object' && (r.receipt as {id?:unknown}).id === r.id ? {receipt:r.receipt as OutboxItem['receipt']} : {}),
    state: r.state as OutboxState,
    payload: payload as OutboxPayload,
    device: (r.device as string | null) ?? null,
    attempted: r.attempted,
    target: r.target.slice(0, 300),
    attachmentNames: (r.attachmentNames as string[]).slice(0, 20).map((name) => name.slice(0, 200)),
    error: (r.error as string | null) ?? null,
  };
  if (itemBytes(item) > OUTBOX_ITEM_BYTES) return null;
  return item;
}

/**
 * Normalizes all stored rows: drops malformed entries, deduplicates by id, sorts by age and caps
 * the queue. A row left in `sending` by a closed page becomes `uncertain`, because the request may
 * have reached the daemon even though this page never saw the response.
 */
export function normalizeOutbox(
  raw: readonly unknown[],
  opts: { recoverSending?: (item: OutboxItem) => boolean } = {},
): { items: OutboxItem[]; dropped: number; recovered: string[] } {
  const recoverSending = opts.recoverSending ?? (() => true);
  const byId = new Map<string, OutboxItem>();
  const recovered: string[] = [];
  let dropped = 0;
  for (const row of raw) {
    const item = readOutboxItem(row);
    if (!item) {
      dropped++;
      continue;
    }
    if (byId.has(item.id)) {
      dropped++;
      continue;
    }
    if (item.state === "sending" && recoverSending(item)) {
      item.state = "uncertain";
      item.attempted = true;
      item.error = "The page closed while this was sending, so delivery is unknown. Check the conversation before retrying.";
      item.updatedAt = Date.now();
      recovered.push(item.id);
    }
    byId.set(item.id, item);
  }
  const sorted = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const items: OutboxItem[] = [];
  let total = 0;
  for (const item of sorted) {
    if (items.length >= OUTBOX_LIMIT) {
      dropped++;
      continue;
    }
    const size = itemBytes(item);
    if (total + size > OUTBOX_TOTAL_BYTES) {
      dropped++;
      continue;
    }
    total += size;
    items.push(item);
  }
  return { items, dropped, recovered };
}

/** Adds a new item; a duplicate id or a full queue is refused rather than silently dropped. */
export function addOutbox(items: readonly OutboxItem[], item: OutboxItem): { items: OutboxItem[]; ok: true } | { items: OutboxItem[]; ok: false; reason: string } {
  if (items.some((existing) => existing.id === item.id)) return { items: [...items], ok: false, reason: "That message is already in the outbox." };
  if (items.length >= OUTBOX_LIMIT) return { items: [...items], ok: false, reason: `The outbox holds at most ${OUTBOX_LIMIT} messages. Retry or discard one first.` };
  if (outboxBytes(items) + itemBytes(item) > OUTBOX_TOTAL_BYTES) return { items: [...items], ok: false, reason: "The outbox is full. Retry or discard a saved message first." };
  return { items: [...items, item], ok: true };
}

export function updateOutboxItem(items: readonly OutboxItem[], id: string, patch: Partial<Pick<OutboxItem, "state" | "device" | "attempted" | "error">>, now = Date.now()): OutboxItem[] {
  return items.map((item) => (item.id === id ? { ...item, ...patch, revision: item.revision + 1, updatedAt: now } : item));
}

export function clearDeliveryNotice(nodes: Iterable<{dataset:{deliveryId?:string};remove():void}>, id:string):void {
  for(const node of nodes) if(node.dataset.deliveryId===id) node.remove();
}

export function removeOutbox(items: readonly OutboxItem[], id: string): OutboxItem[] {
  return items.filter((item) => item.id !== id);
}

/**
 * The state a failed attempt leaves behind. Once a request may have reached the daemon, a later
 * offline check, 401 or 4xx must not turn "delivery unknown" into "not sent": only an idempotent
 * success (or a definitive response before any attempt) resolves that uncertainty.
 */
export function failedAttemptOutcome(
  prior: Pick<OutboxItem, "state" | "attempted">,
  failure: { state: "pending" | "rejected"; error: string; unknownError: string },
): Pick<OutboxItem, "state" | "attempted" | "error"> {
  const mayHaveLanded = prior.attempted || prior.state === "uncertain" || prior.state === "sending";
  if (mayHaveLanded) return { state: "uncertain", attempted: true, error: failure.unknownError };
  return { state: failure.state, attempted: prior.attempted, error: failure.error };
}

export function retryable(item: Pick<OutboxItem, "state">): boolean {
  return item.state === "pending" || item.state === "uncertain";
}

// Allow the 90s intake budget plus transport time. A new Talk first posts its own event.
export const EVENT_TIMEOUT_MS = 105_000;
export const OUTBOX_SENDING_STALE_MS = EVENT_TIMEOUT_MS * 2 + 15_000;

/**
 * A row can be attempted if it is pending/uncertain, or if it has been stuck in `sending` long
 * enough that the page which claimed it is probably gone. A recent `sending` row is left alone.
 */
export function outboxRetryAllowed(item: Pick<OutboxItem, "state" | "updatedAt">, now = Date.now()): boolean {
  if (retryable(item)) return true;
  return item.state === "sending" && now - item.updatedAt > OUTBOX_SENDING_STALE_MS;
}

/** Whether this message may be replayed under the currently authenticated device. */
export function checkOutboxIdentity(item: Pick<OutboxItem, "device">, currentDevice: string | null): IdentityCheck {
  if (!currentDevice) return { ok: false, reason: "This device is not paired yet. Pair it, then retry." };
  if (!item.device) return { ok: true, bind: true };
  if (item.device !== currentDevice) {
    return {
      ok: false,
      reason: "This message was saved by a different paired device. It will not be replayed under this one; copy its text or discard it.",
    };
  }
  return { ok: true, bind: false };
}

/** A stable summary for the UI; states are deliberately not collapsed into "failed". */
export function outboxStateLabel(state: OutboxState): string {
  switch (state) {
    case "pending":
      return "Not sent";
    case "sending":
      return "Sending…";
    case "uncertain":
      return "Delivery unknown";
    case "rejected":
      return "Not accepted";
    case "blocked":
      return "Needs attention";
  }
}

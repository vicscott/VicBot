import type { Attachment, Quote, Task, ThreadRow } from "../../src/types";
import { createOutboxItem, EVENT_TIMEOUT_MS, normalizeOutbox, OUTBOX_SENDING_STALE_MS, outboxRetryAllowed, type OutboxItem } from "../outbox";
import { openOutboxStore, type OutboxStore } from "../outbox-store";
import { api, storageScope, token } from "./connection";
import { deliver, homeOf } from "./deliver";
import { uuid } from './uuid';
import { errorText, toast, tr } from "./dom";
import { ask } from "./kit";
import { addRow, addTask, changed, conversationOfTask, data, refreshConversation, type Meta } from "./store";
import { sent } from "./trace";

export interface Message {
  text: string;
  quote?: Quote | null;
  files?: Attachment[];
  /** Whatever else the daemon takes with a message: route, effort, browser, snapshot, source. */
  more?: Record<string, unknown>;
  /** Fixed when the same message could be handed over twice, as a phone's share sheet can do. */
  id?: string;
}

let items: OutboxItem[] = [];
/** Talks opened by a message that is still on its way, and who wants to know. */
const opened = new Map<string, string>();
const openers = new Map<string, (conversationId: string) => void>();
const inFlight = new Set<string>();
/** Messages this device could not store, which the person chose to send all the same. */
const unsaved = new Set<string>();
/**
 * Conversations whose latest person message was accepted by intake and is waiting for the
 * worker to start or deliver a reply. Bridges the gap between outbox drop and task `working`.
 */
const AWAITING_TTL_MS = 90_000;
const ACTIVE_TASK_STATUSES = new Set<Task["status"]>(["queued", "working", "verifying", "waiting_child"]);
const awaiting = new Map<string, { sinceRowId: number; sinceUpdatedAt: number; at: number; timer: Timer }>();

function clearAwaiting(conversationId: string): void {
  const entry = awaiting.get(conversationId);
  if (!entry) return;
  clearTimeout(entry.timer);
  awaiting.delete(conversationId);
}

function markAwaiting(conversationId: string, sinceRowId: number, sinceUpdatedAt = 0): void {
  clearAwaiting(conversationId);
  const timer = setTimeout(() => {
    awaiting.delete(conversationId);
    changed();
  }, AWAITING_TTL_MS);
  awaiting.set(conversationId, { sinceRowId, sinceUpdatedAt, at: Date.now(), timer });
}

/** True while a conversation is waiting for a reply right after intake accepted a message. */
export function awaitingReply(conversationId: string, rows: readonly ThreadRow[], task?: Task, taskBusy = false): boolean {
  const entry = awaiting.get(conversationId);
  if (!entry) return false;
  if (rows.some((row) => row.id > entry.sinceRowId && row.author === "host" && row.kind !== "status")) {
    clearAwaiting(conversationId);
    return false;
  }
  const serverAdvanced = entry.sinceUpdatedAt > 0 ? (task?.updatedAt ?? 0) > entry.sinceUpdatedAt : true;
  if (!taskBusy && task && serverAdvanced &&
      (task.status === "blocked" || task.status === "failed" || task.status === "cancelled" || task.status === "waiting_input")) {
    clearAwaiting(conversationId);
    return false;
  }
  if (Date.now() - entry.at > AWAITING_TTL_MS) {
    clearAwaiting(conversationId);
    return false;
  }
  return true;
}

const disk: Promise<OutboxStore | null> = storageScope.then(openOutboxStore).catch(() => null);
let later: Timer | undefined;
/** Another window may have sent, changed or discarded a message since this one last looked. */
async function reread(): Promise<void> {
  const store = await disk;
  if (!store) return;
  const mine = (item: OutboxItem) => inFlight.has(item.id) || unsaved.has(item.id);
  const stored = normalizeOutbox(await store.all(), { recoverSending: (item) => outboxRetryAllowed(item) }).items;
  items = [...stored.filter((item) => !mine(item)), ...items.filter(mine)].sort((a, b) => a.createdAt - b.createdAt);
  // A window that closed in the middle of sending leaves its claim behind, which then runs out.
  clearTimeout(later);
  if (items.some((item) => item.state === "sending" && !inFlight.has(item.id))) later = setTimeout(() => void reread(), OUTBOX_SENDING_STALE_MS + 1000);
  for (const item of items) reconcile(item);
  changed();
}
void reread().catch(() => {});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void reread().catch(() => {});
});

function placeOf(item: OutboxItem): string | null {
  const id = homeOf(item, opened.get(item.id), conversationOfTask);
  // Its conversation may be gone or too old to be listed. The first page then holds it, not nowhere.
  return id && data.ready && !opened.has(item.id) && !data.conversations.has(id) ? null : id;
}
/** Messages waiting in one conversation, or with null, those that have no conversation yet. */
export const waiting = (conversationId: string | null): OutboxItem[] => items.filter((item) => placeOf(item) === conversationId);
export const sending = (item: OutboxItem): boolean => inFlight.has(item.id);
/** True while an outbox item is actively in flight or saved on server awaiting intake completion. */
export const pendingActive = (item: OutboxItem): boolean => inFlight.has(item.id) || (!!item.receipt && item.receipt.state !== "failed");

function keep(next: OutboxItem): OutboxItem {
  items = items.some((item) => item.id === next.id) ? items.map((item) => (item.id === next.id ? next : item)) : [...items, next];
  changed();
  return next;
}
function drop(id: string): void {
  items = items.filter((item) => item.id !== id);
  unsaved.delete(id);
  changed();
}

async function save(next: OutboxItem): Promise<OutboxItem | null> {
  const at = { ...next, updatedAt: Date.now() };
  const store = await disk;
  if (!store || unsaved.has(next.id)) return keep(at);
  const result = await store.update(at, next.revision);
  if (result.status === "updated") return keep(result.item);
  if (result.status === "missing") drop(next.id);
  return null;
}

// Messages in one conversation leave in the order they were written.
const lines = new Map<string, Promise<unknown>>();

const checks = new Map<string, Timer>();
function reconcile(item: OutboxItem) {
  if (!item.receipt || item.receipt.state==='failed' || checks.has(item.id) || !outboxRetryAllowed(item)) return;
  checks.set(item.id,setTimeout(() => {
    checks.delete(item.id);
    void attempt(item.id,performance.now()).catch(() => void reread());
  }, item.error ? 4000 : 1000));
}
export function cancelSaved(id:string) { return attempt(id,performance.now(),'cancel'); }

export function retry(id: string, onOpen?: (conversationId: string) => void): Promise<void> {
  if (onOpen) openers.set(id, onOpen);
  const from = performance.now();
  const line = placeOf(items.find((item) => item.id === id)!) ?? id;
  const turn = (lines.get(line) ?? Promise.resolve()).then(() => attempt(id, from, 'retry'));
  lines.set(line, turn.catch(() => {}));
  return turn;
}

async function attempt(id: string, from: number, action?: 'cancel'|'retry'): Promise<void> {
  const item = items.find((entry) => entry.id === id);
  if (!item || inFlight.has(id) || !outboxRetryAllowed(item)) return;
  inFlight.add(id);
  changed();
  const credential = token();
  const post = <T>(body: unknown) => api<T>("/v1/events", { body, credential, signal: AbortSignal.timeout(EVENT_TIMEOUT_MS) });
  try {
    const reply = await deliver(item, {
      // Parallel Task tabs keep streams open. The identity check can queue
      // behind another send on HTTP/1.1. Keep the credential pinned and give
      // it the same bounded window as the event it authorizes.
      device: async () => (await api<Meta>("/v1/meta", { credential, signal: AbortSignal.timeout(EVENT_TIMEOUT_MS) })).you.device,
      post,
      save,
      opened(conversationId) {
        opened.set(id, conversationId);
        void refreshConversation(conversationId).catch(() => {});
        openers.get(id)?.(conversationId);
      },
      async sent(claimed) {
        if (!unsaved.has(id)) await (await disk)?.deleteIfRevision(id, claimed.revision);
        drop(id);
      },
    }, action);
    if (!reply || reply.receipt) return;
    if (reply.traceId) sent(reply.traceId, item.receipt ? performance.now() - (Date.now()-item.createdAt) : from);
    const conversationId = homeOf(item, opened.get(id), conversationOfTask) ?? undefined;
    if (reply.task) addTask(reply.task);
    for (const row of [reply.row, reply.answer]) if (row) addRow({ ...row, conversationId: row.conversationId ?? conversationId });
    const taskActive = !!reply.task && ACTIVE_TASK_STATUSES.has(reply.task.status);
    if (conversationId && reply.row?.author === "person" && (!reply.answer || (reply.answer.kind === "status" && taskActive))) {
      markAwaiting(conversationId, reply.row.id, reply.task?.updatedAt ?? 0);
    } else if (conversationId && reply.answer) {
      clearAwaiting(conversationId);
    }
    if (conversationId) await refreshConversation(conversationId).catch(() => {});
  } finally {
    inFlight.delete(id);
    const current=items.find(entry=>entry.id===id);
    if (current) reconcile(current);
    openers.delete(id);
    changed();
  }
}

/**
 * Writes the message down, then sends it. True once it is on its way; false when it could not be saved
 * and the person would rather keep the words. It throws when it cannot be sent at all. `onOpen` learns
 * which Talk a first message started.
 */
export async function say({ text, quote, files = [], more, id = uuid() }: Message, conversationId: string | null, onOpen?: (conversationId: string) => void): Promise<boolean> {
  let item: OutboxItem;
  try {
    item = createOutboxItem({
      id,
      payload: {
        ...more,
        type: "say",
        text,
        ...(conversationId ? { conversationId } : { newTalk: true }),
        ...(quote && { quote: { rowId: quote.rowId, text: quote.text, ...(quote.revision && {revision:quote.revision}) } }),
        ...(files.length > 0 && { attachments: files.map((file) => file.id) }),
      },
      target: conversationId ?? tr("新的对话", "New talk"),
      device: data.meta?.you.device ?? null,
      attachmentNames: files.map((file) => file.name),
    });
  } catch (err) {
    throw new Error(tr("这条消息太长，一次发不出去。请分成几条，或存成文件添加。", errorText(err)));
  }
  const added = await (await disk)?.add(item).catch(() => null);
  if (added?.ok === false) throw new Error(tr("还没送达的消息太多了。先重试或取回几条，再发这一条。", added.reason));
  if (!added) {
    const go = await ask(
      tr("这台设备存不下这条消息", "This device cannot save the message"),
      tr("现在可以直接发一次。如果发送时断线或关闭页面，这条消息就找不回来了。", "It can be sent once, right now. If the connection drops or the page closes meanwhile, the message is lost."),
      tr("直接发送", "Send once"),
    );
    if (!go) return false;
    unsaved.add(id);
  }
  keep(item);
  void retry(item.id, onOpen).catch((err) => toast(errorText(err)));
  return true;
}

/** False when another window holds the message, so its words are not handed out twice. */
export async function discard(item: OutboxItem): Promise<boolean> {
  const result = unsaved.has(item.id) ? "deleted" : await (await disk)?.deleteIfIdle(item.id, item.revision);
  if (result === "sending" || result === "conflict") {
    toast(tr("这条消息正在另一个窗口发送。", "Another window is sending this message."));
    void reread();
    return false;
  }
  drop(item.id);
  return true;
}

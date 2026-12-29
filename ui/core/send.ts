import type { Attachment, Quote } from "../../src/types";
import { createOutboxItem, EVENT_TIMEOUT_MS, normalizeOutbox, OUTBOX_SENDING_STALE_MS, outboxRetryAllowed, type OutboxItem } from "../outbox";
import { openOutboxStore, type OutboxStore } from "../outbox-store";
import { api, token } from "./connection";
import { deliver, homeOf } from "./deliver";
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

const disk: Promise<OutboxStore | null> = openOutboxStore().catch(() => null);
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

export function retry(id: string, onOpen?: (conversationId: string) => void): Promise<void> {
  if (onOpen) openers.set(id, onOpen);
  const from = performance.now();
  const line = placeOf(items.find((item) => item.id === id)!) ?? id;
  const turn = (lines.get(line) ?? Promise.resolve()).then(() => attempt(id, from));
  lines.set(line, turn.catch(() => {}));
  return turn;
}

async function attempt(id: string, from: number): Promise<void> {
  const item = items.find((entry) => entry.id === id);
  if (!item || inFlight.has(id) || !outboxRetryAllowed(item)) return;
  inFlight.add(id);
  changed();
  const credential = token();
  const post = <T>(body: unknown) => api<T>("/v1/events", { body, credential, signal: AbortSignal.timeout(EVENT_TIMEOUT_MS) });
  try {
    const reply = await deliver(item, {
      device: async () => (await api<Meta>("/v1/meta", { credential, signal: AbortSignal.timeout(10_000) })).you.device,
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
    });
    if (!reply) return;
    if (reply.traceId) sent(reply.traceId, from);
    const conversationId = homeOf(item, opened.get(id), conversationOfTask) ?? undefined;
    if (reply.task) addTask(reply.task);
    for (const row of [reply.row, reply.answer]) if (row) addRow({ ...row, conversationId: row.conversationId ?? conversationId });
    if (conversationId) await refreshConversation(conversationId).catch(() => {});
  } finally {
    inFlight.delete(id);
    openers.delete(id);
    changed();
  }
}

/**
 * Writes the message down, then sends it. True once it is on its way; false when it could not be saved
 * and the person would rather keep the words. It throws when it cannot be sent at all. `onOpen` learns
 * which Talk a first message started.
 */
export async function say({ text, quote, files = [], more, id = crypto.randomUUID() }: Message, conversationId: string | null, onOpen?: (conversationId: string) => void): Promise<boolean> {
  let item: OutboxItem;
  try {
    item = createOutboxItem({
      id,
      payload: {
        ...more,
        type: "say",
        text,
        ...(conversationId ? { conversationId } : { newTalk: true }),
        ...(quote && { quote: { rowId: quote.rowId, text: quote.text } }),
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

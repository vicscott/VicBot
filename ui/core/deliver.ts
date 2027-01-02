import type { Task, ThreadRow } from "../../src/types";
import { checkOutboxIdentity, failedAttemptOutcome, type OutboxItem } from "../outbox";

export interface Reply {
  receipt?: OutboxItem['receipt'];
  row?: ThreadRow;
  answer?: ThreadRow;
  task?: Task;
  /** Names this request in the host's timing record. The answer carries it too. */
  traceId?: string;
}

/** Where a waiting message belongs. One saved by the earlier page names a task, or nothing at all. */
export function homeOf(item: Pick<OutboxItem, "payload">, opened: string | undefined, conversationOfTask: (taskId: string) => string): string | null {
  const { conversationId, taskId, context } = item.payload as { conversationId?: string; taskId?: string; context?: string };
  const task = taskId ?? context;
  return conversationId ?? opened ?? (task ? conversationOfTask(task) : null);
}

/** What one delivery needs from the page. Tests supply their own. */
export interface Link {
  /** The device this credential belongs to. */
  device(): Promise<string>;
  post<T>(event: Record<string, unknown>): Promise<T>;
  /** Saves the next state, or returns null when another tab changed the message first. */
  save(next: OutboxItem): Promise<OutboxItem | null>;
  /** The Talk this message opened, known before the reply. */
  opened(conversationId: string): void;
  sent(item: OutboxItem): Promise<void>;
}

const statusOf = (err: unknown): number => (err as { status?: number } | null)?.status ?? 0;
const reason = (err: unknown): string => {
  const text = err instanceof Error ? err.message : String(err);
  if (text === "reading belongs to another device or channel") {
    return "该阅读会话属于另一台已配对设备或外部渠道，请在原设备发起接续或新建对话。";
  }
  return text;
};

/**
 * One try at one saved message. Every path ends in a state the person can trust: sent, still here,
 * refused, or unknown. The ids never change, so a second try can only land the same message once.
 */
export async function deliver(item: OutboxItem, link: Link, action?: 'retry'|'cancel'): Promise<Reply | null> {
  const keep = (from: OutboxItem, state: "pending" | "rejected", error: string) =>
    link.save({ ...from, ...failedAttemptOutcome(item, { state, error, unknownError: error }) });

  let device: string;
  try {
    device = await link.device();
  } catch (err) {
    await keep(item, "pending", reason(err));
    return null;
  }
  const identity = checkOutboxIdentity(item, device);
  if (!identity.ok) {
    await link.save({ ...item, state: "blocked", error: identity.reason });
    return null;
  }
  const claimed = await link.save({ ...item, state: "sending", attempted: true, device: identity.bind ? device : item.device, error: null });
  if (!claimed) return null;

  const { newTalk, ...message } = claimed.payload;
  let left = false;
  try {
    if (newTalk) {
      const { conversation } = await link.post<{ conversation: { id: string } }>({ type: "talk.create", home: true, id: `${item.id}-t` });
      message.conversationId = conversation.id;
      link.opened(conversation.id);
    }
    left = true;
    const reply = await link.post<Reply>(item.receipt
      ? {type:'say.status', id:item.id, action, attempt:item.receipt.attempt}
      : { ...message, id: item.id, clientMsgId: item.id, ...(message.conversationId ? {ack:true} : {}) });
    if (reply?.receipt?.id === item.id && Number.isSafeInteger(reply.receipt.attempt)) {
      if (reply.receipt.state === 'cancelled') await link.sent(claimed);
      else await link.save({...claimed, payload: message, state:'pending', receipt:reply.receipt});
      return reply;
    }
    // A success we cannot read does not say what happened to the message.
    if (typeof reply?.row?.id !== "number") throw new Error("unreadable reply");
    await link.sent(claimed);
    return reply;
  } catch (err) {
    const status = statusOf(err);
    const code = (err as { code?: string } | null)?.code;
    if (left && status === 503 && (code === "intake_timeout" || code === "intake_unavailable")) {
      // A previous lost response still takes precedence over this attempt's rejection.
      await keep(claimed, "pending", code);
      return null;
    }
    const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
    if (!left || refused) await keep(claimed, refused && status !== 401 ? "rejected" : "pending", reason(err));
    else await link.save({ ...claimed, state: "uncertain", error: reason(err) });
    return null;
  }
}

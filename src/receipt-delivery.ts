import { db } from "./store";
import type { Actor } from "./engine/tasks";

// The daemon is the single owner of the database. A crash drops this guard but
// leaves the persisted unknown state, which always needs explicit resolution.
const active = new WeakMap<object, Set<number>>();
export async function deliverReceipt(id: number, send: () => Promise<unknown> | unknown) {
  const sql = db().db;
  if (
    !sql
      .query(
        `UPDATE receipt_delivery SET status='unknown',attempts=attempts+1
      WHERE answer_id=? AND status='pending' AND EXISTS(
        SELECT 1 FROM thread WHERE id=answer_id AND delivery<>'suppressed')`,
      )
      .run(id).changes
  )
    return;
  const inflight = active.get(sql) ?? new Set<number>();
  active.set(sql, inflight);
  inflight.add(id);
  try {
    await send();
    sql.query("UPDATE receipt_delivery SET status='sent' WHERE answer_id=? AND status='unknown'").run(id);
  } finally {
    inflight.delete(id);
  }
}

// Called inside the same immediate transaction as delivery-id deduplication.
export function reconcileReceipt(b: Record<string, unknown>, actor: Actor) {
  const sql = db().db;
  const { answerId, expectedAttempts, outcome, evidenceRef, conversationId } = b;
  if (
    actor.scope !== "full" ||
    typeof answerId !== "number" ||
    !Number.isSafeInteger(answerId) ||
    typeof expectedAttempts !== "number" ||
    !Number.isSafeInteger(expectedAttempts) ||
    expectedAttempts < 1 ||
    typeof conversationId !== "string" ||
    (outcome !== "confirmed" && outcome !== "not-delivered") ||
    typeof evidenceRef !== "string" ||
    !evidenceRef.trim() ||
    evidenceRef.length > 160
  )
    throw Error("invalid receipt reconciliation");
  if (active.get(sql)?.has(answerId)) throw Error("receipt still in flight");
  const status = outcome === "confirmed" ? "sent" : "pending";
  if (
    !sql
      .query(
        `UPDATE receipt_delivery SET status=? WHERE answer_id=? AND attempts=? AND status='unknown'
      AND EXISTS(SELECT 1 FROM thread th JOIN share_bindings s ON s.answer_id=th.id
        WHERE th.id=? AND th.conversation_id=? AND th.delivery<>'suppressed' AND s.delivery_key IS NOT NULL)`,
      )
      .run(status, answerId, expectedAttempts, answerId, conversationId).changes
  )
    throw Error("receipt no longer eligible");
  sql
    .query("INSERT INTO receipt_resolutions VALUES(?,?,?,?,?,?)")
    .run(answerId, expectedAttempts, actor.device, outcome, evidenceRef.trim(), Date.now());
  return { answerId, status, attempts: expectedAttempts };
}

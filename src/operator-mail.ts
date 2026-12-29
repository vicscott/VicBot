import { currentAttempt, permitFor } from "./engine/attempt";
import { db } from "./store";
import type { Actor } from "./engine/tasks";
import type { MailAccountView } from "./mailbox";

export type MailOperation =
  | { type: "send"; account: string; to: string[]; cc: string[]; subject: string; text: string }
  | { type: "mark"; account: string; uid: string; folder?: string; read: boolean }
  | { type: "move"; account: string; uid: string; folder?: string; to: string };

// A full device authorizes one exact operation. The worker never sees a mailbox
// credential. The durable claim precedes I/O and is not released on timeout.
export async function operatorMail(
  request: unknown,
  actor: Actor,
  op: MailOperation,
  account: MailAccountView | undefined,
  run: () => Promise<unknown>,
) {
  if (!request || typeof request !== "object" || actor.scope !== "full") throw Error("full device authorization required");
  const { taskId, id, phase } = request as Record<string, unknown>;
  if (
    typeof taskId !== "string" ||
    typeof id !== "string" ||
    !id.trim() ||
    id.length > 80 ||
    !["authorize", "execute", "revoke"].includes(String(phase))
  )
    throw Error("invalid operator request");
  if (!account?.connected || account.id !== op.account) throw Error("mail account unavailable");
  const store = db(),
    sql = store.db;
  const claim = sql
    .transaction(() => {
      const task = store.task(taskId);
      if (!task || task.role !== "operate" || task.route !== "operate" || task.trust === "read" || task.meta.mergedInto)
        throw Error("operator task required");
      const binding = sql
        .query(
          `SELECT c.id,c.revision FROM conversation_execution e JOIN conversations c ON c.id=e.conversation_id WHERE e.task_id=? AND c.execution_id=? AND c.owner_scope='workspace'`,
        )
        .get(taskId, taskId) as { id: string; revision: number } | null;
      if (!binding) throw Error("operation target unavailable");
      const digest = new Bun.CryptoHasher("sha256")
        .update(JSON.stringify([taskId, actor.device, op, account.provider, account.email, account.createdAt]))
        .digest("hex");
      const old = sql.query("SELECT * FROM operator_grants WHERE id=?").get(id) as {
        digest: string;
        state: string;
        expires: number;
        binding: string;
      } | null;
      if (old && old.digest !== digest) throw Error("operator authorization mismatch");
      if (old && old.state !== "authorized") return { id, state: old.state };
      if (phase === "revoke") {
        if (!old) throw Error("unknown authorization");
        sql.query("UPDATE operator_grants SET state='revoked' WHERE id=?").run(id);
        return { id, state: "revoked" };
      }
      if (task.status !== "working" || sql.query("SELECT 1 FROM branch_holds WHERE task_id=?").get(taskId))
        throw Error("operator task not active");
      const attempt = currentAttempt(taskId);
      if (!attempt?.caps.external || !permitFor(task, { attemptId: attempt.attemptId }).ok)
        throw Error("operator attempt unavailable");
      const revision = sql
        .query(
          "SELECT task_id,max(revision) revision FROM task_brief_versions WHERE task_id IN (?,?) GROUP BY task_id ORDER BY task_id",
        )
        .all(taskId, task.parentId);
      const key = JSON.stringify([
        binding,
        revision,
        attempt.attemptId,
        task.trust,
        task.parentId,
        task.cwd,
        task.meta.actorDevice,
      ]);
      if (old && (old.binding !== key || old.expires <= Date.now())) throw Error("operator authorization expired or stale");
      if (phase === "authorize") {
        const expires = old?.expires ?? Date.now() + 300000;
        if (!old)
          sql
            .query("INSERT INTO operator_grants VALUES(?,?,?,?,?,?,?,?,'authorized',?)")
            .run(id, taskId, actor.device, op.account, op.type, digest, key, expires, Date.now());
        return { id, state: "authorized", expires };
      }
      if (phase !== "execute" || !old) throw Error("missing operator authorization");
      sql.query("UPDATE operator_grants SET state='unknown' WHERE id=?").run(id);
      return null;
    })
    .immediate();
  if (claim) return claim;
  await run();
  sql.query("UPDATE operator_grants SET state='completed' WHERE id=?").run(id);
  return { id, state: "completed" };
}

import { db } from "../store";

/** Execution bindings survive Talk promotion and distinguish sibling branches. */
export function memoryOwner(taskId: string): string | null {
  const row = db()
    .db.query(
      `SELECT c.id FROM conversation_execution e JOIN conversations c ON c.id=e.conversation_id
    WHERE e.task_id=? AND c.owner_scope='workspace'`,
    )
    .get(taskId) as { id: string } | null;
  return row?.id ?? null;
}

export function ownsMemory(taskId: string, note: { source: string; sourceRef?: string | null }): boolean {
  const owner = memoryOwner(taskId);
  if (!owner) return false;
  if (memoryOwner(note.source) !== owner) return false;
  const id = /^row:(\d+)$/.exec(note.sourceRef ?? "")?.[1];
  if (!id) return true;
  const row = db().threadRow(Number(id));
  // Older imports may name an unavailable message. Ownership still comes from
  // the execution, and a missing row is never rendered as a deep link.
  return !row || row.conversationId === owner;
}

import type { ThreadContextView } from "../../src/types";
import { api } from "./connection";
import { href, path } from "./router";
import { addressOf, addTask, changed, conversationOfTask, data, historyOf, loadHistory, placeOfRow, refreshConversation, taskOf } from "./store";

let wanted: { id: string; rowId: number } | null = null;

/** The message a thread was opened for. Asking uses it up, so a later repaint does not jump again. */
export function wantedIn(id: string): number | null {
  if (wanted?.id !== id) return null;
  const { rowId } = wanted;
  wanted = null;
  return rowId;
}

/** Opens a conversation wherever it lives now, at one of its messages if asked. The empty id holds loose ones. */
export async function openAt(id: string, rowId: number | null = null): Promise<void> {
  if (id && !data.conversations.has(id)) await refreshConversation(id);
  const c = data.conversations.get(id);
  // Only the newest Tasks are here. An older one arrives with its messages, and decides which world this is.
  if (c?.executionId && !taskOf(c)) await loadHistory(id);
  // Going back page by page leaves no hidden gap between that message and the newest one.
  while (rowId !== null && !data.rows.has(rowId) && (historyOf(id)?.hasOlder ?? true)) await loadHistory(id, 200);
  wanted = rowId === null ? null : { id, rowId };
  const to = href(...(id ? addressOf(id) : ["talk", "loose"]));
  // An address that only points somewhere must not stay behind to catch the Back button.
  if (path()[0] === "open") location.replace(to);
  else if (location.hash === to) changed();
  else location.hash = to;
}

export async function openMessage(rowId: number): Promise<void> {
  const row = data.rows.get(rowId);
  if (row) return openAt(placeOfRow(row), rowId);
  const { conversationId, tasks } = await api<ThreadContextView>(`/v1/thread/${rowId}/context?before=0&after=0`);
  tasks.forEach(addTask);
  return openAt(conversationId ? conversationOfTask(conversationId) : "", rowId);
}

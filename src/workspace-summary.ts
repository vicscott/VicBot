import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { canRead, HOST_REPLY_SQL } from "./conversation-read";
import { decisionsView } from "./engine/decisions";
import type { Actor } from "./engine/tasks";
import { hostDisplayName } from "./network";
import { db } from "./store";
import type { Status } from "./types";

/**
 * The one-screen answer a client needs before it talks to this host.
 *
 * `hostId` is a persisted random identity, not a machine name or an address: the client keeps it
 * beside a device token and refuses to reuse a cached credential after the pair changes. Every count
 * is scoped by the same permission the read state uses — an explicit project Talk is invisible to a
 * standard device — so a summary can never reveal a conversation the device may not open.
 */
export interface WorkspaceSummary {
  hostId: string;
  /** Human-readable machine or user-configured display name for this Core host. */
  hostName: string;
  device: string;
  /** Unread host replies in conversations this device may read. */
  unread: number;
  /** Root tasks with a queued, working or verifying task among their parts. */
  running: number;
  /** Cards, waiting tasks and manual decisions this device may see. */
  pending: number;
  /** The visible conversation to resume: a waiting decision first, then the newest unread. */
  conversationId?: string;
}

/** Local work is active exactly while the UI's work state calls the conversation busy. */
const RUNNING: Status[] = ["queued", "working", "verifying"];

function home(): string {
  return process.env.VICBOT_HOME ?? join(homedir(), ".vicbot");
}

/** The file lives in VICBOT_HOME, so a different home gets its own random id. */
function hostFile(): string {
  return join(home(), "workspace.json");
}

const cached = new Map<string, string>();

/** A random id, written once per VICBOT_HOME and reused after restarts. */
export function hostId(): string {
  const file = hostFile();
  const known = cached.get(file);
  if (known) return known;
  let id: string | null = null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && typeof (parsed as { hostId?: unknown }).hostId === "string") {
      const saved = (parsed as { hostId: string }).hostId;
      if (saved) id = saved;
    }
  } catch {
    // A missing or unreadable identity is replaced; it is not a credential and blocks no work.
  }
  if (!id) {
    id = randomUUID();
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temp, `${JSON.stringify({ hostId: id }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
  cached.set(file, id);
  return id;
}

function slots(ids: readonly unknown[]): string {
  return ids.map(() => "?").join(",");
}

/** Conversation id and project label, looked up by conversation id or execution id. */
function conversationMap(column: "id" | "execution_id", ids: string[]): Map<string, { id: string; project: string | null }> {
  if (!ids.length) return new Map();
  const rows = db().db
    .query(
      `SELECT c.${column} key, c.id, p.project FROM conversations c
       LEFT JOIN conversation_project p ON p.conversation_id=c.id
       LEFT JOIN tasks t ON t.id=c.execution_id
       WHERE c.owner_scope='workspace' AND c.${column} IN (${slots(ids)})
         AND (c.execution_id IS NULL OR (t.id IS NOT NULL
           AND coalesce(json_extract(t.data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview')
           AND json_extract(t.data,'$.meta.mergedInto') IS NULL))`,
    )
    .all(...ids) as { key: string; id: string; project: string | null }[];
  return new Map(rows.map((row) => [row.key, { id: row.id, project: row.project }]));
}

interface UnreadRow {
  conversationId: string;
  unread: number;
  latest: number;
}

/** Read state is per device; a notify device has no receipt path and therefore no unread count. */
function unreadRows(actor: Actor): UnreadRow[] {
  if (actor.scope === "notify") return [];
  const rows = db().db
    .query(
      `SELECT v.conv_id conversationId, count(*) - count(r.seq) unread, max(v.id) latest
       FROM visible_thread v
       LEFT JOIN conversation_read r ON r.device=? AND r.conversation_id=v.conv_id AND r.row_id=v.id
       WHERE ${HOST_REPLY_SQL}
       GROUP BY v.conv_id HAVING count(*) > count(r.seq)`,
    )
    .all(actor.device) as UnreadRow[];
  const projects = conversationMap("id", rows.map((row) => row.conversationId));
  return rows.filter((row) => {
    const conversation = projects.get(row.conversationId);
    return !!conversation && canRead(conversation, actor);
  });
}

/** Distinct root tasks with an active part, restricted to conversations this device may open. */
function runningCount(actor: Actor): number {
  const rows = db().db
    .query(
      `SELECT DISTINCT t.root_id rootId FROM tasks t
       WHERE t.status IN (${slots(RUNNING)})
         AND coalesce(json_extract(t.data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview')
         AND json_extract(t.data,'$.meta.mergedInto') IS NULL`,
    )
    .all(...RUNNING) as { rootId: string }[];
  const projects = conversationMap("execution_id", rows.map((row) => row.rootId));
  return rows.filter((row) => {
    const conversation = projects.get(row.rootId);
    return !!conversation && canRead(conversation, actor);
  }).length;
}

function pendingView(actor: Actor): { pending: number; conversationId?: string } {
  const items = decisionsView().items;
  const conversations = conversationMap(
    "execution_id",
    [...new Set(items.map((item) => item.rootId).filter((id): id is string => !!id))],
  );
  let pending = 0;
  let conversationId: string | undefined;
  for (const item of items) {
    if (!item.rootId) {
      pending += 1;
      continue;
    }
    const conversation = conversations.get(item.rootId);
    if (!conversation || !canRead(conversation, actor)) continue;
    pending += 1;
    conversationId ??= conversation.id;
  }
  return { pending, conversationId };
}

export function workspaceSummary(actor: Actor): WorkspaceSummary {
  const unread = unreadRows(actor);
  const pending = pendingView(actor);
  const newest = [...unread].sort((a, b) => b.latest - a.latest)[0];
  const conversationId = pending.conversationId ?? newest?.conversationId;
  return {
    hostId: hostId(),
    hostName: hostDisplayName(),
    device: actor.device,
    unread: unread.reduce((total, row) => total + row.unread, 0),
    running: runningCount(actor),
    pending: pending.pending,
    ...(conversationId ? { conversationId } : {}),
  };
}

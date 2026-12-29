import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { effectiveConversation } from './context/talk-frame';
import { conversationName } from "./conversation-name";
import { libraryView } from "./library";
import { db } from "./store";
import type { ConversationResume, ConversationState, Task, ThreadRow } from "./types";
import { facts, memoryDir, progress, safe, toldFor } from "./wake/memory";

function clean(value: string | null | undefined, max = 1200): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function stateFile(taskId: string): string {
  return `${memoryDir()}/conversations/${safe(taskId)}.json`;
}

function sourceRows(task: Task, requests: string[]) {
  const text = requests.join("\n").toLowerCase();
  return libraryView("").items.filter((item) =>
    item.rootId === task.id || item.understandingTaskId === task.id ||
    [item.url, item.doi, item.articleUrl].some((value) => value && text.includes(value.toLowerCase()))
  ).slice(0, 20).map((item) => ({
    id: item.id,
    title: item.title,
    url: item.url,
    doi: item.doi ?? item.articlePaper?.doi ?? null,
  }));
}

/** The host-owned, rebuildable answer to "where had we got to?" for one conversation. */
export function conversationState(task: Task, history?: ThreadRow[]): ConversationState {
  const rows = (history ?? db().threadFor([task.id], 80)).filter((row) => row.delivery !== "suppressed");
  // The transcript keeps the message; this state is the answer to "where had we got to", and a
  // message withdrawn before it reached a turn is not part of that. Keyed on its own note id.
  const withdrawn = db().withdrawnBeforeDelivery(rows);
  const lived = rows.filter((row) => !withdrawn.has(row.id));
  // The cache is a function of these rows. Withdrawing one changes nothing else — not the task row,
  // not the newest message id — so the exact set has to be part of the freshness check, or a warm
  // snapshot keeps quoting a message that was taken back.
  const withdrawnKey = [...withdrawn.values()].sort().join(",");
  // A card can change while the task timestamp and newest thread id remain identical.
  // Keep its text out of the file. Rebuild the authorized view even on a cache hit.
  const live = (base: ConversationState): ConversationState => {
    if (history || task.meta.articleReading || task.meta.actorScope === 'notify' || task.status === 'cancelled' || task.meta.mergedInto) return base;
    const inputs = effectiveConversation(task)?.rows.slice(-6) ?? [];
    const recentRequests = inputs.map(row => clean(row.text,500));
    return {...base, recentRequests, recentRequestIds:inputs.map(row => row.id),
      currentFocus:recentRequests.at(-1) ?? clean(task.goal,500)};
  };
  const prior = readConversationState(task.id);
  const currentFacts = facts(task.id).trim();
  const currentProgress = progress(task.id).trim();
  const currentTold = toldFor(task.id).trim();
  const pending = db().notes(task.id, "queued").map((note) => clean(note.text, 500)).filter(Boolean);
  if (
    prior?.recentRequestIds && prior.taskUpdatedAt === task.updatedAt && prior.lastMessageId === (rows.at(-1)?.id ?? 0) &&
    prior.withdrawn === withdrawnKey &&
    prior.facts === currentFacts && prior.progress === currentProgress && prior.told === currentTold &&
    JSON.stringify(prior.pending) === JSON.stringify(pending)
  ) return live(prior);
  const requests = lived.filter((row) => row.author === "person" && row.kind !== "card").slice(-6)
    .map((row) => ({ id: row.id, text: clean(row.text, 500) })).filter((row) => row.text);
  const recent = requests.map((row) => row.text);
  const latest = recent.at(-1) ?? clean(task.goal, 500);
  const state: ConversationState = {
    version: 1,
    taskId: task.id,
    title: conversationName(task),
    goal: clean(task.goal),
    status: task.status,
    updatedAt: Date.now(),
    taskUpdatedAt: task.updatedAt,
    objective: clean(task.goal),
    currentFocus: clean(latest),
    recentRequests: recent,
    recentRequestIds: requests.map((row) => row.id),
    pending,
    deliverable: task.result?.trim().slice(0, 2400) || null,
    facts: currentFacts,
    progress: currentProgress,
    told: currentTold,
    sources: sourceRows(task, recent),
    withdrawn: withdrawnKey,
    // The row is still the newest message; it is only no longer *said*. Keeping the id means a
    // message that arrives after it still invalidates this snapshot.
    lastMessageId: rows.at(-1)?.id ?? 0,
  };
  writeConversationState(state);
  return live(state);
}

export function writeConversationState(state: ConversationState): void {
  const prior = readConversationState(state.taskId);
  if (prior && JSON.stringify({ ...prior, updatedAt: 0 }) === JSON.stringify({ ...state, updatedAt: 0 })) return;
  const root = `${memoryDir()}/conversations`;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = stateFile(state.taskId);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

export function readConversationState(taskId: string): ConversationState | null {
  try {
    const state = JSON.parse(readFileSync(stateFile(taskId), "utf8")) as ConversationState;
    if (state.version !== 1 || state.taskId !== taskId) return null;
    return state;
  } catch {
    return null;
  }
}

export function conversationStateText(state: ConversationState, superseded?: ReadonlySet<string>): string {
  const recent = state.recentRequests.map((text, i) => {
    const id = state.recentRequestIds?.[i];
    return id && superseded?.has(String(id)) ? `[superseded #${id}] ${text}` : text;
  });
  const lines = [
    `Objective: ${state.objective || state.goal}`,
    `Current focus: ${state.currentFocus || "not recorded"}`,
    state.deliverable ? `Latest deliverable: ${state.deliverable}` : "",
    state.pending.length ? `Waiting or queued: ${state.pending.join("; ")}` : "",
    state.recentRequests.length > 1 ? `Recent requests: ${recent.join(" | ")}` : "",
    state.facts ? `Agreed facts: ${state.facts}` : "",
    state.progress ? `Progress: ${state.progress}` : "",
    state.told ? `Already told the person: ${state.told}` : "",
    state.sources.length ? `Sources: ${state.sources.map((source) => `${source.title ?? source.id} ${source.doi ?? source.url}`).join("; ")}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

export function recordConversationState(task: Task): void {
  conversationState(task);
}

export function resetConversationState(task: Task): void {
  writeConversationState({
    version: 1,
    taskId: task.id,
    title: conversationName(task),
    goal: task.goal,
    status: task.status,
    updatedAt: Date.now(),
    taskUpdatedAt: task.updatedAt,
    objective: task.goal,
    currentFocus: task.goal,
    recentRequests: [],
    pending: [],
    deliverable: null,
    facts: "",
    progress: "",
    told: "",
    sources: [],
    withdrawn: "",
  });
}

export function conversationResume(task: Task, next: string | null): ConversationResume {
  const state = conversationState(task);
  const heading = state.deliverable?.match(/(?:结论|conclusions?|findings|结果)[：:*\s#]+([^\n]+)/iu)?.[1];
  const pending = [
    ...db().cards({ taskId: task.id, open: true }).map((card) => card.title),
    ...state.pending,
  ].slice(0, 3).map((text) => clean(text, 180));
  return {
    conclusion: clean((heading ?? state.deliverable)?.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*`]/g, ""), 260) || null,
    pending,
    next: clean(next, 200) || null,
  };
}

export function conversationEvent(event: { taskId: string; kind: string; detail?: Record<string, unknown> }): void {
  if (event.kind !== "frame" && event.kind !== "memory" && event.kind !== "source") return;
  const task = db().task(event.taskId);
  if (!task) return;
  const prior = readConversationState(task.id);
  if (!prior) return recordConversationState(task);
  const next: ConversationState = {
    ...prior,
    status: task.status,
    taskUpdatedAt: task.updatedAt,
    updatedAt: Date.now(),
    currentFocus: clean(String(event.detail?.summary ?? event.detail?.title ?? prior.currentFocus)),
    pending: event.kind === "frame" ? db().notes(task.id, "queued").map((note) => clean(note.text, 500)).filter(Boolean) : prior.pending,
  };
  writeConversationState(next);
}

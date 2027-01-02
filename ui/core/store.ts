import { sanitizeDeliveredText } from "../../src/answer/presentation";
import { conversationName } from "../../src/conversation-name";
import type { Conversation as ConversationRow } from "../../src/conversations";
import type { ReadState } from '../../src/conversation-read';
import { stepOf, visibleProgress } from "../../src/progress";
import { FINAL, type BusMessage, type Card, type DecisionView, type Task, type ThreadRow } from "../../src/types";
import { getLang, isDevMode } from "../i18n";
import { workState } from "../work-state";
import { api, ApiError, base, isNative, openStream, token, type Stream } from "./connection";
import { tr } from "./dom";
import { worldOf, type World } from "./world";

export interface Engine {
  id: string;
  name: string;
  /** Can be chosen now: its command answers, and it is not resting after failed starts. */
  available: boolean;
  version: string | null;
  problem: string | null;
  health: { state: "ok" | "degraded" | "blocked" | "trial"; problem: string | null; retryAt: number | null };
  routes: string[];
  roles: string[];
  serves: string[];
  capabilities: { web?: boolean };
}
export type Conversation = ConversationRow & { cursor?: number; readState?: ReadState };
export interface Meta {
  version: string;
  you: { device: string; scope: "full" | "standard" | "notify" };
  /** Absent on a daemon older than the feature, so every reader has to allow for that. */
  capabilities: Partial<{
    attachments: { enabled: boolean; maxFiles: number; maxPerTask: number; maxFileBytes: number; accepted: string[] };
    snapshots: { enabled: boolean };
    browser: { enabled: boolean };
    transcription: { enabled: boolean; maxBytes: number };
    [feature: string]: unknown;
  }>;
  plugins: Record<string, boolean>;
  harness?: Engine[];
  /** The engine that answers each `route/effort`. */
  mapping?: Record<string, string>;
  telegram?: boolean;
  wechat?: boolean;
  wecomKf?: boolean;
}

export const data = {
  meta: null as Meta | null,
  tasks: new Map<string, Task>(),
  conversations: new Map<string, Conversation>(),
  cards: new Map<string, Card>(),
  rows: new Map<number, ThreadRow>(),
  decisions: [] as DecisionView["items"],
  recentDecisions: [] as DecisionView["recent"],
  decisionsTruncated: false,
  /** The newest visible step of each running task. */
  steps: new Map<string, string>(),
  /** Ephemeral live-streamed assistant draft per conversation (never persisted until final host row arrives). */
  streams: new Map<string, { runId: string; text: string }>(),
  unread: new Set<string>(),
  /** Being open does not imply that a particular row is visible. */
  open: null as string | null,
  ready: false,
  online: true,
  connectionError: '',
  signedOut: false,
};

// ── change notification ──────────────────────────────────────────────────

let version = 0;
let scheduled = false;
const listeners = new Set<() => void>();

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Many stream messages in one frame repaint once. */
export function changed(): void {
  version++;
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    for (const listener of [...listeners]) listener();
  });
}

type Watcher = (message: BusMessage | null) => void;
const watchers = new Set<Watcher>();
/** For features that keep their own server view, such as the board. Null means anything may have changed. */
export function onMessage(watcher: Watcher): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

// ── derived lists ────────────────────────────────────────────────────────

interface Index {
  owner: Map<string, string>;
  rows: Map<string, ThreadRow[]>;
  touched: Map<string, number>;
  worlds: Record<World, Conversation[]>;
}
let index: { version: number; value: Index } | null = null;

function derive(): Index {
  if (index?.version === version) return index.value;
  const value: Index = { owner: new Map(), rows: new Map(), touched: new Map(), worlds: { talk: [], task: [] } };
  for (const c of data.conversations.values()) if (c.executionId) value.owner.set(c.executionId, c.id);
  for (const row of data.rows.values()) {
    if (row.delivery === "suppressed") continue;
    const id = row.conversationId ?? (row.taskId ? value.owner.get(row.taskId) ?? row.taskId : "");
    if (!id && row.kind === "card" && row.author !== "person") continue;
    const list = value.rows.get(id);
    if (list) list.push(row);
    else value.rows.set(id, [row]);
  }
  for (const list of value.rows.values()) list.sort((a, b) => a.id - b.id);
  for (const c of data.conversations.values()) {
    const task = c.executionId ? data.tasks.get(c.executionId) : undefined;
    value.touched.set(c.id, Math.max(task?.updatedAt ?? 0, value.rows.get(c.id)?.at(-1)?.ts ?? 0));
    const world = worldOf(c, task);
    // A Talk opened and never used has nothing to return to.
    if (world && value.touched.get(c.id)) value.worlds[world].push(c);
  }
  for (const list of Object.values(value.worlds)) list.sort((a, b) => value.touched.get(b.id)! - value.touched.get(a.id)!);
  index = { version, value };
  return value;
}

export const listOf = (world: World): Conversation[] => derive().worlds[world];
/** Messages in one conversation, oldest first. The empty id holds messages that belong to none. */
export const rowsOf = (id: string): ThreadRow[] => derive().rows.get(id) ?? [];
export const touchedAt = (id: string): number => derive().touched.get(id) ?? 0;
export const taskOf = (c: Conversation): Task | undefined => (c.executionId ? data.tasks.get(c.executionId) : undefined);
export const conversationOfTask = (taskId: string): string => derive().owner.get(taskId) ?? taskId;

/** Plan keys carry the planning round, `1:a`. People see `a`. */
export const partKey = (planKey: string): string => planKey.slice(planKey.indexOf(":") + 1);
export function partTitle(task: Task): string {
  const prefix = task.planKey ? `${partKey(task.planKey)}: ` : "";
  return prefix && task.title.startsWith(prefix) ? task.title.slice(prefix.length) : conversationName(task, getLang());
}

export function titleOf(id: string): string {
  if (!id) return tr("零散消息", "Loose messages");
  const c = data.conversations.get(id);
  const task = c ? taskOf(c) : data.tasks.get(id);
  if (task) return partTitle(task);
  const first = rowsOf(id).find((row) => row.author === "person");
  return first ? conversationName({ title: first.text.slice(0, 200), createdAt: first.ts }, getLang()) : tr("新的对话", "New talk");
}

export function busy(c: Conversation): boolean {
  const task = taskOf(c);
  return !!task && workState(task, data.tasks.values()).busy;
}

/** Address of a conversation. A part opens beside the board of the Task it belongs to. */
export function addressOf(id: string): string[] {
  const c = data.conversations.get(id);
  const task = c ? taskOf(c) : undefined;
  // A desktop has no such view and shows the board there; a phone shows the part itself.
  if (c?.kind === "branch" && task) return ["task", conversationOfTask(task.rootId), "chat", id];
  return [c && worldOf(c, task) === "task" ? "task" : "talk", id];
}

/** Host text names tasks by id. People get the title instead. */
import { executionMessage } from "../../src/answer/execution-message";
const displayReason = (text: string) => executionMessage(text, tr("zh", "en") === "zh");
export const readable = (text: string): string => displayReason(text).replace(/#(t[0-9a-f]{10})\b/g, (_, id: string) => `《${titleOf(conversationOfTask(id))}》`);

/** A report opens with an engine line naming its task by id. The page around it already says that. */
const HEADED = /^(?:Done|Idea|Blocked|Failed|Self-review): #?t[0-9a-f]{10}\b[^\n]*\n/;
const bodies = new WeakMap<ThreadRow, string>();
/** The words themselves: a person's exactly as typed, the host's without what its machinery left in them. */
export function bodyOf(row: ThreadRow): string {
  if (row.author === "person") return row.text;
  let text = bodies.get(row);
  if (text === undefined) bodies.set(row, (text = sanitizeDeliveredText(row.kind === "report" ? displayReason(row.text.replace(HEADED, "")) : row.text)));
  return text;
}
/** The conversation a message is in. Empty for one that belongs to none. */
export const placeOfRow = (row: ThreadRow): string => row.conversationId ?? (row.taskId ? conversationOfTask(row.taskId) : "");

/** Written text as one plain line, for a list or a quotation. */
export const plain = (text: string): string =>
  readable(text).replace(/```[\s\S]*?```/g, " ").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "").replace(/[*_`#>|]+/g, "").replace(/\s+/g, " ").trim();

/** The last thing said, without progress notes, as one plain line. */
export function lastLine(id: string): { mine: boolean; text: string } | null {
  const row = rowsOf(id).findLast((entry) => entry.kind !== "status");
  if (!row) return null;
  return { mine: row.author === "person", text: plain(bodyOf(row)).slice(0, 120) };
}

// ── loading ──────────────────────────────────────────────────────────────

let cursor = 0;
let lastConversation = 0;

export function addRow(row: ThreadRow): void {
  data.rows.set(row.id, row);
}

/** A snapshot can be older than a live update that arrived while it was in flight. */
export function addTask(task: Task): void {
  if ((data.tasks.get(task.id)?.updatedAt ?? 0) <= task.updatedAt) data.tasks.set(task.id, task);
}

export function addCard(card: Card): void {
  const have = data.cards.get(card.id);
  if (!have || have.status === "open") data.cards.set(card.id, card);
}

export function addConversation(c: Conversation): void {
  // Binding a task to a Talk removes the conversation the task was born with.
  if (c.executionId && c.executionId !== c.id) data.conversations.delete(c.executionId);
  data.conversations.set(c.id, c);
}

const readStates = new Map<string, ReadState>();
let readCredential: string | null | undefined;
let readDevice: string | undefined;
export function tracksReads(id: string): boolean {
  return !!id && data.meta?.capabilities?.conversationReads === true &&
    (data.meta.you.scope === 'full' || (data.meta.you.scope === 'standard' && !data.conversations.get(id)?.project));
}
function applyReadState(id: string, state: ReadState) {
  const previous = readStates.get(id);
  if (previous && (state.latest < previous.latest || state.revision < previous.revision)) return;
  readStates.set(id, state);
  if (state.unread) data.unread.add(id);
  else data.unread.delete(id);
}

export async function acknowledgeVisible(id: string, rowIds: number[]): Promise<boolean> {
  const credential = readCredential, device = readDevice;
  if (!tracksReads(id) || !data.online || data.signedOut || !device || credential === undefined ||
      token() !== credential || data.meta?.you.device !== device) return false;
  const result = await api<{conversationId:string;readState:ReadState}>('/v1/conversations/read', {
    credential, body: { conversationId: id, rowIds },
  });
  if (result.conversationId !== id || token() !== credential || device !== readDevice || data.signedOut) return false;
  applyReadState(id, result.readState);
  changed();
  return true;
}

async function loadConversations(): Promise<void> {
  const credential = readCredential, device = readDevice;
  const view = data.meta?.capabilities?.conversationReads === true ? '&view=read-state' : '';
  for (;;) {
    const page = await api<{ conversations: Conversation[] }>(`/v1/conversations?after=${lastConversation}${view}`,{credential});
    if (credential !== token() || device !== readDevice) return;
    for (const c of page.conversations) {
      addConversation(c);
      if (c.readState) applyReadState(c.id,c.readState);
      lastConversation = Math.max(lastConversation, c.cursor ?? 0);
    }
    if (page.conversations.length < 200) return;
  }
}

let soon: Timer | undefined;
/** No stream message announces a conversation, so an unknown owner is the signal to look. */
function conversationsSoon(): void {
  soon ??= setTimeout(() => {
    soon = undefined;
    void loadConversations().then(changed, () => {});
  }, 200);
}

/** The binding, kind and revision of one conversation change without a stream message. */
export async function refreshConversation(id: string): Promise<void> {
  const { conversation } = await api<{ conversation: Conversation }>(`/v1/conversations?id=${encodeURIComponent(id)}&after=${Number.MAX_SAFE_INTEGER}`);
  addConversation(conversation);
  changed();
}

let asked = 0;
export async function refreshDecisions(): Promise<void> {
  const mine = ++asked;
  const { items, recent, truncated } = await api<DecisionView>("/v1/decisions");
  // A slow earlier reply must not bring back what a later one has already removed.
  if (mine !== asked) return;
  data.decisions = items;
  data.recentDecisions = recent;
  data.decisionsTruncated = truncated;
  changed();
}

let queueTimer: Timer | undefined;
/** Open cards and waiting tasks make up the queue, and only its manual entries are announced. */
function decisionsSoon(): void {
  queueTimer ??= setTimeout(() => {
    queueTimer = undefined;
    void refreshDecisions().catch(() => {});
  }, 200);
}

async function load(): Promise<void> {
  const [tasks, cards, rows] = await Promise.all([api<Task[]>("/v1/tasks"), api<Card[]>("/v1/cards"), api<ThreadRow[]>(`/v1/thread?after=${cursor}`), refreshDecisions()]);
  lastConversation = 0;
  await loadConversations();
  tasks.forEach(addTask);
  cards.forEach(addCard);
  rows.forEach(addRow);
  cursor = Math.max(cursor, rows.at(-1)?.id ?? 0);
  history.clear();
  data.ready = true;
  for (const watcher of watchers) watcher(null);
  changed();
}

export interface History {
  hasOlder: boolean;
  olderId: number | null;
}
const history = new Map<string, History>();
export const historyOf = (id: string): History | undefined => history.get(id);

/** The newest page first, then one older page per call. */
export async function loadHistory(id: string, size = 40): Promise<void> {
  const known = history.get(id);
  if (known && !known.hasOlder) return;
  const where = id ? `conversation=${encodeURIComponent(id)}` : "standalone=1";
  const page = await api<{ rows: ThreadRow[]; tasks: Task[]; hasOlder: boolean; olderId: number | null }>(`/v1/thread/page?${where}&before=${size}${known?.olderId ? `&anchor=${known.olderId}` : ""}`);
  page.tasks.forEach(addTask);
  for (const row of page.rows) addRow(id ? { ...row, conversationId: id } : row);
  history.set(id, { hasOlder: page.hasOlder, olderId: page.olderId });
  changed();
}

// ── live updates ─────────────────────────────────────────────────────────

/** Bookkeeping lines that say nothing about the work itself. */

function apply(m: BusMessage): void {
  switch (m.type) {
    case "task":
      if (!data.tasks.has(m.task.id)) conversationsSoon();
      if (data.tasks.get(m.task.id)?.status !== m.task.status) decisionsSoon();
      addTask(m.task);
      if (FINAL.includes(m.task.status)) {
        data.steps.delete(m.task.id);
        data.streams.delete(conversationOfTask(m.task.id));
      }
      break;
    case "stream": {
      const cid = m.conversationId ?? conversationOfTask(m.taskId);
      if (!cid) return;
      if (m.clear) {
        data.streams.delete(cid);
      } else if (m.delta) {
        const cur = data.streams.get(cid);
        const text = cur && cur.runId === m.runId ? cur.text + m.delta : m.delta;
        data.streams.set(cid, { runId: m.runId, text });
      }
      break;
    }
    case "event": {
      const step = isDevMode() ? stepOf(m.event.event, m.event.runId, getLang())?.text : visibleProgress(m.event.event,getLang());
      if (step) data.steps.set(m.taskId, step);
      break;
    }
    case "thread": {
      const { row } = m;
      addRow(row);
      cursor = Math.max(cursor, row.id);
      const id = row.conversationId ?? (row.taskId ? conversationOfTask(row.taskId) : null);
      const c = id ? data.conversations.get(id) : undefined;
      if (id && !c) conversationsSoon();
      if (c && !c.executionId && row.taskId) void refreshConversation(c.id).catch(() => {});
      if (id && row.author === 'host' && row.kind !== 'status' && row.delivery !== 'suppressed') {
        data.streams.delete(id);
        const seen = readStates.get(id);
        if (tracksReads(id) && row.id > (seen?.latest ?? 0)) {
          readStates.set(id,{latest:row.id,unread:(seen?.unread ?? 0)+1,revision:seen?.revision ?? 0});
          data.unread.add(id);
        } else if (!tracksReads(id) && id !== data.open) data.unread.add(id);
      }
      break;
    }
    case "card":
      addCard(m.card);
      decisionsSoon();
      break;
    case "decisions":
      void refreshDecisions().catch(() => {});
      return;
  }
  for (const watcher of watchers) watcher(m);
  changed();
}

let stream: Stream | null = null;
let retryTimer: Timer | undefined;

function retrySoon(reason = ''): void {
  data.connectionError = reason;
  data.online = false;
  changed();
  retryTimer ??= setTimeout(() => void start(), 2000);
}

async function fetchMeta(): Promise<Meta> {
  const meta = await api<Meta>("/v1/meta");
  // Some other JSON service can sit at the address too.
  if (!meta.you) throw new Error("not a VicBot host");
  return meta;
}

/** Plugins and engines can change on another device, and nothing in the stream says so. */
export async function refreshMeta(): Promise<void> {
  data.meta = await fetchMeta();
  changed();
}
setInterval(() => {
  if (data.meta && data.online && !data.signedOut && !document.hidden) void refreshMeta().catch(() => {});
}, 60_000);

/** Boot, reconnect and resume all take this one path: ask who we are, follow the stream, then load. */
export async function start(): Promise<void> {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  // A phone app that was never connected has nobody to ask.
  if (isNative && !(base && token())) {
    data.signedOut = true;
    return changed();
  }
  try {
    const credential = token();
    const meta = await fetchMeta();
    if (credential !== token()) return retrySoon();
    if (readDevice !== meta.you.device || credential !== readCredential) {
      readStates.clear();
      data.unread.clear();
    }
    readCredential = credential;
    readDevice = meta.you.device;
    data.meta = meta;
    data.signedOut = false;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      const detail = err instanceof ApiError ? `HTTP ${err.status}` : err instanceof Error ? err.message.slice(0, 100) : '';
      return retrySoon(`${tr('无法连接主机', 'Host connection failed')} ${detail}`);
    }
    data.signedOut = true;
    stream?.close();
    return changed();
  }
  stream?.close();
  const own = openStream(cursor, {
    open() {
      if (stream !== own) return;
      data.connectionError = '';
      data.online = true;
      // Following first and loading second leaves no gap in which a change could be missed.
      load().catch((err) => {
        if (stream === own && !(err instanceof ApiError && err.status === 401)) {
          const detail = err instanceof ApiError ? `HTTP ${err.status}` : err instanceof Error ? err.message.slice(0, 100) : '';
          retrySoon(`${tr('加载工作区失败', 'Workspace load failed')} ${detail}`);
        }
      });
    },
    message(text) {
      if (stream !== own) return;
      // A message newer than this page must not end the stream.
      try {
        apply(JSON.parse(text) as BusMessage);
      } catch (err) {
        console.warn("ignored stream message", err);
      }
    },
    error() {
      if (stream !== own) return;
      own.close();
      stream = null;
      retrySoon(tr('实时连接已断开，正在重试', 'Event stream disconnected, retrying'));
    },
  });
  stream = own;
}

let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") hiddenAt = Date.now();
  // A phone can suspend the page and leave a dead socket that still says it is open.
  else if (data.meta && Date.now() - hiddenAt > 5000) void start();
});
window.addEventListener("online", () => void start());
// A page kept for the Back button keeps its connection too, and a browser allows only six per host.
window.addEventListener("pagehide", () => {
  stream?.close();
  stream = null;
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void start();
});

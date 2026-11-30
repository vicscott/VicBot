import { stepOf, thought, type Step } from "../src/progress";
import { digest } from "../src/digest";
import { capSummary } from "../src/usage-format";
import { inline, markdown } from "./markdown";
import { boardProblem, liveTotals, normalizeTeam, sourceState, type LiveUsage } from "./board-model";
import {
  checkOutboxIdentity,
  createOutboxItem,
  failedAttemptOutcome,
  normalizeOutbox,
  outboxProblem,
  outboxRetryAllowed,
  outboxStateLabel,
  readOutboxItem,
  removeOutbox,
  retryable,
  type OutboxItem,
  type OutboxPayload,
} from "./outbox";
import { openOutboxStore, type OutboxStore } from "./outbox-store";
import { DRAFT_MAX_TEXT, DRAFT_STORAGE_KEY, draftKey, parseDrafts, serializeDrafts, storedDraftDevice, type ComposerDraft, type DraftFile } from "./draft";
import type { Board, Team } from "../src/engine/team";
import type { Attachment, AttachmentListView, AttachmentRef, AttachmentSearchView, AttachmentsView, BusMessage, Card, Check, CheckResult, CitationView, ClaimRef, DecisionItem, DecisionView, Device, Effort, FrameReason, LibraryView, MarketEntry, MarketPack, MarketView, Note, PaperCandidate, PaperLookupParsed, PaperLookupResult, Quote, Route, Run, SavedSource, SearchSnippetPart, SearchView, Session, SourceRef, SourcesView, StoredEvent, SystemLogView, SystemView, Task, ThreadContextView, ThreadRow, UsageView, VEvent, Watch, WatchSourceMemory, WatchView } from "../src/types";

interface Detail {
  task: Task;
  runs: Run[];
  /** Spend by runs still in flight; the stored task totals cover ended runs only. */
  live?: LiveUsage | null;
  events: StoredEvent[];
  checks: CheckResult[];
  notes: Note[];
  cards: Card[];
  sessions: Session[];
  children: Task[];
  parent: Task | null;
}

interface RestorePreview {
  complete: boolean;
  blockers: { kind: string; message: string }[];
  actions: { write: number; delete: number; mkdir: number; rmdir: number; keep: number; unchanged: number };
  paths: { path: string; action: string; kind: string }[];
  truncated: boolean;
}

interface Meta {
  you: { device: string; scope: string };
  harness?: { id: string; available: boolean; version: string | null; problem: string | null; health?: { state: string; failures: number; problem: string | null; retryInMs: number }; capabilities: { web: boolean } }[];
  harnesses?: { id: string; available: boolean; version: string | null; problem: string | null; health?: { state: string; failures: number; problem: string | null; retryInMs: number }; capabilities: { web: boolean } }[];
  mapping: Record<string, string | null>;
  telegram: boolean;
  market: { installed: number; enabled: number };
  /** Missing on a daemon that predates a feature; the UI then hides its controls. */
  capabilities?: {
    attachments?: { enabled: boolean; maxFiles: number; maxPerTask: number; maxFileBytes: number; accepted: string[] };
    usage?: boolean;
    decisions?: boolean;
    search?: boolean;
    library?: boolean;
    market?: boolean;
    watches?: boolean;
    sources?: boolean;
    citations?: boolean;
    papers?: boolean;
    snapshots?: { enabled: boolean };
    browser?: { enabled: boolean; maxSessions: number; sessions: number };
  };
}

interface PendingFile {
  key: string;
  name: string;
  size: number;
  state: "uploading" | "ready" | "failed";
  attachment?: Attachment;
  error?: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  list: $<HTMLUListElement>("task-list"),
  filters: $("filters"),
  harness: $("harness-status"),
  conn: $("conn"),
  thread: $<HTMLOListElement>("thread"),
  form: $<HTMLFormElement>("composer"),
  input: $<HTMLTextAreaElement>("input"),
  target: $("target"),
  targetClear: $<HTMLButtonElement>("target-clear"),
  interruptWrap: $("interrupt-wrap"),
  interrupt: $<HTMLInputElement>("interrupt"),
  routeSeg: $("route-seg"),
  effortSeg: $("effort-seg"),
  browserWrap: $("browser-wrap"),
  browser: $<HTMLInputElement>("browser"),
  snapshotWrap: $("snapshot-wrap"),
  snapshot: $<HTMLInputElement>("snapshot"),
  guess: $("guess"),
  cwd: $<HTMLInputElement>("cwd"),
  send: $<HTMLButtonElement>("send"),
  detail: $("detail"),
  dDot: $("d-dot"),
  dTitle: $("d-title"),
  dMeta: $("d-meta"),
  dBanners: $("d-banners"),
  dCards: $("d-cards"),
  dClose: $<HTMLButtonElement>("d-close"),
  dMessage: $<HTMLButtonElement>("d-message"),
  dTrust: $<HTMLButtonElement>("d-trust"),
  dBrowser: $<HTMLButtonElement>("d-browser"),
  dStop: $<HTMLButtonElement>("d-stop"),
  tabs: $("tabs"),
  rawToggle: $<HTMLButtonElement>("raw-toggle"),
  pane: $("pane"),
  pair: $<HTMLDialogElement>("pair"),
  pairCode: $<HTMLInputElement>("pair-code"),
  pairName: $<HTMLInputElement>("pair-name"),
  pairError: $("pair-error"),
  pairGo: $<HTMLButtonElement>("pair-go"),
  devicesBtn: $<HTMLButtonElement>("devices-btn"),
  installBtn: $<HTMLButtonElement>("install-btn"),
  auth: $("auth-banner"),
  authPair: $<HTMLButtonElement>("auth-pair"),
  offline: $("offline-banner"),
  offlineRetry: $<HTMLButtonElement>("offline-retry"),
  stale: $("stale-banner"),
  staleReload: $<HTMLButtonElement>("stale-reload"),
  devices: $<HTMLDialogElement>("devices"),
  deviceList: $<HTMLUListElement>("device-list"),
  codeScope: $<HTMLSelectElement>("code-scope"),
  newCode: $<HTMLButtonElement>("new-code"),
  codeOut: $("code-out"),
  watchesBtn: $<HTMLButtonElement>("watches-btn"),
  marketBtn: $<HTMLButtonElement>("market-btn"),
  market: $<HTMLDialogElement>("market"),
  marketQ: $<HTMLInputElement>("market-q"),
  marketSearch: $<HTMLButtonElement>("market-search"),
  marketDisciplines: $("market-disciplines"),
  marketList: $<HTMLUListElement>("market-list"),
  marketMsg: $("market-msg"),
  watches: $<HTMLDialogElement>("watches"),
  watchList: $<HTMLUListElement>("watch-list"),
  watchGoal: $<HTMLTextAreaElement>("watch-goal"),
  watchCadence: $<HTMLSelectElement>("watch-cadence"),
  watchWeekday: $<HTMLSelectElement>("watch-weekday"),
  watchAt: $<HTMLInputElement>("watch-at"),
  watchTelegramWrap: $("watch-telegram-wrap"),
  watchTelegram: $<HTMLInputElement>("watch-telegram"),
  watchAdd: $<HTMLButtonElement>("watch-add"),
  watchMsg: $("watch-msg"),
  libraryBtn: $<HTMLButtonElement>("library-btn"),
  paperBtn: $<HTMLButtonElement>("paper-btn"),
  paper: $<HTMLDialogElement>("paper"),
  paperFormEl: $<HTMLFormElement>("paper-form-el"),
  paperText: $<HTMLTextAreaElement>("paper-text"),
  paperEffort: $<HTMLSelectElement>("paper-effort"),
  paperBrief: $<HTMLButtonElement>("paper-brief"),
  paperSaveOnly: $<HTMLButtonElement>("paper-save-only"),
  paperClose: $<HTMLButtonElement>("paper-close"),
  watchFormEl: $<HTMLFormElement>("watch-form-el"),
  watchClose: $<HTMLButtonElement>("watch-close"),
  paperMsg: $("paper-msg"),
  paperResult: $("paper-result"),
  library: $<HTMLDialogElement>("library"),
  libraryFormEl: $<HTMLFormElement>("library-form-el"),
  libraryQ: $<HTMLInputElement>("library-q"),
  librarySearch: $<HTMLButtonElement>("library-search"),
  libraryInterpret: $("library-interpret"),
  libraryCandidates: $("library-candidates"),
  libraryTags: $("library-tags"),
  libraryList: $<HTMLUListElement>("library-list"),
  libraryMsg: $("library-msg"),
  libraryForm: $("library-form"),
  libraryUrl: $<HTMLInputElement>("library-url"),
  libraryTitle: $<HTMLInputElement>("library-title"),
  libraryNote: $<HTMLTextAreaElement>("library-note"),
  libraryTagsInput: $<HTMLInputElement>("library-tags-input"),
  libraryAuthors: $<HTMLInputElement>("library-authors"),
  libraryYear: $<HTMLInputElement>("library-year"),
  libraryVenue: $<HTMLInputElement>("library-venue"),
  libraryDoi: $<HTMLInputElement>("library-doi"),
  librarySave: $<HTMLButtonElement>("library-save"),
  libraryCancelEdit: $<HTMLButtonElement>("library-cancel-edit"),
  libraryExportBib: $<HTMLButtonElement>("library-export-bib"),
  libraryExportRis: $<HTMLButtonElement>("library-export-ris"),
  libraryClose: $<HTMLButtonElement>("library-close"),
  attachRow: $("attach-row"),
  attachBtn: $<HTMLButtonElement>("attach-btn"),
  attachFile: $<HTMLInputElement>("attach-file"),
  attachPending: $("attach-pending"),
  attachMsg: $("attach-msg"),
  filesBtn: $<HTMLButtonElement>("files-btn"),
  files: $<HTMLDialogElement>("files"),
  filesQ: $<HTMLInputElement>("files-q"),
  filesSearch: $<HTMLButtonElement>("files-search"),
  filesStorage: $("files-storage"),
  filesList: $<HTMLUListElement>("files-list"),
  filesMsg: $("files-msg"),
  filesClose: $<HTMLButtonElement>("files-close"),
  statusBtn: $<HTMLButtonElement>("status-btn"),
  system: $<HTMLDialogElement>("system"),
  systemBody: $("system-body"),
  systemMsg: $("system-msg"),
  systemRefresh: $<HTMLButtonElement>("system-refresh"),
  systemClose: $<HTMLButtonElement>("system-close"),
  usageBtn: $<HTMLButtonElement>("usage-btn"),
  usage: $<HTMLDialogElement>("usage"),
  usageBody: $("usage-body"),
  usageMsg: $("usage-msg"),
  usageClose: $<HTMLButtonElement>("usage-close"),
  decisionsBtn: $<HTMLButtonElement>("decisions-btn"),
  decisions: $<HTMLDialogElement>("decisions"),
  decisionsBody: $("decisions-body"),
  decisionsList: $<HTMLUListElement>("decisions-list"),
  decisionsMsg: $("decisions-msg"),
  decisionsRecentWrap: $("decisions-recent-wrap"),
  decisionsRecent: $<HTMLUListElement>("decisions-recent"),
  decisionAddWrap: $("decision-add-wrap"),
  decisionTitle: $<HTMLInputElement>("decision-title"),
  decisionDetail: $<HTMLTextAreaElement>("decision-detail"),
  decisionOptions: $<HTMLInputElement>("decision-options"),
  decisionAdd: $<HTMLButtonElement>("decision-add"),
  decisionAddMsg: $("decision-add-msg"),
  decisionsClose: $<HTMLButtonElement>("decisions-close"),
  appearanceBtn: $<HTMLButtonElement>("appearance-btn"),
  appearance: $<HTMLDialogElement>("appearance"),
  appearancePresets: $("appearance-presets"),
  appearanceFile: $<HTMLInputElement>("appearance-file"),
  appearanceRemove: $<HTMLButtonElement>("appearance-remove"),
  appearanceImageNote: $("appearance-image-note"),
  appearanceDim: $<HTMLInputElement>("appearance-dim"),
  appearanceDimOut: $<HTMLOutputElement>("appearance-dim-out"),
  appearanceBlur: $<HTMLInputElement>("appearance-blur"),
  appearanceBlurOut: $<HTMLOutputElement>("appearance-blur-out"),
  appearanceMsg: $("appearance-msg"),
  appearanceReset: $<HTMLButtonElement>("appearance-reset"),
  appearanceClose: $<HTMLButtonElement>("appearance-close"),
  profileBtn: $<HTMLButtonElement>("profile-btn"),
  profile: $<HTMLDialogElement>("profile"),
  profileText: $<HTMLTextAreaElement>("profile-text"),
  profileSave: $<HTMLButtonElement>("profile-save"),
  profileMsg: $("profile-msg"),
  headTitle: $("head-title"),
  headSub: $("head-sub"),
  headDetails: $<HTMLButtonElement>("head-details"),
  searchBtn: $<HTMLButtonElement>("search-btn"),
  search: $<HTMLDialogElement>("search"),
  searchQ: $<HTMLInputElement>("search-q"),
  searchGo: $<HTMLButtonElement>("search-go"),
  searchResults: $("search-results"),
  searchMsg: $("search-msg"),
  searchClose: $<HTMLButtonElement>("search-close"),
  quote: $("quote"),
  quoteWho: $("quote-who"),
  quoteText: $("quote-text"),
  quoteClear: $<HTMLButtonElement>("quote-clear"),
  outbox: $("outbox"),
  outboxTitle: $("outbox-title"),
  outboxList: $<HTMLUListElement>("outbox-list"),
  outboxNote: $("outbox-note"),
};

const FINAL = ["done", "blocked", "failed", "cancelled"];
/** Set once from /v1/meta so a refresh never overwrites a choice the person just made. */
let snapshotChoiceInitialized = false;
/** Per-tab composer recovery. It never holds the token or file bytes. */
let drafts = new Map<string, ComposerDraft>();
let composerGeneration = 0;
let draftRestoreGeneration = 0;
let draftDevice = "";
let activeDraftKey = "home";
let draftReady = false;
let draftOpened = false;
let draftTimer: Timer | undefined;
let draftSizeWarned = false;
let draftStorageWarned = false;
/** Boot-time notices are flushed after the first thread render, which replaces the thread body. */
let draftNotices: string[] = [];
/** A file dropped from a restored draft stays visible beside the composer until the next change. */
let draftAttachNotice = "";
let draftAttachNoticeKey = "";
const state = {
  tasks: new Map<string, Task>(),
  cards: new Map<string, Card>(),
  rows: new Map<number, ThreadRow>(),
  lastThread: 0,
  /** The open conversation (a root task id); null is Home, which shows every message. */
  view: null as string | null,
  /** The person chose "New conversation": an empty view whose next message starts its own task. */
  fresh: false,
  /** Host messages per conversation that arrived while it was not open; "" is Home's own messages. */
  unread: new Map<string, number>(),
  touched: new Map<string, number>(),
  flash: null as string | null,
  quote: null as Quote | null,
  filter: "all" as "active" | "all" | "done",
  selected: null as string | null,
  detail: null as Detail | null,
  tab: "discussion",
  raw: false,
  team: null as Team | null,
  /** Conversation-wide source ledger, fetched beside the team view. */
  sources: null as SourcesView | null,
  /** The running daemon answered 404 for the source ledger; never show that as "zero sources". */
  sourcesUnavailable: false,
  /** Claim-level citation extraction for the conversation's final answer. */
  citations: null as CitationView | null,
  /** Recorded spend for the selected conversation; the global dialog fetches its own view. */
  usage: null as UsageView | null,
  /** The person's queue over every conversation's open cards and waiting tasks. */
  decisions: null as DecisionView | null,
  /** Live files for the selected conversation, and the daemon's Files view. */
  taskFiles: null as AttachmentsView | null,
  fileList: null as AttachmentListView | null,
  fileHits: null as AttachmentSearchView | null,
  /** The newest local-search request wins; slower responses are dropped. */
  searchSeq: 0,
  searchTimer: null as ReturnType<typeof setTimeout> | null,
  /** A window loaded to open an older hit, so the thread can mark a real gap on either side. */
  contextNote: null as { conv: string | null; firstId: number | null; lastId: number | null; hasOlder: boolean; olderId: number | null; hasNewer: boolean; newerId: number | null } | null,
  /** Ids another client claimed, moved, released or deleted while this tab was uploading them. */
  goneFiles: new Set<string>(),
  /** Files chosen in the composer but not yet sent. */
  pendingFiles: [] as PendingFile[],
  attachBusy: 0,
  sending: false,
  /** Durable client-side messages awaiting an explicit retry. */
  outbox: [] as OutboxItem[],
  outboxStore: null as OutboxStore | null,
  outboxOpening: null as Promise<OutboxStore | null> | null,
  outboxInFlight: new Set<string>(),
  outboxError: "",
  attachEnabled: false,
  attachMax: 10,
  route: "" as "" | Route,
  effort: "" as "" | Effort,
  meta: null as Meta | null,
  library: null as LibraryView | null,
  market: null as MarketView | null,
  marketDiscipline: null as string | null,
  libraryTag: null as string | null,
  libraryEditing: null as string | null,
  libraryLookup: null as PaperLookupResult | null,
};

// ── plumbing ─────────────────────────────────────────────────────────────

const token = () => localStorage.getItem("vicbot.token");

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Every authenticated request goes through here, so one 401 has one cleanup path. `usedToken`
 * lets an outbox attempt pin the credential it checked against, even if another tab re-pairs
 * while the request is in flight. Passing null deliberately sends no credential (local trust).
 */
async function authFetch(path: string, init: RequestInit = {}, usedToken?: string | null): Promise<Response> {
  const headers = new Headers(init.headers);
  const used = usedToken === undefined ? token() : usedToken;
  if (used) headers.set("authorization", `Bearer ${used}`);
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    try {
      await res.body?.cancel();
    } catch {}
    // A slow 401 from the old token must not clear a token paired since that request began.
    signedOut(used);
    throw new ApiError("pair this device first", 401);
  }
  return res;
}

async function api<T>(path: string, body?: unknown, signal?: AbortSignal, usedToken?: string | null): Promise<T> {
  const res = await authFetch(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    },
    usedToken,
  );
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? res.statusText, res.status);
  return data;
}

/** A missing route means the page is newer than the daemon, not that the panel has no data. */
function panelErrorText(err: unknown): string {
  if (err instanceof ApiError && err.status === 404) {
    return "This panel is not available in the running daemon because the page is newer than the server. Restart VicBot, then reload this page.";
  }
  return (err as Error)?.message ?? String(err);
}

function setPanelError(el: HTMLElement, err: unknown): void {
  const text = panelErrorText(err);
  if (!(err instanceof ApiError) || err.status !== 404) {
    el.textContent = text;
    return;
  }
  const retry = h("button", "small ghost", "Reload");
  retry.type = "button";
  retry.onclick = () => location.reload();
  el.replaceChildren(document.createTextNode(`${text} `), retry);
}

const send = <T>(payload: Record<string, unknown>) => api<T>("/v1/events", { id: crypto.randomUUID(), ...payload });

/** A queued message keeps its original id across every retry. */
const sendWithId = <T>(payload: Record<string, unknown>, id: string, signal?: AbortSignal, usedToken?: string | null) =>
  api<T>("/v1/events", { ...payload, id }, signal, usedToken);

/** A hung request must become "delivery unknown", not an unbounded in-flight row. */
function outboxTimeout(ms = 30_000): AbortSignal | undefined {
  const timeout = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout;
  if (timeout) return timeout(ms);
  if (typeof AbortController === "undefined") return undefined;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");

/** Text with `#t…` task pointers turned into links. Everything stays text nodes. */
function linked(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  for (const part of text.split(/(#t[0-9a-f]{10})/)) {
    if (/^#t[0-9a-f]{10}$/.test(part)) {
      const a = h("a", "ptr", part);
      a.onclick = () => select(part.slice(1));
      frag.append(a);
    } else frag.append(document.createTextNode(part));
  }
  return frag;
}

/** Only the web is linkable. `javascript:`, `data:` and malformed values stay plain text. */
function safeHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

async function saveLedgerSource(s: SourceRef, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  const view = state.sources;
  const origin = s.cited ? "cited" : s.reported ? "reported" : "observed";
  const detail = [
    s.reported && s.reportedBy.length ? `reported by ${s.reportedBy.join(", ")}` : null,
    s.reported && s.reports[0]?.tool ? `via ${s.reports[0].tool}` : null,
    s.consulted ? "seen in a tool input" : null,
  ]
    .filter(Boolean)
    .join("; ")
    .slice(0, 290);
  try {
    const r = await api<{ item: SavedSource; created: boolean }>("/v1/library", {
      url: s.url,
      title: s.title ?? undefined,
      taskId: s.taskIds[0] ?? view?.taskId,
      origin,
      originDetail: detail || undefined,
    });
    toast(r.created ? `Saved ${s.host} to the library.` : `${s.host} was already saved; merged.`);
  } catch (err) {
    toast((err as Error).message);
  } finally {
    button.disabled = false;
  }
}

function sourceNode(s: SourceRef): HTMLElement {
  const li = h("li", "src-item");
  const head = h("div", "src-head");
  const title = s.title?.trim() || s.host;
  const href = s.partial ? null : safeHttpUrl(s.url);
  if (href) {
    const a = h("a", "src-title", title);
    a.href = href;
    a.target = "_blank";
    a.rel = "noreferrer noopener";
    head.append(a);
  } else head.append(h("span", "src-title", title));
  head.append(h("span", "src-host", s.host));
  const meta = h("div", "src-meta");
  const first = s.reports[0];
  if (s.reported) meta.append(h("span", "src-flag reported", "reported fetched (unverified)"));
  meta.append(h("span", `src-flag ${s.cited ? "cited" : ""}`, s.cited ? "cited in an answer" : "seen in the record"));
  if (s.reported && s.reportedBy.length) meta.append(h("span", "src-flag", `reported by ${s.reportedBy.join(", ")}`));
  if (first?.tool) meta.append(h("span", "src-flag", `reported via ${first.tool}`));
  if (s.reports.length > 1) meta.append(h("span", "src-flag", `${s.reports.length} separate reports`));
  if (s.consulted) meta.append(h("span", "src-flag", s.tools.length ? `tool input: ${s.tools.join(", ")}` : "in a tool input"));
  if (s.partial) meta.append(h("span", "src-flag bad", "truncated in the record"));
  if (first?.accessedAt) meta.append(h("span", "src-when", `reported access ${new Date(first.accessedAt).toLocaleString()}`));
  meta.append(h("span", "src-when", `first seen ${new Date(s.firstSeen).toLocaleDateString()}`));
  li.append(head, h("div", "src-url", s.url), meta);
  if (first?.span) li.append(h("p", "src-quote", `Reported span: ${first.span}`));
  else if (s.excerpt) li.append(h("p", "src-quote", s.excerpt));
  if (!s.partial && state.meta?.you.scope !== "notify") {
    const actions = h("div", "src-actions");
    const save = h("button", "ghost small", "Save to library");
    save.type = "button";
    save.onclick = () => void saveLedgerSource(s, save);
    actions.append(save);
    li.append(actions);
  }
  return li;
}

type EvidenceFormat = "md" | "json" | "html" | "bibtex" | "ris";
const EVIDENCE_FILE: Record<EvidenceFormat, { ext: string; type: string }> = {
  md: { ext: "md", type: "text/markdown" },
  json: { ext: "json", type: "application/json" },
  html: { ext: "html", type: "text/html" },
  bibtex: { ext: "bib", type: "application/x-bibtex" },
  ris: { ext: "ris", type: "application/x-research-info-systems" },
};

/** Download the server's canonical bundle. The UI never rebuilds evidence from local state. */
async function downloadEvidence(rootId: string, format: EvidenceFormat): Promise<void> {
  try {
    const res = await authFetch(`/v1/tasks/${rootId}/evidence?format=${format}`);
    const body = await res.text();
    if (!res.ok) {
      let message = res.statusText;
      try {
        message = (JSON.parse(body) as { error?: string }).error ?? message;
      } catch {}
      throw new Error(message);
    }
    const file = EVIDENCE_FILE[format];
    const url = URL.createObjectURL(new Blob([body], { type: file.type }));
    const a = h("a");
    a.href = url;
    a.download = `vicbot-evidence-${rootId}.${file.ext}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    toast((err as Error).message);
  }
}

function rich(text: string, cls = "ev-text"): HTMLElement {
  const root = h("li", cls);
  root.append(markdown(text, (id) => void select(id)));
  return root;
}

// ── attachments ──────────────────────────────────────────────────────────

const fmtBytes = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const canWriteFiles = () => state.meta?.you.scope !== "notify";

function updateSendState(): void {
  els.send.disabled = state.attachBusy > 0 || state.sending;
}

function applyAttachMeta(): void {
  state.attachEnabled = !!state.meta?.capabilities?.attachments?.enabled;
  state.attachMax = state.meta?.capabilities?.attachments?.maxFiles ?? 10;
  els.filesBtn.hidden = !state.attachEnabled;
  renderAttachRow();
}

function attachStatus(a: Pick<Attachment, "status" | "pages" | "textChars" | "textTruncated" | "error">): string {
  if (a.status === "pending") return "Reading…";
  if (a.status === "failed") return "Could not read";
  if (a.status === "empty") return "No extractable text";
  const parts = [a.pages !== null ? `${a.pages} page${a.pages === 1 ? "" : "s"}` : null, `${a.textChars.toLocaleString()} chars${a.textTruncated ? " (cut)" : ""}`].filter(Boolean);
  return parts.join(" · ");
}

function renderAttachRow(): void {
  els.attachRow.hidden = !state.attachEnabled;
  els.attachBtn.hidden = !canWriteFiles();
  const chips: HTMLElement[] = [];
  for (const item of state.pendingFiles) {
    const chip = h("span", `attach-chip ${item.state}`);
    chip.append(h("span", "attach-name", item.name), h("span", "attach-status", item.state === "uploading" ? "Uploading…" : item.state === "failed" ? item.error ?? "Upload failed" : item.attachment ? attachStatus(item.attachment) : "Ready"));
    const x = h("button", "attach-x", "✕");
    x.type = "button";
    x.title = "Remove";
    x.disabled = item.state === "uploading";
    x.onclick = () => {
      // Unstage only: the upload stays in the Files dialog, where deletion is confirmed and explicit.
      const at = state.pendingFiles.indexOf(item);
      if (at >= 0) state.pendingFiles.splice(at, 1);
      renderAttachRow();
      updateSendState();
    };
    chip.append(x);
    chips.push(chip);
  }
  els.attachPending.replaceChildren(...chips);
  const scopeNote = state.attachEnabled && !canWriteFiles() ? "A notify device can read files but not upload them." : "";
  els.attachMsg.textContent = draftAttachNotice || scopeNote;
  updateSendState();
  scheduleDraftSave();
}

function fileIds(): string[] {
  return state.pendingFiles.flatMap((f) => (f.state === "ready" && f.attachment && f.attachment.status !== "failed" ? [f.attachment.id] : []));
}

function filesBusy(): boolean {
  return state.pendingFiles.some((f) => f.state === "uploading");
}

function filesFailed(): boolean {
  return state.pendingFiles.some((f) => f.state === "failed");
}

async function uploadPending(file: File): Promise<void> {
  draftAttachNotice = "";
  const item: PendingFile = { key: crypto.randomUUID(), name: file.name, size: file.size, state: "uploading" };
  state.pendingFiles.push(item);
  state.attachBusy++;
  renderAttachRow();
  try {
    const headers: Record<string, string> = {
      "content-type": file.type || "application/octet-stream",
      "x-vicbot-name": encodeURIComponent(file.name),
    };
    const res = await authFetch("/v1/attachments", { method: "POST", headers, body: file });
    const data = (await res.json().catch(() => ({}))) as { attachment?: Attachment; error?: string };
    if (!res.ok || !data.attachment) throw new Error(data.error ?? res.statusText);
    item.attachment = data.attachment;
    item.state = data.attachment.status === "failed" ? "failed" : "ready";
    item.error = data.attachment.error ?? undefined;
    // The deletion/claim can arrive before this upload's own response; do not keep a dead chip.
    if (state.goneFiles.has(item.attachment.id)) {
      state.goneFiles.delete(item.attachment.id);
      const at = state.pendingFiles.indexOf(item);
      if (at >= 0) state.pendingFiles.splice(at, 1);
    }
  } catch (err) {
    item.state = "failed";
    item.error = (err as Error).message;
    if (unreachable(err)) setReachable(false);
  } finally {
    state.attachBusy--;
    renderAttachRow();
  }
}

async function addFiles(list: FileList | null): Promise<void> {
  if (!list?.length) return;
  // Reset the input on every exit path, or selecting the same file again fires no change event.
  if (!state.attachEnabled) {
    els.attachFile.value = "";
    return toast("This daemon does not support attachments yet.");
  }
  if (!canWriteFiles()) {
    els.attachFile.value = "";
    return toast("A notify device can read files but not upload them.");
  }
  const room = state.attachMax - state.pendingFiles.length;
  if (room <= 0) {
    els.attachFile.value = "";
    return toast(`At most ${state.attachMax} files per message.`);
  }
  const files = [...list].slice(0, room);
  if (list.length > room) toast(`Only ${room} more file${room === 1 ? "" : "s"} fit in this message.`);
  for (const f of files) {
    // Two file pickers can overlap; re-check the live count rather than trusting the first room.
    if (state.pendingFiles.length >= state.attachMax) {
      toast(`At most ${state.attachMax} files per message.`);
      break;
    }
    await uploadPending(f);
  }
  els.attachFile.value = "";
}

function msgFiles(refs: AttachmentRef[] | null | undefined): HTMLElement | null {
  if (!refs?.length) return null;
  const box = h("div", "msg-files");
  for (const a of refs) {
    const b = h("button", `msg-file ${a.status}`, `${a.name} · ${fmtBytes(a.bytes)}`);
    b.type = "button";
    b.title = "Download this file";
    b.onclick = () => void downloadAttachment(a.id, a.name);
    box.append(b);
  }
  return box;
}

async function downloadAttachment(id: string, name: string): Promise<void> {
  try {
    const res = await authFetch(`/v1/attachments/${encodeURIComponent(id)}`);
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(res.status === 404 ? "This file was removed." : data.error ?? res.statusText);
    }
    const url = URL.createObjectURL(await res.blob());
    const a = h("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    toast((err as Error).message);
  }
}

async function removeAttachmentFromStore(id: string, name: string, confirmFirst = true): Promise<void> {
  if (!canWriteFiles()) return toast("A notify device cannot delete files.");
  if (confirmFirst && !confirm(`Delete the stored file “${name}”? The conversation keeps the fact that it was attached, but the file and its text will be gone.`)) return;
  try {
    const r = await api<{ removed: boolean }>(`/v1/attachments/${encodeURIComponent(id)}/delete`, {});
    // A ready chip in this composer may point at the row just deleted, here or in another tab.
    const pending = state.pendingFiles.filter((f) => f.attachment?.id === id);
    if (pending.length) {
      state.pendingFiles = state.pendingFiles.filter((f) => f.attachment?.id !== id);
      renderAttachRow();
    }
    if (state.taskFiles?.attachments.some((a) => a.id === id)) await refreshTaskFiles(state.selected);
    if (els.files.open) await loadFiles();
    if (state.tab === "board") renderPane();
    if (!r.removed) toast("That file was already removed.");
  } catch (err) {
    toast((err as Error).message);
  }
}

async function refreshTaskFiles(taskId: string | null): Promise<void> {
  if (!taskId || !state.attachEnabled) {
    state.taskFiles = null;
    return;
  }
  const view = await api<AttachmentsView>(`/v1/tasks/${encodeURIComponent(taskId)}/attachments`).catch(() => null);
  if (state.selected === taskId) state.taskFiles = view;
}

/** Only the newest list/search response may win; SSE refreshes and typing can overlap. */
let filesSeq = 0;

async function loadFiles(): Promise<void> {
  if (!state.attachEnabled) return;
  const seq = ++filesSeq;
  try {
    const view = await api<AttachmentListView>("/v1/attachments");
    if (seq !== filesSeq) return;
    state.fileList = view;
    state.fileHits = null;
    renderFiles();
  } catch (err) {
    if (seq === filesSeq) els.filesMsg.textContent = (err as Error).message;
  }
}

async function searchFiles(): Promise<void> {
  const q = els.filesQ.value.trim();
  els.filesMsg.textContent = "";
  if (q.length < 2) {
    els.filesMsg.textContent = "Type at least two characters to search file names and extracted text.";
    return;
  }
  const seq = ++filesSeq;
  try {
    const hits = await api<AttachmentSearchView>(`/v1/attachments/search?q=${encodeURIComponent(q)}`);
    if (seq !== filesSeq) return;
    state.fileHits = hits;
    renderFiles();
  } catch (err) {
    if (seq === filesSeq) els.filesMsg.textContent = (err as Error).message;
  }
}

function renderFiles(): void {
  const view = state.fileList;
  if (view) {
    els.filesStorage.textContent = `${view.total} stored · ${fmtBytes(view.bytes)} · ${view.textChars.toLocaleString()} text chars of ${view.maxTextChars.toLocaleString()} · cap ${view.cap} files`;
  }
  const hits = state.fileHits;
  const items: (Attachment & { snippet?: AttachmentSearchView["items"][number]["snippet"] })[] = hits ? hits.items : (view?.items ?? []);
  els.filesMsg.textContent = hits?.note ?? (items.length ? "" : state.fileHits ? "No file matched." : "No files yet. Attach one from the composer.");
  if (hits?.truncated) els.filesMsg.textContent = `${els.filesMsg.textContent} Showing the first ${hits.items.length}.`.trim();
  const rows = items.map((a) => {
    const li = h("li", "lib-item att-item");
    const head = h("div", "lib-head");
    head.append(h("span", "lib-title", a.name), h("span", `att-status ${a.status}`, attachStatus(a)));
    li.append(head);
    const meta = h("div", "lib-meta", `${fmtBytes(a.bytes)} · ${new Date(a.createdAt).toLocaleDateString()}${a.taskId ? ` · #${a.taskId}` : " · not sent"}`);
    li.append(meta);
    if (a.snippet?.length) {
      const snip = h("p", "att-snippet");
      for (const part of a.snippet) snip.append(part.hit ? h("mark", "", part.text) : document.createTextNode(part.text));
      li.append(snip);
    }
    const actions = h("div", "lib-actions");
    const dl = h("button", "small ghost", "Download");
    dl.type = "button";
    dl.onclick = () => void downloadAttachment(a.id, a.name);
    actions.append(dl);
    if (canWriteFiles() && !a.taskId) {
      const rm = h("button", "small ghost", "Delete");
      rm.type = "button";
      rm.onclick = () => void removeAttachmentFromStore(a.id, a.name);
      actions.append(rm);
    }
    li.append(actions);
    return li;
  });
  els.filesList.replaceChildren(...rows);
}

els.attachBtn.onclick = () => els.attachFile.click();
els.attachFile.onchange = () => void addFiles(els.attachFile.files);
els.filesBtn.onclick = () => {
  if (!els.files.open) els.files.showModal();
  els.filesQ.value = "";
  els.filesMsg.textContent = "";
  void loadFiles();
};
els.filesSearch.onclick = () => void searchFiles();
els.filesQ.onkeydown = (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void searchFiles();
  }
};
els.filesClose.onclick = () => els.files.close();
els.statusBtn.onclick = () => void openSystem();
els.systemRefresh.onclick = () => void openSystem();
els.systemClose.onclick = () => els.system.close();
els.usageBtn.onclick = async () => {
  if (!els.usage.open) els.usage.showModal();
  els.usageBody.replaceChildren(h("p", "hint", "Loading…"));
  els.usageMsg.textContent = "";
  try {
    renderUsageDialog(await api<UsageView>("/v1/usage"));
  } catch (err) {
    els.usageBody.replaceChildren();
    els.usageMsg.textContent = (err as Error).message;
  }
};
els.usageClose.onclick = () => els.usage.close();
els.decisionsBtn.onclick = openDecisions;
els.decisionsClose.onclick = () => els.decisions.close();
// A refresh skipped while an input had focus is applied after focus leaves the list. The delay
// lets activeElement settle; rendering rereads drafts and keeps the body's scroll position.
els.decisionsList.addEventListener("focusout", () => {
  setTimeout(() => {
    if (!decisionsRenderPending || !els.decisions.open || decisionFocusInside()) return;
    renderDecisions();
  }, 0);
});
els.decisionAdd.onclick = async () => {
  const title = els.decisionTitle.value.trim();
  if (!title) {
    els.decisionAddMsg.textContent = "Write what needs deciding.";
    return;
  }
  const options = els.decisionOptions.value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    applyDecisions(await send<DecisionView>({ type: "decision-add", title, detail: els.decisionDetail.value.trim(), options }));
    els.decisionTitle.value = "";
    els.decisionDetail.value = "";
    els.decisionOptions.value = "";
    els.decisionAddMsg.textContent = "Added to the bottom of your queue.";
  } catch (err) {
    els.decisionAddMsg.textContent = (err as Error).message;
  }
};
els.decisionTitle.onkeydown = (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    els.decisionAdd.click();
  }
};

function toast(text: string): void {
  const li = h("li", "host status");
  li.append(h("span", "error", text));
  els.thread.append(li);
  els.thread.scrollTop = els.thread.scrollHeight;
}

/** A fetch that never reached the daemon is a TypeError; show that plainly and keep the draft. */
function unreachable(err: unknown): boolean {
  return !navigator.onLine || err instanceof TypeError;
}

// ── outbox ───────────────────────────────────────────────────────────────
// A durable queue for ordinary messages. It is deliberately manual: a message queued while the
// daemon was down may be stale by the time it reconnects, so the person chooses Retry. The original
// request and its idempotency id are immutable. Interrupts are never queued.

type QueueResult = { ok: true; item: OutboxItem } | { ok: false; kind: "problem" | "storage" | "full"; reason: string };

function outboxErrorText(err: unknown): string {
  return `Saved messages are unavailable in this browser: ${(err as Error)?.message ?? String(err)}.`;
}

async function ensureOutboxStore(): Promise<OutboxStore | null> {
  if (state.outboxStore) return state.outboxStore;
  if (state.outboxOpening) return state.outboxOpening;
  state.outboxOpening = openOutboxStore()
    .then((store) => {
      state.outboxStore = store;
      state.outboxError = "";
      return store;
    })
    .catch((err) => {
      state.outboxError = outboxErrorText(err);
      return null;
    })
    .finally(() => {
      state.outboxOpening = null;
    });
  return state.outboxOpening;
}

function outboxTarget(): string {
  if (state.view) {
    const task = state.tasks.get(state.view);
    return `#${state.view}${task ? ` · ${task.title.slice(0, 70)}` : ""}`;
  }
  return state.fresh ? "New conversation" : "Home · VicBot decides where this goes";
}

function putOutboxItem(item: OutboxItem): void {
  const exists = state.outbox.some((x) => x.id === item.id);
  const next = exists ? state.outbox.map((x) => (x.id === item.id ? item : x)) : [...state.outbox, item];
  state.outbox = next.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  renderOutbox();
}

/** Refresh the visible queue from storage without recovering or rewriting any row. */
async function refreshOutboxDisplay(store: OutboxStore): Promise<void> {
  try {
    const items = (await store.all())
      .map(readOutboxItem)
      .filter((item): item is OutboxItem => !!item)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    state.outbox = items;
  } catch (err) {
    state.outboxError = outboxErrorText(err);
  }
  renderOutbox();
}

async function persistOutboxItem(item: OutboxItem): Promise<OutboxItem | null> {
  const store = state.outboxStore;
  if (!store) {
    state.outboxError = "Saved messages are unavailable in this browser; this message was not sent.";
    renderOutbox();
    return null;
  }
  try {
    const outcome = await store.update(item, item.revision);
    if (outcome.status !== "updated") {
      if (outcome.status === "missing") {
        state.outbox = removeOutbox(state.outbox, item.id);
        state.outboxError = "This saved message was removed in another tab, so nothing was sent.";
        renderOutbox();
      } else {
        await refreshOutboxDisplay(store);
        state.outboxError = "This saved message changed in another tab. Review its current state before retrying.";
        renderOutbox();
      }
      return null;
    }
    state.outboxError = "";
    putOutboxItem(outcome.item);
    return outcome.item;
  } catch (err) {
    state.outboxError = outboxErrorText(err);
    renderOutbox();
    return null;
  }
}

/**
 * True when this page may attempt the send; Web Locks keep two tabs from racing the same item.
 * Only a failure to acquire the lock falls back to running the work. An exception from `work`
 * itself is rethrown, never retried: rerunning a send callback can duplicate side effects.
 */
async function withOutboxLock<T>(work: () => Promise<T>): Promise<T | null> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return work();
  let entered = false;
  try {
    return await locks.request("vicbot-outbox-send", { ifAvailable: true }, async (lock) => {
      if (!lock) return null;
      entered = true;
      return await work();
    });
  } catch (err) {
    if (entered) throw err;
    // A browser that exposes Web Locks but refuses this context still gets the daemon's
    // idempotency check; a duplicate request resolves to the first response.
    return work();
  }
}

async function queueOutboxMessage(
  payload: OutboxPayload,
  opts: { id: string; target: string; attachmentNames: string[]; interrupt: boolean },
): Promise<QueueResult> {
  const problem = outboxProblem(payload, { interrupt: opts.interrupt });
  if (problem) return { ok: false, kind: "problem", reason: problem };
  let item: OutboxItem;
  try {
    item = createOutboxItem({
      id: opts.id,
      payload,
      target: opts.target,
      device: state.meta?.you.device ?? null,
      attachmentNames: opts.attachmentNames,
    });
  } catch (err) {
    return { ok: false, kind: "problem", reason: (err as Error).message };
  }
  const store = await ensureOutboxStore();
  if (!store) return { ok: false, kind: "storage", reason: state.outboxError || "Saved messages are unavailable in this browser." };
  try {
    const added = await store.add(item);
    if (!added.ok) {
      state.outbox = added.items;
      state.outboxError = "";
      renderOutbox();
      return { ok: false, kind: "full", reason: added.reason };
    }
    state.outbox = added.items;
  } catch (err) {
    state.outboxError = outboxErrorText(err);
    renderOutbox();
    return { ok: false, kind: "storage", reason: state.outboxError };
  }
  state.outboxError = "";
  renderOutbox();
  return { ok: true, item };
}

async function discardOutboxItem(item: OutboxItem): Promise<void> {
  if (state.outboxInFlight.has(item.id)) {
    toast("This message is still being sent from this page. Wait for the attempt to finish, then discard it.");
    return;
  }
  const warned = item.attempted || item.state === "uncertain";
  if (warned && !confirm("Discard this saved message? If the daemon already accepted it, this cannot undo the message.")) return;
  const store = state.outboxStore;
  if (!store) {
    state.outboxError = "Saved messages are unavailable in this browser; nothing was removed.";
    renderOutbox();
    return;
  }
  let outcome: "deleted" | "sending" | "missing" | "conflict" | null;
  try {
    // A send holds the same lock while it writes `sending` and awaits the daemon. Waiting for the
    // lock here means a discard cannot delete the row out from under an in-flight attempt. The
    // revision check also refuses a discard based on a state another tab has already changed.
    outcome = await withOutboxLock(() => store.deleteIfIdle(item.id, item.revision));
  } catch (err) {
    state.outboxError = outboxErrorText(err);
    renderOutbox();
    return;
  }
  if (outcome === null) {
    toast("Another tab is sending a saved message. Try again when it finishes.");
    return;
  }
  if (outcome === "sending") {
    toast("This message is still being sent. Wait for it to finish, then discard it.");
    return;
  }
  if (outcome === "conflict") {
    await refreshOutboxDisplay(store);
    state.outboxError = "This saved message changed in another tab. Review it, then discard again if it is still the one you mean.";
    renderOutbox();
    return;
  }
  state.outbox = removeOutbox(state.outbox, item.id);
  renderOutbox();
}

/** Copy a rejected or device-bound message into the composer as a new message. */
function copyOutboxText(item: OutboxItem): void {
  const current = els.input.value.trim();
  if (current && current !== item.payload.text.trim() && !confirm("Replace the current draft with this saved message?")) return;
  const context = typeof item.payload.context === "string" ? rootId(item.payload.context) : null;
  if (context && state.tasks.has(context)) openConversation(context);
  else if (item.payload.fresh === true) startFresh();
  else openConversation(null);
  els.input.value = item.payload.text;
  setQuote(null);
  preview();
  els.input.focus();
  toast("Copied to the composer. Attachments and the original quote are not restored; discard the saved item after sending.");
}

function renderOutbox(): void {
  const items = state.outbox;
  els.outbox.hidden = items.length === 0 && !state.outboxError;
  if (els.outbox.hidden) return;
  els.outboxTitle.textContent = items.length ? `${items.length} saved message${items.length === 1 ? "" : "s"}` : "Outbox unavailable";
  els.outboxNote.hidden = items.length === 0 && !state.outboxError;
  els.outboxNote.textContent =
    state.outboxError ||
    "Retrying uses the same message id. Removing one cannot undo a message the daemon already accepted. Interrupts are not queued.";
  els.outboxList.hidden = items.length === 0;
  els.outboxList.replaceChildren(
    ...items.map((item) => {
      const li = h("li", `outbox-item ${item.state}`);
      const line = h("div", "outbox-line");
      line.append(h("span", "outbox-state", outboxStateLabel(item.state)), h("span", "outbox-target", item.target));
      li.append(line);
      const text = item.payload.text.trim().replace(/\s+/g, " ");
      li.append(h("p", "outbox-text", text.length > 220 ? `${text.slice(0, 219)}…` : text));
      const when = [ago(item.createdAt)];
      if (item.attachmentNames.length) when.push(`${item.attachmentNames.length} file${item.attachmentNames.length === 1 ? "" : "s"}`);
      li.append(h("p", "outbox-when", when.join(" · ")));
      if (item.error) li.append(h("p", "outbox-error", item.error));
      const actions = h("div", "outbox-actions");
      if (retryable(item) || item.state === "sending") {
        const retry = h("button", "small", "Retry");
        retry.type = "button";
        retry.disabled = state.outboxInFlight.has(item.id);
        retry.title = item.state === "sending" ? "Retry only if this send has been quiet for a minute." : "Retry with the same message id.";
        retry.onclick = () => void retryOutboxItem(item.id);
        actions.append(retry);
      }
      if (item.state === "rejected" || item.state === "blocked") {
        const copy = h("button", "small ghost", "Copy text");
        copy.type = "button";
        copy.onclick = () => copyOutboxText(item);
        actions.append(copy);
      }
      const discard = h("button", "small ghost danger", "Discard");
      discard.type = "button";
      discard.disabled = state.outboxInFlight.has(item.id) || (item.state === "sending" && !outboxRetryAllowed(item));
      discard.title = discard.disabled ? "This message is being sent. Wait for the attempt to finish." : "Remove this saved message.";
      discard.onclick = () => void discardOutboxItem(item);
      actions.append(discard);
      li.append(actions);
      return li;
    }),
  );
}

async function initOutbox(): Promise<void> {
  const store = await ensureOutboxStore();
  if (!store) {
    renderOutbox();
    return;
  }
  const load = async (owned: boolean) => {
    // A timestamp is not ownership. Without the send lock this page only displays sending rows and
    // never rewrites them; a stale row can be claimed later by an explicit Retry. Only when this
    // page owns the lock is a `sending` row known to be orphaned, so only then is it recovered.
    const result = normalizeOutbox(await store.all(), {
      recoverSending: owned ? undefined : () => false,
    });
    let fallback = false;
    for (const id of result.recovered) {
      const index = result.items.findIndex((x) => x.id === id);
      if (index < 0) continue;
      const item = result.items[index]!;
      const saved = await store.update(item, item.revision).catch(() => null);
      if (saved?.status === "updated") result.items[index] = saved.item;
      else fallback = true;
    }
    if (fallback) {
      // A conflicting or failed recovery write must not leave the locally converted copy on
      // screen. Show whatever is actually stored, even if that is still `sending`.
      return normalizeOutbox(await store.all(), { recoverSending: () => false });
    }
    return result;
  };
  try {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    let loaded: Awaited<ReturnType<typeof load>>;
    if (!locks) {
      loaded = await load(false);
    } else {
      let entered = false;
      try {
        loaded = await locks.request("vicbot-outbox-send", { ifAvailable: true }, async (lock) => {
          entered = true;
          return await load(!!lock);
        });
      } catch (err) {
        if (entered) throw err;
        loaded = await load(false);
      }
    }
    state.outbox = loaded.items;
    state.outboxError = "";
    renderOutbox();
    if (loaded.dropped) {
      toast(`${loaded.dropped} saved outbox ${loaded.dropped === 1 ? "entry was" : "entries were"} unreadable and left untouched.`);
    }
  } catch (err) {
    state.outboxError = outboxErrorText(err);
    renderOutbox();
  }
}

async function retryOutboxItem(id: string, canNavigate: () => boolean = () => true): Promise<boolean> {
  if (state.outboxInFlight.has(id)) return false;
  const current = state.outbox.find((item) => item.id === id);
  if (!current) return false;
  if (current.state === "sending" && !outboxRetryAllowed(current)) {
    toast("This send is still marked in flight. Try again after a minute.");
    return false;
  }
  if (!retryable(current) && current.state !== "sending") return false;
  state.outboxInFlight.add(id);
  renderOutbox();
  try {
    const outcome = await withOutboxLock(async () => {
      const store = await ensureOutboxStore();
      if (!store) return false;
      let item = current;
      try {
        const raw = await store.all();
        const row = raw.find((entry) => !!entry && typeof entry === "object" && (entry as { id?: unknown }).id === id);
        const fresh = readOutboxItem(row);
        if (!fresh) {
          state.outbox = removeOutbox(state.outbox, id);
          renderOutbox();
          return true;
        }
        item = fresh;
      } catch (err) {
        state.outboxError = outboxErrorText(err);
        renderOutbox();
        return false;
      }
      // A `sending` row owned by a page that is no longer alive must not block Retry forever.
      if (item.state === "sending" && outboxRetryAllowed(item)) {
        item = {
          ...item,
          state: "uncertain",
          error: "The sending page stopped responding, so delivery is unknown. Check the conversation before retrying.",
          updatedAt: Date.now(),
        };
        const saved = await persistOutboxItem(item);
        if (!saved) return false;
        item = saved;
      }
      if (!retryable(item)) {
        putOutboxItem(item);
        return false;
      }
      if (!navigator.onLine) {
        // Use the freshly read row, not this tab's cached state, so an item another tab already
        // attempted cannot be relabeled "Not sent" just because this tab is offline.
        const offline = failedAttemptOutcome(item, {
          state: "pending",
          error: "Offline; not sent.",
          unknownError: "Offline; an earlier attempt may have reached VicBot, so delivery is still unknown.",
        });
        await persistOutboxItem({ ...item, ...offline, updatedAt: Date.now() });
        return false;
      }

      // Everything after this point must use the credential that the identity check saw. If another
      // tab re-pairs while the attempt is in flight, this request still belongs to the old device or
      // fails with 401; it cannot silently replay under the new one.
      const credential = token();
      const prior = item;
      let device: string | null = null;
      try {
        const meta = await api<Meta>("/v1/meta", undefined, outboxTimeout(10_000), credential);
        if (token() === credential) state.meta = meta;
        device = meta.you.device;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          signedOut(credential);
          const failed = failedAttemptOutcome(prior, {
            state: "pending",
            error: "Pair this device again to retry.",
            unknownError: "Pair this device again. An earlier attempt may have reached VicBot, so delivery is unknown.",
          });
          await persistOutboxItem({ ...item, ...failed, updatedAt: Date.now() });
        } else {
          if (unreachable(err)) setReachable(false);
          const reason = err instanceof Error ? err.message : String(err);
          const failed = failedAttemptOutcome(prior, {
            state: "pending",
            error: `Could not check this device (${reason}); not sent.`,
            unknownError: `Could not check this device (${reason}); an earlier attempt may have reached VicBot, so delivery is unknown.`,
          });
          await persistOutboxItem({ ...item, ...failed, updatedAt: Date.now() });
        }
        return false;
      }
      const identity = checkOutboxIdentity(item, device);
      if (!identity.ok) {
        const mayHaveLanded = prior.attempted || prior.state === "uncertain" || prior.state === "sending";
        const error = mayHaveLanded
          ? `${identity.reason} An earlier attempt may already have been accepted, so delivery is unknown.`
          : identity.reason;
        await persistOutboxItem({ ...item, state: "blocked", error, updatedAt: Date.now() });
        return false;
      }

      const sending: OutboxItem = {
        ...item,
        state: "sending",
        attempted: true,
        device: identity.bind ? device : item.device,
        error: null,
        updatedAt: Date.now(),
      };
      // This compare-and-set is the claim. If another tab moved the row first (even without Web
      // Locks), the update conflicts and this tab never sends.
      const active = await persistOutboxItem(sending);
      if (!active) return false;
      const failure = (patch: { state: "pending" | "rejected"; error: string; unknownError: string }) => ({
        ...active,
        ...failedAttemptOutcome(prior, patch),
        updatedAt: Date.now(),
      });

      try {
        const result = await sendWithId<{ row?: unknown }>(active.payload, active.id, outboxTimeout(), credential);
        if (!validThreadRow(result?.row)) {
          // A 2xx with a body we cannot read does not prove what the daemon did. Keep the saved
          // request and its id so a later Retry resolves the same idempotency id.
          await persistOutboxItem({
            ...active,
            state: "uncertain",
            error: "VicBot replied, but its response could not be read, so delivery is unknown. Retrying keeps the same message id.",
            updatedAt: Date.now(),
          });
          return false;
        }
        let cleanup: "deleted" | "missing" | "conflict" | null = null;
        try {
          cleanup = await store.deleteIfRevision(id, active.revision);
        } catch {
          cleanup = null;
        }
        if (cleanup === "deleted" || cleanup === "missing") {
          state.outbox = removeOutbox(state.outbox, id);
          renderOutbox();
        } else if (cleanup === "conflict") {
          // Another tab advanced the row while this request was in flight. The message was
          // accepted, but the newer saved state belongs to that tab; leave it intact.
          await refreshOutboxDisplay(store);
          state.outboxError = "VicBot accepted this message, but another tab changed the saved copy. It was left in place; check the conversation before retrying.";
          renderOutbox();
          toast("VicBot accepted this message, but another tab changed the saved copy. Check the conversation before retrying.");
        } else {
          await persistOutboxItem({
            ...active,
            state: "uncertain",
            error: "VicBot accepted this message, but the saved copy could not be removed. Retry to clear it; the daemon reuses the message id.",
            updatedAt: Date.now(),
          });
        }
        addThread(result.row);
        if (canNavigate()) landed(convOf(result.row));
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 401) {
          signedOut(credential);
          await persistOutboxItem(
            failure({
              state: "pending",
              error: "Pair this device again to retry.",
              unknownError: "Pair this device again. An earlier attempt may have reached VicBot, so delivery is unknown.",
            }),
          );
          return false;
        }
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          await persistOutboxItem(
            failure({
              state: "rejected",
              error: `The daemon did not accept this message: ${message}`,
              unknownError: `The latest attempt was not accepted (${message}), but an earlier attempt may have reached VicBot, so delivery is unknown.`,
            }),
          );
          return false;
        }
        if (!(err instanceof ApiError)) setReachable(false);
        await persistOutboxItem({
          ...active,
          state: "uncertain",
          error: `Delivery unknown: ${message}. Retrying keeps the same message id.`,
          updatedAt: Date.now(),
        });
        return false;
      }
    });
    if (outcome === null) {
      toast("Another tab is sending a saved message. Try again when it finishes.");
      return false;
    }
    return outcome;
  } catch (err) {
    state.outboxError = `The saved message could not be retried: ${(err as Error)?.message ?? String(err)}.`;
    renderOutbox();
    return false;
  } finally {
    state.outboxInFlight.delete(id);
    renderOutbox();
  }
}

// ── conversations ────────────────────────────────────────────────────────
// A conversation is a root task with everything said about it. Home shows every message, grouped by conversation.

const rootId = (taskId: string) => state.tasks.get(taskId)?.rootId ?? taskId;
const convOf = (row: ThreadRow): string | null => (row.taskId ? rootId(row.taskId) : null);
const visible = (t: Task) => !t.meta?.mergedInto;
const atHome = () => state.view === null && !state.fresh;
/** Whether a message belongs on screen in the current view. */
const shows = (row: ThreadRow) => (state.fresh ? false : state.view === null || convOf(row) === state.view);

function lastTouched(id: string): number {
  return Math.max(state.tasks.get(id)?.updatedAt ?? 0, state.touched.get(id) ?? 0);
}

function openConversation(id: string | null, opts: { flash?: boolean; keepDetail?: boolean; fresh?: boolean } = {}): void {
  if (draftOpened) saveDraftNow();
  // The window note belongs to the conversation that was opened from a search hit.
  if (state.contextNote && state.contextNote.conv !== id) state.contextNote = null;
  state.view = id;
  state.fresh = !id && !!opts.fresh;
  activeDraftKey = draftKey(state.view, state.fresh);
  // Cleanup after a send must not touch a composer the person opened meanwhile.
  composerGeneration += 1;
  state.unread.delete(id ?? "");
  const q = new URLSearchParams(location.search);
  q.delete("task");
  if (id) q.set("c", id);
  else q.delete("c");
  if (state.fresh) q.set("new", "1");
  else q.delete("new");
  history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}`);
  if (!opts.keepDetail && state.detail && rootId(state.detail.task.id) !== id) void select(null);
  if (opts.flash && id) flashEntry(id);
  renderList();
  renderHead();
  renderThread(true);
  updateComposer();
  if (draftReady) restoreDraft(activeDraftKey);
  els.input.focus();
  draftOpened = draftReady;
}

/** Draws the eye to a conversation entry, e.g. where a message from Home went. */
function flashEntry(id: string): void {
  state.flash = id;
  setTimeout(() => {
    if (state.flash === id) state.flash = null;
    renderList();
  }, 1600);
  renderList();
}

/** Where a message landed: Home stays put and points at the entry; elsewhere the conversation opens. */
function landed(conv: string | null): void {
  if (atHome()) {
    if (conv) flashEntry(conv);
  } else if (conv !== state.view) openConversation(conv, { flash: true });
}

// ── sidebar ──────────────────────────────────────────────────────────────

function renderList(): void {
  const all = [...state.tasks.values()].filter(visible);
  const shown = all.filter((t) => (state.filter === "all" ? true : state.filter === "done" ? FINAL.includes(t.status) : !FINAL.includes(t.status) || Date.now() - lastTouched(t.id) < 30 * 60_000 || t.id === state.view));
  const roots = shown.filter((t) => !t.parentId || !state.tasks.has(t.parentId)).sort((a, b) => lastTouched(b.id) - lastTouched(a.id));
  const home = h("li", `new-conv home ${atHome() ? "sel" : ""}`);
  home.append(h("span", "plus", "⌂"), h("span", "t", "Home"));
  const hostUnread = state.unread.get("") ?? 0;
  if (hostUnread) home.append(h("span", "unread", String(hostUnread)));
  home.title = "Every message in one place. Type here and VicBot decides which conversation it belongs to.";
  home.onclick = () => openConversation(null);
  const fresh = h("li", `new-conv ${state.fresh ? "sel" : ""}`);
  fresh.append(h("span", "plus", "＋"), h("span", "t", "New conversation"));
  fresh.title = "Start a conversation of your own: the next message always becomes a new task.";
  fresh.onclick = startFresh;
  const items: HTMLElement[] = [home, fresh];
  const add = (t: Task, depth: number) => {
    const conv = depth === 0;
    const li = h("li", `${conv && t.id === state.view ? "sel" : ""} ${depth ? "child" : ""} ${state.flash === t.id ? "flash" : ""} ${!depth && state.detail?.task.id === t.id ? "" : ""}`);
    li.onclick = () => {
      if (conv) openConversation(t.id);
      else {
        openConversation(rootId(t.id), { keepDetail: true });
        void select(t.id);
      }
    };
    const sub = h("div", "sub");
    if (t.route) sub.append(h("span", `badge r-${t.route}`, t.route));
    sub.append(h("span", "", t.status.replace(/_/g, " ")));
    if (t.harness) sub.append(h("span", "", t.harness));
    if (t.shape !== "single") sub.append(h("span", "", t.shape));
    const when = h("span", "when", ago(lastTouched(t.id)));
    const unread = conv ? (state.unread.get(t.id) ?? 0) : 0;
    li.append(h("span", `dot ${t.status}`), h("span", "t", t.title), unread ? h("span", "unread", String(unread)) : when, sub);
    const last = !FINAL.includes(t.status) ? activity.get(rootId(t.id))?.steps.at(-1) : undefined;
    if (last && conv) li.append(h("span", "now", last.text));
    items.push(li);
    for (const c of all.filter((x) => x.parentId === t.id).sort((a, b) => a.createdAt - b.createdAt)) if (depth < 3) add(c, depth + 1);
  };
  for (const t of roots) add(t, 0);
  if (items.length === 2) items.push(h("li", "sub empty", state.filter === "active" ? "Nothing running." : "No conversations yet."));
  els.list.replaceChildren(...items);
}

function harnessInfo(id: string) {
  return (state.meta?.harness ?? state.meta?.harnesses ?? []).find((x) => x.id === id);
}

function renderHarnesses(): void {
  if (!state.meta) return;
  const list = state.meta.harness ?? state.meta.harnesses ?? [];
  els.harness.replaceChildren(
    ...list.map((x) => {
      const health = x.health && x.health.state !== "ok" ? x.health : null;
      const paused = health?.state === "blocked";
      const cls = !x.available && !paused ? "off" : health ? "warn" : "";
      const el = h("span", `h ${cls}`, x.id);
      const routes = Object.entries(state.meta!.mapping).filter(([, v]) => v === x.id).map(([key]) => key);
      const label = health?.state === "blocked" ? "paused" : health?.state === "trial" ? "ready to retry" : health?.state;
      const healthNote = health
        ? `\n${label} after ${health.failures} start failure${health.failures === 1 ? "" : "s"}${health.problem ? `: ${health.problem}` : ""}${health.state === "blocked" ? ` (retry in ${Math.max(1, Math.ceil(health.retryInMs / 1000))}s)` : ""}`
        : "";
      el.title = `${x.version ?? ""}${x.problem ? ` — ${x.problem}` : ""}${healthNote}\nserves: ${routes.join(", ") || "fallback only"}${x.capabilities?.web ? "\nweb search" : ""}`;
      return el;
    }),
  );
  const caps = state.meta.capabilities;
  els.statusBtn.hidden = false;
  els.devicesBtn.hidden = state.meta.you.scope !== "full";
  els.profileBtn.hidden = state.meta.you.scope !== "full";
  els.watchesBtn.hidden = state.meta.you.scope !== "full" || !caps?.watches;
  els.marketBtn.hidden = !caps?.market;
  els.marketBtn.title = `${state.meta.market?.installed ?? 0} installed · ${state.meta.market?.enabled ?? 0} enabled`;
  els.libraryBtn.hidden = !caps?.library;
  els.paperBtn.hidden = !caps?.papers || state.meta.you.scope === "notify";
  els.usageBtn.hidden = !caps?.usage;
  els.decisionsBtn.hidden = !caps?.decisions;
  els.searchBtn.hidden = !caps?.search;
  if (!snapshotChoiceInitialized && state.meta) {
    // The checkbox must show the daemon default once, then reflect the person's choice. Sending it
    // as an explicit boolean is what lets an unchecked box opt out when VICBOT_SNAPSHOT=1 is set.
    els.snapshot.checked = !!caps?.snapshots?.enabled;
    snapshotChoiceInitialized = true;
  }
  els.stale.hidden = !!caps?.library && !!caps?.market && !!caps?.watches && !!caps?.sources;
  renderDecisionsCount();
  applyAttachMeta();
}

function renderHead(): void {
  const t = state.view ? state.tasks.get(state.view) : null;
  els.headTitle.textContent = t ? t.title : state.fresh ? "New conversation" : "Home";
  els.headSub.textContent = t
    ? `#${t.id} · ${t.status.replace(/_/g, " ")}${t.harness ? ` · ${t.harness}` : ""}`
    : state.fresh
      ? "Your next message starts its own conversation. Auto is fine."
      : "Everything in one place. Follow-ups return to their conversation; new topics start their own.";
  els.headDetails.hidden = !t;
}

// ── thread ───────────────────────────────────────────────────────────────

function cardNode(card: Card): HTMLElement {
  const box = h("div", `card ${card.status}`);
  box.dataset.card = card.id;
  // A question's body is the ask. Older cards repeated it in the title, so show one label and the
  // body; the task id is already in the heading and every row around the card.
  if (card.kind === "question" && card.body) {
    box.append(h("div", "ct", "Needs your answer"));
    box.append(h("div", "cb", card.body));
  } else {
    box.append(h("div", "ct", card.title));
    if (card.body && card.kind !== "contradiction") box.append(h("div", "cb", card.body));
    else if (card.body) box.append(h("div", "cb", card.body.split("\n").slice(0, -1).join("\n")));
  }
  if (card.status !== "open") {
    const a = card.answer;
    box.append(h("div", "ans", card.status === "expired" ? "No longer needed." : `Answered${a?.option ? `: ${card.options.find((o) => o.id === a.option)?.label ?? a.option}` : ""}${a?.text ? ` — “${a.text}”` : ""} (${a?.device ?? "?"})`));
    return box;
  }
  if (state.meta?.you.scope === "notify" && card.kind !== "question" && card.kind !== "approval") {
    box.append(h("p", "hint", "Only a standard or full-scope device can answer this card."));
    return box;
  }
  const row = h("div", "co");
  let input: HTMLInputElement | null = null;
  if (card.allowText) {
    input = h("input");
    input.placeholder = "Your answer…";
    input.onkeydown = (e) => e.key === "Enter" && (e.preventDefault(), answer(card, null, input!.value));
    row.append(input);
  }
  for (const o of card.options) {
    const b = h("button", `small ${o.irreversible ? "irr" : ""}`, o.label);
    b.onclick = () => answer(card, o.id, input?.value ?? "");
    row.append(b);
  }
  if (card.allowText && !card.options.length) {
    const b = h("button", "small primary", "Answer");
    b.onclick = () => answer(card, null, input!.value);
    row.append(b);
  }
  box.append(row);
  if (card.kind === "question" || card.kind === "approval") {
    box.append(h("p", "hint", "Answers are recorded in this conversation and sent to the bot. Do not paste passwords or one-time codes."));
  }
  return box;
}

async function answer(card: Card, option: string | null, text: string): Promise<void> {
  try {
    const c = await send<Card>({ type: "answer", cardId: card.id, option, text });
    upsertCard(c);
  } catch (err) {
    toast((err as Error).message);
  }
}

const onTask = (id: string) => {
  if (state.tasks.has(id) && rootId(id) !== state.view) openConversation(rootId(id));
  void select(id);
};

/** The selected text inside a message, if the person selected part of it. */
function selectionIn(node: HTMLElement): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return "";
  const range = sel.getRangeAt(0);
  return node.contains(range.commonAncestorContainer) ? sel.toString().trim() : "";
}

function quoteAction(row: ThreadRow, li: HTMLElement): HTMLElement {
  const bar = h("div", "m-actions");
  const b = h("button", "small ghost", "Quote");
  b.title = "Quote this message. Select part of it first to quote only that part.";
  b.onmousedown = (e) => e.preventDefault();
  b.onclick = (e) => {
    e.stopPropagation();
    const part = selectionIn(li);
    setQuote({ rowId: row.id, author: row.author, taskId: row.taskId, text: part || plain(row) });
    window.getSelection()?.removeAllRanges();
  };
  bar.append(b);
  return bar;
}

/** A row's text as the person reads it: a report without its "Done: #id title" line. */
function plain(row: ThreadRow): string {
  return row.kind === "report" ? row.text.slice(row.text.indexOf("\n") + 1) : row.text;
}

function quoteBlock(q: Quote): HTMLElement {
  const box = h("blockquote", "q");
  const who = q.author === "person" ? "You" : "VicBot";
  box.append(h("span", "q-who", `${who}${q.taskId ? ` · #${q.taskId}` : ""}`), h("span", "q-text", q.text));
  box.onclick = (e) => {
    e.stopPropagation();
    jumpTo(q.rowId, q.taskId);
  };
  return box;
}

function jumpTo(rowId: number, taskId: string | null): void {
  const row = state.rows.get(rowId);
  const conv = row ? convOf(row) : taskId ? rootId(taskId) : null;
  if (row ? !shows(row) : conv !== state.view) openConversation(conv);
  const node = els.thread.querySelector<HTMLElement>(`[data-row="${rowId}"]`);
  if (!node) return;
  node.scrollIntoView({ block: "center", behavior: "smooth" });
  node.classList.add("hl");
  setTimeout(() => node.classList.remove("hl"), 1500);
}

// ── local search ─────────────────────────────────────────────────────────
// A hit may be outside the newest 300 thread rows (or its conversation outside the newest 300
// tasks). Opening one loads its bounded context first, then uses the ordinary conversation path.

function snippetNode(parts: SearchSnippetPart[]): HTMLElement {
  const span = h("span", "search-snippet");
  for (const part of parts) {
    if (!part.text) continue;
    // Plain text only; a hit is a highlight, never HTML.
    span.append(part.hit ? h("mark", "", part.text) : document.createTextNode(part.text));
  }
  return span;
}

function searchNode(title: string, meta: string, snippet: SearchSnippetPart[], open: () => void): HTMLElement {
  const li = h("li", "search-hit");
  const b = h("button", "search-open") as HTMLButtonElement;
  b.type = "button";
  b.append(h("span", "search-title", title), h("span", "search-meta", meta), snippetNode(snippet));
  b.onclick = open;
  li.append(b);
  return li;
}

function renderSearch(view: SearchView): void {
  const groups: HTMLElement[] = [];
  if (view.conversations.length) {
    groups.push(h("h4", "", "Conversations"));
    const ul = h("ul", "search-list");
    for (const c of view.conversations) {
      ul.append(searchNode(`#${c.id} · ${c.title}`, `${c.status.replace(/_/g, " ")} · updated ${ago(c.updatedAt)}`, c.snippet, () => void openSearchHit(null, c.id, c.latestRowId)));
    }
    groups.push(ul);
  }
  if (view.messages.length) {
    groups.push(h("h4", "", "Messages"));
    const ul = h("ul", "search-list");
    for (const m of view.messages) {
      const conv = m.conversationId ? `#${m.conversationId}${m.conversationTitle ? ` · ${m.conversationTitle}` : ""}` : "Home";
      ul.append(searchNode(conv, `${m.author === "person" ? "You" : "VicBot"} · ${ago(m.ts)} · message ${m.rowId}`, m.snippet, () => void openSearchHit(m.rowId, m.conversationId)));
    }
    groups.push(ul);
  }
  if (!groups.length) groups.push(h("p", "hint", "No matches."));
  els.searchResults.replaceChildren(...groups);
  const bits: string[] = [];
  if (view.conversations.length || view.messages.length) {
    bits.push(`${view.conversations.length} conversation${view.conversations.length === 1 ? "" : "s"} · ${view.messages.length} message${view.messages.length === 1 ? "" : "s"}`);
  }
  if (view.truncated) bits.push(`showing up to ${view.limit} per group`);
  if (view.note) bits.push(view.note);
  els.searchMsg.textContent = bits.join(" · ");
}

async function runSearch(): Promise<void> {
  const q = els.searchQ.value.trim();
  const seq = ++state.searchSeq;
  if (q.length < 2) {
    els.searchResults.replaceChildren();
    els.searchMsg.textContent = q ? "Type at least two characters." : "";
    return;
  }
  els.searchMsg.textContent = "Searching…";
  try {
    const view = await api<SearchView>(`/v1/search?q=${encodeURIComponent(q)}&limit=10`);
    if (seq === state.searchSeq) renderSearch(view);
  } catch (err) {
    if (seq !== state.searchSeq) return;
    els.searchResults.replaceChildren();
    els.searchMsg.textContent = (err as Error).message;
  }
}

function openSearchDialog(): void {
  if (!els.search.open) els.search.showModal();
  els.searchQ.focus();
  els.searchQ.select();
  if (els.searchQ.value.trim().length >= 2 && !els.searchResults.childElementCount) void runSearch();
}

/** Fetches a conversation's task when it is older than the newest 300; the view needs it. */
async function ensureTaskLoaded(id: string): Promise<boolean> {
  if (state.tasks.has(id)) return true;
  try {
    const d = await api<{ task: Task; parent: Task | null }>(`/v1/tasks/${encodeURIComponent(id)}`);
    if (d.parent) state.tasks.set(d.parent.id, d.parent);
    state.tasks.set(d.task.id, d.task);
    renderList();
    return true;
  } catch (err) {
    toast(`That conversation could not be opened: ${(err as Error).message}`);
    return false;
  }
}

/** Loads a bounded window around a message, merges it, opens its conversation and jumps to it. */
async function loadContextAt(rowId: number, conversationId: string | null): Promise<void> {
  const ctx = await api<ThreadContextView>(`/v1/thread/${rowId}/context`);
  for (const t of ctx.tasks) state.tasks.set(t.id, t);
  for (const r of ctx.rows) {
    state.rows.set(r.id, r);
    const conv = convOf(r);
    if (conv) state.touched.set(conv, Math.max(state.touched.get(conv) ?? 0, r.ts));
  }
  state.contextNote = {
    conv: ctx.conversationId,
    firstId: ctx.rows[0]?.id ?? rowId,
    lastId: ctx.rows[ctx.rows.length - 1]?.id ?? rowId,
    hasOlder: ctx.hasOlder,
    olderId: ctx.olderId,
    hasNewer: ctx.hasNewer,
    newerId: ctx.newerId,
  };
  openConversation(ctx.conversationId);
  requestAnimationFrame(() => jumpTo(rowId, ctx.conversationId));
}

async function openSearchHit(rowId: number | null, conversationId: string | null, latestRowId: number | null = null): Promise<void> {
  els.search.close();
  if (conversationId && !(await ensureTaskLoaded(conversationId))) return;
  try {
    if (rowId === null) {
      // A conversation older than the newest 300 still opens with its latest messages loaded.
      if (conversationId && latestRowId !== null && !state.rows.has(latestRowId)) {
        await loadContextAt(latestRowId, conversationId);
        return;
      }
      openConversation(conversationId);
      if (latestRowId !== null) jumpTo(latestRowId, conversationId);
      return;
    }
    if (state.rows.has(rowId)) {
      openConversation(conversationId);
      jumpTo(rowId, conversationId);
      return;
    }
    await loadContextAt(rowId, conversationId);
  } catch (err) {
    toast(`That result could not be loaded: ${(err as Error).message}`);
  }
}

els.searchBtn.onclick = openSearchDialog;
els.searchClose.onclick = () => els.search.close();
els.searchGo.onclick = () => {
  if (state.searchTimer) clearTimeout(state.searchTimer);
  void runSearch();
};
els.searchQ.oninput = () => {
  if (state.searchTimer) clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => void runSearch(), 220);
};
els.searchQ.onkeydown = (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  if (state.searchTimer) clearTimeout(state.searchTimer);
  void runSearch();
};
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openSearchDialog();
  }
});

const WHY: Partial<Record<FrameReason, string>> = {
  followup: "it reads as a follow-up to the last conversation",
  similar: "same topic",
  quote: "you quoted it",
  mention: "you mentioned it",
  "asked-new": "as you asked",
  stopped: "the one you were in was stopped",
};

/** Why a message went where it did, phrased for the view it is shown in. */
function frameText(row: ThreadRow): string | null {
  const f = row.frame!;
  const conv = convOf(row);
  const title = conv ? (state.tasks.get(conv)?.title ?? "") : "";
  const name = conv ? `#${conv}${title ? ` ${title.length > 36 ? `${title.slice(0, 35)}…` : title}` : ""}` : "";
  const alt = f.alt && state.tasks.get(f.alt);
  if (f.reason === "split") return atHome() ? `Split into its own conversation, ${name}` : "Split into its own conversation";
  if (f.reason === "merged") return atHome() ? `Moved to ${name}` : "Moved here";
  const why = WHY[f.reason];
  if (f.decision === "continue") return why ? (atHome() ? `Went to ${name}: ${why}` : `Continued here: ${why}`) : null;
  if (f.decision !== "new") return null;
  if (why) return `New conversation, ${why}`;
  return f.reason === "new" && alt ? `New conversation. Related to #${f.alt} ${alt.title}?` : null;
}

function frameChip(row: ThreadRow): HTMLElement | null {
  const f = row.frame;
  if (!f || f.reason === "chosen") return null;
  const alt = f.alt && state.tasks.get(f.alt);
  const text = frameText(row);
  if (!text) return null;
  const chip = h("div", "frame");
  chip.append(h("span", "", `↪ ${text}`));
  const move = (to: string, label: string) => {
    const b = h("button", "small ghost", label);
    b.onclick = async (e) => {
      e.stopPropagation();
      try {
        const r = await send<{ row?: ThreadRow }>({ type: "reframe", rowId: row.id, to });
        if (r.row) {
          state.rows.set(r.row.id, r.row);
          if (atHome()) renderThread();
          landed(convOf(r.row));
        }
      } catch (err) {
        toast((err as Error).message);
      }
    };
    chip.append(b);
  };
  if (state.meta?.you.scope !== "notify") {
    if (f.decision !== "new") move("new", "Make it a new task");
    if (alt && f.alt !== f.taskId) move(f.alt!, `Move to #${f.alt}`);
  }
  return chip;
}

function threadNode(row: ThreadRow): HTMLElement | null {
  if (row.delivery === "suppressed") return null;
  if (row.kind === "card" && row.cardId) {
    const li = h("li", "host");
    li.dataset.cardRow = row.cardId;
    li.dataset.row = String(row.id);
    const card = state.cards.get(row.cardId);
    li.append(card ? cardNode(card) : h("div", "card", row.text));
    return li;
  }
  if (row.author === "person") {
    const li = h("li", "person");
    li.dataset.row = String(row.id);
    const chip = frameChip(row);
    // With a frame chip the message text lives in a bubble inside the outer row. The Quote button
    // must measure the selection against that bubble, not the detached original <li>.
    const holder = chip ? h("div", "person") : li;
    if (row.quote) holder.append(quoteBlock(row.quote));
    holder.append(h("div", "p-text", row.text));
    const files = msgFiles(row.attachments);
    if (files) holder.append(files);
    holder.append(quoteAction(row, holder));
    if (!chip) return li;
    const wrap = h("li", "person-wrap");
    wrap.dataset.row = String(row.id);
    li.removeAttribute("data-row");
    wrap.append(holder, chip);
    return wrap;
  }
  const kind = row.kind === "report" ? `report ${/^Done/.test(row.text) ? "done" : /^Idea/.test(row.text) ? "done idea" : /^Blocked/.test(row.text) ? "blocked" : "failed"}` : row.kind;
  const li = h("li", `host ${kind}`);
  li.dataset.row = String(row.id);
  if (row.kind !== "report") {
    const body = h("div", "h-text");
    body.append(markdown(row.text, onTask));
    li.append(body, h("span", "ts", clock(row.ts)), quoteAction(row, li));
    return li;
  }
  const nl = row.text.indexOf("\n");
  const head = h("div", "r-head");
  const first = nl < 0 ? row.text : row.text.slice(0, nl);
  const inside = !!row.taskId && convOf(row) === state.view;
  head.append(inside ? h("span", "r-state", first.split(":")[0]!) : linked(first), h("span", "ts", clock(row.ts)));
  const body = h("div", "r-body");
  const summary = nl < 0 ? "" : row.text.slice(nl + 1);
  body.append(markdown(summary, onTask));
  li.append(head, body);
  const full = row.taskId ? state.tasks.get(row.taskId)?.result : null;
  const fullText = full ? full.replace(/<verdict>[\s\S]*?<\/verdict>/g, "").trim() : "";
  const bar = quoteAction(row, li);
  const glance = fullText ? digestNode(fullText) : null;
  if (glance) body.replaceChildren(glance);
  if (fullText && (glance || fullText.length > summary.replace(/…$/, "").length + 20)) {
    const toggle = h("button", "small ghost r-more", "Show full answer");
    let open = false;
    toggle.onclick = () => {
      open = !open;
      body.replaceChildren(open ? markdown(fullText, onTask) : (glance ?? markdown(summary, onTask)));
      toggle.textContent = open ? (glance ? "Show summary" : "Show less") : "Show full answer";
      if (!open) li.scrollIntoView({ block: "nearest" });
    };
    bar.prepend(toggle);
  }
  li.append(bar);
  return li;
}

/** A long answer at a glance: the conclusion, how many parts, and each part's leading sentence. Null for short answers. */
function digestNode(full: string): HTMLElement | null {
  const d = digest(full);
  if (d.short || (!d.conclusion && d.parts.length < 2)) return null;
  const box = h("div", "digest");
  if (d.conclusion) {
    const c = h("div", "dg-conc");
    c.append(h("span", "dg-label", "Conclusion"), inline(d.conclusion, onTask));
    box.append(c);
  }
  if (d.parts.length) {
    box.append(h("div", "dg-count", `${d.parts.length} part${d.parts.length > 1 ? "s" : ""} in the full answer`));
    const ol = h("ol", "dg-parts");
    for (const p of d.parts.slice(0, 6)) {
      const li = h("li");
      if (p.title) li.append(h("b", "", p.title), document.createTextNode(p.lead ? " — " : ""));
      if (p.lead) li.append(inline(p.lead, onTask));
      ol.append(li);
    }
    if (d.parts.length > 6) ol.append(h("li", "dg-more", `+${d.parts.length - 6} more in the full answer`));
    box.append(ol);
  }
  return box;
}

/** Where the progress card goes: after the newest message that started a turn. */
function turnStart(rows: ThreadRow[]): ThreadRow | null {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.author === "person" && rows[i]!.frame?.decision !== "ack") return rows[i]!;
  return null;
}

function viewRows(): ThreadRow[] {
  return [...state.rows.values()].filter((r) => r.delivery !== "suppressed" && shows(r)).sort((a, b) => a.id - b.id);
}

/** The row a conversation's progress card follows: the "Started #…" reply to its current turn, or the turn itself. */
function anchorOf(rows: ThreadRow[]): { turn: ThreadRow | null; anchor: number | undefined } {
  const turn = turnStart(rows);
  const at = turn ? rows.findIndex((r) => r.id === turn.id) : -1;
  const next = at >= 0 ? rows[at + 1] : undefined;
  return { turn, anchor: next && next.author === "host" && next.kind === "status" && /^Started #/.test(next.text) ? next.id : turn?.id };
}

/** Home's label above a run of messages from one conversation; a click opens it. */
function convTag(id: string): HTMLElement {
  const t = state.tasks.get(id);
  const li = h("li", "conv-tag");
  li.dataset.conv = id;
  const b = h("button", "ghost small");
  b.append(h("span", `dot ${t?.status ?? ""}`), h("span", "", `#${id}${t ? ` · ${t.title}` : ""}`));
  b.title = "Open this conversation";
  b.onclick = () => openConversation(id);
  li.append(b);
  return li;
}

/** The conversation of the last message on screen in Home, so a live message knows whether it needs a label. */
let lastTag: string | null = null;

/** First-run Home: a calm starting point instead of an empty thread and a bare composer. */
function welcomeNode(): HTMLElement {
  const li = h("li", "host status welcome");
  const starts: [string, string][] = [
    ["Explore a question", "Explore this question and give me a short, cited answer: "],
    ["Plan a build", "Plan and build "],
    ["Check status", "status"],
  ];
  const buttons = starts.map(([label, prompt]) => {
    const b = h("button", "welcome-start", label) as HTMLButtonElement;
    b.type = "button";
    b.onclick = () => {
      els.input.value = prompt;
      els.input.dispatchEvent(new Event("input", { bubbles: true }));
      els.input.focus();
      els.input.setSelectionRange(prompt.length, prompt.length);
    };
    return b;
  });
  const startRow = h("div", "welcome-starts");
  startRow.append(...buttons);
  li.append(
    h("span", "welcome-mark", "V"),
    h("h2", "welcome-title", "What should we take off your plate?"),
    h("p", "welcome-sub", "Follow-ups stay in their conversation; a new topic gets its own. Quick work goes to pi, exploration to codex, heavy work to omp — and you can keep talking while it runs."),
    startRow,
  );
  return li;
}

function renderThread(toBottom = false): void {
  const stick = toBottom || els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 200;
  const rows = viewRows();
  const nodes: HTMLElement[] = [];
  const t = state.view ? state.tasks.get(state.view) : null;
  if (t && !rows.some((r) => r.author === "person")) {
    const li = h("li", "person");
    li.append(h("div", "p-text", t.goal));
    nodes.push(li);
  }
  const live: { a: Activity; turn: ThreadRow | null }[] = [];
  const after = new Map<number, Activity>();
  const pending: Activity[] = [];
  const place = (conv: Task, own: ThreadRow[]) => {
    const a = ensureActivity(conv);
    const { turn, anchor } = anchorOf(own);
    live.push({ a, turn });
    if (anchor !== undefined) after.set(anchor, a);
    else pending.push(a);
  };
  if (t) place(t, rows);
  else if (atHome())
    for (const c of state.tasks.values()) {
      if (c.rootId !== c.id || !visible(c) || FINAL.includes(c.status)) continue;
      place(c, rows.filter((r) => convOf(r) === c.id));
    }
  lastTag = null;
  for (const row of rows) {
    const conv = convOf(row);
    if (atHome() && conv && conv !== lastTag) nodes.push(convTag(conv));
    if (atHome()) lastTag = conv;
    const note = state.contextNote;
    const mine = !atHome() && note && note.conv === state.view ? note : null;
    // Only a known adjacent id can prove a gap. A daemon that omits it (or a malformed response)
    // must not make the shell claim messages are missing.
    if (mine && row.id === mine.firstId && mine.hasOlder && typeof mine.olderId === "number" && !state.rows.has(mine.olderId)) {
      nodes.push(h("li", "context-note", "… older messages in this conversation are not loaded."));
    }
    const n = threadNode(row);
    if (n) nodes.push(n);
    const a = after.get(row.id);
    if (a) nodes.push(a.el);
    if (mine && row.id === mine.lastId && mine.hasNewer && typeof mine.newerId === "number" && !state.rows.has(mine.newerId)) {
      nodes.push(h("li", "context-note", "… messages between this window and the newest loaded ones are not loaded; the latest appear below."));
    }
  }
  if (t) nodes.splice(Math.min(1, nodes.length), 0, ...pending.map((a) => a.el));
  else nodes.push(...pending.map((a) => a.el));
  if (atHome() && !rows.length) nodes.push(welcomeNode());
  if (state.fresh) nodes.push(h("li", "host status", "A new conversation. Your next message starts its own task, whatever it says. Quoting a message brings it along as context."));
  els.thread.replaceChildren(...nodes);
  for (const { a, turn } of live) {
    a.turnAt = turn?.ts ?? 0;
    renderActivity(a);
  }
  if (stick) els.thread.scrollTop = els.thread.scrollHeight;
}

/** A 2xx body must look like a real thread row before we treat the send as resolved. */
function validThreadRow(value: unknown): value is ThreadRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "number" &&
    Number.isFinite(row.id) &&
    typeof row.ts === "number" &&
    Number.isFinite(row.ts) &&
    (row.author === "person" || row.author === "host") &&
    (row.kind === "say" || row.kind === "report" || row.kind === "card" || row.kind === "status") &&
    typeof row.text === "string" &&
    (row.taskId === null || typeof row.taskId === "string") &&
    (row.cardId === null || typeof row.cardId === "string") &&
    (row.pointer === null || typeof row.pointer === "string") &&
    (row.delivery === "sent" || row.delivery === "suppressed")
  );
}

function addThread(row: ThreadRow): void {
  const known = state.rows.has(row.id);
  state.rows.set(row.id, row);
  state.lastThread = Math.max(state.lastThread, row.id);
  const conv = convOf(row);
  if (conv) state.touched.set(conv, Math.max(state.touched.get(conv) ?? 0, row.ts));
  if (known) return renderThread();
  if (!shows(row)) {
    if (row.author === "host" && row.delivery !== "suppressed" && (row.kind === "report" || row.kind === "card" || row.kind === "say")) state.unread.set(conv ?? "", (state.unread.get(conv ?? "") ?? 0) + 1);
    renderListSoon();
    return;
  }
  const stick = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 120;
  if (row.author === "person" && row.frame?.decision !== "ack") return renderThread();
  if (row.author === "host" && row.kind === "status" && /^Started #/.test(row.text)) return renderThread();
  const node = threadNode(row);
  if (!node) return;
  if (atHome() && conv && conv !== lastTag) els.thread.append(convTag(conv));
  if (atHome()) lastTag = conv;
  els.thread.append(node);
  if (stick) els.thread.scrollTop = els.thread.scrollHeight;
  renderListSoon();
}

function upsertCard(card: Card): void {
  state.cards.set(card.id, card);
  for (const li of els.thread.querySelectorAll<HTMLElement>(`[data-card-row="${card.id}"]`)) li.replaceChildren(cardNode(card));
  if (state.detail && card.taskId === state.detail.task.id) {
    const i = state.detail.cards.findIndex((c) => c.id === card.id);
    if (i >= 0) state.detail.cards[i] = card;
    else state.detail.cards.unshift(card);
    renderDetailCards();
  }
}

// ── live progress ────────────────────────────────────────────────────────

interface Activity {
  taskId: string;
  el: HTMLElement;
  steps: (Step & { child: boolean; ts: number })[];
  thinking: string;
  lastAt: number;
  /** When the current turn started; only its steps are shown. */
  turnAt: number;
  loaded: boolean;
}

const activity = new Map<string, Activity>();
const SHOWN_STEPS = 4;
/** The paused header already says this; repeating it as the last progress line adds nothing. */
const PAUSE_STEP = new Set(["Waiting for your answer", "Waiting for your approval", "Waiting for a route"]);

function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function webOn(t: Task): boolean {
  return !!t.web && !!harnessInfo(t.harness ?? "")?.capabilities?.web;
}

const PHASE: Partial<Record<Task["status"], string>> = {
  queued: "Queued",
  working: "Working",
  verifying: "Checking the result",
  waiting_input: "Waiting for you",
  waiting_approval: "Waiting for your approval",
  waiting_child: "Waiting on its parts",
  waiting_timer: "Scheduled",
  needs_route: "Waiting for a route",
};

function ensureActivity(t: Task): Activity {
  let a = activity.get(t.id);
  if (!a) {
    a = { taskId: t.id, el: h("li", "activity"), steps: [], thinking: "", lastAt: t.updatedAt, turnAt: 0, loaded: false };
    activity.set(t.id, a);
    void loadActivity(a);
  }
  return a;
}

/** Adds one event to its conversation's progress. Child tasks report into their root's card. */
function track(taskId: string, se: StoredEvent): void {
  const a = activity.get(rootId(taskId));
  if (!a) return;
  a.lastAt = se.ts;
  if (se.event.kind === "thinking") {
    a.thinking = thought(se.event.text);
    return;
  }
  const step = stepOf(se.event, se.runId);
  if (!step) return;
  if (se.event.kind === "tool" || se.event.kind === "run") a.thinking = "";
  const child = taskId !== a.taskId;
  const i = step.key ? a.steps.findIndex((x) => x.key === step.key) : -1;
  if (i >= 0) a.steps[i] = { ...a.steps[i]!, tone: step.tone };
  else a.steps.push({ ...step, child, ts: se.ts });
  if (a.steps.length > 300) a.steps.splice(0, a.steps.length - 300);
}

function renderActivity(a: Activity): void {
  const t = state.tasks.get(a.taskId);
  if (!t) return;
  const final = FINAL.includes(t.status);
  // A task waiting on the person is not working. Stop the live clock so a paused task cannot look
  // busy for 20 minutes; show when it paused and how long the turn took instead.
  const paused = ["waiting_input", "waiting_approval", "waiting_child", "waiting_timer", "needs_route"].includes(t.status);
  // Rebuilding the card replaces its Details and Stop buttons. A one-second repaint must not steal
  // keyboard focus from them, so leave a live card alone while focus is inside it.
  if (!final && !paused && a.el.contains(document.activeElement)) return;
  // Different tool calls can describe the same bookkeeping step ("Filing its verdict" twice).
  // Collapse only adjacent identical lines; the hidden-step count follows the compacted list.
  const steps = a.steps
    .filter((s) => s.ts >= a.turnAt)
    .filter((s) => !(paused && PAUSE_STEP.has(s.text)))
    .filter((s, i, all) => i === 0 || s.text !== all[i - 1]!.text || s.tone !== all[i - 1]!.tone);
  if ((final && !steps.length && a.loaded) || t.status === "needs_route" || (t.status === "waiting_input" && !steps.length)) {
    a.el.className = "activity none";
    a.el.replaceChildren();
    return;
  }
  a.el.className = `activity ${final || paused ? `ended ${t.status}` : "live"}`;
  const head = h("div", "a-head");
  head.append(h("span", `dot ${t.status}`));
  const who = [t.harness, t.route && `${t.route} · ${t.effort}`, webOn(t) && "web search on"].filter(Boolean).join(" · ");
  const since = a.turnAt || t.createdAt;
  const took = dur(Math.max(t.updatedAt, a.lastAt) - since);
  if (final) {
    const verb = t.status === "done" ? "Finished" : t.status === "cancelled" ? "Stopped" : t.status === "blocked" ? "Blocked" : "Failed";
    head.append(h("span", "a-phase", `${verb} in ${took}`), h("span", "a-who", `${who} · ${steps.filter((s) => s.key).length} tool calls`));
  } else if (paused) {
    head.append(h("span", "a-phase", PHASE[t.status] ?? t.status.replace(/_/g, " ")), h("span", "a-who", `${who} · paused after ${took}`));
  } else {
    head.append(h("span", "a-phase", PHASE[t.status] ?? t.status.replace(/_/g, " ")), h("span", "a-who", who), h("span", "a-clock", dur(Date.now() - since)));
  }
  head.onclick = () => select(t.id);
  const nodes: HTMLElement[] = [head];
  if (!final) {
    const list = h("ol", "a-steps");
    const hidden = steps.length - SHOWN_STEPS;
    if (hidden > 0) {
      const more = h("li", "a-more", `+${hidden} earlier step${hidden > 1 ? "s" : ""}`);
      more.onclick = () => select(t.id);
      list.append(more);
    }
    for (const s of steps.slice(-SHOWN_STEPS)) {
      const li = h("li", `a-step ${s.tone}`);
      li.append(h("span", "a-ic"), document.createTextNode(`${s.child ? "↳ " : ""}${s.text}`));
      list.append(li);
    }
    const quiet = Date.now() - a.lastAt;
    if (t.status === "working" || t.status === "verifying") {
      const now = h("li", "a-now");
      now.textContent = a.thinking ? a.thinking : quiet > 45_000 ? `Quiet for ${dur(quiet)}; the run is still alive` : steps.length ? "Thinking…" : "Starting up…";
      list.append(now);
    }
    if (list.childElementCount) nodes.push(list);
    const row = h("div", "a-actions");
    const open = h("button", "small ghost", "Details");
    open.onclick = () => select(t.id);
    row.append(open);
    if (state.meta?.you.scope !== "notify") {
      const stop = h("button", "small ghost danger", t.status === "working" || t.status === "verifying" || t.status === "queued" ? "Stop" : "Cancel");
      stop.onclick = () => stopTask(t);
      row.append(stop);
    }
    nodes.push(row);
  }
  a.el.replaceChildren(...nodes);
}

async function loadActivity(a: Activity): Promise<void> {
  try {
    const d = await api<Detail>(`/v1/tasks/${a.taskId}`);
    const live = a.steps;
    a.steps = [];
    for (const e of d.events) track(a.taskId, e);
    for (const s of live) if (!a.steps.some((x) => x.key && x.key === s.key)) a.steps.push(s);
    a.loaded = true;
    renderActivity(a);
    renderListSoon();
  } catch {}
}

// ── composer ─────────────────────────────────────────────────────────────

function setSegment(root: HTMLElement, attr: "route" | "effort", value: string): void {
  for (const b of root.querySelectorAll("button")) b.classList.toggle("on", (b.dataset[attr] ?? "") === value);
}

function draftStorage(): Storage | null {
  try {
    const store = window.sessionStorage;
    store.getItem(DRAFT_STORAGE_KEY);
    return store;
  } catch {
    return null;
  }
}

/** Only uploaded attachment metadata is captured; an in-flight upload cannot be resumed. */
function captureDraft(): { draft: ComposerDraft | null; tooLarge: boolean } {
  const text = els.input.value;
  const files: DraftFile[] = state.pendingFiles.flatMap((f) =>
    f.state === "ready" && f.attachment ? [{ name: f.name, size: f.size, attachment: f.attachment }] : [],
  );
  if (!text.trim() && !state.quote && !files.length) return { draft: null, tooLarge: false };
  // Truncating an unsent message would be worse than not recovering it.
  if (text.length > DRAFT_MAX_TEXT) return { draft: null, tooLarge: true };
  return {
    draft: {
      text,
      quote: state.quote,
      files,
      route: state.fresh ? state.route : "",
      effort: state.fresh ? state.effort : "",
      cwd: state.fresh ? els.cwd.value.trim() : "",
      browser: state.fresh ? els.browser.checked : false,
      snapshot: state.fresh ? els.snapshot.checked : false,
      updatedAt: Date.now(),
    },
    tooLarge: false,
  };
}

function persistDrafts(): void {
  if (!draftReady || !draftDevice) return;
  const store = draftStorage();
  if (!store) {
    if (!draftStorageWarned) {
      draftStorageWarned = true;
      toast("This browser cannot save drafts, so a reload will not keep unsent text.");
    }
    return;
  }
  try {
    store.setItem(DRAFT_STORAGE_KEY, serializeDrafts(draftDevice, drafts, Date.now()));
  } catch {
    if (!draftStorageWarned) {
      draftStorageWarned = true;
      toast("This browser cannot save drafts, so a reload will not keep unsent text.");
    }
  }
}

function saveDraftNow(): void {
  if (!draftReady) return;
  clearTimeout(draftTimer);
  const { draft, tooLarge } = captureDraft();
  if (draft) drafts.set(activeDraftKey, draft);
  else drafts.delete(activeDraftKey);
  if (tooLarge && !draftSizeWarned) {
    draftSizeWarned = true;
    toast(`This draft is longer than ${DRAFT_MAX_TEXT.toLocaleString()} characters, so it will not survive a reload.`);
  }
  persistDrafts();
}

function scheduleDraftSave(): void {
  if (!draftReady) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, 300);
}

function discardActiveDraft(): void {
  if (!draftReady) return;
  clearTimeout(draftTimer);
  drafts.delete(activeDraftKey);
  // The message about a removed file belonged to the draft that was just sent.
  draftAttachNotice = "";
  draftAttachNoticeKey = "";
  persistDrafts();
}

/** Files are validated against the unclaimed store so a deleted or claimed file cannot ride along. */
async function reconcileDraftFiles(key: string, expected: DraftFile[], restoreGeneration: number): Promise<void> {
  try {
    const view = await api<AttachmentListView>("/v1/attachments");
    if (activeDraftKey !== key || draftRestoreGeneration !== restoreGeneration) return;
    const live = new Set(view.items.map((a) => a.id));
    const gone = new Set(expected.filter((f) => !live.has(f.attachment.id)).map((f) => f.attachment.id));
    if (!gone.size) return;
    state.pendingFiles = state.pendingFiles.filter((f) => !f.attachment || !gone.has(f.attachment.id));
    draftAttachNotice = `${gone.size} saved file${gone.size === 1 ? " is" : "s are"} no longer available and ${gone.size === 1 ? "was" : "were"} removed from the restored draft.`;
    draftAttachNoticeKey = key;
    renderAttachRow();
    scheduleDraftSave();
  } catch {
    toast("Could not check the saved draft's files; review them before sending.");
  }
}

function restoreDraft(key: string): void {
  const d = drafts.get(key);
  draftRestoreGeneration += 1;
  if (draftAttachNoticeKey !== key) {
    draftAttachNotice = "";
    draftAttachNoticeKey = "";
  }
  els.input.value = d?.text ?? "";
  setQuote(d?.quote ?? null);
  state.pendingFiles = d
    ? d.files.map((f) => ({ key: crypto.randomUUID(), name: f.name, size: f.size, state: "ready" as const, attachment: f.attachment }))
    : [];
  if (state.fresh) {
    state.route = d?.route ?? "";
    state.effort = d?.effort ?? "";
    els.cwd.value = d?.cwd ?? "";
    els.browser.checked = d?.browser ?? false;
    if (d) {
      els.snapshot.checked = d.snapshot;
      snapshotChoiceInitialized = true;
    }
    setSegment(els.routeSeg, "route", state.route);
    setSegment(els.effortSeg, "effort", state.effort);
  }
  renderAttachRow();
  preview();
  if (d?.quote && !state.rows.has(d.quote.rowId)) toast("The quoted message is not in the loaded view; the draft kept its quote text.");
  if (d?.files.length) void reconcileDraftFiles(key, d.files, draftRestoreGeneration);
}

/**
 * Load once the daemon has identified this device. A re-pair to a different device drops the old
 * tab's drafts instead of exposing them under the new identity.
 */
function loadDrafts(device: string): void {
  const previous = draftDevice;
  const had = drafts.size;
  draftDevice = device;
  const store = draftStorage();
  if (!store) {
    drafts = new Map();
    draftReady = true;
    if (!draftStorageWarned) {
      draftStorageWarned = true;
      draftNotices.push("This browser cannot save drafts, so a reload will not keep unsent text.");
    }
    return;
  }
  let raw: string | null = null;
  try {
    raw = store.getItem(DRAFT_STORAGE_KEY);
  } catch {
    raw = null;
  }
  const stored = storedDraftDevice(raw);
  drafts = parseDrafts(raw, device, Date.now());
  draftReady = true;
  if ((stored && stored.device !== device && stored.count > 0) || (previous && previous !== device && had)) {
    draftNotices.push("Saved drafts from the previous pairing were not restored.");
    try {
      store.removeItem(DRAFT_STORAGE_KEY);
    } catch {
      // The parsed map is already empty; old bytes will be replaced on the next save.
    }
  }
}

function setQuote(q: Quote | null): void {
  state.quote = q;
  els.quote.hidden = !q;
  if (q) {
    const where = !state.fresh && q.taskId && rootId(q.taskId) !== state.view ? ` · #${rootId(q.taskId)} (your message goes to that conversation)` : "";
    els.quoteWho.textContent = `Quoting ${q.author === "person" ? "yourself" : "VicBot"}${where}`;
    els.quoteText.textContent = q.text.length > 280 ? `${q.text.slice(0, 279)}…` : q.text;
  }
  preview();
  els.input.focus();
  scheduleDraftSave();
}

function updateComposer(): void {
  const t = state.view ? state.tasks.get(state.view) : null;
  els.form.classList.toggle("to-task", !!t);
  els.form.classList.toggle("fresh", state.fresh);
  els.target.textContent = t ? `In #${t.id} · ${t.title}` : state.fresh ? "New conversation" : "Home · VicBot decides where this goes";
  els.targetClear.hidden = state.fresh;
  for (const el of [els.routeSeg, els.effortSeg, els.browserWrap, els.snapshotWrap, els.cwd]) el.hidden = !state.fresh;
  els.interruptWrap.hidden = !t || !["working", "verifying"].includes(t.status);
  if (!t) els.interrupt.checked = false;
  els.input.placeholder = t
    ? ["working", "verifying"].includes(t.status)
      ? "It is working; your message reaches it on its next turn. Tick the box to stop the current run and redirect."
      : "Follow up here. It continues this task with what it already knows."
    : state.fresh
      ? "Describe the new task…  Enter sends · Shift+Enter for a new line"
      : "Ask anything, follow up, or say “status”…  Enter sends · Shift+Enter for a new line";
  preview();
}

function startFresh(): void {
  openConversation(null, { fresh: true });
}

function setTarget(id: string | null): void {
  openConversation(id ? rootId(id) : null, { keepDetail: true });
}

function seg(root: HTMLElement, attr: "route" | "effort", on: (v: string) => void): void {
  root.onclick = (e) => {
    const b = (e.target as HTMLElement).closest("button");
    if (!b) return;
    for (const x of root.querySelectorAll("button")) x.classList.toggle("on", x === b);
    on(b.dataset[attr] ?? "");
  };
}

interface Preview {
  route: Route | null;
  effort: Effort;
  designated: string | null;
  confidence: number;
  frame: { decision: string; taskId: string; reason: string } | null;
  idea: boolean;
  /** Absent on an older daemon; null means this daemon has no harness for the plan. */
  harness?: string | null;
  packs?: { id: string; name: string; version: string; skills: string[] }[];
}

let previewTimer: Timer | undefined;
/** Only the newest request may paint the hint; an older response or error must not overwrite it. */
let previewSeq = 0;
function preview(): void {
  clearTimeout(previewTimer);
  const seq = ++previewSeq;
  const text = els.input.value.trim();
  if (!text) return void (els.guess.textContent = "");
  previewTimer = setTimeout(async () => {
    try {
      const d = await api<Preview>("/v1/events", { type: "preview", text, context: state.view ?? undefined, fresh: state.fresh || undefined, route: (state.fresh && state.route) || undefined, effort: (state.fresh && state.effort) || undefined, quote: state.quote ? { rowId: state.quote.rowId, text: state.quote.text } : undefined, attachments: fileIds().length ? fileIds() : undefined });
      if (seq !== previewSeq) return;
      const f = d.frame;
      if (f && f.decision !== "new") {
        const t = state.tasks.get(f.taskId);
        const kept = d.idea && f.decision === "continue" && t && FINAL.includes(t.status) ? " · an idea: kept for its next turn, nothing runs now" : "";
        if (f.taskId === state.view) return void (els.guess.textContent = f.decision === "ack" ? "→ noted, no new run" : kept ? `→${kept.slice(2)}` : "");
        return void (els.guess.textContent = `→ continues #${f.taskId}${t ? ` ${t.title.slice(0, 40)}` : ""}${kept}`);
      }
      const lens = d.packs?.length ? ` · ${d.packs.map((p) => p.name).join(" + ")}` : "";
      if (d.idea) return void (els.guess.textContent = `${state.fresh ? "→ " : "→ new conversation · "}an idea: a quick reaction, nothing heavy runs${lens}`);
      const picked = state.fresh ? state.route : "";
      const route = picked || d.route;
      const effort = (state.fresh && state.effort) || d.effort;
      // The daemon's selection already accounts for web capability, shape and designated workers.
      // The old route/effort mapping ignored those and could name a harness the run would not use.
      const harness = d.harness !== undefined ? d.harness : route ? state.meta?.mapping[`${route}/${effort}`] ?? null : null;
      const missing = d.harness === null && route ? " · no harness" : "";
      const lead = state.fresh ? "→ " : "→ new conversation · ";
      els.guess.textContent = route ? `${lead}${route} · ${effort}${d.designated ? ` · @${d.designated}` : harness ? ` · ${harness}` : ""}${missing}${lens}${picked ? "" : ` (${Math.round(d.confidence * 100)}%)`}` : `${lead}will ask you${lens}`;
    } catch {
      if (seq === previewSeq) els.guess.textContent = "";
    }
  }, 250);
}

/**
 * A send outlives the composer it started from. If navigation saved that destination's draft while
 * the request was in flight, remove it only when it still matches exactly what was sent; text the
 * person typed before leaving is kept.
 */
function clearSentOriginDraft(key: string, text: string, quote: Quote | null, ids: string[]): void {
  const d = drafts.get(key);
  if (!d) return;
  const quoteMatches = (d.quote?.rowId ?? null) === (quote?.rowId ?? null) && (d.quote?.text ?? "") === (quote?.text ?? "");
  const saved = new Set(d.files.map((f) => f.attachment.id));
  const filesMatch = saved.size === ids.length && ids.every((id) => saved.has(id));
  if (d.text !== text || !quoteMatches || !filesMatch) return;
  drafts.delete(key);
  persistDrafts();
}

/**
 * A direct send has no outbox copy. If it fails after the person moved to another destination, put
 * the message back in its origin draft unless that destination already has newer text.
 */
function recoverFailedOriginDraft(key: string, draft: ComposerDraft | null): void {
  if (!draft) return;
  const existing = drafts.get(key);
  if (existing?.text.trim()) return;
  drafts.set(key, draft);
  persistDrafts();
}

/** A send without a durable retry copy is always a separate, explicit choice. */
function confirmOneOff(reason: string): boolean {
  return confirm(`${reason}\n\nSend this message once without a saved retry copy? If it fails, you will need to type it again.`);
}

async function submit(): Promise<void> {
  const text = els.input.value.trim();
  if (!text && !state.pendingFiles.length) return;
  if (!text) {
    els.attachMsg.textContent = "Add a message describing what to do with these files.";
    els.input.focus();
    return;
  }
  if (filesBusy()) {
    els.attachMsg.textContent = "Wait for the files to finish uploading.";
    return;
  }
  if (filesFailed()) {
    els.attachMsg.textContent = "Remove the file that could not be read, then send.";
    return;
  }
  if (state.sending) return;
  const quote = state.quote;
  const interrupt = els.interrupt.checked;
  const attachments = fileIds();
  // Only the chips that were in this request may be cleared afterwards; a file attached while the
  // send is in flight belongs to the next message.
  const sentKeys = new Set(
    state.pendingFiles.filter((f) => f.state === "ready" && f.attachment && f.attachment.status !== "failed").map((f) => f.key),
  );
  const q = quote ? { rowId: quote.rowId, text: quote.text } : undefined;
  const files = attachments.length ? attachments : undefined;
  const payload: OutboxPayload = state.view
    ? { type: "say", text, context: state.view, ...(interrupt ? { interrupt: true } : {}), ...(q ? { quote: q } : {}), ...(files ? { attachments: files } : {}) }
    : state.fresh
      ? {
          type: "say",
          text,
          fresh: true,
          route: state.route || undefined,
          effort: state.effort || undefined,
          cwd: els.cwd.value.trim() || undefined,
          browser: els.browser.checked || undefined,
          snapshot: snapshotChoiceInitialized ? els.snapshot.checked : undefined,
          ...(q ? { quote: q } : {}),
          ...(files ? { attachments: files } : {}),
        }
      : { type: "say", text, ...(q ? { quote: q } : {}), ...(files ? { attachments: files } : {}) };
  const attachmentNames = state.pendingFiles.filter((f) => sentKeys.has(f.key)).map((f) => f.name);
  const draft = els.input.value;
  const originKey = activeDraftKey;
  const originGeneration = composerGeneration;
  const originDraft = captureDraft().draft;
  const sameComposer = (): boolean => activeDraftKey === originKey && composerGeneration === originGeneration;
  const problem = interrupt ? null : outboxProblem(payload);

  state.sending = true;
  updateSendState();
  let queued: QueueResult | null = null;
  if (!interrupt && problem === null) {
    try {
      queued = await queueOutboxMessage(payload, { id: crypto.randomUUID(), target: outboxTarget(), attachmentNames, interrupt });
    } catch (err) {
      state.sending = false;
      updateSendState();
      toast(`Could not save this message for retry: ${(err as Error).message}. Your text is still in the box.`);
      return;
    }
  }
  if (queued?.ok) {
    // The outbox owns the message now. The composer is cleared only after the durable copy exists,
    // and only if the person has not typed a new draft while IndexedDB was opening or writing.
    let sent = false;
    try {
      if (sameComposer()) {
        if (els.input.value === draft) {
          els.input.value = "";
          preview();
          discardActiveDraft();
        }
        if (state.quote === quote) setQuote(null);
        state.pendingFiles = state.pendingFiles.filter((f) => !sentKeys.has(f.key));
        renderAttachRow();
        scheduleDraftSave();
      } else {
        // The durable copy already owns this message, so a draft saved by navigation should not
        // bring it back as unsent.
        clearSentOriginDraft(originKey, draft, quote, attachments);
      }
      sent = await retryOutboxItem(queued.item.id, sameComposer);
    } finally {
      state.sending = false;
      updateSendState();
    }
    if (!sent) {
      const kept = state.outbox.find((item) => item.id === queued.item.id);
      toast(
        !kept
          ? "The saved copy was removed in another tab, so this page sent nothing. Check the conversation before retrying by hand."
          : kept.state === "uncertain"
            ? "Delivery is unknown; the message is saved in the outbox. Check the conversation before retrying."
            : "Not sent yet; the message is saved in the outbox. Retry when VicBot is reachable.",
      );
    }
    return;
  }
  if (queued && !queued.ok) {
    if (queued.kind === "full") {
      state.sending = false;
      updateSendState();
      toast(`${queued.reason} Your message was not sent; it is still in the box.`);
      return;
    }
    if (queued.kind === "problem") {
      state.sending = false;
      updateSendState();
      toast(`${queued.reason} Your message was not sent; it is still in the box.`);
      return;
    }
    // A failed durable write must not silently change the delivery contract. Sending without a
    // saved retry copy is a separate, explicit choice; declining leaves the composer untouched.
    if (!confirmOneOff(queued.reason)) {
      state.sending = false;
      updateSendState();
      toast("Your message was not sent; it is still in the box.");
      return;
    }
    toast("Sending once without a saved retry copy.");
  } else if (problem) {
    if (!confirmOneOff(problem)) {
      state.sending = false;
      updateSendState();
      toast("Your message was not sent; it is still in the box.");
      return;
    }
    toast("Sending once without a saved retry copy.");
  }

  const clearDraft = els.input.value === draft && sameComposer();
  if (clearDraft) {
    els.input.value = "";
    preview();
  }
  try {
    const r = await send<{ row?: ThreadRow }>(payload);
    if (sameComposer()) {
      // The composer stays editable during a send; do not clear a state the person changed since.
      if (els.interrupt.checked === interrupt) els.interrupt.checked = false;
      if (state.quote === quote) setQuote(null);
      state.pendingFiles = state.pendingFiles.filter((f) => !sentKeys.has(f.key));
      renderAttachRow();
      // A draft typed during the send belongs to the next message; only discard an empty composer
      // that is still the one this send started from.
      if (clearDraft && !els.input.value.trim()) discardActiveDraft();
      else scheduleDraftSave();
    } else {
      clearSentOriginDraft(originKey, draft, quote, attachments);
    }
    if (r.row) {
      addThread(r.row);
      if (sameComposer()) landed(convOf(r.row));
    }
  } catch (err) {
    // Never inject a failed send's text into a different destination's composer.
    if (clearDraft) {
      if (sameComposer() && !els.input.value.trim()) els.input.value = text;
      else if (!sameComposer()) recoverFailedOriginDraft(originKey, originDraft);
    }
    if (err instanceof ApiError && err.status === 401) return;
    if (unreachable(err)) {
      setReachable(false);
      toast("VicBot is unreachable; your message was not sent and is still in the box.");
    } else toast((err as Error).message);
  } finally {
    state.sending = false;
    updateSendState();
  }
}

// ── detail ───────────────────────────────────────────────────────────────

let selectSeq = 0;
async function select(id: string | null): Promise<void> {
  const seq = ++selectSeq;
  state.selected = id;
  const q = new URLSearchParams(location.search);
  if (id) q.set("task", id);
  else q.delete("task");
  history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}`);
  if (!id) {
    state.detail = null;
    state.team = null;
    state.sources = null;
    state.sourcesUnavailable = false;
    state.citations = null;
    state.usage = null;
    state.taskFiles = null;
    boardRoot = null;
    els.detail.hidden = true;
    document.body.classList.remove("with-detail");
    return;
  }
  state.sourcesUnavailable = false;
  try {
    const [detail, team, sources, citations, usage, files] = await Promise.all([
      api<Detail>(`/v1/tasks/${id}`),
      api<Team>(`/v1/tasks/${id}/team`),
      api<SourcesView>(`/v1/tasks/${id}/sources`).catch((err) => {
        if (state.selected === id && err instanceof ApiError && err.status === 404) state.sourcesUnavailable = true;
        return null;
      }),
      api<CitationView>(`/v1/tasks/${id}/citations`).catch(() => null),
      api<UsageView>(`/v1/tasks/${id}/usage`).catch(() => null),
      state.attachEnabled ? api<AttachmentsView>(`/v1/tasks/${id}/attachments`).catch(() => null) : Promise.resolve(null),
    ]);
    state.detail = detail;
    state.team = normalizeTeam(team);
    state.sources = sources;
    if (sources) state.sourcesUnavailable = false;
    state.citations = citations;
    state.usage = usage;
    state.taskFiles = files;
  } catch (err) {
    if (seq === selectSeq) toast((err as Error).message);
    return;
  }
  if (seq !== selectSeq) return;
  els.detail.hidden = false;
  document.body.classList.add("with-detail");
  renderDetail();
}

function renderDetailMeta(): void {
  const d = state.detail;
  if (!d) return;
  const t = d.task;
  const totals = liveTotals(t, d.live);
  els.dDot.className = `dot ${t.status}`;
  els.dTitle.textContent = `#${t.id} ${t.title}`;
  const meta: (string | Node)[] = [t.status.replace(/_/g, " ")];
  if (t.route) meta.push(`${t.route} · ${t.effort} · ${t.shape}`);
  if (t.harness) meta.push(`on ${t.harness}`);
  meta.push(`trust ${t.trust}`);
  meta.push(`${totals.toolCalls}/${t.budget.toolCalls} calls · ${totals.minutes.toFixed(1)}/${t.budget.minutes} min`);
  if (totals.inputTokens) meta.push(`${k(totals.tokens)} tokens · ${pct(totals.cacheRead, totals.inputTokens)} cache hit`);
  if (totals.cost) meta.push(`$${totals.cost.toFixed(3)}`);
  try {
    const pinned = JSON.parse(t.meta.packs ?? "[]") as { id?: string; version?: string }[];
    const names = pinned.map((p) => (p.id ? `${p.id}${p.version ? `@${p.version}` : ""}` : null)).filter((x): x is string => !!x);
    if (names.length) meta.push(`pack ${names.join(" + ")}`);
  } catch {}
  if (t.meta.browser === "1") meta.push("browser on");
  if (t.snapshot) meta.push("workspace snapshots on");
  meta.push(t.cwd);
  if (d.parent) {
    const a = h("a", "", `↑ #${d.parent.id}`);
    a.onclick = () => select(d.parent!.id);
    meta.push(a);
  }
  els.dMeta.replaceChildren(...meta.map((m) => (typeof m === "string" ? h("span", "", m) : m)));
  const banners: HTMLElement[] = [];
  const lost = [...d.events].reverse().find((e) => e.event.kind === "session");
  if (lost?.event.kind === "session" && lost.event.state === "lost") banners.push(h("div", "banner lost", `Session restarted: ${lost.event.note ?? "the previous session was lost"}. The task continued from its recovery block, so earlier tool output is not in context.`));
  if (t.status === "blocked" || t.status === "failed") banners.push(h("div", `banner ${t.status}`, `${t.status}: ${t.statusReason ?? ""}`));
  else if (t.statusReason && !FINAL.includes(t.status) && !d.cards.some((c) => c.status === "open" && (c.kind === "question" || c.kind === "approval"))) {
    // The open question card below already carries the ask; repeating it in the banner makes the
    // same long question appear three times in one drawer.
    banners.push(h("div", "banner", t.statusReason));
  }
  els.dBanners.replaceChildren(...banners);
  const scope = state.meta?.you.scope ?? "notify";
  const writable = scope !== "notify";
  const nextTrust = t.trust === "read" ? "workspace" : "full";
  const canGrant = scope === "full" || (scope === "standard" && nextTrust === "workspace");
  const browserOff = state.meta?.capabilities?.browser?.enabled === false;
  els.dStop.hidden = FINAL.includes(t.status) || !writable;
  els.dStop.textContent = t.status === "waiting_input" || t.status === "blocked" || t.status === "queued" ? "Cancel task" : "Stop";
  els.dTrust.hidden = t.trust === "full" || !canGrant || (FINAL.includes(t.status) && t.status !== "done");
  els.dBrowser.hidden = t.status === "cancelled" || !writable || browserOff;
  els.dBrowser.textContent = t.meta.browser === "1" ? "Browser on" : "Browser off";
  els.dBrowser.classList.toggle("on", t.meta.browser === "1");
}

function renderDetail(): void {
  if (!state.detail) return;
  renderDetailMeta();
  renderDetailCards();
  renderTabs();
  renderPane();
}

function renderTabs(): void {
  for (const b of els.tabs.querySelectorAll<HTMLButtonElement>("button[data-tab]")) {
    b.classList.toggle("on", b.dataset.tab === state.tab);
    if (b.classList.contains("raw")) b.hidden = !state.raw;
  }
  els.rawToggle.classList.toggle("on", state.raw);
  els.rawToggle.textContent = state.raw ? "Hide raw log" : "Raw log";
}

const TEAM_TABS = ["discussion", "board"];

let teamTimer: Timer | undefined;
let teamDirty = false;
/**
 * The discussion and board cover the whole conversation, so any task in it can change them.
 * Coalesce bursts: a running task can emit events faster than the debounce, and resetting the
 * timer on every one would starve the panel. One fetch runs at a time, with one queued behind it.
 */
function refreshTeam(): void {
  teamDirty = true;
  if (teamTimer) return;
  teamTimer = setTimeout(async () => {
    teamTimer = undefined;
    teamDirty = false;
    const id = state.selected;
    if (!id) return;
    try {
      const [fresh, sources, citations, usage] = await Promise.all([
        api<Team>(`/v1/tasks/${id}/team`),
        api<SourcesView>(`/v1/tasks/${id}/sources`).catch((err) => {
          if (state.selected === id && err instanceof ApiError && err.status === 404) state.sourcesUnavailable = true;
          return null;
        }),
        api<CitationView>(`/v1/tasks/${id}/citations`).catch(() => null),
        api<UsageView>(`/v1/tasks/${id}/usage`).catch(() => null),
      ]);
      if (state.selected !== id) return;
      state.team = normalizeTeam(fresh);
      if (sources) {
        state.sources = sources;
        state.sourcesUnavailable = false;
      }
      if (citations) state.citations = citations;
      if (usage) state.usage = usage;
      if (TEAM_TABS.includes(state.tab)) renderPane();
    } catch {}
    if (teamDirty) refreshTeam();
  }, 400);
}

function sayNode(say: Team["discussion"][number], here: string): HTMLElement {
  const me = say.from === "You";
  const host = say.from.startsWith("VicBot");
  const li = h("li", `say ${say.tone} ${me ? "me" : ""} ${host ? "host" : ""}`);
  const role = /^(explore|build|operate|review|chair)/i.exec(say.from)?.[1]?.toLowerCase();
  const avatar = h("span", `say-av${role ? ` av-${role}` : ""}`, me ? "" : host ? "V" : (say.from.trim()[0] ?? "?").toUpperCase());
  avatar.title = say.from;
  avatar.setAttribute("aria-hidden", "true");
  const bubble = h("div", "say-bubble");
  const head = h("div", "say-head");
  head.append(h("span", "say-from", say.from), h("span", "say-to", `→ ${say.to}`), h("span", "ts", clock(say.ts)));
  if (say.taskId !== here) {
    const a = h("a", "say-task", `#${say.taskId}`);
    a.onclick = () => select(say.taskId);
    head.append(a);
  }
  const body = h("div", "say-text");
  body.append(inline(say.text, onTask));
  bubble.append(head, body);
  li.append(avatar, bubble);
  return li;
}

function section(title: string, ...children: (HTMLElement | null)[]): HTMLElement {
  const box = h("section", "bd-sec");
  box.append(h("h4", "", title), ...children.filter((c): c is HTMLElement => !!c));
  return box;
}

function list(items: (string | HTMLElement)[], cls = ""): HTMLElement {
  const ul = h("ul", `bd-list ${cls}`);
  for (const it of items) {
    if (typeof it === "string") {
      const li = h("li");
      li.append(inline(it, onTask));
      ul.append(li);
    } else ul.append(it);
  }
  return ul;
}

function checkLabel(c: Check): string {
  switch (c.kind) {
    case "cmd":
    case "test":
      return c.cmd;
    case "file":
      return c.path;
    case "citations":
      return `at least ${Math.round(c.minCoverage * 100)}% of claims cited${c.allowEmpty ? " (empty allowed)" : ""}`;
    case "retrieval":
      return `at least ${Math.round(c.minCoverage * 100)}% of cited URLs retrieved (max ${c.maxPages ?? 8})`;
    case "support":
      return `at least ${Math.round(c.minSupport * 100)}% of claims supported by cited pages (max ${c.maxClaims ?? 6} claims, ${c.maxPages ?? 8} pages; model judgment)`;
    case "judge":
      return c.rubric;
    case "human":
      return c.ask;
  }
}

function citationNode(c: ClaimRef): HTMLElement {
  const li = h("li", `claim-item ${c.noChange ? "exempt" : c.cited ? "cited" : "uncited"}`);
  const head = h("div", "claim-head");
  const flag = c.noChange ? "no change" : c.cited ? "cited" : "uncited";
  head.append(h("span", `src-flag ${c.noChange ? "exempt" : c.cited ? "cited" : "bad"}`, flag));
  if (c.via) head.append(h("span", "src-flag", c.via === "link" ? "inline link" : c.via === "marker" ? "marker" : "bare URL"));
  const text = h("div", "claim-text");
  text.append(inline(c.text, onTask));
  li.append(head, text);
  if (c.sources.length) {
    const src = h("p", "claim-src");
    for (const url of c.sources) {
      const href = safeHttpUrl(url);
      if (href) {
        const a = h("a", "", url);
        a.href = href;
        a.target = "_blank";
        a.rel = "noreferrer noopener";
        src.append(a);
      } else src.append(document.createTextNode(url));
      src.append(document.createTextNode(" "));
    }
    li.append(src);
  } else li.append(h("p", "claim-why", c.reason));
  return li;
}

function renderCitations(c: CitationView): HTMLElement {
  const box = h("div", "bd-cites");
  const top = h("div", "cov-line");
  top.append(h("span", "cov-num", `${c.cited}/${c.total}${c.exempt ? ` · ${c.exempt} no-change` : ""}`), h("span", "", c.total ? `${Math.round(c.coverage * 100)}% of claims cite a source` : "no counted claims yet"));
  const bar = h("div", "cov-bar");
  const fill = h("div", "cov-fill");
  fill.style.width = `${Math.round(c.coverage * 100)}%`;
  bar.append(fill);
  box.append(top, bar, h("p", "hint", c.note));
  if (c.claims.length) {
    box.append(list(c.claims.slice(0, 50).map(citationNode), "claim-list"));
    if (c.claims.length > 50) box.append(h("p", "hint", `Showing the first 50 of ${c.claims.length} claims; the export carries them all.`));
  }
  if (c.unresolved) {
    const missing = [...new Set(c.markers.filter((m) => !m.url).map((m) => m.marker))];
    if (missing.length) box.append(h("p", "hint", `Markers with no Sources entry: ${missing.map((m) => `[${m}]`).join(", ")}`));
  }
  return section(`Claim citations (${c.cited}/${c.total})`, box);
}

const usd = (n: number) => (n === 0 ? "$0" : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
const tokenLine = (u: { input: number; output: number; cacheRead: number }) => `${k(u.input)} in · ${k(u.output)} out · ${k(u.cacheRead)} cached`;

function usageWarnings(v: UsageView): HTMLElement[] {
  const out: HTMLElement[] = [];
  const a = v.allTime;
  if (v.running) out.push(h("p", "hint", `${v.running} run(s) are in flight and are not included until they end.`));
  if (a.unreportedRuns) out.push(h("p", "hint", `${a.unreportedRuns} run(s) reported no usage. Their cost and tokens are unknown, not zero, and are not in these totals.`));
  if (a.unknownRuns) out.push(h("p", "hint", `${a.unknownRuns} legacy run(s) predate usage reporting status. Their recorded values are included, but their completeness is unknown.`));
  if (a.partialRuns) out.push(h("p", "hint", `${a.partialRuns} run(s) had some reported usage rejected as malformed or implausible. Totals include only accepted values.`));
  if (a.costUnknownRuns) out.push(h("p", "hint", `${a.costUnknownRuns} run(s) reported tokens but no dollar cost (for example a subscription harness). Their tokens are included; the dollar total is a lower bound, not a free run.`));
  if (v.truncated) out.push(h("p", "hint", `Only the newest ${v.runLimit.toLocaleString()} run rows for this view were scanned; older spend is not included.`));
  if (v.rootsTruncated) out.push(h("p", "hint", `Showing the top ${v.byRoot.length} of ${v.roots} conversations by recorded cost.`));
  return out;
}

/** The host-wide guard is not a provider bill; holds are ceilings, not estimates. */
function capLine(v: UsageView): HTMLElement | null {
  // A newer shell can talk to a daemon from before the guard existed; it simply has no cap field.
  const cap = capSummary(v.cap, usd);
  if (!cap) return null;
  const text = /[.!?]$/.test(cap.text) ? cap.text : `${cap.text}.`;
  const line = h("p", cap.bad ? "error" : "hint", text);
  if (cap.note) line.append(document.createTextNode(` ${cap.note}`));
  return line;
}

function usageRunNode(r: UsageView["recent"][number]): HTMLElement {
  const li = h("li", "lib-item");
  const head = h("div", "lib-head");
  head.append(h("span", "lib-title", `${r.purpose} · ${r.harness}`));
  const cost = r.reported === "none" ? "usage not reported" : r.costReported === "none" ? "cost not reported" : r.costReported === "unknown" ? "legacy cost, unknown" : usd(r.usage.cost);
  head.append(h("span", "lib-meta", cost));
  li.append(head);
  const bits = [new Date(r.endedAt).toLocaleString(), `${k(r.usage.input + r.usage.output)} tokens`, r.outcome, r.partial ? "partly rejected" : null].filter(Boolean);
  li.append(h("div", "lib-meta", bits.join(" · ")));
  if (r.issues.length) li.append(h("p", "hint", r.issues.join("; ")));
  return li;
}

function renderSpend(v: UsageView): HTMLElement {
  const box = h("div");
  box.append(h("p", "hint", `Today (${new Date(v.daySince).toLocaleDateString()} · ${v.timeZone}): ${usd(v.today.cost)} · ${tokenLine(v.today)} · ${v.today.runs} completed run(s).`));
  box.append(h("p", "hint", `This conversation, all recorded: ${usd(v.allTime.cost)} · ${tokenLine(v.allTime)} · ${v.allTime.runs} run(s), including reviews. Nothing is estimated.`));
  const cap = capLine(v);
  if (cap) box.append(cap);
  for (const warning of usageWarnings(v)) box.append(warning);
  if (v.recent.length) {
    box.append(list(v.recent.slice(0, 5).map(usageRunNode), "lib-list"));
    if (v.recent.length > 5) box.append(h("p", "hint", "The Spend dialog lists the newest 20 runs."));
  }
  return section("Spend", box);
}

function renderUsageDialog(v: UsageView): void {
  const parts: HTMLElement[] = [];
  parts.push(h("p", "", `Today since ${new Date(v.daySince).toLocaleString()} (${v.timeZone}): ${usd(v.today.cost)} · ${tokenLine(v.today)} · ${v.today.runs} completed run(s).`));
  parts.push(h("p", "", `All recorded: ${usd(v.allTime.cost)} · ${tokenLine(v.allTime)} · ${v.allTime.runs} completed run(s).`));
  parts.push(h("p", "hint", `${v.allTime.reportedRuns} reported · ${v.allTime.unreportedRuns} unreported · ${v.allTime.unknownRuns} legacy unknown · ${v.allTime.costUnknownRuns} cost unknown · ${v.allTime.partialRuns} partly rejected`));
  const cap = capLine(v);
  if (cap) parts.push(cap);
  for (const warning of usageWarnings(v)) parts.push(warning);
  parts.push(h("h4", "", "By conversation"));
  if (v.byRoot.length) {
    const ul = h("ul", "lib-list");
    for (const r of v.byRoot) {
      const li = h("li", "lib-item");
      const head = h("div", "lib-head");
      head.append(h("span", "lib-title", `#${r.rootId} ${r.title}`), h("span", "lib-meta", usd(r.cost)));
      li.append(head);
      const flags = [r.unreportedRuns ? `${r.unreportedRuns} unreported` : null, r.unknownRuns ? `${r.unknownRuns} legacy unknown` : null, r.costUnknownRuns ? `${r.costUnknownRuns} cost unknown` : null, r.partialRuns ? `${r.partialRuns} partly rejected` : null].filter(Boolean);
      li.append(h("div", "lib-meta", `${r.runs} completed run(s) · ${k(r.input + r.output)} tokens${flags.length ? ` · ${flags.join(" · ")}` : ""}`));
      ul.append(li);
    }
    parts.push(ul);
  } else parts.push(h("p", "hint", "No completed runs yet."));
  parts.push(h("h4", "", "Recent runs"));
  if (v.recent.length) parts.push(list(v.recent.map(usageRunNode), "lib-list"));
  else parts.push(h("p", "hint", "No completed runs yet."));
  els.usageBody.replaceChildren(...parts);
  els.usageMsg.textContent = v.basis;
}

function bytesText(n: number | null): string {
  if (n === null) return "unknown";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function systemHarnessNode(x: SystemView["harness"][number]): HTMLElement {
  const li = h("li", "lib-item");
  const head = h("div", "lib-head");
  head.append(h("span", "lib-title", x.name || x.id), h("span", "lib-meta", x.available ? x.state : `${x.state} · unavailable`));
  li.append(head);
  const bits = [x.id];
  if (x.retryAt) bits.push(`retry ${new Date(x.retryAt).toLocaleTimeString()}`);
  if (x.problem) bits.push(x.problem);
  li.append(h("div", "lib-meta", bits.join(" · ")));
  return li;
}

function systemLogNode(e: SystemLogView["entries"][number]): HTMLElement {
  const li = h("li", "lib-item");
  const head = h("div", "lib-head");
  head.append(h("span", "lib-title", e.event), h("span", "lib-meta", `${e.level} · ${new Date(e.ts).toLocaleString()}`));
  li.append(head);
  const details = Object.entries(e.details).map(([key, value]) => `${key}=${value}`).join(" · ");
  if (details) li.append(h("div", "lib-meta", details));
  return li;
}

function renderSystem(v: SystemView, logs: SystemLogView | null, logError: string | null): void {
  const parts: HTMLElement[] = [];
  const up = v.uptimeSec < 60 ? `${v.uptimeSec}s` : v.uptimeSec < 3600 ? `${Math.floor(v.uptimeSec / 60)}m` : `${Math.floor(v.uptimeSec / 3600)}h ${Math.floor((v.uptimeSec % 3600) / 60)}m`;
  parts.push(h("p", "", `VicBot ${v.version} · ${v.mode} · ${v.platform}/${v.arch} · pid ${v.pid} · up ${up}`));
  parts.push(h("p", "hint", `Bun ${v.bun} · RSS ${bytesText(v.memory.rss)} · JS heap used ${bytesText(v.memory.heapUsed)}`));
  const c = v.counts;
  parts.push(
    section(
      "Storage",
      h("p", "", `Database ${bytesText(v.storage.databaseBytes)} · WAL ${bytesText(v.storage.walBytes)} · event log ${bytesText(v.storage.logBytes)} (${v.storage.logFiles} file(s))`),
    ),
    section(
      "Records",
      h("p", "", `${c.tasks} task(s) · ${c.openTasks} open · ${c.conversations} conversation(s) · ${c.messages} visible message(s)`),
      h("p", "", `${c.runs} run(s) · ${c.runningRuns} running · ${c.openCards} open card(s)`),
      h("p", "", `${c.watchesArmed} armed watch(es) · ${c.watchesDue} due · ${c.watchDeliveriesPending} pending deliver(ies)`),
      h("p", "", `${c.attachments} attachment(s) (${bytesText(c.attachmentBytes)}) · ${c.library} saved source(s)`),
    ),
    section("Harness", v.harness.length ? list(v.harness.map(systemHarnessNode), "lib-list") : h("p", "hint", "No harness is installed or loaded.")),
  );
  const cap = v.dailyCap;
  const spend =
    cap.limitUsd === null
      ? cap.problem ?? "The daily cap is off. Recorded spend is reported, never estimated."
      : `${usd(cap.spentUsd)} of ${usd(cap.limitUsd)} recorded today · ${cap.reached ? "the guard is reached" : `${usd(Math.max(0, cap.remainingUsd ?? 0))} left`} · resets ${new Date(cap.resetsAt).toLocaleString()}`;
  const capParts = [h("p", cap.reached ? "error" : "", spend)];
  if (cap.costUnknownRuns) capParts.push(h("p", "hint", `${cap.costUnknownRuns} run(s) without a dollar cost hold a conservative ceiling, not an estimate.`));
  if (cap.truncated) capParts.push(h("p", "hint", "The day scan was truncated, so the remaining allowance cannot be verified."));
  parts.push(section("Spend today", ...capParts));
  if (logs) {
    parts.push(
      section(
        logs.exists ? "Recent events" : "Recent events (log file not created yet)",
        ...(logs.entries.length ? [list(logs.entries.map(systemLogNode), "lib-list")] : [h("p", "hint", "No records yet.")]),
        logs.malformed ? h("p", "hint", `${logs.malformed} malformed line(s) were skipped.`) : null,
        logs.truncated ? h("p", "hint", "Older records are not shown.") : null,
      ),
    );
  } else if (logError) parts.push(section("Recent events", h("p", "hint", logError)));
  els.systemBody.replaceChildren(...parts);
  els.systemMsg.textContent = "";
}

async function openSystem(): Promise<void> {
  if (!els.system.open) els.system.showModal();
  els.systemBody.replaceChildren(h("p", "hint", "Loading…"));
  els.systemMsg.textContent = "";
  try {
    const view = await api<SystemView>("/v1/system");
    let logs: SystemLogView | null = null;
    let logError: string | null = null;
    if (state.meta?.you.scope === "full") {
      try {
        logs = await api<SystemLogView>("/v1/system/logs?limit=30");
      } catch (err) {
        logError = (err as Error).message;
      }
    }
    renderSystem(view, logs, logError);
  } catch (err) {
    els.systemBody.replaceChildren();
    els.systemMsg.textContent = panelErrorText(err);
  }
}

function rosterNode(r: Board["roster"][number]): HTMLElement {
  const li = h("li", "bd-bot-row");
  const btn = h("button", `bd-bot ${r.activity}`) as HTMLButtonElement;
  btn.type = "button";
  btn.title = `Open #${r.taskId}`;
  btn.append(h("span", `dot ${r.status}`), h("b", "bd-bot-name", r.name));
  const activity = r.activity === "running" ? `running${r.purpose ? ` ${r.purpose}` : ""}` : r.activity === "queued" ? "run queued" : "no run";
  const meta = [r.key === "root" ? "conversation" : r.role === "part" ? `part ${r.key}` : "handoff", `status ${r.status.replace(/_/g, " ")}`, activity].join(" · ");
  btn.append(h("span", "bd-bot-meta", meta));
  if (r.lastAt) btn.append(h("span", "bd-bot-time", clock(r.lastAt)));
  // Two parts can run on the same harness and show the same bot name; name the task they are doing.
  if (r.role !== "conversation") btn.append(h("div", "bd-bot-title", r.title));
  const line = r.lastStep ?? r.conclusion;
  if (line) btn.append(h("div", "bd-bot-step", line));
  if (r.openCards) btn.append(h("div", "bd-bot-wait", `${r.openCards} waiting on you`));
  btn.onclick = () => select(r.taskId);
  li.append(btn);
  return li;
}

function needNode(n: Board["needs"][number]): HTMLElement {
  const li = h("li", `bd-need-row${n.important ? " important" : ""}`);
  const btn = h("button", "bd-need") as HTMLButtonElement;
  btn.type = "button";
  btn.title = `Open #${n.taskId}`;
  const head = h("div", "bd-need-head");
  if (n.important) head.append(h("span", "bd-need-star", "★"));
  head.append(h("b", "", n.title), h("span", "bd-need-label", n.label.replace(/_/g, " ")));
  btn.append(head);
  if (n.detail) btn.append(h("div", "bd-need-meta", n.detail));
  btn.append(h("div", "bd-need-meta", `${n.who} · #${n.taskId} · since ${clock(n.since)}`));
  btn.onclick = () => select(n.taskId);
  li.append(btn);
  return li;
}

// ── decision queue ───────────────────────────────────────────────────────
// The queue is the person's order over open cards and waiting tasks, plus their own decisions.
// It is supervision metadata: nothing here is ever sent to a model, a check, or an evidence bundle.

const canWriteDecisions = () => state.meta?.you.scope !== "notify";
const decisionLabel = (item: DecisionItem) => (item.kind === "manual" ? "your decision" : item.kind === "card" ? `${item.source} card` : item.source.replace(/_/g, " "));
const decisionWhen = (ts: number) => `${new Date(ts).toLocaleDateString()} ${clock(ts)}`;

function renderDecisionsCount(): void {
  const n = state.decisions?.items.length ?? 0;
  els.decisionsBtn.textContent = "Decisions";
  if (n) els.decisionsBtn.dataset.count = String(n);
  else delete els.decisionsBtn.dataset.count;
  els.decisionsBtn.title = n ? `${n} decision${n === 1 ? "" : "s"} waiting for you` : "Your decision queue";
}

let decisionSeq = 0;
let decisionsRetry: Timer | undefined;
/** A refresh skipped to protect a focused input is rendered once focus leaves the list. */
let decisionsRenderPending = false;
function applyDecisions(view: DecisionView): void {
  decisionSeq++;
  state.decisions = view;
  renderDecisionsCount();
  if (els.decisions.open) renderDecisions();
}

async function loadDecisionsNow(): Promise<void> {
  if (!state.meta?.capabilities?.decisions) return;
  const seq = ++decisionSeq;
  try {
    const fresh = await api<DecisionView>("/v1/decisions");
    if (seq !== decisionSeq) return;
    if (decisionsRetry) clearTimeout(decisionsRetry), (decisionsRetry = undefined);
    state.decisions = fresh;
    renderDecisionsCount();
    if (els.decisions.open) {
      if (decisionFocusInside()) decisionsRenderPending = true;
      else renderDecisions();
    }
  } catch (err) {
    if (seq !== decisionSeq) return;
    if (els.decisions.open) els.decisionsMsg.textContent = (err as Error).message;
    // A reconnect can succeed at the main catch-up while this fetch fails; retry while the stream
    // is up instead of leaving a stale count until the next card or task event.
    if (!decisionsRetry && source?.readyState === EventSource.OPEN) {
      decisionsRetry = setTimeout(() => {
        decisionsRetry = undefined;
        refreshDecisions();
      }, 2000);
    }
  }
}

let decisionsTimer: Timer | undefined;
let decisionsDirty = false;
/** Coalesce the burst of card/task events; never reset the timer, or a busy run starves the fetch. */
function refreshDecisions(): void {
  if (!state.meta?.capabilities?.decisions) return;
  decisionsDirty = true;
  if (decisionsTimer) return;
  decisionsTimer = setTimeout(async () => {
    decisionsTimer = undefined;
    decisionsDirty = false;
    await loadDecisionsNow();
    if (decisionsDirty) refreshDecisions();
  }, 400);
}

function openDecisions(): void {
  if (!state.meta?.capabilities?.decisions) {
    toast("This daemon does not expose the decision queue yet. Restart VicBot after upgrading.");
    return;
  }
  if (!els.decisions.open) els.decisions.showModal();
  els.decisionsMsg.textContent = "";
  if (state.decisions) renderDecisions();
  else els.decisionsList.replaceChildren(h("li", "hint", "Loading…"));
  void loadDecisionsNow();
}

async function decisionChange(payload: Record<string, unknown>, done: string): Promise<void> {
  try {
    applyDecisions(await send<DecisionView>(payload));
    refreshTeam();
    els.decisionsMsg.textContent = done;
  } catch (err) {
    els.decisionsMsg.textContent = (err as Error).message;
  }
}

async function decideFromQueue(item: DecisionItem, decision: string): Promise<void> {
  await decisionChange({ type: "decision-decide", key: item.key, decision }, "Decision recorded.");
}

async function answerFromQueue(item: DecisionItem, option: string | null, text: string): Promise<void> {
  if (!item.ref) return;
  try {
    const card = await send<Card>({ type: "answer", cardId: item.ref, option, text });
    upsertCard(card);
    await loadDecisionsNow();
    refreshTeam();
    els.decisionsMsg.textContent = "Answered.";
  } catch (err) {
    els.decisionsMsg.textContent = (err as Error).message;
  }
}

function decisionAnswerControls(item: DecisionItem): HTMLElement {
  // A notify device may answer only questions and approvals, matching the server's rules.
  if (!canWriteDecisions() && item.source !== "question" && item.source !== "approval") {
    return h("p", "hint", "Only a standard or full-scope device can answer this card.");
  }
  const box = h("div", "dq-answer");
  let input: HTMLInputElement | null = null;
  if (item.allowText) {
    input = h("input");
    input.placeholder = "Your answer…";
    input.dataset.dqKey = item.key;
    input.setAttribute("aria-label", `Answer: ${item.title}`);
    input.onkeydown = (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      void answerFromQueue(item, null, input!.value);
    };
    box.append(input);
  }
  for (const option of item.options) {
    const b = h("button", `small ${option.irreversible ? "irr" : ""}`, option.label) as HTMLButtonElement;
    b.type = "button";
    b.title = option.irreversible ? "Irreversible: this answer cannot be undone" : "";
    b.onclick = () => void answerFromQueue(item, option.id, input?.value ?? "");
    box.append(b);
  }
  if (item.allowText && !item.options.length) {
    const b = h("button", "small primary", "Answer") as HTMLButtonElement;
    b.type = "button";
    b.onclick = () => void answerFromQueue(item, null, input!.value);
    box.append(b);
  }
  return box;
}

function decisionManualControls(item: DecisionItem): HTMLElement {
  const box = h("div", "dq-answer");
  let input: HTMLInputElement | null = null;
  if (item.allowText) {
    input = h("input");
    input.placeholder = "Your decision…";
    input.dataset.dqKey = item.key;
    input.setAttribute("aria-label", `Record a decision: ${item.title}`);
    input.onkeydown = (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      void decideFromQueue(item, input!.value);
    };
    box.append(input);
  }
  for (const option of item.options) {
    const b = h("button", "small", option.label) as HTMLButtonElement;
    b.type = "button";
    b.onclick = () => void decideFromQueue(item, option.id);
    box.append(b);
  }
  const record = h("button", "small primary", "Record decision") as HTMLButtonElement;
  record.type = "button";
  record.onclick = () => void decideFromQueue(item, input?.value ?? "");
  box.append(record);
  const dismiss = h("button", "small ghost", "Dismiss") as HTMLButtonElement;
  dismiss.type = "button";
  dismiss.onclick = () => void decisionChange({ type: "decision-dismiss", key: item.key }, "Dismissed. It stays in Recent.");
  box.append(dismiss);
  return box;
}

function decisionItemNode(item: DecisionItem, items: DecisionItem[]): HTMLElement {
  const index = items.indexOf(item);
  const readOnly = !canWriteDecisions();
  const li = h("li", `dq-item${item.important ? " important" : ""}`);
  const head = h("div", "dq-head");
  const star = h("button", `dq-star${item.important ? " on" : ""}`, item.important ? "★" : "☆") as HTMLButtonElement;
  star.type = "button";
  star.title = item.important ? "Important: stays at the top. Unstar to return it to your order." : "Mark important; it moves to the top of the queue.";
  star.setAttribute("aria-label", item.important ? `Unstar ${item.title}` : `Mark ${item.title} important`);
  star.setAttribute("aria-pressed", String(item.important));
  star.disabled = readOnly;
  star.onclick = () => void decisionChange({ type: "decision-important", key: item.key, important: !item.important }, item.important ? "No longer important." : "Marked important.");
  head.append(star, h("b", "dq-title", item.title), h("span", "dq-label", decisionLabel(item)));
  li.append(head);
  if (item.detail) li.append(h("p", "dq-detail", item.detail));
  const where = item.taskId ? `#${item.taskId}` : item.kind === "manual" ? "added by you" : "no conversation";
  const bits = [item.rootTitle, where, `since ${decisionWhen(item.createdAt)}`].filter((s): s is string => !!s);
  li.append(h("div", "dq-meta", bits.join(" · ")));

  const actions = h("div", "dq-actions");
  const up = h("button", "small ghost", "↑") as HTMLButtonElement;
  up.type = "button";
  up.title = "Move up";
  up.setAttribute("aria-label", `Move ${item.title} up`);
  up.disabled = readOnly || index <= 0 || items[index - 1]!.important !== item.important;
  up.onclick = () => void decisionChange({ type: "decision-move", key: item.key, dir: "up" }, "Order saved.");
  const down = h("button", "small ghost", "↓") as HTMLButtonElement;
  down.type = "button";
  down.title = "Move down";
  down.setAttribute("aria-label", `Move ${item.title} down`);
  down.disabled = readOnly || index < 0 || index >= items.length - 1 || items[index + 1]!.important !== item.important;
  down.onclick = () => void decisionChange({ type: "decision-move", key: item.key, dir: "down" }, "Order saved.");
  if (item.taskId) {
    const open = h("button", "small ghost", "Open") as HTMLButtonElement;
    open.type = "button";
    open.onclick = () => {
      els.decisions.close();
      void select(item.taskId!);
    };
    actions.append(open);
  }
  actions.append(up, down);
  if (item.kind === "card") actions.append(decisionAnswerControls(item));
  if (item.kind === "manual" && !readOnly) actions.append(decisionManualControls(item));
  li.append(actions);
  return li;
}

function decisionRecentNode(item: DecisionItem): HTMLElement {
  const li = h("li", "dq-item dq-closed");
  const head = h("div", "dq-head");
  head.append(h("b", "dq-title", item.title), h("span", "dq-label", item.decision ? "decided" : "dismissed"));
  li.append(head);
  if (item.decision) li.append(h("p", "dq-detail", `You decided: ${item.decision}`));
  else li.append(h("p", "dq-detail", "Dismissed without a recorded decision."));
  li.append(h("div", "dq-meta", decisionWhen(item.updatedAt)));
  return li;
}

/** Unsent answer/decision text survives a repaint keyed by queue item. */
function decisionDrafts(): Map<string, string> {
  const out = new Map<string, string>();
  for (const input of els.decisionsList.querySelectorAll<HTMLInputElement>("input[data-dq-key]")) {
    const key = input.dataset.dqKey;
    if (key && input.value) out.set(key, input.value);
  }
  return out;
}

function restoreDecisionDrafts(drafts: Map<string, string>): void {
  if (!drafts.size) return;
  for (const input of els.decisionsList.querySelectorAll<HTMLInputElement>("input[data-dq-key]")) {
    const value = input.dataset.dqKey ? drafts.get(input.dataset.dqKey) : undefined;
    if (value !== undefined) input.value = value;
  }
}

/** An unsolicited refresh must not remove a focused input or steal focus from a button. */
function decisionFocusInside(): boolean {
  const active = document.activeElement;
  return !!active && els.decisionsList.contains(active);
}

function renderDecisions(): void {
  const view = state.decisions;
  if (!view) return;
  decisionsRenderPending = false;
  const drafts = decisionDrafts();
  const keep = els.decisionsBody.scrollTop;
  els.decisionsList.replaceChildren(...(view.items.length ? view.items.map((item) => decisionItemNode(item, view.items)) : [h("li", "hint", "Nothing is waiting for you.")]));
  restoreDecisionDrafts(drafts);
  els.decisionsBody.scrollTop = keep;
  els.decisionsRecentWrap.hidden = !view.recent.length;
  els.decisionsRecent.replaceChildren(...view.recent.map(decisionRecentNode));
  const readOnly = !canWriteDecisions();
  els.decisionAddWrap.hidden = readOnly;
  const notes = [view.truncated ? "The queue scan is capped (200 open cards, 300 waiting tasks, 500 open manual decisions); some older items are not shown here." : null, readOnly ? "This device can read the queue and answer questions or approvals, but cannot reorder, add, or close decisions." : null].filter((s): s is string => !!s);
  els.decisionsMsg.textContent = notes.join(" ");
}

function renderBoard(tm: Team, view: SourcesView | null, cites: CitationView | null, usage: UsageView | null, sourcesUnavailable = false): HTMLElement[] {
  const sources: SourceRef[] = view?.sources ?? [];
  const srcState = sourceState(view, sourcesUnavailable);
  const b = tm.board;
  const problem = boardProblem(b);
  if (problem) throw new Error(problem);
  const root = state.tasks.get(tm.rootId);
  const out: HTMLElement[] = [];
  const goal = h("div", "bd-goal");
  goal.append(inline(b.goal.length > 500 ? `${b.goal.slice(0, 499)}…` : b.goal, onTask));
  const line = h("div", "bd-line");
  line.append(h("span", `dot ${b.status}`), h("span", "", [b.status.replace(/_/g, " "), b.route && `${b.route} · ${b.effort}`, b.owner && `on ${b.owner}`].filter(Boolean).join(" · ")));
  out.push(section("Goal", goal, line, b.truncated ? h("p", "hint", "The board's 60-task scan stopped before the whole tree; deeper tasks are not shown here.") : null));
  if (b.needs.length) {
    const queue = h("button", "small ghost", "Open decision queue") as HTMLButtonElement;
    queue.type = "button";
    queue.onclick = openDecisions;
    out.push(section(`Needs you (${b.needs.length})`, list(b.needs.map(needNode), "bd-needs"), h("p", "hint", "The queue order and stars are yours; they are never sent to a model or counted as evidence."), state.meta?.capabilities?.decisions ? queue : null));
  }
  const result = root?.result?.replace(/<verdict>[\s\S]*?<\/verdict>/g, "").trim();
  if (result && b.status === "done") {
    const body = h("div", "bd-answer");
    const glance = digestNode(result);
    body.append(glance ?? markdown(result, onTask));
    const more = glance ? h("button", "small ghost r-more", "Show full answer") : null;
    if (more) {
      let open = false;
      more.onclick = () => {
        open = !open;
        body.replaceChildren(open ? markdown(result, onTask) : glance!);
        more.textContent = open ? "Show summary" : "Show full answer";
      };
    }
    out.push(section("Answer", body, more));
  }
  if (cites) out.push(renderCitations(cites));
  const src = h("div", "bd-src");
  if (sources.length) {
    src.append(list(sources.slice(0, 100).map(sourceNode), "src-list"));
    if (sources.length > 100) src.append(h("p", "hint", `Showing the first 100 of ${sources.length}. The export carries up to the 500-source cap.`));
  } else if (srcState === "unavailable") {
    src.append(h("p", "hint", "The source ledger is not available in the running daemon because the page is newer than the server. Restart VicBot, then reload this page. Until then, this is not evidence that nothing was read."));
  } else if (view?.toolCalls) {
    // Do not turn tool activity into citations: a tool call is not a URL record, and its input is
    // summarized. Say what the record shows and what it cannot support.
    src.append(h("p", "hint", `The record shows ${view.toolCalls} tool call${view.toolCalls === 1 ? "" : "s"}${view.tasksTruncated ? " in the scanned tasks" : ""}, but none emitted a source URL. Tool activity is not a citation, and summarized tool output is not proof that nothing was read.`));
  } else src.append(h("p", "hint", "No source URLs were recorded in this conversation. The tool log is summarized, so absence is not proof that nothing was read."));
  if (view?.tasksTruncated) src.append(h("p", "hint", "This conversation has more than 60 tasks; sources from the rest were not scanned."));
  if (view?.truncated) src.append(h("p", "hint", "The source ledger hit its 500-source cap; the export has the same cap."));
  const hasCompleteSource = sources.some((s) => !s.partial);
  if (sources.length && !hasCompleteSource) src.append(h("p", "hint", "A bibliography export needs at least one complete URL; every recorded URL here was truncated."));
  const downloads: HTMLElement[] = [];
  // The same stale daemon that lacks the ledger also lacks the evidence download; do not offer a
  // button that can only 404.
  if (srcState !== "unavailable") {
    const md = h("button", "small ghost", "Export .md");
    md.onclick = () => void downloadEvidence(tm.rootId, "md");
    const json = h("button", "small ghost", "Export .json");
    json.onclick = () => void downloadEvidence(tm.rootId, "json");
    const copy = h("button", "small ghost", "Reading copy");
    copy.title = "Print-ready HTML of the answer, citations, sources and checks; print it to PDF.";
    copy.onclick = () => void downloadEvidence(tm.rootId, "html");
    downloads.push(md, json, copy);
    // A bibliography needs at least one complete URL; truncated rows stay in the ledger but are not
    // exported as citations that cannot resolve.
    if (hasCompleteSource) {
      const bib = h("button", "small ghost", "Export .bib");
      bib.onclick = () => void downloadEvidence(tm.rootId, "bibtex");
      const ris = h("button", "small ghost", "Export .ris");
      ris.onclick = () => void downloadEvidence(tm.rootId, "ris");
      downloads.push(bib, ris);
    }
  }
  out.push(section(`Sources (${sources.length})`, src, ...downloads));
  if (state.attachEnabled) {
    const box = h("div", "bd-src att-list");
    const files = state.taskFiles?.attachments ?? [];
    if (files.length) {
      box.append(
        list(
          files.map((a) => {
            const li = h("li", "att-item");
            const head = h("div", "att-head");
            head.append(h("span", "att-name", a.name), h("span", `att-status ${a.status}`, attachStatus(a)));
            li.append(head, h("div", "att-meta", `${fmtBytes(a.bytes)} · ${new Date(a.createdAt).toLocaleDateString()}${a.error ? ` · ${a.error}` : ""}`));
            const actions = h("div", "att-actions");
            const dl = h("button", "small ghost", "Download");
            dl.type = "button";
            dl.onclick = () => void downloadAttachment(a.id, a.name);
            actions.append(dl);
            if (canWriteFiles()) {
              const rm = h("button", "small ghost", "Remove");
              rm.type = "button";
              rm.onclick = () => void removeAttachmentFromStore(a.id, a.name);
              actions.append(rm);
            }
            li.append(actions);
            return li;
          }),
          "att-list",
        ),
      );
      if (state.taskFiles?.truncated) box.append(h("p", "hint", `Showing the first ${files.length} of this conversation's files.`));
    } else {
      box.append(h("p", "hint", "No files attached to this conversation. Attach one from the composer; content is person-provided and untrusted, never a source or evidence."));
    }
    out.push(section(`Attachments (${files.length})`, box));
  }
  if (b.roster.length) {
    out.push(section(`Bots and parts (${b.roster.length})`, list(b.roster.map(rosterNode), "bd-roster"), h("p", "hint", "Observed from task rows and the run record: task status, recorded run state, last visible step. “No run” means no run is active, not that a process is alive; an old step can stay visible.")));
  } else if (b.bots.length) {
    // An older daemon sends only names. Keep that answer usable instead of hiding it.
    const chips = h("div", "bd-bots");
    for (const x of b.bots) chips.append(h("span", "chip", x));
    out.push(section("Bots on this", chips));
  }
  if (b.packs.length) {
    const chips = h("div", "bd-bots");
    for (const pack of b.packs) {
      const changed = !!pack.selectedVersion && pack.selectedVersion !== pack.version;
      const shown = changed ? ` v${pack.selectedVersion} → v${pack.version}` : ` v${pack.version}`;
      const chip = h("span", "chip", `${pack.name}${shown}${pack.skills.length ? ` · ${pack.skills.join(", ")}` : ""}`);
      chip.title = `Domain pack ${pack.id}; selected v${pack.selectedVersion || pack.version}${changed ? `, applied v${pack.version}` : ""}; declarative guidance, not evidence.`;
      chips.append(chip);
    }
    out.push(section("Domain packs", chips, h("span", "hint", "Installed guidance, not sources or checks.")));
  }
  if (b.parts.length) {
    const rows = b.parts.map((p) => {
      const li = h("li", "bd-part");
      li.append(h("span", `dot ${p.status}`), h("b", "", p.key), h("span", "bd-pt", p.title), h("span", "bd-ph", [p.route, p.harness, p.status.replace(/_/g, " ")].filter(Boolean).join(" · ")));
      if (p.lead) {
        const lead = h("div", "bd-lead");
        lead.append(inline(p.lead, onTask));
        li.append(lead);
      }
      li.onclick = () => select(p.id);
      return li;
    });
    out.push(section(`Parts (${b.parts.length})`, list(rows)));
  }
  if (b.findings.length) out.push(section("Agent claims (not evidence)", list(b.findings.map((f) => `**${f.from}:** ${f.text}`)), h("p", "hint", "What bots concluded or flagged. Assess them against the recorded sources and check results above; sources can be unverified harness claims, and model checks are judgement, not proof.")));
  if (b.open.length) out.push(section("Open questions", list(b.open)));
  out.push(section("Done when", b.doneWhen.length ? list(b.doneWhen) : h("p", "hint", "No checks: the worker's own pass is enough.")));
  if (b.checks.length) out.push(section("Checks (latest attempt each)", list(b.checks.map((c) => `${c.ok ? "✓" : "✗"} **${c.id}**${c.attempt > 1 ? ` (try ${c.attempt})` : ""}: ${c.detail}`), "checks")));
  if (b.files.length) out.push(section("Files", list(b.files.map((f) => `\`${f}\``))));
  const u = b.budget;
  if (u?.used && u?.limit) out.push(section("Budget", h("p", "hint", `${u.used.toolCalls}/${u.limit.toolCalls} tool calls · ${u.used.minutes.toFixed(1)}/${u.limit.minutes} min · $${u.used.cost.toFixed(2)}/$${u.limit.cost.toFixed(2)}`)));
  if (usage) out.push(renderSpend(usage));
  return out;
}

function renderDetailCards(): void {
  const open = state.detail?.cards.filter((c) => c.status === "open") ?? [];
  els.dCards.replaceChildren(...open.map(cardNode));
}

const toolRows = new Map<string, HTMLElement>();

function eventNode(se: StoredEvent): HTMLElement | null {
  const ev: VEvent = se.event;
  switch (ev.kind) {
    case "user":
      return h("li", "ev-user", ev.text);
    case "route":
      return h("li", "ev-meta", `Routed to ${ev.route} · ${ev.effort} · ${ev.shape} → ${ev.harness} (${Math.round(ev.confidence * 100)}%: ${ev.reason})`);
    case "run":
      return h("li", "ev-run", ev.phase === "start" ? `${ev.purpose} run on ${ev.harness} · ${ev.promptKind ?? ""} · template ${ev.templateHash ?? ""}` : `${ev.purpose} run ended: ${ev.outcome ?? ""}`);
    case "text":
      return rich(ev.text.replace(/<verdict>[\s\S]*?<\/verdict>/g, "").trim() || "(verdict filed)");
    case "thinking": {
      const li = h("li", "ev-thinking");
      const det = h("details");
      det.append(h("summary", "", "thinking"), h("p", "", ev.text));
      li.append(det);
      return li;
    }
    case "tool": {
      const key = `${se.runId}:${ev.id}`;
      const existing = toolRows.get(key);
      if (ev.phase === "end" && existing) {
        existing.className = `ev-tool ${ev.ok === false ? "err" : "ok"}`;
        if (ev.error) existing.title = ev.error;
        return null;
      }
      const li = h("li", `ev-tool ${ev.phase === "end" ? (ev.ok === false ? "err" : "ok") : "pending"}`);
      li.append(h("span", "s"), h("span", "n", ev.name), h("span", "d", ev.input));
      toolRows.set(key, li);
      return li;
    }
    case "source":
      return h("li", "ev-meta", `Source reported${ev.tool ? ` via ${ev.tool}` : ""} (unverified): ${ev.title ? `${ev.title} — ` : ""}${ev.url}`);
    case "notice":
      return h("li", "ev-notice", ev.text);
    case "error":
      return h("li", "ev-error", ev.text);
    case "limit":
      return h("li", "ev-error", `Limit (${ev.reason}): ${ev.text}`);
    case "verdict": {
      const li = h("li", "ev-verdict");
      li.append(h("b", "", ev.decision), document.createTextNode(` ${ev.reason}${ev.source !== "file" ? `  · from ${ev.source}` : ""}`));
      return li;
    }
    case "check":
      return h("li", `ev-check ${ev.ok ? "ok" : "bad"}`, `${ev.ok ? "✓" : "✗"} check ${ev.checkId} (${ev.check}): ${ev.detail}`);
    case "handoff": {
      const li = h("li", "ev-meta");
      li.append(linked(`Handoff ${ev.phase}${ev.route ? ` → ${ev.route}` : ""}${ev.taskId ? ` #${ev.taskId}` : ""}: ${ev.reason}`));
      return li;
    }
    case "steer":
      return h("li", "ev-meta", `Note ${ev.phase}: ${ev.text.slice(0, 160)}`);
    case "status":
      return h("li", "ev-meta", `${ev.from.replace(/_/g, " ")} → ${ev.to.replace(/_/g, " ")}${ev.reason ? `: ${ev.reason}` : ""}`);
    case "context":
      return h("li", "ev-meta", `Context: ${ev.promptKind}, ${k(ev.chars)} chars (stable prefix ${k(ev.stableChars)})${ev.cut.length ? `, cut: ${ev.cut.join(", ")}` : ""}`);
    case "session":
      return ev.state === "lost" ? h("li", "ev-notice", `Session lost: ${ev.note ?? ""}`) : null;
    case "usage":
    case "exit":
      return null;
  }
}

function paneFailure(err: unknown): void {
  const box = h("div", "pane-error");
  box.append(
    h("p", "banner", `This panel could not be shown: ${(err as Error)?.message ?? String(err)}`),
    h("p", "hint", "The page may be newer than the running daemon. Restart VicBot, then reload this page."),
  );
  const reload = h("button", "small", "Reload");
  reload.onclick = () => location.reload();
  box.append(reload);
  els.pane.replaceChildren(box);
}

/** Which conversation the Board pane last drew, so live repaints can keep their scroll position. */
let boardRoot: string | null = null;

function renderPane(): void {
  try {
    renderPaneBody();
  } catch (err) {
    paneFailure(err);
  }
}

function renderPaneBody(): void {
  const d = state.detail;
  if (!d) return;
  const t = d.task;
  switch (state.tab) {
    case "discussion": {
      const tm = state.team;
      if (!tm) return void els.pane.replaceChildren(h("p", "hint", "Loading…"));
      const ol = h("ol", "disc");
      for (const say of tm.discussion) ol.append(sayNode(say, t.id));
      els.pane.replaceChildren(tm.discussion.length ? ol : h("p", "hint", "Nobody has said anything yet."), h("p", "hint", "Reconstructed from the run record, not a live transcript: routing, plans, results, reviews and your notes. Tool calls are in the progress card and the raw log."));
      els.pane.scrollTop = els.pane.scrollHeight;
      return;
    }
    case "board": {
      const tm = state.team;
      if (!tm) return void els.pane.replaceChildren(h("p", "hint", "Loading…"));
      // A live repaint must not throw the reader back to the top; a different conversation starts there.
      const keep = boardRoot === tm.rootId ? els.pane.scrollTop : 0;
      els.pane.replaceChildren(...renderBoard(tm, state.sources, state.citations, state.usage, state.sourcesUnavailable));
      els.pane.scrollTop = keep;
      boardRoot = tm.rootId;
      return;
    }
    case "timeline": {
      toolRows.clear();
      const ol = h("ol");
      ol.id = "timeline";
      for (const e of d.events) {
        const n = eventNode(e);
        if (n) ol.append(n);
      }
      els.pane.replaceChildren(ol);
      els.pane.scrollTop = els.pane.scrollHeight;
      return;
    }
    case "runs": {
      const table = h("table", "grid");
      const head = h("tr");
      for (const c of ["run", "harness", "purpose", "prompt", "template", "outcome", "snapshot", "calls", "tokens in", "cache hit", "time"]) head.append(h("th", "", c));
      table.append(head);
      for (const r of d.runs) {
        const tr = h("tr");
        const secs = r.endedAt ? Math.round((r.endedAt - r.startedAt) / 1000) : null;
        const ch = r.snapshot?.changes;
        const snap = r.snapshotError ? "failed" : ch ? `+${ch.added} ~${ch.modified} -${ch.deleted}${ch.complete ? "" : " ?"}` : r.snapshot ? (r.snapshot.complete ? "taken" : "taken (incomplete)") : "—";
        for (const v of [r.id, r.harness, r.purpose, r.promptKind, `${r.templateRole} v${r.templateVersion} ${r.templateHash}`, r.outcome ?? "running", snap, String(r.toolCalls), k(r.usage.input), pct(r.usage.cacheRead, r.usage.input), secs === null ? "…" : `${secs}s`]) tr.append(h("td", "", v));
        table.append(tr);
      }
      const captures = d.runs.filter((r) => r.snapshot || r.snapshotError);
      const snapshotBox = h("div", "snap-list");
      for (const r of captures) {
        const box = h("div", "bd-sec");
        const title = h("h4", "", `Snapshot ${r.id} · ${r.purpose} · ${new Date((r.snapshot?.createdAt ?? r.startedAt)).toLocaleString()}`);
        box.append(title);
        if (r.snapshotError) {
          box.append(h("p", "hint", r.snapshotError));
        } else if (r.snapshot) {
          const s = r.snapshot;
          box.append(h("p", "hint", `${s.files} file(s) · ${s.dirs} dir(s) · ${k(s.bytes)} · ${s.excluded} excluded by name · ${s.skipped} not compared${s.complete ? "" : " · capture incomplete"}`));
          const ch = s.changes;
          if (!ch) box.append(h("p", "hint", r.status === "running" ? "Changes will be recorded when this run ends." : "Changes were not recorded for this run."));
          else {
            box.append(h("p", ch.complete ? "hint" : "banner", `Changes observed since capture: +${ch.added} ~${ch.modified} -${ch.deleted}${ch.complete ? "" : ` · incomplete: ${ch.reason ?? "the folder could not be fully scanned"}`}${ch.truncated ? " · path list truncated" : ""}`));
            if (ch.paths.length) {
              const ul = h("ul", "bd-list");
              for (const p of ch.paths.slice(0, 100)) ul.append(h("li", "", `${p.kind === "added" ? "+" : p.kind === "deleted" ? "-" : "~"} ${p.path}${p.detail ? ` · ${p.detail}` : ""}`));
              box.append(ul);
              if (ch.paths.length > 100) box.append(h("p", "hint", `Showing the first 100 of ${ch.paths.length} recorded changes.`));
            }
          }
          const preview = h("button", "small ghost", "Preview restore") as HTMLButtonElement;
          preview.type = "button";
          preview.onclick = async () => {
            preview.disabled = true;
            const panel = h("div", "bd-sec");
            try {
              const plan = await api<RestorePreview>(`/v1/tasks/${t.id}/snapshots/${r.id}/restore`);
              panel.append(h("h4", "", "Restore preview (read-only)"));
              const a = plan.actions;
              panel.append(h("p", "hint", `${a.write} write(s) · ${a.delete} delete(s) · ${a.mkdir} new dir(s) · ${a.rmdir} removed dir(s) · ${a.keep} kept · ${a.unchanged} unchanged`));
              if (plan.blockers.length) {
                const ul = h("ul", "bd-list");
                for (const blocker of plan.blockers) ul.append(h("li", "", `${blocker.kind}: ${blocker.message}`));
                panel.append(h("p", "banner", "This capture cannot be restored safely right now."), ul);
              } else if (plan.paths.length) {
                const shown = plan.paths.slice(0, 100);
                const ul = h("ul", "bd-list");
                for (const path of shown) ul.append(h("li", "", `${path.action === "write" ? "~" : path.action === "delete" || path.action === "rmdir" ? "-" : path.action === "mkdir" ? "+" : "="} ${path.path} · ${path.action}`));
                panel.append(ul);
                if (plan.truncated) panel.append(h("p", "hint", `Showing the first ${shown.length} of at least ${plan.paths.length} planned paths; the counts cover the whole plan.`));
                else if (shown.length < plan.paths.length) panel.append(h("p", "hint", `Showing the first ${shown.length} of ${plan.paths.length} planned paths.`));
              } else {
                panel.append(h("p", "hint", "Nothing would change; the folder already matches the capture."));
              }
              panel.append(h("p", "hint", "Nothing was changed. Applying a restore is not implemented yet."));
            } catch (err) {
              panel.append(h("p", "banner", `Could not preview: ${(err as Error).message}`));
            }
            preview.replaceWith(panel);
          };
          box.append(preview);
        }
        snapshotBox.append(box);
      }
      // "live" in the session row means the harness session can be resumed, not that a process is
      // working. Say which one each row is so an ended run never looks active.
      const sessionText = d.sessions
        .map((s) => {
          const running = d.runs.some((r) => r.status === "running" && r.sessionId === s.id);
          const state = running ? "running" : s.state === "live" ? "resumable" : s.state;
          return `session ${s.id} on ${s.harness}: ${state}${s.lostReason ? ` (${s.lostReason})` : ""}`;
        })
        .join(" · ");
      const sessions = h("p", "hint", sessionText || "No sessions yet.");
      const parts: HTMLElement[] = [d.runs.length ? table : h("p", "hint", "No runs yet.")];
      if (captures.length) {
        parts.push(h("h4", "", "Workspace snapshots"), snapshotBox, h("p", "hint", "A change list is evidence of what a scan observed, not proof the harness made every edit. Preview shows what restoring would change; apply is not implemented."));
      }
      parts.push(sessions, h("p", "hint", "A resumable session is kept for the next turn; only a running run is working now."));
      els.pane.replaceChildren(...parts);
      return;
    }
    case "checks": {
      const list = h("ul");
      for (const c of t.contract.acceptance)
        list.append(
          h("li", "", `${c.id} · ${c.kind}: ${checkLabel(c)}`),
        );
      if (t.contract.artifacts.length) list.append(h("li", "hint", `Artifacts: ${t.contract.artifacts.join(", ")}`));
      const table = h("table", "grid");
      const head = h("tr");
      for (const c of ["check", "kind", "attempt", "result", "detail"]) head.append(h("th", "", c));
      table.append(head);
      for (const c of d.checks) {
        const tr = h("tr");
        tr.append(h("td", "", c.checkId), h("td", "", c.kind), h("td", "", String(c.attempt)), h("td", c.ok ? "ok-t" : "bad-t", c.ok ? "pass" : "fail"), h("td", "", c.detail.slice(0, 400)));
        table.append(tr);
      }
      // A paused task has no results yet because no run has finished, not because a check is broken.
      const paused = ["waiting_input", "waiting_approval", "needs_route", "blocked"].includes(t.status);
      // The waiting reason is usually the open question itself; repeating it here would be a third copy.
      const empty = paused
        ? h("p", "hint", `No check results yet: the task is ${t.status.replace(/_/g, " ")}. Checks run when a run finishes.`)
        : h("p", "hint", "No results yet.");
      els.pane.replaceChildren(h("p", "hint", t.contract.acceptance.length ? "Done when:" : "No checks: a pass verdict is enough."), list, d.checks.length ? table : empty);
      return;
    }
    case "contract": {
      const writable = state.meta?.you.scope !== "notify";
      const area = h("textarea", "json");
      area.value = JSON.stringify(t.contract, null, 2);
      area.spellcheck = false;
      area.readOnly = !writable;
      const save = h("button", "small primary", "Save contract");
      const msg = h("p", "hint", `Tier: ${t.contractTier}. Checks: cmd {cmd}, test {cmd}, file {path, contains?}, citations {minCoverage?, allowEmpty?}, retrieval {minCoverage?, maxPages?}, support {minSupport?, maxClaims?, maxPages?, allowEmpty?}, judge {rubric}, human {ask}. Applies from the next run.`);
      save.onclick = async () => {
        try {
          const updated = await send<Task>({ type: "contract", taskId: t.id, contract: JSON.parse(area.value) });
          state.tasks.set(updated.id, updated);
          d.task = updated;
          msg.textContent = "Saved.";
        } catch (err) {
          msg.textContent = (err as Error).message;
          msg.className = "error";
        }
      };
      els.pane.replaceChildren(area, h("div", "row"), ...(writable ? [save] : [h("p", "hint", "Read-only on this device.")]), msg);
      return;
    }
    case "notes": {
      const list = h("ul");
      for (const n of [...d.notes].reverse()) {
        const li = h("li", "note-row");
        li.append(h("span", "s", `${n.status}${n.mode === "interrupt" ? " ⚡" : ""}`), h("span", "x", n.text));
        if (n.status === "queued" && state.meta?.you.scope !== "notify") {
          const b = h("button", "small", "Withdraw");
          b.onclick = async () => {
            try {
              await send({ type: "withdraw", noteId: n.id });
            } catch (err) {
              toast((err as Error).message);
            }
          };
          li.append(b);
        }
        list.append(li);
      }
      els.pane.replaceChildren(h("p", "hint", "Messages to this task. Queued notes reach it on its next turn; you can withdraw them until then."), d.notes.length ? list : h("p", "hint", "No notes."));
      return;
    }
  }
}

// ── live updates ─────────────────────────────────────────────────────────

let listTimer: Timer | undefined;
const renderListSoon = () => {
  clearTimeout(listTimer);
  listTimer = setTimeout(renderList, 80);
};

function onMessage(m: BusMessage): void {
  switch (m.type) {
    case "task":
      state.tasks.set(m.task.id, m.task);
      renderListSoon();
      renderActivitySoon(m.task.rootId);
      if (state.detail?.task.id === m.task.id) {
        state.detail.task = m.task;
        // The stored totals now include the run that just ended; keeping the live delta would
        // count it twice until the next detail fetch.
        if (FINAL.includes(m.task.status) || m.task.status === "waiting_input" || m.task.status === "blocked") state.detail.live = null;
        renderDetail();
      }
      if (state.detail && m.task.parentId === state.detail.task.id && !state.detail.children.some((c) => c.id === m.task.id)) state.detail.children.push(m.task);
      if (state.view === m.task.id) {
        renderHead();
        updateComposer();
      }
      for (const dot of els.thread.querySelectorAll(`li.conv-tag[data-conv="${m.task.id}"] .dot`)) dot.className = `dot ${m.task.status}`;
      if (atHome() && m.task.rootId === m.task.id && !FINAL.includes(m.task.status) && !activity.has(m.task.id)) renderThread();
      // A status or child-lifecycle change can alter the roster, the needs queue and the parts.
      if (state.detail && rootId(m.task.id) === rootId(state.detail.task.id)) refreshTeam();
      // A task entering or leaving a waiting state changes the conversation-wide queue.
      refreshDecisions();
      return;
    case "event": {
      track(m.taskId, m.event);
      const ev = m.event.event;
      // Tool and notice lines become the roster's "last step"; refresh when they settle, not on start.
      const teamChange = ["run", "check", "route", "handoff", "steer", "source", "verdict", "limit", "status", "user", "notice", "usage"].includes(ev.kind) || ev.kind === "tool";
      if (state.detail && rootId(m.taskId) === rootId(state.detail.task.id) && teamChange) refreshTeam();
      renderActivitySoon(rootId(m.taskId));
      if (m.event.event.kind === "tool" && m.event.event.phase === "start") renderListSoon();
      if (state.detail?.task.id !== m.taskId) return;
      state.detail.events.push(m.event);
      if (["run", "check", "usage"].includes(m.event.event.kind) || m.event.event.kind === "tool") void refreshDetail();
      if (state.tab === "timeline") {
        const ol = document.getElementById("timeline");
        const n = eventNode(m.event);
        if (ol && n) {
          const stick = els.pane.scrollHeight - els.pane.scrollTop - els.pane.clientHeight < 80;
          ol.append(n);
          if (stick) els.pane.scrollTop = els.pane.scrollHeight;
        }
      }
      return;
    }
    case "thread":
      addThread(m.row);
      if (m.row.attachments?.length && state.selected && m.row.taskId && rootId(m.row.taskId) === rootId(state.selected)) void refreshTaskFiles(state.selected);
      return;
    case "card":
      upsertCard(m.card);
      if (state.detail && m.card.taskId && rootId(m.card.taskId) === rootId(state.detail.task.id)) refreshTeam();
      refreshDecisions();
      return;
    case "decisions":
      refreshDecisions();
      if (state.detail) refreshTeam();
      return;
    case "note":
      if (state.detail?.task.id === m.note.taskId) {
        const i = state.detail.notes.findIndex((n) => n.id === m.note.id);
        if (i >= 0) state.detail.notes[i] = m.note;
        else state.detail.notes.push(m.note);
        if (state.tab === "notes") renderPane();
      }
      // A withdraw releases the note's files on the server; the Board must not keep showing them.
      if (m.note.attachments?.length && state.selected && rootId(m.note.taskId) === rootId(state.selected)) {
        void refreshTaskFiles(state.selected).then(() => {
          if (state.tab === "board") renderPane();
        });
      }
      return;
    case "attachment": {
      // "uploaded" can race the uploading tab's own HTTP response; only ownership changes can make
      // a staged chip stale.
      const ids = new Set(m.ids);
      const before = state.pendingFiles.length;
      if (m.action !== "uploaded") {
        for (const id of m.ids) state.goneFiles.add(id);
        while (state.goneFiles.size > 500) {
          const oldest = state.goneFiles.values().next().value;
          if (oldest === undefined) break;
          state.goneFiles.delete(oldest);
        }
        state.pendingFiles = state.pendingFiles.filter((f) => !f.attachment || !ids.has(f.attachment.id));
      }
      const removed = before - state.pendingFiles.length;
      if (removed > 0) {
        if (m.action === "deleted") {
          draftAttachNotice = `${removed} staged file${removed === 1 ? " was" : "s were"} deleted and removed from the composer.`;
          draftAttachNoticeKey = activeDraftKey;
        }
        renderAttachRow();
      }
      // Keep an active search active; a plain load would wipe its highlighted results.
      if (els.files.open) {
        if (state.fileHits) void searchFiles();
        else void loadFiles();
      }
      // A move changes the source conversation too, and the event names only the destination.
      if (state.selected) {
        void refreshTaskFiles(state.selected).then(() => {
          if (state.tab === "board") renderPane();
        });
      } else if (state.tab === "board") renderPane();
      return;
    }
  }
}

const dirty = new Set<string>();
let activityTimer: Timer | undefined;
function renderActivitySoon(id: string): void {
  if (!activity.has(id)) return;
  dirty.add(id);
  if (activityTimer) return;
  activityTimer = setTimeout(() => {
    activityTimer = undefined;
    const stick = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 80;
    for (const x of dirty) {
      const a = activity.get(x);
      if (a) renderActivity(a);
    }
    dirty.clear();
    if (stick) els.thread.scrollTop = els.thread.scrollHeight;
  }, 120);
}

let refreshing: Timer | undefined;
function refreshDetail(): Promise<void> {
  clearTimeout(refreshing);
  return new Promise((resolve) => {
    refreshing = setTimeout(async () => {
      if (!state.selected) return resolve();
      try {
        const fresh = await api<Detail>(`/v1/tasks/${state.selected}`);
        if (state.selected === fresh.task.id) {
          state.detail = fresh;
          renderDetailMeta();
          if (state.tab !== "timeline" && state.tab !== "contract") renderPane();
          renderDetailCards();
        }
      } catch {}
      resolve();
    }, 300);
  });
}

let source: EventSource | null = null;
let missedWhileDown = false;
let reconnectTimer: Timer | undefined;
let rechecking = false;
let signedOutNotice = false;

function setReachable(ok: boolean): void {
  els.conn.classList.toggle("on", ok);
  els.conn.title = ok ? "Live connection" : "VicBot is unreachable";
  els.offline.hidden = ok;
  if (ok) {
    els.auth.hidden = true;
    signedOutNotice = false;
  }
}

/** A 401 is not an outage: remove the rejected token, stop retrying it, and ask for a new code. */
function signedOut(expectedToken: string | null = token()): void {
  if (token() !== expectedToken) return;
  const hadToken = !!expectedToken;
  localStorage.removeItem("vicbot.token");
  source?.close();
  source = null;
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  els.conn.classList.remove("on");
  els.conn.title = "Pair this device";
  els.offline.hidden = true;
  els.auth.hidden = false;
  if (hadToken) {
    els.pairError.textContent = "This device is no longer paired. Enter a new code to reconnect.";
    if (!signedOutNotice) {
      signedOutNotice = true;
      toast("This device is no longer paired.");
    }
  }
  showPair();
}

/** Probe the API before reconnecting so a revoked token does not retry the stream forever. */
async function recheckConnection(): Promise<void> {
  if (rechecking) return;
  rechecking = true;
  try {
    try {
      await authFetch("/v1/meta");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setReachable(false);
      scheduleReconnect();
      return;
    }
    // A pairing or another retry may have opened a newer stream while this probe was in flight.
    // A successful probe is itself proof the daemon is reachable. If the stream object is still
    // open but stale (a browser offline event does not necessarily close it), clear the banner;
    // otherwise open a fresh stream so its onopen does.
    if (source && source.readyState === EventSource.OPEN) setReachable(true);
    else connect();
  } finally {
    rechecking = false;
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== undefined) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void recheckConnection();
  }, 2000);
}

/**
 * The stream replays thread rows from its cursor, not task or card state. After a gap, refetch the
 * task list, cards and the open conversation, then let the roster and needs queue repaint.
 */
let resyncing = false;
async function resync(): Promise<boolean> {
  if (resyncing) return false;
  resyncing = true;
  try {
    const [meta, tasks, cards] = await Promise.all([loadMeta(), api<Task[]>("/v1/tasks"), api<Card[]>("/v1/cards")]);
    if (meta) {
      state.meta = meta;
      renderHarnesses();
    }
    // A snapshot can be older than a live update that arrived while it was in flight. Never move
    // the local copy backwards; the record's timestamps decide.
    for (const t of tasks) {
      const have = state.tasks.get(t.id);
      if (!have || t.updatedAt >= have.updatedAt) state.tasks.set(t.id, t);
    }
    const cardAt = (c: Card) => c.answeredAt ?? c.createdAt;
    for (const c of cards) {
      const have = state.cards.get(c.id);
      if (!have || cardAt(c) >= cardAt(have)) state.cards.set(c.id, c);
    }
    renderList();
    renderThread();
    refreshDecisions();
    if (state.selected) {
      renderHead();
      updateComposer();
      await refreshDetail();
      refreshTeam();
      if (state.attachEnabled) {
        void refreshTaskFiles(state.selected).then(() => {
          if (state.tab === "board") renderPane();
        });
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    resyncing = false;
  }
}

let catchUpTimer: Timer | undefined;
/** Retry a failed catch-up while the stream stays open; a later reconnect is not guaranteed. */
function catchUp(): void {
  if (catchUpTimer) return;
  void resync().then((ok) => {
    if (ok) {
      missedWhileDown = false;
      return;
    }
    catchUpTimer = setTimeout(() => {
      catchUpTimer = undefined;
      if (source?.readyState === EventSource.OPEN) catchUp();
    }, 2000);
  });
}

function connect(): void {
  source?.close();
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  const t = token();
  const es = new EventSource(`/v1/stream?cursor=${state.lastThread}${t ? `&token=${encodeURIComponent(t)}` : ""}`);
  source = es;
  es.onopen = () => {
    if (source !== es) return;
    setReachable(true);
    if (missedWhileDown) catchUp();
  };
  es.onmessage = (e) => {
    if (source !== es) return;
    // A malformed or newer-than-this-page message must not kill the stream handler.
    try {
      onMessage(JSON.parse(e.data as string) as BusMessage);
    } catch (err) {
      console.warn("ignored stream message", err);
    }
  };
  es.onerror = () => {
    if (source !== es) return;
    missedWhileDown = true;
    els.conn.classList.remove("on");
    els.conn.title = "Reconnecting…";
    es.close();
    source = null;
    scheduleReconnect();
  };
}

els.offlineRetry.onclick = () => {
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  void recheckConnection();
  toast("Trying the daemon again…");
};
els.staleReload.onclick = () => location.reload();

// ── pairing and devices ──────────────────────────────────────────────────

function showPair(): void {
  if (!els.pair.open) els.pair.showModal();
}

els.authPair.onclick = () => showPair();

els.pairGo.onclick = async (e) => {
  e.preventDefault();
  try {
    const r = await api<{ token: string }>("/v1/devices/pair", { code: els.pairCode.value, name: els.pairName.value || navigator.platform });
    signedOutNotice = false;
    els.auth.hidden = true;
    els.pairError.textContent = "";
    els.pairCode.value = "";
    localStorage.setItem("vicbot.token", r.token);
    els.pair.close();
    await boot();
  } catch (err) {
    els.pairError.textContent = (err as Error).message;
  }
};

async function renderDevices(): Promise<void> {
  const list = await api<Device[]>("/v1/devices");
  els.deviceList.replaceChildren(
    ...list.map((d) => {
      const li = h("li");
      li.append(h("span", "", `${d.name} · ${d.scope}${d.revoked ? " · revoked" : ""} · seen ${d.lastSeen ? ago(d.lastSeen) : "never"}`));
      if (!d.revoked) {
        const b = h("button", "small danger", "Revoke") as HTMLButtonElement;
        b.type = "button";
        b.onclick = async () => {
          await api(`/v1/devices/${d.id}/revoke`, {});
          await renderDevices();
        };
        li.append(b);
      }
      return li;
    }),
  );
  if (!list.length) els.deviceList.replaceChildren(h("li", "hint", "No paired devices. This browser is trusted because it is on this machine."));
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function watchCadence(w: Watch): string {
  const hh = String(Math.floor(w.atMinute / 60)).padStart(2, "0");
  const mm = String(w.atMinute % 60).padStart(2, "0");
  return w.cadence === "weekly" ? `every ${WEEKDAY_NAMES[w.weekday ?? 0]} at ${hh}:${mm}` : `every day at ${hh}:${mm}`;
}

/** A bounded view of cited-source recurrence across this watch's recent completed runs. */
function watchMemoryNode(m: WatchSourceMemory): HTMLElement {
  const box = h("div", "watch-memory");
  box.append(h("div", "watch-memory-summary", m.summary));
  if (!m.sources.length) return box;
  const list = h("ul", "watch-memory-list");
  for (const s of m.sources.slice(0, 12)) {
    const li = h("li");
    const state = s.current ? (s.newThisRun ? "new" : s.returned ? "returned" : "cited") : `absent ${s.missed}`;
    const stateClass = s.newThisRun ? "watch-memory-state new" : s.returned ? "watch-memory-state returned" : "watch-memory-state";
    li.append(h("span", stateClass, state), h("span", "watch-memory-count", `${s.seen}/${m.runs}`));
    const href = safeHttpUrl(s.url);
    if (href) {
      const a = h("a", "watch-memory-url", s.url);
      a.href = href;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      li.append(a);
    } else li.append(h("span", "watch-memory-url", s.url));
    li.append(h("span", "watch-memory-when", s.firstTaskId === s.lastTaskId ? `first and last #${s.firstTaskId}` : `first #${s.firstTaskId} · last #${s.lastTaskId}`));
    list.append(li);
  }
  box.append(list);
  if (m.sources.length > 12 || m.truncated) {
    box.append(h("p", "hint", `Showing ${Math.min(12, m.sources.length)} of ${m.distinct}; the summary counts cover all.`));
  }
  return box;
}

async function renderWatches(): Promise<void> {
  const { watches, timeZone } = await api<{ watches: WatchView[]; timeZone: string }>("/v1/watches");
  if (!watches.length) {
    els.watchList.replaceChildren(h("li", "hint", "No watches yet. Add one below."));
    return;
  }
  els.watchList.replaceChildren(
    ...watches.map((w) => {
      const li = h("li", "watch-item");
      const head = h("div", "watch-head");
      head.append(h("strong", "", w.goal));
      const next = w.status === "paused" ? "paused" : `next ${new Date(w.nextAt).toLocaleString()}`;
      const delivery = w.delivery === "telegram" ? "Telegram" : null;
      const meta = [watchCadence(w), next, delivery, w.lastTaskId ? `last #${w.lastTaskId}` : null].filter(Boolean).join(" · ");
      head.append(h("div", "watch-meta", meta));
      if (w.change) head.append(h("div", "watch-change", w.change.summary));
      if (w.lastNote) head.append(h("div", "watch-note", w.lastNote));
      const actions = h("div", "watch-actions");
      let memory: HTMLElement | null = null;
      if (w.lastTaskId) {
        const sources = h("button", "ghost small", "Sources");
        sources.type = "button";
        sources.onclick = async () => {
          if (memory) {
            memory.remove();
            memory = null;
            sources.textContent = "Sources";
            return;
          }
          sources.disabled = true;
          try {
            const m = await api<WatchSourceMemory>(`/v1/watches/${w.id}/sources`);
            memory = watchMemoryNode(m);
            li.insertBefore(memory, actions);
            sources.textContent = "Hide sources";
          } catch (err) {
            setPanelError(els.watchMsg, err);
          } finally {
            sources.disabled = false;
          }
        };
        actions.append(sources);
      }
      if (state.meta?.telegram) {
        const notify = h("button", "ghost small", w.delivery === "telegram" ? "Telegram on" : "Telegram off");
        notify.type = "button";
        notify.onclick = async () => {
          await api(`/v1/watches/${w.id}/delivery`, { delivery: w.delivery === "telegram" ? "none" : "telegram" });
          await renderWatches();
        };
        actions.append(notify);
      }
      const toggle = h("button", "ghost small", w.status === "paused" ? "Resume" : "Pause");
      toggle.type = "button";
      toggle.onclick = async () => {
        await api(`/v1/watches/${w.id}/${w.status === "paused" ? "resume" : "pause"}`, {});
        await renderWatches();
      };
      const del = h("button", "ghost small", "Delete");
      del.type = "button";
      del.onclick = async () => {
        if (!confirm(`Delete watch #${w.id}? Runs already in flight are not cancelled.`)) return;
        await api(`/v1/watches/${w.id}/delete`, {});
        await renderWatches();
      };
      actions.append(toggle, del);
      if (w.lastTaskId) {
        const open = h("button", "ghost small", `Open #${w.lastTaskId}`);
        open.type = "button";
        open.onclick = () => {
          els.watches.close();
          openConversation(w.lastTaskId);
        };
        actions.append(open);
      }
      li.append(head, actions);
      return li;
    }),
  );
  els.watchMsg.textContent = `Times use the host clock (${timeZone}).`;
}

els.watchesBtn.onclick = async () => {
  els.watchMsg.textContent = "";
  els.watchTelegramWrap.hidden = !state.meta?.telegram;
  els.watchTelegram.checked = false;
  els.watches.showModal();
  try {
    await renderWatches();
  } catch (err) {
    setPanelError(els.watchMsg, err);
  }
};
els.watchFormEl.onsubmit = (e) => e.preventDefault();
els.watchClose.onclick = () => els.watches.close();
els.watchCadence.onchange = () => {
  els.watchWeekday.hidden = els.watchCadence.value !== "weekly";
};
els.watchAdd.onclick = async () => {
  const goal = els.watchGoal.value.trim();
  if (!goal) {
    els.watchMsg.textContent = "Write the question you want re-checked.";
    return;
  }
  try {
    const w = await api<Watch>("/v1/watches", {
      goal,
      cadence: els.watchCadence.value,
      at: els.watchAt.value || "09:00",
      weekday: Number(els.watchWeekday.value),
      delivery: els.watchTelegram.checked ? "telegram" : "none",
    });
    els.watchGoal.value = "";
    els.watchTelegram.checked = false;
    els.watchMsg.textContent = `Added: ${watchCadence(w)}.`;
    await renderWatches();
  } catch (err) {
    setPanelError(els.watchMsg, err);
  }
};

// ── saved sources ────────────────────────────────────────────────────────

let libraryFilterTimer: ReturnType<typeof setTimeout> | undefined;
let libraryRenderSeq = 0;
let libraryLookupSeq = 0;

function libraryStatusText(item: SavedSource): string {
  switch (item.status) {
    case "reachable":
      return item.httpStatus !== null ? `reachable ${item.httpStatus}` : "reachable";
    case "unreadable":
      return "reachable · no readable text";
    case "blocked":
      return "blocked by policy";
    case "failed":
      return item.httpStatus !== null ? `failed ${item.httpStatus}` : "failed";
    default:
      return "not checked";
  }
}

function libraryOriginText(item: SavedSource): string {
  const how =
    item.origin === "cited"
      ? "cited in an answer"
      : item.origin === "reported"
        ? "reported fetch (unverified)"
        : item.origin === "observed"
          ? "seen in the source ledger"
          : "saved manually";
  const detail = item.originDetail && item.originDetail.toLowerCase() !== how.toLowerCase() ? item.originDetail : null;
  return [how, item.rootId ? `from #${item.rootId}` : null, detail].filter(Boolean).join(" · ");
}

function libraryProviderLabel(provider: PaperCandidate["provider"]): string {
  return provider === "openalex" ? "OpenAlex" : provider === "crossref" ? "Crossref" : "Direct URL";
}

function libraryInterpretation(parsed: PaperLookupParsed): string {
  switch (parsed.kind) {
    case "doi":
      return `DOI ${parsed.doi}`;
    case "url":
      return "A public URL; no catalog request was made";
    case "title":
      return parsed.author ? `Title search: “${parsed.title}” by ${parsed.author}` : `Title search: “${parsed.title}”`;
    case "author":
      return `Works by ${parsed.author}${parsed.year ? ` in ${parsed.year}` : ""}`;
    default:
      return `Topic search: “${parsed.topic ?? ""}”${parsed.year ? ` (${parsed.year})` : ""}`;
  }
}

function resetLibraryFindButton(): void {
  const scope = state.meta?.you.scope ?? "notify";
  els.librarySearch.disabled = false;
  els.librarySearch.textContent = scope === "full" ? "Find paper" : "Find link";
  els.librarySearch.title =
    scope === "full" ? "Look up a DOI, title, author, topic or URL" : "A pasted URL resolves locally; DOI and text lookup need a full-scope device.";
}

function clearLibraryLookup(): void {
  libraryLookupSeq += 1;
  state.libraryLookup = null;
  els.libraryCandidates.replaceChildren();
  els.libraryInterpret.hidden = true;
  els.libraryInterpret.textContent = "";
}

function libraryCandidateNode(candidate: PaperCandidate, result: PaperLookupResult): HTMLElement {
  const card = h("article", "lib-candidate");
  const head = h("div", "lib-cand-head");
  const href = safeHttpUrl(candidate.url);
  if (href) {
    const a = h("a", "lib-cand-title", candidate.title);
    a.href = href;
    a.target = "_blank";
    a.rel = "noreferrer noopener";
    head.append(a);
  } else head.append(h("span", "lib-cand-title", candidate.title));
  if (result.exact) head.append(h("span", "lib-cand-badge exact", candidate.match === "doi" ? "Exact DOI" : "Direct link"));
  head.append(h("span", "lib-cand-badge", libraryProviderLabel(candidate.provider)));
  if (candidate.savedId) head.append(h("span", "lib-cand-badge saved", "Saved"));
  card.append(head);

  const citation = [
    candidate.authors.length
      ? `${candidate.authors.slice(0, 3).join(", ")}${candidate.authors.length > 3 ? " et al." : ""}`
      : null,
    candidate.year ? String(candidate.year) : null,
    candidate.venue,
  ].filter((x): x is string => !!x);
  if (citation.length) card.append(h("p", "lib-cand-meta", citation.join(" · ")));
  if (candidate.doi) card.append(h("code", "lib-cand-doi", `doi:${candidate.doi}`));

  const actions = h("div", "lib-btns");
  const scope = state.meta?.you.scope ?? "notify";
  if (scope !== "notify" && !candidate.savedId) {
    const save = h("button", "small primary", "Save to library");
    save.type = "button";
    save.onclick = () => void saveCandidate(candidate);
    actions.append(save);
  }
  if (candidate.savedId) actions.append(h("span", "hint", "Already in your library."));
  else if (scope === "notify") actions.append(h("span", "hint", "Read-only device."));
  if (actions.childElementCount) card.append(actions);
  return card;
}

function renderLibraryLookup(result: PaperLookupResult): void {
  state.libraryLookup = result;
  els.libraryInterpret.hidden = false;
  const kind = result.exact
    ? result.parsed.kind === "url"
      ? "direct link"
      : "exact identifier"
    : result.candidates.length === 1
      ? "best match — confirm before saving"
      : "candidate matches — confirm before saving";
  els.libraryInterpret.textContent = `${libraryInterpretation(result.parsed)} · ${kind}`;
  const nodes = result.candidates.map((candidate) => libraryCandidateNode(candidate, result));
  if (result.note) nodes.push(h("p", "hint lib-cand-note", result.note));
  if (!result.candidates.length && !result.note) nodes.push(h("p", "hint lib-cand-note", "No matching paper was found."));
  els.libraryCandidates.replaceChildren(...nodes);
}

async function findLibrary(): Promise<void> {
  const query = els.libraryQ.value.trim();
  if (!query) {
    els.libraryMsg.textContent = "Enter a DOI, title, author, topic or public URL.";
    els.libraryQ.focus();
    return;
  }
  const seq = ++libraryLookupSeq;
  els.librarySearch.disabled = true;
  els.librarySearch.textContent = "Finding…";
  els.libraryMsg.textContent = "Looking up the paper…";
  try {
    const result = await api<PaperLookupResult>("/v1/library/lookup", { query });
    if (seq !== libraryLookupSeq) return;
    renderLibraryLookup(result);
    const allSaved = result.candidates.length > 0 && result.candidates.every((candidate) => candidate.savedId);
    els.libraryMsg.textContent = result.candidates.length
      ? allSaved
        ? "Already in your library."
        : result.exact
          ? "Exact identifier found. Save it to the library."
          : "Confirm this is the paper you meant before saving."
      : result.note ?? "No matching paper was found.";
  } catch (err) {
    if (seq !== libraryLookupSeq) return;
    state.libraryLookup = null;
    els.libraryCandidates.replaceChildren();
    els.libraryInterpret.hidden = true;
    setPanelError(els.libraryMsg, err);
  } finally {
    if (seq === libraryLookupSeq) resetLibraryFindButton();
  }
}

async function saveCandidate(candidate: PaperCandidate): Promise<void> {
  if ((state.meta?.you.scope ?? "notify") === "notify") return;
  els.libraryMsg.textContent = "Saving…";
  try {
    const r = await api<{ item: SavedSource; created: boolean; mergedBy?: "url" | "doi" }>("/v1/library", {
      url: candidate.url,
      ...(candidate.provider === "url" ? {} : { title: candidate.title, metadataSource: candidate.provider }),
      authors: candidate.authors,
      year: candidate.year,
      venue: candidate.venue,
      doi: candidate.doi,
      origin: "manual",
      originDetail: candidate.provider === "url" ? "Saved from a pasted URL" : `Found via ${libraryProviderLabel(candidate.provider)} lookup`,
    });
    if (state.libraryLookup) {
      const current = state.libraryLookup;
      const candidates = current.candidates.map((c) =>
        c.url === candidate.url || (candidate.doi && c.doi === candidate.doi) ? { ...c, savedId: r.item.id } : c,
      );
      renderLibraryLookup({ ...current, candidates });
    }
    await renderLibrary();
    els.libraryMsg.textContent = r.created
      ? `Saved “${r.item.title ?? r.item.url}”.`
      : r.mergedBy === "doi"
        ? `Already saved under the same DOI: “${r.item.title ?? r.item.url}”.`
        : "Already saved; merged the fields.";
  } catch (err) {
    setPanelError(els.libraryMsg, err);
  }
}

function resetLibraryForm(): void {
  state.libraryEditing = null;
  els.libraryUrl.value = "";
  els.libraryTitle.value = "";
  els.libraryNote.value = "";
  els.libraryTagsInput.value = "";
  els.libraryAuthors.value = "";
  els.libraryYear.value = "";
  els.libraryVenue.value = "";
  els.libraryDoi.value = "";
  els.libraryForm.hidden = true;
  els.librarySave.textContent = "Save changes";
  els.libraryCancelEdit.hidden = true;
}

function editLibrary(item: SavedSource): void {
  state.libraryEditing = item.id;
  els.libraryUrl.value = item.url;
  els.libraryTitle.value = item.title ?? "";
  els.libraryNote.value = item.note;
  els.libraryTagsInput.value = item.tags.join(", ");
  els.libraryAuthors.value = (item.authors ?? []).join("; ");
  els.libraryYear.value = item.year ? String(item.year) : "";
  els.libraryVenue.value = item.venue ?? "";
  els.libraryDoi.value = item.doi ?? "";
  els.libraryForm.hidden = false;
  els.librarySave.textContent = "Save changes";
  els.libraryCancelEdit.hidden = false;
  els.libraryTitle.focus();
  els.libraryForm.scrollIntoView({ block: "nearest" });
}

function libraryNode(item: SavedSource): HTMLElement {
  const li = h("li", "lib-item");
  const head = h("div", "lib-head");
  const href = safeHttpUrl(item.url);
  const title = item.title?.trim() || item.url;
  if (href) {
    const a = h("a", "lib-title", title);
    a.href = href;
    a.target = "_blank";
    a.rel = "noreferrer noopener";
    head.append(a);
  } else head.append(h("span", "lib-title", title));
  head.append(h("span", `lib-status ${item.status}`, libraryStatusText(item)));
  li.append(head);

  const citation = [
    item.authors?.length
      ? `${item.authors.slice(0, 3).join(", ")}${item.authors.length > 3 ? " et al." : ""}`
      : null,
    item.year ? String(item.year) : null,
    item.venue,
  ].filter((x): x is string => !!x);
  if (citation.length) li.append(h("p", "lib-cite", citation.join(" · ")));

  const meta = h("div", "lib-meta");
  meta.append(h("span", "lib-host", new URL(item.url).hostname));
  for (const tag of item.tags) {
    const b = h("button", "tag", `#${tag}`);
    b.type = "button";
    b.onclick = () => {
      state.libraryTag = tag;
      void refreshLibrary();
    };
    meta.append(b);
  }
  meta.append(h("span", "lib-prov", libraryOriginText(item)));
  li.append(meta);
  if (item.note) li.append(h("p", "lib-note", item.note));

  const detail = h("div", "lib-detail");
  if (item.doi) detail.append(h("code", "lib-doi", `doi:${item.doi}`));
  detail.append(h("code", "lib-url", item.url));
  if (item.checkedAt) {
    const bits = [
      `checked ${new Date(item.checkedAt).toLocaleString()}`,
      item.httpStatus !== null ? `HTTP ${item.httpStatus}` : null,
      item.contentType,
      item.bytes ? `${k(item.bytes)} B` : null,
    ].filter(Boolean);
    detail.append(h("span", "", bits.join(" · ")));
  }
  const httpError = item.httpStatus !== null ? `HTTP ${item.httpStatus}` : "";
  if (item.checkError && item.checkError !== httpError) detail.append(h("span", "lib-err", item.checkError));
  li.append(detail);

  const scope = state.meta?.you.scope ?? "notify";
  const actions = h("div", "lib-btns");
  if (scope !== "notify") {
    const edit = h("button", "ghost small", "Edit");
    edit.type = "button";
    edit.onclick = () => editLibrary(item);
    const remove = h("button", "ghost small danger", "Remove");
    remove.type = "button";
    remove.onclick = () => void removeLibrary(item);
    actions.append(edit, remove);
  }
  if (scope === "full") {
    const check = h("button", "small", item.status === "unchecked" ? "Check link" : "Check again");
    check.type = "button";
    check.title = "Fetch once with the guarded fetcher; stores the result, not the page.";
    check.onclick = () => void checkSaved(item, check);
    actions.append(check);
  }
  if (actions.childElementCount) li.append(actions);
  return li;
}

async function renderLibrary(): Promise<void> {
  const seq = ++libraryRenderSeq;
  const params = new URLSearchParams();
  const q = els.libraryQ.value.trim();
  if (q) params.set("q", q);
  if (state.libraryTag) params.set("tag", state.libraryTag);
  const view = await api<LibraryView>(`/v1/library?${params.toString()}`);
  if (seq !== libraryRenderSeq) return;
  state.library = view;
  const scope = state.meta?.you.scope ?? "notify";
  els.librarySearch.hidden = scope === "notify";
  els.libraryQ.placeholder =
    scope === "full" ? "DOI, title, author, topic or public URL" : "Paste a public URL, or search saved sources";
  resetLibraryFindButton();
  if (scope === "notify" || !state.libraryEditing) els.libraryForm.hidden = true;

  const chips: HTMLElement[] = [];
  if (state.libraryTag) {
    const clear = h("button", "tag on", `#${state.libraryTag} ✕`);
    clear.type = "button";
    clear.title = "Clear the tag filter";
    clear.onclick = () => {
      state.libraryTag = null;
      void refreshLibrary();
    };
    chips.push(clear);
  }
  for (const t of view.tags) {
    if (t.tag === state.libraryTag) continue;
    const b = h("button", "tag", `#${t.tag} · ${t.count}`);
    b.type = "button";
    b.onclick = () => {
      state.libraryTag = t.tag;
      void refreshLibrary();
    };
    chips.push(b);
  }
  els.libraryTags.replaceChildren(...chips);

  if (view.items.length) {
    const shown = view.items.slice(0, 200);
    els.libraryList.replaceChildren(...shown.map(libraryNode));
    if (view.items.length > shown.length)
      els.libraryList.append(h("li", "lib-empty", `Showing the first ${shown.length} of ${view.items.length} matches. Search or pick a tag to narrow; export carries the whole library.`));
  } else
    els.libraryList.replaceChildren(
      h(
        "li",
        "lib-empty",
        view.total
          ? "No saved sources match this search."
          : "No saved sources yet. Paste a URL or enter a DOI, title, author or topic above and choose Find paper.",
      ),
    );

  const filtered = Boolean(q || state.libraryTag);
  const count = filtered ? `${view.matched} of ${view.total} saved` : `${view.total} saved`;
  els.libraryMsg.textContent = `${count}${view.total >= view.cap ? ` · full at ${view.cap}` : ""}`;
}

async function refreshLibrary(): Promise<void> {
  try {
    await renderLibrary();
  } catch (err) {
    setPanelError(els.libraryMsg, err);
  }
}

async function checkSaved(item: SavedSource, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  button.textContent = "Checking…";
  els.libraryMsg.textContent = "Fetching once with the guarded fetcher. Only the result is stored.";
  try {
    const r = await api<SavedSource>(`/v1/library/${item.id}/check`, {});
    await renderLibrary();
    const httpError = r.httpStatus !== null ? `HTTP ${r.httpStatus}` : "";
    els.libraryMsg.textContent = `${libraryStatusText(r)}${r.checkError && r.checkError !== httpError ? ` · ${r.checkError}` : ""}. Reachability is not support.`;
  } catch (err) {
    setPanelError(els.libraryMsg, err);
    button.disabled = false;
    button.textContent = item.status === "unchecked" ? "Check link" : "Check again";
  }
}

async function removeLibrary(item: SavedSource): Promise<void> {
  if (!window.confirm(`Remove “${item.title ?? item.url}” from the saved library?`)) return;
  try {
    await api(`/v1/library/${item.id}/delete`, {});
    if (state.libraryEditing === item.id) resetLibraryForm();
    await renderLibrary();
    els.libraryMsg.textContent = "Removed from the library.";
  } catch (err) {
    setPanelError(els.libraryMsg, err);
  }
}

async function saveLibraryForm(): Promise<void> {
  if ((state.meta?.you.scope ?? "notify") === "notify" || !state.libraryEditing) return;
  const tags = els.libraryTagsInput.value
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const authors = els.libraryAuthors.value
    .split(";")
    .map((a) => a.trim())
    .filter(Boolean);
  const year = els.libraryYear.value.trim();
  const venue = els.libraryVenue.value.trim();
  const doi = els.libraryDoi.value.trim();
  els.libraryMsg.textContent = "Saving…";
  try {
    await api<SavedSource>(`/v1/library/${state.libraryEditing}/update`, {
      title: els.libraryTitle.value,
      note: els.libraryNote.value,
      tags,
      authors,
      year: year || null,
      venue: venue || null,
      doi: doi || null,
    });
    resetLibraryForm();
    await renderLibrary();
    els.libraryMsg.textContent = "Saved changes.";
  } catch (err) {
    setPanelError(els.libraryMsg, err);
  }
}

async function downloadLibrary(format: "bibtex" | "ris"): Promise<void> {
  try {
    const res = await authFetch(`/v1/library/export?format=${format}`);
    const body = await res.text();
    if (!res.ok) {
      let message = res.statusText;
      try {
        message = (JSON.parse(body) as { error?: string }).error ?? message;
      } catch {}
      throw new Error(message);
    }
    const ext = format === "ris" ? "ris" : "bib";
    const url = URL.createObjectURL(new Blob([body], { type: format === "ris" ? "application/x-research-info-systems" : "application/x-bibtex" }));
    const a = h("a");
    a.href = url;
    a.download = `vicbot-library.${ext}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    els.libraryMsg.textContent = `Exported .${ext}.`;
  } catch (err) {
    setPanelError(els.libraryMsg, err);
  }
}

els.libraryBtn.onclick = () => {
  resetLibraryForm();
  clearLibraryLookup();
  els.libraryQ.value = "";
  state.libraryTag = null;
  els.libraryMsg.textContent = "";
  els.library.showModal();
  void refreshLibrary();
};
els.libraryFormEl.onsubmit = (e) => e.preventDefault();
els.librarySearch.onclick = () => void findLibrary();
els.libraryQ.oninput = () => {
  clearLibraryLookup();
  resetLibraryFindButton();
  els.libraryMsg.textContent = "";
  clearTimeout(libraryFilterTimer);
  libraryFilterTimer = setTimeout(() => void refreshLibrary(), 220);
};
els.libraryQ.onkeydown = (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void findLibrary();
  }
};
els.librarySave.onclick = () => void saveLibraryForm();
els.libraryCancelEdit.onclick = resetLibraryForm;
els.libraryExportBib.onclick = () => void downloadLibrary("bibtex");
els.libraryExportRis.onclick = () => void downloadLibrary("ris");
els.libraryClose.onclick = () => els.library.close();

interface PaperIntakeView {
  item: SavedSource;
  created: boolean;
  alreadySaved: boolean;
  lookupNote: string | null;
  matches: { item: SavedSource; why: string[]; excerpt: string }[];
  notes: { note: { key: string; subject: string; text: string }; why: string[]; excerpt: string; ord: number; chunks: number }[];
  task: Task | null;
  article?: { url: string; title: string | null; excerpt: string; paperUrl: string | null; fetched: boolean; note: string | null } | null;
  paperFound?: boolean;
}

function renderPaperIntake(r: PaperIntakeView): void {
  const nodes: HTMLElement[] = [];
  const head = h("div", "paper-saved");
  head.append(h("strong", "", r.item.title ?? r.item.url));
  head.append(h("div", "hint", `${r.created ? "saved as a new record" : "already saved; existing note kept"} · ${r.item.id} · ${r.item.url}`));
  if (r.article) {
    head.append(h("div", "hint", `WeChat article: ${r.article.url}`));
    if (!r.article.fetched) head.append(h("div", "hint", `Article read: ${r.article.note ?? "could not read the article"}`));
    if (r.paperFound === false) head.append(h("div", "hint", "No paper link found in the article; the article was saved without a briefing."));
  }
  if (r.lookupNote) head.append(h("div", "hint", r.lookupNote));
  nodes.push(head);

  nodes.push(h("h4", "", r.matches.length ? `${r.matches.length} related saved record${r.matches.length === 1 ? "" : "s"}` : "No related saved records"));
  if (r.matches.length) {
    for (const m of r.matches) {
      const row = h("div", "paper-match");
      row.append(h("div", "paper-match-title", m.item.title ?? m.item.url));
      row.append(h("div", "hint", `Why recalled: ${m.why.join("; ")}`));
      if (m.excerpt) row.append(h("blockquote", "paper-excerpt", m.excerpt));
      nodes.push(row);
    }
  } else nodes.push(h("p", "hint", "No saved record shares a title, author, tag, venue or distinctive term with this paper. The library only holds what you saved."));

  if (r.notes.length) {
    nodes.push(h("h4", "", `${r.notes.length} related memory note${r.notes.length === 1 ? "" : "s"}`));
    for (const n of r.notes) {
      const row = h("div", "paper-match");
      const position = n.chunks > 0 ? ` · chunk ${n.ord + 1}/${n.chunks}` : "";
      row.append(h("div", "paper-match-title", `${n.note.key} [${n.note.subject}]${position}`));
      row.append(h("div", "hint", `Why recalled: ${n.why.join("; ")}`));
      row.append(h("blockquote", "paper-excerpt", n.excerpt));
      nodes.push(row);
    }
  }

  if (r.task) {
    const row = h("div", "row paper-task");
    row.append(h("span", "hint", `Briefing ${r.task.id} started.`));
    const open = h("button", "small primary", "Open briefing");
    open.type = "button";
    open.onclick = () => {
      els.paper.close();
      openConversation(rootId(r.task!.id));
    };
    row.append(open);
    nodes.push(row);
  }
  els.paperResult.replaceChildren(...nodes);
}

async function runPaperInbox(brief: boolean): Promise<void> {
  const text = els.paperText.value.trim();
  if (!text) {
    els.paperMsg.textContent = "Paste the forwarded post first.";
    els.paperText.focus();
    return;
  }
  if (els.paperBrief.disabled || els.paperSaveOnly.disabled) return;
  els.paperBrief.disabled = true;
  els.paperSaveOnly.disabled = true;
  els.paperMsg.textContent = brief ? "Saving, recalling related records, and starting a briefing…" : "Saving and recalling related records…";
  els.paperResult.replaceChildren();
  try {
    const r = await api<PaperIntakeView>("/v1/papers", { text, effort: els.paperEffort.value, brief });
    els.paperMsg.textContent = r.created
      ? "Saved as a new record."
      : `Already saved; its existing note was kept. Your post was used for recall${r.task ? " and the briefing" : ""}.`;
    els.paperText.value = "";
    renderPaperIntake(r);
    void refreshLibrary();
  } catch (err) {
    setPanelError(els.paperMsg, err);
  } finally {
    els.paperBrief.disabled = false;
    els.paperSaveOnly.disabled = false;
  }
}

els.paperBtn.onclick = () => {
  els.paperMsg.textContent = "";
  els.paperResult.replaceChildren();
  els.paper.showModal();
  els.paperText.focus();
};
els.paperFormEl.onsubmit = (e) => e.preventDefault();
els.paperClose.onclick = () => els.paper.close();
els.paperBrief.onclick = () => void runPaperInbox(true);
els.paperSaveOnly.onclick = () => void runPaperInbox(false);
els.paperText.onkeydown = (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    void runPaperInbox(true);
  }
};

els.devicesBtn.onclick = async () => {
  els.codeOut.textContent = "";
  els.devices.showModal();
  await renderDevices();
};
els.newCode.onclick = async () => {
  const r = await api<{ code: string; expiresAt: number }>("/v1/devices/code", { scope: els.codeScope.value });
  els.codeOut.textContent = `${r.code} (until ${clock(r.expiresAt)})`;
};

let profileEdited = false;
els.profileText.oninput = () => {
  profileEdited = true;
};
els.profileBtn.onclick = async () => {
  profileEdited = false;
  els.profileMsg.textContent = "";
  els.profileText.value = "";
  els.profile.showModal();
  try {
    const loaded = (await api<{ text: string }>("/v1/profile")).text;
    // The fetch can land after the person starts typing. Never replace their draft with the
    // version that was already on disk when they opened the dialog.
    if (!profileEdited) els.profileText.value = loaded;
  } catch (err) {
    els.profileMsg.textContent = (err as Error).message;
  }
};
els.profileSave.onclick = async () => {
  try {
    await send({ type: "profile", text: els.profileText.value });
    els.profileMsg.textContent = "Saved. New runs get it.";
  } catch (err) {
    els.profileMsg.textContent = (err as Error).message;
  }
};

// ── appearance ───────────────────────────────────────────────────────────

type Backdrop = "aurora" | "nebula" | "tide" | "graphite" | "plain" | "custom";
interface Appearance {
  backdrop: Backdrop;
  dim: number;
  blur: number;
  image: string | null;
}

const APPEARANCE_KEY = "vicbot.appearance";
const MAX_IMAGE_EDGE = 2200;
const MAX_IMAGE_FILE = 15_000_000;
const MAX_IMAGE_DATA = 3_800_000;
const BACKDROPS: { id: Exclude<Backdrop, "custom">; name: string; hint: string }[] = [
  { id: "aurora", name: "Aurora", hint: "Soft lime and teal light" },
  { id: "nebula", name: "Nebula", hint: "Violet and rose haze" },
  { id: "tide", name: "Tide", hint: "A cool sea-glass current" },
  { id: "graphite", name: "Graphite", hint: "A quiet technical grid" },
  { id: "plain", name: "Plain", hint: "Just the interface" },
];

function appearanceNumber(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;
}

function loadAppearance(): Appearance {
  const fallback: Appearance = { backdrop: "aurora", dim: 55, blur: 0, image: null };
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Appearance> | null;
    if (!parsed || typeof parsed !== "object") return fallback;
    const prefix = "data:image/";
    let image: string | null = null;
    if (typeof parsed.image === "string" && parsed.image.length <= MAX_IMAGE_DATA && parsed.image.startsWith(prefix)) {
      const comma = parsed.image.indexOf(",");
      const head = comma > 0 ? parsed.image.slice(0, comma) : "";
      const body = comma > 0 ? parsed.image.slice(comma + 1) : "";
      if (/^data:image\/(?:png|jpeg|webp|gif|avif);base64$/i.test(head) && body && /^[a-z0-9+/=]+$/i.test(body)) image = parsed.image;
    }
    const id = parsed.backdrop;
    const backdrop: Backdrop = id === "custom" && image ? "custom" : BACKDROPS.some((b) => b.id === id) ? (id as Backdrop) : "aurora";
    return { backdrop, dim: appearanceNumber(parsed.dim, 0, 90, 55), blur: appearanceNumber(parsed.blur, 0, 24, 0), image };
  } catch {
    return fallback;
  }
}

let appearance = loadAppearance();

function applyAppearance(): void {
  const root = document.documentElement;
  root.dataset.backdrop = appearance.backdrop;
  root.style.setProperty("--backdrop-dim", String(appearance.dim / 100));
  root.style.setProperty("--backdrop-blur", `${appearance.blur}px`);
  root.style.setProperty("--custom-bg-image", appearance.image ? `url("${appearance.image}")` : "none");
}

function persistAppearance(): boolean {
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance));
    return true;
  } catch {
    return false;
  }
}

function appearanceSwatch(id: Backdrop): HTMLElement {
  const sw = h("span", `backdrop-swatch swatch-${id}`);
  if (id === "custom" && appearance.image) sw.style.backgroundImage = `url("${appearance.image}")`;
  return sw;
}

function backdropOption(id: Backdrop, name: string, hint: string): HTMLElement {
  const selected = appearance.backdrop === id;
  const b = h("button", `backdrop-option${selected ? " on" : ""}`) as HTMLButtonElement;
  b.type = "button";
  b.setAttribute("role", "radio");
  b.setAttribute("aria-checked", String(selected));
  b.append(appearanceSwatch(id), h("span", "backdrop-name", name), h("span", "backdrop-hint", hint));
  b.onclick = () => chooseBackdrop(id);
  return b;
}

function syncAppearance(): void {
  const options = BACKDROPS.map((b) => backdropOption(b.id, b.name, b.hint));
  if (appearance.image) options.push(backdropOption("custom", "Your image", "Stored on this device"));
  els.appearancePresets.replaceChildren(...options);
  els.appearanceDim.value = String(appearance.dim);
  els.appearanceDimOut.textContent = `${appearance.dim}%`;
  els.appearanceBlur.value = String(appearance.blur);
  els.appearanceBlurOut.textContent = `${appearance.blur} px`;
  els.appearanceRemove.hidden = !appearance.image;
  els.appearanceImageNote.textContent = appearance.image
    ? "Your image is stored only in this browser."
    : "PNG, JPEG, WebP, GIF or AVIF. Resized to at most 2200 px on the long edge.";
}

function chooseBackdrop(id: Backdrop): void {
  appearance = { ...appearance, backdrop: id };
  applyAppearance();
  const saved = persistAppearance();
  syncAppearance();
  els.appearanceMsg.textContent = saved ? "" : "This browser could not save the choice; it applies to this tab only.";
}

function readAppearanceRanges(commit: boolean): void {
  appearance = {
    ...appearance,
    dim: appearanceNumber(els.appearanceDim.value, 0, 90, 55),
    blur: appearanceNumber(els.appearanceBlur.value, 0, 24, 0),
  };
  applyAppearance();
  els.appearanceDimOut.textContent = `${appearance.dim}%`;
  els.appearanceBlurOut.textContent = `${appearance.blur} px`;
  if (commit) els.appearanceMsg.textContent = persistAppearance() ? "" : "This browser could not save the choice; it applies to this tab only.";
}

async function readBackdropImage(file: File): Promise<string> {
  if (!/^image\/(?:png|jpeg|webp|gif|avif)$/i.test(file.type)) throw new Error("Choose a PNG, JPEG, WebP, GIF or AVIF image.");
  if (file.size > MAX_IMAGE_FILE) throw new Error("That image is larger than 15 MB. Choose a smaller one.");
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser cannot prepare images.");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const quality of [0.84, 0.72, 0.6, 0.5]) {
      const data = canvas.toDataURL("image/jpeg", quality);
      if (data.length <= MAX_IMAGE_DATA) return data;
    }
    throw new Error("That image is too detailed to store locally. Choose a smaller or simpler image.");
  } finally {
    bitmap.close();
  }
}

els.appearanceBtn.onclick = () => {
  els.appearanceMsg.textContent = "";
  syncAppearance();
  els.appearance.showModal();
};
els.appearanceClose.onclick = () => els.appearance.close();
els.appearanceDim.oninput = () => readAppearanceRanges(false);
els.appearanceDim.onchange = () => readAppearanceRanges(true);
els.appearanceBlur.oninput = () => readAppearanceRanges(false);
els.appearanceBlur.onchange = () => readAppearanceRanges(true);
els.appearanceRemove.onclick = () => {
  appearance = { ...appearance, image: null, backdrop: appearance.backdrop === "custom" ? "aurora" : appearance.backdrop };
  applyAppearance();
  persistAppearance();
  syncAppearance();
  els.appearanceMsg.textContent = "Custom image removed.";
};
els.appearanceReset.onclick = () => {
  if (appearance.image && !window.confirm("Reset the appearance and remove the custom image from this browser?")) return;
  appearance = { backdrop: "aurora", dim: 55, blur: 0, image: null };
  applyAppearance();
  persistAppearance();
  syncAppearance();
  els.appearanceMsg.textContent = "Appearance reset.";
};
els.appearanceFile.onchange = () => {
  const file = els.appearanceFile.files?.[0];
  if (!file) return;
  els.appearanceMsg.textContent = "Preparing image…";
  void readBackdropImage(file)
    .then((image) => {
      appearance = { ...appearance, backdrop: "custom", image };
      applyAppearance();
      const saved = persistAppearance();
      syncAppearance();
      els.appearanceMsg.textContent = saved ? "Background set. It is stored only in this browser." : "The image is applied for this tab, but browser storage is full; it will not survive a reload.";
    })
    .catch((err) => {
      els.appearanceMsg.textContent = (err as Error).message;
    })
    .finally(() => {
      els.appearanceFile.value = "";
    });
};
applyAppearance();

// ── wiring ───────────────────────────────────────────────────────────────

els.form.onsubmit = (e) => {
  e.preventDefault();
  void submit();
};
els.input.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submit();
  }
  if (e.key === "Escape" && state.quote) setQuote(null);
  else if (e.key === "Escape" && !atHome()) openConversation(null);
};
els.input.oninput = () => {
  preview();
  scheduleDraftSave();
};
els.targetClear.onclick = startFresh;
els.quoteClear.onclick = () => setQuote(null);
els.headDetails.onclick = () => state.view && select(state.view);
seg(els.routeSeg, "route", (v) => ((state.route = v as Route | ""), preview(), scheduleDraftSave()));
seg(els.effortSeg, "effort", (v) => ((state.effort = v as Effort | ""), preview(), scheduleDraftSave()));
els.filters.onclick = (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b) return;
  state.filter = b.dataset.filter as typeof state.filter;
  for (const x of els.filters.querySelectorAll("button")) x.classList.toggle("on", x === b);
  renderList();
};
els.tabs.onclick = (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b?.dataset.tab) return;
  state.tab = b.dataset.tab;
  renderTabs();
  renderPane();
};
els.rawToggle.onclick = () => {
  state.raw = !state.raw;
  if (!state.raw && !TEAM_TABS.includes(state.tab)) state.tab = "discussion";
  renderTabs();
  renderPane();
};
els.dClose.onclick = () => select(null);
els.dMessage.onclick = () => {
  const d = state.detail;
  if (!d) return;
  // At <=980px the detail covers the host (and the composer). Switch back to the conversation.
  if (window.matchMedia("(max-width: 980px)").matches) void select(null);
  setTarget(d.task.id);
};
async function stopTask(t: Task): Promise<void> {
  const running = t.status === "working" || t.status === "verifying" || t.status === "queued";
  const msg = running ? `Stop #${t.id}? Its current run is killed and the task is cancelled.` : `Cancel #${t.id}? It will not continue; the record is kept.`;
  if (!confirm(msg)) return;
  try {
    await send({ type: "cancel", taskId: t.id });
  } catch (err) {
    toast((err as Error).message);
  }
}
els.dStop.onclick = () => state.detail && stopTask(state.detail.task);
els.dBrowser.onclick = async () => {
  const d = state.detail;
  if (!d) return;
  if (state.meta?.capabilities?.browser?.enabled === false) {
    toast("Browser use is disabled on this daemon.");
    return;
  }
  const on = d.task.meta.browser === "1";
  try {
    const r = await api<{ task: Task }>(`/v1/tasks/${d.task.id}/browser`, { enabled: !on });
    d.task = r.task;
    state.tasks.set(r.task.id, r.task);
    renderDetail();
    renderListSoon();
    toast(`Browser ${!on ? "enabled" : "disabled"} for #${r.task.id}${!on ? "; it starts on the next run" : ""}.`);
  } catch (err) {
    toast((err as Error).message);
  }
};
els.dTrust.onclick = async () => {
  const t = state.detail?.task;
  if (!t) return;
  const next = t.trust === "read" ? "workspace" : "full";
  if (next === "full" && state.meta?.you.scope !== "full") {
    toast("Full trust can only be granted from a full-scope device.");
    return;
  }
  const warn = next === "full" ? "\n\nFull trust removes the sandbox: the agent can change anything your account can." : "";
  const when = ["working", "verifying"].includes(t.status) ? "\n\nThe current run keeps its trust; the new trust applies from the next run." : "";
  if (!confirm(`Raise #${t.id} from ${t.trust} to ${next} trust?${warn}${when}`)) return;
  try {
    await send({ type: "trust", taskId: t.id, trust: next });
  } catch (err) {
    toast((err as Error).message);
  }
};
setInterval(renderListSoon, 30_000);
setInterval(() => {
  if (document.visibilityState === "visible") void refreshMeta();
}, 60_000);
addEventListener("focus", () => void refreshMeta());
let metaSeq = 0;
/** The newest meta request wins; an older response that resolves later is discarded. */
async function loadMeta(): Promise<Meta | null> {
  const seq = ++metaSeq;
  try {
    const meta = await api<Meta>("/v1/meta");
    return seq === metaSeq ? meta : null;
  } catch {
    return null;
  }
}
async function refreshMeta(): Promise<void> {
  if (!state.meta) return;
  const meta = await loadMeta();
  if (!meta) return;
  state.meta = meta;
  renderHarnesses();
}
setInterval(() => {
  for (const a of activity.values()) if (!FINAL.includes(state.tasks.get(a.taskId)?.status ?? "done")) renderActivity(a);
}, 1000);

async function boot(): Promise<void> {
  try {
    const [meta, tasks, thread, cards] = await Promise.all([api<Meta>("/v1/meta"), api<Task[]>("/v1/tasks"), api<ThreadRow[]>("/v1/thread"), api<Card[]>("/v1/cards")]);
    state.meta = meta;
    for (const t of tasks) state.tasks.set(t.id, t);
    for (const c of cards) state.cards.set(c.id, c);
    state.rows.clear();
    activity.clear();
    for (const row of thread) {
      state.rows.set(row.id, row);
      state.lastThread = Math.max(state.lastThread, row.id);
      const conv = convOf(row);
      if (conv) state.touched.set(conv, Math.max(state.touched.get(conv) ?? 0, row.ts));
    }
    renderHarnesses();
    if (meta.capabilities?.decisions) void loadDecisionsNow();
    loadDrafts(meta.you.device);
    const params = new URLSearchParams(location.search);
    const linkedTask = /^#(t[0-9a-f]{10})$/.exec(location.hash)?.[1] ?? params.get("task");
    const conv = params.get("c") ?? (linkedTask ? rootId(linkedTask) : null);
    const known = conv && state.tasks.has(conv) ? conv : null;
    if (conv && !known && drafts.has(`task:${conv}`)) draftNotices.push("The conversation for a saved draft is no longer available; that draft was not restored.");
    openConversation(known, { fresh: !conv && !linkedTask && params.get("new") === "1" });
    for (const notice of draftNotices.splice(0)) toast(notice);
    connect();
    if (linkedTask) await select(linkedTask);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return;
    if (unreachable(err)) {
      setReachable(false);
      toast("VicBot is unreachable. The app shell may be cached, conversations are not available offline, and ordinary messages can wait in the outbox.");
    } else toast((err as Error).message);
  }
}

// ── domain packs ─────────────────────────────────────────────────────────

function marketBadge(text: string, tone = ""): HTMLElement {
  return h("span", `market-badge ${tone}`.trim(), text);
}

function marketSkillNode(skill: MarketPack["skills"][number]): HTMLElement {
  const box = h("details", "market-skill");
  box.append(h("summary", "", `${skill.name} · ${skill.id}`));
  box.append(h("p", "market-when", `When: ${skill.when}`));
  const steps = h("ol", "market-steps");
  for (const step of skill.steps) steps.append(h("li", "", step));
  box.append(steps);
  if (skill.guardrails.length) {
    const guard = h("div", "market-guard");
    guard.append(h("b", "", "Guardrails"));
    const ul = h("ul");
    for (const g of skill.guardrails) ul.append(h("li", "", g));
    guard.append(ul);
    box.append(guard);
  }
  return box;
}

function marketDetails(pack: MarketPack): HTMLElement {
  const box = h("details", "market-details");
  box.append(h("summary", "", `What is inside ${pack.name}`));
  const persona = h("div", "market-persona");
  persona.append(h("b", "", `Works as a ${pack.persona.title}`));
  const guidelines = h("ul");
  for (const g of pack.persona.guidance) guidelines.append(h("li", "", g));
  persona.append(guidelines);
  box.append(persona);
  if (pack.skills.length) {
    box.append(h("h5", "", "Skills"));
    for (const skill of pack.skills) box.append(marketSkillNode(skill));
  }
  if (pack.sources.length) {
    box.append(h("h5", "", "Reading (not evidence)"));
    const ul = h("ul", "market-sources");
    for (const src of pack.sources) {
      const li = h("li");
      const href = safeHttpUrl(src.url);
      if (href) {
        const a = h("a", "", src.title);
        a.href = href;
        a.target = "_blank";
        a.rel = "noreferrer noopener";
        li.append(a);
      } else li.append(h("span", "", src.title));
      li.append(h("span", "market-why", ` — ${src.why}`));
      ul.append(li);
    }
    box.append(ul);
  }
  if (pack.tools.length) {
    box.append(h("h5", "", "Tooling"));
    const ul = h("ul", "market-tools");
    for (const tool of pack.tools) {
      const li = h("li");
      const href = tool.url ? safeHttpUrl(tool.url) : null;
      if (href) {
        const a = h("a", "", tool.name);
        a.href = href;
        a.target = "_blank";
        a.rel = "noreferrer noopener";
        li.append(a);
      } else li.append(h("span", "", tool.name));
      li.append(h("span", "market-why", ` (${tool.kind}) — ${tool.note}`));
      ul.append(li);
    }
    box.append(ul);
  }
  if (pack.cautions.length) {
    box.append(h("h5", "", "Cautions"));
    const ul = h("ul", "market-cautions");
    for (const c of pack.cautions) ul.append(h("li", "", c));
    box.append(ul);
  }
  return box;
}

function marketNode(entry: MarketEntry): HTMLElement {
  const li = h("li", "market-item");
  const head = h("div", "market-head");
  head.append(h("h4", "", entry.pack.name));
  head.append(marketBadge(`${entry.pack.id} v${entry.installed?.pack.version ?? entry.pack.version}`));
  head.append(marketBadge(entry.origin, "origin"));
  if (entry.installed) head.append(marketBadge(entry.installed.enabled ? "enabled" : "disabled", entry.installed.enabled ? "ok" : ""));
  else head.append(marketBadge("not installed", "quiet"));
  if (entry.updateAvailable) head.append(marketBadge(`update to v${entry.pack.version}`, "warm"));
  if (!entry.availableInCatalog) head.append(marketBadge("no longer in catalog", "warm"));
  li.append(head);

  const meta = h("div", "market-meta");
  meta.append(h("span", "", entry.pack.discipline));
  meta.append(h("span", "", `${entry.pack.skills.length} skills`));
  meta.append(h("span", "", `${entry.pack.sources.length} reading links`));
  meta.append(h("span", "market-src", entry.source));
  li.append(meta);
  li.append(h("p", "market-summary", entry.pack.summary));

  const tags = h("div", "market-tags");
  for (const tag of entry.pack.tags.slice(0, 12)) {
    const b = h("button", "tag", tag);
    b.type = "button";
    b.onclick = () => {
      els.marketQ.value = tag;
      state.marketDiscipline = null;
      void refreshMarket();
    };
    tags.append(b);
  }
  li.append(tags);

  const skills = h("div", "market-skills");
  for (const skill of entry.pack.skills) skills.append(h("span", "market-skill-chip", skill.name));
  li.append(skills);

  li.append(marketDetails(entry.pack));

  const scope = state.meta?.you.scope ?? "notify";
  if (scope !== "notify") {
    const actions = h("div", "market-actions");
    if (!entry.installed && entry.availableInCatalog) {
      const install = h("button", "small primary", "Install");
      install.type = "button";
      install.onclick = () => void installMarket(entry, install);
      actions.append(install);
    }
    if (entry.installed) {
      if (entry.updateAvailable) {
        const update = h("button", "small", `Update to v${entry.pack.version}`);
        update.type = "button";
        update.onclick = () => void installMarket(entry, update);
        actions.append(update);
      }
      const toggle = h("button", "small ghost", entry.installed.enabled ? "Disable" : "Enable");
      toggle.type = "button";
      toggle.onclick = () => void toggleMarket(entry, toggle);
      actions.append(toggle);
      const remove = h("button", "small ghost danger", "Remove");
      remove.type = "button";
      remove.onclick = () => void removeMarket(entry);
      actions.append(remove);
    }
    if (actions.childElementCount) li.append(actions);
  }
  return li;
}

let marketRenderSeq = 0;
async function renderMarket(): Promise<void> {
  const seq = ++marketRenderSeq;
  const params = new URLSearchParams();
  const q = els.marketQ.value.trim();
  if (q) params.set("q", q);
  if (state.marketDiscipline) params.set("discipline", state.marketDiscipline);
  const view = await api<MarketView>(`/v1/market?${params.toString()}`);
  if (seq !== marketRenderSeq) return;
  state.market = view;

  const chips: HTMLElement[] = [];
  const all = h("button", `tag${state.marketDiscipline ? "" : " on"}`, `All · ${view.disciplines.reduce((n, d) => n + d.count, 0)}`);
  all.type = "button";
  all.onclick = () => {
    state.marketDiscipline = null;
    void refreshMarket();
  };
  chips.push(all);
  for (const d of view.disciplines) {
    const b = h("button", `tag${state.marketDiscipline === d.discipline ? " on" : ""}`, `${d.discipline} · ${d.count}`);
    b.type = "button";
    b.onclick = () => {
      state.marketDiscipline = state.marketDiscipline === d.discipline ? null : d.discipline;
      void refreshMarket();
    };
    chips.push(b);
  }
  els.marketDisciplines.replaceChildren(...chips);

  if (view.packs.length) els.marketList.replaceChildren(...view.packs.map(marketNode));
  else els.marketList.replaceChildren(h("li", "market-empty", "No packs match this search. Try a field, method or tool name."));
  if (view.problems.length) {
    for (const p of view.problems) els.marketList.append(h("li", "market-problem", `${p.source}: ${p.problem}`));
  }

  const scope = state.meta?.you.scope ?? "notify";
  const readOnly = scope === "notify" ? " · read-only on this device" : "";
  els.marketMsg.textContent = `${view.installed} installed · ${view.enabled} enabled · ${view.packs.length} shown${readOnly}`;
  if (els.marketBtn) els.marketBtn.title = `${view.installed} installed · ${view.enabled} enabled`;
}

async function refreshMarket(): Promise<void> {
  try {
    await renderMarket();
  } catch (err) {
    setPanelError(els.marketMsg, err);
  }
}

async function installMarket(entry: MarketEntry, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  button.textContent = "Installing…";
  try {
    const r = await api<{ install: { enabled: boolean } }>(`/v1/market/${encodeURIComponent(entry.pack.id)}/install`, {});
    await renderMarket();
    preview();
    refreshTeam();
    els.marketMsg.textContent = r.install.enabled
      ? `Installed ${entry.pack.name} v${entry.pack.version}. New conversations that match it will use its persona and skills; existing conversations keep the packs they started with.`
      : `Installed ${entry.pack.name} v${entry.pack.version}, but it stays disabled, so no conversation will use it. Enable it to match new conversations.`;
  } catch (err) {
    setPanelError(els.marketMsg, err);
    button.disabled = false;
  }
}

async function toggleMarket(entry: MarketEntry, button: HTMLButtonElement): Promise<void> {
  if (!entry.installed) return;
  button.disabled = true;
  try {
    await api(`/v1/market/${encodeURIComponent(entry.pack.id)}/enable`, { enabled: !entry.installed.enabled });
    await renderMarket();
    preview();
    refreshTeam();
    els.marketMsg.textContent = `${entry.pack.name} is now ${entry.installed.enabled ? "disabled" : "enabled"}.`;
  } catch (err) {
    setPanelError(els.marketMsg, err);
    button.disabled = false;
  }
}

async function removeMarket(entry: MarketEntry): Promise<void> {
  if (!window.confirm(`Remove the “${entry.pack.name}” pack? Conversations that pinned it will stop receiving its guidance.`)) return;
  try {
    await api(`/v1/market/${encodeURIComponent(entry.pack.id)}/remove`, {});
    await renderMarket();
    preview();
    refreshTeam();
    els.marketMsg.textContent = `Removed ${entry.pack.name}.`;
  } catch (err) {
    setPanelError(els.marketMsg, err);
  }
}

els.marketBtn.onclick = () => {
  els.marketMsg.textContent = "";
  els.market.showModal();
  void refreshMarket();
};
els.marketSearch.onclick = () => void refreshMarket();
els.marketQ.onkeydown = (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void refreshMarket();
  }
};

// ── installable app ──────────────────────────────────────────────────────

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let installPrompt: InstallPrompt | null = null;

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event as InstallPrompt;
  els.installBtn.hidden = false;
});

window.addEventListener("appinstalled", () => {
  installPrompt = null;
  els.installBtn.hidden = true;
  toast("Installed. VicBot can open in its own window.");
});

els.installBtn.onclick = async () => {
  const prompt = installPrompt;
  if (!prompt) return;
  installPrompt = null;
  els.installBtn.hidden = true;
  try {
    await prompt.prompt();
    await prompt.userChoice;
  } catch {
    // The browser withdrew the prompt; the install menu still works.
  }
};

if (window.matchMedia("(display-mode: standalone)").matches) els.installBtn.hidden = true;

window.addEventListener("offline", () => setReachable(false));
window.addEventListener("online", () => void recheckConnection());

/** Shell caching is an enhancement: unsupported, insecure or failed installs leave the app working. */
async function registerShell(): Promise<void> {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  } catch (err) {
    console.warn("service worker registration failed", err);
  }
}

els.cwd.oninput = scheduleDraftSave;
els.browser.onchange = scheduleDraftSave;
els.snapshot.onchange = scheduleDraftSave;

const navBtn = $<HTMLButtonElement>("nav-btn");
const narrow = window.matchMedia("(max-width: 980px)");
function setNav(open: boolean): void {
  document.body.classList.toggle("nav-open", open);
  navBtn.setAttribute("aria-expanded", String(open));
}
navBtn.onclick = () => setNav(!document.body.classList.contains("nav-open"));
$("scrim").onclick = () => setNav(false);
els.list.addEventListener("click", (e) => {
  if (narrow.matches && (e.target as HTMLElement).closest("li:not(.empty)")) setNav(false);
});
$("tools").addEventListener("click", (e) => {
  if (narrow.matches && (e.target as HTMLElement).closest("button")) setNav(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.body.classList.contains("nav-open")) setNav(false);
});
narrow.addEventListener("change", () => setNav(false));
if (!/Mac|iPhone|iPad/.test(navigator.platform)) els.searchBtn.querySelector("kbd")?.replaceChildren("Ctrl K");

window.addEventListener("pagehide", saveDraftNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveDraftNow();
});

void initOutbox();
void registerShell();
void boot();

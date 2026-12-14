import { stepOf, type Step } from "../src/progress";
import { firstSentence, type Digest } from "../src/digest";
import { ExpandedRows, longView, type LongView } from "./longview";
import { capSummary } from "../src/usage-format";
import { copyToClipboard, inline, linkifyText, markdown } from "./markdown";
import { conversationName } from "../src/conversation-name";
import { applyStaticI18n, getLang, isDevMode, onUiPrefsChange, routeLabel, statusLabel, t, timeBucketKey } from "./i18n";
import { initKg, keywordOffer } from "./kg";
import { initUsage, usageWarnings } from "./usage";
import {
  applyEditionAttr,
  collectProjects,
  getActiveProject,
  getEdition,
  getSavedProjects,
  isWorkEdition,
  isWorkTask,
  normalizeDirPath,
  onEditionChange,
  projectLabel,
  setActiveProject,
  setEdition,
  taskMatchesEdition,
  type Edition,
} from "./edition";
import { boardProblem, linkReadingGoal, liveTotals, normalizeTeam, sourceState, type LiveUsage } from "./board-model";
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
import { initAppearance } from "./appearance";
import { initDecisions } from "./decisions";
import { initFeedback } from "./feedback";
import { initShell } from "./shell";
import { initGestures } from "./gestures";
import { clientReleaseAsset, hostInstallAsset, releaseNoteLines, type UpdateAsset } from "./update-asset";
import { initLibrary, openLibrarySource } from "./library";
import { initMarket } from "./market";
import { initMobileShare, type SharedItem } from "./mobile-share";
import { initMobileConnect } from "./mobile-connect";
import { relayStream } from "./relay-stream";
import { connectionBase, RELAY_PATH } from "../src/connection";
import { panelDialog } from "./panel";
import { initPanelResize } from "./panel-resize";
import { initSettings, type EngineView, type SettingsUi } from "./settings";
import { onPluginsChange, pluginOn, setPluginStates } from "./plugins";
import { initSystem } from "./system";
import { initThreadIndex } from "./thread-index";
import { initWatches } from "./watches";
import { initAlarms } from "./alarms";
import { workState } from "./work-state";
import type { Board, Team } from "../src/engine/team";
import type { Attachment, AttachmentListView, AttachmentRef, AttachmentSearchView, AttachmentsView, BusMessage, Card, Check, CheckResult, CitationView, LedgerRow, PairingOffer, ClaimRef, DecisionItem, DecisionView, Device, Effort, FrameReason, LibraryView, MarketEntry, MarketPack, MarketView, Note, PaperCandidate, PaperLookupParsed, PaperLookupResult, Quote, RelatedConversationView, Route, Run, SavedSource, SearchSnippetPart, SearchView, Session, SourceRef, SourcesView, StoredEvent, SystemLogView, SystemView, HandoffSheet, Task, TaskPause, ThreadContextView, ThreadPageView, ThreadRow, UpdateHostView, UpdateInstallState, UsageView, VEvent, Watch, WatchSourceMemory, WatchView } from "../src/types";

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
  ledger: LedgerRow[];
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
  harness?: EngineView[];
  harnesses?: EngineView[];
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
    integrations?: boolean;
    watches?: boolean;
    sources?: boolean;
    citations?: boolean;
    papers?: boolean;
    snapshots?: { enabled: boolean };
    browser?: { enabled: boolean; maxSessions: number; sessions: number };
    transcription?: { enabled: boolean; maxBytes: number; model: string | null };
  };
  /** Optional plugins already installed on this daemon; the market is the only pre-install entry. */
  plugins?: { wechat?: boolean; alarms?: boolean; mail?: boolean; libraryImport?: boolean };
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
  editionSeg: $("edition-seg"),
  workProjects: $("work-projects"),
  workProjectList: $<HTMLUListElement>("work-project-list"),
  navList: $<HTMLUListElement>("nav-list"),
  brandHome: $<HTMLButtonElement>("brand-home"),
  workBar: $("work-bar"),
  workBarActive: $("work-bar-active"),
  workBarName: $("work-bar-name"),
  workBarPath: $("work-bar-path"),
  workBarSwitch: $<HTMLButtonElement>("work-bar-switch"),
  workBarEmpty: $<HTMLFormElement>("work-bar-empty"),
  workBarNeedTitle: $("work-bar-need-title"),
  workBarNeedHint: $("work-bar-need-hint"),
  workBarInput: $<HTMLInputElement>("work-bar-input"),
  list: $<HTMLUListElement>("task-list"),
  filters: $("filters"),
  conn: $("conn"),
  thread: $<HTMLOListElement>("thread"),
  form: $<HTMLFormElement>("composer"),
  input: $<HTMLTextAreaElement>("input"),
  target: $("target"),
  targetClear: $<HTMLButtonElement>("target-clear"),
  interruptWrap: $("interrupt-wrap"),
  interrupt: $<HTMLInputElement>("interrupt"),
  related: $("related"),
  relatedLead: $("related-lead"),
  relatedHint: $("related-hint"),
  relatedOptions: $("related-options"),
  relatedDismiss: $<HTMLButtonElement>("related-dismiss"),
  routeSeg: $("route-seg"),
  effortSeg: $("effort-seg"),
  browserWrap: $("browser-wrap"),
  browser: $<HTMLInputElement>("browser"),
  browserWindowWrap: $("browser-window-wrap"),
  browserWindow: $<HTMLInputElement>("browser-window"),
  snapshotWrap: $("snapshot-wrap"),
  snapshot: $<HTMLInputElement>("snapshot"),
  guess: $("guess"),
  cwd: $<HTMLInputElement>("cwd"),
  send: $<HTMLButtonElement>("send"),
  terminate: $<HTMLButtonElement>("terminate"),
  terminateLabel: $("terminate-label"),
  detail: $("detail"),
  dDot: $("d-dot"),
  dTitle: $("d-title"),
  dMeta: $("d-meta"),
  dBanners: $("d-banners"),
  dCards: $("d-cards"),
  dClose: $<HTMLButtonElement>("d-close"),
  dMessage: $<HTMLButtonElement>("d-message"),
  dHandoff: $<HTMLButtonElement>("d-handoff"),
  dTrust: $<HTMLButtonElement>("d-trust"),
  dBrowser: $<HTMLButtonElement>("d-browser"),
  dStop: $<HTMLButtonElement>("d-stop"),
  dTerminate: $<HTMLButtonElement>("d-terminate"),
  handoff: $<HTMLDialogElement>("handoff"),
  handoffMd: $("handoff-md"),
  handoffCopy: $<HTMLButtonElement>("handoff-copy"),
  handoffDownload: $<HTMLButtonElement>("handoff-download"),
  handoffClose: $<HTMLButtonElement>("handoff-close"),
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
  updateBanner: $("update-banner"),
  updateBannerText: $("update-banner-text"),
  updateBannerNotes: $("update-banner-notes"),
  updateApplyBtn: $<HTMLButtonElement>("update-apply-btn"),
  updateDownloadLink: $<HTMLAnchorElement>("update-download-link"),
  updateLaterBtn: $<HTMLButtonElement>("update-later-btn"),
  updateCheckBtn: $<HTMLButtonElement>("update-check-btn"),
  updateCheckNote: $("update-check-note"),
  devices: $<HTMLDialogElement>("devices"),
  deviceList: $<HTMLUListElement>("device-list"),
  codeScope: $<HTMLSelectElement>("code-scope"),
  newCode: $<HTMLButtonElement>("new-code"),
  codeOut: $("code-out"),
  pairOffer: $("pair-offer"),
  pairQr: $<HTMLImageElement>("pair-qr"),
  pairUrl: $("pair-url"),
  pairAddresses: $<HTMLUListElement>("pair-addresses"),
  pairWarning: $("pair-warning"),
  pairCopyLink: $<HTMLButtonElement>("pair-copy-link"),
  watchesBtn: $<HTMLButtonElement>("watches-btn"),
  alarmsBtn: $<HTMLButtonElement>("alarms-btn"),
  marketBtn: $<HTMLButtonElement>("market-btn"),
  marketEl: $("settings-market"),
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
  paper: $<HTMLDialogElement>("paper"),
  paperFormEl: $<HTMLFormElement>("paper-form-el"),
  paperText: $<HTMLTextAreaElement>("paper-text"),
  paperEffort: $<HTMLSelectElement>("paper-effort"),
  paperRead: $<HTMLInputElement>("paper-read"),
  paperBrief: $<HTMLButtonElement>("paper-brief"),
  paperSaveOnly: $<HTMLButtonElement>("paper-save-only"),
  paperClose: $<HTMLButtonElement>("paper-close"),
  watchFormEl: $<HTMLFormElement>("watch-form-el"),
  watchClose: $<HTMLButtonElement>("watch-close"),
  alarmList: $<HTMLUListElement>("alarm-list"),
  alarmTitle: $<HTMLInputElement>("alarm-title"),
  alarmGoal: $<HTMLTextAreaElement>("alarm-goal"),
  alarmCadence: $<HTMLSelectElement>("alarm-cadence"),
  alarmWeekday: $<HTMLSelectElement>("alarm-weekday"),
  alarmAt: $<HTMLInputElement>("alarm-at"),
  alarmDate: $<HTMLInputElement>("alarm-date"),
  alarmRoute: $<HTMLSelectElement>("alarm-route"),
  alarmEffort: $<HTMLSelectElement>("alarm-effort"),
  alarmAdd: $<HTMLButtonElement>("alarm-add"),
  alarmMsg: $("alarm-msg"),
  alarmForm: $<HTMLFormElement>("alarm-form"),
  alarmClose: $<HTMLButtonElement>("alarm-close"),
  paperMsg: $("paper-msg"),
  paperResult: $("paper-result"),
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
  libraryBulk: $<HTMLDetailsElement>("library-bulk"),
  libraryBulkFile: $<HTMLInputElement>("library-bulk-file"),
  libraryBulkRun: $<HTMLButtonElement>("library-bulk-run"),
  libraryBulkMsg: $("library-bulk-msg"),
  libraryExportBib: $<HTMLButtonElement>("library-export-bib"),
  libraryExportRis: $<HTMLButtonElement>("library-export-ris"),
  libraryClose: $<HTMLButtonElement>("library-close"),
  attachRow: $("attach-row"),
  attachBtn: $<HTMLButtonElement>("attach-btn"),
  attachFile: $<HTMLInputElement>("attach-file"),
  attachPending: $("attach-pending"),
  attachMsg: $("attach-msg"),
  voiceRow: $("voice-row"),
  voiceDot: $("voice-dot"),
  voiceMsg: $("voice-msg"),
  voiceCancel: $<HTMLButtonElement>("voice-cancel"),
  voiceBtn: $<HTMLButtonElement>("voice-btn"),
  voiceLabel: $("voice-label"),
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
  updateInstallBtn: $<HTMLButtonElement>("update-install-btn"),
  updateInstallProgress: $("update-install-progress"),
  updateInstallText: $("update-install-text"),
  updateInstallFill: $("update-install-fill"),
  updateInstallBar: $("update-install-bar"),
  updateInstallCancel: $<HTMLButtonElement>("update-install-cancel"),
  decisionsBtn: $<HTMLButtonElement>("decisions-btn"),
  decisions: $<HTMLDialogElement>("decisions"),
  decisionsBody: $("decisions-body"),
  decisionsList: $<HTMLUListElement>("decisions-list"),
  decisionsMsg: $("decisions-msg"),
  decisionsRecentWrap: $("decisions-recent-wrap"),
  decisionsRecentLabel: $("decisions-recent-label"),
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
  hostConnect: $<HTMLDialogElement>("host-connect"),
  hostUrl: $<HTMLInputElement>("host-url"),
  hostCode: $<HTMLInputElement>("host-code"),
  hostDevice: $<HTMLInputElement>("host-device"),
  hostConnectMsg: $("host-connect-msg"),
  hostConnectGo: $<HTMLButtonElement>("host-connect-go"),
  hostConnectClear: $<HTMLButtonElement>("host-connect-clear"),
  hostConnectClose: $<HTMLButtonElement>("host-connect-close"),
  libraryImportBtn: $<HTMLButtonElement>("library-import-btn"),
};

/** A pairing QR uses `#pair=<code>` so the code never reaches the server in a query or log. */
const linkedPairCode = (() => {
  try {
    const raw = location.hash.replace(/^#/, "");
    if (!raw) return null;
    const code = new URLSearchParams(raw).get("pair");
    if (!code) return null;
    history.replaceState(null, "", location.pathname + location.search);
    return code.trim().toUpperCase().slice(0, 24) || null;
  } catch {
    return null;
  }
})();

const FINAL = ["done", "blocked", "failed", "cancelled"];
/** A blocked task is resting, not finished: it still waits for a person and can be stopped. */
const STOPPED = ["done", "failed", "cancelled"];
const canStop = (task: Task): boolean => !(STOPPED as string[]).includes(task.status);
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
  /** A composer shortcut locks this send to a conversation without opening it. */
  sendTarget: null as string | null,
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
  /** Conversations that look related to the Home draft; at most FRAMING.related. */
  related: [] as RelatedConversationView[],
  /** The exact text whose suggestions the person dismissed. Editing the draft brings them back. */
  relatedDismissedText: "",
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
  voiceEnabled: false,
  voiceMaxBytes: 20 * 1024 * 1024,
  route: "" as "" | Route,
  effort: "" as "" | Effort,
  meta: null as Meta | null,
  library: null as LibraryView | null,
  market: null as MarketView | null,
  marketDiscipline: null as string | null,
  libraryTag: null as string | null,
  libraryEditing: null as string | null,
  libraryLookup: null as PaperLookupResult | null,
  /** Number of newest rows shown on Home before offering "Show older messages". */
  homeLimit: 40,
  /** Next older cursor for the open view; null means the beginning is loaded. */
  historyOlderId: null as number | null,
  historyBusy: false,
  /** Whether the initial 300-row feed may have older rows, and its oldest loaded id. */
  threadTruncated: false,
  oldestLoadedId: null as number | null,
  /** Message nodes are rebuilt only when their row, language or conversation context changes. */
  threadKey: "",
};

// ── plumbing ─────────────────────────────────────────────────────────────

const SERVER_URL_KEY = "vicbot.serverUrl";
const isNativeShell = (): boolean =>
  Boolean(document.querySelector('meta[name="vicbot-native"]')) ||
  location.protocol === "capacitor:" ||
  location.protocol === "ionic:" ||
  location.protocol === "file:";

function savedServerBase(): string {
  try {
    return connectionBase(localStorage.getItem(SERVER_URL_KEY) ?? "");
  } catch {
    return "";
  }
}

const activeServerBase = savedServerBase();
const serverBase = () => activeServerBase;

function apiUrl(path: string): string {
  const base = serverBase();
  if (!base || /^https?:\/\//i.test(path)) return path;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

const token = () => savedServerBase() === activeServerBase ? localStorage.getItem("vicbot.token") : null;

window.addEventListener("storage", (event) => {
  if ((event.key === SERVER_URL_KEY || event.key === null) && savedServerBase() !== activeServerBase) location.reload();
});

function changeConnection(base: string, credential: string | null): void {
  saveDraftNow();
  source?.close();
  localStorage.removeItem("vicbot.token");
  if (base) localStorage.setItem(SERVER_URL_KEY, base);
  else localStorage.removeItem(SERVER_URL_KEY);
  if (credential) localStorage.setItem("vicbot.token", credential);
  history.replaceState(null, "", location.pathname);
  location.reload();
}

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
  const res = await fetch(apiUrl(path), { ...init, headers, ...(used ? { redirect: "error" as const } : {}) });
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
  return apiRequest(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    },
    usedToken,
  );
}

async function apiRequest<T>(path: string, init?: RequestInit, usedToken?: string | null): Promise<T> {
  const res = await authFetch(path, init, usedToken);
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

const send = <T>(payload: Record<string, unknown>) => {
  const id = crypto.randomUUID();
  // One logical message, two names for it: `id` makes the HTTP retry idempotent, `clientMsgId` makes the
  // message itself idempotent — a retry under a fresh delivery id is still the same request, and the
  // daemon refuses to execute it twice.
  return api<T>("/v1/events", { ...payload, id, clientMsgId: payload.clientMsgId ?? id });
};

/** A queued message keeps its original id across every retry. */
const sendWithId = <T>(payload: Record<string, unknown>, id: string, signal?: AbortSignal, usedToken?: string | null) =>
  api<T>("/v1/events", { ...payload, id, clientMsgId: payload.clientMsgId ?? id }, signal, usedToken);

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

function uiIcon(name: "brand" | "home" | "plus" | "folder" | "close" | "quote" | "copy" | "check" | "chevron", className = ""): SVGSVGElement {
  const paths = {
    brand: "m5 6 7 12 7-12",
    copy: "M9 10a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2zM15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1",
    quote: "M10 5H4v7h5c0 3-2 5-5 6m16-13h-6v7h5c0 3-2 5-5 6",
    check: "m5 12 4 4L19 6",
    home: "M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1Z",
    plus: "M12 5v14M5 12h14",
    folder: "M3.5 7.5V6a1.5 1.5 0 0 1 1.5-1.5h5l2 2h7A1.5 1.5 0 0 1 20.5 8v9a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 17Z",
    close: "m6 6 12 12M18 6 6 18",
    chevron: "m6 9 6 6 6-6",
  };
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `ui-icon${className ? ` ${className}` : ""}`);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return t("now");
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
      const a = h("a", "ptr", isDevMode() ? part : conversationLabel(part.slice(1)));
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

function beginSend(): void {
  if (state.sending) return;
  pendingLanding = null;
  homeAnswer = null;
  state.sending = true;
  updateSendState();
  renderThread(true);
}

function finishSend(): void {
  state.sending = false;
  updateSendState();
  // An earlier repaint may have left more than one indicator behind; clearing by id removes only one.
  for (const node of els.thread.querySelectorAll("#sending-indicator")) node.remove();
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
  // The button is no longer inside the row — it sits in the control row — so it has to check the
  // feature itself instead of being hidden along with the space it used to occupy.
  els.attachRow.hidden = !state.attachEnabled;
  els.attachBtn.hidden = !state.attachEnabled || !canWriteFiles();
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

async function uploadComposerFile(file: File, credential?: string | null, signal?: AbortSignal): Promise<Attachment> {
  const headers = {
    "content-type": file.type || "application/octet-stream",
    "x-vicbot-name": encodeURIComponent(file.name),
  };
  const res = await authFetch("/v1/attachments", { method: "POST", headers, body: file, signal }, credential);
  const data = (await res.json().catch(() => ({}))) as { attachment?: Attachment; error?: string };
  if (!res.ok || !data.attachment) throw new Error(data.error ?? res.statusText);
  return data.attachment;
}

async function uploadPending(file: File): Promise<void> {
  draftAttachNotice = "";
  const item: PendingFile = { key: crypto.randomUUID(), name: file.name, size: file.size, state: "uploading" };
  state.pendingFiles.push(item);
  state.attachBusy++;
  renderAttachRow();
  try {
    item.attachment = await uploadComposerFile(file);
    item.state = item.attachment.status === "failed" ? "failed" : "ready";
    item.error = item.attachment.error ?? undefined;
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

/** The number the backend gave this file in this conversation, or null when it is not listed. */
function fileOrder(id: string): number | null {
  return state.taskFiles?.attachments.find((a) => a.id === id)?.index ?? null;
}

const fileNumberRequests = new Set<string>();

/**
 * Ask once per conversation for the file list when a chip is missing its number — a live message can
 * arrive before this client has read the list. When it lands, the thread is redrawn, so the chip and
 * the backend agree on the number.
 */
function queueFileNumbers(taskId: string | null | undefined): void {
  if (!taskId || fileNumberRequests.has(taskId)) return;
  fileNumberRequests.add(taskId);
  void api<AttachmentsView>(`/v1/tasks/${encodeURIComponent(taskId)}/attachments`)
    .then((view) => {
      state.taskFiles = view;
      renderThread();
    })
    .catch(() => undefined)
    .finally(() => fileNumberRequests.delete(taskId));
}

function msgFiles(refs: AttachmentRef[] | null | undefined, taskId?: string | null): HTMLElement | null {
  if (!refs?.length) return null;
  const box = h("div", "msg-files");
  const missing = refs.some((a) => a.index === undefined && fileOrder(a.id) === null);
  for (const a of refs) {
    const order = a.index ?? fileOrder(a.id);
    // The number comes from the daemon's own list, so "第 2 份" here is the file the executor was
    // given as [2]. Without a listing (an old message, a deleted file) the chip simply shows none.
    const badge = order ? `[${order}] ` : "";
    const size = a.pages ? t("filePanelPages", { n: a.pages }) : fmtBytes(a.bytes);
    const b = h("button", `msg-file ${a.status}`, `${badge}${a.name} · ${size}`);
    b.type = "button";
    b.title = t("filePanelOpenPage");
    b.onclick = () => void openFilePanel({ id: a.id, name: a.name, pages: a.pages ?? null, mime: a.mime, order }, 1, b);
    box.append(b);
  }
  if (missing) queueFileNumbers(taskId ?? state.selected);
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

// ── one file, one page, read without leaving the conversation ─────────────
type PanelFile = { id: string; name: string; pages: number | null; mime?: string; order?: number | null };
interface PanelState {
  file: PanelFile;
  /** Bumped per request: a slower earlier response must not overwrite a newer page. */
  seq: number;
  page: number;
  pageCount: number;
  trigger: HTMLElement | null;
  scrollY: number;
}
let panelState: PanelState | null = null;

const panelEl = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Opens (or retargets) the page reader. It never guesses a file: the chip carries the id. */
async function openFilePanel(file: PanelFile, page = 1, trigger: HTMLElement | null = null): Promise<void> {
  const dialog = panelEl<HTMLDialogElement>("file-panel");
  panelState = { file, seq: 0, page, pageCount: file.pages ?? 0, trigger, scrollY: window.scrollY };
  const order = file.order ?? fileOrder(file.id);
  panelEl("file-panel-title").textContent = order ? `[${order}] ${file.name}` : file.name;
  panelEl("file-panel-meta").textContent = file.pages ? t("filePanelPages", { n: file.pages }) : "";
  // Said on every open: this is extracted text, not the original layout. With more than one file the
  // line also says how to name one, because that is where a person is most likely to need it.
  const manyFiles = (state.taskFiles?.attachments.length ?? 0) > 1;
  panelEl("file-panel-above").textContent = manyFiles ? `${t("filePanelExtracted")} ${t("filePanelSameFile")}` : t("filePanelExtracted");
  panelEl("file-page-go").textContent = t("filePanelGo");
  panelEl("file-page-prev").textContent = t("filePanelPrev");
  panelEl("file-page-next").textContent = t("filePanelNext");
  panelEl("file-page-word").textContent = t("filePanelPageWord");
  panelEl("file-page-download").textContent = t("filePanelDownload");
  panelEl("file-panel-back").textContent = t("filePanelBack");
  const num = panelEl<HTMLInputElement>("file-page-num");
  num.min = "1";
  num.max = String(file.pages ?? 1);
  num.value = String(page);
  // Say at once what cannot be shown, instead of leaving an empty panel while the request flies.
  const notice = panelEl("file-page-notice");
  if (file.mime && file.mime !== "application/pdf") notice.textContent = t("filePanelNotPdf");
  else notice.textContent = "";
  panelEl("file-page-text").textContent = "";
  if (!dialog.open) dialog.showModal();
  await loadFilePage(page);
}

async function loadFilePage(page: number): Promise<void> {
  const state0 = panelState;
  if (!state0) return;
  const max = state0.pageCount || state0.file.pages || 1;
  const wanted = Math.min(Math.max(1, Math.round(page)), max);
  const text = panelEl("file-page-text");
  const notice = panelEl("file-page-notice");
  const seq = ++state0.seq;
  try {
    const view = await api<{ page: number; pageCount: number; chars: number; shown: number; truncated: boolean; text: string; note: string | null }>(
      `/v1/attachments/${encodeURIComponent(state0.file.id)}/pages/${wanted}`,
    );
    // A page the person already moved past does not get to paint over the newer one.
    if (seq !== state0.seq) return;
    state0.page = view.page;
    state0.pageCount = view.pageCount;
    panelEl("file-panel-meta").textContent = t("filePanelPages", { n: view.pageCount });
    panelEl<HTMLInputElement>("file-page-num").max = String(view.pageCount);
    panelEl<HTMLInputElement>("file-page-num").value = String(view.page);
    panelEl("file-page-count").textContent = `/ ${view.pageCount}`;
    text.textContent = view.text || t("filePanelNoText");
    notice.textContent = view.note ?? (view.chars ? `${view.chars} 字符` : "");
    if (/not a PDF/i.test(view.note ?? "")) notice.textContent = t("filePanelNotPdf");
    panelEl<HTMLButtonElement>("file-page-prev").disabled = view.page <= 1;
    panelEl<HTMLButtonElement>("file-page-next").disabled = view.page >= view.pageCount;
  } catch (err) {
    const message = (err as Error).message;
    panelEl("file-page-count").textContent = "";
    text.textContent = "";
    // A missing file or a page that does not exist is stated, never replaced by a neighbouring page.
    notice.textContent = /no such file|removed/i.test(message) ? t("filePanelGone") : message;
    panelEl<HTMLButtonElement>("file-page-prev").disabled = true;
    panelEl<HTMLButtonElement>("file-page-next").disabled = true;
  }
}

function closeFilePanel(): void {
  const dialog = panelEl<HTMLDialogElement>("file-panel");
  const saved = panelState;
  if (dialog.open) dialog.close();
  if (saved) {
    window.scrollTo({ top: saved.scrollY });
    saved.trigger?.focus?.();
  }
}

panelEl<HTMLButtonElement>("file-panel-close").onclick = () => closeFilePanel();
panelEl<HTMLButtonElement>("file-panel-back").onclick = () => closeFilePanel();
panelEl<HTMLButtonElement>("file-page-go").onclick = () => void loadFilePage(Number(panelEl<HTMLInputElement>("file-page-num").value));
panelEl<HTMLButtonElement>("file-page-prev").onclick = () => void loadFilePage((panelState?.page ?? 1) - 1);
panelEl<HTMLButtonElement>("file-page-next").onclick = () => void loadFilePage((panelState?.page ?? 1) + 1);
panelEl<HTMLInputElement>("file-page-num").onchange = (event) => void loadFilePage(Number((event.target as HTMLInputElement).value));
// Enter in the page box means "go to this page", not "submit nothing".
panelEl<HTMLInputElement>("file-page-num").onkeydown = (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  void loadFilePage(Number((event.target as HTMLInputElement).value));
};
panelEl<HTMLButtonElement>("file-page-download").onclick = () => {
  if (panelState) void downloadAttachment(panelState.file.id, panelState.file.name);
};
panelEl<HTMLDialogElement>("file-panel").addEventListener("close", () => {
  if (!panelState) return;
  window.scrollTo({ top: panelState.scrollY });
  panelState.trigger?.focus?.();
});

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
  if (state.selected !== taskId) return;
  const key = (v: AttachmentsView | null) => v?.attachments.map((a) => a.id + ":" + (a.index ?? "")).join(",") ?? "";
  const before = key(state.taskFiles);
  state.taskFiles = view;
  // The numbers on the message chips come from this list, so a chip rendered before it arrived is
  // redrawn once it does — otherwise the same file would look numbered on one pass and not the next.
  if (before !== key(view) && state.tab !== "board") renderThread();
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

// The paperclip opens the attachment menu (ui/shell.ts), and a row of that menu opens the picker.
els.attachFile.onchange = () => void addFiles(els.attachFile.files);

// ── voice input ──────────────────────────────────────────────────────────

interface VoiceTake {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  cancelled: boolean;
  controller: AbortController | null;
  startedAt: number;
  tick: ReturnType<typeof setInterval> | null;
  limit: ReturnType<typeof setTimeout> | null;
}

let voiceTake: VoiceTake | null = null;
let voiceBusy = false;
const VOICE_MAX_MS = 10 * 60_000;

function voiceSupported(): boolean {
  return !!state.voiceEnabled && window.isSecureContext && "MediaRecorder" in window && !!navigator.mediaDevices?.getUserMedia;
}

function preferredVoiceType(): string | null {
  const types = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/ogg"];
  const supported = (MediaRecorder as unknown as { isTypeSupported?: (type: string) => boolean }).isTypeSupported;
  if (typeof supported !== "function") return null;
  return types.find((type) => supported.call(MediaRecorder, type)) ?? null;
}

function renderVoiceUi(): void {
  const active = !!voiceTake;
  els.voiceBtn.hidden = !voiceSupported();
  els.voiceBtn.disabled = voiceBusy;
  els.voiceBtn.classList.toggle("recording", active);
  els.voiceBtn.setAttribute("aria-pressed", String(active));
  els.voiceLabel.textContent = voiceBusy ? "Transcribing…" : active ? "Stop" : "Voice";
  els.voiceCancel.hidden = !active;
  els.voiceDot.classList.toggle("busy", active && !voiceBusy);
  els.voiceDot.classList.toggle("waiting", active && voiceBusy);
}

function setVoiceMessage(text: string, visible = true): void {
  els.voiceRow.hidden = !visible;
  els.voiceMsg.textContent = text;
}

function stopVoiceStream(take: VoiceTake): void {
  if (take.tick) clearInterval(take.tick);
  if (take.limit) clearTimeout(take.limit);
  take.tick = null;
  take.limit = null;
  for (const track of take.stream.getTracks()) track.stop();
}

function clearVoice(): void {
  if (voiceTake) stopVoiceStream(voiceTake);
  voiceTake = null;
  voiceBusy = false;
  setVoiceMessage("", false);
  renderVoiceUi();
}

function insertTranscript(text: string): void {
  const clean = text.trim();
  if (!clean) return;
  const start = els.input.selectionStart ?? els.input.value.length;
  const end = els.input.selectionEnd ?? start;
  const before = els.input.value.slice(0, start);
  const after = els.input.value.slice(end);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const tail = after && !/^\s/.test(after) ? " " : "";
  els.input.value = `${before}${lead}${clean}${tail}${after}`;
  const caret = before.length + lead.length + clean.length + tail.length;
  els.input.setSelectionRange(caret, caret);
  els.input.dispatchEvent(new Event("input", { bubbles: true }));
  els.input.focus();
}

async function transcribeVoice(take: VoiceTake, blob: Blob): Promise<void> {
  const media = blob.type.split(";")[0]!.trim().toLowerCase();
  if (!media.startsWith("audio/")) {
    clearVoice();
    toast("This browser produced an audio format VicBot cannot upload. Try Chrome, Edge or Safari.");
    return;
  }
  if (blob.size > state.voiceMaxBytes) {
    clearVoice();
    toast(`The recording is larger than ${fmtBytes(state.voiceMaxBytes)}. Keep voice messages shorter.`);
    return;
  }
  const controller = new AbortController();
  take.controller = controller;
  voiceBusy = true;
  setVoiceMessage("Transcribing with the configured speech service…");
  renderVoiceUi();
  try {
    const res = await authFetch("/v1/transcribe", {
      method: "POST",
      headers: { "content-type": media },
      body: blob,
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
    if (!res.ok) throw new Error(data.error ?? res.statusText);
    if (take.cancelled) return;
    if (!data.text?.trim()) throw new Error("the transcription service returned no text");
    insertTranscript(data.text);
    clearVoice();
    toast("Voice text added to the composer. Review it before sending.");
  } catch (err) {
    if (take.cancelled || (err as Error).name === "AbortError") return;
    clearVoice();
    toast(`Voice input: ${(err as Error).message}`);
  }
}

async function startVoice(): Promise<void> {
  if (voiceBusy) return;
  if (!voiceSupported()) {
    toast("Voice input needs a secure connection, a paired standard device and transcription configured on the host.");
    return;
  }
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const mimeType = preferredVoiceType();
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 128_000 } : undefined);
    const take: VoiceTake = {
      recorder,
      stream,
      chunks: [],
      cancelled: false,
      controller: null,
      startedAt: Date.now(),
      tick: null,
      limit: null,
    };
    voiceTake = take;
    recorder.ondataavailable = (event) => {
      if (!event.data.size || take.cancelled) return;
      take.chunks.push(event.data);
      const bytes = take.chunks.reduce((sum, chunk) => sum + chunk.size, 0);
      if (bytes >= state.voiceMaxBytes && recorder.state === "recording") recorder.stop();
    };
    recorder.onerror = () => {
      if (take.cancelled) return;
      clearVoice();
      toast("The browser stopped recording because of a microphone error.");
    };
    recorder.onstop = () => {
      if (take.cancelled) {
        if (voiceTake === take) clearVoice();
        return;
      }
      const type = recorder.mimeType || take.chunks[0]?.type || "audio/webm";
      const blob = new Blob(take.chunks, { type });
      if (!blob.size) {
        clearVoice();
        toast("No audio was recorded.");
        return;
      }
      voiceBusy = true;
      renderVoiceUi();
      setVoiceMessage("Uploading the recording…");
      void transcribeVoice(take, blob);
    };
    recorder.start(1000);
    take.tick = setInterval(() => {
      if (voiceTake !== take || recorder.state !== "recording") return;
      const seconds = Math.floor((Date.now() - take.startedAt) / 1000);
      setVoiceMessage(`Listening… ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} · tap Stop when finished.`);
    }, 1000);
    take.limit = setTimeout(() => {
      if (recorder.state === "recording") recorder.stop();
    }, VOICE_MAX_MS);
    setVoiceMessage("Listening… 0:00 · tap Stop when finished.");
    renderVoiceUi();
  } catch (err) {
    for (const track of stream?.getTracks() ?? []) track.stop();
    clearVoice();
    const message = (err as Error).name === "NotAllowedError" ? "Microphone permission was denied." : (err as Error).message;
    toast(`Voice input: ${message}`);
  }
}

function stopVoice(): void {
  const take = voiceTake;
  if (!take) return;
  if (take.recorder.state === "recording") {
    setVoiceMessage("Finishing the recording…");
    take.recorder.stop();
    renderVoiceUi();
  }
}

els.voiceBtn.onclick = () => {
  if (voiceTake?.recorder.state === "recording") stopVoice();
  else void startVoice();
};
els.voiceCancel.onclick = () => {
  const take = voiceTake;
  if (!take) return;
  take.cancelled = true;
  take.controller?.abort();
  if (take.recorder.state === "recording") take.recorder.stop();
  clearVoice();
};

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
els.usageBtn.onclick = () => void usageUi.open();
function toast(text: string): void {
  const li = h("li", "host status");
  li.append(h("span", "error", displayReferences(text)));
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
  const chosen = state.sendTarget ? state.tasks.get(state.sendTarget) : null;
  if (chosen) return conversationLabel(chosen.id);
  if (state.view) return conversationLabel(state.view);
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
  if (state.sending && nearLatest()) {
    els.thread.scrollTop = els.thread.scrollHeight;
  }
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
        if (token() === credential) { state.meta = meta; setPluginStates(meta.plugins); }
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
        // The clock starts when this delivery starts, not when the message was composed: a retry that
        // waited in the outbox did not make the person wait twice.
        const sentAt = performance.now();
        const result = await sendWithId<{ task?: Task; note?: Note; row?: unknown; answer?: ThreadRow; traceId?: string }>(active.payload, active.id, outboxTimeout(), credential);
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
        rememberAccepted({ task: result?.task, note: result?.note, row: result?.row, answer: result.answer });
        noteSentTrace(result, sentAt);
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
// A conversation is a root task with everything said about it. Home is the start page; threads open one conversation at a time.

const rootId = (taskId: string) => state.tasks.get(taskId)?.rootId ?? taskId;
function conversationLabel(id: string, fallbackTitle?: string | null): string {
  const task = state.tasks.get(id);
  const root = task ? state.tasks.get(task.rootId) : null;
  if (root) return conversationName(root, getLang());
  if (fallbackTitle?.trim()) return conversationName({ title: fallbackTitle, createdAt: 0 }, getLang());
  return task ? conversationName(task, getLang()) : t("decisionConversation");
}

function conversationReferences(text: string, label: (id: string) => string = conversationLabel): string {
  return text.replace(/#?\b(t[0-9a-f]{10})\b/gi, (_, id: string) => label(id.toLowerCase()));
}

function displayReferences(text: string): string {
  return isDevMode() ? text : conversationReferences(text);
}

const convOf = (row: ThreadRow): string | null => (row.taskId ? rootId(row.taskId) : null);
const visible = (t: Task) => !t.meta?.mergedInto && !(t.role === "triage" && t.meta.triageDone !== "1");
const atHome = () => state.view === null && !state.fresh;
/** Whether a message belongs on screen in the current view. */
const shows = (row: ThreadRow) => {
  if (state.fresh) return false;
  const conv = convOf(row);
  if (state.view !== null) return conv === state.view;
  if (!conv) return !isWorkEdition();
  const root = state.tasks.get(conv);
  if (!root) return !isWorkEdition();
  if (root.role === "triage" && root.meta.triageDone !== "1") return false;
  return taskMatchesEdition(root, getEdition(), getActiveProject());
};

function lastTouched(id: string): number {
  return Math.max(state.tasks.get(id)?.updatedAt ?? 0, state.touched.get(id) ?? 0);
}

function sameRelated(a: RelatedConversationView[], b: RelatedConversationView[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.title === b[i]!.title && x.status === b[i]!.status && x.touched === b[i]!.touched && x.score === b[i]!.score && x.reason === b[i]!.reason && x.hint === b[i]!.hint);
}

function setRelated(items: RelatedConversationView[]): void {
  const next = atHome() && !state.fresh ? items.slice(0, 3) : [];
  if (sameRelated(state.related, next)) return;
  state.related = next;
  renderRelated();
  renderList();
}

function relatedReason(item: RelatedConversationView): string {
  if (getLang() !== "zh") return item.reason === "quote" ? "Quoted conversation" : "Related topic or file";
  if (item.reason === "quote") return "引用来自这段会话";
  return item.hint || "相关主题或文件";
}

function renderRelated(): void {
  // Dismissal belongs to the draft text, not the conversation list: the sidebar can keep showing
  // the match while the composer stays quiet until the person edits what they are saying.
  const show = atHome() && !state.fresh && state.related.length > 0 && state.relatedDismissedText !== els.input.value.trim();
  els.related.hidden = !show;
  if (!show) {
    els.relatedOptions.replaceChildren();
    return;
  }
  const zh = getLang() === "zh";
  els.relatedLead.textContent = zh ? "可能相关的会话" : "Possibly related";
  els.relatedHint.textContent = zh ? "点选可指定去向。直接发送时由 VicBot 判断。" : "Pick a conversation, or send and let VicBot decide.";
  els.relatedOptions.replaceChildren(
    ...state.related.map((item) => {
      const b = h("button", "related-option");
      b.type = "button";
      const label = state.tasks.has(item.id) ? conversationLabel(item.id) : displayReferences(item.title);
      b.title = label;
      b.append(h("span", "related-title", label), h("span", "related-meta", `${relatedReason(item)} · ${ago(item.touched)}`));
      b.onclick = () => {
        state.sendTarget = item.id;
        state.relatedDismissedText = els.input.value.trim();
        renderRelated();
        updateComposer();
        scheduleDraftSave();
        toast(zh ? `将发送到「${label}」` : `Will send to ${label}`);
      };
      return b;
    }),
  );
}

function openConversation(id: string | null, opts: { flash?: boolean; keepDetail?: boolean; fresh?: boolean; carryDraft?: boolean; historyLoaded?: boolean } = {}): void {
  homeAnswer = null;
  pendingLanding = null;
  const priorDraftKey = activeDraftKey;
  if (draftOpened) saveDraftNow();
  // The window note belongs to the conversation that was opened from a search hit.
  if (id) {
    const targetTask = state.tasks.get(id);
    if (targetTask) {
      if (isWorkTask(targetTask)) {
        if (!isWorkEdition()) setEdition("work");
        if (targetTask.cwd && normalizeDirPath(getActiveProject()) !== normalizeDirPath(targetTask.cwd)) {
          setActiveProject(targetTask.cwd, { save: false });
        }
      } else if (isWorkEdition()) {
        setEdition("daily");
      }
    }
  }
  if (state.contextNote && state.contextNote.conv !== id) state.contextNote = null;
  state.view = id;
  state.sendTarget = null;
  state.fresh = !id && !!opts.fresh;
  state.historyOlderId = id ? null : state.threadTruncated ? state.oldestLoadedId : null;
  state.homeLimit = 40;
  activeDraftKey = draftKey(state.view, state.fresh);
  state.relatedDismissedText = "";
  setRelated([]);
  if (opts.carryDraft && draftReady && priorDraftKey !== activeDraftKey) {
    const moving = drafts.get(priorDraftKey);
    const existing = drafts.get(activeDraftKey);
    if (moving && !existing) {
      drafts.set(activeDraftKey, moving);
      drafts.delete(priorDraftKey);
      persistDrafts();
    } else if (moving && existing) {
      toast("This conversation already has an unsent draft. Your message is still saved on Home.");
    }
  }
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
  if (id && !opts.historyLoaded) void loadLatestConversation(id);
  updateComposer();
  if (draftReady) restoreDraft(activeDraftKey);
  if (!id || !matchMedia("(pointer: coarse)").matches) els.input.focus();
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
// Follow only the send that originated here. A late triage event must never steal a new draft.
let pendingLanding: string | null = null;
function landed(conv: string | null): void {
  if (atHome()) {
    const original = conv ? state.tasks.get(conv) : null;
    const task = original?.meta.mergedInto ? state.tasks.get(original.meta.mergedInto) : original;
    if (task && visible(task) && !els.input.value.trim() && !state.pendingFiles.length && !state.quote) openConversation(task.id);
    else if (conv) {
      pendingLanding = !task || !visible(task) ? conv : null;
      flashEntry(conv);
    }
  } else if (conv !== state.view) openConversation(conv, { flash: true });
}

// ── edition & work project workspace ─────────────────────────────────────

function renderEditionUi(): void {
  const edition = getEdition();
  const work = edition === "work";
  const activeDir = getActiveProject();
  applyEditionAttr();
  for (const b of els.editionSeg.querySelectorAll<HTMLButtonElement>("button[data-edition]")) {
    const on = b.dataset.edition === edition;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  }
  els.workProjects.hidden = !work;
  els.workBar.hidden = !work;
  if (!work) return;

  const projects = collectProjects(state.tasks.values(), getSavedProjects());
  const listItems: HTMLElement[] = [];
  for (const proj of projects) {
    const selected = normalizeDirPath(activeDir) === proj.path;
    const li = h("li", `work-project-item${selected ? " sel" : ""}`);
    li.title = proj.path;
    const name = h("span", "wp-name");
    name.append(uiIcon("folder", "wp-icon"), h("span", "wp-label", proj.label));
    li.append(name, h("span", "wp-count", String(proj.taskCount)));
    li.onclick = () => {
      setActiveProject(proj.path, { save: true });
      els.cwd.value = proj.path;
      const cur = state.view ? state.tasks.get(state.view) : null;
      if (cur && normalizeDirPath(cur.cwd) !== proj.path) openConversation(null);
      else {
        renderList();
        renderHead();
        renderThread(false);
        updateComposer();
      }
    };
    listItems.push(li);
  }
  if (!listItems.length) listItems.push(h("li", "work-project-empty", t("workNoProjectsShort")));
  els.workProjectList.replaceChildren(...listItems);

  els.workBarNeedTitle.textContent = t("workNeedDirTitle");
  els.workBarNeedHint.textContent = t("workNeedDirHint");
  els.workBarSwitch.textContent = t("workSwitchDir");
  if (activeDir) {
    els.workBarActive.hidden = false;
    els.workBarEmpty.hidden = true;
    els.workBarName.textContent = projectLabel(activeDir);
    els.workBarPath.textContent = activeDir;
    els.workBarPath.title = activeDir;
  } else {
    els.workBarActive.hidden = true;
    els.workBarEmpty.hidden = false;
  }
}

// ── sidebar ──────────────────────────────────────────────────────────────

function updateRunning(tasks: Task[]): void {
  const button = $("running-btn");
  const panel = $("running-list");
  const running = tasks.filter((task) => !task.parentId && ["working", "verifying", "queued", "waiting_child"].includes(task.status));
  button.hidden = !running.length;
  button.textContent = String(running.length);
  button.title = t("homeActive");
  button.setAttribute("aria-label", button.title + " · " + running.length);
  if (!running.length) setRunning(false);
  if (panel.hidden) return;
  const focus = panel.querySelector<HTMLElement>(":focus")?.dataset.task;
  panel.replaceChildren(homeSection(t("homeActive"), running.length, running.map((task) => {
    const row = homeTaskRow(task, "active");
    // The overlay is where a person checks "what is it doing now" without leaving the message they are
    // reading, so each row carries the same phase and clock as the progress card, not only a title.
    const main = row.querySelector(".home-task-main");
    if (main) {
      const meta = h("span", "run-meta");
      meta.append(h("span", "run-phase", PHASE[task.status] ? t(PHASE[task.status]!) : statusLabel(task.status)));
      meta.append(h("span", "run-clock", dur(Date.now() - task.createdAt)));
      const parts = [...state.tasks.values()].filter((child) => child.parentId === task.id && !FINAL.includes(child.status));
      if (parts.length) meta.append(h("span", "run-parts", t("progressParts", { n: parts.length })));
      main.append(meta);
    }
    row.onclick = () => { setRunning(false); openConversation(task.id); };
    return row;
  }), ""));
  if (focus) Array.from(panel.querySelectorAll("button")).find((item) => item.dataset.task === focus)?.focus({ preventScroll: true });
}
function setRunning(open: boolean): void {
  $("running-list").hidden = !open;
  $("running-btn").setAttribute("aria-expanded", String(open));
  if (open) updateRunning([...state.tasks.values()].filter(visible));
  else $("running-list").replaceChildren();
}
$("running-btn").onclick = () => setRunning(!!$("running-list").hidden);
document.addEventListener("pointerdown", (event) => {
  if (!$("running-list").hidden && !(event.target as Element).closest("#running-list, #running-btn")) setRunning(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("running-list").hidden) {
    setRunning(false);
    $("running-btn").focus();
  }
});

function renderList(): void {
  renderEditionUi();
  syncTabs();
  const dev = isDevMode();
  const edition = getEdition();
  const activeDir = getActiveProject();
  const home = h("li", `new-conv home ${atHome() ? "sel" : ""}`);
  home.append(uiIcon("home", "nav-icon"), h("span", "t", t("home")));
  const hostUnread = state.unread.get("") ?? 0;
  if (hostUnread && edition === "daily") home.append(h("span", "unread", String(hostUnread)));
  home.title = t("homeTarget");
  home.onclick = () => openConversation(null);
  const fresh = h("li", `new-conv ${state.fresh ? "sel" : ""}`);
  fresh.append(uiIcon("plus", "nav-icon"), h("span", "t", edition === "work" ? t("workNewTask") : t("newConv")));
  fresh.title = edition === "work" ? t("workPlaceholder") : t("freshPlaceholder");
  fresh.onclick = startFresh;
  els.navList.replaceChildren(home, fresh);

  const all = [...state.tasks.values()].filter(visible);
  updateRunning(all);
  $("drawer-settings").textContent = t("settings");
  $("drawer-decisions").textContent = t("decisions");
  const relatedOrder = new Map(state.related.map((item, index) => [item.id, index]));
  const shown = all.filter(
    (t) =>
      relatedOrder.has(t.id) ||
      (state.filter === "all"
        ? dev || t.status !== "cancelled" || t.id === state.view
        : state.filter === "done"
          ? FINAL.includes(t.status) && (dev || t.status !== "cancelled" || t.id === state.view)
          : !FINAL.includes(t.status) || Date.now() - lastTouched(t.id) < 30 * 60_000 || t.id === state.view),
  );
  const roots = shown
    .filter((t) => (!t.parentId || !state.tasks.has(t.parentId)) && (t.id === state.view || taskMatchesEdition(t, edition, activeDir)))
    .sort((a, b) => {
      const ai = relatedOrder.get(a.id);
      const bi = relatedOrder.get(b.id);
      if (ai !== undefined || bi !== undefined) return ai === undefined ? 1 : bi === undefined ? -1 : ai - bi;
      return lastTouched(b.id) - lastTouched(a.id);
    });
  const items: HTMLElement[] = [];
  const add = (task: Task, depth: number) => {
    const conv = depth === 0;
    const relation = conv ? state.related.find((item) => item.id === task.id) : undefined;
    const li = h("li", `${conv && task.id === state.view ? "sel" : ""} ${depth ? "child" : ""} ${relation ? "related" : ""} ${state.flash === task.id ? "flash" : ""}`);
    if (relation) li.title = `Matches the draft on Home (${relatedReason(relation)}). Open this conversation to continue there.`;
    li.onclick = () => {
      if (conv) openConversation(task.id);
      else {
        openConversation(rootId(task.id), { keepDetail: true });
        void select(task.id);
      }
    };
    const sub = h("div", "sub");
    if (relation) sub.append(h("span", "match", relation.reason === "followup" ? "follow-up" : "related"));
    if (conv && edition === "work" && !activeDir && isWorkTask(task)) {
      sub.append(h("span", "badge proj-dir", projectLabel(task.cwd)));
    }
    if (task.route && (dev || (task.status !== "done" && task.role !== "triage"))) sub.append(h("span", `badge r-${task.route}`, routeLabel(task.route)));
    if (dev || task.status !== "done") sub.append(h("span", "", statusLabel(task.status)));
    if (dev && task.harness) sub.append(h("span", "", task.harness));
    if (dev && task.shape !== "single") sub.append(h("span", "", task.shape));
    const when = h("span", "when", ago(lastTouched(task.id)));
    const unread = conv ? (state.unread.get(task.id) ?? 0) : 0;
    li.append(h("span", `dot ${task.status}`), h("span", "t", conv ? conversationLabel(task.id) : displayReferences(task.title)), unread ? h("span", "unread", String(unread)) : when, sub);
    const last = !FINAL.includes(task.status) ? activity.get(rootId(task.id))?.steps.at(-1) : undefined;
    if (last && conv) li.append(h("span", "now", getLang() === "zh" ? last.chinese ?? last.text : last.text));
    items.push(li);
    for (const c of all.filter((x) => x.parentId === task.id).sort((a, b) => a.createdAt - b.createdAt)) if (depth < 3) add(c, depth + 1);
  };
  let lastBucket: string | null = null;
  for (const task of roots) {
    const bucket = relatedOrder.has(task.id) ? "related" : timeBucketKey(lastTouched(task.id));
    if (bucket !== "related" && bucket !== lastBucket) {
      items.push(h("li", "list-group", t(bucket)));
      lastBucket = bucket;
    }
    add(task, 0);
  }
  if (!items.length) items.push(h("li", "sub empty", state.filter === "active" ? t("nothingRunning") : edition === "work" ? t("workNoConvs") : t("noConvs")));
  for (const item of [home, fresh, ...items]) {
    if (!item.onclick) continue;
    item.tabIndex = 0;
    item.setAttribute("role", "button");
    item.onkeydown = (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); item.click(); }
    };
  }
  els.list.replaceChildren(...items);
}

/** Set once Settings exists: render paths can run before the module finishes booting. */
let settingsUiReady: SettingsUi | null = null;

function renderHostControls(): void {
  if (!state.meta) return;
  const caps = state.meta.capabilities;
  els.statusBtn.hidden = false;
  els.updateCheckBtn.hidden = state.meta.you.scope !== "full";
  els.devicesBtn.hidden = false;
  els.profileBtn.hidden = state.meta.you.scope !== "full";
  els.watchesBtn.hidden = state.meta.you.scope !== "full" || !caps?.watches;
  els.libraryBtn.hidden = !caps?.library;
  settingsUiReady?.setAvailable("market", !!(caps?.market || caps?.integrations));
  settingsUiReady?.setAvailable("library", !!caps?.library);
  settingsUiReady?.setAvailable("wechat", !!caps?.integrations);
  settingsUiReady?.setAvailable("mail", !!caps?.integrations);
  els.libraryImportBtn.hidden = !caps?.papers || state.meta.you.scope === "notify";
  els.usageBtn.hidden = !caps?.usage;
  els.decisionsBtn.hidden = !caps?.decisions;
  els.searchBtn.hidden = !caps?.search;
  state.voiceEnabled = !!caps?.transcription?.enabled && state.meta.you.scope !== "notify";
  state.voiceMaxBytes = caps?.transcription?.maxBytes ?? 20 * 1024 * 1024;
  renderVoiceUi();
  if (!snapshotChoiceInitialized && state.meta) {
    // The checkbox must show the daemon default once, then reflect the person's choice. Sending it
    // as an explicit boolean is what lets an unchecked box opt out when VICBOT_SNAPSHOT=1 is set.
    els.snapshot.checked = !!caps?.snapshots?.enabled;
    snapshotChoiceInitialized = true;
  }
  els.stale.hidden = !!caps?.library && !!caps?.market && !!caps?.watches && !!caps?.sources;
  decisionsUi.renderCount();
  applyAttachMeta();
}

function renderHead(): void {
  const task = state.view ? state.tasks.get(state.view) : null;
  const work = isWorkEdition();
  const activeDir = getActiveProject();
  els.headTitle.textContent = task
    ? conversationLabel(task.id)
    : state.fresh
      ? work
        ? t("workNewTask")
        : t("newConv")
      : work
        ? activeDir
          ? projectLabel(activeDir)
          : t("editionWork")
        : t("home");
  if (task) {
    els.headSub.textContent = isDevMode()
      ? `#${task.id} · ${statusLabel(task.status)}${task.harness ? ` · ${task.harness}` : ""}`
      : `${statusLabel(task.status)}${task.route && task.role !== "triage" ? ` · ${routeLabel(task.route)}` : ""}${isWorkTask(task) ? ` · ${projectLabel(task.cwd)}` : ""}`;
  } else if (work) {
    els.headSub.textContent = activeDir ? `${activeDir} · ${t("sharedMemory")}` : t("workNeedDirTitle");
  } else {
    els.headSub.textContent = state.fresh ? t("freshPlaceholder").split("  ")[0]! : t("homeTarget");
  }
  els.headDetails.hidden = !task;
  document.body.classList.toggle("in-chat", !!task);
  const mobileTitle = $("mobile-title");
  mobileTitle.hidden = !task;
  mobileTitle.textContent = els.headTitle.textContent;
  mobileTitle.title = t("details");
  mobileTitle.setAttribute("aria-label", els.headTitle.textContent + " · " + t("details"));
  $("mobile-new").setAttribute("aria-label", t("newConv"));
  $("jump-latest").setAttribute("aria-label", t("jumpLatest"));
}

// ── thread ───────────────────────────────────────────────────────────────

function cardNode(card: Card): HTMLElement {
  const box = h("div", `card ${card.status}`);
  box.dataset.card = card.id;
  if (card.data?.browserHandoff && card.taskId) {
    box.append(h("div", "ct", t("browserHandoffTitle")));
    if (card.status !== "open") {
      box.append(h("div", "ans", t(card.status === "expired" ? "browserHandoffClosed" : "browserHandoffResumed")));
      return box;
    }
    box.append(h("div", "cb", t("browserHandoffInstruction")));
    if (state.meta?.you.scope !== "notify") {
      const button = h("button", "small primary", t("browserHandoffResume")) as HTMLButtonElement;
      button.onclick = async () => {
        button.disabled = true;
        try {
          await api("/v1/browser/resume", { taskId: card.taskId, cardId: card.id });
        } catch {
          toast(t("browserHandoffRetry"));
          button.disabled = false;
        }
      };
      const row = h("div", "co");
      row.append(button);
      box.append(row);
    }
    return box;
  }
  // A question's body is the ask. Older cards repeated it in the title, so show one label and the
  // body; the task id is already in the heading and every row around the card.
  if (card.kind === "question" && card.body) {
    box.append(h("div", "ct", t(card.data?.triageLocate === "1" ? "cardLocate" : "decisionQuestion")));
    box.append(h("div", "cb", card.body));
  } else {
    box.append(h("div", "ct", displayReferences(hostChrome(card.title))));
    if (card.body && card.kind !== "contradiction") box.append(h("div", "cb", displayReferences(card.body)));
    else if (card.body) box.append(h("div", "cb", card.body.split("\n").slice(0, -1).join("\n")));
  }
  if (card.status !== "open") {
    const a = card.answer;
    const option = a?.option ? card.options.find((o) => o.id === a.option)?.label ?? a.option : "";
    const detail = [option, a?.text ? `“${a.text}”` : ""].filter(Boolean).join(" — ");
    const who = a?.device ? ` · ${a.device}` : "";
    box.append(h("div", "ans", card.status === "expired" ? t("cardExpired") : `${detail ? t("cardAnsweredAs", { answer: detail }) : t("cardAnswered")}${who}`));
    return box;
  }
  if (state.meta?.you.scope === "notify" && card.kind !== "question" && card.kind !== "approval") {
    box.append(h("p", "hint", t("cardNotifyOnly")));
    return box;
  }
  const row = h("div", "co");
  let input: HTMLInputElement | null = null;
  if (card.allowText) {
    input = h("input");
    input.placeholder = t("decisionAnswerPlaceholder");
    input.onkeydown = (e) => e.key === "Enter" && (e.preventDefault(), answer(card, null, input!.value));
    row.append(input);
  }
  for (const o of card.options) {
    const b = h("button", `small ${o.irreversible ? "irr" : ""}`, o.label);
    b.onclick = () => {
      if (o.irreversible && !confirm(t("cardIrreversible", { label: o.label }))) return;
      void answer(card, o.id, input?.value ?? "");
    };
    row.append(b);
  }
  if (card.allowText && !card.options.length) {
    const b = h("button", "small primary", t("cardAnswer"));
    b.onclick = () => answer(card, null, input!.value);
    row.append(b);
  }
  box.append(row);
  if (card.kind === "question" || card.kind === "approval" && card.data?.triageLocate !== "1") {
    box.append(h("p", "hint", t("cardAnswerHint")));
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

const onTask = Object.assign((id: string) => {
  if (state.tasks.has(id) && rootId(id) !== state.view) openConversation(rootId(id));
  void select(id);
}, { label: (id: string) => isDevMode() ? `#${id}` : conversationLabel(id) });

/** The selected text inside a message, if the person selected part of it. */
function selectionIn(node: HTMLElement): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return "";
  const range = sel.getRangeAt(0);
  return node.contains(range.commonAncestorContainer) ? sel.toString().trim() : "";
}

function quoteAction(row: ThreadRow, li: HTMLElement, copySource?: string): HTMLElement {
  const bar = h("div", "m-actions");
  const cp = h("button", "small ghost") as HTMLButtonElement;
  cp.type = "button";
  const markCopy = (done: boolean) => {
    cp.title = done ? t("copied") : t("copy");
    cp.setAttribute("aria-label", cp.title);
    cp.replaceChildren(uiIcon(done ? "check" : "copy"));
  };
  markCopy(false);
  cp.onmousedown = (e) => e.preventDefault();
  cp.onclick = async (e) => {
    e.stopPropagation();
    const ok = await copyToClipboard(copySource ?? plain(row));
    if (!ok) return;
    markCopy(true);
    setTimeout(() => markCopy(false), 1500);
  };
  const b = h("button", "small ghost", t("quote")) as HTMLButtonElement;
  b.type = "button";
  b.title = getLang() === "zh" ? "引用消息，选中文字可只引用选中部分" : "Quote this message or the selected text";
  b.setAttribute("aria-label", t("quote"));
  b.replaceChildren(uiIcon("quote"));
  b.onmousedown = (e) => e.preventDefault();
  b.onclick = (e) => {
    e.stopPropagation();
    const part = selectionIn(li);
    setQuote({ rowId: row.id, author: row.author, taskId: row.taskId, text: part || plain(row) });
    window.getSelection()?.removeAllRanges();
  };
  bar.append(cp, b);
  return bar;
}

/**
 * The line under a message: its time, the button that changes what the message shows, and the two that
 * copy and quote it.
 *
 * The expand control sits outside the hover-revealed group on purpose: it changes what the person is
 * reading, so it cannot be something they have to go looking for. Copy and quote stay quiet until
 * hover — a permanent row of buttons reads louder than the message above it — and stay visible but
 * faded on a touch screen, which has no hover to reveal them.
 */
function messageMeta(row: ThreadRow, bar: HTMLElement, more: HTMLElement | null = null): HTMLElement {
  const meta = h("div", "m-meta");
  meta.append(h("span", "ts", clock(row.ts)));
  if (more) meta.append(more);
  meta.append(bar);
  return meta;
}

// A task can have several reports. Only expand the matching truncated one.
function reportText(shown: string, full: string | null): string {
  return full && shown.endsWith("…") && full.startsWith(shown.slice(0, -1)) ? full : shown;
}

/**
 * Which long answers the person has opened, by row or task.
 *
 * Kept outside the DOM because a row is rebuilt whenever its text changes: with the state in the row, a
 * message expanded while an answer streamed in collapsed itself again on the next event — the "it jumps
 * and loses my place" complaint this replaces. The board's answer uses the same object, keyed by task.
 */
const longOpen = new ExpandedRows();

/**
 * The abstract of an answer: the conclusion it claims, then each part's leading sentence.
 *
 * Everything here is a slice of the answer itself. Nothing summarises it in its own words, and the count
 * is printed so a reader knows how much the abstract is standing in for.
 */
function glanceNode(d: Digest): HTMLElement {
  const box = h("div", "glance");
  if (d.conclusion) {
    const c = h("div", "gl-conc");
    c.append(h("span", "gl-label", t("conclusion")), inline(d.conclusion, onTask));
    box.append(c);
  }
  if (d.parts.length) {
    // A glimpse, not a table of contents. A phone holds about half of what a desktop window does, so the
    // same twelve-part answer lists four parts here and six there; "the rest" is the honest answer for
    // the remainder, and the button below opens every one of them.
    const shown = window.innerWidth < 700 ? 4 : 6;
    const ol = h("ol", "gl-parts");
    for (const p of d.parts.slice(0, shown)) {
      const li = h("li", "gl-part");
      const text = h("span", "gl-part-text");
      if (p.title) text.append(h("b", "gl-part-title", p.title));
      if (p.lead) text.append(inline(p.lead, onTask));
      li.append(text);
      ol.append(li);
    }
    if (d.parts.length > shown) ol.append(h("li", "gl-more", t("moreParts", { n: d.parts.length - shown })));
    box.append(ol);
  }
  box.append(h("div", "gl-count", d.parts.length === 1 ? t("partSingle") : t("partsCount", { n: d.parts.length })));
  return box;
}

/**
 * The opening of a message with no structure to summarise.
 *
 * The label is not decoration: an opening paragraph shown without one reads as the whole answer, and the
 * difference between "this is a preview" and "this is the point" is the difference between a reader
 * trusting the screen and being misled by it.
 */
function previewNode(view: LongView): HTMLElement {
  const box = h("div", "lw-preview");
  const note = h("p", "lw-note");
  note.append(h("span", "lw-note-tag", t("previewTag")));
  note.append(document.createTextNode(" · " + t("previewNote", { n: view.chars.toLocaleString(getLang() === "zh" ? "zh-CN" : "en-US") })));
  // The ellipsis is rendered, never part of the text: the preview has to stay a prefix of the message, or
  // "expand" would be showing something the answer never said.
  box.append(note, markdown(view.preview + "\n\n…", onTask));
  return box;
}

/**
 * Renders an answer into [mount], collapsed when it is long, and returns the button that opens it.
 *
 * Only the mount is replaced. The time, the copy and quote controls and — for a recalled answer — the
 * sources that locate the original message live outside it, so opening the full text cannot take them
 * away, and the control the person pressed stays where they left it.
 *
 * The message's own top is the reading anchor. Expanding reveals the full text from its first line;
 * collapsing leaves the reader looking at the same sentence. Both are measured and corrected, because the
 * browser's scroll anchoring otherwise keeps whichever node it picked, which is how expanding a message
 * could scroll the conversation instead of growing it.
 */
function longAnswer(mount: HTMLElement, whole: string, options: { key: string; scroller: HTMLElement }): HTMLButtonElement | null {
  const view = longView(whole, window.innerWidth, getLang());
  if (view.kind === "full") {
    mount.replaceChildren(markdown(whole, onTask));
    return null;
  }
  const bodyId = "long-" + options.key.replace(/[^a-zA-Z0-9_-]+/g, "-");
  mount.id = bodyId;
  const closed = view.kind === "glance" ? glanceNode(view.digest!) : previewNode(view);
  const open = longOpen.has(options.key);
  mount.replaceChildren(open ? markdown(whole, onTask) : closed);
  const toggle = h("button", "small ghost r-more") as HTMLButtonElement;
  toggle.type = "button";
  toggle.setAttribute("aria-controls", bodyId);
  const label = (expanded: boolean) => (expanded ? (view.kind === "glance" ? t("showSummary") : t("showLess")) : t("showFull"));
  const paint = (expanded: boolean) => {
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.replaceChildren(uiIcon("chevron", "r-more-chev"), document.createTextNode(label(expanded)));
  };
  paint(open);
  toggle.onclick = () => {
    const expanded = !longOpen.has(options.key);
    longOpen.set(options.key, expanded);
    const anchor = mount.getBoundingClientRect().top;
    mount.replaceChildren(expanded ? markdown(whole, onTask) : closed);
    const moved = mount.getBoundingClientRect().top - anchor;
    if (moved) options.scroller.scrollTop += moved;
    paint(expanded);
  };
  return toggle;
}

/**
 * Where a recalled answer's sources are, as buttons that jump to the message they name.
 *
 * Outside the mount on purpose: the abstract is allowed to be short, but an answer that cannot be
 * checked is not an answer, so the way back to the original stays on screen whether the message is
 * collapsed or open.
 */
function sourcesRow(sourceLine: string, row: ThreadRow): HTMLElement | null {
  const box = h("div", "lw-src");
  const links = h("div", "lw-src-list");
  for (const match of sourceLine.matchAll(/(?:消息|message) #(\d+)/gi)) {
    const id = Number(match[1]);
    const link = h("button", "lw-src-chip") as HTMLButtonElement;
    link.type = "button";
    link.title = (getLang() === "zh" ? "查看消息" : "View message") + " #" + id;
    link.setAttribute("aria-label", link.title);
    link.append(h("span", "lw-src-n", "#" + id));
    link.onclick = () => {
      const source = state.rows.get(id);
      if (source && convOf(source) === convOf(row)) jumpTo(id, row.taskId);
      else if (!source) void loadContextAt(id, convOf(row)).catch(() => toast(t("settingsRequestFailed")));
    };
    links.append(link);
  }
  if (!links.childElementCount) return null;
  box.append(h("span", "lw-src-label", t("sourcesLabel")), links);
  return box;
}

const REPORT_HEADER = /^(?:Done|Idea|Blocked|Failed|Self-review): #t[0-9a-f]{10}\b/;

/** A row's text as the person reads it: a report without its "Done: #id title" line. */
function plain(row: ThreadRow): string {
  return row.kind === "report" && REPORT_HEADER.test(row.text) ? row.text.slice(row.text.indexOf("\n") + 1) : row.text;
}

/**
 * A person's own message.
 *
 * Not markdown: their asterisks and brackets are theirs. Only a URL is recognised, because a share
 * link printed whole is eight lines of query string that bury the sentence above it.
 */
function pText(text: string): HTMLElement {
  const div = h("div", "p-text");
  div.append(linkifyText(text));
  return div;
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
  node.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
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

/** Reuse the Library button and its input event so its own filter/refresh path stays authoritative. */
function openLibraryFromSearch(query: string): void {
  els.search.close();
  els.libraryBtn.click();
  state.libraryTag = null;
  els.libraryQ.value = query;
  els.libraryQ.dispatchEvent(new Event("input", { bubbles: true }));
  els.libraryQ.focus();
}

function renderSearch(view: SearchView): void {
  const groups: HTMLElement[] = [];
  if (view.conversations.length) {
    groups.push(h("h4", "", "Conversations"));
    const ul = h("ul", "search-list");
    for (const c of view.conversations) {
      const label = state.tasks.has(c.id) ? conversationLabel(c.id) : c.displayName ?? conversationName({ title: c.title, createdAt: 0 }, getLang());
      ul.append(searchNode(label, `${statusLabel(c.status)} · ${ago(c.updatedAt)}`, c.snippet, () => void openSearchHit(null, c.id, c.latestRowId)));
    }
    groups.push(ul);
  }
  if (view.library.length) {
    groups.push(h("h4", "", "Library"));
    const ul = h("ul", "search-list");
    for (const item of view.library) {
      let host = item.url;
      try {
        host = new URL(item.url).hostname;
      } catch {}
      const tags = item.tags.length ? ` · ${item.tags.map((tag) => `#${tag}`).join(" ")}` : "";
      ul.append(
        searchNode(
          item.title,
          `${host} · ${item.status.replace(/_/g, " ")}${tags}`,
          item.snippet,
          () => openLibraryFromSearch(item.title),
        ),
      );
    }
    groups.push(ul);
  }
  if (view.messages.length) {
    groups.push(h("h4", "", "Messages"));
    const ul = h("ul", "search-list");
    for (const m of view.messages) {
      const conv = m.conversationId && state.tasks.has(m.conversationId) ? conversationLabel(m.conversationId) : m.displayName ?? (m.conversationId ? conversationName({ title: m.conversationTitle ?? "", createdAt: 0 }, getLang()) : t("home"));
      ul.append(searchNode(conv, `${m.author === "person" ? "You" : "VicBot"} · ${ago(m.ts)} · message ${m.rowId}`, m.snippet, () => void openSearchHit(m.rowId, m.conversationId)));
    }
    groups.push(ul);
  }
  if (!groups.length) groups.push(h("p", "hint", "No matches."));
  els.searchResults.replaceChildren(...groups);
  const bits: string[] = [];
  if (view.conversations.length || view.messages.length || view.library.length) {
    bits.push(
      `${view.conversations.length} conversation${view.conversations.length === 1 ? "" : "s"} · ${view.messages.length} message${view.messages.length === 1 ? "" : "s"} · ${view.library.length} Library source${view.library.length === 1 ? "" : "s"}`,
    );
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
  openConversation(ctx.conversationId, { historyLoaded: true });
  if (ctx.conversationId) state.historyOlderId = ctx.hasOlder ? ctx.rows[0]?.id ?? null : null;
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

els.searchBtn.title = "Search conversations, messages and Library (⌘K / Ctrl-K)";
els.searchQ.placeholder = "Search conversations, messages and Library";
els.searchBtn.onclick = openSearchDialog;
els.searchClose.onclick = () => els.search.close();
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
  const name = conv ? conversationLabel(conv) : "";
  const alt = f.alt && state.tasks.get(f.alt);
  if (getLang() === "zh") {
    if (f.reason === "split") return "已另开会话";
    if (f.reason === "merged") return `已移到「${name}」`;
    if (f.decision === "continue") return `已续接「${name}」`;
    return f.decision === "new" && alt ? `已另开会话，可能与「${conversationLabel(alt.id)}」相关` : null;
  }
  if (f.reason === "split") return atHome() ? `Split into its own conversation, ${name}` : "Split into its own conversation";
  if (f.reason === "merged") return atHome() ? `Moved to ${name}` : "Moved here";
  const why = WHY[f.reason];
  if (f.decision === "continue") return why || f.resume ? `Continued ${name}` : null;
  if (f.decision !== "new") return null;
  if (why) return `New conversation, ${why}`;
  return f.reason === "new" && alt ? `New conversation. Related to ${conversationLabel(alt.id)}?` : null;
}

function frameChip(row: ThreadRow): HTMLElement | null {
  const f = row.frame;
  if (!f || f.reason === "chosen" || row.pointer?.startsWith("topic:")) return null;
  const alt = f.alt && state.tasks.get(f.alt);
  const text = frameText(row);
  if (!text) return null;
  const chip = h("div", "frame");
  const heading = h("span", "", text);
  const resume = f.resume;
  const recap = resume ? h("dl", "resume-card") : null;
  if (recap && resume) {
    const zh = getLang() === "zh";
    for (const [label, value] of [
      [zh ? "上次结论" : "Last conclusion", resume.conclusion ?? (zh ? "暂无记录" : "None recorded")],
      [zh ? "待确认事项" : "Pending", resume.pending.join(zh ? "、" : " · ") || (zh ? "暂无记录" : "None recorded")],
      [zh ? "本轮处理" : "This turn", resume.next],
    ]) {
      if (value) recap.append(h("dt", "", label ?? ""), h("dd", "", displayReferences(value)));
    }
  }
  chip.append(heading);
  if (recap) chip.append(recap);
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
    return b;
  };
  if (state.meta?.you.scope !== "notify") {
    if (f.decision !== "new") {
      const split = move("new", getLang() === "zh" ? "另开会话" : "Start a new conversation");
      split.dataset.reframe = "new";
      if (f.reason === "followup" || f.reason === "similar" || f.reason === "context") {
        const other = h("button", "small ghost", getLang() === "zh" ? "改到其他会话" : "Move to another conversation") as HTMLButtonElement;
        other.type = "button";
        other.dataset.reframe = "pick";
        other.onclick = (event) => {
          event.stopPropagation();
          const picker = h("div", "frame-picker");
          picker.setAttribute("role", "dialog");
          picker.setAttribute("aria-label", getLang() === "zh" ? "选择其他会话" : "Choose another conversation");
          const choices = [...state.tasks.values()].filter((task) => task.id === task.rootId && !task.meta.mergedInto && task.status !== "cancelled" && task.id !== f.taskId).sort((left, right) => lastTouched(right.id) - lastTouched(left.id));
          const input = h("input") as HTMLInputElement;
          input.type = "search";
          input.placeholder = getLang() === "zh" ? "搜索会话标题或目标" : "Search conversation titles or goals";
          input.setAttribute("aria-label", input.placeholder);
          const options = h("div", "frame-picker-options");
          const renderChoices = () => {
            const query = input.value.trim().toLowerCase();
            const matches = choices.filter((task) => !query || `${task.title}\n${task.goal}`.toLowerCase().includes(query));
            options.replaceChildren(...(matches.length ? matches.slice(0, 30).map((task) => {
              const option = h("button", "frame-picker-option") as HTMLButtonElement;
              option.type = "button";
              option.textContent = conversationLabel(task.id);
              option.onclick = () => {
                picker.remove();
                void (async () => {
                  try {
                    const result = await send<{ row?: ThreadRow }>({ type: "reframe", rowId: row.id, to: task.id });
                    if (result.row) {
                      state.rows.set(result.row.id, result.row);
                      if (atHome()) renderThread();
                      landed(convOf(result.row));
                    }
                  } catch (err) {
                    toast((err as Error).message);
                  }
                })();
              };
              return option;
            }) : [h("p", "hint", getLang() === "zh" ? "没有匹配的会话。" : "No matching conversation.")]));
          };
          input.oninput = renderChoices;
          const close = h("button", "small ghost", getLang() === "zh" ? "关闭" : "Close") as HTMLButtonElement;
          close.type = "button";
          close.onclick = () => picker.remove();
          picker.append(input, options, close);
          renderChoices();
          chip.replaceChildren(heading, ...(recap ? [recap] : []), picker, other, split);
          input.focus();
        };
        chip.append(other);
      }
    }
    if (alt && f.alt !== f.taskId) move(alt.id, `${getLang() === "zh" ? "移到" : "Move to "}${conversationLabel(alt.id)}`);
  }
  return chip;
}

/** The engine writes its own status lines in English; show the deterministic ones in the UI language. */
function hostRowText(row: ThreadRow): string {
  if (row.kind !== "status" || getLang() !== "zh") return row.text;
  const started = /^Started #(t[0-9a-f]{10}): ([\w ·]+?)\. I'll report when it's done\.$/.exec(row.text);
  return started ? t("startedStatus", { id: started[1]!, plan: started[2]! }) : row.text;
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
    holder.append(pText(row.text));
    const files = msgFiles(row.attachments, row.taskId);
    if (files) holder.append(files);
    holder.append(messageMeta(row, quoteAction(row, holder)));
    if (!chip) return li;
    const wrap = h("li", "person-wrap");
    wrap.dataset.row = String(row.id);
    li.removeAttribute("data-row");
    wrap.append(holder, chip);
    return wrap;
  }
  const headedReport = row.kind === "report" && REPORT_HEADER.test(row.text);
  const kind = headedReport ? `report ${/^Done|^Self-review/.test(row.text) ? "done" : /^Idea/.test(row.text) ? "done idea" : /^Blocked/.test(row.text) ? "blocked" : "failed"}` : row.kind === "report" ? "say" : row.kind;
  const li = h("li", `host ${kind}`);
  li.dataset.row = String(row.id);
  if (!headedReport) {
    const body = h("div", "h-text");
    const shown = hostRowText(row);
    const full = row.kind === "report" && row.taskId ? state.tasks.get(row.taskId)?.result : null;
    const fullText = full ? full.replace(/<verdict>[\s\S]*?<\/verdict>/g, "").trim() : "";
    const bar = quoteAction(row, li, reportText(shown, fullText));
    const recalled = row.pointer?.startsWith("topic:") && row.taskId && row.pointer !== "topic:clarify";
    const sourceLine = recalled ? shown.match(/^(?:依据：|Sources: )((?:(?:消息|message) #\d+(?:、|, )?)+)$/mi) : null;
    const reading = sourceLine ? shown.replace(sourceLine[0], "").trim() : shown;
    // The text lives in its own element because expanding replaces it; the sources below sit outside it and
    // are therefore still there when the full answer is open.
    const mount = h("div", "h-body");
    body.append(mount);
    const more = longAnswer(mount, reportText(reading, fullText || null), { key: "row:" + row.id, scroller: els.thread });
    const sources = sourceLine ? sourcesRow(sourceLine[0], row) : null;
    if (sources) body.append(sources);
    li.append(body, messageMeta(row, bar, more));
    const offer = keywordOffer(row, { h, api });
    if (offer) li.append(offer);
    return li;
  }
  const nl = row.text.indexOf("\n");
  const head = h("div", "r-head");
  const first = nl < 0 ? row.text : row.text.slice(0, nl);
  const inside = !!row.taskId && convOf(row) === state.view;
  head.append(inside ? h("span", "r-state", first.split(":")[0]!) : linked(first));
  const body = h("div", "r-body");
  const summary = nl < 0 ? "" : row.text.slice(nl + 1);
  const full = row.taskId ? state.tasks.get(row.taskId)?.result : null;
  const fullText = full ? full.replace(/<verdict>[\s\S]*?<\/verdict>/g, "").trim() : "";
  const bar = quoteAction(row, li, reportText(summary, fullText));
  const mount = h("div", "r-body-text");
  body.append(mount);
  const more = longAnswer(mount, reportText(summary, fullText || null), { key: "row:" + row.id, scroller: els.thread });
  li.append(head, body, messageMeta(row, bar, more));
  const offer = keywordOffer(row, { h, api });
  if (offer) li.append(offer);
  return li;
}

/** Where the progress card goes: after the newest message that started a turn. */
function turnStart(rows: ThreadRow[]): ThreadRow | null {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.author === "person" && rows[i]!.frame?.decision !== "ack") return rows[i]!;
  return null;
}

function viewRows(): ThreadRow[] {
  return [...state.rows.values()].filter((r) => r.delivery !== "suppressed" && shows(r)).sort((a, b) => a.id - b.id);
}

interface RenderedThreadEntry {
  row: ThreadRow;
  node: HTMLElement;
}

type ThreadRenderEntry = RenderedThreadEntry | { tag: string; node: HTMLElement } | { note: string };

const threadNodes = new Map<number, HTMLElement>();
let threadRenderEntries: ThreadRenderEntry[] = [];
let threadLeading: HTMLElement[] = [];
let threadTrailing: HTMLElement[] = [];
const THREAD_PAGE_SIZE = 40;
const olderMore = h("li", "load-more");
const olderMoreButton = h("button", "small ghost") as HTMLButtonElement;
olderMoreButton.type = "button";
olderMoreButton.onclick = () => void showOlderThread();
olderMore.append(olderMoreButton);

let viewAnimation = 0;
let renderedViewKey = "";

function currentViewKey(): string {
  return `${getLang()}:${isDevMode() ? 1 : 0}:${getEdition()}:${getActiveProject()}:${state.view ?? ""}:${state.fresh ? 1 : 0}`;
}

function animateView(view: HTMLElement): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const animation = ++viewAnimation;
  view.classList.remove("view-enter");
  void view.offsetWidth;
  view.classList.add("view-enter");
  window.setTimeout(() => {
    if (viewAnimation === animation) view.classList.remove("view-enter");
  }, 360);
}

function renderedRowNode(row: ThreadRow): HTMLElement | null {
  let node = threadNodes.get(row.id) ?? null;
  if (!node) {
    node = threadNode(row);
    if (node) threadNodes.set(row.id, node);
  }
  return node;
}

function renderedThreadEntries(rows: ThreadRow[], taskView: Task | null, pending: Activity[], after: Map<number, Activity>): ThreadRenderEntry[] {
  const entries: ThreadRenderEntry[] = [];
  let lastTagEntry: string | null = null;
  if (taskView && !rows.some((row) => row.author === "person")) {
    const li = h("li", "person");
    li.append(pText(taskView.goal));
    entries.push({ node: li, row: { id: -1 } as ThreadRow });
  }
  for (const row of rows) {
    const conv = convOf(row);
    if (atHome() && conv && conv !== lastTagEntry) {
      const tag = convTag(conv);
      entries.push({ tag: conv, node: tag });
    }
    lastTagEntry = conv;
    const note = state.contextNote;
    const mine = !atHome() && note && note.conv === state.view ? note : null;
    if (mine && row.id === mine.firstId && mine.hasOlder && typeof mine.olderId === "number" && !state.rows.has(mine.olderId)) {
      entries.push({ note: "… older messages in this conversation are not loaded." });
    }
    const node = renderedRowNode(row);
    if (node) entries.push({ row, node });
    const a = after.get(row.id);
    if (a) entries.push({ row, node: a.el });
    if (mine && row.id === mine.lastId && mine.hasNewer && typeof mine.newerId === "number" && !state.rows.has(mine.newerId)) {
      entries.push({ note: "… messages between this window and the newest loaded ones are not loaded; the latest appear below." });
    }
  }
  for (const a of pending) {
    if (!taskView) {
      entries.push({ row: { id: -1 } as ThreadRow, node: a.el });
      continue;
    }
    const anchor = anchorOf(rows).anchor;
    const at = anchor === undefined ? entries.length : entries.findIndex((entry) => "row" in entry && entry.row.id === anchor) + 1;
    entries.splice(at < 0 ? entries.length : at, 0, { row: { id: -1 } as ThreadRow, node: a.el });
  }
  return entries;
}

function threadEntryNode(entry: ThreadRenderEntry): HTMLElement {
  if ("tag" in entry) return entry.node;
  if ("note" in entry) return h("li", "context-note", entry.note);
  return entry.node;
}

/**
 * Whether two versions of a row would render the same.
 *
 * The keyword offer counts: it is created a moment after the answer it rides on, and answered later
 * still, and both are published as the same row id. Leaving it out here makes the picker invisible to
 * a page that is already open — the diff says "nothing changed", so the node is never rebuilt.
 */
function sameRow(a: ThreadRow, b: ThreadRow): boolean {
  return a.text === b.text && a.ts === b.ts && a.author === b.author && a.kind === b.kind && a.delivery === b.delivery && a.taskId === b.taskId && a.cardId === b.cardId && a.pointer === b.pointer && JSON.stringify(a.quote) === JSON.stringify(b.quote) && JSON.stringify(a.frame) === JSON.stringify(b.frame) && JSON.stringify(a.attachments) === JSON.stringify(b.attachments) && JSON.stringify(a.keywords ?? null) === JSON.stringify(b.keywords ?? null);
}

function sameEntry(a: ThreadRenderEntry, b: ThreadRenderEntry): boolean {
  if ("note" in a || "note" in b) return "note" in a && "note" in b && a.note === b.note;
  if ("tag" in a || "tag" in b) return "tag" in a && "tag" in b && a.tag === b.tag;
  if (a.row.id <= 0 || b.row.id <= 0) return a.node === b.node;
  return a.row.id === b.row.id && sameRow(a.row, b.row) && a.node === b.node;
}

function currentThreadKey(): string {
  const task = state.view ? state.tasks.get(state.view) : null;
  return `${getLang()}:${isDevMode() ? 1 : 0}:${state.view ?? ""}:${state.fresh ? 1 : 0}:${state.sending ? 1 : 0}:${task?.goal ?? ""}:${state.contextNote ? `${state.contextNote.firstId}/${state.contextNote.lastId}/${state.contextNote.hasOlder}/${state.contextNote.hasNewer}` : ""}`;
}

function refreshRenderedThreadRow(row: ThreadRow): void {
  const node = threadNodes.get(row.id);
  if (!node) return;
  const entry = threadRenderEntries.find((item) => "row" in item && item.row.id === row.id);
  if (entry && "row" in entry && sameRow(entry.row, row)) return;
  const updated = threadNode(row);
  if (!updated) return;
  threadNodes.set(row.id, updated);
  node.replaceWith(updated);
  if (entry && "row" in entry) entry.node = updated;
}

function hiddenOlderRows(): number {
  return atHome() ? Math.max(0, viewRows().filter((row) => !isRedundantStartedRow(row)).length - state.homeLimit) : 0;
}

function updateOlderMore(hidden: number): void {
  const available = hidden > 0 || state.historyOlderId !== null;
  olderMore.hidden = !available;
  olderMoreButton.disabled = state.historyBusy || !available;
  olderMoreButton.textContent = t("showOlder", { n: hidden || THREAD_PAGE_SIZE });
  olderMoreButton.setAttribute("aria-busy", String(state.historyBusy));
}

function mergeThreadPage(page: ThreadPageView): void {
  for (const task of page.tasks) {
    const have = state.tasks.get(task.id);
    if (!have || task.updatedAt >= have.updatedAt) state.tasks.set(task.id, task);
  }
  for (const row of page.rows) {
    state.rows.set(row.id, row);
    state.lastThread = Math.max(state.lastThread, row.id);
    const conv = convOf(row);
    if (conv) state.touched.set(conv, Math.max(state.touched.get(conv) ?? 0, row.ts));
  }
}

/** A conversation outside the initial feed opens on its newest page, not an empty shell. */
async function loadLatestConversation(id: string): Promise<void> {
  try {
    const page = await api<ThreadPageView>(`/v1/thread/page?before=${THREAD_PAGE_SIZE}&conversation=${encodeURIComponent(id)}`);
    if (state.view !== id) return;
    mergeThreadPage(page);
    const loaded = viewRows().filter((row) => convOf(row) === id);
    state.historyOlderId = page.hasOlder ? loaded[0]?.id ?? null : null;
    renderThread(false);
  } catch (err) {
    if (state.view === id) toast(`${t("settingsRequestFailed")} ${(err as Error).message}`);
  }
}

/** Reveal locally held rows first; only then ask the daemon for another bounded page. */
async function showOlderThread(): Promise<void> {
  if (state.historyBusy) return;
  const hidden = hiddenOlderRows();
  if (!hidden && state.historyOlderId === null) return;
  const view = state.view;
  const fresh = state.fresh;
  const cursor = state.historyOlderId;
  state.historyBusy = true;
  updateOlderMore(hidden);
  try {
    if (hidden) {
      state.homeLimit += Math.min(THREAD_PAGE_SIZE, hidden);
    } else if (cursor !== null) {
      const page = await api<ThreadPageView>(`/v1/thread/page?before=${THREAD_PAGE_SIZE}&anchor=${cursor}${view ? `&conversation=${encodeURIComponent(view)}` : ""}`);
      if (view !== state.view || fresh !== state.fresh) return;
      mergeThreadPage(page);
      state.historyOlderId = page.hasOlder ? page.olderId : null;
      if (atHome()) state.homeLimit += page.rows.length || THREAD_PAGE_SIZE;
    }
    renderThread(false);
  } catch (err) {
    toast(`${t("settingsRequestFailed")} ${(err as Error).message}`);
  } finally {
    state.historyBusy = false;
    updateOlderMore(hiddenOlderRows());
  }
}

/** Prepend a pure older-page expansion without touching any existing message node. */
function prependThreadEntries(entries: ThreadRenderEntry[], stick: boolean): boolean {
  const oldFirst = threadRenderEntries.find((entry) => "row" in entry);
  if (!oldFirst || "note" in oldFirst) return false;
  const oldFirstIndex = threadRenderEntries.indexOf(oldFirst);
  const at = entries.findIndex((entry) => sameEntry(entry, oldFirst));
  if (at < 0 || entries.length - at !== threadRenderEntries.length) return false;
  for (let i = 0; i < threadRenderEntries.length; i++) {
    if (!sameEntry(threadRenderEntries[i]!, entries[at + i]!)) {
      return false;
    }
  }
  const previous = oldFirstIndex > 0 ? threadRenderEntries[oldFirstIndex - 1] : undefined;
  const incoming = at > 0 ? entries[at - 1] : undefined;
  const sharedBoundary = previous && "tag" in previous && incoming && "tag" in incoming && previous.tag === incoming.tag;
  const count = sharedBoundary ? at - 1 : at;
  const before = sharedBoundary && previous && "tag" in previous ? previous.node : oldFirst.node;
  const top = oldFirst.node.getBoundingClientRect().top;
  const fragment = document.createDocumentFragment();
  for (const entry of entries.slice(0, count)) fragment.append(threadEntryNode(entry));
  before.before(fragment);
  threadRenderEntries = [...entries.slice(0, count), ...threadRenderEntries];
  if (!stick) els.thread.scrollTop += oldFirst.node.getBoundingClientRect().top - top;
  return true;
}

/** Reconcile only changed rows. Existing Markdown, disclosures and activity cards stay intact. */
function reconcileThread(entries: ThreadRenderEntry[], rebuild: boolean): void {
  if (rebuild) {
    els.thread.replaceChildren(...threadLeading, ...entries.map(threadEntryNode), ...threadTrailing);
    threadRenderEntries = entries;
    return;
  }
  const old = threadRenderEntries;
  let prefix = 0;
  while (prefix < old.length && prefix < entries.length) {
    const a = old[prefix]!;
    const b = entries[prefix]!;
    if ("row" in a && "row" in b && a.row.id === b.row.id && sameRow(a.row, b.row)) {
      if (a.node !== b.node) {
        const current = els.thread.children[prefix];
        if (current) current.replaceWith(b.node);
      }
      prefix++;
      continue;
    }
    if ("tag" in a && "tag" in b && a.tag === b.tag) {
      refreshConvTag(a.node, a.tag);
      b.node = a.node;
      prefix++;
      continue;
    }
    if ("note" in a && "note" in b && a.note === b.note) {
      prefix++;
      continue;
    }
    break;
  }
  if (prefix === old.length && prefix === entries.length) {
    for (const node of threadLeading) if (!node.isConnected) els.thread.prepend(node);
    for (const node of threadTrailing) if (!node.isConnected) els.thread.append(node);
    return;
  }
  let oldEnd = old.length;
  let newEnd = entries.length;
  while (oldEnd > prefix && newEnd > prefix) {
    const a = old[oldEnd - 1]!;
    const b = entries[newEnd - 1]!;
    if ("row" in a && "row" in b && a.row.id === b.row.id && sameRow(a.row, b.row)) {
      oldEnd--;
      newEnd--;
      continue;
    }
    if ("tag" in a && "tag" in b && a.tag === b.tag) {
      refreshConvTag(a.node, a.tag);
      b.node = a.node;
      oldEnd--;
      newEnd--;
      continue;
    }
    if ("note" in a && "note" in b && a.note === b.note) {
      oldEnd--;
      newEnd--;
      continue;
    }
    break;
  }
  const focus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const focusedRow = focus?.closest<HTMLElement>("[data-row]")?.dataset.row;
  const focusedId = focus?.id;
  const focusedCard = focus?.closest<HTMLElement>("[data-card-row]")?.dataset.cardRow;
  const firstEntry = old[0];
  const firstNode = firstEntry && !("note" in firstEntry) ? firstEntry.node : null;
  const firstTop = firstNode?.getBoundingClientRect().top;
  const selection = window.getSelection();
  const ranges = selection && !selection.isCollapsed && focus ? [...Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())] : [];
  const fragment = document.createDocumentFragment();
  for (let i = prefix; i < newEnd; i++) fragment.append(threadEntryNode(entries[i]!));
  const children = [...els.thread.children];
  const retainedEntry = old[oldEnd];
  const retainedNext = retainedEntry && !("note" in retainedEntry) ? retainedEntry.node : null;
  const offset = threadLeading.length;
  for (let i = prefix; i < oldEnd; i++) children[offset + i]?.remove();
  const before = retainedNext?.isConnected ? retainedNext : threadTrailing.find((node) => node.isConnected) ?? null;
  if (before) els.thread.insertBefore(fragment, before);
  else els.thread.append(fragment);
  if (focus && (focusedId || focusedCard) && !focus.isConnected) {
    const target = focusedId ? document.getElementById(focusedId) : focusedCard ? els.thread.querySelector<HTMLElement>(`[data-card-row="${focusedCard}"] button, [data-card-row="${focusedCard}"] input, [data-card-row="${focusedCard}"] select`) : null;
    target?.focus({ preventScroll: true });
  }
  if (firstTop !== undefined && firstNode?.isConnected) {
    const moved = firstNode.getBoundingClientRect().top - firstTop;
    if (moved) els.thread.scrollTop += moved;
  }
  selection?.removeAllRanges();
  for (const range of ranges) selection?.addRange(range);
  threadRenderEntries = entries;
  for (const node of threadLeading) if (!node.isConnected) els.thread.prepend(node);
  for (const node of threadTrailing) if (!node.isConnected) els.thread.append(node);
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
  const li = h("li", "conv-tag");
  li.dataset.conv = id;
  const button = h("button", "ghost small") as HTMLButtonElement;
  button.type = "button";
  button.title = "Open this conversation";
  button.onclick = () => openConversation(id);
  li.append(button);
  refreshConvTag(li, id);
  return li;
}

function refreshConvTag(node: HTMLElement, id: string): void {
  const task = state.tasks.get(id);
  const button = node.querySelector<HTMLButtonElement>("button");
  if (!button) return;
  button.replaceChildren(h("span", `dot ${task?.status ?? ""}`), h("span", "", conversationLabel(id)));
}

/** The conversation of the last message on screen in Home, so a live message knows whether it needs a label. */
let lastTag: string | null = null;

/** First-run Home: a calm starting point instead of an empty thread and a bare composer. */
function welcomeNode(): HTMLElement {
  const li = h("li", "host status welcome");
  const starts: [string, string][] = [
    [t("startExplore"), t("startExplorePrompt")],
    [t("startBuild"), t("startBuildPrompt")],
    [t("startStatus"), "/status"],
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
  const work = isWorkEdition();
  const startRow = h("div", "welcome-starts");
  startRow.append(...buttons);
  li.append(
    uiIcon(work ? "folder" : "brand", "welcome-mark"),
    h("h2", "welcome-title", work ? t("workWelcomeTitle") : t("welcomeTitle")),
    h("p", "welcome-sub", work ? t("workWelcomeSub") : isDevMode() ? t("welcomeSubDev") : t("welcomeSubSimple")),
    startRow,
  );
  return li;
}

function conversationPreview(task: Task): string {
  const latest = viewRows()
    .filter((row) => convOf(row) === task.id && (row.author === "host" || !task.result))
    .at(-1);
  if (latest?.kind === "status") {
    const lastStep = activity.get(task.id)?.steps.at(-1);
    const step = getLang() === "zh" ? lastStep?.chinese ?? lastStep?.text : lastStep?.text;
    if (step) return step;
  }
  const text = latest?.text ?? task.result ?? task.goal;
  return displayReferences(text
    .replace(/^[^\n]*#[tt][0-9a-f]{10}[^\n]*\n?/, "")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim());
}

function homeTaskRow(task: Task, kind: "active" | "attention" | "recent"): HTMLButtonElement {
  const attention = kind === "attention";
  const running = ["working", "verifying", "queued"].includes(task.status);
  const button = h("button", `home-task-row ${kind}`) as HTMLButtonElement;
  button.type = "button";
  button.dataset.task = task.id;
  button.setAttribute("aria-label", `${t("homeContinue")} ${conversationLabel(task.id)}`);
  const main = h("span", "home-task-main");
  const heading = h("span", "home-task-heading");
  heading.append(h("span", `dot ${task.status}`), h("strong", "", conversationLabel(task.id)));
  const preview = conversationPreview(task);
  if (preview && (kind === "recent" || running || attention)) main.append(heading, h("span", "home-task-preview", preview));
  else main.append(heading);
  const side = h("span", "home-task-side");
  side.append(h("time", "", ago(lastTouched(task.id))), h("span", "home-task-open", t("homeContinue")));
  button.append(main, side);
  button.title = task.goal;
  button.onclick = () => openConversation(task.id);
  return button;
}

function homeSection(title: string, count: number | null, rows: HTMLElement[], empty: string): HTMLElement {
  const section = h("section", "home-section");
  const head = h("div", "home-section-head");
  const heading = h("h3");
  heading.append(document.createTextNode(title));
  if (count !== null) heading.append(h("span", "home-count", String(count)));
  head.append(heading);
  if (rows.length) {
    const list = h("div", "home-task-list");
    list.append(...rows);
    section.append(head, list);
  } else {
    section.append(head, h("p", "home-empty", empty));
  }
  return section;
}

let homeAnswer: ThreadRow | null = null;
function homeDashboardNode(): HTMLElement {
  const page = h("li", "host home-dashboard");
  const inner = h("div", "home-canvas");
  const intro = h("header", "home-intro");
  intro.append(h("h2", "welcome-title", isWorkEdition() ? t("workWelcomeTitle") : t("welcomeTitle")));
  const tasks = [...state.tasks.values()]
    .filter((task) => visible(task) && (!task.parentId || !state.tasks.has(task.parentId)) && taskMatchesEdition(task, getEdition(), getActiveProject()))
    .sort((a, b) => lastTouched(b.id) - lastTouched(a.id));
  const attention = tasks.filter((task) => ["waiting_input", "waiting_approval", "needs_route", "blocked"].includes(task.status));
  const active = tasks.filter((task) => !FINAL.includes(task.status) && !["waiting_input", "waiting_approval", "needs_route"].includes(task.status));
  const recent = tasks.find((task) => task.status === "done");
  inner.append(intro);
  const main = h("div", "home-main");
  const locating = [...state.cards.values()].filter((card) => card.status === "open" && card.data?.triageLocate === "1");
  const pendingLocate = [...state.tasks.values()].some((task) => task.role === "triage" && task.meta.triageDone !== "1" && task.meta.triageAllowFrame === "1" && ["queued", "working"].includes(task.status));
  if (homeAnswer) main.append(h("p", "home-reply", homeAnswer.text));
  if (locating.length) {
    const panel = h("section", "home-locating");
    panel.append(h("h3", "", getLang() === "zh" ? "正在定位会话" : "Locating the conversation"), h("p", "hint", getLang() === "zh" ? "消息还没有归入新会话。请选择续接原会话，或另开会话并引用旧资料。" : "Your message has not started a new conversation yet. Choose an earlier conversation or start a new one that cites the old material."));
    panel.append(...locating.map(cardNode));
    main.append(panel);
  } else if (pendingLocate) {
    const status = h("div", "home-searching", getLang() === "zh" ? "正在查找相关对话" : "Finding the conversation");
    status.setAttribute("role", "status");
    status.append(workDots());
    main.append(status);
  }
  if (!homeAnswer && !locating.length && !pendingLocate) {
    const resume = attention[0] ?? active[0] ?? recent;
    if (resume) {
      const kind = attention.length ? "attention" : active.length ? "active" : "recent";
      const heading = kind === "attention" ? t("homeNeedsYou") : kind === "active" ? t("homeActive") : t("homeContinue");
      main.append(homeSection(heading, null, [homeTaskRow(resume, kind)], ""));
    }
  }
  inner.classList.add("single");
  inner.append(main);
  page.append(inner);
  return page;
}

/** The live activity already shows the status of an accepted task. */
function isRedundantStartedRow(row: ThreadRow): boolean {
  if (row.author !== "host" || row.kind !== "status" || !/^Started #t[0-9a-f]{10}\b/.test(row.text)) return false;
  return !isDevMode() && !!row.taskId && state.tasks.has(row.taskId);
}

function nearLatest(): boolean {
  return els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight <= 64;
}

const latestButton = $("jump-latest");
function syncLatestButton(): void {
  latestButton.hidden = !state.view || nearLatest();
}
latestButton.onclick = () => {
  els.thread.scrollTo({ top: els.thread.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
};
els.thread.addEventListener("scroll", syncLatestButton, { passive: true });
new ResizeObserver(syncLatestButton).observe(els.thread);
new ResizeObserver(() => {
  host.style.setProperty("--composer-height", els.form.offsetHeight + "px");
}).observe(els.form);
new MutationObserver(syncLatestButton).observe(els.thread, { childList: true, subtree: true });

function renderThread(toBottom = false): void {
  if (atHome()) {
    const wasDashboard = els.thread.classList.contains("home-view");
    const key = currentThreadKey();
    const switching = currentViewKey() !== renderedViewKey;
    // The previous render's trailing nodes are still in the DOM; without this copy the list has
    // already been replaced by the new one below, so nothing is ever removed.
    const previousTrailing = threadTrailing;
    threadNodes.clear();
    threadRenderEntries = [];
    threadLeading = [];
    threadTrailing = [];
    const dashboard = homeDashboardNode();
    const trailing: HTMLElement[] = [];
    if (state.sending) trailing.push(sendingNode());
    if (draftNotices.length) trailing.push(...draftNotices.splice(0).map((notice) => h("li", "host status draft-notice", notice)));
    threadTrailing = trailing;
    els.thread.classList.add("home-view");
    host.classList.add("at-home");
    const existing = els.thread.querySelector<HTMLElement>(":scope > .home-dashboard");
    if (existing) {
      existing.replaceWith(dashboard);
      // The dashboard is replaced in place, so a trailing node from the previous render (the sending
      // indicator, a draft notice) would otherwise stay connected and every repaint would add another.
      for (const node of previousTrailing) if (!trailing.includes(node)) node.remove();
    } else els.thread.replaceChildren(dashboard, ...trailing);
    for (const node of trailing) if (!node.isConnected) els.thread.append(node);
    threadIndexUi.refresh();
    if (!wasDashboard) els.thread.scrollTop = 0;
    state.threadKey = key;
    renderedViewKey = currentViewKey();
    if (switching) animateView(els.thread);
    return;
  }
  els.thread.classList.remove("home-view");
  host.classList.remove("at-home");
  const stick = toBottom || nearLatest();
  const key = currentThreadKey();
  const rebuild = key !== state.threadKey;
  const switching = currentViewKey() !== renderedViewKey;
  const allRows = viewRows().filter((r) => !isRedundantStartedRow(r));
  if (rebuild) {
    threadNodes.clear();
    threadRenderEntries = [];
    threadLeading = [];
    threadTrailing = [];
  }
  const hiddenCount = hiddenOlderRows();
  const rows = hiddenCount > 0 ? allRows.slice(hiddenCount) : allRows;
  const taskView = state.view ? state.tasks.get(state.view) ?? null : null;
  const live: { a: Activity; turn: ThreadRow | null }[] = [];
  const after = new Map<number, Activity>();
  const pending: Activity[] = [];
  const place = (conv: Task) => {
    const a = ensureActivity(conv);
    const { turn, anchor } = anchorOf(rows.filter((row) => convOf(row) === conv.id));
    live.push({ a, turn });
    if (anchor !== undefined) after.set(anchor, a);
    else pending.push(a);
  };
  if (taskView) place(taskView);
  const entries = renderedThreadEntries(rows, taskView, pending, after);
  updateOlderMore(hiddenCount);
  threadLeading = [olderMore];
  const trailing: HTMLElement[] = [];
  if (state.sending) trailing.push(sendingNode());
  if (draftNotices.length) trailing.push(...draftNotices.splice(0).map((notice) => h("li", "host status draft-notice", notice)));
  if (state.fresh && !state.sending) trailing.push(welcomeNode());
  if (!rebuild) for (const node of threadTrailing) if (!trailing.includes(node)) node.remove();
  threadTrailing = trailing;
  state.threadKey = key;
  renderedViewKey = currentViewKey();
  const prepended = !rebuild && prependThreadEntries(entries, stick);
  if (!prepended) reconcileThread(entries, rebuild);
  else updateOlderMore(hiddenCount);
  const lastTagEntry = [...entries].reverse().find((entry) => "row" in entry && entry.row.id > 0);
  lastTag = lastTagEntry && "row" in lastTagEntry ? convOf(lastTagEntry.row) : null;
  for (const { a, turn } of live) {
    a.turnAt = turn?.ts ?? 0;
    if (!a.el.isConnected) continue;
    renderActivity(a);
  }
  if (stick) els.thread.scrollTop = els.thread.scrollHeight;
  threadIndexUi.refresh();
  if (switching) animateView(els.thread);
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

type SendResult = { task?: Task; note?: Note; row?: ThreadRow; answer?: ThreadRow; traceId?: string };

/** Show accepted work immediately; the next stream event only has to correct this placeholder. */
function rememberAccepted(result: SendResult): void {
  if (result.task) state.tasks.set(result.task.id, result.task);
  if (!result.row) return;
  const conv = convOf(result.row) ?? (result.task ? rootId(result.task.id) : null);
  const willWork = (!!result.note && result.note.mode !== "fold") || (!!result.task && !FINAL.includes(result.task.status));
  if (conv && willWork) {
    const task = state.tasks.get(conv);
    if (task) {
      const a = ensureActivity(task);
      a.pendingAt = Date.now();
      a.pendingAfterRow = result.row.id;
      a.pendingFromUpdatedAt = task.updatedAt;
    }
  }
  addThread(result.row, true);
  if (validThreadRow(result.answer)) {
    if (!result.answer.taskId && atHome()) homeAnswer = result.answer;
    addThread(result.answer, true);
  }
}

function settlePending(a: Activity): void {
  a.pendingAt = 0;
  a.pendingAfterRow = 0;
  a.pendingFromUpdatedAt = 0;
}

function addThread(row: ThreadRow, toBottom = false): void {
  // The answer to a queued request arrives here. This is the moment to say it was rendered, and the
  // only moment: the request it belongs to was remembered when the response named its trace.
  if (row.author === "host" && (row.kind === "report" || row.kind === "say")) noteAnsweredRow(row);
  const known = state.rows.has(row.id);
  state.rows.set(row.id, row);
  state.lastThread = Math.max(state.lastThread, row.id);
  const conv = convOf(row);
  if (atHome()) {
    if (!conv && row.author === "host" && row.delivery !== "suppressed" && row.kind === "say") homeAnswer = row;
    if (conv) state.touched.set(conv, Math.max(state.touched.get(conv) ?? 0, row.ts));
    renderThread();
    renderListSoon();
    return;
  }
  if (conv && row.author === "host" && (row.kind === "report" || row.kind === "say" || row.kind === "card")) {
    const a = activity.get(conv);
    if (a && row.id >= a.pendingAfterRow) {
      settlePending(a);
    }
  }
  if (conv) state.touched.set(conv, Math.max(state.touched.get(conv) ?? 0, row.ts));
  if (known) {
    refreshRenderedThreadRow(row);
    return;
  }
  if (!shows(row)) {
    if (row.author === "host" && row.delivery !== "suppressed" && (row.kind === "report" || row.kind === "card" || row.kind === "say")) state.unread.set(conv ?? "", (state.unread.get(conv ?? "") ?? 0) + 1);
    renderListSoon();
    return;
  }
  const stick = toBottom || nearLatest();
  if (row.author === "person" && row.frame?.decision !== "ack") return renderThread(toBottom);
  if (row.author === "host" && row.kind === "status" && /^Started #/.test(row.text)) return renderThread();
  const node = threadNode(row);
  if (!node) return;
  node.classList.add("new-message");
  threadNodes.set(row.id, node);
  // The node exists now: a watch that was waiting for this row can measure it.
  checkTraceWatches();
  if (atHome() && conv && conv !== lastTag) els.thread.append(convTag(conv));
  if (atHome()) lastTag = conv;
  els.thread.append(node);
  if (stick) {
    // Start a long new answer at its opening rather than skipping straight to its last line.
    const overflow = node.offsetHeight - els.thread.clientHeight;
    els.thread.scrollTop = els.thread.scrollHeight - Math.max(0, overflow + 32);
  }
  threadIndexUi.refresh();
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
  if (card.data?.triageLocate === "1" || card.data?.triageConfirm === "1") renderThread();
}

// ── live progress ────────────────────────────────────────────────────────

interface Activity {
  taskId: string;
  el: HTMLElement;
  steps: (Step & { chinese: string | null; child: boolean; ts: number })[];
  renderedSteps: number;
  rendered: boolean;
  renderedTurnAt: number;
  lastAt: number;
  /** When the current turn started; only its steps are shown. */
  turnAt: number;
  /** An accepted send awaiting its first task or host update. */
  pendingAt: number;
  /** The person's row that opened the pending turn. */
  pendingAfterRow: number;
  /** The host's task timestamp when the send was accepted, used only to compare host timestamps. */
  pendingFromUpdatedAt: number;
  loaded: boolean;
}

const activity = new Map<string, Activity>();
const SHOWN_STEPS = 4;
/**
 * The progress cards whose step list the person opened, by task.
 *
 * A live card is rebuilt about once a second, so the open state cannot live on the node: it would close
 * itself on the next event. The list is built with every step and a class decides what is shown, which
 * also means opening it does not rebuild the card and cannot move the keyboard focus it is holding.
 */
const stepsOpen = new Set<string>();
/** A phone shows the last two steps; the card is a status, not a log. */
const shownSteps = (): number => (window.matchMedia("(max-width: 980px)").matches ? 2 : SHOWN_STEPS);
/** The paused header already says this; repeating it as the last progress line adds nothing. */
const PAUSE_STEP = new Set(["Waiting for your answer", "Waiting for your approval", "Waiting for a route"]);

function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (getLang() === "zh") {
    if (s < 60) return `${s} 秒`;
    if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
    return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
  }
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const PHASE: Partial<Record<Task["status"], string>> = {
  queued: "progressQueued",
  working: "progressWorking",
  verifying: "progressReviewing",
  waiting_input: "progressWaiting",
  waiting_approval: "progressApproval",
  waiting_child: "progressPartsWaiting",
  waiting_timer: "progressScheduled",
  needs_route: "progressRouting",
};

const FINISHED_PHASE: Partial<Record<Task["status"], string>> = {
  done: "finishedIn",
  cancelled: "stoppedIn",
  blocked: "blockedIn",
  failed: "failedIn",
};

function ensureActivity(t: Task): Activity {
  let a = activity.get(t.id);
  if (!a) {
    a = { taskId: t.id, el: h("li", "activity"), steps: [], renderedSteps: 0, rendered: false, renderedTurnAt: 0, lastAt: t.updatedAt, turnAt: 0, pendingAt: 0, pendingAfterRow: 0, pendingFromUpdatedAt: 0, loaded: false };
    activity.set(t.id, a);
    void loadActivity(a);
  }
  return a;
}

function workDots(): HTMLElement {
  const dots = h("span", "work-dots");
  dots.setAttribute("aria-hidden", "true");
  dots.append(h("i"), h("i"), h("i"));
  return dots;
}

/** Immediate feedback while the request is still in flight, before a task row exists. */
function sendingNode(): HTMLElement {
  const li = h("li", "activity live sending");
  li.id = "sending-indicator";
  li.setAttribute("role", "status");
  li.setAttribute("aria-live", "polite");
  const head = h("div", "a-head");
  head.append(workDots(), h("span", "a-phase", t("progressSending")));
  li.append(head);
  return li;
}

/** Adds one event to its conversation's progress. Child tasks report into their root's card. */
function track(taskId: string, se: StoredEvent): void {
  const a = activity.get(rootId(taskId));
  if (!a || se.event.kind === "thinking") return;
  a.lastAt = se.ts;
  const step = stepOf(se.event, se.runId);
  if (!step || step.text === "Filing its verdict" || step.text === "Loading a skill") return;
  const chinese = stepOf(se.event, se.runId, "zh")?.text ?? null;
  const child = taskId !== a.taskId;
  const i = step.key ? a.steps.findIndex((x) => x.key === step.key) : -1;
  if (i >= 0) a.steps[i] = { ...a.steps[i]!, tone: step.tone };
  else a.steps.push({ ...step, chinese, child, ts: se.ts });
  if (a.steps.length > 300) a.steps.splice(0, a.steps.length - 300);
}

function renderActivity(a: Activity): void {
  const task = state.tasks.get(a.taskId);
  if (!task) return;
  const previousSteps = a.renderedTurnAt === a.turnAt ? a.renderedSteps : 0;
  const final = FINAL.includes(task.status);
  // A waiting root is still working while a child runs. A just-accepted message also stays live
  // until the task stream confirms it, so a delayed event cannot make the phone look idle.
  const work = workState(task, state.tasks.values(), a.pendingAt);
  const { activeParts, pending, paused, busy } = work;
  // Rebuilding the card replaces its Details and Stop buttons. A one-second repaint must not steal
  // keyboard focus from them, so leave a busy card alone while focus is inside it.
  if (busy && a.el.contains(document.activeElement)) return;
  // Different tool calls can describe the same bookkeeping step ("Filing its verdict" twice).
  // Collapse only adjacent identical lines; the hidden-step count follows the compacted list.
  const steps = a.steps
    .filter((s) => s.ts >= a.turnAt)
    .filter((s) => !(paused && PAUSE_STEP.has(s.text)))
    .map((s) => ({ ...s, text: getLang() === "zh" ? s.chinese ?? "" : s.text }))
    .filter((s) => s.text)
    .filter((s, i, all) => i === 0 || s.text !== all[i - 1]!.text || s.tone !== all[i - 1]!.tone);
  if (!busy && ((task.status === "done" && !isDevMode()) || (final && task.status !== "blocked" && !steps.length && a.loaded) || task.status === "needs_route" || (task.status === "waiting_input" && !steps.length))) {
    a.el.className = "activity none";
    a.el.replaceChildren();
    a.rendered = false;
    a.renderedSteps = 0;
    a.renderedTurnAt = 0;
    return;
  }
  a.el.className = `activity ${busy ? "live" : `ended ${task.status}`}${pending ? " pending" : ""}`;
  const firstEntry = busy && !a.rendered;
  if (firstEntry) a.el.classList.add("activity-enter");
  if (pending) a.el.setAttribute("aria-live", "polite");
  else a.el.removeAttribute("aria-live");
  const progress = previousSteps > 0 && steps.length > previousSteps;
  const head = h("div", "a-head");
  head.append(h("span", `dot ${busy ? "working" : task.status}`));
  if (busy) head.replaceChildren(a.el.querySelector(".work-dots") ?? workDots());
  const activePart = activeParts[0];
  const displayTask = activePart ?? task;
  const who = isDevMode() ? [displayTask.harness, displayTask.route && routeLabel(displayTask.route)].filter(Boolean).join(" · ") : "";
  const since = pending ? a.pendingAt : a.turnAt || activePart?.createdAt || task.createdAt;
  const took = dur(Math.max(task.updatedAt, a.lastAt) - since);
  const phase = PHASE[task.status] ? t(PHASE[task.status]!) : statusLabel(task.status);
  if (pending) {
    head.append(h("span", "a-phase", t("progressAccepted")), h("span", "a-clock", dur(Date.now() - since)));
  } else if (final && !activeParts.length) {
    head.append(h("span", "a-phase", t(FINISHED_PHASE[task.status] ?? "finishedIn", { dur: took })));
    if (who) head.append(h("span", "a-who", `${who} · ${t("progressActions", { n: steps.filter((s) => s.key).length })}`));
  } else if (paused) {
    head.append(h("span", "a-phase", phase));
    if (who) head.append(h("span", "a-who", who));
  } else {
    head.append(h("span", "a-phase", activeParts.length ? t("progressParts", { n: activeParts.length }) : phase));
    if (who) head.append(h("span", "a-who", who));
    head.append(h("span", "a-clock", dur(Date.now() - since)));
  }
  head.onclick = () => select(task.id);
  const nodes: HTMLElement[] = [head];
  // A blocked task keeps its card so the escape hatch stays one click away; its stop control is a
  // hard terminate, because a task that blocks in a loop may be woken again by what it left behind.
  const blocked = task.status === "blocked";
  if (!pending && (!final || activeParts.length || blocked)) {
    // The card answers two questions at two depths: what is happening now (one line, always) and what has
    // happened (every step, on request). A log printed in full is a status nobody reads.
    const shown = isDevMode() ? shownSteps() : 1;
    const hidden = Math.max(0, steps.length - shown);
    const expanded = stepsOpen.has(task.id);
    const list = h("ol", `a-steps${expanded ? " open" : ""}`);
    if (hidden > 0) {
      const toggle = h("button", "a-steps-toggle") as HTMLButtonElement;
      toggle.type = "button";
      const paint = (open: boolean) => {
        toggle.setAttribute("aria-expanded", String(open));
        toggle.replaceChildren(uiIcon("chevron", "a-chev"), document.createTextNode(open ? t("stepsHide") : t("stepsAll", { n: steps.length })));
      };
      paint(expanded);
      toggle.onclick = (e) => {
        e.stopPropagation();
        const open = !stepsOpen.has(task.id);
        if (open) stepsOpen.add(task.id);
        else stepsOpen.delete(task.id);
        list.classList.toggle("open", open);
        paint(open);
      };
      head.append(toggle);
    }
    const firstAnimated = Math.max(0, steps.length - shown, previousSteps);
    for (const [index, s] of steps.entries()) {
      const li = h("li", `a-step ${s.tone}`);
      if (index < hidden) li.classList.add("a-deep");
      if (index >= firstAnimated && (firstEntry || progress)) li.classList.add("step-enter");
      li.append(h("span", "a-ic"), document.createTextNode(`${s.child ? "↳ " : ""}${s.text}`));
      list.append(li);
    }
    const quiet = Date.now() - a.lastAt;
    if (task.status === "working" || task.status === "verifying" || activeParts.length) {
      if (quiet > 45_000) list.append(h("li", "a-now", t("progressQuiet", { dur: dur(quiet) })));
      else if (!steps.length) list.append(h("li", "a-now", t("progressStarting")));
    }
    if (list.childElementCount) nodes.push(list);
    const row = h("div", "a-actions");
    const open = h("button", "small ghost", t("details"));
    open.onclick = () => select(task.id);
    row.append(open);
    if (state.meta?.you.scope !== "notify") {
      const stop = h("button", "small ghost danger", t(blocked ? "terminateTask" : ["working", "verifying", "queued"].includes(task.status) ? "stop" : "cancelTask"));
      stop.onclick = () => (blocked ? void terminateTask(task) : void stopTask(task));
      row.append(stop);
    }
    nodes.push(row);
  }
  a.el.replaceChildren(...nodes);
  a.renderedSteps = steps.length;
  a.renderedTurnAt = a.turnAt;
  a.rendered = true;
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
      ...(state.fresh && els.browser.checked && els.browserWindow.checked ? { browserMode: "headful" } : {}),
      snapshot: state.fresh ? els.snapshot.checked : false,
      sendTarget: state.sendTarget,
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
  state.sendTarget = d?.sendTarget ?? null;
  if (state.sendTarget) {
    const target = state.tasks.get(state.sendTarget);
    if (!target || target.status === "cancelled" || target.meta.mergedInto) state.sendTarget = null;
  }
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
    els.browserWindow.checked = d?.browserMode === "headful";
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
    const where = !state.fresh && q.taskId && rootId(q.taskId) !== state.view ? ` · #${rootId(q.taskId)}（引用资料，不决定会话归属）` : "";
    els.quoteWho.textContent = `Quoting ${q.author === "person" ? "yourself" : "VicBot"}${where}`;
    els.quoteText.textContent = q.text.length > 280 ? `${q.text.slice(0, 279)}…` : q.text;
  }
  preview();
  els.input.focus();
  scheduleDraftSave();
}

function updateComposer(): void {
  const task = state.view ? state.tasks.get(state.view) : null;
  const chosen = state.sendTarget ? state.tasks.get(state.sendTarget) : null;
  const work = isWorkEdition();
  const activeDir = getActiveProject();
  els.form.classList.toggle("to-task", !!task);
  els.form.classList.toggle("explicit-target", !!chosen);
  els.form.classList.toggle("has-project", work && !task);
  els.form.classList.toggle("fresh", state.fresh || (work && !task));
  els.form.classList.toggle("at-home", !task && atHome() && !state.fresh && !work);
  els.target.textContent = chosen
    ? (getLang() === "zh" ? `将发送到「${conversationLabel(chosen.id)}」` : `Send to ${conversationLabel(chosen.id)}`)
    : task
    ? isDevMode()
      ? `In #${task.id} · ${task.title}`
      : conversationLabel(task.id)
    : work
      ? activeDir
        ? t("workTarget", { dir: projectLabel(activeDir) })
        : t("workTargetNone")
      : state.fresh
        ? t("newConv")
        : t("homeTarget");
  els.targetClear.textContent = chosen ? "清除会话目标" : work ? t("workNewTaskPlus") : t("newConvPlus");
  els.targetClear.hidden = state.fresh && !chosen;
  const showNewControls = state.fresh || (work && !task);
  for (const el of [els.routeSeg, els.effortSeg, els.browserWrap, els.snapshotWrap, els.cwd]) el.hidden = !showNewControls;
  els.browserWindowWrap.hidden = !showNewControls || !els.browser.checked;
  if (work && !task && activeDir && !els.cwd.value.trim()) els.cwd.value = activeDir;
  els.interruptWrap.hidden = !task || !["working", "verifying"].includes(task.status);
  if (!task) els.interrupt.checked = false;
  const stoppable = task && canStop(task) && state.meta?.you.scope !== "notify";
  // Active tasks already have a Stop action. Keep permanent termination away from Send.
  els.terminate.hidden = !stoppable || !isDevMode();
  els.terminate.title = t("terminateHint");
  els.terminateLabel.textContent = t("terminateTask");
  const placeholder = task
    ? ["working", "verifying"].includes(task.status)
      ? t("workingPlaceholder")
      : t("followUpPlaceholder")
    : work
      ? t("workPlaceholder")
      : state.fresh
        ? t("freshPlaceholder")
        : t("homePlaceholder");
  els.input.placeholder = placeholder;
  els.input.setAttribute("aria-label", placeholder);
  preview();
}

function startFresh(): void {
  openConversation(null, { fresh: true });
}

function clearSendTargetOrStartFresh(): void {
  if (!state.sendTarget) return startFresh();
  state.sendTarget = null;
  state.relatedDismissedText = "";
  updateComposer();
  renderRelated();
  scheduleDraftSave();
}

els.targetClear.onclick = () => {
  if (state.sendTarget) {
    state.sendTarget = null;
    state.relatedDismissedText = "";
    updateComposer();
    renderRelated();
    scheduleDraftSave();
    return;
  }
  startFresh();
};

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
  related?: RelatedConversationView[];
  idea: boolean;
  triage?: boolean;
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
  if (!text) {
    setRelated([]);
    els.guess.textContent = "";
    return;
  }
  previewTimer = setTimeout(async () => {
    try {
      const d = await api<Preview>("/v1/events", { type: "preview", text, context: state.view ?? undefined, fresh: state.fresh || undefined, route: (state.fresh && state.route) || undefined, effort: (state.fresh && state.effort) || undefined, quote: state.quote ? { rowId: state.quote.rowId, text: state.quote.text } : undefined, attachments: fileIds().length ? fileIds() : undefined });
      if (seq !== previewSeq) return;
      setRelated(d.related ?? []);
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
      if (d.triage && !picked && !d.designated) {
        els.guess.textContent = isDevMode() ? `${lead}triage${harness ? ` · ${harness}` : ""}${missing}${lens}` : lens ? lens.slice(3) : "";
      } else {
        els.guess.textContent = route
          ? isDevMode()
            ? `${lead}${route} · ${effort}${d.designated ? ` · @${d.designated}` : harness ? ` · ${harness}` : ""}${missing}${lens}${picked ? "" : ` (${Math.round(d.confidence * 100)}%)`}`
            : `${routeLabel(route)}${lens}`
          : `${lead}will ask you${lens}`;
      }
    } catch {
      if (seq === previewSeq) {
        setRelated([]);
        els.guess.textContent = "";
      }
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
  const work = isWorkEdition();
  const workCwd = work && !state.view ? normalizeDirPath(els.cwd.value.trim() || getActiveProject()) : "";
  if (work && !state.view && !workCwd) {
    toast(t("workNeedDirToast"));
    if (!els.workBarEmpty.hidden) els.workBarInput.focus();
    else els.workProjects.scrollIntoView({ block: "nearest" });
    return;
  }
  if (work && workCwd && workCwd !== getActiveProject()) setActiveProject(workCwd, { save: true });
  const q = quote ? { rowId: quote.rowId, text: quote.text } : undefined;
  const files = attachments.length ? attachments : undefined;
  const payload: OutboxPayload = state.view
    ? { type: "say", text, context: state.view, ...(interrupt ? { interrupt: true } : {}), ...(q ? { quote: q } : {}), ...(files ? { attachments: files } : {}) }
    : state.fresh || work
      ? {
          type: "say",
          text,
          fresh: true,
          route: state.route || undefined,
          effort: state.effort || undefined,
          cwd: (work ? workCwd : els.cwd.value.trim()) || undefined,
          browser: els.browser.checked || undefined,
          ...(els.browser.checked && els.browserWindow.checked ? { browserMode: "headful" } : {}),
          snapshot: snapshotChoiceInitialized ? els.snapshot.checked : undefined,
          ...(q ? { quote: q } : {}),
          ...(files ? { attachments: files } : {}),
        }
      : { type: "say", text, ...(q ? { quote: q } : {}), ...(files ? { attachments: files } : {}) };
  if (state.sendTarget) {
    payload.taskId = rootId(state.sendTarget);
    delete payload.fresh;
    delete payload.context;
  }
  const attachmentNames = state.pendingFiles.filter((f) => sentKeys.has(f.key)).map((f) => f.name);
  const draft = els.input.value;
  const originKey = activeDraftKey;
  const originGeneration = composerGeneration;
  const originDraft = captureDraft().draft;
  const sameComposer = (): boolean => activeDraftKey === originKey && composerGeneration === originGeneration;
  const problem = interrupt ? null : outboxProblem(payload);

  beginSend();
  let queued: QueueResult | null = null;
  if (!interrupt && problem === null) {
    try {
      queued = await queueOutboxMessage(payload, { id: crypto.randomUUID(), target: outboxTarget(), attachmentNames, interrupt });
    } catch (err) {
      finishSend();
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
        if (state.sendTarget === payload.taskId) state.sendTarget = null;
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
      finishSend();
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
      finishSend();
      toast(`${queued.reason} Your message was not sent; it is still in the box.`);
      return;
    }
    if (queued.kind === "problem") {
      finishSend();
      toast(`${queued.reason} Your message was not sent; it is still in the box.`);
      return;
    }
    // A failed durable write must not silently change the delivery contract. Sending without a
    // saved retry copy is a separate, explicit choice; declining leaves the composer untouched.
    if (!confirmOneOff(queued.reason)) {
      finishSend();
      toast("Your message was not sent; it is still in the box.");
      return;
    }
    toast("Sending once without a saved retry copy.");
  } else if (problem) {
    if (!confirmOneOff(problem)) {
      finishSend();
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
    const sendStartedAt = performance.now();
    const r = await send<SendResult>(payload);
    if (sameComposer()) {
      // The composer stays editable during a send; do not clear a state the person changed since.
      if (els.interrupt.checked === interrupt) els.interrupt.checked = false;
      if (state.quote === quote) setQuote(null);
      if (state.sendTarget === payload.taskId) state.sendTarget = null;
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
      rememberAccepted(r);
      if (sameComposer()) landed(convOf(r.row));
    }
    // Tell the trace what actually happened on this end. "Visible" is now: the response is in hand and
    // the row is being drawn. "Painted" waits for the next frame, because a row that exists in the DOM
    // and a row a person can read are not the same moment — and the difference is the number the
    // measurement is for. A failure here is silence: the measurement must never break a send.
    noteSentTrace(r, sendStartedAt);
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
    finishSend();
  }
}

/**
 * Traces whose request queued work, by task id: the answer is still to come, and its row is what makes
 * "visible" true. In memory on purpose — a report that outlived the page would describe a screen that
 * no longer exists.
 */
/**
 * A request this page is waiting to see answered, and the row that answers it.
 *
 * `seenAt` is a monotonic reading from the moment the message was sent. It is the only clock a client
 * can honestly measure "how long did the person wait" with: `Date.now()` can jump, and the server's
 * receipt time answers a different question (when we heard about it, not when it was readable).
 */
interface TraceWatch {
  traceId: string;
  startedAt: number;
  /** The row that answers this request, once the stream has told us which one it is. */
  rowId: number | null;
  taskId: string | null;
  visible: boolean;
  painted: boolean;
  observer: IntersectionObserver | null;
}

const traceWatches = new Map<string, TraceWatch>();
/**
 * Answer rows by request, for the answer that arrives before its send response does.
 *
 * Only a host row that *names* the request goes in here. The person's own row carries the same trace —
 * it was written while the request was in scope — and binding to it was the bug: the watch attached to a
 * row that is not an answer, and never re-bound.
 */
const answeredRows = new Map<string, number>();
let traceWatchListening = false;

/**
 * Whether a person can actually read this row right now.
 *
 * Four separate facts, because each one alone was a false positive: the page is in the foreground, the
 * element has layout (a `display: none` ancestor, or a collapsed box, has none), it has a non-zero box,
 * and that box intersects the viewport. The version this replaces asked only "is the response in hand",
 * which reported a fully hidden conversation as visible.
 */
function readableNow(node: HTMLElement | null): boolean {
  if (!node || !node.isConnected) return false;
  if (typeof document.visibilityState === "string" && document.visibilityState !== "visible") return false;
  if (typeof node.getClientRects === "function" && node.getClientRects().length === 0) return false;
  const rect = node.getBoundingClientRect();
  if (!(rect.width > 0) || !(rect.height > 0)) return false;
  const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
  if (style && (style.visibility === "hidden" || style.visibility === "collapse")) return false;
  let { left, top, right, bottom } = rect;
  // A row can be inside the window and still be unreadable, because a scrolling ancestor clips it: the
  // rect of an element below the fold of its own scroll container is a real rect that nobody can see.
  // Intersecting every clipping ancestor is what makes "scrolled up while the answer arrives" measurable.
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const box = typeof getComputedStyle === "function" ? getComputedStyle(parent) : null;
    if (!box) break;
    if (box.overflowX === "visible" && box.overflowY === "visible") continue;
    const clip = parent.getBoundingClientRect();
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const width = Math.min(right, vw) - Math.max(left, 0);
  const height = Math.min(bottom, vh) - Math.max(top, 0);
  // One line of text, not a pixel: a row clipped to a sliver is not something a person is reading.
  return width >= 24 && height >= 8;
}

function reportReading(traceId: string, stage: "visible" | "painted", clientMs: number): void {
  const body = stage === "painted" ? { clientMs, estimate: true } : { clientMs };
  void api(`/v1/trace/${encodeURIComponent(traceId)}/${stage}`, body).catch(() => {});
}

/**
 * One check for every watch, run whenever anything that could change readability changes.
 *
 * A watch reports `visible` at most once and `painted` at most once. Anything that makes the row
 * unreadable first — a hidden tab, a closed conversation, a row scrolled out of view — simply leaves the
 * watch open, and the next event re-checks it. Nothing is reported on a guess.
 */
function checkTraceWatches(): void {
  if (!traceWatches.size) return;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  for (const watch of traceWatches.values()) {
    if (watch.visible) continue;
    const node = watch.rowId === null ? null : threadNodes.get(watch.rowId) ?? null;
    if (!readableNow(node)) continue;
    watch.visible = true;
    watch.observer?.disconnect();
    watch.observer = null;
    reportReading(watch.traceId, "visible", Math.round((now - watch.startedAt) * 100) / 100);
    // Painted is the next frame after the row was readable, which is why it is stored as an estimate:
    // the browser has no event for "the compositor has finished", only for "it is about to".
    const paint = () => {
      if (watch.painted) return;
      watch.painted = true;
      const at = typeof performance !== "undefined" ? performance.now() : Date.now();
      reportReading(watch.traceId, "painted", Math.round((at - watch.startedAt) * 100) / 100);
      traceWatches.delete(watch.traceId);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(paint);
    else paint();
  }
}

/** The listeners are attached once, on the first watch, and stay for the life of the page. */
function listenForReadability(): void {
  if (traceWatchListening) return;
  traceWatchListening = true;
  const check = () => checkTraceWatches();
  window.addEventListener("scroll", check, { passive: true, capture: true });
  window.addEventListener("resize", check, { passive: true });
  document.addEventListener("visibilitychange", check);
  // A conversation that is hidden and later shown has no scroll or resize to announce it. An observer on
  // the row covers that, and covers "the row moved into view" without a polling loop.
}

/** Binds a watch to the row that answers it, and starts observing that row. */
function watchRow(watch: TraceWatch, rowId: number): void {
  if (watch.rowId !== null) return;
  watch.rowId = rowId;
  // The row may be delivered before it is rendered. Waiting for its node is bounded: an answer that is
  // never drawn is a report that never happens, which is the correct outcome rather than an error.
  const attach = (attempt: number): void => {
    const node = threadNodes.get(rowId) ?? null;
    if (!node) {
      if (attempt < 30 && typeof requestAnimationFrame === "function") requestAnimationFrame(() => attach(attempt + 1));
      return;
    }
    if (typeof IntersectionObserver === "function") {
      watch.observer = new IntersectionObserver(() => checkTraceWatches(), { threshold: [0, 0.25, 0.5, 1] });
      watch.observer.observe(node);
    }
    checkTraceWatches();
  };
  attach(0);
}

/**
 * Notes that a send named its trace.
 *
 * A direct reply is on screen when the response is handled; work that was queued answers later, over the
 * stream. Both become a watch, and both are only reported once the row is genuinely readable — the
 * measurement is about a person reading an answer, not about a response arriving.
 */
function noteSentTrace(result: { traceId?: string; task?: Task; row?: unknown; answer?: ThreadRow } | null | undefined, startedAt = performance.now()): void {
  if (!result?.traceId) return;
  listenForReadability();
  const traceId = result.traceId;
  const watch: TraceWatch = { traceId, startedAt, rowId: null, taskId: result.task?.id ?? null, visible: false, painted: false, observer: null };
  traceWatches.set(traceId, watch);
  const row = result.answer ?? (validThreadRow(result.row) && result.row.author === "host" ? result.row : null);
  if (row && typeof row.id === "number") watchRow(watch, row.id);
  // The row can arrive before this response does — a fast harness is the normal case, not an edge — so
  // bind what the stream already delivered instead of waiting for a second row that never comes.
  const answered = answeredRows.get(traceId);
  if (answered !== undefined) watchRow(watch, answered);
  checkTraceWatches();
}

/** Called from `addThread`: a row that names a request this page sent is that request's answer. */
function noteAnsweredRow(row: ThreadRow): void {
  const traceId = row.traceId;
  if (!traceId) return;
  if (answeredRows.size > 200) answeredRows.delete(answeredRows.keys().next().value as string);
  answeredRows.set(traceId, row.id);
  // Strictly by the request the row names. Falling back to "a row on the same task" is the guess this
  // review rejected: two requests can share a task and only one of them produced this answer.
  const watch = traceWatches.get(traceId);
  if (!watch) return;
  watchRow(watch, row.id);
}

// ── detail ───────────────────────────────────────────────────────────────

let selectSeq = 0;
let panelAnimation = 0;
let detailTrigger: HTMLElement | null = null;

function animatePanel(): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const animation = ++panelAnimation;
  els.detail.classList.add("detail-enter");
  window.setTimeout(() => {
    if (panelAnimation === animation) els.detail.classList.remove("detail-enter");
  }, 240);
}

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
    syncNarrowPanels();
    if (detailTrigger?.isConnected) detailTrigger.focus({ preventScroll: true });
    detailTrigger = null;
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
    if (seq !== selectSeq) return;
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
  const focused = document.activeElement;
  if (narrow.matches && els.detail.hidden && focused instanceof HTMLElement && host.contains(focused)) {
    detailTrigger = focused;
  }
  els.detail.hidden = false;
  document.body.classList.add("with-detail");
  animatePanel();
  renderDetail();
  syncNarrowPanels();
  if (narrow.matches && !els.detail.inert) els.dClose.focus({ preventScroll: true });
}

function pauseSummary(pause: TaskPause): string {
  const source = t(`pause${pause.source.charAt(0).toUpperCase()}${pause.source.slice(1)}`.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()));
  const stage = t(`pauseStage${pause.checkpoint.charAt(0).toUpperCase()}${pause.checkpoint.slice(1)}`);
  const when = pause.nextCheckAt ? new Date(pause.nextCheckAt).toLocaleString() : pause.retryAt ? new Date(pause.retryAt).toLocaleString() : "";
  return [source, t("pauseResumeStage", { stage }), when ? t("pauseNext", { time: when }) : ""].filter(Boolean).join(" · ");
}

function renderDetailMeta(): void {
  const d = state.detail;
  if (!d) return;
  const dev = isDevMode();
  const task = d.task;
  const totals = liveTotals(task, d.live);
  els.dDot.className = `dot ${task.status}`;
  els.dTitle.textContent = dev ? `#${task.id} ${task.title}` : task.rootId === task.id ? conversationLabel(task.id) : displayReferences(task.title);
  const meta: (string | Node)[] = [statusLabel(task.status)];
  if (dev) {
    if (task.route) meta.push(`${task.route} · ${task.effort} · ${task.shape}`);
    if (task.harness) meta.push(`on ${task.harness}`);
    meta.push(`trust ${task.trust}`);
    meta.push(`${totals.toolCalls}/${task.budget.toolCalls} calls · ${totals.minutes.toFixed(1)}/${task.budget.minutes} min`);
    if (totals.inputTokens) meta.push(`${k(totals.tokens)} tokens · ${pct(totals.cacheRead, totals.inputTokens)} cache hit`);
    if (totals.cost) meta.push(`$${totals.cost.toFixed(3)}`);
  } else {
    if (task.route && task.role !== "triage") meta.push(routeLabel(task.route));
    if (totals.minutes > 0) meta.push(`${totals.minutes.toFixed(1)} min`);
  }
  try {
    const pinned = JSON.parse(task.meta.packs ?? "[]") as { id?: string; version?: string }[];
    const names = pinned.map((p) => (p.id ? `${p.id}${p.version ? `@${p.version}` : ""}` : null)).filter((x): x is string => !!x);
    if (names.length) meta.push(`pack ${names.join(" + ")}`);
  } catch {}
  if (task.meta.browser === "1") meta.push("browser on");
  if (dev && task.snapshot) meta.push("workspace snapshots on");
  if (dev) meta.push(task.cwd);
  if (d.parent) {
    const a = h("a", "", `↑ #${d.parent.id}`);
    a.onclick = () => select(d.parent!.id);
    meta.push(a);
  }
  els.dMeta.replaceChildren(...meta.map((m) => (typeof m === "string" ? h("span", "", m) : m)));
  const banners: HTMLElement[] = [];
  const lost = [...d.events].reverse().find((e) => e.event.kind === "session");
  if (lost?.event.kind === "session" && lost.event.state === "lost") banners.push(h("div", "banner lost", `Session restarted: ${lost.event.note ?? "the previous session was lost"}. The task continued from its recovery block, so earlier tool output is not in context.`));
  if (task.pause && task.status !== "blocked") {
    banners.push(h("div", "banner", `${statusLabel(task.status)} · ${pauseSummary(task.pause)}${task.pause.reason ? ` — ${task.pause.reason}` : ""}`));
  }
  if (task.status === "blocked" || task.status === "failed") banners.push(h("div", `banner ${task.status}`, `${statusLabel(task.status)}: ${task.statusReason ?? ""}`));
  else if (task.statusReason && !FINAL.includes(task.status) && !d.cards.some((c) => c.status === "open" && (c.kind === "question" || c.kind === "approval"))) {
    // The open question card below already carries the ask; repeating it in the banner makes the
    // same long question appear three times in one drawer.
    banners.push(h("div", "banner", hostChrome(task.statusReason)));
  }
  els.dBanners.replaceChildren(...banners);
  const scope = state.meta?.you.scope ?? "notify";
  const writable = scope !== "notify";
  const nextTrust = task.trust === "read" ? "workspace" : "full";
  const canGrant = scope === "full" || (scope === "standard" && nextTrust === "workspace");
  const browserOff = state.meta?.capabilities?.browser?.enabled === false;
  els.dHandoff.textContent = t("handoff");
  els.dStop.hidden = FINAL.includes(task.status) || !writable;
  els.dStop.textContent = task.status === "waiting_input" || task.status === "blocked" || task.status === "queued" ? t("cancelTask") : t("stop");
  els.dTerminate.hidden = !writable || !canStop(task);
  els.dTerminate.textContent = t("terminateTask");
  els.dTrust.hidden = !dev || task.trust === "full" || !canGrant || (FINAL.includes(task.status) && task.status !== "done");
  els.dBrowser.hidden = !dev || task.status === "cancelled" || !writable || browserOff;
  els.dBrowser.textContent = task.meta.browser === "1" ? "Browser on" : "Browser off";
  els.dBrowser.classList.toggle("on", task.meta.browser === "1");
}

function renderDetail(): void {
  if (!state.detail) return;
  renderDetailMeta();
  renderDetailCards();
  renderTabs();
  renderPane();
}

function renderTabs(): void {
  const dev = isDevMode();
  if (!dev && state.raw) {
    state.raw = false;
    if (!TEAM_TABS.includes(state.tab)) state.tab = "discussion";
  }
  for (const b of els.tabs.querySelectorAll<HTMLButtonElement>("button[data-tab]")) {
    b.classList.toggle("on", b.dataset.tab === state.tab);
    if (b.classList.contains("raw")) b.hidden = !dev || !state.raw;
  }
  els.rawToggle.hidden = !dev;
  els.rawToggle.classList.toggle("on", state.raw);
  els.rawToggle.textContent = state.raw ? t("hideRawLog") : t("rawLog");
}

const TEAM_TABS = ["workorder", "discussion", "board"];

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

/**
 * A few strings are written by the engine in English. In a Chinese UI the chrome is translated; body
 * text from the model is left exactly as written, so this never rewrites an answer.
 */
const HOST_CHROME: Record<string, string> = {
  "Needs your answer": "需要你的回答",
  "Approval needed": "需要你确认",
  "Waiting for your answer": "等待你的回答",
};
function hostChrome(text: string): string {
  if (getLang() !== "zh") return text;
  const exact = HOST_CHROME[text.trim()];
  if (exact) return exact;
  const handoff = /^handed off to #(t[0-9a-f]{10}) \((\w+)\)$/.exec(text.trim());
  if (handoff) return `已移交给 #${handoff[1]}（${routeLabel(handoff[2]!)}）`;
  const paused = /^Paused for your input:\s*/.exec(text);
  if (paused) return text.replace(paused[0], "等待你的回答：");
  return text;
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
  // Simple mode reads as a conversation: the engine name and a raw task id are developer detail.
  const from = isDevMode() ? say.from : say.from.replace(/\s*·\s*[\w.-]+$/, "");
  head.append(h("span", "say-from", from), h("span", "say-to", `→ ${say.to}`), h("span", "ts", clock(say.ts)));
  if (isDevMode() && say.taskId !== here) {
    const a = h("a", "say-task", `#${say.taskId}`);
    a.onclick = () => select(say.taskId);
    head.append(a);
  }
  const body = h("div", "say-text");
  body.append(say.markdown ? markdown(hostChrome(say.text), onTask) : inline(hostChrome(say.text), onTask));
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
      return `${c.cmd}${c.readonly ? " · read-only" : ""}`;
    case "file":
      return c.path;
    case "artifact":
      return `${c.path}${c.sha256 ? ` · sha256 ${c.sha256.slice(0, 12)}…` : ""}`;
    case "table":
      return `${c.path}${c.rows !== undefined ? ` · ${c.rows} rows` : ""}${c.unique ? ` · ${Object.entries(c.unique).map(([name, count]) => `${name}=${count}`).join(", ")}` : ""}`;
    case "citations":
      return `at least ${Math.round(c.minCoverage * 100)}% of claims cited${c.allowEmpty ? " (empty allowed)" : ""}`;
    case "retrieval":
      return `at least ${Math.round(c.minCoverage * 100)}% of cited URLs retrieved (max ${c.maxPages ?? 8})`;
    case "support":
      return `at least ${Math.round(c.minSupport * 100)}% of claims supported by cited pages (max ${c.maxClaims ?? 6} claims, ${c.maxPages ?? 8} pages; model judgment)`;
    case "article-understanding":
      return "structured article reading cites only the supplied evidence and keeps gaps explicit";
    case "article-brief":
      return "the same structured brief is sent, saved in the Library and verified by recall";
    case "capability":
      return `${c.capability}: ${c.check}`;
    case "judge":
      return c.rubric;
    case "human":
      return c.ask;
  }
}

function citationNode(c: ClaimRef, zh: boolean, openClaims: Set<string>): HTMLElement {
  const li = h("li", "claim-item");
  const detail = h("details", "claim-detail");
  detail.dataset.claim = `${c.id}:${c.text}`;
  detail.open = openClaims.has(detail.dataset.claim);
  const head = h("summary", "claim-head");
  const flag = c.noChange ? (zh ? "未计入统计" : "Excluded") : c.cited ? (zh ? "有引用" : "Cited") : (zh ? "无引用" : "Uncited");
  const preview = firstSentence(c.text).replace(/https?:\/\/\S+/giu, "").replace(/[*_`]/g, "").trim();
  head.append(h("span", "claim-preview", preview || (zh ? "查看论点" : "View claim")), h("span", `src-flag ${c.noChange ? "" : c.cited ? "cited" : "bad"}`, flag));
  const body = h("div", "claim-body");
  const text = h("div", "claim-text");
  text.append(inline(c.text, onTask));
  body.append(text);
  if (c.sources.length) {
    const src = h("p", "claim-src");
    for (const url of c.sources) {
      const href = safeHttpUrl(url);
      if (href) {
        const a = h("a", "", new URL(href).hostname);
        a.href = href;
        a.title = url;
        a.target = "_blank";
        a.rel = "noreferrer noopener";
        src.append(a);
      } else src.append(document.createTextNode(url));
    }
    body.append(src);
  }
  if (c.markers.some((marker) => !marker.url)) {
    body.append(h("p", "hint", zh ? "有引用编号找不到对应来源。" : "A citation marker has no matching source."));
  }
  detail.append(head, body);
  li.append(detail);
  return li;
}

function renderCitations(c: CitationView, zh: boolean, previous: HTMLDetailsElement | null): HTMLElement {
  const fold = h("details", "bd-collapse bd-cite-fold");
  fold.open = previous?.open ?? false;
  const openClaims = new Set(Array.from(previous?.querySelectorAll<HTMLDetailsElement>(".claim-detail[open]") ?? [], (detail) => detail.dataset.claim ?? ""));
  const summary = h("summary");
  const count = h("span", "claim-count", c.total ? (zh ? `${c.cited}/${c.total} 条有引用` : `${c.cited}/${c.total} cited`) : (zh ? "暂无可统计的论点" : "No counted claims"));
  summary.append(h("span", "claim-title", zh ? "论点与引用" : "Claims and citations"), count);
  const box = h("div", "bd-cites");
  if (!c.answerPresent) {
    box.append(h("p", "hint", zh ? "回答生成后可查看引用。" : "Citations will be available once there is an answer."));
  } else if (c.claims.length) {
    box.append(h("p", "hint", zh ? "这里统计引用位置。来源是否支持论点仍需核实。" : "This counts where citations appear. Check each source to see whether it supports the claim."));
    if (c.unresolved) box.append(h("p", "hint", zh ? `${c.unresolved} 处引用编号缺少对应来源。` : `${c.unresolved} citation marker(s) have no matching source.`));
    box.append(list(c.claims.slice(0, 50).map((claim) => citationNode(claim, zh, openClaims)), "claim-list"));
    if (c.claims.length > 50) box.append(h("p", "hint", zh ? `显示前 50 条。可在「来源与下载」导出已记录的 ${c.claims.length} 条。` : `Showing the first 50. Export all ${c.claims.length} recorded claims under Sources and downloads.`));
    if (c.truncated) box.append(h("p", "hint", zh ? "引用扫描已达到上限。" : "The citation scan reached its limit."));
  } else {
    box.append(h("p", "hint", zh ? "回答里暂无可列出的论点。" : "There are no claims to list in this answer."));
  }
  fold.append(summary, box);
  return fold;
}

function linkGoalNode(reading: NonNullable<ReturnType<typeof linkReadingGoal>>): HTMLElement {
  const box = h("div", "bd-goal");
  const link = h("a", "src-title", reading.zh ? "打开原链接" : "Open original link");
  link.href = reading.url;
  link.target = "_blank";
  link.rel = "noreferrer noopener";
  box.append(h("div", "", reading.goal), link);
  return box;
}

const usd = (n: number) => (n === 0 ? "$0" : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
const tokenLine = (u: { input: number; output: number; cacheRead: number }) => `${k(u.input)} in · ${k(u.output)} out · ${k(u.cacheRead)} cached`;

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
  for (const warning of usageWarnings(v, h)) box.append(warning);
  if (v.recent.length) {
    box.append(list(v.recent.slice(0, 5).map(usageRunNode), "lib-list"));
    if (v.recent.length > 5) box.append(h("p", "hint", "The Spend dialog lists the newest 20 runs."));
  }
  return section("Spend", box);
}

initSystem({ els, state, api, h, panelErrorText, section, list, usd });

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

function needNode(n: Board["needs"][number], zh = getLang() === "zh"): HTMLElement {
  const li = h("li", `bd-need-row${n.important ? " important" : ""}`);
  const btn = h("button", "bd-need") as HTMLButtonElement;
  btn.type = "button";
  btn.title = `Open #${n.taskId}`;
  const head = h("div", "bd-need-head");
  if (n.important) head.append(h("span", "bd-need-star", "★"));
  head.append(h("b", "", n.title), h("span", "bd-need-label", zh ? (n.source === "card" ? "待处理" : "等待中") : n.label.replace(/_/g, " ")));
  btn.append(head);
  if (n.detail) btn.append(h("div", "bd-need-meta", n.detail));
  btn.append(h("div", "bd-need-meta", `${n.who} · #${n.taskId} · ${zh ? "等待始于" : "since"} ${clock(n.since)}`));
  btn.onclick = () => select(n.taskId);
  li.append(btn);
  return li;
}

function capabilityStatusLabel(status: string, zh = true): string {
  if (!zh) return status === "done" ? "Done" : status === "working" ? "In progress" : status === "verifying" ? "Checking" : status === "failed" ? "Failed" : status === "blocked" ? "Paused" : status === "cancelled" ? "Cancelled" : "Waiting";
  return status === "done" ? "完成" : status === "working" ? "执行中" : status === "verifying" ? "核验中" : status === "failed" ? "失败" : status === "blocked" ? "暂停" : status === "cancelled" ? "已取消" : "等待";
}

function renderBoard(tm: Team, view: SourcesView | null, cites: CitationView | null, usage: UsageView | null, sourcesUnavailable = false): HTMLElement[] {
  const sources: SourceRef[] = view?.sources ?? [];
  const srcState = sourceState(view, sourcesUnavailable);
  const b = tm.board;
  const problem = boardProblem(b);
  if (problem) throw new Error(problem);
  const root = state.tasks.get(tm.rootId);
  const out: HTMLElement[] = [];
  const capability = Boolean(b.kind);
  const reading = root ? linkReadingGoal(root, getLang()) : null;
  const zh = capability ? b.language !== "en" : reading?.zh ?? getLang() === "zh";
  const goal = reading ? linkGoalNode(reading) : h("div", "bd-goal");
  if (!reading) goal.append(inline(b.goal.length > 500 ? `${b.goal.slice(0, 499)}…` : b.goal, onTask));
  const line = h("div", "bd-line");
  line.append(h("span", `dot ${b.status}`), h("span", "", [capability ? capabilityStatusLabel(b.status, zh) : statusLabel(b.status), b.route && `${b.route} · ${b.effort}`, b.owner && `${zh ? "执行者" : "Executor"}: ${b.owner}`].filter(Boolean).join(" · ")));
  if (b.needs.length) {
    const queue = h("button", "small ghost", zh ? "打开待决策队列" : "Open decision queue") as HTMLButtonElement;
    queue.type = "button";
    queue.onclick = decisionsUi.open;
    out.push(section(zh ? `等待你处理 (${b.needs.length})` : `Needs you (${b.needs.length})`, list(b.needs.map((need) => needNode(need, zh)), "bd-needs"), h("p", "hint", zh ? "队列顺序和星标由你管理，不会发送给模型，也不作为证据。" : "The queue order and stars are yours; they are never sent to a model or counted as evidence."), state.meta?.capabilities?.decisions ? queue : null));
  }
  if (capability && b.progress) {
    const progress = h("div", "bd-progress");
    const bar = h("div", "bd-progress-bar");
    const fill = h("div", "bd-progress-fill");
    fill.style.width = `${b.progress.percent}%`;
    bar.append(fill);
    progress.append(h("div", "bd-progress-label", zh ? `总体进度 · ${b.progress.done}/${b.progress.total} 步完成` : `Overall progress · ${b.progress.done}/${b.progress.total} steps complete`), bar);
    out.push(section(zh ? "任务看板" : "Task board", progress));
  }
  const stepsAt = out.length;
  if (!capability) out.push(section(zh ? "目标" : "Goal", goal, line,
    b.truncated ? h("p", "hint", zh ? "看板扫描达到 60 个任务上限，更深层任务未显示。" : "The board's 60-task scan stopped before the whole tree; deeper tasks are not shown here.") : null));
  const result = root?.result?.replace(/<verdict>[\s\S]*?<\/verdict>/g, "").trim();
  if (result && b.status === "done") {
    const body = h("div", "bd-answer");
    let more: HTMLButtonElement | null = null;
    if (capability) body.append(markdown(result, onTask));
    else {
      // The same abstract, the same control and the same remembered state as the conversation: the answer
      // must not read differently depending on which panel the person opened it in.
      const mount = h("div", "bd-answer-body");
      body.append(mount);
      more = longAnswer(mount, result, { key: "task:" + tm.rootId, scroller: els.pane });
    }
    out.push(section(zh ? "结果" : "Answer", body, more));
    const recalled = (state.detail?.events ?? [])
      .filter((row) => row.event.kind === "memory" && row.event.action === "recall")
      .map((row) => row.event as { kind: "memory"; action: "recall"; id: string; key: string; origin: string; area: string; source: string; reason?: string; count?: number });
    if (recalled.length) {
      const origin = (value: string) => value === "person" ? (zh ? "用户原话" : "your words") : value === "plugin" ? (zh ? "插件提取" : "plugin") : value === "model" ? (zh ? "模型推断" : "model inference") : value === "external" ? (zh ? "外部资料" : "external") : (zh ? "旧记录" : "legacy");
      out.push(section(zh ? "本次用到了什么" : "What this answer used", list(recalled.map((event) => `**${event.key}** · ${origin(event.origin)} · ${event.area}${event.source ? ` · ${zh ? "来源" : "source"} #${event.source}` : ""}${event.reason ? ` · ${event.reason}` : ""}`))));
    }
  }
  const detailsAt = out.length;
  let stepSection: HTMLElement | null = null;
  const citationsRelevant = Boolean(
    root?.web ||
      root?.meta?.research === "1" ||
      root?.contract?.acceptance?.some((c) => c.kind === "citations" || c.kind === "retrieval" || c.kind === "support") ||
      (cites && cites.cited > 0),
  );
  if (cites && ((citationsRelevant && !capability) || isDevMode())) {
    const previous = boardRoot === tm.rootId ? els.pane.querySelector<HTMLDetailsElement>(".bd-cite-fold") : null;
    out.push(renderCitations(cites, zh, previous));
  }
  const src = h("div", "bd-src");
  if (sources.length) {
    src.append(list(sources.slice(0, 100).map(sourceNode), "src-list"));
    if (sources.length > 100) src.append(h("p", "hint", zh ? `仅显示前 100 条，共 ${sources.length} 条；导出最多包含 500 条。` : `Showing the first 100 of ${sources.length}. The export carries up to the 500-source cap.`));
  } else if (srcState === "unavailable") {
    src.append(h("p", "hint", zh ? "运行中的服务不支持来源记录，页面可能比服务更新。请重启 VicBot 并刷新；在恢复前，不能据此判断没有读取来源。" : "The source ledger is not available in the running daemon because the page is newer than the server. Restart VicBot, then reload this page. Until then, this is not evidence that nothing was read."));
  } else if (view?.toolCalls) {
    // Do not turn tool activity into citations: a tool call is not a URL record, and its input is
    // summarized. Say what the record shows and what it cannot support.
    src.append(h("p", "hint", zh ? `记录显示已调用 ${view.toolCalls} 次工具${view.tasksTruncated ? "（仅统计已扫描任务）" : ""}，但没有记录来源网址。工具调用不等于引用，摘要日志也不能证明没有读取内容。` : `The record shows ${view.toolCalls} tool call${view.toolCalls === 1 ? "" : "s"}${view.tasksTruncated ? " in the scanned tasks" : ""}, but none emitted a source URL. Tool activity is not a citation, and summarized tool output is not proof that nothing was read.`));
  } else src.append(h("p", "hint", zh ? "本会话没有记录来源网址。工具日志经过摘要，因此没有记录不等于没有读取。" : "No source URLs were recorded in this conversation. The tool log is summarized, so absence is not proof that nothing was read."));
  if (view?.tasksTruncated) src.append(h("p", "hint", zh ? "本会话超过 60 个任务，其余任务的来源未扫描。" : "This conversation has more than 60 tasks; sources from the rest were not scanned."));
  if (view?.truncated) src.append(h("p", "hint", zh ? "来源记录达到 500 条上限，导出也使用同一上限。" : "The source ledger hit its 500-source cap; the export has the same cap."));
  const hasCompleteSource = sources.some((s) => !s.partial);
  if (sources.length && !hasCompleteSource) src.append(h("p", "hint", zh ? "文献导出至少需要一条完整网址；这里记录的网址均被截断。" : "A bibliography export needs at least one complete URL; every recorded URL here was truncated."));
  const downloads: HTMLElement[] = [];
  // The same stale daemon that lacks the ledger also lacks the evidence download; do not offer a
  // button that can only 404.
  if (srcState !== "unavailable") {
    const md = h("button", "small ghost", zh ? "导出 .md" : "Export .md");
    md.onclick = () => void downloadEvidence(tm.rootId, "md");
    const json = h("button", "small ghost", zh ? "导出 .json" : "Export .json");
    json.onclick = () => void downloadEvidence(tm.rootId, "json");
    const copy = h("button", "small ghost", zh ? "阅读版" : "Reading copy");
    copy.title = zh ? "可打印的 HTML，包含回答、引用、来源和检查；可打印为 PDF。" : "Print-ready HTML of the answer, citations, sources and checks; print it to PDF.";
    copy.onclick = () => void downloadEvidence(tm.rootId, "html");
    downloads.push(md, json, copy);
    // A bibliography needs at least one complete URL; truncated rows stay in the ledger but are not
    // exported as citations that cannot resolve.
    if (hasCompleteSource) {
      const bib = h("button", "small ghost", zh ? "导出 .bib" : "Export .bib");
      bib.onclick = () => void downloadEvidence(tm.rootId, "bibtex");
      const ris = h("button", "small ghost", zh ? "导出 .ris" : "Export .ris");
      ris.onclick = () => void downloadEvidence(tm.rootId, "ris");
      downloads.push(bib, ris);
    }
  }
  const sourceDetails = h("details", "bd-collapse");
  sourceDetails.open = !capability;
  sourceDetails.append(h("summary", "", zh ? `来源与下载 (${sources.length})` : `Sources and downloads (${sources.length})`), section(zh ? `来源 (${sources.length})` : `Sources (${sources.length})`, src, ...downloads));
  out.push(sourceDetails);
  if (state.attachEnabled) {
    const box = h("div", "bd-src att-list");
    const files = state.taskFiles?.attachments ?? [];
    if (files.length) {
      box.append(
        list(
          files.map((a) => {
            const li = h("li", "att-item");
            const head = h("div", "att-head");
            head.append(
              h("span", "att-order", a.index ? `[${a.index}]` : ""),
              h("span", "att-name", a.name),
              h("span", `att-status ${a.status}`, attachStatus(a)),
            );
            li.append(head, h("div", "att-meta", `${fmtBytes(a.bytes)} · ${new Date(a.createdAt).toLocaleDateString()}${a.error ? ` · ${a.error}` : ""}`));
            const actions = h("div", "att-actions");
            const read = h("button", "small ghost", zh ? "按页查看" : "Read a page");
            read.type = "button";
            read.onclick = () => void openFilePanel({ id: a.id, name: a.name, pages: a.pages ?? null }, 1, read);
            actions.append(read);
            const dl = h("button", "small ghost", zh ? "下载" : "Download");
            dl.type = "button";
            dl.onclick = () => void downloadAttachment(a.id, a.name);
            actions.append(dl);
            if (canWriteFiles()) {
              const rm = h("button", "small ghost", zh ? "移除" : "Remove");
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
      if (state.taskFiles?.truncated) box.append(h("p", "hint", zh ? `仅显示前 ${files.length} 个文件。` : `Showing the first ${files.length} of this conversation's files.`));
    } else {
      box.append(h("p", "hint", zh ? "本会话没有附件。可从输入框添加；附件由你提供，属于不可信内容，不自动视为来源或证据。" : "No files attached to this conversation. Attach one from the composer; content is person-provided and untrusted, never a source or evidence."));
    }
    out.push(section(zh ? `附件 (${files.length})` : `Attachments (${files.length})`, box));
  }
  if (!capability && b.roster.length) {
    out.push(section(`Bots and parts (${b.roster.length})`, list(b.roster.map(rosterNode), "bd-roster"), h("p", "hint", "Observed from task rows and the run record: task status, recorded run state, last visible step. “No run” means no run is active, not that a process is alive; an old step can stay visible.")));
  } else if (b.bots.length) {
    // An older daemon sends only names. Keep that answer usable instead of hiding it.
    const chips = h("div", "bd-bots");
    for (const x of b.bots) chips.append(h("span", "chip", x));
    out.push(section(zh ? "执行者" : "Bots on this", chips));
  }
  if (!capability && b.packs.length) {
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
      const head = h("div", "bd-part-head");
      head.append(h("span", `dot ${p.status}`), h("b", "", capability ? p.title : p.key), h("span", "bd-part-status", capability ? capabilityStatusLabel(p.status, zh) : statusLabel(p.status)));
      if (!capability) head.append(h("span", "bd-ph", [p.route, p.harness].filter(Boolean).join(" · ")));
      li.append(head);
      if (p.statusReason || p.lead) {
        const lead = h("div", "bd-lead");
        lead.append(inline(p.statusReason ?? p.lead ?? "", onTask));
        li.append(lead);
      }
      if (p.attempts || p.checks?.length || p.cost) {
        const detail = h("details", "bd-part-detail");
        detail.append(h("summary", "", zh ? "执行详情" : "Execution details"));
        detail.append(h("p", "hint", [p.harness ? `${zh ? "执行者" : "Executor"}: ${p.harness}` : "", typeof p.attempts === "number" ? `${zh ? "检查次数" : "Check attempts"}: ${p.attempts}` : "", p.cost ? `${zh ? "费用" : "Cost"}: $${p.cost.toFixed(4)}` : ""].filter(Boolean).join(" · ")));
        if (p.checks?.length) detail.append(list(p.checks));
        li.append(detail);
      }
      if (!(capability && p.synthetic)) {
        li.onclick = (event) => {
          if ((event.target as HTMLElement).closest("details")) return;
          select(p.id);
        };
      }
      return li;
    });
    stepSection = section(capability ? (zh ? "执行步骤" : "Steps") : `Parts (${b.parts.length})`, list(rows));
    if (!capability) out.push(stepSection);
  }
  if (!capability && b.findings.length) out.push(section("Agent claims (not evidence)", list(b.findings.map((f) => `**${f.from}:** ${f.text}`)), h("p", "hint", "What bots concluded or flagged. Assess them against the recorded sources and check results above; sources can be unverified harness claims, and model checks are judgement, not proof.")));
  if (!capability && b.open.length) out.push(section("Open questions", list(b.open)));
  if (!capability) {
    out.push(section("Done when", b.doneWhen.length ? list(b.doneWhen) : h("p", "hint", "No checks: the worker's own pass is enough.")));
    if (b.checks.length) out.push(section("Checks (latest attempt each)", list(b.checks.map((c) => `${c.ok ? "✓" : "✗"} **${c.id}**${c.attempt > 1 ? ` (try ${c.attempt})` : ""}: ${c.detail}`), "checks")));
    if (b.files.length) out.push(section("Files", list(b.files.map((f) => `\`${f}\``))));
  }
  const u = b.budget;
  if (u?.used && u?.limit) out.push(section(zh ? "预算" : "Budget", h("p", "hint", zh ? `${u.used.toolCalls}/${u.limit.toolCalls} 次工具调用 · ${u.used.minutes.toFixed(1)}/${u.limit.minutes} 分钟 · $${u.used.cost.toFixed(2)}/$${u.limit.cost.toFixed(2)}` : `${u.used.toolCalls}/${u.limit.toolCalls} tool calls · ${u.used.minutes.toFixed(1)}/${u.limit.minutes} min · $${u.used.cost.toFixed(2)}/$${u.limit.cost.toFixed(2)}`)));
  if (usage && !capability) out.push(renderSpend(usage));
  if (capability) {
    const details = out.splice(detailsAt);
    if (details.length) {
      const fold = h("details", "bd-collapse");
      fold.append(h("summary", "", zh ? "来源与执行记录" : "Sources and execution records"), ...details);
      out.push(fold);
    }
    if (stepSection) out.splice(stepsAt, 0, stepSection);
  }
  return out;
}

function renderDetailCards(): void {
  const open = state.detail?.cards.filter((c) => c.status === "open") ?? [];
  els.dCards.replaceChildren(...open.map(cardNode));
}

const toolRows = new Map<string, HTMLElement>();

function eventNode(se: StoredEvent): HTMLElement | null {
  const ev: VEvent = se.event;
  const zh = getLang() === "zh";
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
      det.append(h("summary", "", t("progressThinkingLog")), h("p", "", ev.text));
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
    case "keywords":
      return h("li", "ev-meta", `${ev.source === "chair" ? "Chair" : "Worker"} indexed topic terms: ${ev.terms.join(", ")}`);
    case "check": {
      const li = h("li", `ev-check ${ev.ok ? "ok" : "bad"}`, `${ev.ok ? "✓" : "✗"} check ${ev.checkId} (${ev.check}): ${ev.detail}`);
      const r = ev.receipt;
      if (r) {
        const bits = [
          r.cmd ? `cmd: ${r.cmd}` : "",
          r.exitCode !== undefined ? `exit ${r.exitCode ?? "?"}${r.expectExit !== undefined && r.expectExit !== 0 ? ` (expected ${r.expectExit})` : ""}` : "",
          r.timedOut ? "timed out" : "",
          r.durationMs !== undefined ? `${r.durationMs} ms` : "",
          r.changed?.length ? `changed: ${r.changed.join(", ")}` : "",
          r.path ? `${r.path}${r.bytes !== null && r.bytes !== undefined ? ` · ${r.bytes} bytes` : ""}` : "",
          r.rows !== undefined ? `${r.rows} rows` : "",
          r.uniqueCounts ? Object.entries(r.uniqueCounts).map(([name, count]) => `${name}=${count}`).join(", ") : "",
          r.missing?.length ? `missing: ${r.missing.join(", ")}` : "",
          r.sha256 ? `sha256 ${r.sha256}` : "",
        ].filter(Boolean);
        if (bits.length) li.append(h("span", "ev-receipt", bits.join(" · ")));
      }
      return li;
    }
    case "artifacts":
      return h("li", "ev-meta", `Artifacts observed: ${ev.artifacts.map((a) => `${a.path}${a.exists ? ` (${a.bytes ?? 0} bytes, sha256 ${a.sha256})` : " (missing)"}`).join(" · ")}`);
    case "handoff": {
      const li = h("li", "ev-meta");
      li.append(linked(`Handoff ${ev.phase}${ev.route ? ` → ${ev.route}` : ""}${ev.taskId ? ` #${ev.taskId}` : ""}: ${ev.reason}`));
      return li;
    }
    case "steer":
      return h("li", "ev-meta", `Note ${ev.phase}: ${ev.text.slice(0, 160)}`);
    case "claim":
      return h("li", ev.blocking ? "ev-error" : "ev-meta", `[${ev.id}] ${ev.from} → ${ev.to ?? "Chair"} · ${ev.act} · ${ev.text}`);
    case "discussion": {
      const text = ev.phase === "opened" ? ev.question
        : ev.phase === "round" ? `${ev.record.round} · ${ev.record.summary}`
        : ev.phase === "renewed" ? ev.swaps.map((swap) => swap.reason).join(" · ")
        : `${ev.ending.ending} · ${ev.ending.reason}`;
      return h("li", "ev-meta", `${t("discussion")} · ${text}`);
    }
    case "status":
      return h("li", "ev-meta", `${ev.from.replace(/_/g, " ")} → ${ev.to.replace(/_/g, " ")}${ev.reason ? `: ${ev.reason}` : ""}`);
    case "context":
      return h("li", "ev-meta", `Context: ${ev.promptKind}, ${k(ev.chars)} chars (stable prefix ${k(ev.stableChars)})${ev.cut.length ? `, cut: ${ev.cut.join(", ")}` : ""}`);
    case "session":
      return ev.state === "lost" ? h("li", "ev-notice", `Session lost: ${ev.note ?? ""}`) : null;
    case "bot":
      // A child bot that was not tracked is worth a line; a normal registration is not.
      return ev.action === "not-registered" || ev.action === "registration-failed" ? h("li", "ev-notice", zh ? `临时 Bot 未登记：${ev.reason}` : `Temporary bot not registered: ${ev.reason}`) : null;
    case "permit":
      // A refusal or a revocation is the one line a person needs: the work stopped because the
      // permission ended, and which permission it was.
      return ev.action === "refused" || ev.action === "revoked"
        ? h("li", "ev-notice", zh ? `执行许可已失效：${ev.reason}` : `Execution permission ended: ${ev.reason}`)
        : null;
    case "usage":
    case "exit":
      return null;
    case "triage":
      return ev.phase === "locating" ? h("li", "ev-notice", zh ? "正在定位会话…" : "Locating the conversation…") : null;
    case "memory": {
      // The per-call rows are a denominator for measurement, not a line the person needs per prompt.
      if (ev.action === "search" || ev.action === "search.skip") return null;
      const source = ev.source ? ` · ${zh ? "来源" : "source"} ${ev.source}` : "";
      if (ev.action === "recall") return h("li", "ev-meta", `${zh ? "本次用到记忆" : "Memory used"}：${ev.key} · ${ev.origin} · ${ev.area}${source}${ev.reason ? ` · ${ev.reason}` : ""}${ev.count ? ` ×${ev.count}` : ""}`);
      const action = ev.action === "correct" ? zh ? "已更正记忆" : "Memory corrected" : ev.action === "commit" ? zh ? "已保存记忆" : "Memory saved" : zh ? "已更新召回设置" : "Memory recall updated";
      return h("li", "ev-meta", `${action}：${ev.key} · ${ev.origin} · ${ev.area}${source}`);
    }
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
    case "workorder": {
      const zh = (cn: string, en: string) => (getLang() === "zh" ? cn : en);
      const reading = linkReadingGoal(t, getLang());
      const rows = d.ledger
        .filter((row) => row.action === "plan.amend" || row.action === "plan.replan")
        .slice(-6)
        .map((row) => {
          const detail = row.detail as Record<string, unknown>;
          const text = typeof detail.text === "string" ? detail.text : typeof detail.reason === "string" ? detail.reason : JSON.stringify(detail);
          return `${new Date(row.ts).toLocaleString()} · ${row.action} · ${String(text).slice(0, 240)}`;
        });
      const notes = d.notes.slice(-4).map((n) => `${n.status} · ${n.text.slice(0, 240)}`);
      const checks = d.checks
        .filter((c, i, all) => all.findIndex((x) => x.checkId === c.checkId) === i)
        .slice(-12);
      const artifacts = h("textarea", "json") as HTMLTextAreaElement;
      artifacts.value = t.contract.artifacts.join("\n");
      artifacts.rows = 4;
      artifacts.spellcheck = false;
      const save = h("button", "small primary", zh("保存交付物", "Save deliverables"));
      const msg = h("p", "hint");
      save.onclick = async () => {
        const next = artifacts.value.split(/\n+/).map((x) => x.trim()).filter(Boolean);
        try {
          const updated = await send<Task>({ type: "contract", taskId: t.id, contract: { ...t.contract, artifacts: next } });
          state.tasks.set(updated.id, updated);
          d.task = updated;
          msg.textContent = zh("已保存；从下一次运行开始使用。", "Saved; used from the next run.");
          msg.className = "hint";
        } catch (err) {
          msg.textContent = (err as Error).message;
          msg.className = "error";
        }
      };
      const change = h("button", "small", zh("发送变更要求", "Send a change request"));
      change.onclick = () => {
        setTarget(t.id);
        els.input.focus();
        toast(zh("在输入框写明要改的目标或阈值；它会作为计划修订，已完成步骤保留。", "Write the new goal or threshold; it becomes a plan amendment and completed work is kept."));
      };
      const changeRow = h("div", "row");
      changeRow.append(change);
      const allow = [
        `${zh("路由", "Route")}：${t.route ?? zh("未定", "unrouted")} · ${t.effort} · ${t.shape}`,
        `${zh("权限", "Trust")}：${t.trust}`,
        `${zh("浏览器", "Browser")}：${t.meta.browser === "1" ? zh("允许", "on") : zh("未开启", "off")}`,
      ];
      const listed = (title: string, xs: string[]) => section(title, xs.length ? list(xs) : h("p", "hint", zh("未声明。", "None declared.")));
      if (t.meta.capability || t.meta.articleReading === "1") {
        const capabilityZh = reading?.zh ?? (t.meta.capabilityLanguage === "zh" || t.meta.capabilityLanguage === "en"
          ? t.meta.capabilityLanguage === "zh"
          : t.meta.articleLanguage ? t.meta.articleLanguage === "zh" : getLang() === "zh");
        const fields: [string, string][] = [
          [capabilityZh ? "目标" : "Goal", t.meta.capabilityGoal ?? t.meta.articleGoal ?? t.goal],
          [capabilityZh ? "初始交付物" : "Initial deliverable", t.meta.capabilityInitialDeliverable ?? t.meta.articleInitialDeliverable ?? (t.meta.articleDelivery === "save" ? capabilityZh ? "一份结构化文章速览" : "A structured article brief" : t.meta.articleDelivery === "summarize" ? capabilityZh ? "一份简短的中文速览" : "A concise brief" : capabilityZh ? "一份简短的中文论文速览" : "A concise paper brief")],
          [capabilityZh ? "怎样算完成" : "Done when", t.meta.capabilityDoneWhen ?? t.meta.articleDoneWhen ?? (t.meta.articleDelivery === "save" ? capabilityZh ? "核对出处、保存结构化信息" : "Verify provenance and save the structured reading" : t.meta.articleDelivery === "summarize" ? capabilityZh ? "核对论文出处、发出速览、保存到知识库" : "Verify the paper, send the brief, and save it in the Library" : capabilityZh ? "核对论文出处、发出速览、确认已保存" : "Verify the paper, send the brief, and confirm it was saved")],
          [t.meta.capabilityScopeLabel ?? (t.meta.articleReading === "1" ? capabilityZh ? "阅读范围" : "Reading scope" : capabilityZh ? "工作范围" : "Scope"), t.meta.capabilityScope ?? t.meta.articleReadScope ?? (capabilityZh ? "文章直接引用的论文，以及理解结论所需的数据和补充材料" : "Papers directly cited by the article, plus data and supplements needed to understand the conclusions")],
        ];
        const completed = t.status === "done" ? (capabilityZh ? "已完成" : "Done") : t.status === "cancelled" ? (capabilityZh ? "已取消" : "Cancelled") : t.status === "blocked" ? (capabilityZh ? "已暂停" : "Blocked") : capabilityZh ? "进行中" : "In progress";
        els.pane.replaceChildren(
          section(capabilityZh ? "目标" : "Goal", reading ? linkGoalNode(reading) : h("p", "", fields[0]![1])),
          section(capabilityZh ? "初始交付物" : "Initial deliverable", h("p", "", fields[1]![1])),
          section(capabilityZh ? "怎样算完成" : "Done when", h("p", "", fields[2]![1])),
          section(fields[3]![0], h("p", "", fields[3]![1])),
          section(capabilityZh ? "当前状态" : "Status", h("p", "", `${completed} · ${t.harness ?? "VicBot"}${t.statusReason ? ` · ${t.statusReason}` : ""}`)),
          changeRow,
          h("p", "hint", capabilityZh ? "工具调用和内部检查保留在原始日志；结果会同步到聊天和任务看板。" : "Tool calls and internal checks stay in the raw log. The result is shared across chat and the board."),
        );
        return;
      }
      const saveRow = h("div", "row");
      saveRow.append(save);
      els.pane.replaceChildren(
        reading
          ? section(reading.zh ? "目标" : "Goal", linkGoalNode(reading), h("p", "hint", reading.zh ? "这条旧任务的记忆收录状态未知。" : "Memory status is unknown for this older task."))
          : section(zh("目标", "Goal"), h("p", "", t.goal)),
        section(zh("允许的操作", "Allowed operations"), list(allow)),
        listed(zh("交付物（可编辑）", "Deliverables (editable)"), []),
        artifacts,
        saveRow,
        msg,
        listed(zh("完成检查", "Done when"), checks.map((c) => `${c.checkId} · ${c.kind} · ${c.ok ? zh("通过", "pass") : zh("未通过", "fail")} · ${c.detail.slice(0, 180)}`)),
        listed(zh("约束", "Constraints"), t.contract.constraints),
        listed(zh("最近的要求变更", "Recent requirement changes"), rows),
        listed(zh("最近消息", "Recent messages"), notes),
        changeRow,
        h("p", "hint", zh("目标变化会作为计划修订记录；只追问会改变结果或权限的歧义。", "Goal changes are recorded as plan amendments; only ambiguity that changes the result or authority is asked back.")),
      );
      return;
    }
    case "discussion": {
      const tm = state.team;
      if (!tm) return void els.pane.replaceChildren(h("p", "hint", "Loading…"));
      const zh = tm.board.kind ? tm.board.language !== "en" : getLang() === "zh";
      const ol = h("ol", "disc");
      for (const say of tm.discussion) ol.append(sayNode(say, t.id));
      const empty = h("p", "hint", zh ? "暂时没有可显示的对话记录。" : "Nobody has said anything yet.");
      // Simple mode keeps the conversation; the explanation of how it was rebuilt is developer detail.
      const note = isDevMode() ? [h("p", "hint", zh ? "按任务记录重建，不是实时逐字转录：显示你的消息、进展、待回答问题与最终结果。工具调用和内部交接在原始日志。" : "Reconstructed from the run record, not a live transcript: routing, plans, results, reviews and your notes. Tool calls are in the progress card and the raw log.")] : [];
      els.pane.replaceChildren(tm.discussion.length ? ol : empty, ...note);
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
      for (const c of ["check", "kind", "attempt", "result", "detail", "observed"]) head.append(h("th", "", c));
      table.append(head);
      for (const c of d.checks) {
        const tr = h("tr");
        const r = c.receipt;
        const observed = r
          ? [
              r.cmd,
              r.exitCode !== undefined ? `exit ${r.exitCode ?? "?"}${r.expectExit !== undefined && r.expectExit !== 0 ? ` (expected ${r.expectExit})` : ""}` : "",
              r.timedOut ? "timed out" : "",
              r.durationMs !== undefined ? `${r.durationMs} ms` : "",
              r.changed?.length ? `changed: ${r.changed.join(", ")}` : "",
              r.path ? `${r.path}${r.bytes !== null && r.bytes !== undefined ? ` · ${r.bytes} bytes` : ""}` : "",
              r.rows !== undefined ? `${r.rows} rows` : "",
              r.uniqueCounts ? Object.entries(r.uniqueCounts).map(([name, count]) => `${name}=${count}`).join(", ") : "",
              r.missing?.length ? `missing: ${r.missing.join(", ")}` : "",
              r.sha256 ? `sha256 ${r.sha256}` : "",
            ].filter(Boolean).join(" · ")
          : "";
        tr.append(h("td", "", c.checkId), h("td", "", c.kind), h("td", "", String(c.attempt)), h("td", c.ok ? "ok-t" : "bad-t", c.ok ? "pass" : "fail"), h("td", "", c.detail.slice(0, 400)), h("td", "receipt-cell", observed));
        table.append(tr);
      }
      const artifactsEvent = [...d.events].reverse().find((e) => e.event.kind === "artifacts");
      const artifactList = h("ul", "bd-list");
      if (artifactsEvent?.event.kind === "artifacts") {
        for (const a of artifactsEvent.event.artifacts) artifactList.append(h("li", "", `${a.path}${a.exists ? ` · ${a.bytes ?? 0} bytes · ${a.sha256}` : " · missing"}`));
      }
      let artifactBox: HTMLElement | null = null;
      if (artifactsEvent?.event.kind === "artifacts") {
        artifactBox = h("div", "bd-sec");
        artifactBox.append(h("h4", "", "Artifact receipts (SHA-256 observed at verification)"), artifactList);
      }
      // A paused task has no results yet because no run has finished, not because a check is broken.
      const paused = ["waiting_input", "waiting_approval", "needs_route", "blocked"].includes(t.status);
      // The waiting reason is usually the open question itself; repeating it here would be a third copy.
      const empty = paused
        ? h("p", "hint", `No check results yet: the task is ${t.status.replace(/_/g, " ")}. Checks run when a run finishes.`)
        : h("p", "hint", "No results yet.");
      els.pane.replaceChildren(h("p", "hint", t.contract.acceptance.length ? "Done when:" : "No checks: a pass verdict is enough."), list, ...(artifactBox ? [artifactBox] : []), d.checks.length ? table : empty);
      return;
    }
    case "contract": {
      const writable = state.meta?.you.scope !== "notify";
      const area = h("textarea", "json");
      area.value = JSON.stringify(t.contract, null, 2);
      area.spellcheck = false;
      area.readOnly = !writable;
      const save = h("button", "small primary", "Save contract");
      const msg = h("p", "hint", `Tier: ${t.contractTier}. Checks: cmd {cmd}, test {cmd}, file {path, contains?, sha256?}, artifact {path, sha256?, minBytes?}, table {path, rows?, unique?, required?}, citations {minCoverage?, allowEmpty?}, retrieval {minCoverage?, maxPages?}, support {minSupport?, maxClaims?, maxPages?, allowEmpty?}, judge {rubric}, human {ask}. Applies from the next run.`);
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
      if (pendingLanding === m.task.id && atHome() && (visible(m.task) || m.task.meta.mergedInto)) {
        pendingLanding = null;
        if (!els.input.value.trim() && !state.pendingFiles.length && !state.quote) landed(m.task.meta.mergedInto || m.task.id);
      }
      {
        const a = activity.get(m.task.rootId);
        if (a && a.pendingAt > 0) settlePending(a);
      }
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
      if (atHome() && m.task.rootId === m.task.id) renderThread();
      // A status or child-lifecycle change can alter the roster, the needs queue and the parts.
      if (state.detail && rootId(m.task.id) === rootId(state.detail.task.id)) refreshTeam();
      // A task entering or leaving a waiting state changes the conversation-wide queue.
      decisionsUi.refresh();
      return;
    case "event": {
      const ev = m.event.event;
      if (ev.kind !== "thinking") {
        track(m.taskId, m.event);
        const a = activity.get(rootId(m.taskId));
        if (a && a.pendingAt > 0) settlePending(a);
        renderActivitySoon(rootId(m.taskId));
      }
      // Tool and notice lines become the roster's "last step"; refresh when they settle, not on start.
      const teamChange = ["run", "check", "route", "handoff", "steer", "source", "verdict", "limit", "status", "user", "notice", "usage", "claim", "discussion", "memory", "triage"].includes(ev.kind) || ev.kind === "tool";
      if (state.detail && rootId(m.taskId) === rootId(state.detail.task.id) && teamChange) refreshTeam();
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
      decisionsUi.refresh();
      return;
    case "decisions":
      decisionsUi.refresh();
      if (state.detail) refreshTeam();
      return;
    case "update":
      renderUpdateBanner(m.status);
      return;
    case "update-install":
      // The stream is the fast path; the poll keeps the bar honest if a frame is missed.
      lastInstall = m.install;
      renderInstallProgress(m.install);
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
    const stick = nearLatest();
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

let source: Pick<EventSource, "readyState" | "close"> | null = null;
const decisionsUi = initDecisions({
  els,
  state,
  h,
  api,
  send,
  toast,
  isStreamOpen: () => source?.readyState === EventSource.OPEN,
  refreshTeam,
  upsertCard,
  conversationLabel,
  conversationReferences,
  openTask: (taskId, conversationId) => {
    const target = conversationId ?? rootId(taskId);
    if (state.view !== target) openConversation(target);
    void select(taskId);
  },
});
let missedWhileDown = false;
let reconnectTimer: Timer | undefined;
let rechecking = false;
let signedOutNotice = false;
let lastResumeAt = 0;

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
  if (isNativeShell()) mobileConnect?.show();
  else showPair();
}

/** Probe the API before reconnecting so a revoked token does not retry the stream forever. */
async function recheckConnection(forceReconnect = false): Promise<void> {
  if (rechecking) return;
  rechecking = true;
  try {
    try {
      const res = await authFetch("/v1/meta");
      // The probe already has /v1/meta in hand. Adopting its plugin snapshot here is what makes an
      // install or removal on another device add or drop the plugin's page without a reload.
      const probe = (await res.json().catch(() => null)) as { plugins?: Parameters<typeof setPluginStates>[0] } | null;
      if (probe) {
        setPluginStates(probe.plugins);
        renderHostControls();
      }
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
    if (source && source.readyState === EventSource.OPEN && !forceReconnect) setReachable(true);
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
 * A phone WebView can suspend this page without closing its EventSource. On return, discard the
 * possibly stale socket and replay from the last row id instead of trusting readyState === OPEN.
 */
function resumeConnection(): void {
  if (!state.meta || document.visibilityState !== "visible") return;
  const now = Date.now();
  if (now - lastResumeAt < 750) return;
  lastResumeAt = now;
  void recheckConnection(true);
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
    const [meta, tasks, cards, thread] = await Promise.all([
      loadMeta(),
      api<Task[]>("/v1/tasks"),
      api<Card[]>("/v1/cards"),
      api<ThreadRow[]>(`/v1/thread?after=${state.lastThread}`),
    ]);
    if (meta) {
      state.meta = meta;
      setPluginStates(meta.plugins);
      renderHostControls();
    }
    // A snapshot can be older than a live update that arrived while it was in flight. Never move
    // the local copy backwards; the record's timestamps decide.
    for (const t of tasks) {
      const have = state.tasks.get(t.id);
      if (!have || t.updatedAt >= have.updatedAt) state.tasks.set(t.id, t);
    }
    for (const a of activity.values()) {
      if (!a.pendingAt) continue;
      const t = state.tasks.get(a.taskId);
      if (t && (!FINAL.includes(t.status) || t.updatedAt > a.pendingFromUpdatedAt)) settlePending(a);
    }
    const cardAt = (c: Card) => c.answeredAt ?? c.createdAt;
    for (const c of cards) {
      const have = state.cards.get(c.id);
      if (!have || cardAt(c) >= cardAt(have)) state.cards.set(c.id, c);
    }
    // A stream can stay "open" in a suspended mobile WebView while rows keep landing on the
    // daemon. The stream replay covers most gaps, but this explicit row fetch makes a foreground
    // resume correct even when the old socket never reported an error.
    for (const row of thread) {
      const known = state.rows.has(row.id);
      state.rows.set(row.id, row);
      state.lastThread = Math.max(state.lastThread, row.id);
      const conv = convOf(row);
      if (conv) state.touched.set(conv, Math.max(state.touched.get(conv) ?? 0, row.ts));
      if (conv && row.author === "host" && (row.kind === "report" || row.kind === "say" || row.kind === "card")) {
        const a = activity.get(conv);
        if (a && row.id >= a.pendingAfterRow) settlePending(a);
      }
      if (!known && conv && !shows(row) && row.author === "host" && row.delivery !== "suppressed" && (row.kind === "report" || row.kind === "card" || row.kind === "say")) {
        state.unread.set(conv, (state.unread.get(conv) ?? 0) + 1);
      }
    }
    renderList();
    renderThread();
    decisionsUi.refresh();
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
  // Any reconnect is also a catch-up boundary: task, card and thread state may have moved while
  // this page had no usable stream, even if EventSource never fired an error.
  if (source) missedWhileDown = true;
  source?.close();
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  const path = `/v1/stream?cursor=${state.lastThread}`;
  let stream: NonNullable<typeof source>;
  const opened = () => {
    if (source !== stream) return;
    setReachable(true);
    if (missedWhileDown) {
      catchUp();
      // A restart is how an install ends, so a reconnect is also when this page's update status may
      // have become false.
      void refreshUpdate({ afterReconnect: true });
    }
  };
  const message = (data: string) => {
    if (source !== stream) return;
    // A malformed or newer-than-this-page message must not kill the stream handler.
    try {
      onMessage(JSON.parse(data) as BusMessage);
    } catch (err) {
      console.warn("ignored stream message", err);
    }
  };
  const failed = () => {
    if (source !== stream) return;
    missedWhileDown = true;
    els.conn.classList.remove("on");
    els.conn.title = "Reconnecting…";
    stream.close();
    source = null;
    scheduleReconnect();
  };
  const tok = token();
  if (serverBase().endsWith(RELAY_PATH)) {
    stream = relayStream((signal) => authFetch(path, { signal }, tok), { open: opened, message, error: failed });
  } else {
    const events = new EventSource(apiUrl(`${path}${tok ? `&token=${encodeURIComponent(tok)}` : ""}`));
    events.onopen = opened;
    events.onmessage = (event) => message(event.data as string);
    events.onerror = failed;
    stream = events;
  }
  source = stream;
}

els.offlineRetry.onclick = () => {
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  void recheckConnection(true);
  toast("Trying the daemon again…");
};
els.staleReload.onclick = () => location.reload();

// ── pairing and devices ──────────────────────────────────────────────────

function showPair(): void {
  if (linkedPairCode && !els.pairCode.value) els.pairCode.value = linkedPairCode;
  if (!els.pair.open) els.pair.showModal();
}

els.authPair.onclick = () => isNativeShell() ? mobileConnect?.show() : showPair();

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
      const detail = h("div");
      const scope = t(d.scope === "full" ? "deviceScopeFull" : d.scope === "notify" ? "deviceScopeNotify" : "deviceScopeStandard");
      detail.append(h("strong", "", d.name), h("div", "hint", `${scope} · ${d.revoked
        ? t("deviceRevoked")
        : d.lastSeen ? t("deviceLastSeen", { time: ago(d.lastSeen) }) : t("deviceNeverSeen")}`));
      li.append(detail);
      if (!d.revoked) {
        const b = h("button", "small ghost danger", t("deviceRevoke"));
        b.type = "button";
        b.onclick = async () => {
          b.disabled = true;
          try {
            await api(`/v1/devices/${d.id}/revoke`, {});
            await renderDevices();
          } catch (error) {
            setPanelError($("device-list-msg"), error);
            b.disabled = false;
          }
        };
        li.append(b);
      }
      return li;
    }),
  );
  if (!list.length) els.deviceList.replaceChildren(h("li", "hint", t("deviceEmpty")));
}

/**
 * The old dialogs are Settings pages now. Each handle keeps the \`showModal\`/\`close\` shape their
 * own module still calls, while Settings stays the only modal on screen.
 */
const libraryPanel = panelDialog({
  show: () => settingsUiReady?.open("library"),
  hide: () => settingsUiReady?.close(),
  isOpen: () => settingsUiReady?.isOpen("library") === true,
});
const marketPanel = panelDialog({
  show: () => settingsUiReady?.open("market"),
  hide: () => settingsUiReady?.close(),
  isOpen: () => settingsUiReady?.isOpen("market") === true,
});

initWatches({
  els, state, h, api, safeHttpUrl, setPanelError,
  openConversation: (id) => {
    $<HTMLDialogElement>("settings").close();
    openConversation(id);
  },
});

const alarmsUi = initAlarms({
  els, h, api, setPanelError,
  openConversation: (id) => {
    $<HTMLDialogElement>("settings").close();
    openConversation(id);
  },
  closePanel: () => settingsUiReady?.close(),
  isPageVisible: () => settingsUiReady?.isOpen("market") === true && !$("market-page-alarms").hidden,
});

const libraryUi = initLibrary({ els, panel: libraryPanel, state, h, api, authFetch, setPanelError, safeHttpUrl, k, openConversation, rootId, markdown });

/**
 * The concept page lives beside the library, as a second view of the same screen.
 *
 * It is fetched when the tab is opened rather than on every Settings visit: the graph is a derived
 * index over the whole record, and loading it for someone who came to edit a saved source would be
 * work nobody asked for.
 */
/**
 * Usage is capability-gated (the button stays hidden without `caps.usage`), so the page owns its own
 * behaviour and app.ts only keeps the button's visibility.
 */
const usageUi = initUsage({
  h,
  api,
  onOpenConversation: (id) => {
    $<HTMLDialogElement>("usage").close();
    openConversation(id);
  },
});

const kgUi = initKg({
  h,
  api,
  onOpenConversation: (id) => {
    $<HTMLDialogElement>("settings").close();
    openConversation(id);
  },
});

// ── remote host connection (mobile / standalone desktop) ─────────────────

const mobileConnect = isNativeShell()
  ? initMobileConnect(() => !!serverBase() && !!token(), changeConnection)
  : null;

function showHostConnect(): void {
  if (mobileConnect) return mobileConnect.show();
  els.hostUrl.value = serverBase();
  els.hostCode.value = "";
  if (!els.hostDevice.value) els.hostDevice.value = isNativeShell() ? "VicBot Mobile" : navigator.platform || "Browser";
  els.hostConnectMsg.textContent = "";
  els.hostConnectClear.hidden = isNativeShell() || !serverBase();
  if (!els.hostConnect.open) els.hostConnect.showModal();
}

$<HTMLButtonElement>("device-switch-host").onclick = showHostConnect;
els.hostConnectClose.onclick = () => els.hostConnect.close();
els.hostConnectClear.onclick = () => changeConnection("", null);
els.hostConnectGo.onclick = async () => {
  els.hostConnectMsg.textContent = t("hostStatusTesting");
  let base: string;
  try {
    base = connectionBase(els.hostUrl.value);
    if (!base) throw new Error(t("hostUrlPlaceholder"));
  } catch (err) {
    els.hostConnectMsg.textContent = (err as Error).message;
    return;
  }
  const code = els.hostCode.value.trim();
  const deviceName = els.hostDevice.value.trim() || "VicBot Client";
  try {
    if (code) {
      const pairRes = await fetch(`${base}/v1/devices/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name: deviceName }),
        redirect: "error",
      });
      const pairData = (await pairRes.json().catch(() => ({}))) as { token?: string; error?: string };
      if (!pairRes.ok || !pairData.token) throw new Error(pairData.error ?? pairRes.statusText);
      changeConnection(base, pairData.token);
      return;
    }
    const headers: Record<string, string> = {};
    const existing = base === (serverBase() || location.origin) ? token() : null;
    if (existing) headers.authorization = `Bearer ${existing}`;
    const probe = await fetch(`${base}/v1/meta`, { headers, redirect: "error" });
    if (probe.status === 401) {
      els.hostConnectMsg.textContent = t("hostStatusNeedPair");
      els.hostCode.focus();
      return;
    }
    if (!probe.ok) throw new Error(`HTTP ${probe.status}`);
    changeConnection(base, existing);
  } catch (err) {
    els.hostConnectMsg.textContent = `${t("hostStatusErr")} (${(err as Error).message})`;
  }
};

onUiPrefsChange(() => {
  applyStaticI18n();
  renderHostControls();
  renderList();
  renderHead();
  renderThread(false);
  for (const card of activity.values()) renderActivity(card);
  updateComposer();
  if (state.detail) renderDetail();
});

const applyWorkDir = (raw: string): void => {
  const dir = setActiveProject(raw, { save: true });
  if (!dir) return;
  els.workBarInput.value = "";
  els.cwd.value = dir;
  const cur = state.view ? state.tasks.get(state.view) : null;
  if (cur && normalizeDirPath(cur.cwd) !== dir) openConversation(null);
  else {
    renderList();
    renderHead();
    renderThread(false);
    updateComposer();
  }
  els.input.focus();
};

els.editionSeg.onclick = (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-edition]");
  if (!btn) return;
  const next: Edition = btn.dataset.edition === "work" ? "work" : "daily";
  if (next === getEdition()) return;
  setEdition(next);
  const cur = state.view ? state.tasks.get(state.view) : null;
  if (cur && !taskMatchesEdition(cur, next, getActiveProject())) {
    openConversation(null);
  } else {
    renderList();
    renderHead();
    renderThread(false);
    updateComposer();
  }
};
els.brandHome.onclick = () => openConversation(null);

els.workBarEmpty.onsubmit = (e) => {
  e.preventDefault();
  applyWorkDir(els.workBarInput.value);
};

els.workBarSwitch.onclick = () => {
  setActiveProject("", { save: false });
  els.workBarInput.focus();
};

onEditionChange(() => {
  renderList();
  renderHead();
  renderThread(false);
  updateComposer();
});
applyEditionAttr();

// ── real-time push update banner ─────────────────────────────────────────

interface UpdateStatusView {
  supported: boolean;
  channel?: "git" | "release";
  problem: string | null;
  current: string | null;
  latest: string | null;
  behind: number;
  ahead: number;
  dirty: boolean;
  commits: string[];
  releaseUrl?: string | null;
  assetUrl?: string | null;
  releaseNotes?: string | null;
  assets?: UpdateAsset[];
  /** Absent on a daemon from before packaged installs; the page then only offers a download. */
  host?: UpdateHostView;
  install?: UpdateInstallState | null;
}

const UPDATE_DISMISS_KEY = "vicbot.update.dismissed";
let currentUpdateStatus: UpdateStatusView | null = null;
/** What this host can install, and how far the last attempt got: both outlive one check result. */
let updateHost: UpdateHostView | null = null;
let lastInstall: UpdateInstallState | null = null;
/** The download this banner links to, kept so the action row can be repainted without the status. */
let updateDownloadUrl: string | null = null;

/** The phases where an attempt is under way: a second start would be refused, and a restart cannot be stopped. */
const INSTALL_ACTIVE: readonly string[] = ["checking", "downloading", "verifying", "self-test", "installing", "restarting"];

/**
 * Re-read what the daemon knows about the release, and withdraw a banner it has outdated.
 *
 * A reconnect is the moment the page may be holding a status that a restart made false: the banner
 * announces "1.4.2 is available" to a daemon that has just become 1.4.2. The daemon's own check tells
 * it apart, but it runs on a timer, so the offer is also compared against the version the host is
 * actually running — an offer for the running version is spent, whatever the timer has done yet.
 */
async function refreshUpdate(opts: { afterReconnect?: boolean } = {}): Promise<void> {
  // A notify device may write messages and nothing else; the status it cannot read is not asked for.
  if (!state.meta || state.meta.you.scope === "notify") return;
  const offered = currentUpdateStatus?.latest?.replace(/^v/i, "") ?? null;
  const [view, health] = await Promise.all([
    api<{ status: UpdateStatusView | null; host?: UpdateHostView; install?: UpdateInstallState | null }>("/v1/update").catch(() => null),
    opts.afterReconnect && offered ? api<{ version?: string }>("/healthz").catch(() => null) : null,
  ]);
  if (view) {
    updateHost = view.host ?? updateHost;
    if (view.install !== undefined) lastInstall = view.install;
    if (view.install) watchInstall(view.install);
  }
  if (offered && health?.version === offered) {
    renderUpdateBanner(null);
    // Installed and running: the bar that was measuring the install has nothing left to measure.
    watchInstall(null);
    return;
  }
  if (view) renderUpdateBanner(view.status);
}

function dismissedUpdateVersion(): string {
  try {
    return localStorage.getItem(UPDATE_DISMISS_KEY) ?? "";
  } catch {
    return "";
  }
}

/** True while a download, a check of it, or the swap itself is in flight. */
function installInFlight(install: UpdateInstallState | null | undefined): boolean {
  return !!install && INSTALL_ACTIVE.includes(install.phase);
}

/** True when an attempt already ended with this version installed or handed to the OS installer. */
function installSpent(install: UpdateInstallState | null | undefined, latest: string | null | undefined): boolean {
  const strip = (value: string | null | undefined): string => (value ?? "").trim().replace(/^v/i, "");
  if (!install || !["done", "staged"].includes(install.phase)) return false;
  const version = strip(latest);
  return !!version && strip(install.version) === version;
}

/**
 * The buttons under the version line, in step with the attempt under way.
 *
 * Once an install starts the banner stops being a menu. The download would fetch the same file a
 * second time, and "Later" would hide the only place the install reports itself, so both step aside
 * until it ends; a second start is refused by the daemon, so the button that started it goes with
 * them rather than inviting a press that can only fail.
 */
function paintUpdateActions(): void {
  const status = currentUpdateStatus;
  if (!status) return;
  const offer = installOffer(status);
  const busy = installInFlight(lastInstall);
  els.updateInstallBtn.hidden = !offer.show || busy;
  els.updateInstallBtn.disabled = false;
  els.updateInstallBtn.textContent = offer.label;
  // A host that cannot install says why on the button it does not show: the reason lives in the
  // download link's title rather than in a sentence nobody reads.
  els.updateInstallBtn.title = offer.reason ?? "";
  if (updateDownloadUrl) {
    els.updateDownloadLink.href = updateDownloadUrl;
    els.updateDownloadLink.hidden = busy;
    els.updateDownloadLink.title = offer.show ? "" : offer.reason ?? "";
  } else {
    els.updateDownloadLink.hidden = true;
  }
  els.updateLaterBtn.hidden = busy;
}

/**
 * What the Install button would do here, in the words that match it.
 *
 * A binary install replaces the daemon and comes back on its own; an installer is downloaded and
 * opened, and the OS takes over. The label has to say which, or the button promises a restart that
 * will not happen.
 */
function installOffer(status: UpdateStatusView): { show: boolean; label: string; reason: string | null } {
  // A check result describes the release; what this host can do with it comes from GET /v1/update. The
  // cached copy covers the stream and the check button, which carry no host of their own.
  const host = status.host ?? updateHost;
  if (status.channel !== "release" || status.behind <= 0) return { show: false, label: "", reason: null };
  if (state.meta?.you.scope !== "full") return { show: false, label: "", reason: t("updateInstallNeedsFull") };
  // This version is already on the machine, so there is nothing left to press. The daemon's own check
  // catches up on its own schedule; until then the finished attempt is the better account of it.
  if (installSpent(status.install !== undefined ? status.install : lastInstall, status.latest)) return { show: false, label: "", reason: null };
  if (!host) return { show: false, label: "", reason: t("updateInstallNeedsNewer") };
  if (host.problem) return { show: false, label: "", reason: host.problem };
  if (host.kind === "none") return { show: false, label: "", reason: t("updateInstallNoAsset") };
  // A newer version is not the same thing as a file for this machine. Saying so here keeps the button
  // from being pressed only to learn the release has nothing to install.
  if (!hostInstallAsset(status.assets ?? [], host)) return { show: false, label: "", reason: t("updateInstallNoAsset") };
  return {
    show: true,
    label: host.kind === "binary" ? t("updateInstall") : t("updateInstallInstaller"),
    reason: null,
  };
}

/** One line of progress, in the reader's language, with the daemon's own sentence on hover. */
function renderInstallProgress(install: UpdateInstallState | null | undefined): void {
  const box = els.updateInstallProgress;
  if (!box) return;
  // A cancel changed nothing, so it says so once and then stops taking up the banner: a page opened
  // an hour later has no reason to announce an attempt it never saw.
  if (install?.phase === "cancelled" && (!install.endedAt || Date.now() - install.endedAt > 8000)) install = null;
  if (!install) {
    box.hidden = true;
    els.updateInstallCancel.hidden = true;
    paintUpdateActions();
    return;
  }
  const active = ["checking", "downloading", "verifying", "self-test", "installing"].includes(install.phase);
  box.hidden = false;
  els.updateInstallCancel.hidden = !active;
  els.updateInstallCancel.disabled = false;
  const text = els.updateInstallText;
  text.classList.remove("bad", "ok");
  text.title = install.message ?? "";
  const fill = els.updateInstallFill;
  const share = install.total && install.total > 0 ? Math.min(1, install.bytes / install.total) : null;
  // Three states, three pictures: a measured bar, a moving bar when the size is unknown, and no bar
  // once the download is over.
  const measuring = install.phase === "downloading" || install.phase === "verifying";
  const finished = install.phase === "done" || install.phase === "staged";
  // A measured bar, a moving bar when the server declared no size, and a full bar once the bytes are
  // in. An inline width would beat the class that animates the unmeasured case, so it is cleared there.
  fill.classList.toggle("indeterminate", measuring && share === null);
  fill.style.width = measuring && share !== null ? `${Math.round(share * 100)}%` : finished ? "100%" : "";
  els.updateInstallBar.hidden = !measuring && !finished;
  switch (install.phase) {
    case "checking":
      text.textContent = t("updateInstallChecking");
      break;
    case "downloading":
      text.textContent = share !== null
        ? t("updateInstallDownloadPct", { pct: String(Math.round(share * 100)), mb: (install.bytes / 1048576).toFixed(1), total: ((install.total ?? 0) / 1048576).toFixed(1) })
        : t("updateInstallDownloadBytes", { mb: (install.bytes / 1048576).toFixed(1) });
      break;
    case "verifying":
      text.textContent = install.verified === "none" ? t("updateInstallNoChecksum") : t("updateInstallVerifying");
      break;
    case "self-test":
      text.textContent = t("updateInstallSelfTest");
      break;
    case "installing":
      text.textContent = install.kind === "installer" ? t("updateInstallOpening") : t("updateInstallSwapping");
      break;
    case "staged":
      text.classList.add("ok");
      text.textContent = t("updateInstallStaged", { asset: install.asset ?? install.version ?? "" });
      break;
    case "restarting":
      text.classList.add("ok");
      text.textContent = t("updateInstallRestarting", { version: install.version ?? "" });
      break;
    case "done":
      text.classList.add("ok");
      text.textContent = t("updateInstallDone", { version: install.version ?? "" });
      break;
    case "cancelled":
      text.textContent = t("updateInstallCancelled");
      break;
    case "failed":
      text.classList.add("bad");
      text.textContent = t("updateInstallFailed", { problem: install.problem ?? "" });
      break;
  }
  // The phase decides which actions exist, and progress arrives on its own: repaint here so the menu
  // and the bar can never describe two different moments.
  paintUpdateActions();
}

let installPoll: ReturnType<typeof setInterval> | null = null;

/** Polls while an install is in flight; the stream may be the one to deliver the last phase. */
function watchInstall(install: UpdateInstallState | null | undefined): void {
  renderInstallProgress(install);
  if (!installInFlight(install)) {
    if (installPoll) {
      clearInterval(installPoll);
      installPoll = null;
    }
    return;
  }
  if (installPoll) return;
  let ticks = 0;
  installPoll = setInterval(() => {
    ticks += 1;
    // A restart takes the daemon away; stop asking rather than filling the console with failures.
    if (ticks > 600) {
      if (installPoll) clearInterval(installPoll);
      installPoll = null;
      return;
    }
    void api<{ install: UpdateInstallState | null; host?: UpdateHostView }>("/v1/update")
      .then((view) => {
        if (view.host) updateHost = view.host;
        lastInstall = view.install;
        renderInstallProgress(view.install);
      })
      .catch(() => undefined);
  }, 800);
}

function renderUpdateBanner(status: UpdateStatusView | null, forceShow = false): void {
  currentUpdateStatus = status;
  if (!status || !status.behind || !status.latest) {
    els.updateBanner.hidden = true;
    return;
  }
  if (!forceShow && dismissedUpdateVersion() === status.latest) {
    els.updateBanner.hidden = true;
    return;
  }
  const isRelease = status.channel === "release";
  const canApply = !isRelease && !status.dirty && !status.ahead && state.meta?.you.scope === "full";
  const matchedAsset = status.assets?.length ? clientReleaseAsset(status.assets) : null;
  const dlUrl = matchedAsset?.url ?? (status.assets?.length ? status.releaseUrl : status.assetUrl) ?? status.releaseUrl ?? null;
  els.updateBannerText.textContent = isRelease
    ? t("updateAvailableRelease", { latest: status.latest, current: status.current ?? "" })
    : t("updateAvailableGit", { n: status.behind, current: status.current ?? "", latest: status.latest });
  // A release body is Markdown written for its own page; the banner takes the few lines that fit. A
  // git checkout has commit subjects, which are already one line each.
  const noteLines = isRelease
    ? releaseNoteLines(status.releaseNotes, { version: status.latest, limit: 4 })
    : status.commits.slice(0, 5).map((c) => `• ${c}`);
  els.updateBannerNotes.textContent = noteLines.join("\n");
  els.updateBannerNotes.hidden = !noteLines.length;
  // Commit subjects are code-shaped; a release summary is prose and reads badly in a mono font.
  els.updateBannerNotes.classList.toggle("prose", isRelease);
  els.updateApplyBtn.hidden = !canApply;
  els.updateApplyBtn.disabled = false;
  els.updateApplyBtn.textContent = t("updateApplyBtn");
  updateDownloadUrl = dlUrl;
  watchInstall(status.install !== undefined ? status.install : lastInstall);
  paintUpdateActions();
  els.updateBanner.hidden = false;
}

els.updateLaterBtn.onclick = () => {
  if (currentUpdateStatus?.latest) {
    try {
      localStorage.setItem(UPDATE_DISMISS_KEY, currentUpdateStatus.latest);
    } catch {}
  }
  els.updateBanner.hidden = true;
};

els.updateApplyBtn.onclick = async () => {
  els.updateApplyBtn.disabled = true;
  els.updateApplyBtn.textContent = t("updateApplying");
  try {
    const res = await api<{ ok: boolean; message: string }>("/v1/update/apply", { method: "POST", body: "{}" });
    toast(res.message);
    if (res.ok) els.updateBanner.hidden = true;
    else {
      els.updateApplyBtn.disabled = false;
      els.updateApplyBtn.textContent = t("updateApplyBtn");
    }
  } catch (err) {
    toast((err as Error).message);
    els.updateApplyBtn.disabled = false;
    els.updateApplyBtn.textContent = t("updateApplyBtn");
  }
};

els.updateInstallBtn.onclick = async () => {
  els.updateInstallBtn.disabled = true;
  try {
    const started = await api<{ install: UpdateInstallState | null }>("/v1/update/install", { action: "start" });
    watchInstall(started.install);
  } catch (err) {
    els.updateInstallBtn.disabled = false;
    toast((err as Error).message);
  }
};

els.updateInstallCancel.onclick = async () => {
  els.updateInstallCancel.disabled = true;
  try {
    const stopped = await api<{ install: UpdateInstallState | null }>("/v1/update/install", { action: "cancel" });
    watchInstall(stopped.install);
  } catch (err) {
    els.updateInstallCancel.disabled = false;
    toast((err as Error).message);
  }
};

/**
 * The update check answers under the button that asked. "Already up to date" is an answer, not a
 * failure, and toast() paints everything it shows as one — in the conversation, where the search for
 * an update has nothing to do.
 */
function updateCheckNote(text: string, tone: "pending" | "ok" | "bad" = "ok"): void {
  els.updateCheckNote.textContent = text;
  els.updateCheckNote.className = tone === "ok" ? "tool-note" : `tool-note ${tone}`;
  els.updateCheckNote.hidden = !text;
}

els.updateCheckBtn.onclick = async () => {
  els.updateCheckBtn.disabled = true;
  updateCheckNote(t("updateChecking"), "pending");
  try {
    const res = await api<{ status: UpdateStatusView; blocked: string | null }>("/v1/update/check", { method: "POST", body: "{}" });
    // A check result has no host of its own; ask the daemon once so the button matches this machine.
    const view = await api<{ host?: UpdateHostView; install?: UpdateInstallState | null }>("/v1/update").catch(() => null);
    if (view?.host) updateHost = view.host;
    if (view?.install !== undefined) lastInstall = view.install;
    if (res.status.behind > 0) {
      updateCheckNote("");
      // The banner is under this dialog: leaving it open would show a button nobody can press.
      settingsUiReady?.close();
      renderUpdateBanner(res.status, true);
    } else if (res.status.problem) {
      updateCheckNote(res.status.problem, "bad");
    } else {
      updateCheckNote(t("updateUpToDate"));
    }
  } catch (err) {
    updateCheckNote((err as Error).message, "bad");
  } finally {
    els.updateCheckBtn.disabled = false;
  }
};
applyStaticI18n();
const directAccount = $<HTMLDetailsElement>("direct-account");
const directAccountUser = $<HTMLInputElement>("direct-account-user");
const directAccountPassword = $<HTMLInputElement>("direct-account-password");
const directAccountSave = $<HTMLButtonElement>("direct-account-save");
const directAccountStatus = $("direct-account-status");
const deviceText = (en: string, zh: string) => getLang() === "zh" ? zh : en;
els.devicesBtn.onclick = async () => {
  const admin = state.meta?.you.scope === "full";
  $("device-admin").hidden = !admin;
  $("device-current-host").textContent = serverBase() || location.origin;
  els.codeOut.textContent = "";
  els.pairOffer.hidden = true;
  $<HTMLDetailsElement>("device-address-details").open = false;
  $("device-list-msg").textContent = "";
  els.deviceList.replaceChildren();
  els.devices.showModal();
  directAccount.hidden = true;
  directAccount.open = false;
  directAccountPassword.value = "";
  directAccountStatus.textContent = "";
  if (!admin) return;
  void api<{ username: string | null; addresses?: string[] }>("/v1/devices/direct").then(({ username, addresses }) => {
    directAccountUser.value = username ?? "";
    $("direct-account-addresses").replaceChildren(
      ...(addresses?.length
        ? addresses.map((address) => h("li", "", address))
        : [h("li", "hint", deviceText("Use Relay or start the host on a LAN address to connect directly.", "当前没有直连地址。可以使用 Relay，或让主机监听局域网地址后再直连。"))]),
    );
    directAccount.hidden = false;
  }).catch((err) => {
    if (!(err instanceof ApiError && err.status === 404)) setPanelError($("device-list-msg"), err);
  });
  try { await renderDevices(); } catch (err) { setPanelError($("device-list-msg"), err); }
};
els.devices.addEventListener("close", () => {
  directAccountPassword.value = "";
  els.pairQr.removeAttribute("src");
  els.pairUrl.textContent = "";
});
directAccountSave.onclick = async () => {
  const username = directAccountUser.value.trim();
  const password = directAccountPassword.value;
  if (!username || password.length < 12 || password.length > 256) {
    directAccountStatus.textContent = deviceText("Enter a username and a password of 12–256 characters.", "请填写用户名，并使用 12–256 个字符的密码。");
    return;
  }
  directAccountSave.disabled = true;
  try {
    await api("/v1/devices/direct", { username, password });
    directAccountPassword.value = "";
    directAccountStatus.textContent = deviceText("Account saved. You can now sign in on your phone.", "账号已保存，可以在手机上登录。");
  } catch (err) {
    directAccountStatus.textContent = panelErrorText(err);
  } finally {
    directAccountSave.disabled = false;
  }
};
els.newCode.onclick = async () => {
  els.newCode.disabled = true;
  try {
    const r = await api<PairingOffer>("/v1/devices/code", { scope: els.codeScope.value });
    els.codeOut.textContent = deviceText(`${r.code} · expires at ${clock(r.expiresAt)}`, `${r.code} · ${clock(r.expiresAt)} 失效`);
    els.pairOffer.hidden = false;
    els.pairUrl.textContent = r.pairUrl ?? t("pairNoLink");
    $("pair-offer-hint").hidden = !r.pairUrl;
    els.pairQr.hidden = !r.qrDataUrl;
    if (r.qrDataUrl) els.pairQr.src = r.qrDataUrl;
    else els.pairQr.removeAttribute("src");
    els.pairCopyLink.hidden = !r.pairUrl;
    els.pairWarning.textContent = r.warning ?? "";
    els.pairAddresses.replaceChildren(
      ...r.addresses.map((address) => {
        const li = h("li");
        li.append(
          h("span", "", `${address.label} · ${address.reachable ? (address.secure ? "HTTPS" : "HTTP") : t("deviceUnreachable")}`),
          h("code", "", address.url),
          ...(address.note ? [h("span", "hint", address.note)] : []),
        );
        return li;
      }),
    );
  } catch (err) {
    els.codeOut.textContent = (err as Error).message;
    els.pairOffer.hidden = true;
  } finally {
    els.newCode.disabled = false;
  }
};
els.pairCopyLink.onclick = async () => {
  const url = els.pairUrl.textContent?.trim();
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    toast(t("copy"));
  } catch {
    toast(url);
  }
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

initAppearance(els);
const settingsUi = initSettings({
  request: (path, method, body) => apiRequest(path, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }),
  refresh: refreshMeta,
  host: () => state.meta
    ? { scope: state.meta.you.scope, engines: state.meta.harness ?? state.meta.harnesses ?? [], mapping: state.meta.mapping }
    : null,
  openConversation: (id) => {
    void ensureTaskLoaded(id).then((loaded) => {
      if (loaded) openConversation(rootId(id));
    });
  },
  openMessage: (id, conversationId) => void openSearchHit(id, conversationId),
  openLibrary: (id) => openLibrarySource(id),
});
settingsUiReady = settingsUi;
// The check's answer is about one press of one button; reopening Settings starts from no answer.
settingsUi.onClose(() => updateCheckNote(""));
function setLibraryTab(tab: "sources" | "concepts"): void {
  document.getElementById("settings-library")?.setAttribute("data-tab", tab);
  const concepts = document.getElementById("library-concepts-view");
  if (concepts) concepts.hidden = tab !== "concepts";
  for (const button of document.querySelectorAll<HTMLButtonElement>("#library-tabs [data-lib-tab]")) {
    const active = button.dataset.libTab === tab;
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("ghost", !active);
  }
  if (tab === "concepts") kgUi.show();
}

document.getElementById("library-tabs")?.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-lib-tab]");
  if (button?.dataset.libTab === "concepts") setLibraryTab("concepts");
  else if (button?.dataset.libTab === "sources") setLibraryTab("sources");
});

settingsUi.onPanel("library", () => {
  setLibraryTab("sources");
  libraryUi.show();
});

// ── wiring ───────────────────────────────────────────────────────────────

els.form.onsubmit = (e) => {
  e.preventDefault();
  void submit();
};
els.terminate.onclick = () => {
  const task = (state.sendTarget ? state.tasks.get(state.sendTarget) : null) ?? (state.view ? state.tasks.get(state.view) : null);
  if (task) void terminateTask(task);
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
els.targetClear.onclick = clearSendTargetOrStartFresh;
els.relatedDismiss.onclick = () => {
  state.relatedDismissedText = els.input.value.trim();
  renderRelated();
  els.input.focus();
};
els.quoteClear.onclick = () => setQuote(null);
els.headDetails.onclick = () => state.view && select(state.view);
$("mobile-title").onclick = () => els.headDetails.click();
$("mobile-new").onclick = () => startFresh();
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

/**
 * The hard stop. A blocked task can be re-woken by events it left behind; terminate clears them, so
 * it is the escape hatch when a task keeps retrying the same failing step.
 */
async function terminateTask(task: Task): Promise<void> {
  if (!confirm(t("terminateConfirm", { id: task.id, why: t("terminateHint") }))) return;
  try {
    await send({ type: "terminate", taskId: task.id });
    toast(`#${task.id} · ${t("terminated")}`);
  } catch (err) {
    toast((err as Error).message);
  }
}
els.dHandoff.onclick = async () => {
  const task = state.detail?.task;
  if (!task) return;
  try {
    const sheet = await api<HandoffSheet>(`/v1/tasks/${task.id}/handoff`);
    els.handoffMd.textContent = sheet.markdown;
    els.handoff.showModal();
  } catch (err) {
    toast(t("handoffFailed", { why: (err as Error).message }));
  }
};
els.handoffCopy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(els.handoffMd.textContent ?? "");
    toast(t("copy"));
  } catch {
    toast("Copy failed; select the text instead.");
  }
};
els.handoffDownload.onclick = () => {
  const task = state.detail?.task;
  if (!task) return;
  const blob = new Blob([els.handoffMd.textContent ?? ""], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `vicbot-handoff-${task.id}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
els.handoffClose.onclick = () => els.handoff.close();
els.dStop.onclick = () => state.detail && stopTask(state.detail.task);
els.dTerminate.onclick = () => state.detail && void terminateTask(state.detail.task);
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
addEventListener("focus", resumeConnection);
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
  setPluginStates(meta.plugins);
  renderHostControls();
}
onPluginsChange(renderHostControls);
setInterval(() => {
  for (const a of activity.values()) {
    const t = state.tasks.get(a.taskId);
    if (a.pendingAt > 0 || !FINAL.includes(t?.status ?? "done")) renderActivity(a);
  }
}, 1000);

async function boot(): Promise<void> {
  if (isNativeShell() && (!serverBase() || !token())) {
    showHostConnect();
    return;
  }
  try {
    const [meta, tasks, thread, cards] = await Promise.all([api<Meta>("/v1/meta"), api<Task[]>("/v1/tasks"), api<ThreadRow[]>("/v1/thread"), api<Card[]>("/v1/cards")]);
    state.meta = meta;
    setPluginStates(meta.plugins);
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
    state.threadTruncated = thread.length === 300;
    state.oldestLoadedId = thread[0]?.id ?? null;
    state.historyOlderId = state.threadTruncated ? state.oldestLoadedId : null;
    state.homeLimit = 40;
    renderHostControls();
    if (meta.capabilities?.decisions) void decisionsUi.load();
    // The banner is rendered even when the daemon thinks it is current: a page that missed the install
    // it started must not keep showing a progress bar that can never finish.
    void refreshUpdate();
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

const marketUi = initMarket({
  els, panel: marketPanel, onClose: (hook) => settingsUi.onClose(hook),
  state, h, api, safeHttpUrl, setPanelError, preview, refreshTeam, clock,
  put: (path, body) => apiRequest(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  openWechat: () => settingsUi.open("wechat"),
  openMail: () => settingsUi.open("mail"),
  openLibrary: () => settingsUi.open("library"),
  onAlarmsPage: () => void alarmsUi.refresh(),
});
settingsUi.onPanel("market", () => marketUi.showList());
settingsUi.onPanel("wechat", () => marketUi.refreshWechat());
// Anchor mobile navigation to the composer so multiline drafts never cover the index.
const threadIndexUi = initThreadIndex({
  thread: els.thread,
  row: (id) => state.rows.get(id),
  clock,
  conversationLabel: (row) => {
    if (!atHome()) return "";
    const conv = convOf(row);
    if (!conv) return "";
    return conversationLabel(conv);
  },
  jumpTo,
});
initPanelResize();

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
window.addEventListener("online", () => void recheckConnection(true));
window.addEventListener("pageshow", resumeConnection);

/** Shell caching is an enhancement: unsupported, insecure or failed installs leave the app working. */
async function registerShell(): Promise<void> {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  } catch (err) {
    console.warn("service worker registration failed", err);
  }
}

// A soft keyboard shrinks the visual viewport. Only then does the bottom tab bar step aside for
// the composer; focus alone is not a keyboard, and a programmatic focus must not hide navigation.
const visual = window.visualViewport;
if (visual) {
  const syncKeyboard = () => {
    const open = visual.scale === 1 && window.innerHeight - visual.height > 140;
    document.body.classList.toggle("composing", open);
    if (open) document.body.style.setProperty("--keyboard-height", visual.height + "px");
    else document.body.style.removeProperty("--keyboard-height");
  };
  visual.addEventListener("resize", syncKeyboard);
  visual.addEventListener("scroll", syncKeyboard);
}
els.input.addEventListener("blur", () => document.body.classList.remove("composing"));
els.cwd.oninput = scheduleDraftSave;
els.browser.onchange = () => {
  updateComposer();
  scheduleDraftSave();
};
els.browserWindow.onchange = scheduleDraftSave;
els.snapshot.onchange = scheduleDraftSave;

const navBtn = $<HTMLButtonElement>("nav-btn");
const narrow = window.matchMedia("(max-width: 980px)");
const sidebar = $("sidebar");
const host = $("host");
function syncNarrowPanels(): void {
  const nav = document.body.classList.contains("nav-open");
  navBtn.setAttribute("aria-expanded", String(narrow.matches ? nav : !document.body.classList.contains("sidebar-collapsed")));
  sidebar.inert = narrow.matches && !nav;
  host.inert = narrow.matches && (nav || !els.detail.hidden);
  els.detail.inert = narrow.matches && nav;
}
function setNav(open: boolean): void {
  const restoreFocus = !open && sidebar.contains(document.activeElement);
  document.body.classList.toggle("nav-open", open);
  navBtn.setAttribute("aria-expanded", String(open));
  if (restoreFocus) navBtn.focus();
  syncNarrowPanels();
  syncTabs();
  if (open) sidebar.querySelector<HTMLElement>("button:not([hidden])")?.focus({ preventScroll: true });
}
navBtn.onclick = () => {
  if (narrow.matches) return setNav(!document.body.classList.contains("nav-open"));
  const collapsed = document.body.classList.toggle("sidebar-collapsed");
  navBtn.setAttribute("aria-expanded", String(!collapsed));
};
$("drawer-settings").onclick = () => $("settings-btn").click();
$("drawer-decisions").onclick = () => els.decisionsBtn.click();
els.navList.addEventListener("click", () => { if (narrow.matches) setNav(false); });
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
syncNarrowPanels();
initGestures({
  narrow,
  navOpen: () => document.body.classList.contains("nav-open"),
  setNav,
  detailOpen: () => !els.detail.hidden,
  openDetail: () => {
    if (!els.headDetails.hidden) els.headDetails.click();
  },
  closeDetail: () => void select(null),
  decisionDetailOpen: () => els.decisions.classList.contains("dq-detail-open"),
  closeDecisionDetail: () => els.decisions.querySelector<HTMLButtonElement>(".dq-mobile-back")?.click(),
  decisionPanel: els.decisions,
  overlayOpen: () => !!document.querySelector("dialog[open]"),
  thread: els.thread,
  refresh: async () => {
    await recheckConnection(true);
    decisionsUi.load();
  },
  sidebar,
  detail: els.detail,
  scrim: $("scrim"),
});

/** Bottom tabs on a phone: the thumb reaches them, and the top bar keeps a title and a search. */
function syncTabs(): void {
  const bar = document.getElementById("tabbar");
  if (!bar) return;
  const nav = document.body.classList.contains("nav-open");
  const home = atHome() && !state.fresh && !nav;
  for (const button of bar.querySelectorAll<HTMLButtonElement>("button[data-tab]")) {
    button.classList.toggle("on", (button.dataset.tab === "home" && home) || (button.dataset.tab === "chats" && nav));
  }
  const count = els.decisionsBtn.dataset.count ?? "";
  const badge = document.getElementById("tab-decisions-count");
  if (badge) {
    badge.textContent = count;
    badge.hidden = !count;
  }
}
$("tabbar").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-tab]");
  if (!button) return;
  switch (button.dataset.tab) {
    case "home":
      openConversation(null);
      setNav(false);
      break;
    case "chats":
      setNav(true);
      break;
    case "new":
      startFresh();
      setNav(false);
      break;
    case "decisions":
      els.decisionsBtn.click();
      break;
    case "settings":
      $<HTMLButtonElement>("settings-btn").click();
      break;
  }
  syncTabs();
});
new MutationObserver(syncTabs).observe(els.decisionsBtn, { attributes: true, attributeFilter: ["data-count", "hidden"] });
if (!/Mac|iPhone|iPad/.test(navigator.platform)) els.searchBtn.querySelector("kbd")?.replaceChildren("Ctrl K");

window.addEventListener("pagehide", saveDraftNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveDraftNow();
  else resumeConnection();
});

void initOutbox();
initFeedback({ $, h, api, panelErrorText });
void registerShell();
void boot();

initShell();

const shareUploads = new Map<string, { host: string; credential: string | null; ids: string[] }>();

async function queueMobileShare(
  item: SharedItem,
  text: string,
  destination: { id: string; title: string },
  readFile: (index: number) => Promise<File>,
): Promise<() => Promise<void>> {
  const host = serverBase();
  const credential = token();
  const pairing = state.meta?.you;
  const id = `share-${item.id.toLowerCase()}`;
  const deliver = () => retryOutboxItem(id).then((sent) => {
    if (!sent) toast("The shared message is saved in the outbox. Retry when VicBot is reachable.");
  });
  const store = await ensureOutboxStore();
  if (!store) throw new Error(state.outboxError || "Saved messages are unavailable.");
  for (const raw of await store.all()) {
    const prior = readOutboxItem(raw);
    if (prior?.id !== id) continue;
    if (prior.device !== pairing?.device) throw new Error("This share is already queued for another pairing.");
    shareUploads.delete(id);
    putOutboxItem(prior);
    return deliver;
  }

  const sameConnection = () => serverBase() === host && token() === credential && state.meta?.you.device === pairing?.device;
  if (!sameConnection() || !pairing || pairing.scope === "notify" || !host || !credential) throw new Error("Connect and pair VicBot before sending.");
  if (destination.id && !state.tasks.has(destination.id)) throw new Error("This conversation is no longer available.");
  if (item.files.length && (!state.attachEnabled || item.files.length > state.attachMax)) throw new Error("The connected VicBot host cannot accept these files.");
  if (item.files.some((file) => file.name.toLowerCase().endsWith(".zip")) && !state.meta?.capabilities?.attachments?.accepted?.includes(".zip")) {
    throw new Error("Update the VicBot host to send ZIP archives from WeChat.");
  }
  const saved = shareUploads.get(id);
  const ids = saved?.host === host && saved.credential === credential ? saved.ids : [];
  shareUploads.set(id, { host, credential, ids });
  for (let index = ids.length; index < item.files.length; index++) {
    const file = await readFile(index);
    if (!sameConnection()) throw new Error("The VicBot connection changed. Review and send the share again.");
    const attachment = await uploadComposerFile(file, credential, outboxTimeout(60_000));
    if (attachment.status === "failed") throw new Error(attachment.error || `Could not read ${file.name}.`);
    ids.push(attachment.id);
  }
  if (!sameConnection()) throw new Error("The VicBot connection changed. Review and send the share again.");
  const payload: OutboxPayload = {
    type: "say", text,
    ...(destination.id ? { taskId: destination.id } : { fresh: true }),
    ...(ids.length ? { attachments: ids } : {}),
  };
  const queued = await queueOutboxMessage(payload, { id, target: destination.title, attachmentNames: item.files.map(({ name }) => name), interrupt: false });
  if (!queued.ok) throw new Error(queued.reason);
  shareUploads.delete(id);
  return deliver;
}

if (isNativeShell()) initMobileShare({
  ready: () => Boolean(state.meta && state.meta.you.scope !== "notify" && serverBase() && token()),
  current: () => state.view,
  destinations: () => [...state.tasks.values()]
    .filter((task) => task.id === task.rootId && !task.meta.mergedInto && task.status !== "cancelled")
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .map((task) => ({ id: task.id, title: conversationLabel(task.id) })),
  queue: queueMobileShare,
  notify: toast,
});

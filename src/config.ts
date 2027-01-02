import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveConfiguredBind } from "./network";
import type { Budget, Effort, Route, Trust } from "./types";

/** Keep in sync with package.json; tests/units.test.ts asserts it. */
export const VERSION = "1.8.0";

export const ROOT = resolve(import.meta.dir, "..");
/** True inside a `bun build --compile` executable, whose bundle paths are not real directories. */
export const COMPILED = ROOT.includes("$bunfs") || ROOT.includes("~BUN");
export const HOME = process.env.VICBOT_HOME ?? join(homedir(), ".vicbot");
export const DB_PATH = join(HOME, "vicbot-v1.db");
export const MEMORY_DIR = join(HOME, "memory");
export const WORK_DIR = join(HOME, "work");
export const SESSION_DIR = join(HOME, "sessions");
/** Extracted article artifacts, keyed by library id and content hash. */
export const ARTICLE_DIR = join(HOME, "articles");
export const CONTEXT_DIR = join(HOME, "context");
export const ATTACHMENT_DIR = join(HOME, "attachments");
export const LOG_DIR = join(HOME, "logs");
/** Browser profiles, screenshots and runtime state. Profiles keep cookies per task. */
export const BROWSER_DIR = join(HOME, "browser");
/** The daemon holds an exclusive SQLite transaction on this file for its whole lifetime. */
export const LOCK_PATH = join(HOME, "daemon.lock.db");
export const HARNESS_DIR = process.env.VICBOT_HARNESS_DIR ?? join(ROOT, "harness");
/** Third-party harness manifests live here; scanned after the first-party directory. */
export const USER_HARNESS_DIR = join(HOME, "harness");
export const TEMPLATE_DIR = join(ROOT, "templates");
/** Workspace captures and their content-addressed blobs. */
export const SNAPSHOT_DIR = join(HOME, "snapshots");

const envInt = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/** The most the daily guard accepts, so a typo cannot turn into an unbounded budget. */
export const DAILY_CAP_MAX_USD = 100_000;

/**
 * VICBOT_DAILY_CAP is an optional host-wide spending guard in US dollars. Unset or blank turns it
 * off. The value must be a plain decimal amount; a bad value is returned as a problem and the
 * daemon refuses to start rather than silently running without the guard the operator asked for.
 */
export function dailyCapUsd(raw: string | undefined = process.env.VICBOT_DAILY_CAP): { usd: number | null; problem: string | null } {
  const text = (raw ?? "").trim();
  if (!text) return { usd: null, problem: null };
  if (!/^\d+(?:\.\d+)?$/.test(text)) {
    return { usd: null, problem: `VICBOT_DAILY_CAP must be a dollar amount such as 20 or 12.50; got "${text}"` };
  }
  const usd = Number(text);
  if (!Number.isFinite(usd) || usd > DAILY_CAP_MAX_USD) {
    return { usd: null, problem: `VICBOT_DAILY_CAP must be at most $${DAILY_CAP_MAX_USD}; got "${text}"` };
  }
  return { usd: Math.round(usd * 100) / 100, problem: null };
}

/** Structured event log, separate from the service manager's stdout/stderr capture. */
export const LOG_FILE = process.env.VICBOT_LOG_FILE ?? join(LOG_DIR, "vicbot.jsonl");
export const LOG_MAX_BYTES = envInt("VICBOT_LOG_MAX_BYTES", 5 * 1024 * 1024, 1024, 256 * 1024 * 1024);
export const LOG_MAX_FILES = envInt("VICBOT_LOG_MAX_FILES", 5, 1, 50);

/**
 * A workspace capture is deliberately bounded. An opted-in run whose folder cannot be captured
 * within these bounds is stopped and offered a retry without snapshots; it never runs unprotected.
 * The defaults hold roughly a small source tree, not a dependency tree or a media library.
 */
export const SNAPSHOT = {
  /** Off per task unless the task opts in; this makes new tasks opt in by default. */
  enabled: process.env.VICBOT_SNAPSHOT === "1",
  maxFiles: envInt("VICBOT_SNAPSHOT_MAX_FILES", 4_000, 1, 100_000),
  maxBytes: envInt("VICBOT_SNAPSHOT_MAX_BYTES", 64 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
  maxFileBytes: envInt("VICBOT_SNAPSHOT_MAX_FILE_BYTES", 16 * 1024 * 1024, 1024, 512 * 1024 * 1024),
  maxDepth: envInt("VICBOT_SNAPSHOT_MAX_DEPTH", 24, 1, 100),
  timeoutMs: envInt("VICBOT_SNAPSHOT_TIMEOUT_MS", 8_000, 100, 120_000),
  /** Paths or change details shown by the API/CLI; the counts always cover the whole scan. */
  maxChanges: envInt("VICBOT_SNAPSHOT_MAX_CHANGES", 200, 1, 5_000),
  maxDetailPaths: 500,
  maxManifestBytes: 8 * 1024 * 1024,
  /** Names pruned at any depth. Missing dependency/build caches are intentional, not incomplete. */
  excludedNames: [".git", ".hg", ".svn", ".vicbot", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache", ".next", ".nuxt"],
};

const initialBind = resolveConfiguredBind();
export const HOST = initialBind.host;
export const PORT = initialBind.port;
export const EXTRA_HOSTS = (process.env.VICBOT_ALLOWED_HOSTS ?? "").split(",").filter(Boolean);

/** Per-run ceilings by effort (§13 Bounds). A root task owns one budget of the same size. */
export const BOUNDS: Record<Effort, Budget> = {
  quick: { toolCalls: 15, minutes: 3, cost: 0.5 },
  standard: { toolCalls: 80, minutes: 15, cost: 3 },
  deep: { toolCalls: 300, minutes: 60, cost: 12 },
};

/**
 * The ceiling an effort is allowed. An effort this build does not recognise — a row written by an older
 * version, restored from a backup, or edited by hand — reads as the *largest* bound, never zero: a price
 * that cannot be read is not a free run, and admission has to hold something rather than crash.
 */
export function boundsFor(effort: string | null | undefined): Budget {
  if (effort && Object.hasOwn(BOUNDS, effort)) return BOUNDS[effort as Effort];
  return Object.values(BOUNDS).reduce((max, bound) => (bound.cost > max.cost ? bound : max), BOUNDS.quick);
}

/** Just the dollars of `boundsFor`, for the day's buckets. */
export function effortCeiling(effort: string | null | undefined): number {
  return boundsFor(effort).cost;
}

export const LIMITS = {
  /** The person's standing instructions, sent with every task. */
  instructionsChars: 2000,
  /** The most of an earlier message a quote carries to the worker. */
  quoteChars: 2000,
  sameCall: 3,
  sameError: 3,
  failingSteps: 4,
  handoffHops: 2,
  briefChars: 1500,
  reworkFailureChars: 4000,
  reworkAnswerChars: 1200,
  reworksPerCheck: 1,
  renewals: 2,
  planChildren: 6,
  verdictReason: 2000,
  verdictAsk: 1000,
  findings: 50,
  stableChars: 1500,
  envelopeChars: 4000,
  // A context ceiling for one turn. The override exists for isolated budget tests, which need to
  // make a real turn trim its memory block without touching anything else.
  contextChars: Math.max(200, Number(process.env.VICBOT_CONTEXT_CHARS ?? 24000) || 24000),
  progressChars: 3000,
  /** The attachment manifest and each attached-file excerpt are whole-droppable context sections. */
  attachmentManifestChars: 1200,
  attachmentExcerptChars: 1500,
  /** One page of an attached PDF, shown only when the person names that page. */
  attachmentPageChars: 1800,
  /** Everything page reading may add to one turn, however many pages are named. */
  attachmentPageTotalChars: 3000,
  /**
   * How much of one page the person may read in the client. This is a display ceiling, not an input
   * ceiling: what the model receives stays at attachmentPageChars. A section asked for by name can
   * start anywhere on a page, so a reader that stops at the model's window would show the page's
   * opening and nothing of the section the answer quotes.
   */
  attachmentPageViewChars: 12_000,
  /** Short facts kept per task; the newest lines win. */
  factsChars: 3000,
  concurrency: envInt("VICBOT_CONCURRENCY", 5, 1, 5),
  checkTimeoutSec: 120,
};

/** Below this router confidence the task waits in needs_route with a card. */
export const ROUTE_THRESHOLD = 0.5;

/**
 * The browser capability. It is off only when explicitly disabled; a task still needs the person to
 * flip its own flag. Public http(s) hosts only, unless a host is allowlisted or private access is
 * explicitly enabled for local development.
 */
export const BROWSER = {
  enabled: process.env.VICBOT_BROWSER !== "0",
  /** Local development escape hatch. Off by default: a page must not steer the browser into the LAN. */
  allowPrivate: process.env.VICBOT_BROWSER_ALLOW_PRIVATE === "1",
  /** Extra hosts the browser may reach even though they are local or private. Exact names or ".suffix". */
  allowedHosts: (process.env.VICBOT_BROWSER_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
  maxSessions: Number(process.env.VICBOT_BROWSER_SESSIONS ?? 3),
  idleMs: Number(process.env.VICBOT_BROWSER_IDLE_MS ?? 10 * 60_000),
  actionMs: Number(process.env.VICBOT_BROWSER_ACTION_MS ?? 45_000),
  /** Characters of page text returned by one snapshot. */
  snapshotChars: Number(process.env.VICBOT_BROWSER_SNAPSHOT_CHARS ?? 12_000),
  maxElements: envInt("VICBOT_BROWSER_MAX_ELEMENTS", 120, 20, 300),
  /** A grant outlives its run only by accident; this bounds the leak if a run never settles. */
  grantMs: 6 * 60 * 60_000,
};

/** Starting trust per route. operate starts at workspace; full is granted by the person. */
export const DEFAULT_TRUST: Record<Route, Trust> = { explore: "read", build: "workspace", operate: "workspace" };

export const TIMERS = {
  tickMs: 5000,
  keeperEveryMinutes: 24 * 60,
  pairCodeMs: 5 * 60_000,
  /** How long SIGTERM waits for in-flight tasks before their harnesses are killed. */
  shutdownGraceMs: Number(process.env.VICBOT_SHUTDOWN_GRACE_MS ?? 10_000),
};

export const TEMPLATE_TUNING = {
  minRuns: 10,
  minFailures: 3,
  trialEvery: 4,
  trialRuns: 8,
  promoteMargin: 0.1,
  maxPolicyChars: 1200,
  maxChangedLines: 4,
};

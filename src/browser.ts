import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createEgoDriver, egoAvailable } from "./browser-ego";
import { createPlaywrightDriver } from "./browser-playwright";
import { assertBrowserUrl, BrowserError } from "./browser-url";
import { BROWSER, BROWSER_DIR, COMPILED, HOST, PORT, ROOT } from "./config";
import { db } from "./store";
import type { Task } from "./types";

export { assertBrowserUrl, browserRequestAllowed, browserRequestBlocked } from "./browser-url";
export { BrowserError };

/**
 * A daemon-held browser, one session per task, driven by the harness through a small HTTP surface.
 *
 * The browser is a capability of the task, not of the machine: a run gets a short-lived token bound
 * to its task and run, every action is written to the task transcript, and the token dies with the
 * run. With the Playwright engine profiles are per task, so signing in for one conversation does not
 * sign in another; ego lite keeps pages per task in a Space but shares one browser profile.
 *
 * The URL policy is a guard, not a sandbox. It refuses non-http(s) schemes and local/private hosts,
 * and resolves a navigation host before the page loads. A page can still be hostile: this is why the
 * prompt tells the worker to stop at payment, card and password prompts and to report what it saw.
 */

export type BrowserMode = "headless" | "headful";

/** A frame-local element. The manager renumbers these as global refs such as `e7`. */
export interface RawElement {
  index: number;
  tag: string;
  type: string | null;
  label: string;
  text: string;
  href: string | null;
  placeholder: string | null;
  /** Whether a field already holds a value. The value itself is never read into the snapshot. */
  filled: boolean;
  /** A field that the daemon refuses to fill: a password or payment-card input. */
  sensitive: "password" | "payment" | null;
  disabled: boolean;
  checked: boolean | null;
  /** Whether the form control is marked required / aria-required. */
  required?: boolean;
  /** Currently selected option label for a `<select>` element (never used for sensitive inputs). */
  selected?: string | null;
  /** Bounded preview of visible `<select>` option labels so workers do not have to guess values. */
  options?: string[];
  /** Total number of options in a `<select>` element. */
  optionCount?: number;
}

export interface RawFrame {
  url: string;
  text: string;
  elements: RawElement[];
  truncated: boolean;
}

export interface RawSnapshot {
  url: string;
  title: string;
  frames: RawFrame[];
}

export interface RawStatus {
  url: string;
  title: string;
  pages: { index: number; url: string; title: string; active: boolean }[];
}

export interface RefTarget {
  frame: number;
  index: number;
  label: string;
  sensitive: RawElement["sensitive"];
}

export interface Driver {
  goto(url: string): Promise<{ status: number | null }>;
  snapshot(): Promise<RawSnapshot>;
  click(ref: RefTarget): Promise<void>;
  fill(ref: RefTarget, text: string): Promise<void>;
  select(ref: RefTarget, value: string): Promise<void>;
  press(key: string, ref?: RefTarget): Promise<void>;
  back(): Promise<boolean>;
  reload(): Promise<void>;
  waitForText(text: string, timeoutMs: number): Promise<boolean>;
  screenshot(path: string, fullPage: boolean): Promise<{ width: number; height: number }>;
  status(): Promise<RawStatus>;
  switchTo(index: number): Promise<void>;
  close(): Promise<void>;
}

export type DriverFactory = (opts: { profileDir: string; headful: boolean }) => Promise<Driver>;

export interface BrowserGrant {
  token: string;
  taskId: string;
  runId: string;
  act: boolean;
  limit: number;
  used: number;
  createdAt: number;
  /** The run's live harness tool count, so one ceiling covers the harness and the browser. */
  harnessCalls?: () => number;
}

export interface BrowserResult {
  ok: true;
  action: string;
  text: string;
  url: string | null;
  title: string | null;
  refs: number;
  truncated: boolean;
  handoff: BrowserHandoffStatus | null;
}

export type BrowserHandoffReason = "sign-in" | "mfa" | "consent" | "captcha" | "review" | "other";

export interface BrowserHandoffStatus {
  reason: BrowserHandoffReason;
  requestedAt: number;
  url: string;
  title: string;
}

interface Session {
  taskId: string;
  driver: Driver;
  headful: boolean;
  createdAt: number;
  lastUsed: number;
  refs: Map<string, RefTarget>;
  lastUrl: string | null;
  lastSource: string | null;
  idle: ReturnType<typeof setTimeout> | null;
  busy: boolean;
  actionSeq: number;
  handoff: BrowserHandoffStatus | null;
}

const HANDOFF_REASONS = new Set<BrowserHandoffReason>(["sign-in", "mfa", "consent", "captcha", "review", "other"]);
const HANDOFF_MAX_MS = 30 * 60_000;

const sessions = new Map<string, Session>();
const grants = new Map<string, BrowserGrant>();
const runGrants = new Map<string, BrowserGrant>();

/**
 * The engine a new session gets. ego lite wins when its CLI is installed because it is the browser a
 * person can watch and take over; Playwright drives an installed Chrome, Chromium or Edge and is the
 * only choice on a machine without the ego app. VICBOT_BROWSER_ENGINE pins one explicitly.
 */
export function browserEngine(): "ego" | "playwright" {
  if (BROWSER.engine === "playwright" || BROWSER.engine === "ego") return BROWSER.engine;
  return egoAvailable() ? "ego" : "playwright";
}

const defaultDriverFactory: DriverFactory = (opts) => (browserEngine() === "ego" ? createEgoDriver(opts) : createPlaywrightDriver(opts));
let driverFactory: DriverFactory = defaultDriverFactory;

/** Test seam: replace the browser driver with a fake. Passing null restores the real one. */
export function setBrowserDriverFactory(factory: DriverFactory | null): void {
  driverFactory = factory ?? defaultDriverFactory;
}

export function browserAvailable(): boolean {
  return BROWSER.enabled;
}

export function browserEnabled(task: Task): boolean {
  return BROWSER.enabled && task.meta.browser === "1";
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return `vbb_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Issue one run's capability. The token is passed to the harness in its environment; the daemon
 * keeps the mapping so an action cannot name another task. `act` is false for read-trust runs.
 */
export function grantBrowser(input: {
  taskId: string;
  runId: string;
  act: boolean;
  limit: number;
  harnessCalls?: () => number;
}): { token: string; env: Record<string, string>; spent: () => number } | null {
  if (!BROWSER.enabled) return null;
  const prior = runGrants.get(input.runId);
  if (prior) revokeBrowserRun(input.runId);
  const grant: BrowserGrant = {
    token: newToken(),
    taskId: input.taskId,
    runId: input.runId,
    act: input.act,
    limit: Math.max(1, input.limit),
    used: 0,
    createdAt: Date.now(),
    harnessCalls: input.harnessCalls,
  };
  grants.set(grant.token, grant);
  runGrants.set(grant.runId, grant);
  const base = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  return {
    token: grant.token,
    env: {
      VICBOT_BROWSER_URL: `http://${base}:${PORT}/v1/browser`,
      VICBOT_BROWSER_TOKEN: grant.token,
      VICBOT_BROWSER_TASK: grant.taskId,
    },
    spent: () => grant.used,
  };
}

export function grantFor(token: string | null): BrowserGrant | null {
  if (!token) return null;
  const grant = grants.get(token);
  if (!grant) return null;
  if (Date.now() - grant.createdAt > BROWSER.grantMs) {
    grants.delete(grant.token);
    runGrants.delete(grant.runId);
    return null;
  }
  return grant;
}

/** Ends a run's capability and returns how many actions it spent, for the run's tool count. */
export function revokeBrowserRun(runId: string): number {
  const grant = runGrants.get(runId);
  if (!grant) return 0;
  grants.delete(grant.token);
  runGrants.delete(runId);
  return grant.used;
}

export function revokeBrowserTask(taskId: string): void {
  for (const grant of [...runGrants.values()]) {
    if (grant.taskId !== taskId) continue;
    grants.delete(grant.token);
    runGrants.delete(grant.runId);
  }
}

// ── snapshot text ──────────────────────────────────────────────────────────

const oneLine = (s: string, max: number): string => {
  const text = s.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

function elementLine(ref: string, el: RawElement, frame: number | null): string {
  const kind = el.tag === "input" ? `input ${el.type ?? "text"}` : el.tag;
  const bits = [`- ${ref} [${kind}${frame ? ` · frame ${frame}` : ""}] "${oneLine(el.label || el.tag, 80)}"`];
  if (el.href) bits.push(`→ ${oneLine(el.href, 120)}`);
  if (el.placeholder) bits.push(`placeholder="${oneLine(el.placeholder, 60)}"`);
  if (el.required) bits.push("required");
  if (el.filled) bits.push("filled");
  if (el.selected) bits.push(`selected="${oneLine(el.selected, 50)}"`);
  if (el.options?.length) {
    const shown = el.options.slice(0, 10).map((o) => oneLine(o, 36)).join(" | ");
    const more = (el.optionCount ?? el.options.length) > el.options.length ? ` (+${(el.optionCount ?? el.options.length) - el.options.length} more)` : "";
    bits.push(`options=[${shown}${more}]`);
  }
  if (el.sensitive) bits.push(el.sensitive === "payment" ? "PAYMENT — do not enter card data" : "password — do not enter a password");
  if (el.checked !== null) bits.push(el.checked ? "checked" : "unchecked");
  if (el.disabled) bits.push("disabled");
  return bits.join(" ");
}

/**
 * A compact, model-readable page view. Text comes first because that is what an answer needs;
 * interactive elements follow with refs the next action can use. Refs are renumbered from one on
 * every snapshot and are only valid until the next snapshot or navigation.
 */
export function formatSnapshot(snapshot: RawSnapshot, opts: { act: boolean; maxChars?: number }): { text: string; refs: Map<string, RefTarget> } {
  const max = Math.max(1000, opts.maxChars ?? BROWSER.snapshotChars);
  const refs = new Map<string, RefTarget>();
  const out: string[] = [];
  out.push(snapshot.title ? `# ${oneLine(snapshot.title, 200)}` : "# (untitled page)");
  out.push(snapshot.url);
  out.push(opts.act ? "Mode: act — this session can click and type." : "Mode: read-only — clicking and typing are refused.");
  let used = 0;
  const elements: string[] = [];
  let seq = 0;
  const multi = snapshot.frames.length > 1;
  for (let fi = 0; fi < snapshot.frames.length; fi++) {
    const frame = snapshot.frames[fi]!;
    const text = frame.text.trim();
    if (text) {
      const room = Math.min(opts.maxChars ? 40_000 : 5000, max - used);
      if (room >= 200) {
        const piece = text.slice(0, room);
        used += piece.length;
        out.push("", multi ? `## Frame ${fi + 1} text (${frame.url})` : "## Page text", piece + (piece.length < text.length ? "\n… (truncated)" : ""));
      }
    }
    for (const el of frame.elements) {
      if (seq >= BROWSER.maxElements) break;
      seq += 1;
      const ref = `e${seq}`;
      refs.set(ref, { frame: fi, index: el.index, label: el.label || el.tag, sensitive: el.sensitive });
      elements.push(elementLine(ref, el, multi ? fi + 1 : null));
    }
    if (seq >= BROWSER.maxElements) break;
  }
  if (elements.length) out.push("", "## Interactive elements", ...elements);
  else out.push("", "## Interactive elements", "(none detected; the page may be canvas-only, inside a cross-origin control, or still loading)");
  const sensitive = snapshot.frames.flatMap((f) => f.elements).map((el) => el.sensitive);
  if (sensitive.includes("payment")) out.push("", "Note: this page shows payment-card fields. Do not enter card data; stop and report what the page asks for.");
  else if (sensitive.includes("password")) out.push("", "Note: this page has a password field. Do not enter a password; stop and report instead.");
  if (snapshot.frames.some((f) => f.truncated)) out.push("", "Note: element lists were cut for size. Scroll or narrow the page for the rest.");
  return { text: out.join("\n"), refs };
}

// ── sessions ───────────────────────────────────────────────────────────────

const profileDir = (taskId: string): string => join(BROWSER_DIR, "profiles", taskId);
const shotsDir = (taskId: string): string => join(BROWSER_DIR, "shots", taskId);

function armIdle(session: Session): void {
  if (session.idle) clearTimeout(session.idle);
  const delay = session.handoff
    ? Math.max(0, session.handoff.requestedAt + HANDOFF_MAX_MS - Date.now())
    : BROWSER.idleMs;
  session.idle = setTimeout(() => {
    if (!session.busy) void closeSession(session.taskId, false);
  }, delay);
  session.idle.unref?.();
}

async function sessionFor(task: Task): Promise<Session> {
  const wantHeadful = task.meta.browserMode === "headful" || BROWSER.headful;
  const existing = sessions.get(task.id);
  let resumeUrl: string | null = null;
  if (existing) {
    if (existing.headful === wantHeadful) {
      existing.lastUsed = Date.now();
      armIdle(existing);
      return existing;
    }
    if (existing.busy) throw new BrowserError("the browser is busy; wait before switching headless/headful mode");
    resumeUrl = existing.lastUrl;
    await closeSession(task.id, false);
  }
  if (sessions.size >= BROWSER.maxSessions) {
    const idle = [...sessions.values()].filter((s) => !s.busy && !s.handoff).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!idle) throw new BrowserError(`all ${BROWSER.maxSessions} browser sessions are busy or awaiting a person; close one first`);
    await closeSession(idle.taskId, false);
  }
  mkdirSync(profileDir(task.id), { recursive: true, mode: 0o700 });
  const headful = wantHeadful;
  let driver: Driver;
  try {
    driver = await driverFactory({ profileDir: profileDir(task.id), headful });
  } catch (err) {
    if (err instanceof BrowserError) throw err;
    throw new BrowserError(`could not start a browser: ${(err as Error).message}`);
  }
  if (resumeUrl && /^https?:/i.test(resumeUrl)) {
    try {
      await driver.goto(resumeUrl);
    } catch {}
  }
  const session: Session = {
    taskId: task.id,
    driver,
    headful,
    createdAt: Date.now(),
    lastUsed: Date.now(),
    refs: new Map(),
    lastUrl: resumeUrl,
    lastSource: null,
    idle: null,
    busy: false,
    actionSeq: 0,
    handoff: null,
  };
  sessions.set(task.id, session);
  armIdle(session);
  return session;
}

export async function closeSession(taskId: string, erase: boolean): Promise<void> {
  const session = sessions.get(taskId);
  if (session) {
    sessions.delete(taskId);
    if (session.idle) clearTimeout(session.idle);
    try {
      await session.driver.close();
    } catch {}
  }
  if (erase) rmSync(profileDir(taskId), { recursive: true, force: true });
}

/** Close every browser without deleting a profile; called from daemon shutdown. */
export async function closeBrowsers(): Promise<void> {
  await Promise.all([...sessions.keys()].map((taskId) => closeSession(taskId, false)));
}

// ── actions ────────────────────────────────────────────────────────────────

const ACTIONS = new Set(["open", "snapshot", "click", "fill", "select", "press", "wait", "back", "reload", "screenshot", "status", "switch", "close", "reset", "handoff", "resume"]);
const ACT_ONLY = new Set(["click", "fill", "select", "press", "switch", "reset"]);
const FREE = new Set(["status", "close"]);
const HANDOFF_ALLOWED = new Set(["status", "resume"]);

export interface ActionContext {
  action: string;
  input: Record<string, unknown>;
  task: Task;
  runId: string | null;
  act: boolean;
  grant: BrowserGrant | null;
  /** A device action names its task in the body; a grant's task is fixed. */
  origin: "grant" | "device";
  /** Larger read-only snapshots for host-side article recovery. */
  snapshotChars?: number;
}

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || !v.trim()) throw new BrowserError(`${field} is required`);
  if (v.length > max) throw new BrowserError(`${field} is longer than ${max} characters`);
  return v;
}

function refOf(session: Session, raw: unknown): RefTarget {
  if (typeof raw !== "string" || !/^e\d{1,4}$/.test(raw)) throw new BrowserError("ref must look like e12 from the latest snapshot");
  const ref = session.refs.get(raw);
  if (!ref) throw new BrowserError(`ref ${raw} is not in the latest snapshot; take a snapshot first`);
  return ref;
}

function eventInput(action: string, input: Record<string, unknown>): string {
  switch (action) {
    case "open":
      return String(input.url ?? "").slice(0, 300);
    case "click":
    case "select":
      return `${String(input.ref ?? "")}${action === "select" ? ` · ${String(input.value ?? "").slice(0, 60)}` : ""}`.slice(0, 160);
    case "fill":
      // The text is deliberately not recorded: it can be a password or a one-time code.
      return `${String(input.ref ?? "")} · ${String(input.text ?? "").length} chars`;
    case "press":
      return String(input.key ?? "").slice(0, 40);
    case "wait":
      return `${String(input.ms ?? "")}ms`.slice(0, 40);
    case "switch":
      return String(input.index ?? "").slice(0, 10);
    case "screenshot":
      return String(input.name ?? "screenshot").slice(0, 80);
    case "handoff":
      return String(input.reason ?? "other").slice(0, 20);
    case "resume":
      return "paired-device";
    default:
      return "";
  }
}

function toolEvent(taskId: string, runId: string | null, id: string, name: string, phase: "start" | "end", input?: string, ok?: boolean, error?: string): void {
  db().event(taskId, runId, phase === "start" ? { kind: "tool", id, name, phase, input: input ?? "" } : { kind: "tool", id, name, phase, input: input ?? "", ok: ok ?? true, ...(error ? { error } : {}) });
}

function recordSource(session: Session, taskId: string, runId: string | null, action: string, snapshot: RawSnapshot): void {
  if (!/^https?:/i.test(snapshot.url) || snapshot.url === session.lastSource) return;
  const first = snapshot.frames.find((f) => f.text.trim())?.text ?? "";
  try {
    db().event(taskId, runId, { kind: "source", url: snapshot.url, title: snapshot.title || undefined, accessedAt: Date.now(), tool: `browser.${action}`, ...(first ? { span: first.replace(/\s+/g, " ").trim().slice(0, 400) } : {}) });
    session.lastSource = snapshot.url;
  } catch {}
}

function handoffStatus(session: Session): BrowserHandoffStatus | null {
  return session.handoff ? { ...session.handoff } : null;
}

function handoffPageUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

async function statusText(session: Session): Promise<string> {
  if (session.handoff) {
    const { reason, requestedAt, title, url } = session.handoff;
    return [
      "# Browser",
      `## Manual handoff: ${reason}`,
      `Requested ${new Date(requestedAt).toISOString()} for ${title || url}.`,
      "Agent actions are paused. Complete the step directly in the visible browser; only the paired person can resume this handoff.",
    ].join("\n");
  }
  const status = await session.driver.status();
  const lines = [`# Browser`, status.url, status.title, `Mode: ${session.headful ? "headful" : "headless"} · opened ${new Date(session.createdAt).toISOString()}`, "", "## Pages"];
  for (const page of status.pages) lines.push(`- ${page.index}${page.active ? " (active)" : ""} ${page.url}${page.title ? ` — ${oneLine(page.title, 100)}` : ""}`);
  if (status.pages.length > 1) lines.push("", "Use `switch <index>` to change pages; refs need a new snapshot afterwards.");
  return lines.join("\n");
}

/**
 * Run one action for a task. A grant's counter is incremented for every action except status and
 * close, so a browser loop cannot outrun the run ceiling silently. The response includes a fresh
 * snapshot for actions that can change the page.
 */
export async function runBrowserAction(ctx: ActionContext): Promise<BrowserResult> {
  const { action, input } = ctx;
  if (!ACTIONS.has(action)) throw new BrowserError(`unknown browser action ${action}`);
  if (ACT_ONLY.has(action) && !ctx.act) throw new BrowserError("this run is read-only for the browser; clicking, typing and switching are refused");
  if (action === "resume" && ctx.origin !== "device") {
    throw new BrowserError("manual resume is a paired-person action; the per-run browser grant cannot resume a handoff");
  }
  if ((action === "close" || action === "reset") && ctx.origin === "grant" && sessions.get(ctx.task.id)?.handoff) {
    throw new BrowserError("a manual handoff is active; the paired person must resume or close it from a paired device");
  }
  if (ctx.grant) {
    const harness = ctx.grant.harnessCalls?.() ?? 0;
    if (!FREE.has(action) && ctx.grant.used + harness >= ctx.grant.limit) {
      throw new BrowserError(`this run's tool allowance (${ctx.grant.limit} calls across the harness and the browser) is used up`);
    }
    if (!FREE.has(action)) ctx.grant.used += 1;
  }
  // close, reset and status must not launch a browser merely to answer.
  if (action === "close" || action === "reset") {
    await closeSession(ctx.task.id, action === "reset");
    const id = `browser-${Date.now()}`;
    db().event(ctx.task.id, ctx.runId, { kind: "tool", id, name: `browser.${action}`, phase: "start", input: "" });
    db().event(ctx.task.id, ctx.runId, { kind: "tool", id, name: `browser.${action}`, phase: "end", input: "", ok: true });
    return { ok: true, action, text: action === "reset" ? "Browser closed and this task's profile was deleted." : "Browser closed. This task's profile and cookies were kept.", url: null, title: null, refs: 0, truncated: false, handoff: null };
  }
  if (action === "status" && !sessions.has(ctx.task.id)) {
    return { ok: true, action, text: "# Browser\nNo browser session is open for this task. The next action that needs a page starts one.", url: null, title: null, refs: 0, truncated: false, handoff: null };
  }
  if ((action === "handoff" || action === "resume") && !sessions.has(ctx.task.id)) {
    throw new BrowserError(action === "handoff" ? "open the page before requesting a manual handoff" : "there is no browser session to resume");
  }
  const session = await sessionFor(ctx.task);
  if (session.handoff && !HANDOFF_ALLOWED.has(action)) {
    throw new BrowserError("a manual handoff is active; the person must complete the step in the visible browser and press the paired UI resume action. This run cannot continue until the structured status shows handoff: null.");
  }
  if (session.busy) throw new BrowserError("the browser is already handling an action for this task");
  session.busy = true;
  session.actionSeq += 1;
  const toolId = `browser-${session.actionSeq}`;
  const name = `browser.${action}`;
  const summary = eventInput(action, input);
  toolEvent(ctx.task.id, ctx.runId, toolId, name, "start", summary);
  let result: BrowserResult | null = null;
  try {
    let note: string | undefined;
    let startHandoff: BrowserHandoffReason | null = null;
    let endHandoff = false;
    switch (action) {
      case "open": {
        const raw = text(input.url, "url", 2048);
        let target: URL;
        if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) target = await assertBrowserUrl(raw);
        else {
          const base = session.lastUrl;
          if (!base) throw new BrowserError("the first open needs an absolute http(s) URL");
          target = await assertBrowserUrl(new URL(raw, base).href);
        }
        const response = await session.driver.goto(target.href);
        note = response.status !== null ? `HTTP ${response.status}` : undefined;
        break;
      }
      case "snapshot":
        break;
      case "click":
        await session.driver.click(refOf(session, input.ref));
        break;
      case "fill": {
        const ref = refOf(session, input.ref);
        if (ref.sensitive === "payment") throw new BrowserError("this field asks for payment-card data; the browser refuses to fill it. Stop and report what the page asks for.");
        if (ref.sensitive === "password") throw new BrowserError("this is a password field; VicBot does not fill passwords. Stop and report what the page asks for.");
        await session.driver.fill(ref, text(input.text, "text", 4000));
        break;
      }
      case "select":
        await session.driver.select(refOf(session, input.ref), text(input.value, "value", 500));
        break;
      case "press":
        await session.driver.press(text(input.key, "key", 40), input.ref === undefined ? undefined : refOf(session, input.ref));
        break;
      case "wait": {
        const ms = Math.round(Number(input.ms ?? 1000));
        if (!Number.isFinite(ms) || ms < 100 || ms > 15_000) throw new BrowserError("wait ms must be between 100 and 15000");
        const wanted = typeof input.text === "string" && input.text.trim() ? input.text.trim().slice(0, 200) : null;
        if (wanted) {
          const found = await session.driver.waitForText(wanted, ms);
          note = found ? `saw "${wanted}"` : `did not see "${wanted}" within ${ms}ms`;
        } else await new Promise((resolve) => setTimeout(resolve, ms));
        break;
      }
      case "back":
        note = (await session.driver.back()) ? undefined : "there was no page to go back to";
        break;
      case "reload":
        await session.driver.reload();
        break;
      case "screenshot": {
        const rawName = typeof input.name === "string" ? input.name : "screenshot";
        const safe = rawName.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "screenshot";
        mkdirSync(shotsDir(ctx.task.id), { recursive: true, mode: 0o700 });
        const path = join(shotsDir(ctx.task.id), `${Date.now()}-${safe}.png`);
        const size = await session.driver.screenshot(path, input.fullPage === true);
        toolEvent(ctx.task.id, ctx.runId, toolId, name, "end", summary, true);
        return { ok: true, action, text: `Screenshot saved to ${path} (${size.width}×${size.height}).`, url: session.lastUrl, title: null, refs: session.refs.size, truncated: false, handoff: handoffStatus(session) };
      }
      case "switch": {
        const index = Number(input.index);
        if (!Number.isInteger(index) || index < 0 || index > 20) throw new BrowserError("switch needs a page index from status");
        await session.driver.switchTo(index);
        session.refs.clear();
        note = "active page changed; take a snapshot for fresh refs";
        break;
      }
      case "handoff": {
        const rawReason = input.reason === undefined ? "other" : text(input.reason, "reason", 20);
        if (!HANDOFF_REASONS.has(rawReason as BrowserHandoffReason)) {
          throw new BrowserError("handoff reason must be sign-in, mfa, consent, captcha, review or other");
        }
        if (!session.headful) {
          throw new BrowserError(`manual handoff needs a visible browser; run "vic browser ${ctx.task.id} headful", open the page again, then retry handoff`);
        }
        if (!session.lastUrl || !/^https?:/i.test(session.lastUrl)) throw new BrowserError("open an http(s) page before requesting a manual handoff");
        startHandoff = rawReason as BrowserHandoffReason;
        break;
      }
      case "resume":
        if (!session.handoff) throw new BrowserError("there is no active manual handoff to resume");
        endHandoff = true;
        break;
      case "status": {
        const textOut = await statusText(session);
        toolEvent(ctx.task.id, ctx.runId, toolId, name, "end", summary, true);
        return { ok: true, action, text: textOut, url: session.handoff?.url ?? session.lastUrl, title: null, refs: session.handoff ? 0 : session.refs.size, truncated: false, handoff: handoffStatus(session) };
      }
    }
    const snapshot = await session.driver.snapshot();
    const formatted = formatSnapshot(snapshot, { act: ctx.act, ...(ctx.snapshotChars ? { maxChars: ctx.snapshotChars } : {}) });
    if (startHandoff) {
      session.handoff = { reason: startHandoff, requestedAt: Date.now(), url: handoffPageUrl(snapshot.url), title: oneLine(snapshot.title, 200) };
      note = `Manual handoff active: ${startHandoff}. The browser is visible and agent actions are paused. Ask the person to complete the step directly in that window; do not ask them to paste a password, one-time code or payment data into chat. Ask for a human verdict, then wait for the person to press the paired UI "I've completed it" action. Do not run resume from this run; after they confirm, run \`status\` and continue only when the structured handoff is null.`;
    } else if (endHandoff) {
      session.handoff = null;
      note = "Manual handoff ended. Human completion was not verified; inspect the page and do not claim the step succeeded without evidence.";
    }
    session.refs = formatted.refs;
    session.lastUrl = snapshot.url;
    session.lastUsed = Date.now();
    if (!startHandoff && !endHandoff) recordSource(session, ctx.task.id, ctx.runId, action, snapshot);
    toolEvent(ctx.task.id, ctx.runId, toolId, name, "end", summary, true);
    result = {
      ok: true,
      action,
      text: note ? `${formatted.text}\n\nNote: ${note}` : formatted.text,
      url: snapshot.url,
      title: snapshot.title || null,
      refs: formatted.refs.size,
      truncated: formatted.text.includes("… (truncated)"),
      handoff: handoffStatus(session),
    };
    return result;
  } catch (err) {
    const message = err instanceof BrowserError ? err.message : (err as Error).message;
    toolEvent(ctx.task.id, ctx.runId, toolId, name, "end", summary, false, message);
    if (err instanceof BrowserError) throw err;
    throw new BrowserError(message);
  } finally {
    session.busy = false;
    session.lastUsed = Date.now();
    armIdle(session);
  }
}

// ── task setting, view and prompt ──────────────────────────────────────────

export function browserView(): {
  enabled: boolean;
  engine: "ego" | "playwright";
  maxSessions: number;
  sessions: { taskId: string; headful: boolean; url: string | null; openedAt: number; lastUsed: number; handoff: BrowserHandoffStatus | null }[];
} {
  return {
    enabled: BROWSER.enabled,
    engine: browserEngine(),
    maxSessions: BROWSER.maxSessions,
    sessions: [...sessions.values()].map((s) => ({ taskId: s.taskId, headful: s.headful, url: s.lastUrl, openedAt: s.createdAt, lastUsed: s.lastUsed, handoff: handoffStatus(s) })),
  };
}

/** Flip the per-task flag. Disabling revokes live grants and closes the session, keeping cookies. */
export function setTaskBrowser(taskId: string, enabled: boolean, mode?: BrowserMode): Task {
  const store = db();
  const task = store.task(taskId);
  if (!task) throw new Error(`no task ${taskId}`);
  const meta = { ...task.meta };
  if (enabled) {
    meta.browser = "1";
    if (mode) meta.browserMode = mode;
  } else {
    delete meta.browser;
    delete meta.browserMode;
  }
  const next = { ...task, meta, updatedAt: Date.now() };
  store.putTask(next);
  if (!enabled) {
    revokeBrowserTask(taskId);
    void closeSession(taskId, false);
  } else if (mode) {
    const existing = sessions.get(taskId);
    const wantHeadful = mode === "headful" || BROWSER.headful;
    if (existing && !existing.busy && existing.headful !== wantHeadful) {
      void closeSession(taskId, false);
    }
  }
  store.event(taskId, null, {
    kind: "notice",
    text: enabled
      ? `Browser enabled for this task (${mode ?? (BROWSER.headful ? "headful" : "headless")}). ${browserEngine() === "ego" ? "It browses in its own ego lite Space, sharing that browser's sign-ins." : "Its profile is kept per task."}`
      : "Browser disabled for this task.",
  });
  return next;
}

const quoted = (value: string): string => `"${value.replace(/"/g, '\\"')}"`;

/** The exact command a harness runs. The token arrives through the environment, never the prompt. */
export function browserCommand(): string {
  // A compiled executable has no checkout script; the same client is a hidden subcommand.
  return COMPILED
    ? `${quoted(process.execPath)} __browser-cli`
    : `${quoted(process.execPath)} ${quoted(join(ROOT, "src", "browser-cli.ts"))}`;
}

/**
 * Worker-prompt guidance. It states the command and the limits, and nothing that could be mistaken
 * for a promise: every action is the harness's own claim in the transcript.
 */
export function browserPrompt(task: Task): string {
  if (!browserEnabled(task)) return "";
  const act = task.trust !== "read";
  const command = browserCommand();
  const lines = [
    "## Browser",
    "This task has a daemon-held browser session. Drive it from the workspace:",
    "```sh",
    `${command} open https://example.com`,
    `${command} snapshot`,
    "```",
    "Commands: `open <url>`, `snapshot`, `click <ref>`, `fill <ref> <text>`, `select <ref> <value>`, `press <key> [ref]`, `wait <ms> [text]`, `back`, `reload`, `handoff <reason>`, `screenshot [name]`, `switch <n>`, `status [--json]`, `close`.",
    act
      ? "This run may click and type. Refs come from the latest snapshot; take a new snapshot after the page changes."
      : "This run is read-only for the browser: open, snapshot, wait, back, reload, handoff, screenshot, status and close work; click, fill, select, press and switch are refused.",
    "Public http(s) pages only; local and private addresses are blocked. " +
      (browserEngine() === "ego"
        ? "This task browses in its own ego lite Space, but that Space shares the person's browser sign-ins. Do not open a site for anything outside the task."
        : "The profile keeps cookies for this task only, never for another conversation."),
    "For sign-in, MFA, consent, CAPTCHA or a final human review, switch to a visible browser (`vic browser <task> headful`) and run `handoff <sign-in|mfa|consent|captcha|review|other>`. Ask the person to complete the step directly in that window; never ask them to paste a password, one-time code or payment data into chat. Request a human verdict: the person must press the paired UI “I’ve completed it” action. Do not run resume yourself; wait for the paired person, then run `status --json` and continue only when its structured `handoff` is null.",
    "Stop and report instead of acting if a page asks for a card or payment details, or for a credential you cannot hand off safely. Never claim a click or a page you did not actually observe. Every action is recorded in this task.",
  ];
  return lines.join("\n");
}

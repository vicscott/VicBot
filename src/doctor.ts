import { accessSync, constants, existsSync, lstatSync, readdirSync, statSync, type Stats } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { DB_PATH, HARNESS_DIR, HOME, HOST, LOCK_PATH, LOG_FILE, USER_HARNESS_DIR, VERSION } from "./config";
import { currentPlatform, defaultServicePath } from "./service";
import { EFFORTS, ROUTES } from "./types";

export type DoctorStatus = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  id: string;
  title: string;
  status: DoctorStatus;
  summary: string;
  detail?: string;
}

export interface DoctorReport {
  product: "vicbot";
  version: string;
  runtime: { bun: string; platform: string; arch: string };
  target: { url: string; scope: "local" | "remote" };
  checks: DoctorCheck[];
  summary: { ok: number; warn: number; fail: number; info: number; healthy: boolean };
  generatedAt: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface DoctorOptions {
  /** The daemon base URL, already validated by the CLI. */
  url: string;
  /** VICBOT_TOKEN, used only for /v1/meta and never included in the report. */
  token?: string;
  home?: string;
  dbPath?: string;
  lockPath?: string;
  logFile?: string;
  servicePath?: string;
  harnessDirs?: string[];
  /** This shell's configured bind address; it may differ from a daemon started elsewhere. */
  host?: string;
  bunVersion?: string;
  version?: string;
  platform?: string;
  arch?: string;
  timeoutMs?: number;
  fetch?: FetchLike;
}

interface LocalPaths {
  home: string;
  db: string;
  lock: string;
  logFile: string;
  service: string;
  harnessDirs: string[];
}

const MIN_BUN = "1.3.0";
const PROBE_TIMEOUT_MS = 2_500;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_ROWS = 50;
const EXPECTED_ROUTES = ROUTES.flatMap((route) => EFFORTS.map((effort) => `${route}/${effort}`));

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

function modeOf(info: Stats): string {
  return `0${(info.mode & 0o777).toString(8)}`;
}

function openToOthers(info: Stats): boolean {
  return (info.mode & 0o077) !== 0;
}

type Inspection = { state: "ok"; stat: Stats } | { state: "missing" } | { state: "error" };

/** One stat, one result: a path that disappears or becomes unreadable becomes a finding, not an exception. */
function inspect(path: string, link = false): Inspection {
  try {
    return { state: "ok", stat: link ? lstatSync(path) : statSync(path) };
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "error" };
  }
}

function inspectFailure(id: string, title: string, path: string): DoctorCheck {
  return {
    id,
    title,
    status: "fail",
    summary: `could not inspect ${path}`,
    detail: "Permission was denied or the path changed while doctor was reading it. Nothing was modified; run the check again.",
  };
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Strip control characters, collapse whitespace and cap every free-text field that reaches the report. */
function clean(value: string, max = 200): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Best-effort removal of known credential values from third-party text such as a probe error. */
function redact(value: string): string {
  let out = value;
  for (const [key, secret] of Object.entries(process.env)) {
    if (!secret || secret.length < 8) continue;
    if (!/(?:TOKEN|SECRET|PASSWORD|API_KEY|AES|PRIVATE)/i.test(key)) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

const safe = (value: string, max = 200): string => clean(redact(value), max);

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
}

function isLoopback(hostname: string): boolean {
  const host = bareHost(hostname);
  if (host === "localhost") return true;
  const kind = isIP(host);
  if (kind === 4) return host.split(".")[0] === "127";
  if (kind === 6) {
    const normalized = host.toLowerCase();
    return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1" || normalized === "::ffff:127.0.0.1";
  }
  return false;
}

interface Target {
  href: string;
  remote: boolean;
}

/** Validate the target and remove credentials, query and fragment before anything is displayed or fetched. */
export function doctorTarget(raw: string): Target {
  const withScheme = raw.includes("://") ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`VICBOT_URL (${raw}) is not a valid URL; set it to an http(s) address or unset it`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("vic doctor needs an http(s) VICBOT_URL");
  }
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  const href = url.href.replace(/\/+$/, "");
  return { href, remote: !isLoopback(url.hostname) };
}

function localPaths(opts: DoctorOptions): LocalPaths {
  const home = opts.home ?? HOME;
  return {
    home,
    db: opts.dbPath ?? (opts.home ? join(home, "vicbot-v1.db") : DB_PATH),
    lock: opts.lockPath ?? (opts.home ? join(home, "daemon.lock.db") : LOCK_PATH),
    logFile: opts.logFile ?? (opts.home ? join(home, "logs", "vicbot.jsonl") : LOG_FILE),
    service: opts.servicePath ?? defaultServicePath(currentPlatform()),
    harnessDirs: opts.harnessDirs ?? (opts.home
      ? [...new Set([resolve(HARNESS_DIR), resolve(join(home, "harness"))])]
      : [...new Set([resolve(HARNESS_DIR), resolve(USER_HARNESS_DIR)])]),
  };
}

function versionAtLeast(actual: string, minimum: string): boolean | null {
  const parse = (v: string): number[] | null => {
    const parts = v.split(/[.+-]/).slice(0, 3).map((p) => Number.parseInt(p, 10));
    if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return null;
    while (parts.length < 3) parts.push(0);
    return parts;
  };
  const a = parse(actual);
  const b = parse(minimum);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

function runtimeCheck(version: string, bun: string, platform: string, arch: string): DoctorCheck {
  const enough = versionAtLeast(bun, MIN_BUN);
  const detail = `${platform}/${arch}`;
  if (enough === null) {
    return { id: "runtime", title: "runtime", status: "warn", summary: `Bun ${bun} (could not compare with the minimum ${MIN_BUN})`, detail };
  }
  if (!enough) {
    return { id: "runtime", title: "runtime", status: "fail", summary: `Bun ${bun} is older than the required ${MIN_BUN}`, detail };
  }
  return { id: "runtime", title: "runtime", status: "ok", summary: `Bun ${bun} · ${platform}/${arch}` };
}

/** A bounded reader: a proxy or a broken process cannot make the checker buffer an unbounded response. */
interface BodyRead {
  text: string;
  complete: boolean;
  problem: "too large" | "interrupted" | null;
}

/** A bounded reader: a proxy or a broken process cannot make the checker buffer an unbounded response. */
async function readLimited(res: Response, limit = MAX_RESPONSE_BYTES): Promise<BodyRead> {
  if (!res.body) return { text: "", complete: true, problem: null };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let seen = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      seen += value.byteLength;
      if (seen > limit) {
        const keep = Math.max(0, value.byteLength - (seen - limit));
        text += decoder.decode(value.subarray(0, keep), { stream: true });
        try {
          await reader.cancel();
        } catch {}
        return { text, complete: false, problem: "too large" };
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return { text: text + decoder.decode(), complete: false, problem: "interrupted" };
  }
  return { text: text + decoder.decode(), complete: true, problem: null };
}

interface Probe {
  status: number;
  ok: boolean;
  complete: boolean;
  problem: "too large" | "interrupted" | null;
  json: unknown;
}

async function getJson(fetchImpl: FetchLike, target: Target, path: string, token: string | undefined, timeoutMs: number): Promise<Probe> {
  const headers: Record<string, string> = { accept: "application/json" };
  // /healthz is open; only send the bearer to the authenticated endpoint.
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(target.href + path, {
    method: "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await readLimited(res);
  let json: unknown = null;
  if (body.complete && body.text) {
    try {
      json = JSON.parse(body.text);
    } catch {}
  }
  return { status: res.status, ok: res.ok, complete: body.complete, problem: body.problem, json };
}

function requestFailure(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return `no response within ${timeoutMs} ms`;
  }
  const top = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const raw = typeof top?.code === "string" ? top.code : top?.cause?.code;
  const code = typeof raw === "string" ? clean(raw, 40) : "";
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return "connection refused (nothing is listening)";
  if (code === "ECONNRESET" || code === "ConnectionReset") return "connection reset";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "host not found";
  if (/CERT|TLS|SSL/i.test(code)) return `TLS certificate error (${code})`;
  if (/^[A-Z0-9_]{2,40}$/.test(code)) return `request failed (${code})`;
  return "request failed";
}

function bodyProblem(problem: Probe["problem"]): string {
  return problem === "too large"
    ? `larger than the ${bytes(MAX_RESPONSE_BYTES)} limit`
    : "interrupted before it finished";
}

interface HealthInfo {
  version: string;
  pid: number | null;
  uptimeSec: number | null;
  busy: number | null;
}

function healthInfo(json: unknown): HealthInfo | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  if (o.ok !== true) return null;
  return {
    version: typeof o.version === "string" ? safe(o.version, 40) : "",
    pid: typeof o.pid === "number" && Number.isInteger(o.pid) && o.pid > 0 ? o.pid : null,
    uptimeSec: typeof o.uptimeSec === "number" && Number.isFinite(o.uptimeSec) && o.uptimeSec >= 0 ? Math.round(o.uptimeSec) : null,
    busy: typeof o.busy === "number" && Number.isFinite(o.busy) && o.busy >= 0 ? Math.round(o.busy) : null,
  };
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
}

type Scope = "notify" | "standard" | "full";

interface ActorInfo {
  device: string;
  scope: Scope;
}

function actorInfo(json: unknown): ActorInfo | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const you = (json as Record<string, unknown>).you;
  if (!you || typeof you !== "object" || Array.isArray(you)) return null;
  const o = you as Record<string, unknown>;
  if (typeof o.device !== "string" || !o.device) return null;
  if (o.scope !== "notify" && o.scope !== "standard" && o.scope !== "full") return null;
  return { device: safe(o.device, 80), scope: o.scope };
}

interface HarnessRow {
  id: string;
  available: boolean;
  version: string | null;
  problem: string | null;
  health: string;
}

interface HarnessInfo {
  rows: HarnessRow[];
  truncated: boolean;
  mapping: Record<string, string | null> | null;
}

function harnessInfo(json: unknown): HarnessInfo | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  if (!Array.isArray(o.harness)) return null;
  const harnesses: HarnessRow[] = [];
  for (const row of o.harness.slice(0, MAX_ROWS)) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id) continue;
    const health = r.health && typeof r.health === "object" && !Array.isArray(r.health)
      ? (r.health as Record<string, unknown>).state
      : null;
    harnesses.push({
      id: safe(r.id, 40),
      available: r.available === true,
      version: typeof r.version === "string" ? safe(r.version, 80) : null,
      problem: typeof r.problem === "string" ? safe(r.problem, 200) : null,
      health: typeof health === "string" && /^[a-z]{1,20}$/.test(health) ? health : "unknown",
    });
  }
  let mapping: Record<string, string | null> | null = null;
  if (o.mapping && typeof o.mapping === "object" && !Array.isArray(o.mapping)) {
    mapping = {};
    for (const [key, value] of Object.entries(o.mapping).slice(0, MAX_ROWS)) {
      mapping[safe(key, 40)] = typeof value === "string" ? safe(value, 40) : null;
    }
  }
  return { rows: harnesses, truncated: o.harness.length > MAX_ROWS, mapping };
}

function localManifestDirs(dirs: string[]): { path: string; exists: boolean; manifests: number }[] {
  return dirs.slice(0, 10).map((dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { path: dir, exists: false, manifests: 0 };
    }
    let manifests = 0;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isFile() && entry.name.endsWith(".json")) manifests++;
      else if (entry.isDirectory() && existsSync(join(dir, entry.name, "harness.json"))) manifests++;
    }
    return { path: dir, exists: true, manifests };
  });
}

function dataCheck(paths: LocalPaths, daemonOk: boolean): DoctorCheck {
  const home = inspect(paths.home);
  if (home.state === "error") return inspectFailure("data", "data directory", paths.home);
  if (home.state === "missing") {
    return {
      id: "data",
      title: "data directory",
      status: "info",
      summary: `${paths.home} does not exist yet; vic serve creates it on first start`,
    };
  }
  if (!home.stat.isDirectory()) {
    return {
      id: "data",
      title: "data directory",
      status: "fail",
      summary: `${paths.home} is not a directory`,
      detail: "VICBOT_HOME must be a directory the daemon can own.",
    };
  }
  if (!writable(paths.home)) {
    return {
      id: "data",
      title: "data directory",
      status: "fail",
      summary: `${paths.home} is not writable by this user`,
      detail: "The daemon cannot create its database, logs or working files here.",
    };
  }
  const details: string[] = [];
  let status: DoctorStatus = "ok";
  const posix = process.platform !== "win32";
  const homeMode = modeOf(home.stat);
  let summary = `${paths.home} is writable · mode ${homeMode}`;
  if (posix && openToOthers(home.stat)) {
    status = "warn";
    summary = `${paths.home} is writable, but other local users can access it (mode ${homeMode})`;
    details.push(`chmod 700 ${paths.home} to keep conversations, memory and logs private.`);
  }
  if (!posix) details.push("Windows mode bits are not an ACL; doctor does not infer effective access from them.");

  const db = inspect(paths.db);
  if (db.state === "error") {
    return {
      id: "data",
      title: "data directory",
      status: "fail",
      summary: `could not inspect the database at ${paths.db}`,
      detail: [...details, "Permission was denied or the path changed while doctor was reading it."].filter(Boolean).join("\n"),
    };
  }
  if (db.state === "missing") {
    details.push(`no database at ${paths.db}`);
    if (daemonOk) {
      status = "warn";
      summary = `${paths.home} is writable, but the database is absent`;
      details.push("The daemon is reachable but this database is absent; it may use another VICBOT_HOME.");
    }
  } else if (!db.stat.isFile()) {
    status = "fail";
    summary = `database path is not a regular file: ${paths.db}`;
    details.push("Move the obstructing entry aside; the daemon expects an SQLite database here.");
  } else {
    const dbMode = modeOf(db.stat);
    details.push(`database ${bytes(db.stat.size)} · ${dbMode}`);
    if (posix && openToOthers(db.stat)) {
      status = "warn";
      details.push(`database mode ${dbMode}; chmod 600 ${paths.db} for defense in depth`);
    }
  }
  return { id: "data", title: "data directory", status, summary, detail: details.join("\n") };
}

function lockCheck(paths: LocalPaths, daemonOk: boolean): DoctorCheck {
  const lock = inspect(paths.lock);
  if (lock.state === "error") return inspectFailure("lock", "data lock", paths.lock);
  if (lock.state === "missing") {
    if (daemonOk) {
      return {
        id: "lock",
        title: "data lock",
        status: "warn",
        summary: "no data-directory lock, but a daemon is reachable",
        detail: `${paths.lock} is absent. The daemon may be using another VICBOT_HOME or may be on another host.`,
      };
    }
    return {
      id: "lock",
      title: "data lock",
      status: "info",
      summary: "no data-directory lock; this data directory has not hosted a daemon yet",
    };
  }
  if (!lock.stat.isFile()) {
    return {
      id: "lock",
      title: "data lock",
      status: "fail",
      summary: `${paths.lock} is not a regular file`,
      detail: "The daemon opens this path as an SQLite database; move the obstructing entry aside.",
    };
  }
  if (daemonOk) {
    return {
      id: "lock",
      title: "data lock",
      status: "ok",
      summary: "lock file present; ownership is not independently probed",
      detail: `${paths.lock}\nA file alone is not proof of ownership; this check never opens the lock or mutates the data directory.`,
    };
  }
  return {
    id: "lock",
    title: "data lock",
    status: "info",
    summary: "lock file present; that is normal after a stop",
    detail: `${paths.lock}\nSQLite releases the ownership transaction when the process exits; a remaining file is not a stale lock.`,
  };
}

function logCheck(paths: LocalPaths, daemonOk: boolean): DoctorCheck {
  const log = inspect(paths.logFile);
  if (log.state === "error") return inspectFailure("logs", "event log", paths.logFile);
  if (log.state === "missing") {
    if (daemonOk) {
      return {
        id: "logs",
        title: "event log",
        status: "warn",
        summary: "no structured event log, but a daemon is reachable",
        detail: `${paths.logFile} is absent. The daemon may use another VICBOT_HOME or its log sink could not start.`,
      };
    }
    return {
      id: "logs",
      title: "event log",
      status: "info",
      summary: "no structured event log yet",
      detail: `Expected at ${paths.logFile} after the daemon starts.`,
    };
  }
  if (!log.stat.isFile()) {
    return {
      id: "logs",
      title: "event log",
      status: "fail",
      summary: `${paths.logFile} is not a regular file`,
      detail: "Move the path aside; the daemon will recreate its own log file.",
    };
  }
  const posix = process.platform !== "win32";
  const logMode = modeOf(log.stat);
  const details = [`${paths.logFile} · ${bytes(log.stat.size)} · ${logMode}`, `last written ${new Date(log.stat.mtimeMs).toISOString()}`];
  if (posix && openToOthers(log.stat)) {
    return {
      id: "logs",
      title: "event log",
      status: "warn",
      summary: `event log mode ${logMode}; it may be readable by other local users`,
      detail: [...details, `chmod 600 ${paths.logFile}`].join("\n"),
    };
  }
  if (!posix) details.push("Windows mode bits are not an ACL; doctor does not infer effective access from them.");
  return {
    id: "logs",
    title: "event log",
    status: "ok",
    summary: `${bytes(log.stat.size)} · updated ${new Date(log.stat.mtimeMs).toISOString().slice(0, 16).replace("T", " ")}`,
    detail: details.join("\n"),
  };
}

function serviceCheck(paths: LocalPaths, daemonOk: boolean): DoctorCheck {
  const service = inspect(paths.service, true);
  if (service.state === "error") {
    return {
      id: "service",
      title: "service",
      status: "warn",
      summary: `could not inspect ${paths.service}`,
      detail: "Permission was denied or the path changed while doctor was reading it. Manager state is not queried by doctor.",
    };
  }
  if (service.state === "missing") {
    return {
      id: "service",
      title: "service",
      status: daemonOk ? "warn" : "info",
      summary: `no generated service definition at ${paths.service}`,
      detail: daemonOk
        ? "The daemon is reachable, but no definition was found at this path. It may be a manual start or a registration under a custom path. Use vic service status; install with vic service install --yes."
        : "Manager state is not queried by doctor. Install with vic service install --yes after reviewing the printed plan, then use vic service status.",
    };
  }
  const kind = service.stat.isSymbolicLink() ? "symlink" : service.stat.isFile() ? "file" : "other";
  if (kind === "symlink") {
    return {
      id: "service",
      title: "service",
      status: "warn",
      summary: "service definition is a symbolic link",
      detail: `${paths.service}\nVicBot install/uninstall refuse symlinked definitions; replace it with a generated regular file.`,
    };
  }
  if (kind === "other") {
    return {
      id: "service",
      title: "service",
      status: "warn",
      summary: "service definition is not a regular file",
      detail: `${paths.service}\nVicBot install/uninstall refuse it; replace it with a generated definition.`,
    };
  }
  if (daemonOk) {
    return {
      id: "service",
      title: "service",
      status: "info",
      summary: "definition file present; registration and supervision are not checked",
      detail: `${paths.service}\nA file does not prove the manager loaded or supervises it. Use vic service status for the manager's answer.`,
    };
  }
  return {
    id: "service",
    title: "service",
    status: "warn",
    summary: "definition file present, but no healthy daemon answered",
    detail: `${paths.service}\nIt may be stopped, failed, or not registered. Use vic service status and check its logs.`,
  };
}

function listenerCheck(host: string): DoctorCheck {
  const local = isLoopback(host);
  const trust = process.env.VICBOT_LOCAL_TRUST === "0" ? "local trust off" : "local trust on";
  const detail = `This shell's VICBOT_HOST is ${host}; a daemon started with a different environment may differ. ${trust}.`;
  if (local) {
    return { id: "listener", title: "listener", status: "ok", summary: `configured listener is loopback (${host})`, detail };
  }
  return {
    id: "listener",
    title: "listener",
    status: "warn",
    summary: `configured listener is not loopback (${host})`,
    detail: `${detail}\nUse a private network and a TLS proxy for remote clients. Never expose the daemon directly to the public internet.`,
  };
}

function daemonFailure(target: Target, paths: LocalPaths, message: string): DoctorCheck {
  const details = [`No healthy answer from ${target.href}/healthz: ${message}.`];
  if (!target.remote && existsSync(paths.lock)) {
    details.push(`A data-directory lock exists at ${paths.lock}. The daemon may be on another port; check VICBOT_PORT, VICBOT_HOST and VICBOT_URL.`);
  }
  details.push(target.remote ? "Check the address, the private network or VPN, and that the daemon is running on its host." : "Start it with: vic serve (or vic service install --yes for a supervised start).");
  return { id: "daemon", title: "daemon", status: "fail", summary: `not reachable at ${target.href}`, detail: details.join("\n") };
}

function daemonCheck(info: HealthInfo, reported: string, expected: string): DoctorCheck {
  const parts = [`pid ${info.pid ?? "unknown"}`];
  if (info.uptimeSec !== null) parts.push(`up ${duration(info.uptimeSec)}`);
  parts.push(info.busy === null ? "busy unknown" : info.busy > 0 ? `${info.busy} task(s) running` : "idle");
  const details = [`/healthz answered at ${reported}`];
  if (info.version && info.version !== expected) {
    return {
      id: "daemon",
      title: "daemon",
      status: "warn",
      summary: `running ${info.version}, but this CLI is ${expected}`,
      detail: [...details, "Restart the daemon after upgrading so both run the same version."].join("\n"),
    };
  }
  return {
    id: "daemon",
    title: "daemon",
    status: "ok",
    summary: `VicBot ${info.version || expected} · ${parts.join(" · ")}`,
    detail: details.join("\n"),
  };
}

function authFailure(summary: string, detail: string): DoctorCheck {
  return { id: "auth", title: "authentication", status: "fail", summary, detail };
}

function authCheck(token: string | undefined, meta: Probe | null, actor: ActorInfo | null, error: string | null): DoctorCheck {
  if (error) return authFailure("could not read /v1/meta", `${error}. The daemon is running but this client cannot read its metadata.`);
  if (!meta) return authFailure("no /v1/meta response", "The daemon is running but this client received no metadata.");
  if (meta.status === 401) {
    return authFailure(
      "not authenticated",
      token
        ? "VICBOT_TOKEN was rejected (revoked, mistyped or issued by another host). Create a new pairing code on the host with vic pair, then pair this client again."
        : "This client has no token. Pair it on the host with vic pair, or set VICBOT_TOKEN. On a loopback client, local trust may be disabled with VICBOT_LOCAL_TRUST=0.",
    );
  }
  if (meta.status === 403) {
    return authFailure("access denied (HTTP 403)", "The daemon or a proxy refused /v1/meta. This does not prove the token is valid; check pairing, scope and proxy rules.");
  }
  if (!meta.ok) return authFailure(`/v1/meta returned HTTP ${meta.status}`, "The daemon answered, but not with a usable metadata response.");
  if (!meta.complete) return authFailure("could not read /v1/meta", `The metadata response was ${bodyProblem(meta.problem)}.`);
  if (!actor) return authFailure("unexpected /v1/meta response", "The response did not contain a device and scope in the documented shape.");
  if (actor.device === "local") {
    return {
      id: "auth",
      title: "authentication",
      status: "ok",
      summary: "local machine actor · full scope",
      detail: token
        ? "Loopback local trust authenticated this request; VICBOT_TOKEN was not needed."
        : "Loopback local trust authenticated this request; it is not a paired device and cannot be revoked.",
    };
  }
  return {
    id: "auth",
    title: "authentication",
    status: "ok",
    summary: `paired device · ${actor.scope} scope`,
    detail: token ? "Authenticated with VICBOT_TOKEN." : "Authenticated with a paired device token.",
  };
}

function harnessCheck(
  target: Target,
  daemonOk: boolean,
  authOk: boolean,
  info: HarnessInfo | null,
  paths: LocalPaths,
): DoctorCheck {
  if (!info) {
    const dirs = target.remote ? [] : localManifestDirs(paths.harnessDirs);
    const found = dirs.reduce((n, d) => n + d.manifests, 0);
    const dirText = dirs.length
      ? dirs.map((d) => `${d.path}: ${d.exists ? `${d.manifests} manifest(s)` : "not present"}`).join("\n")
      : "";
    return {
      id: "harness",
      title: "harness",
      status: "warn",
      summary: !daemonOk ? "daemon unreachable; harness probes and routing were not checked" : authOk ? "harness state was not checked" : "harness state unavailable without authentication",
      detail: [
        !daemonOk
          ? "Start the daemon before relying on harness health or route mapping."
          : authOk
            ? "The daemon did not return a harness list in the documented shape."
            : "Fix authentication first; probes, health and route mapping are only visible to a paired or local client.",
        ...(target.remote ? ["The daemon is remote; harness plugins and probes run on its host."] : found ? [`${found} local manifest file(s) found. Doctor does not probe plugin code.`, dirText] : []),
      ].join("\n"),
    };
  }
  const unavailable = info.rows.filter((h) => !h.available);
  const blocked = info.rows.filter((h) => h.health === "blocked");
  const mapping = info.mapping;
  const mappedKeys = mapping ? Object.keys(mapping) : [];
  const missing = EXPECTED_ROUTES.filter((key) => !mapping || mapping[key] == null);
  const mappedIds = new Set(Object.values(mapping ?? {}).filter((v): v is string => typeof v === "string" && v.length > 0));
  const knownIds = new Set(info.rows.map((h) => h.id));
  const unknown = info.truncated ? [] : [...mappedIds].filter((id) => !knownIds.has(id));
  const mappedUnavailable = info.rows.filter((h) => mappedIds.has(h.id) && !h.available);
  const rows = info.rows.map((h) => {
    const mark = h.available ? "✓" : h.health === "blocked" ? "!" : "✗";
    const version = h.version ? ` ${h.version}` : "";
    const problem = h.problem ? ` — ${h.problem}` : h.health !== "ok" && h.health !== "unknown" ? ` — ${h.health}` : "";
    return `${mark} ${h.id}${version}${problem}`;
  });
  const details: string[] = [];
  if (info.truncated) details.push(`Only the first ${MAX_ROWS} harnesses are shown; unknown mapping ids were not checked.`);
  details.push(...rows);
  if (mapping && mappedKeys.length > 0) {
    details.push(`route mapping: ${EXPECTED_ROUTES.length - missing.length}/${EXPECTED_ROUTES.length} routes assigned`);
    if (missing.length) details.push(`unassigned: ${missing.slice(0, 12).join(", ")}${missing.length > 12 ? " …" : ""}`);
    if (unknown.length) details.push(`unknown harness in mapping: ${unknown.join(", ")}`);
    if (mappedUnavailable.length) details.push(`mapped but unavailable: ${mappedUnavailable.map((h) => h.id).join(", ")}`);
  } else {
    details.push("route mapping: not reported by /v1/meta");
  }
  if (!info.rows.length) {
    return { id: "harness", title: "harness", status: "fail", summary: "no harness installed", detail: "New tasks will wait in needs_route until a harness is installed." };
  }
  const available = info.rows.length - unavailable.length;
  if (available === 0) {
    return {
      id: "harness",
      title: "harness",
      status: "fail",
      summary: "no harness is available",
      detail: [...details, "New tasks will wait in needs_route. Install or sign in to pi, omp or codex, or install a stdio plugin."].join("\n"),
    };
  }
  if (!mapping || mappedKeys.length === 0 || missing.length || unknown.length || mappedUnavailable.length || unavailable.length || blocked.length) {
    const notes = [
      `${available}/${info.rows.length} harness available`,
      blocked.length ? `${blocked.length} paused` : null,
      unavailable.length ? `${unavailable.length} unavailable` : null,
      !mapping || mappedKeys.length === 0 ? "route mapping not reported" : missing.length ? `${missing.length} route(s) unassigned` : null,
      unknown.length ? `${unknown.length} unknown harness id(s)` : null,
      mappedUnavailable.length ? `${mappedUnavailable.length} mapped harness unavailable` : null,
    ].filter(Boolean);
    return { id: "harness", title: "harness", status: "warn", summary: notes.join(" · "), detail: details.join("\n") };
  }
  return {
    id: "harness",
    title: "harness",
    status: "ok",
    summary: `${available}/${info.rows.length} harness available · route mapping complete`,
    detail: details.join("\n"),
  };
}

function scopeCheck(target: Target): DoctorCheck {
  return {
    id: "scope",
    title: "scope",
    status: "info",
    summary: "remote daemon; local data, lock, log, service and listener checks skipped",
    detail: `${target.href}\nData-directory and service-manager state belong to the daemon host, not this client.`,
  };
}

/** Read-only diagnosis. It never opens the lock, loads harness adapters, probes plugin code or queries a manager. */
export async function doctor(opts: DoctorOptions): Promise<DoctorReport> {
  const version = opts.version ?? VERSION;
  const bunVersion = opts.bunVersion ?? Bun.version;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const fetchImpl = opts.fetch ?? fetch;
  const target = doctorTarget(opts.url);
  const paths = localPaths(opts);

  let health: Probe | null = null;
  let healthError: string | null = null;
  try {
    health = await getJson(fetchImpl, target, "/healthz", undefined, timeoutMs);
  } catch (err) {
    healthError = requestFailure(err, timeoutMs);
  }
  const info = health?.ok && health.complete ? healthInfo(health.json) : null;
  const daemonOk = info !== null;

  let meta: Probe | null = null;
  let metaError: string | null = null;
  if (daemonOk) {
    try {
      meta = await getJson(fetchImpl, target, "/v1/meta", opts.token, timeoutMs);
    } catch (err) {
      metaError = requestFailure(err, timeoutMs);
    }
  }
  const actor = meta?.ok && meta.complete ? actorInfo(meta.json) : null;
  const authOk = actor !== null;
  const hInfo = authOk && meta?.ok && meta.complete ? harnessInfo(meta.json) : null;

  const checks: DoctorCheck[] = [runtimeCheck(version, bunVersion, platform, arch)];

  if (healthError) {
    checks.push(daemonFailure(target, paths, healthError));
  } else if (!health) {
    checks.push(daemonFailure(target, paths, "no response"));
  } else if (!health.ok) {
    checks.push({
      id: "daemon",
      title: "daemon",
      status: "fail",
      summary: `health endpoint returned HTTP ${health.status}`,
      detail: `${target.href}/healthz\nSomething is listening, but it is not answering as a healthy VicBot. Check VICBOT_URL for a port conflict or a proxy that is intercepting the request.`,
    });
  } else if (!health.complete) {
    checks.push({
      id: "daemon",
      title: "daemon",
      status: "fail",
      summary: `health response was ${bodyProblem(health.problem)}`,
      detail: `${target.href}/healthz\nThe endpoint answered, but the body was not a complete bounded JSON response. Check for a proxy or a process that is not VicBot.`,
    });
  } else if (!info) {
    checks.push({
      id: "daemon",
      title: "daemon",
      status: "fail",
      summary: "health response did not have the VicBot shape",
      detail: `${target.href}/healthz\nCheck VICBOT_URL for a port conflict or a proxy that is answering instead of VicBot.`,
    });
  } else {
    checks.push(daemonCheck(info, target.href, version));
  }

  if (!daemonOk) {
    checks.push({
      id: "auth",
      title: "authentication",
      status: "info",
      summary: "not checked; the daemon is not reachable",
    });
  } else {
    checks.push(authCheck(opts.token, meta, actor, metaError));
  }

  checks.push(harnessCheck(target, daemonOk, authOk, hInfo, paths));

  if (target.remote) {
    checks.push(scopeCheck(target));
  } else {
    checks.push(dataCheck(paths, daemonOk));
    checks.push(lockCheck(paths, daemonOk));
    checks.push(logCheck(paths, daemonOk));
    checks.push(serviceCheck(paths, daemonOk));
    checks.push(listenerCheck(opts.host ?? HOST));
  }

  const summary = { ok: 0, warn: 0, fail: 0, info: 0, healthy: true };
  for (const check of checks) summary[check.status]++;
  summary.healthy = summary.fail === 0;
  return {
    product: "vicbot",
    version,
    runtime: { bun: bunVersion, platform, arch },
    target: { url: target.href, scope: target.remote ? "remote" : "local" },
    checks,
    summary,
    generatedAt: Date.now(),
  };
}

const MARKS: Record<DoctorStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };

export function formatDoctor(report: DoctorReport): string {
  const lines = [
    `VicBot ${report.version} · bun ${report.runtime.bun} · ${report.runtime.platform}/${report.runtime.arch}`,
    `${report.target.scope} target ${report.target.url}`,
    "",
  ];
  for (const check of report.checks) {
    lines.push(`${MARKS[check.status]} ${check.title.padEnd(15)} ${check.summary}`);
    if (check.detail) for (const line of check.detail.split("\n")) if (line) lines.push(`  ${line}`);
  }
  lines.push("");
  const { ok, warn, fail, info } = report.summary;
  lines.push(`${ok} ok · ${warn} warning${warn === 1 ? "" : "s"} · ${fail} failure${fail === 1 ? "" : "s"}${info ? ` · ${info} info` : ""}`);
  lines.push(
    fail
      ? "Some checks failed. Fix the ✗ items; warnings are advisory."
      : warn
        ? "No failures. Warnings are advisory."
        : "All checks passed.",
  );
  return lines.join("\n");
}

import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { HOME, ROOT, WORK_DIR } from "../config";
import {relative as relativePath,isAbsolute as absolutePath,sep as pathSeparator} from 'node:path';
import { logEvent } from "../log";
import type { HarnessPolicy, RunSpec } from "./types";

/**
 * OS-enforced isolation for harness workers.
 *
 * The task policy already says what a run may do; this module makes the host enforce it. A worker
 * is started either directly or behind a platform sandbox wrapper:
 *
 * - macOS: `/usr/bin/sandbox-exec` with a generated seatbelt profile.
 * - Linux: `bwrap` (bubblewrap) with a read-only root and explicit writable mounts.
 * - Anything else: no backend. `auto` runs the worker unconfined and records it; `require`
 *   refuses to start the run.
 *
 * What the operating system enforces is computed per request and reported in `IsolationState`
 * (`enforced` / `notEnforced`), never inferred from the prompt or the tool list. The wrapper is
 * applied to the worker process, so descendants inherit the same boundary: a tool that starts a
 * child does not escape the filesystem or network rules.
 *
 * Two honest limits are part of the design rather than bugs:
 *
 * - A worker calls its model over the same sockets a tool would use. A profile that denied all
 *   outbound traffic would break every hosted model, so `policy` network mode keeps a narrow
 *   egress path: the model endpoint ports reported by `modelEgress`, or port 443 when the host
 *   cannot name an endpoint. `open` mode keeps all outbound sockets, and `subprocess-exec`
 *   restriction is only claimed for the Pi worker, whose launch the host entirely controls.
 * - External agent CLIs are launchers themselves (they start their own binary), so they keep exec
 *   inside the same filesystem and network profile rather than being restricted to one program.
 */

export type IsolationMode = "off" | "auto" | "require";
export type IsolationNetworkMode = "open" | "policy";
export type IsolationBackend = "seatbelt" | "bubblewrap";
/** An access class the host can enforce at the process boundary. */
export type IsolationFact = "filesystem-read" | "filesystem-write" | "network-inbound" | "network-outbound" | "subprocess-exec";

export interface IsolationPolicy {
  confinedRole?: HarnessPolicy['confinedRole'];
  sandbox: HarnessPolicy["sandbox"];
  network: boolean;
  tools: HarnessPolicy["tools"];
}

/** A model endpoint the run's own model channel must reach while its policy withholds network. */
export interface EgressEndpoint {
  /** A host name, or `"localhost"` for the loopback interface. */
  host: string;
  port: number;
}

export interface IsolationRequest {
  policy: IsolationPolicy;
  /** The task workspace. It is writable for `workspace-write` and never for `read-only`. */
  cwd: string;
  /** Extra roots the run may write: its disposable home, native session directory, agent state. */
  writable?: string[];
  /** Roots re-allowed for reading after `protected` is denied (the workspace lives inside VicBot's home). */
  readable?: string[];
  /** Roots denied for reading even though the profile allows reads elsewhere: the operator's home, VicBot's own data. */
  protected?: string[];
  /**
   * `task` writes only inside `writable` and the task workspace. `host` writes anywhere on the
   * host account except VicBot's home and (for a read-only task) the workspace; it exists for
   * external CLIs that keep their own login and session state in the account's home directory.
   */
  writeScope?: "task" | "host";
  /**
   * `system` starts only the entry executable, the runtime that runs it and `/usr/bin/env`; a run
   * without a shell cannot launch a program it just wrote into its workspace. `all` is for
   * launcher CLIs that start their own agent binary.
   */
  exec?: "all" | "system";
  /** Model endpoints for `policy` network mode. */
  egress?: EgressEndpoint[];
}

export interface IsolationState {
  mode: IsolationMode;
  backend: IsolationBackend | null;
  /** What the operating system is enforcing for this child. */
  enforced: IsolationFact[];
  /** What the request asked for but this host is not enforcing. */
  notEnforced: IsolationFact[];
  /** Why anything in `notEnforced` is not enforced; null when the request is fully enforced. */
  reason: string | null;
  /** How the profile narrows the run (write scope, egress ports). */
  detail: string;
}

export interface Confinement {
  /** The command to start: the original command, or the sandbox wrapper followed by it. */
  command: string[];
  state: IsolationState;
}

/** A configuration value the operator asked for could not be honoured. Never falls back silently. */
export class IsolationUnavailableError extends Error {
  readonly code = "isolation_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "IsolationUnavailableError";
  }
}

const SEATBELT = "/usr/bin/sandbox-exec";
/** Profile operations every confined process needs: reading code and shared libraries, runtime services. */
const BASE_PROFILE = [
  "(deny default)",
  "(allow file-read*)",
  "(allow sysctl-read)",
  "(allow mach-lookup)",
  "(allow process-fork)",
  "(allow signal (target self))",
  "(allow signal (target children))",
  "(allow ipc-posix-shm)",
] as const;

// ---------------------------------------------------------------------------------------------
// Configuration

export interface IsolationConfig {
  mode: IsolationMode;
  network: IsolationNetworkMode;
  backend: "auto" | IsolationBackend | "none";
  problem: string | null;
}

const MODES: readonly IsolationMode[] = ["off", "auto", "require"];
const NETWORK_MODES: readonly IsolationNetworkMode[] = ["open", "policy"];

/**
 * The operator's isolation settings. An unknown value is a problem, not a preference: a security
 * setting that is mistyped must stop the run instead of quietly running unconfined.
 */
export function isolationConfig(env: NodeJS.ProcessEnv = process.env): IsolationConfig {
  const rawMode = (env.VICBOT_ISOLATION ?? "").trim().toLowerCase();
  const rawNetwork = (env.VICBOT_ISOLATION_NETWORK ?? "").trim().toLowerCase();
  const rawBackend = (env.VICBOT_ISOLATION_BACKEND ?? "").trim().toLowerCase();
  const mode = (rawMode || "auto") as IsolationMode;
  const network = (rawNetwork || "policy") as IsolationNetworkMode;
  const backend = (rawBackend || "auto") as IsolationConfig["backend"];
  const problems: string[] = [];
  if (!MODES.includes(mode)) problems.push(`VICBOT_ISOLATION must be off, auto or require; got "${rawMode}"`);
  if (!NETWORK_MODES.includes(network)) problems.push(`VICBOT_ISOLATION_NETWORK must be open or policy; got "${rawNetwork}"`);
  if (!["auto", "seatbelt", "bubblewrap", "none"].includes(backend)) problems.push(`VICBOT_ISOLATION_BACKEND must be auto, seatbelt, bubblewrap or none; got "${rawBackend}"`);
  return { mode, network, backend, problem: problems.length ? problems.join("; ") : null };
}

// ---------------------------------------------------------------------------------------------
// Backend probe

export interface BackendProbe {
  backend: IsolationBackend | null;
  available: boolean;
  detail: string;
  durationMs: number;
  /** Access classes the probe proved this backend can deny. */
  proven: IsolationFact[];
}

let cachedProbe: { key: string; probe: BackendProbe } | null = null;

/** Clears the cached probe. A daemon probes once per configuration; tests need a fresh run. */
export function resetIsolationProbe(): void {
  cachedProbe = null;
}

function runProbe(command: string[], timeout = 4000): { code: number; stderr: string } {
  try {
    const result = Bun.spawnSync(command, { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout, killSignal: "SIGKILL" });
    return { code: result.exitCode ?? -1, stderr: result.stderr ? new TextDecoder().decode(result.stderr).slice(-300) : "" };
  } catch (err) {
    return { code: -1, stderr: (err as Error).message };
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Proves the wrapper is present *and* that it denies what its profile denies. A sandbox binary that
 * exits 0 for everything would otherwise be reported as available while enforcing nothing.
 */
function probeSeatbelt(): BackendProbe {
  const started = performance.now();
  const verdict = (available: boolean, detail: string, proven: IsolationFact[] = []): BackendProbe => ({
    backend: available ? "seatbelt" : null,
    available,
    detail,
    durationMs: Math.round(performance.now() - started),
    proven: available ? proven : [],
  });
  if (!existsSync(SEATBELT)) return verdict(false, `${SEATBELT} is not installed`);
  let dir: string;
  try {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "vicbot-isolation-")));
  } catch {
    return verdict(false, "a temporary directory could not be created for the self-test");
  }
  try {
    const allowed = join(dir, "allowed");
    const denied = join(dir, "denied.txt");
    const written = join(allowed, "probe.txt");
    mkdirSync(allowed, { recursive: true });
    writeFileSync(denied, "before\n");
    // The same write must succeed outside the wrapper and fail inside it. Either failure alone is
    // inconclusive: a missing /bin/sh or a read-only host would look like enforcement too.
    const plain = runProbe(["/bin/sh", "-c", `printf x > ${shellQuote(denied)}`]);
    if (plain.code !== 0) return verdict(false, `the self-test command could not run unconfined: ${plain.stderr || `exit ${plain.code}`}`);
    writeFileSync(denied, "before\n");
    const profile = `(version 1)${BASE_PROFILE.join("")}(allow process-exec)(allow file-write* (subpath ${sbpl(allowed)}))`;
    const confined = runProbe([SEATBELT, "-p", profile, "/bin/sh", "-c", `printf x > ${shellQuote(denied)}`]);
    if (confined.code === 0) return verdict(false, "sandbox-exec allowed a write its profile denied (enforcement is not active)");
    const inner = runProbe([SEATBELT, "-p", profile, "/bin/sh", "-c", `printf x > ${shellQuote(written)}`]);
    if (inner.code !== 0) return verdict(false, `sandbox-exec denied a write inside the allowed root: ${inner.stderr || `exit ${inner.code}`}`);
    return verdict(true, "sandbox-exec denied a write outside its profile", ["filesystem-write"]);
  } catch (err) {
    return verdict(false, `the sandbox self-test could not run: ${(err as Error).message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function probeBubblewrap(): BackendProbe {
  const started = performance.now();
  const verdict = (available: boolean, detail: string, proven: IsolationFact[] = []): BackendProbe => ({
    backend: available ? "bubblewrap" : null,
    available,
    detail,
    durationMs: Math.round(performance.now() - started),
    proven: available ? proven : [],
  });
  const bwrap = Bun.which("bwrap") ?? (existsSync("/usr/bin/bwrap") ? "/usr/bin/bwrap" : null);
  if (!bwrap) return verdict(false, "bwrap (bubblewrap) is not installed");
  let dir: string;
  try {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "vicbot-isolation-")));
  } catch {
    return verdict(false, "a temporary directory could not be created for the self-test");
  }
  try {
    const target = join(dir, "denied.txt");
    writeFileSync(target, "before\n");
    const plain = runProbe(["/bin/sh", "-c", `printf x > ${shellQuote(target)}`]);
    if (plain.code !== 0) return verdict(false, `the self-test command could not run unconfined: ${plain.stderr || `exit ${plain.code}`}`);
    writeFileSync(target, "before\n");
    const base = [bwrap, "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
    const confined = runProbe([...base, "/bin/sh", "-c", `printf x > ${shellQuote(target)}`]);
    if (confined.code === 0) return verdict(false, "bwrap allowed a write its read-only bind should deny (enforcement is not active)");
    const proven: IsolationFact[] = ["filesystem-write"];
    const unshared = runProbe([...base, "--unshare-net", "/bin/true"]);
    if (unshared.code === 0) proven.push("network-inbound", "network-outbound");
    return verdict(true, unshared.code === 0 ? "bwrap denies writes outside its binds and can unshare the network" : "bwrap denies writes outside its binds; network namespaces are unavailable", proven);
  } catch (err) {
    return verdict(false, `the bubblewrap self-test could not run: ${(err as Error).message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The sandbox backend for this host. Cached: the probe runs once per process and configuration. */
export function probeIsolation(backend: IsolationConfig["backend"] = isolationConfig().backend, platform: NodeJS.Platform = process.platform): BackendProbe {
  const key = `${platform}:${backend}`;
  if (cachedProbe?.key === key) return cachedProbe.probe;
  let probe: BackendProbe;
  if (backend === "none") {
    probe = { backend: null, available: false, detail: "disabled by VICBOT_ISOLATION_BACKEND=none", durationMs: 0, proven: [] };
  } else if (platform === "darwin") {
    probe = backend === "bubblewrap" ? { backend: null, available: false, detail: "bubblewrap is a Linux backend", durationMs: 0, proven: [] } : probeSeatbelt();
  } else if (platform === "linux") {
    probe = backend === "seatbelt" ? { backend: null, available: false, detail: "sandbox-exec is a macOS backend", durationMs: 0, proven: [] } : probeBubblewrap();
  } else {
    probe = { backend: null, available: false, detail: `no OS sandbox backend for ${platform}`, durationMs: 0, proven: [] };
  }
  cachedProbe = { key, probe };
  return probe;
}

// ---------------------------------------------------------------------------------------------
// Requests

export interface IsolationExtras {
  writable?: string[];
  readable?: string[];
  protected?: string[];
  writeScope?: "task" | "host";
  exec?: "all" | "system";
  egress?: EgressEndpoint[];
}

/** The isolation a run requests, derived from its policy plus the paths its adapter owns. */
function isolationFor(spec: RunSpec, extra: IsolationExtras = {}): IsolationRequest {
  const tools = spec.policy.tools;
  return {
    policy: spec.policy,
    cwd: spec.cwd,
    writable: extra.writable ?? [],
    readable: extra.readable ?? [],
    protected: extra.protected ?? [],
    writeScope: extra.writeScope ?? "task",
    // A run with no shell has no reason to start a program; one with bash keeps exec so its shell works.
    exec: extra.exec ?? (tools === "edit" || tools === "all" ? "all" : "system"),
    egress: extra.egress,
  };
}

/**
 * The Pi SDK worker's boundary: VicBot's own home and the operator's home are unreadable except
 * for the paths this run owns. The worker gets a disposable HOME, so nothing it legitimately reads
 * lives in either place outside `writable`/`readable`. The `pi` CLI compatibility path is an
 * external binary and uses `externalIsolation` instead.
 */
export function piIsolation(spec: RunSpec, extra: IsolationExtras & { home?: string; agentDir?: string } = {}): IsolationRequest {
  // The worker is this build's own code: the install directory and its dependencies stay readable
  // even when they sit inside the operator's home. Bun also reads the dependency root's
  // package.json while resolving a package, so the root above node_modules is included.
  const modules = actual(join(ROOT, "node_modules"));
  const install = [ROOT, modules, modules ? dirname(modules) : null];
  const owned = [spec.cwd, spec.sessionDir, extra.home, extra.agentDir, ...install, ...(extra.readable ?? [])].filter((p): p is string => !!p);
  // The native session store and the disposable home are the worker's own files; the agent
  // directory (credentials) is readable but never writable by the run.
  const writable = [spec.sessionDir, extra.home, ...(extra.writable ?? [])].filter((p): p is string => !!p);
  return isolationFor(spec, {
    ...extra,
    writable,
    readable: owned,
    // `HOME` is included explicitly: a deployment or a test may point it somewhere other than the
    // account's passwd entry, and both spellings then name a home the run must not read.
    protected: unique([homedir(), process.env.HOME, HOME, ...(extra.protected ?? [])]),
  });
}

/**
 * An external agent CLI keeps its own login and session state in the account's home, so only
 * VicBot's own data is closed to it; it is still bound by the policy's workspace and network rules.
 */
export function externalIsolation(spec: RunSpec, extra: IsolationExtras = {}): IsolationRequest {
  return isolationFor(spec, {
    ...extra,
    writeScope: spec.policy.confinedRole ? 'task' : 'host',
    exec: "all",
    protected: unique([HOME, ...(spec.policy.confinedRole ? [homedir(), process.env.HOME] : []), ...(extra.protected ?? [])]),
    egress: extra.egress ?? externalEgress(),
  });
}

/**
 * A launcher CLI calls its own provider, and the host does not know that endpoint. HTTPS plus any
 * declared local model port keeps the common cases working without opening every port.
 */
export function externalEgress(env: NodeJS.ProcessEnv = process.env): EgressEndpoint[] {
  return [...modelEgress({ env }).endpoints, { host: "*", port: 443 }];
}

function requestedFacts(request: IsolationRequest, config: IsolationConfig): IsolationFact[] {
  const facts: IsolationFact[] = ["filesystem-write", "network-inbound"];
  if ((request.protected ?? []).length) facts.push("filesystem-read");
  // A policy that withholds network asks for egress control whether or not the host is configured
  // to apply it; reporting the gap is what keeps `open` from looking confined.
  if (config.network === "policy" || request.policy.network === false) facts.push("network-outbound");
  if ((request.exec ?? "all") === "system") facts.push("subprocess-exec");
  return facts;
}

/**
 * The command to start, wrapped when this host can enforce the run's boundary.
 *
 * `require` throws instead of starting an unconfined worker; `auto` starts it and reports the
 * state so the caller can record what the run did not get.
 */
export function confine(cmd: string[], request: IsolationRequest, opts: { env?: NodeJS.ProcessEnv } = {}): Confinement {
  const config = isolationConfig();
  const requested = requestedFacts(request, config);
  if(request.policy.confinedRole){
    const workspace=actual(request.cwd)??resolve(request.cwd);
    const home=actual(HOME)??resolve(HOME);
    const work=actual(WORK_DIR)??resolve(WORK_DIR);
    const inside=(path:string,root:string)=>{
      const rel=relativePath(root,path);
      return rel!=='..' && !rel.startsWith('..'+pathSeparator) && !absolutePath(rel);
    };
    if(inside(home,workspace)||(inside(workspace,home)&&!inside(workspace,work))) throw new IsolationUnavailableError('workspace overlaps protected VicBot data');
    if(request.policy.sandbox==='danger-full-access') throw new IsolationUnavailableError('role cannot bypass filesystem isolation');
    if (config.network==='open' && !request.policy.network) throw new IsolationUnavailableError('role requires network isolation');
    if(config.mode==='off'||!probeIsolation(config.backend).available) throw new IsolationUnavailableError('role requires filesystem isolation');
  }
  if (config.problem) throw new IsolationUnavailableError(config.problem);
  const unconfined = (reason: string): Confinement => ({
    command: cmd,
    state: { mode: config.mode, backend: null, enforced: [], notEnforced: requested, reason, detail: "" },
  });
  if (config.mode === "off") return unconfined("VICBOT_ISOLATION=off");
  // A danger-full-access grant is the task policy asking for no confinement; wrapping it would
  // make the grant a lie and break the tools it exists for. Under `require` it is refused instead:
  // the operator asked that no worker run without the sandbox.
  if (request.policy.sandbox === "danger-full-access") {
    if (config.mode === "require") {
      throw new IsolationUnavailableError("task isolation is required (VICBOT_ISOLATION=require) but the task policy grants danger-full-access, which cannot be confined; the run was not started");
    }
    return unconfined("the task policy grants danger-full-access");
  }
  const probe = probeIsolation(config.backend);
  if (!probe.available) {
    const reason = `${probe.backend ?? process.platform}: ${probe.detail}`;
    if (config.mode === "require") throw new IsolationUnavailableError(`task isolation is required (VICBOT_ISOLATION=require) but ${reason}; the run was not started`);
    return unconfined(reason);
  }
  const plan = planFor(cmd, request, config, probe, opts.env ?? process.env);
  const enforced = requested.filter((fact) => plan.enforced.includes(fact));
  const notEnforced = requested.filter((fact) => !plan.enforced.includes(fact));
  if (request.policy.confinedRole && notEnforced.length) throw new IsolationUnavailableError(`role isolation unavailable for ${notEnforced.join(', ')}`);
  if (notEnforced.length && config.mode === "require") {
    throw new IsolationUnavailableError(`task isolation is required (VICBOT_ISOLATION=require) but ${probe.backend} cannot enforce ${notEnforced.join(", ")} for this run; the run was not started`);
  }
  return {
    command: plan.command,
    state: {
      mode: config.mode,
      backend: probe.backend,
      enforced,
      notEnforced,
      reason: notEnforced.length ? explainGap(notEnforced, config) : null,
      detail: plan.detail,
    },
  };
}

function explainGap(gaps: IsolationFact[], config: IsolationConfig): string {
  const parts: string[] = [];
  if (gaps.includes("network-outbound") && config.network === "open") parts.push("VICBOT_ISOLATION_NETWORK=open leaves outbound sockets unconfined because the worker's model channel uses them");
  if (gaps.includes("network-inbound")) parts.push("the backend cannot deny listeners without also denying outbound traffic");
  if (gaps.includes("subprocess-exec")) parts.push("the backend cannot restrict which programs may be started");
  if (gaps.includes("filesystem-read")) parts.push("no protected roots were requested for this run");
  return parts.join("; ") || "the backend cannot enforce the requested boundary";
}

/** Records an unconfined start once per reason, so a daemon does not repeat the same warning per run. */
const loggedGaps = new Set<string>();
export function noteIsolationGap(state: IsolationState): void {
  if (state.backend || !state.reason || state.reason === "VICBOT_ISOLATION=off") return;
  if (loggedGaps.has(state.reason)) return;
  loggedGaps.add(state.reason);
  logEvent("warn", "harness.isolation", { status: "unconfined", reason: state.reason.slice(0, 300) });
}

// ---------------------------------------------------------------------------------------------
// Profiles

function sbpl(path: string): string {
  // Control characters have no place in a rule and would break the profile's syntax.
  return `"${path.replace(/[\u0000-\u001f]/g, "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Resolves a path through symlinks when it exists; the sandbox matches the file the kernel sees. */
function actual(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return existsSync(path) ? resolve(path) : null;
  }
}

/** Deduplicates paths after resolving them the way the kernel will, so a `/var` -> `/private/var` symlink does not defeat a rule. */
function unique(paths: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    if (!path) continue;
    const value = resolve(path);
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * Every spelling a sandbox rule needs: the path as given (a root that does not exist yet must still
 * be allowed once it does) and its canonical path (the kernel resolves `/var` to `/private/var`).
 */
function canonical(paths: (string | null | undefined)[]): string[] {
  const out: (string | null | undefined)[] = [];
  for (const path of paths) {
    if (!path) continue;
    out.push(resolve(path), actual(path));
  }
  return unique(out);
}

/** The interpreter a script entry asks the kernel for (`#!`), so a wrapper installed as a script still starts. */
function shebangLiterals(entry: string, env: NodeJS.ProcessEnv): string[] {
  try {
    const fd = openSync(entry, "r");
    try {
      const buffer = Buffer.alloc(256);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      const line = buffer.subarray(0, read).toString("utf8").split("\n")[0] ?? "";
      if (!line.startsWith("#!")) return [];
      const parts = line.slice(2).trim().split(/\s+/).filter(Boolean);
      const interpreter = parts[0] ?? "";
      const out: string[] = [interpreter];
      if (/(?:^|\/)env$/.test(interpreter)) {
        const target = parts.slice(1).find((part) => !part.startsWith("-"));
        const found = target ? (env.PATH ?? "").split(":").map((dir) => join(dir, target)).find((file) => existsSync(file)) : undefined;
        if (found) out.push(found);
      }
      return out.flatMap((path) => [path, actual(path) ?? path]).filter((path) => path && existsSync(path));
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** Executable paths a `system` run may start: its own entry, the entry's interpreter, the runtime and `/usr/bin/env`. */
function execLiterals(cmd: string[], env: NodeJS.ProcessEnv): string[] {
  const entry = cmd[0] ?? "";
  const pathVar = env.PATH ?? process.env.PATH ?? "";
  const resolved = entry.includes("/") ? entry : (pathVar.split(":").map((dir) => join(dir, entry)).find((file) => existsSync(file)) ?? "");
  const candidates = [
    resolved,
    resolved ? (actual(resolved) ?? resolved) : "",
    ...(resolved ? shebangLiterals(resolved, env) : []),
    process.execPath,
    actual(process.execPath) ?? process.execPath,
    "/usr/bin/env",
  ];
  return unique(candidates.filter((p) => p && existsSync(p)));
}

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|py|sh|rb|pl|lua|php)$/i;

/**
 * A command's own script (a plugin's `main.ts`, the SDK worker's `pi-worker.ts`) must stay readable
 * even when it is installed under a protected root. Only source files count: an absolute path that
 * happens to be an argument (a task folder, a data file) must not widen the read rule.
 */
function entryReadRoots(cmd: string[]): string[] {
  const roots: string[] = [];
  for (const token of cmd) {
    if (!isAbsolute(token) || !SOURCE_FILE.test(token)) continue;
    const real = actual(token);
    if (real) roots.push(dirname(real));
    roots.push(dirname(token));
  }
  return unique(roots);
}

interface Egress {
  filters: string[];
  detail: string;
}

/** `policy` network mode with a withheld grant: only the model channel's ports stay reachable. */
function egressAllowlist(request: IsolationRequest): Egress {
  const endpoints = request.egress ?? [];
  const filters: string[] = [];
  const remote = new Set<number>();
  const loopback = new Set<number>();
  for (const endpoint of endpoints) {
    const port = endpoint.port;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (/^(?:localhost|127\.0\.0\.1|::1|\[::1\])$/.test(endpoint.host)) loopback.add(port);
    else remote.add(port);
  }
  for (const port of remote) filters.push(`(remote ip "*:${port}")`);
  for (const port of loopback) filters.push(`(remote ip "localhost:${port}")`);
  if (!filters.length) return { filters: [`(remote ip "*:443")`], detail: "outbound limited to port 443 (no model endpoint was declared)" };
  const parts: string[] = [];
  if (remote.size) parts.push(`ports ${[...remote].sort((a, b) => a - b).join(", ")}`);
  if (loopback.size) parts.push(`loopback ${[...loopback].sort((a, b) => a - b).join(", ")}`);
  return { filters, detail: `outbound limited to ${parts.join(" and ")}` };
}

interface Plan {
  command: string[];
  enforced: IsolationFact[];
  detail: string;
}

function planFor(cmd: string[], request: IsolationRequest, config: IsolationConfig, probe: BackendProbe, env: NodeJS.ProcessEnv): Plan {
  return probe.backend === "bubblewrap" ? bwrapPlan(cmd, request, config, probe) : seatbeltPlan(cmd, request, config, env);
}

function seatbeltPlan(cmd: string[], request: IsolationRequest, config: IsolationConfig, env: NodeJS.ProcessEnv): Plan {
  const policy = request.policy;
  const workspace = actual(request.cwd) ?? resolve(request.cwd);
  // The verdict/protocol directory is the run's own, not the person's data: even a read-only run
  // files its verdict there, and the host reads it after the run.
  const protocol = canonical([join(workspace, ".vicbot")]);
  const writable = canonical(request.writable ?? []);
  const scope = request.writeScope ?? "task";
  const protectedRoots = canonical(request.protected ?? []);
  const readable = canonical([...(request.readable ?? []), ...writable, ...entryReadRoots(cmd), workspace, dirname(actual(process.execPath) ?? process.execPath)]);
  const lines: string[] = ["(version 1)", ...BASE_PROFILE];
  const enforced: IsolationFact[] = ["filesystem-write"];
  const detail: string[] = [];

  // Reads: everything, minus the roots the host keeps private, plus the roots this run owns.
  if (protectedRoots.length) {
    lines.push(`(deny file-read* ${protectedRoots.map((p) => `(subpath ${sbpl(p)})`).join(" ")})`);
    if (readable.length) lines.push(`(allow file-read* ${readable.map((p) => `(subpath ${sbpl(p)})`).join(" ")})`);
    enforced.push("filesystem-read");
    detail.push(`reads denied under ${protectedRoots.join(", ")}`);
  }

  // Writes: a task scope is an allowlist; a host scope is the account minus VicBot's data, which
  // is what an external CLI needs to keep its own login and session files.
  lines.push(`(allow file-write* (subpath ${sbpl("/dev")}))`);
  if (scope === "host") {
    lines.push("(allow file-write*)");
    for (const root of protectedRoots) lines.push(`(deny file-write* (subpath ${sbpl(root)}))`);
    if (policy.sandbox === "read-only") lines.push(`(deny file-write* (subpath ${sbpl(workspace)}))`);
    else lines.push(`(allow file-write* (subpath ${sbpl(workspace)}))`);
    // A root the adapter granted (the native session store) is re-allowed even when it sits inside
    // VicBot's home, and so is the run's own verdict directory.
    const granted = unique([...writable, ...protocol]);
    if (granted.length) lines.push(`(allow file-write* ${granted.map((p) => `(subpath ${sbpl(p)})`).join(" ")})`);
    detail.push(policy.sandbox === "read-only" ? "host writes except VicBot data and the workspace" : "host writes except VicBot data");
  } else {
    const taskWrites = unique([...writable, ...(policy.sandbox === "read-only" ? [] : [workspace]), ...protocol]);
    if (taskWrites.length) lines.push(`(allow file-write* ${taskWrites.map((p) => `(subpath ${sbpl(p)})`).join(" ")})`);
    detail.push(policy.sandbox === "read-only" ? "no workspace writes (read-only), except the run's verdict directory" : "writes confined to the workspace and the run's own directories");
  }

  // Programs.
  if ((request.exec ?? "all") === "system") {
    const literals = execLiterals(cmd, env);
    lines.push(`(allow process-exec ${literals.map((p) => `(literal ${sbpl(p)})`).join(" ")})`);
    enforced.push("subprocess-exec");
    detail.push("may start only its own entry and runtime");
  } else {
    lines.push("(allow process-exec)");
  }

  // Network.
  lines.push("(deny network-inbound)");
  enforced.push("network-inbound");
  if (config.network === "open") {
    lines.push("(allow network-outbound)");
    detail.push("outbound network is open (VICBOT_ISOLATION_NETWORK=open)");
  } else if (policy.network) {
    lines.push("(allow network-outbound)");
    enforced.push("network-outbound");
    detail.push("the policy grants network");
  } else {
    const egress = egressAllowlist(request);
    lines.push("(deny network-outbound)", `(allow network-outbound ${egress.filters.join(" ")})`);
    enforced.push("network-outbound");
    detail.push(egress.detail);
  }

  return { command: [SEATBELT, "-p", `${lines.join("\n")}\n`, ...cmd], enforced, detail: detail.join("; ") };
}

function bwrapPlan(cmd: string[], request: IsolationRequest, config: IsolationConfig, probe: BackendProbe): Plan {
  const bwrap = Bun.which("bwrap") ?? "/usr/bin/bwrap";
  const policy = request.policy;
  const workspace = actual(request.cwd) ?? resolve(request.cwd);
  const protocol = canonical([join(workspace, ".vicbot")]).filter((path) => existsSync(path));
  const writable = canonical(request.writable ?? []);
  const protectedRoots = canonical(request.protected ?? []);
  const scope = request.writeScope ?? "task";
  const readOnly = policy.sandbox === "read-only";
  const enforced: IsolationFact[] = ["filesystem-write"];
  const detail: string[] = [];
  const args = [bwrap, "--die-with-parent", "--new-session"];

  if (scope === "host") {
    // The account stays as it is; VicBot's data is mounted read-only over it.
    args.push("--bind", "/", "/");
    for (const root of protectedRoots) args.push("--ro-bind", root, root);
    if (!readOnly) args.push("--bind", workspace, workspace);
    for (const root of unique([...writable, ...protocol])) args.push("--bind", root, root);
    if (protectedRoots.length) enforced.push("filesystem-read");
    detail.push(readOnly ? "host writes except VicBot data and the workspace" : "host writes except VicBot data");
  } else {
    args.push("--ro-bind", "/", "/");
    for (const root of protectedRoots) args.push("--tmpfs", root);
    for (const root of unique([...writable, ...(readOnly ? [] : [workspace]), ...protocol])) args.push("--bind", root, root);
    if (protectedRoots.length) {
      enforced.push("filesystem-read");
      detail.push(`reads denied under ${protectedRoots.join(", ")}`);
    }
    detail.push(readOnly ? "no workspace writes (read-only)" : "writes confined to the workspace and the run's own directories");
    // The run's own files inside a hidden root (its session and agent directories) are mounted back.
    for (const root of unique([...(request.readable ?? []), ...entryReadRoots(cmd)])) args.push("--ro-bind", root, root);
  }
  args.push("--dev", "/dev", "--proc", "/proc", "--chdir", workspace);

  // bwrap cannot filter by port or program: the network is either shared with the host or it is
  // not, and any executable the mounts expose can be started.
  if (config.network === "policy" && !policy.network && probe.proven.includes("network-outbound")) {
    args.push("--unshare-net");
    enforced.push("network-inbound", "network-outbound");
    detail.push("network namespace unshared with the host");
  } else if (config.network === "policy" && !policy.network) {
    detail.push("network could not be unshared on this host");
  } else {
    detail.push("outbound network is shared with the host");
  }
  args.push("--", ...cmd);
  return { command: args, enforced, detail: detail.join("; ") };
}

// ---------------------------------------------------------------------------------------------
// Diagnostics

export interface IsolationReport {
  platform: string;
  arch: string;
  config: IsolationConfig;
  backend: IsolationBackend | null;
  available: boolean;
  detail: string;
  durationMs: number;
  /** The boundary a run with each policy gets on this host. */
  policies: { sandbox: HarnessPolicy["sandbox"]; enforced: IsolationFact[]; notEnforced: IsolationFact[] }[];
  modelEgress: { endpoints: EgressEndpoint[]; source: string | null };
}

/** What the host would enforce for sample runs, without starting anything. */
export function isolationReport(opts: { agentDir?: string | null; env?: NodeJS.ProcessEnv } = {}): IsolationReport {
  const env = opts.env ?? process.env;
  const config = isolationConfig(env);
  const probe = probeIsolation(config.backend);
  const policies: IsolationReport["policies"] = [];
  const egress = modelEgress({ agentDir: opts.agentDir, env });
  for (const sandbox of ["read-only", "workspace-write", "danger-full-access"] as const) {
    const request: IsolationRequest = { policy: { sandbox, network: sandbox !== "read-only", tools: sandbox === "read-only" ? "read" : "edit" }, cwd: HOME, protected: [HOME], exec: "system", egress: egress.endpoints };
    const requested = requestedFacts(request, config);
    const enforced = sandbox === "danger-full-access" || !probe.available ? [] : planFor([process.execPath], request, config, probe, env).enforced;
    policies.push({ sandbox, enforced: requested.filter((fact) => enforced.includes(fact)), notEnforced: requested.filter((fact) => !enforced.includes(fact)) });
  }
  return {
    platform: process.platform,
    arch: process.arch,
    config,
    backend: probe.backend,
    available: probe.available,
    detail: probe.detail,
    durationMs: probe.durationMs,
    policies,
    modelEgress: egress,
  };
}

/**
 * The model endpoints a worker must still reach when its policy withholds network: the provider
 * base URLs in the Pi agent directory's `models.json` plus any `*_BASE_URL`-style variable in the
 * child environment. Seatbelt cannot filter by host name, so the profile keeps these ports and
 * nothing else; `443` is the fallback for a hosted provider that is configured only inside Pi's
 * own registry.
 */
export function modelEgress(opts: { agentDir?: string | null; env?: NodeJS.ProcessEnv } = {}): { endpoints: EgressEndpoint[]; source: string | null } {
  const env = opts.env ?? process.env;
  const endpoints: EgressEndpoint[] = [];
  const sources: string[] = [];
  const add = (raw: unknown, source: string): void => {
    if (typeof raw !== "string" || !/^https?:\/\//i.test(raw.trim())) return;
    try {
      const url = new URL(raw.trim());
      const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
      if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
      const host = /^(?:localhost|127\.0\.0\.1|::1|\[::1\])$/.test(url.hostname) ? "localhost" : url.hostname;
      if (!endpoints.some((e) => e.host === host && e.port === port)) endpoints.push({ host, port });
      if (!sources.includes(source)) sources.push(source);
    } catch {}
  };
  const dir = opts.agentDir?.trim();
  if (dir) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")) as unknown;
      const walk = (value: unknown, depth: number): void => {
        if (depth > 6 || !value || typeof value !== "object") return;
        if (Array.isArray(value)) {
          for (const item of value) walk(item, depth + 1);
          return;
        }
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          if (/base_?url$/i.test(key)) add(child, join(dir, "models.json"));
          else walk(child, depth + 1);
        }
      };
      walk(raw, 0);
    } catch {}
  }
  for (const [key, value] of Object.entries(env)) {
    if (/(?:^|_)(?:BASE_URL|BASEURL|ENDPOINT)$/i.test(key)) add(value, key);
  }
  return { endpoints, source: sources.length ? sources.join(", ") : null };
}

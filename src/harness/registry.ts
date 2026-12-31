import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { COMPILED, HARNESS_DIR, ROOT, USER_HARNESS_DIR } from "../config";
import { killTree, spawnTree } from "../daemon/children";
import { harnessHealth, resetHarnessHealth } from "./health";
import { parseManifest } from "./manifest";
import * as localChat from './local-chat';
import * as nullHarness from "./null";
import * as omp from "./omp";
import * as openaiCompatible from "./openai-compatible";
import { piWebEntry } from '../pi-ecosystem';
import * as pi from "./pi";
import { BUILTIN_MANIFESTS } from "./builtin";
import { readManifestFile } from "./read";
import { approve, fingerprint, isDisabled, readHarnessState } from "./state";
import * as stdio from "./stdio";
import type { Adapter, Manifest } from "./types";

/** These adapters are usable only when VICBOT_HARNESSES names them; their environment is the opt-in. */
const OPT_IN_HARNESSES = new Set(["local-chat", "openai-compatible"]);

const MODULES: Record<string, (m: Manifest) => Adapter> = {
  pi: pi.create,
  omp: omp.create,
  "local-chat": localChat.create,
  "openai-compatible": openaiCompatible.create,
  null: nullHarness.create,
};

export interface Installed {
  manifest: Manifest;
  adapter: Adapter;
  available: boolean;
  version: string | null;
  problem: string | null;
  /** The manifest file it was loaded from; absent for adapters installed directly by tests. */
  source?: string;
  /** What the plugin was when it was probed; see `fingerprint` in ./state. */
  fingerprint?: string;
}

let installed: Installed[] = [];

function wanted(): Set<string> | null {
  const only = process.env.VICBOT_HARNESSES;
  return only ? new Set(only.split(",").map((s) => s.trim()).filter(Boolean)) : null;
}

/**
 * Where manifests are read from, in order: the first-party directory, then the per-user plugin
 * directory (~/.vicbot/harness). VICBOT_HARNESS_DIR moves the first-party directory.
 */
export function harnessDirs(): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [HARNESS_DIR, USER_HARNESS_DIR]) {
    let key = resolve(dir);
    try {
      key = realpathSync(dir);
    } catch {
      // Not created yet; the lexical path is the best identity available.
    }
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

/** A conservative relative-path shape; code snippets, URLs and regexes contain characters this rejects. */
const RELATIVE_PATH = /^[A-Za-z0-9._@+-]+(?:[/\\][A-Za-z0-9._@+-]+)+$/;

/** True for a command token that names a file rather than a PATH binary or a flag. */
export function isPathToken(token: string): boolean {
  if (token.startsWith("-")) return false;
  if (token.startsWith("./") || token.startsWith("../") || token.startsWith(".\\") || token.startsWith("..\\")) return true;
  return RELATIVE_PATH.test(token);
}

/** Physical identity of two directories; a symlink or case alias is the same directory. */
function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/**
 * True when a directory is the checkout's own manifest directory. If the user directory is a
 * symlink to the checkout, the physical directory is still first-party; only an explicit
 * VICBOT_HARNESS_DIR that points at the user directory makes it user content.
 */
function firstPartyDir(dir: string): boolean {
  if (!sameDir(dir, HARNESS_DIR)) return false;
  if (!sameDir(HARNESS_DIR, USER_HARNESS_DIR)) return true;
  // The same physical directory: it is first-party when the first-party path is the checkout's
  // own directory, even if the user path is a symlink to it. An override naming the user path
  // (directly or through another symlink) is user content.
  return resolve(HARNESS_DIR) === resolve(join(ROOT, "harness"));
}

/** First-party ids, including stdio manifests shipped in the first-party directory. */
export function builtInIds(): string[] {
  const ids = new Set(Object.keys(MODULES));
  if (firstPartyDir(HARNESS_DIR)) {
    if (COMPILED) {
      for (const file of BUILTIN_MANIFESTS) {
        try {
          ids.add(parseManifest(JSON.parse(file.text)).id);
        } catch {
          // The loader reports a broken bundled manifest; the id list simply omits it.
        }
      }
    }
    if (existsSync(HARNESS_DIR)) {
      for (const file of manifestFiles(HARNESS_DIR)) {
        try {
          ids.add(parseManifest(JSON.parse(readManifestFile(file.path))).id);
        } catch {
          // A broken first-party manifest is skipped by the loader too.
        }
      }
    }
  }
  return [...ids];
}

/** A relative command token ("scripts/agent.sh", ".\\main.ts") is resolved against the manifest's directory. */
export function resolveEntry(manifest: Manifest, dir: string): Manifest {
  const cmd = manifest.entry.cmd.map((token) => (isPathToken(token) && !isAbsolute(token) ? resolve(dir, token) : token));
  return { ...manifest, entry: { ...manifest.entry, cmd } };
}

function binary(first: string): string | null {
  if (first.includes("/") || first.includes("\\")) return existsSync(first) ? first : null;
  return Bun.which(first);
}

/** Probe output beyond this is not a version line; stop reading and release the pipe. */
const MAX_PROBE_OUTPUT = 64 * 1024;

/**
 * Reads a stream to EOF or gives up after `ms`. On timeout or overflow the reader is cancelled, so
 * a descendant that inherited the pipe cannot keep the process alive or grow memory after we stop.
 */
async function readWithin(stream: ReadableStream<Uint8Array>, ms: number): Promise<{ text: string; timedOut: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  const read = (async (): Promise<"done" | "overflow"> => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return "done";
        text += decoder.decode(chunk.value, { stream: true });
        if (text.length >= MAX_PROBE_OUTPUT) return "overflow";
      }
    } catch {
      return "done";
    }
  })();
  const outcome = await Promise.race([read, timeout]);
  if (timer) clearTimeout(timer);
  if (outcome !== "done") {
    try {
      await reader.cancel();
    } catch {}
  }
  return { text, timedOut: outcome === "timeout" };
}

/** Waits for an exit code, or returns null after `ms`; the timer is cleared when the child exits. */
function exitWithin(child: { exited: Promise<number> }, ms: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    child.exited.then((code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** Timeouts for one probe. The defaults bound a hostile or broken command; tests shorten them. */
// These optional CLIs carry their own shell and filesystem tools even in read-only mode.
// Their protocol fixtures remain usable in isolation, but production must never spawn them.
export function nativeToolConflict(m: Pick<Manifest,'id'|'entry'>) {
  return ['codex','deepseek'].includes(m.id) || (m.entry.kind==='in-process' && ['codex','deepseek'].includes(m.entry.module))
    ? 'This CLI cannot disable native tools. Use the Pi SDK Code Mode adapter.' : null;
}

export interface ProbeTiming {
  /** SIGKILL the child after this many milliseconds. */
  killMs?: number;
  /** Stop waiting for stdout to close after this many milliseconds. */
  readMs?: number;
  /** Stop waiting for the exit code after this many milliseconds. */
  exitMs?: number;
}

export async function probe(m: Manifest, timing: ProbeTiming = {}): Promise<{ available: boolean; version: string | null; problem: string | null }> {
  // Pi is the bundled SDK runtime, not an external command. The CLI path still probes `pi` when a
  // deployment explicitly opts into it.
  if (m.entry.kind === "in-process" && m.entry.module === "pi" && pi.piDriver() === "sdk") return pi.piSdkProbe();
  if (m.entry.kind === 'in-process' && m.entry.module === 'local-chat') {
    const config = localChat.settings();
    return {available: !!config, version:config?.model ?? null, problem:config ? null : 'Set a local inference port and model'};
  }
  if (m.entry.kind === "in-process" && m.entry.module === "openai-compatible") {
    const config = openaiCompatible.settings();
    return { available: !!config, version: config?.model ?? null, problem: config ? null : "Set VICBOT_MODEL_BASE_URL, VICBOT_MODEL_TOKEN and VICBOT_MODEL_NAME" };
  }
  if (m.entry.kind === "in-process" && m.entry.module === "null") return { available: true, version: "null", problem: null };
  try {
    const bin = binary(m.entry.cmd[0]!);
    if (!bin) return { available: false, version: null, problem: `${m.entry.cmd[0]} not found on PATH` };
    const child = spawnTree([bin, ...m.entry.cmd.slice(1), ...m.probe], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    // A probe is arbitrary third-party code: SIGKILL on timeout, never wait on stdout forever (a
    // grandchild can hold the pipe open), and never leave a child running after we give up.
    const kill = (): void => {
      try {
        killTree(child, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(kill, timing.killMs ?? 8000);
    const out = await readWithin(child.stdout, timing.readMs ?? 9000);
    const code = await exitWithin(child, timing.exitMs ?? 1500);
    clearTimeout(timer);
    if (code === null) {
      kill();
      await exitWithin(child, 1000);
      return { available: false, version: null, problem: "probe did not exit" };
    }
    if (out.timedOut) {
      kill();
      await exitWithin(child, 1000);
      return { available: false, version: null, problem: "probe did not close its output" };
    }
    const version = out.text.trim().split("\n")[0]?.slice(0, 80) ?? null;
    return code === 0 ? { available: true, version, problem: null } : { available: false, version, problem: `probe exited ${code}` };
  } catch (err) {
    return { available: false, version: null, problem: (err as Error).message };
  }
}

interface ManifestFile {
  path: string;
  /** Present for a manifest embedded in a compiled executable. */
  text?: string;
  /** The directory relative commands resolve against; embedded manifests use the virtual root. */
  base?: string;
}

/** Top-level *.json manifests plus <name>/harness.json folders, the documented plugin layout. */
function manifestFiles(dir: string): ManifestFile[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    console.warn(`skipping harness directory ${dir}: ${(err as Error).message}`);
    return [];
  }
  const files: ManifestFile[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    // Dot-prefixed entries are ours: .removed (archived plugins), .install-*/.backup-* (staging).
    // No manifest id can start with a dot, so nothing legitimate is hidden.
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const stat = statSync(full);
        isDir = stat.isDirectory();
        isFile = stat.isFile();
      } catch {}
    }
    if (isDir) {
      const nested = join(full, "harness.json");
      try {
        // A FIFO or device named harness.json must not reach an open() that can block.
        if (statSync(nested).isFile()) files.push({ path: nested });
      } catch {}
    } else if (isFile && entry.name.endsWith(".json")) {
      files.push({ path: full });
    }
  }
  return files;
}

/** A user plugin on disk that the person has not allowed in its current form. */
export interface PendingPlugin {
  id: string;
  name: string;
  path: string;
  fingerprint: string;
  command: string;
  /** True when an earlier form of this file was allowed. */
  changed: boolean;
}

let fixtureRegistry=false;
/** In-process injection for the isolated adapter lifecycle tests only. */
export function enableFixtureRegistry() {
  if(COMPILED || process.env.VICBOT_SEMANTIC_FIXTURE!=='1') throw Error('Test fixture unavailable');
  fixtureRegistry=true;
}
export interface BuildOptions {
  /** Product startup and reload only admit the bundled Pi adapter. */
  product?: boolean;
  /** Load a user plugin only if its current fingerprint was approved; the rest go to `pending`. */
  approvedOnly?: boolean;
  /** Unchanged plugins keep their adapter and probe result instead of being probed again. */
  reuse?: Installed[];
  /** Filled with user plugins skipped by `approvedOnly`. */
  pending?: PendingPlugin[];
}

/** Scans harness directories, validates each manifest and probes its command. First id wins. */
export async function buildHarnesses(dirs: string[], opts: BuildOptions = {}): Promise<Installed[]> {
  const only = wanted();
  const state = readHarnessState();
  const found: Installed[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const firstParty = firstPartyDir(dir);
    const files = existsSync(dir) ? manifestFiles(dir) : [];
    // A compiled executable has no checkout manifest directory. Its built-ins are bundled text and
    // still pass the same parser and probe as files. User plugins remain ordinary files on disk.
    const sources: ManifestFile[] = firstParty && COMPILED
      ? [...files, ...BUILTIN_MANIFESTS.map((m) => ({ path: join(dir, m.name), text: m.text, base: dir }))]
      : files;
    for (const file of sources) {
      let manifest: Manifest;
      let raw: string;
      try {
        raw = file.text ?? readManifestFile(file.path);
        manifest = resolveEntry(parseManifest(JSON.parse(raw)), file.base ?? dirname(file.path));
        if (manifest.id==='pi' && manifest.entry.kind==='in-process' && manifest.entry.module==='pi') {
          manifest.capabilities.web = pi.piDriver()==='sdk' && !!piWebEntry();
        }
      } catch (err) {
        console.warn(`skipping ${file.path}: ${(err as Error).message}`);
        continue;
      }
      if (opts.product && !fixtureRegistry) {
        const bundledPi = firstParty && manifest.id === 'pi' && manifest.entry.kind === 'in-process' && manifest.entry.module === 'pi';
        const testing = firstParty && process.env.VICBOT_SEMANTIC_FIXTURE === '1';
        const fixture = testing && manifest.test && manifest.id === 'null' && only?.has('null');
        if (!bundledPi && !fixture) continue;
      }
      if (OPT_IN_HARNESSES.has(manifest.id) && !only?.has(manifest.id)) continue;
      if (only ? !only.has(manifest.id) : manifest.test) continue;
      if (isDisabled(manifest.id, state)) continue;
      if (!firstParty && manifest.entry.kind === "in-process") {
        console.warn(`skipping ${file.path}: in-process harnesses are first-party only; third-party harnesses must use a stdio entry`);
        continue;
      }
      let make: ((m: Manifest) => Adapter) | undefined;
      if (manifest.entry.kind === "stdio") make = stdio.create;
      else if (Object.hasOwn(MODULES, manifest.entry.module)) make = MODULES[manifest.entry.module];
      if (!make) {
        console.warn(`skipping ${file.path}: unknown in-process module ${manifest.entry.kind === "in-process" ? manifest.entry.module : ""} (third-party harnesses must use an stdio entry)`);
        continue;
      }
      if (seen.has(manifest.id)) {
        console.warn(`skipping ${file.path}: harness id ${manifest.id} is already loaded from an earlier directory`);
        continue;
      }
      const print = fingerprint(raw, manifest);
      if (!firstParty && opts.approvedOnly && state.approved[file.path] !== print) {
        opts.pending?.push({
          id: manifest.id,
          name: manifest.name,
          path: file.path,
          fingerprint: print,
          command: manifest.entry.kind === "stdio" ? manifest.entry.cmd.join(" ") : manifest.entry.module,
          changed: file.path in state.approved,
        });
        continue;
      }
      seen.add(manifest.id);
      const same = opts.reuse?.find((h) => h.manifest.id === manifest.id && h.source === file.path && h.fingerprint === print);
      if (same) {
        found.push(same);
        continue;
      }
      // A probe must never reject the whole scan: a bad command becomes an unavailable harness.
      let status: { available: boolean; version: string | null; problem: string | null };
      try {
        const conflict=nativeToolConflict(manifest);
        status = conflict ? {available:false,version:null,problem:conflict} : await probe(manifest);
      } catch (err) {
        status = { available: false, version: null, problem: (err as Error).message };
      }
      found.push({ manifest, adapter: make(manifest), ...status, source: file.path, fingerprint: print });
    }
  }
  return found.sort((a, b) => a.manifest.rank - b.manifest.rank);
}

/**
 * Builds a replacement registry before publishing it. Running tasks hold their own `Installed`
 * reference and keep using that adapter; only new selections see the replacement. Reloads are
 * serialized so two requests cannot interleave their scans and probes. A builder error leaves the
 * previous registry untouched. This is the explicit path (startup, `vic harness reload`): every
 * plugin it loads counts as allowed by the person in its current form.
 */
let reloadChain: Promise<void> = Promise.resolve();

export function reloadHarnesses(
  dirs?: string[],
  build: (dirs: string[]) => Promise<Installed[]> = paths => buildHarnesses(paths, { product: dirs === undefined }),
): Promise<Installed[]> {
  const run = reloadChain.then(async () => {
    const next = await build(dirs ?? harnessDirs());
    installed = next;
    // A reload re-probes every command; it is also the explicit recovery path for a paused one.
    resetHarnessHealth();
    approve(next.flatMap((h) => (h.source && h.fingerprint ? [{ path: h.source, fingerprint: h.fingerprint }] : [])));
    return installed;
  });
  // Keep the queue usable after a failure; the failed caller still receives the rejection.
  reloadChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export interface HotReload {
  harnesses: Installed[];
  added: string[];
  removed: string[];
  /** User plugins on disk that wait for the person to allow them. */
  pending: PendingPlugin[];
}

/**
 * The watcher's reload. It loads only plugins the person allowed in their current form, keeps
 * unchanged plugins without probing them again (their health record stays), and drops plugins that
 * were deleted, edited or disabled. It shares the explicit reload's queue.
 */
export function hotReload(dirs?: string[], build: typeof buildHarnesses = buildHarnesses): Promise<HotReload> {
  const run = reloadChain.then(async () => {
    const pending: PendingPlugin[] = [];
    const before = installed;
    const next = await build(dirs ?? harnessDirs(), { product: dirs === undefined, approvedOnly: true, reuse: before, pending });
    installed = next;
    const ids = (list: Installed[]) => new Set(list.map((h) => h.manifest.id));
    const was = ids(before);
    const now = ids(next);
    return { harnesses: next, added: [...now].filter((id) => !was.has(id)), removed: [...was].filter((id) => !now.has(id)), pending };
  });
  reloadChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Allows a manifest file in its current form, as `vic harness add --yes` does for what it copied. */
export function approveManifest(path: string): void {
  const raw = readManifestFile(path);
  const manifest = resolveEntry(parseManifest(JSON.parse(raw)), dirname(path));
  approve([{ path, fingerprint: fingerprint(raw, manifest) }]);
}

export function loadHarnesses(dirs?: string[]): Promise<Installed[]> {
  return reloadHarnesses(dirs);
}

export function harnesses(): Installed[] {
  return installed;
}

/** Probe-available and not paused by the runtime start-failure breaker. */
export function available(now = Date.now()): Installed[] {
  return installed.filter((h) => h.available && harnessHealth(h, now).state !== "blocked");
}

export function harness(id: string): Installed | null {
  return installed.find((h) => h.manifest.id === id) ?? null;
}

/** For tests: install adapters directly. */
export function setHarnesses(list: Installed[]): void {
  installed = [...list].sort((a, b) => a.manifest.rank - b.manifest.rank);
  resetHarnessHealth();
}

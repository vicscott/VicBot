import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { bus } from "./bus";
import { HOME, VERSION } from "./config";
import { hostSay } from "./engine/host";
import { db } from "./store";
import { checkForUpdate, requestRestart } from "./update";
import type { UpdateStatus } from "./update";
import type { InstallKind, UpdateHostView, UpdateInstallState } from "./types";

/**
 * Installing a published release from the banner.
 *
 * The daemon can only replace what it owns. Two kinds of install follow from that, and the difference
 * is not cosmetic:
 *
 * - **binary** — the daemon runs as a compiled executable (`~/.local/bin/vicbot`, an AppImage-style
 *   drop). It downloads the matching `vicbot-<os>-<arch>` asset, verifies it, proves it runs, swaps
 *   the file for the new one, keeps the old one beside it, and restarts into it. This is a real
 *   one-click update.
 * - **installer** — the program belongs to an OS installer (a macOS app bundle, a Windows setup). The
 *   daemon downloads the installer, verifies it and opens it, and the OS finishes the job. It does not
 *   copy a bundle under a running app or run a silent setup behind the person's back: a half-swapped
 *   bundle leaves two daemons fighting for one port, which is a worse outcome than one dialog.
 *
 * Nothing here is estimated and nothing is silent. The version must be newer than the running one, the
 * asset must be one the release feed just published, https only, size-capped, and a checksum mismatch
 * deletes the download and changes nothing.
 */

/** A download larger than this is not an installer for this program. */
export const INSTALL_MAX_BYTES = 400 * 1024 * 1024;
const SUMS_MAX_BYTES = 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const SUMS_NAMES = /^sha256sums(\.txt)?$/i;

let current: UpdateInstallState | null = null;
let running: AbortController | null = null;

export function installState(): UpdateInstallState | null {
  return current;
}

/** True while a download or swap is in flight. One attempt at a time: two would fight over one file. */
export function installRunning(): boolean {
  return running !== null;
}

/** Test helper: forget the last attempt so a suite can start from a clean daemon. */
export function resetInstallState(): void {
  current = null;
  running?.abort();
  running = null;
}

function blank(): UpdateInstallState {
  return {
    id: "ip_" + randomBytes(6).toString("hex"),
    phase: "checking",
    kind: "none",
    asset: null,
    version: null,
    bytes: 0,
    total: null,
    verified: null,
    message: null,
    problem: null,
    startedAt: Date.now(),
    endedAt: null,
  };
}

function publish(patch: Partial<UpdateInstallState>): UpdateInstallState {
  current = { ...(current ?? blank()), ...patch };
  try {
    bus.emit({ type: "update-install", install: current });
  } catch {
    // A listener that throws must not fail an install that is already on disk.
  }
  return current;
}

/**
 * The asset a compiled daemon can replace itself from.
 *
 * The names are a contract with `.github/workflows/release.yml`: publishing a binary under a different
 * name would leave every install claiming it cannot update.
 */
export function daemonAssetName(platform: string = process.platform, arch: string = process.arch): string | null {
  if (platform === "darwin") return arch === "arm64" ? "vicbot-darwin-arm64" : "vicbot-darwin-x64";
  if (platform === "linux") return arch === "arm64" ? "vicbot-linux-arm64" : "vicbot-linux-x64";
  // Windows publishes a setup executable, and a running .exe cannot be replaced in place anyway.
  return null;
}

/** The installer for this platform, preferring the architecture-specific build. */
export function chooseInstallerAsset(assets: readonly { name: string; url: string }[], platform: string, arch: string): { name: string; url: string } | null {
  const score = (name: string): number => {
    const lower = name.toLowerCase();
    if (platform === "darwin") {
      if (!lower.endsWith(".dmg")) return -1;
      if (lower.includes("universal")) return 30;
      if (arch === "arm64" && lower.includes("arm64")) return 40;
      if (arch === "x64" && lower.includes("x64")) return 40;
      return 10;
    }
    if (platform === "win32") {
      if (lower.endsWith("-setup.exe")) return 40;
      if (lower.endsWith(".msi")) return 30;
      if (lower.endsWith(".exe")) return 20;
      return -1;
    }
    if (lower.endsWith(".appimage")) return arch === "arm64" ? (lower.includes("arm64") || lower.includes("aarch64") ? 30 : 5) : 20;
    return -1;
  };
  return (
    [...assets]
      .map((asset) => ({ asset, s: score(asset.name) }))
      .filter((entry) => entry.s >= 0)
      .sort((a, b) => b.s - a.s || a.asset.name.localeCompare(b.asset.name))[0]?.asset ?? null
  );
}

export interface InstallTarget {
  kind: InstallKind;
  /** The file to replace, or the bundle/installer the OS will finish. Null when nothing can happen. */
  path: string | null;
  /** The program's name as it is shown to a person. Never a full path. */
  target: string | null;
  problem: string | null;
}

/**
 * What this host can install into, decided from the running program and the platform.
 *
 * The app-bundle test comes first: on macOS a daemon started by VicBot.app lives at
 * `…/VicBot.app/Contents/MacOS/vicbot`, and replacing that file would edit a signed bundle from the
 * inside. That install belongs to the .dmg.
 */
export function installTargetFor(exec: string = process.execPath, platform: string = process.platform): InstallTarget {
  let real = exec;
  try {
    real = realpathSync(exec);
  } catch {
    // A deleted or unreadable executable still tells us what kind of install this is.
  }
  const app = /^(.*\.app)\/Contents\//i.exec(real);
  if (app) return { kind: "installer", path: app[1]!, target: basename(app[1]!), problem: null };
  // A running .exe is locked by Windows, and the published installer owns the folder it lives in.
  if (platform === "win32") return { kind: "installer", path: real, target: basename(real || "vicbot.exe"), problem: null };
  const asset = daemonAssetName(platform, process.arch);
  if (!asset) return { kind: "none", path: null, target: basename(real || "vicbot"), problem: `no executable is published for ${platform}/${process.arch}` };
  try {
    if (!statSync(real).isFile()) throw new Error("not a regular file");
  } catch {
    return { kind: "none", path: null, target: basename(real || "vicbot"), problem: "the running program is not a file on disk, so it cannot be replaced" };
  }
  try {
    accessSync(dirname(real), constants.W_OK);
  } catch {
    return { kind: "binary", path: real, target: basename(real), problem: `the folder holding ${basename(real)} is not writable, so the new version cannot be put there` };
  }
  return { kind: "binary", path: real, target: basename(real), problem: null };
}

/** What the page should offer on this host. Read-only: it downloads nothing. */
export function updateHostView(exec: string = process.execPath, platform: string = process.platform): UpdateHostView {
  const target = installTargetFor(exec, platform);
  return {
    platform,
    arch: process.arch,
    binaryAsset: daemonAssetName(platform, process.arch),
    kind: target.kind,
    target: target.target,
    problem: target.problem,
  };
}

/** `<sha256>  <name>` lines, as `sha256sum` and `shasum -a 256` write them. */
export function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (!match) continue;
    // `sha256sum` prefixes a path with `./` when it was given one; the asset name is what we match on.
    out.set(basename(match[2]!.trim()), match[1]!.toLowerCase());
  }
  return out;
}

/**
 * https, or plain http to this machine.
 *
 * A mirror on loopback never crosses a network, and refusing it would only push people towards
 * disabling verification somewhere worse. Every other host needs TLS: an update replaces the program.
 */
export function isDownloadable(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol !== "http:") return false;
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "::1" || parsed.hostname === "[::1]" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}

function assetByName(assets: readonly { name: string; url: string }[], name: string | null): { name: string; url: string } | null {
  if (!name) return null;
  return assets.find((asset) => asset.name === name) ?? null;
}

/** A staged file name that cannot escape its directory or land as a dotfile of its own. */
function safeFileName(name: string): string {
  const clean = basename(name).replace(/[^\w.+\-() ]+/g, "_").replace(/^\.+/, "");
  return clean || "installer";
}

export interface InstallOptions {
  /** A status the caller already fetched, so a click does not ask GitHub a second time. */
  status?: UpdateStatus | null;
  allowUnverified?: boolean;
  fetch?: typeof fetch;
  exec?: string;
  platform?: string;
  home?: string;
  restart?: (reason: string) => boolean;
  signal?: AbortSignal;
  id?: string;
}

/**
 * The whole pipeline, awaited. `startInstall` runs this in the background; tests call it directly.
 *
 * Every failure returns a state with `phase: "failed"` and a sentence a person can act on, and leaves
 * the installed program untouched.
 */
export async function installUpdate(opts: InstallOptions = {}): Promise<UpdateInstallState> {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? process.execPath;
  const home = opts.home ?? HOME;
  const doFetch = opts.fetch ?? fetch;
  const target = installTargetFor(exec, platform);
  const started = publish({
    ...(opts.id ? { id: opts.id } : {}),
    phase: "checking",
    kind: target.kind,
    asset: null,
    version: null,
    bytes: 0,
    total: null,
    verified: null,
    message: null,
    problem: null,
    startedAt: Date.now(),
    endedAt: null,
  });

  const fail = (message: string): UpdateInstallState => publish({ phase: "failed", problem: message, endedAt: Date.now() });
  const cancelled = (): boolean => opts.signal?.aborted === true;

  try {
    const status = opts.status ?? (await checkForUpdate({ fetch: doFetch }));
    if (!status.supported) return fail(status.problem ?? "this daemon cannot see a release feed, so there is nothing to install");
    // A failed check leaves `behind` at 0, so this has to come first: telling someone they are up to
    // date when the feed did not answer is the one wrong answer a check can give.
    if (status.problem) return fail(status.problem);
    if (status.channel !== "release") return fail("this install follows a git checkout; use Update and restart instead");
    if (!status.behind || !status.latest) return fail(`this host already runs ${status.current ?? "the newest version"}`);
    const version = status.latest.replace(/^v/i, "");
    publish({ version });
    if (target.problem) return fail(target.problem);
    if (target.kind === "none") return fail("nothing published matches this host");

    const assets = status.assets ?? [];
    const wanted = target.kind === "binary" ? assetByName(assets, daemonAssetName(platform, process.arch)) : chooseInstallerAsset(assets, platform, process.arch);
    if (!wanted) return fail(`release ${status.latest} publishes no ${target.kind === "binary" ? `executable for ${platform}/${process.arch}` : "installer for this host"}`);
    if (!isDownloadable(wanted.url)) return fail("the published download is not https to a public host, so it will not be fetched");
    publish({ asset: wanted.name, phase: "downloading", message: `downloading ${wanted.name}` });

    // A binary is staged beside the program it will replace: rename is only atomic within one
    // filesystem, and `~/.vicbot/updates` is often on another volume.
    const dest =
      target.kind === "binary" && target.path
        ? join(dirname(target.path), `.${basename(target.path)}.new-${version}`)
        : join(home, "updates", version || "latest", safeFileName(wanted.name));
    mkdirSync(dirname(dest), { recursive: true });
    try {
      rmSync(dest, { force: true });
    } catch {}

    let read: { bytes: number; sha256: string };
    try {
      read = await downloadTo(dest, wanted.url, {
        fetch: doFetch,
        signal: opts.signal,
        onBytes: (bytes, total) => publish({ bytes, total }),
      });
    } catch (error) {
      try {
        rmSync(dest, { force: true });
      } catch {}
      if (cancelled()) return publish({ phase: "cancelled", problem: "the download was cancelled", endedAt: Date.now() });
      return fail((error as Error).message);
    }
    if (cancelled()) {
      try {
        rmSync(dest, { force: true });
      } catch {}
      return publish({ phase: "cancelled", problem: "the download was cancelled", endedAt: Date.now() });
    }

    publish({ phase: "verifying", bytes: read.bytes });
    const sumsAsset = assets.find((asset) => SUMS_NAMES.test(asset.name));
    let verified: "sha256" | "none" = "none";
    if (sumsAsset) {
      let expected: string | undefined;
      try {
        expected = parseSums(await fetchText(sumsAsset.url, doFetch, opts.signal)).get(basename(wanted.name));
      } catch (error) {
        return fail(`could not read the published checksums: ${(error as Error).message}`);
      }
      if (!expected) return fail(`the published checksum file has no line for ${wanted.name}, so this download cannot be verified`);
      if (expected !== read.sha256) {
        try {
          rmSync(dest, { force: true });
        } catch {}
        return fail(`${wanted.name} does not match its published checksum; the download was deleted and nothing was replaced`);
      }
      verified = "sha256";
    } else if (!opts.allowUnverified) {
      try {
        rmSync(dest, { force: true });
      } catch {}
      return fail(`release ${status.latest} publishes no SHA256SUMS, so ${wanted.name} cannot be verified. Install anyway only if you trust this download.`);
    }
    publish({ verified });

    if (target.kind === "binary" && target.path) {
      // The staged file has to be runnable before it can be asked its version; the download itself
      // carries no mode bits.
      chmodSync(dest, 0o755);
      // Prove the download runs before letting it replace the running daemon: a wrong-architecture or
      // truncated binary would otherwise be discovered by a daemon that no longer starts.
      publish({ phase: "self-test", message: `running ${wanted.name} version` });
      const check = await probeVersion(dest, home);
      // It has to name the version being installed, not merely run: an asset built from the wrong tag
      // runs perfectly and installs the past.
      if (!check.ok || check.version !== version) {
        try {
          rmSync(dest, { force: true });
        } catch {}
        return fail(
          check.ok
            ? `the downloaded program reports version ${check.version}, not ${version}; nothing was replaced`
            : `the downloaded program did not run: ${check.problem}`,
        );
      }
      publish({ phase: "installing", message: `replacing ${target.target}` });
      let backup: string;
      try {
        backup = swapBinary(target.path, dest, VERSION);
      } catch (error) {
        return fail(`the new version could not be put in place: ${(error as Error).message}`);
      }
      db().ledger({
        taskId: null,
        runId: null,
        action: "update.install",
        initiator: "person",
        device: null,
        detail: { from: `v${VERSION}`, to: status.latest, asset: wanted.name, verified, backup: basename(backup) },
      });
      const restarted = (opts.restart ?? requestRestart)(`update to ${status.latest}`);
      hostSay(
        restarted
          ? `Installed ${status.latest} (${verified === "sha256" ? "checksum verified" : "no published checksum"}). Restarting now; the previous version stays at ${basename(backup)}.`
          : `Installed ${status.latest} to ${target.target} (${verified === "sha256" ? "checksum verified" : "no published checksum"}). Restart the daemon to run it; the previous version stays at ${basename(backup)}.`,
        null,
        "status",
      );
      return publish({
        phase: restarted ? "restarting" : "done",
        message: restarted ? `installed ${status.latest}; the daemon is restarting` : `installed ${status.latest}; restart the daemon to run it`,
        endedAt: Date.now(),
      });
    }

    // An installer belongs to the OS. Downloading and opening it is the whole of what a daemon may do
    // with it, and saying so is better than a silent setup that may or may not have replaced anything.
    publish({ phase: "installing", message: `opening ${wanted.name}` });
    const opened = openInstaller(dest, platform);
    db().ledger({
      taskId: null,
      runId: null,
      action: "update.download",
      initiator: "person",
      device: null,
      detail: { from: `v${VERSION}`, to: status.latest, asset: wanted.name, verified, opened: opened.ok },
    });
    if (!opened.ok) return fail(`${wanted.name} was downloaded to ${dest} but could not be opened: ${opened.problem}`);
    hostSay(`Downloaded ${status.latest} and opened ${wanted.name}. Finish the install in the window that just opened.`, null, "status");
    return publish({
      phase: "staged",
      message: `${wanted.name} is open; the installer takes over from here`,
      endedAt: Date.now(),
    });
  } catch (error) {
    return fail((error as Error).message);
  } finally {
    if (running && current?.id === started.id) running = null;
  }
}

/** Starts an install and returns immediately; progress arrives on the bus and on `GET /v1/update`. */
export function startInstall(opts: InstallOptions = {}): UpdateInstallState {
  if (running) throw new Error("an install is already running");
  const controller = new AbortController();
  running = controller;
  const state = publish({ ...blank(), phase: "checking", kind: installTargetFor(opts.exec ?? process.execPath, opts.platform).kind });
  void installUpdate({ ...opts, signal: controller.signal, id: state.id }).catch((error) => {
    publish({ phase: "failed", problem: (error as Error).message, endedAt: Date.now() });
  });
  return state;
}

/** Stops a running download. The staged file is deleted; nothing installed is touched. */
export function cancelInstall(): UpdateInstallState | null {
  running?.abort();
  return current;
}

async function fetchText(url: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<string> {
  if (!isDownloadable(url)) throw new Error("the checksum file is not https");
  const res = await doFetch(url, {
    headers: { "User-Agent": `VicBot/${VERSION}` },
    redirect: "follow",
    signal: signal ?? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > SUMS_MAX_BYTES) throw new Error("the checksum file is implausibly large");
  const text = await res.text();
  if (text.length > SUMS_MAX_BYTES) throw new Error("the checksum file is implausibly large");
  return text;
}

/**
 * Streams a download to disk while hashing it, so verification needs no second read, and refuses to
 * write past the cap even if the server never declared a size.
 */
async function downloadTo(
  dest: string,
  url: string,
  opts: { fetch: typeof fetch; signal?: AbortSignal; onBytes?: (bytes: number, total: number | null) => void },
): Promise<{ bytes: number; sha256: string }> {
  if (!isDownloadable(url)) throw new Error("the download is not https");
  const res = await opts.fetch(url, {
    headers: { "User-Agent": `VicBot/${VERSION}`, Accept: "application/octet-stream" },
    redirect: "follow",
    signal: opts.signal ?? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
  const declared = Number(res.headers.get("content-length") ?? "");
  const total = Number.isFinite(declared) && declared > 0 ? declared : null;
  if (total !== null && total > INSTALL_MAX_BYTES) throw new Error(`the download is ${total} bytes, over the ${INSTALL_MAX_BYTES}-byte limit`);

  const hash = createHash("sha256");
  const sink = Bun.file(dest).writer();
  let bytes = 0;
  let sinceFlush = 0;
  try {
    for await (const chunk of res.body) {
      if (opts.signal?.aborted) throw new Error("cancelled");
      const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      bytes += view.byteLength;
      if (bytes > INSTALL_MAX_BYTES) throw new Error(`the download passed the ${INSTALL_MAX_BYTES}-byte limit and was stopped`);
      hash.update(view);
      sink.write(view);
      sinceFlush += view.byteLength;
      if (sinceFlush >= 2 * 1024 * 1024) {
        await sink.flush();
        sinceFlush = 0;
      }
      opts.onBytes?.(bytes, total);
    }
  } finally {
    await sink.end();
  }
  if (bytes === 0) throw new Error("the download was empty");
  if (total !== null && bytes !== total) throw new Error(`the download stopped at ${bytes} of ${total} bytes`);
  return { bytes, sha256: hash.digest("hex") };
}

/** Runs `<staged> version` and reports whether it names the expected version. */
async function probeVersion(file: string, home: string): Promise<{ ok: true; version: string } | { ok: false; problem: string }> {
  try {
    const child = Bun.spawn([file, "version"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      env: { ...process.env, VICBOT_HOME: home },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timer);
    const text = `${out}\n${err}`.trim();
    if (code !== 0) return { ok: false, problem: text.split("\n")[0] || `it exited with code ${code}` };
    const named = /VicBot (\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(text);
    if (!named) return { ok: false, problem: text.slice(0, 160) || "it printed no version" };
    return { ok: true, version: named[1]! };
  } catch (error) {
    return { ok: false, problem: (error as Error).message };
  }
}

/**
 * Puts `staged` at `target`, keeping one previous copy named `.before-<version>`.
 *
 * Both renames are on one filesystem, so a reader of `target` sees either the old file or the new one.
 * If the second rename fails the first is undone: a machine with no binary at `target` would not start
 * again, and that is worse than an update that did not happen.
 */
export function swapBinary(target: string, staged: string, fromVersion: string): string {
  const backup = `${target}.before-${fromVersion.replace(/^v/i, "")}`;
  rmSync(backup, { force: true });
  renameSync(target, backup);
  try {
    chmodSync(staged, 0o755);
    renameSync(staged, target);
  } catch (error) {
    try {
      renameSync(backup, target);
    } catch {}
    throw error;
  }
  return backup;
}

function openInstaller(file: string, platform: string): { ok: boolean; problem: string | null } {
  try {
    if (platform === "darwin") {
      const child = Bun.spawn(["open", file], { stdio: ["ignore", "ignore", "pipe"] });
      child.unref();
      return { ok: true, problem: null };
    }
    if (platform === "win32") {
      const child = Bun.spawn(["cmd", "/c", "start", "", file], { stdio: ["ignore", "ignore", "pipe"], windowsHide: false });
      child.unref();
      return { ok: true, problem: null };
    }
    return { ok: false, problem: `this host has no way to open ${basename(file)}; it is on disk, ready to run` };
  } catch (error) {
    return { ok: false, problem: (error as Error).message };
  }
}

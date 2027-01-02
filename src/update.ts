import { existsSync } from "node:fs";
import { join } from "node:path";
import { bus } from "./bus";
import { COMPILED, ROOT, VERSION } from "./config";
import { hostSay, openCard } from "./engine/host";
import { CHECKSUM_ASSET_NAME, MAX_CHECKSUM_MANIFEST_BYTES, normalizeSha256, parseChecksumManifest } from "./release-manifest";
import { OFFICIAL_REPO, taggedRelease, UPDATE_DAY_MS } from './tagged-release';
import { compareSemver } from "./release-version";
import { db } from "./store";
import { busy } from "./wake/worker";

/**
 * Automatic update checks and real-time push notifications for VicBot.
 *
 * - Git checkouts: fetches the upstream branch periodically, emits a live SSE `update` push event
 *   and opens one update card per upstream head. Applying runs a clean fast-forward only, runs
 *   `bun install --frozen-lockfile` when the lockfile changed, and restarts the daemon gracefully.
 *   Setting `VICBOT_AUTO_UPDATE=1` applies clean git updates automatically when idle.
 * - Packaged / compiled releases (or explicit `VICBOT_UPDATE_FEED_URL`): checks GitHub Releases
 *   (or a custom JSON feed), compares semver against `VERSION`, picks the matching platform asset,
 *   pushes a live SSE `update` notification to connected clients, and opens one update card with
 *   release notes and download link.
 *
 * Set `VICBOT_UPDATE_CHECK=0` to disable automatic checking.
 */
export interface UpdateStatus {
  supported: boolean;
  /** How updates are delivered: git fast-forward or packaged release download. */
  channel?: "git" | "release";
  problem: string | null;
  branch: string | null;
  upstream: string | null;
  current: string | null;
  latest: string | null;
  behind: number;
  ahead: number;
  dirty: boolean;
  commits: string[];
  /** Release page URL when a packaged release is available. */
  releaseUrl?: string | null;
  /** Platform-matched installer/binary asset URL when published on the release. */
  assetUrl?: string | null;
  /** Short plain-text summary of release notes. */
  releaseNotes?: string | null;
  /** Every published installer, so a phone can download its own platform rather than the host's. */
  assets?: UpdateAsset[];
  checkedAt: number | null;
}

export const UPDATE_ENV_KEYS = [
  "VICBOT_UPDATE_CHECK",
  "VICBOT_AUTO_UPDATE",
  "VICBOT_UPDATE_INTERVAL_MINUTES",
  "VICBOT_UPDATE_REPO",
  "VICBOT_UPDATE_FEED_URL",
] as const;

const DEFAULT_INTERVAL_MIN = UPDATE_DAY_MS / 60_000;
let last: UpdateStatus | null = null;
let busyUpdating = false;
let startupTimer: ReturnType<typeof setTimeout> | null = null;

export function updateIntervalMs(): number {
  const raw = Number(process.env.VICBOT_UPDATE_INTERVAL_MINUTES ?? DEFAULT_INTERVAL_MIN);
  const mins = Number.isFinite(raw) ? Math.min(10_080, Math.max(5, Math.round(raw))) : DEFAULT_INTERVAL_MIN;
  return mins * 60_000;
}

async function git(args: string[], ms = 30_000): Promise<{ ok: boolean; out: string; err: string }> {
  const child = Bun.spawn(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  return { ok: code === 0, out: out.trim(), err: err.trim() };
}

function empty(problem: string | null, supported = false, channel?: "git" | "release"): UpdateStatus {
  return {
    supported,
    ...(channel ? { channel } : {}),
    problem,
    branch: null,
    upstream: null,
    current: null,
    latest: null,
    behind: 0,
    ahead: 0,
    dirty: false,
    commits: [],
    releaseUrl: null,
    assetUrl: null,
    releaseNotes: null,
    assets: [],
    checkedAt: Date.now(),
  };
}

export function updateCheckEnabled(): boolean {
  return process.env.VICBOT_UPDATE_CHECK !== "0";
}

/** Compares two semver strings (`v1.2.0` vs `1.1.0`). Returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export { compareSemver } from "./release-version";

export interface ReleaseAsset {
  name?: string;
  /** GitHub Releases spelling. */
  browser_download_url?: string;
  /** A custom release manifest spelling. */
  url?: string;
  /** GitHub's per-asset digest, written as `sha256:<hex>`. */
  digest?: string;
  /** A custom feed can name the digest directly. */
  sha256?: string;
}

export interface UpdateAsset {
  name: string;
  url: string;
  /** The release's published SHA-256 for this file, when the feed or its checksum manifest names one. */
  sha256?: string | null;
}

/**
 * Attaches the release's published SHA-256 to every asset.
 *
 * GitHub's release API already carries a `digest` per asset. Older or custom feeds can publish a
 * `SHA256SUMS` file instead; reading it once here means a phone that receives the update can verify
 * a direct download without a second, differently-shaped request of its own.
 */
async function assetsWithDigests(
  data: { assets?: ReleaseAsset[] },
  doFetch: typeof fetch,
  userAgent: string,
): Promise<UpdateAsset[]> {
  if (!Array.isArray(data.assets)) return [];
  const assets: UpdateAsset[] = data.assets
    .filter((a): a is ReleaseAsset & { name: string; browser_download_url: string } => typeof a.name === "string" && typeof (a.browser_download_url ?? a.url) === "string" && /^https?:\/\//i.test(String(a.browser_download_url ?? a.url)))
    .map((a) => {
      const digest = normalizeSha256(a.digest ?? a.sha256);
      return { name: a.name, url: String(a.browser_download_url ?? a.url), ...(digest ? { sha256: digest } : {}) };
    });
  if (!assets.some((asset) => !CHECKSUM_ASSET_NAME.test(asset.name) && !asset.sha256)) return assets;
  const sumsAsset = assets.find((asset) => CHECKSUM_ASSET_NAME.test(asset.name));
  if (!sumsAsset) return assets;
  try {
    const res = await doFetch(sumsAsset.url, {
      headers: { Accept: "text/plain", "User-Agent": userAgent },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return assets;
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_CHECKSUM_MANIFEST_BYTES) return assets;
    const text = await res.text();
    if (text.length > MAX_CHECKSUM_MANIFEST_BYTES) return assets;
    const sums = parseChecksumManifest(text);
    return assets.map((asset) => (asset.sha256 ? asset : { ...asset, ...(sums.get(asset.name) ? { sha256: sums.get(asset.name) } : {}) }));
  } catch {
    // A digest is an improvement, not a reason to fail a check that already has a version.
    return assets;
  }
}

/** Picks the best matching installer/binary download URL for the current platform and CPU architecture. */
export function pickReleaseAsset(
  assets: readonly ReleaseAsset[],
  platform: string = process.platform,
  arch: string = process.arch,
): string | null {
  const valid = assets.filter((a) => typeof a.name === "string" && typeof (a.browser_download_url ?? a.url) === "string" && /^https?:\/\//i.test(String(a.browser_download_url ?? a.url)));
  if (!valid.length) return null;
  const score = (name: string): number => {
    const lower = name.toLowerCase();
    let s = 0;
    if (platform === "darwin") {
      if (lower.endsWith(".dmg")) s += 40;
      else if (lower.includes("macos") || lower.includes("darwin")) s += 25;
      else return -1;
    } else if (platform === "win32") {
      if (lower.endsWith(".exe") || lower.endsWith(".msi")) s += 40;
      else if (lower.includes("win")) s += 25;
      else return -1;
    } else {
      if (lower.includes("linux") || lower.endsWith(".tar.gz") || lower.endsWith(".appimage")) s += 30;
      else return -1;
    }
    if (arch === "arm64" && (lower.includes("arm64") || lower.includes("aarch64"))) s += 20;
    else if (arch === "x64" && (lower.includes("x64") || lower.includes("amd64") || lower.includes("x86_64"))) s += 20;
    else if (lower.includes("universal")) s += 15;
    return s;
  };
  const ranked = valid
    .map((a) => ({ url: String(a.browser_download_url ?? a.url), s: score(a.name!) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s);
  return ranked[0]?.url ?? null;
}

/** A compiled installer has no git upstream, so it needs a release feed to discover new builds. */
export const DEFAULT_RELEASE_REPO = OFFICIAL_REPO;

function releaseFeedUrl(): string | null {
  const custom = process.env.VICBOT_UPDATE_FEED_URL?.trim();
  if (custom && /^https?:\/\//i.test(custom)) return custom;
  // A packaged install has no `.git`; checking the public release feed is the only update channel
  // it can use without extra configuration. A custom repo still wins.
  const repo = process.env.VICBOT_UPDATE_REPO?.trim() || DEFAULT_RELEASE_REPO;
  if (repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return `https://api.github.com/repos/${repo}/tags?per_page=100`;
  }
  return null;
}

/**
 * Checks a GitHub Releases endpoint or custom JSON release feed for a newer packaged version.
 * Supports `{ tag_name, html_url, body, assets }` (GitHub Releases) and
 * `{ version, url, assetUrl, notes, assets }` (a custom manifest; each asset may carry `sha256`).
 */
export async function checkReleaseFeed(opts: { feedUrl?: string | null; currentVersion?: string; fetch?: typeof fetch } = {}): Promise<UpdateStatus> {
  const url = opts.feedUrl ?? releaseFeedUrl();
  const cur = opts.currentVersion ?? VERSION;
  if (!url) return empty("set VICBOT_UPDATE_REPO (owner/repo) or VICBOT_UPDATE_FEED_URL to check packaged releases", false, "release");
  try {
    const doFetch = opts.fetch ?? fetch;
    const github = url.startsWith('https://api.github.com/repos/') && url.endsWith('/tags?per_page=100');
    const readFeed = async () => {
      if (github) return taggedRelease(url, cur, doFetch);
      const res = await doFetch(url, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `VicBot/${cur}` },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    const data = (await readFeed()) as {
      tag_name?: string;
      version?: string;
      html_url?: string;
      url?: string;
      assetUrl?: string;
      body?: string;
      notes?: string;
      assets?: ReleaseAsset[];
    };
    const rawLatest = (data.tag_name ?? data.version ?? "").trim();
    if (!rawLatest) return empty("release feed returned no version", true, "release");
    const latest = rawLatest.replace(/^v/i, "");
    const newer = compareSemver(latest, cur) > 0 && (!!data.assetUrl || !!data.assets?.some(a => a.name && !CHECKSUM_ASSET_NAME.test(a.name) && /^https?:\/\//i.test(a.browser_download_url ?? a.url ?? '')));
    const notesRaw = (data.body ?? data.notes ?? "").trim();
    const noteLines = notesRaw
      ? notesRaw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 8)
      : [];
    const releaseUrl = (data.html_url ?? data.url ?? null) && /^https?:\/\//i.test(String(data.html_url ?? data.url)) ? String(data.html_url ?? data.url) : null;
    const assets = await assetsWithDigests(data, doFetch, `VicBot/${cur}`);
    const assetUrl =
      (data.assetUrl && /^https?:\/\//i.test(data.assetUrl) ? data.assetUrl : null) ??
      (Array.isArray(data.assets) ? pickReleaseAsset(data.assets) : null);
    return {
      supported: true,
      channel: "release",
      problem: null,
      branch: null,
      upstream: "release",
      current: `v${cur.replace(/^v/i, "")}`,
      latest: `v${latest}`,
      behind: newer ? 1 : 0,
      ahead: 0,
      dirty: false,
      commits: noteLines.map((l) => l.slice(0, 160)),
      releaseUrl,
      assetUrl,
      releaseNotes: noteLines.join("\n").slice(0, 1200) || null,
      assets,
      checkedAt: Date.now(),
    };
  } catch (err) {
    return empty(`release check failed: ${err instanceof Error ? err.message : String(err)}`, true, "release");
  }
}

/** Pushes the latest update status to every connected SSE client (web, desktop, mobile). */
export function pushUpdate(status: UpdateStatus): void {
  try {
    bus.emit({ type: "update", status });
  } catch {}
}

/** Fetches the upstream branch (or release feed for compiled installs) and compares with current. */
export async function checkForUpdate(opts: { fetch?: typeof fetch } = {}): Promise<UpdateStatus> {
  if (process.env.VICBOT_UPDATE_FEED_URL?.trim()) {
    last = await checkReleaseFeed({ fetch: opts.fetch });
    if (last.behind > 0) pushUpdate(last);
    return last;
  }
  if (COMPILED || !existsSync(join(ROOT, ".git"))) {
    const feed = releaseFeedUrl();
    if (feed) {
      last = await checkReleaseFeed({ feedUrl: feed, fetch: opts.fetch });
      if (last.behind > 0) pushUpdate(last);
      return last;
    }
    return (last = empty(
      COMPILED
        ? "set VICBOT_UPDATE_REPO or VICBOT_UPDATE_FEED_URL to receive packaged release updates"
        : "this install is not a git checkout",
    ));
  }
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (!branch.ok || !upstream.ok) return (last = empty("the current branch has no upstream to update from", false, "git"));
  const remote = upstream.out.split("/")[0]!;
  const fetched = await git(["fetch", "--quiet", remote], 60_000);
  if (!fetched.ok) return (last = { ...empty(`git fetch failed: ${fetched.err.split("\n")[0] ?? "unknown error"}`, true, "git"), branch: branch.out, upstream: upstream.out });
  const counts = await git(["rev-list", "--left-right", "--count", `HEAD...${upstream.out}`]);
  const [ahead, behind] = counts.out.split(/\s+/).map(Number);
  const current = (await git(["rev-parse", "--short", "HEAD"])).out;
  const latest = (await git(["rev-parse", "--short", upstream.out])).out;
  const dirty = (await git(["status", "--porcelain", "--untracked-files=no"])).out.length > 0;
  const log = behind ? (await git(["log", "--format=%h %s", "-n", "10", `HEAD..${upstream.out}`])).out : "";
  last = {
    supported: true,
    channel: "git",
    problem: null,
    branch: branch.out,
    upstream: upstream.out,
    current,
    latest,
    behind: behind ?? 0,
    ahead: ahead ?? 0,
    dirty,
    commits: log ? log.split("\n").map((l) => l.slice(0, 160)) : [],
    releaseUrl: null,
    assetUrl: null,
    releaseNotes: null,
    assets: [],
    checkedAt: Date.now(),
  };
  if (last.behind > 0) pushUpdate(last);
  return last;
}

export function lastUpdateStatus(): UpdateStatus | null {
  return last;
}

/** Test helper to reset cached update state. */
export function resetUpdateState(): void {
  last = null;
  checkedAt = 0;
  retryAt = 0;
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
}

/** Why an automatic in-place update cannot be applied now, or null. */
export function blockedReason(s: UpdateStatus): string | null {
  if (!s.supported) return s.problem;
  if (s.problem) return s.problem;
  if (!s.behind) return "already up to date";
  if (s.channel === "release") return "download and install the packaged release from the link";
  if (s.dirty) return "the checkout has uncommitted changes; commit or stash them first";
  if (s.ahead) return `the checkout has ${s.ahead} local commit(s) not on ${s.upstream}; push or rebase them first`;
  return null;
}

export type Restart = (reason: string) => void;
let restart: Restart | null = null;

/** The server registers how to restart itself; tests leave it unset. */
export function setRestart(fn: Restart | null): void {
  restart = fn;
}

/**
 * Asks the daemon to restart, but only when a server registered how to. The packaged-release
 * installer swaps the executable on disk before calling this, and the replacement process is
 * started from the same path, so the new bytes are what comes up.
 */
export function requestRestart(reason: string, delayMs = 300): boolean {
  if (!restart) return false;
  setTimeout(() => restart?.(reason), delayMs);
  return true;
}

/** Fast-forwards to the upstream head, installs dependencies if the lockfile moved, then restarts. */
export async function applyUpdate(): Promise<{ ok: boolean; message: string; from?: string; to?: string }> {
  if (busyUpdating) return { ok: false, message: "an update is already running" };
  busyUpdating = true;
  try {
    const s = await checkForUpdate();
    const why = blockedReason(s);
    if (why) return { ok: false, message: why };
    const before = (await git(["rev-parse", "HEAD"])).out;
    const merged = await git(["merge", "--ff-only", "--quiet", s.upstream!]);
    if (!merged.ok) return { ok: false, message: `fast-forward failed: ${merged.err.split("\n")[0] ?? "unknown error"}` };
    const changed = (await git(["diff", "--name-only", before, "HEAD"])).out.split("\n");
    if (changed.includes("bun.lock") || changed.includes("package.json")) {
      const install = Bun.spawn(["bun", "install", "--frozen-lockfile"], { cwd: ROOT, stdout: "ignore", stderr: "pipe", stdin: "ignore" });
      const err = await new Response(install.stderr).text();
      if ((await install.exited) !== 0) {
        await git(["reset", "--keep", before]);
        return { ok: false, message: `bun install failed, the update was rolled back: ${err.trim().split("\n").at(-1) ?? ""}` };
      }
    }
    db().ledger({ taskId: null, runId: null, action: "update.apply", initiator: "person", device: null, detail: { from: s.current, to: s.latest, commits: s.behind } });
    const message = `Updated ${s.current} → ${s.latest} (${s.behind} commit${s.behind === 1 ? "" : "s"}).`;
    if (restart) {
      hostSay(`${message} Restarting now; running tasks resume after the restart.`, null, "status");
      setTimeout(() => restart?.(`update to ${s.latest}`), 500);
    } else {
      hostSay(`${message} Restart the daemon to run it.`, null, "status");
    }
    return { ok: true, message, from: s.current ?? undefined, to: s.latest ?? undefined };
  } finally {
    busyUpdating = false;
  }
}

function cardFor(latest: string) {
  return db().cards().find((c) => c.kind === "update" && c.data?.latest === latest);
}

/** Opens one card per upstream head/version, retiring cards for older heads. */
export function offerUpdate(s: UpdateStatus): void {
  if (!s.latest || !s.behind || cardFor(s.latest)) return;
  const store = db();
  for (const c of store.cards({ open: true })) if (c.kind === "update") store.putCard({ ...c, status: "expired" });
  if (s.channel === "release") {
    const link = s.assetUrl || s.releaseUrl;
    const notes = s.commits.length ? `\n\n${s.commits.map((c) => `- ${c}`).join("\n")}` : "";
    openCard({
      taskId: null,
      kind: "update",
      title: `VicBot update available: ${s.latest}`,
      body: `${s.current} → ${s.latest}${notes}${link ? `\n\nDownload: ${link}` : ""}`,
      options: [{ id: "later", label: "OK" }],
      allowText: false,
      data: { latest: s.latest, ...(link ? { url: link } : {}) },
    });
    return;
  }
  const why = blockedReason(s);
  const list = s.commits.map((c) => `- ${c}`).join("\n");
  openCard({
    taskId: null,
    kind: "update",
    title: `VicBot update: ${s.behind} new commit${s.behind === 1 ? "" : "s"} on ${s.upstream}`,
    body: `${s.current} → ${s.latest}\n\n${list}${s.behind > s.commits.length ? `\n- …and ${s.behind - s.commits.length} more` : ""}${why ? `\n\nCannot update automatically: ${why}.` : "\n\nUpdating fast-forwards this checkout and restarts the daemon. Running tasks are drained first and resume after the restart."}`,
    options: why ? [{ id: "later", label: "OK" }] : [
      { id: "apply", label: "Update and restart", irreversible: true },
      { id: "later", label: "Later" },
    ],
    allowText: false,
    data: { latest: s.latest },
  });
}

let checkedAt = 0;
let retryAt = 0;
let checking: Promise<UpdateStatus> | undefined;

/** A browser opening, the boot timer and the daily timer share a single release lookup. */
export function checkPackages(now = Date.now(), opts: { fetch?: typeof fetch } = {}, manual = false): Promise<UpdateStatus> {
  if (checking) return checking;
  if (!manual && !updateCheckEnabled()) return Promise.resolve(last ?? empty('Automatic checks disabled'));
  if (!manual && !retryAt && last?.channel === 'release' && !last.problem && now - checkedAt < 60_000) return Promise.resolve(last);
  checkedAt = now;
  checking = checkReleaseFeed(opts).then(result => {
    if (!result.problem) {
      retryAt = 0;
      last = result;
      pushUpdate(result);
      if (result.behind) offerUpdate(result);
      else for (const card of db().cards({ open: true })) {
        if (card.kind === 'update' && card.data?.latest?.startsWith('v')) db().putCard({ ...card, status: 'expired' });
      }
    } else {
      if (!last) last = result;
      // The next open can recover immediately after a failed offline lookup.
      retryAt = now + Math.min(15 * 60_000, updateIntervalMs());
    }
    return result;
  }).finally(() => { checking = undefined; });
  return checking;
}

/** Timer hook: checks on the configured interval; pushes SSE + opens card (or auto-applies when idle). */
export async function updateTick(now = Date.now(), opts: { fetch?: typeof fetch } = {}): Promise<UpdateStatus | null> {
  if (!updateCheckEnabled() || (retryAt ? now < retryAt : checkedAt && now - checkedAt < updateIntervalMs())) return null;
  if (process.env.VICBOT_AUTO_UPDATE !== '1' || COMPILED || process.env.VICBOT_UPDATE_FEED_URL) return checkPackages(now, opts);
  checkedAt = now;
  const s = await checkForUpdate(opts);
  if (!s.behind) return s;
  if (s.channel !== "release" && process.env.VICBOT_AUTO_UPDATE === "1" && !blockedReason(s) && busy() === 0) {
    await applyUpdate();
    return s;
  }
  offerUpdate(s);
  return s;
}

/** Schedules one non-blocking update check shortly after daemon boot so connected clients see updates quickly. */
export function scheduleStartupUpdateCheck(delayMs = 10_000): () => void {
  if (startupTimer) clearTimeout(startupTimer);
  if (!updateCheckEnabled()) return () => {};
  startupTimer = setTimeout(() => {
    startupTimer = null;
    void updateTick(Date.now()).catch(() => undefined);
  }, delayMs);
  startupTimer.unref?.();
  return () => {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  };
}

export function answerUpdateCard(option: string | null): void {
  if (option !== "apply") return;
  void applyUpdate().then((r) => {
    if (!r.ok) hostSay(`Update not applied: ${r.message}.`, null, "status");
  });
}

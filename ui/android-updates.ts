/**
 * The update check a native Android shell runs before it is paired with a host.
 *
 * A paired phone receives the daemon's release status over `/v1/update`. A phone that has never
 * reached a host has no daemon to ask, but it still belongs to an installed Android package that can
 * replace itself. This module reads the same public release feed the daemon reads, compares it with
 * the version baked into the mobile build, and feeds the result to the ordinary update banner. The
 * banner's install action already uses the `VicBotInstaller` bridge, so the phone downloads and
 * verifies the APK itself; no host and no full-scope device are involved.
 *
 * The page is a browser module: no Node imports and no daemon routes.
 */

import { OFFICIAL_REPO, packagedRelease, UPDATE_DAY_MS } from '../src/tagged-release';
import { normalizeSha256 } from "../src/release-manifest";
import { compareSemver } from "../src/release-version";
import type { UpdateAsset } from "./update-asset";

/** The public release feed the packaged installs follow. */
export const ANDROID_RELEASE_REPO = OFFICIAL_REPO;
export const ANDROID_RELEASE_FEED = `https://api.github.com/repos/${ANDROID_RELEASE_REPO}/releases?per_page=100`;
export const ANDROID_UPDATE_INTERVAL_MS = UPDATE_DAY_MS;

/**
 * The subset of an `UpdateStatus` the banner renders. It is the daemon's release shape, filled from
 * GitHub directly, so `renderUpdateBanner` and the install actions do not need a second code path.
 */
export interface AndroidStandaloneStatus {
  supported: boolean;
  channel: "release";
  problem: string | null;
  current: string | null;
  latest: string | null;
  behind: number;
  ahead: number;
  dirty: boolean;
  commits: string[];
  releaseUrl: string | null;
  assetUrl: string | null;
  releaseNotes: string | null;
  assets: UpdateAsset[];
  checkedAt: number;
}

interface ReleaseAssetData {
  name?: unknown;
  browser_download_url?: unknown;
  url?: unknown;
  digest?: unknown;
  sha256?: unknown;
}

interface ReleaseData {
  tag_name?: unknown;
  version?: unknown;
  html_url?: unknown;
  url?: unknown;
  body?: unknown;
  notes?: unknown;
  assets?: unknown;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function httpsUrl(value: unknown): string | null {
  const url = text(value);
  return /^https:\/\//i.test(url) ? url : null;
}

/**
 * The release assets in the shape the installer verifies.
 *
 * GitHub's asset `digest` is the canonical digest. A custom feed may name `sha256`; a release that
 * has neither still keeps its `SHA256SUMS` asset, which `resolveAndroidInstallPlan` reads before the
 * bridge receives any bytes.
 */
function releaseAssets(data: ReleaseData): UpdateAsset[] {
  if (!Array.isArray(data.assets)) return [];
  const assets: UpdateAsset[] = [];
  for (const entry of data.assets as ReleaseAssetData[]) {
    const name = text(entry?.name);
    const url = httpsUrl(entry?.browser_download_url ?? entry?.url);
    if (!name || !url) continue;
    const digest = normalizeSha256(entry?.digest ?? entry?.sha256);
    assets.push({ name, url, ...(digest ? { sha256: digest } : {}) });
  }
  return assets;
}

/**
 * Turns GitHub's `releases/latest` answer (or a custom release manifest) into the banner's status.
 *
 * The comparison uses the version baked into the native shell, not the host's version: a phone that
 * already runs the release must not be offered it again because an older host is catching up.
 */
export function androidReleaseStatus(data: unknown, currentVersion: string, now = Date.now()): AndroidStandaloneStatus {
  const current = currentVersion.trim().replace(/^v/i, "");
  const release = (data && typeof data === "object" ? data : {}) as ReleaseData;
  const rawLatest = text(release.tag_name ?? release.version).replace(/^v/i, "");
  const assets = releaseAssets(release);
  if (!rawLatest) {
    return {
      supported: true,
      channel: "release",
      problem: "the release feed returned no version",
      current: current ? `v${current}` : null,
      latest: null,
      behind: 0,
      ahead: 0,
      dirty: false,
      commits: [],
      releaseUrl: null,
      assetUrl: null,
      releaseNotes: null,
      assets,
      checkedAt: now,
    };
  }
  const behind = current && compareSemver(rawLatest, current) > 0 ? 1 : 0;
  const notes = text(release.body ?? release.notes);
  const releaseUrl = httpsUrl(release.html_url ?? release.url);
  const assetUrl = assets.find((asset) => /\.apk$/i.test(asset.name))?.url ?? null;
  return {
    supported: true,
    channel: "release",
    problem: null,
    current: current ? `v${current}` : null,
    latest: `v${rawLatest}`,
    behind,
    ahead: 0,
    dirty: false,
    commits: [],
    releaseUrl,
    assetUrl,
    releaseNotes: notes ? notes.slice(0, 20_000) : null,
    assets,
    checkedAt: now,
  };
}

/**
 * Reads the public release feed directly. A failed request is a reported status with no version, not
 * a thrown exception: an automatic check must never interrupt the first screen of an unpaired phone.
 */
export async function checkStandaloneAndroidRelease(opts: {
  currentVersion: string;
  fetch?: typeof fetch;
  feedUrl?: string;
  now?: number;
}): Promise<AndroidStandaloneStatus> {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now();
  const current = opts.currentVersion.trim().replace(/^v/i, "");
  try {
    const res = await doFetch(opts.feedUrl ?? ANDROID_RELEASE_FEED, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      return {
        ...androidReleaseStatus({}, current, now),
        problem: `release check returned HTTP ${res.status}`,
      };
    }
    const result = await res.json();
    return androidReleaseStatus(Array.isArray(result) ? packagedRelease(result, undefined, true) ?? { tag_name: current } : result, current, now);
  } catch (error) {
    return {
      ...androidReleaseStatus({}, current, now),
      problem: `release check failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * One-click installer for the native Android shell.
 *
 * The daemon can replace the program on its own host; a phone belongs to the Android package
 * installer. This module turns the release's published APK asset into a verified download that the
 * native bridge hands to that installer. The bridge verifies the SHA-256 of the bytes it received and
 * the package identity of the APK before it opens the OS confirmation screen.
 *
 * Everything here is a browser module: no Node imports, no daemon routes. The page shows the same
 * progress bar as a host install because the native bridge reports the same phases.
 */

import {
  CHECKSUM_ASSET_NAME,
  MAX_CHECKSUM_MANIFEST_BYTES,
  normalizeSha256,
  parseChecksumManifest,
} from "../src/release-manifest";
import { compareSemver } from "../src/release-version";
import type { UpdateInstallState } from "../src/types";
import { t } from "./i18n";
import { clientReleaseAsset, type UpdateAsset } from "./update-asset";

/** The release fields the Android installer reads. */
export interface AndroidUpdateStatus {
  supported?: boolean;
  channel?: "git" | "release";
  problem?: string | null;
  latest: string | null;
  behind: number;
  assets?: readonly UpdateAsset[];
}

export interface AndroidInstallPlan {
  asset: string;
  url: string;
  version: string;
  sha256: string;
}

export interface AndroidInstallOffer {
  show: boolean;
  label: string;
  reason: string | null;
}

export const NATIVE_INSTALL_PREFIX = "native_";

interface NativeInstallProgress {
  phase?: string;
  asset?: string | null;
  version?: string | null;
  bytes?: number;
  total?: number | null;
  verified?: "sha256" | "none" | null;
  message?: string | null;
  problem?: string | null;
}

interface NativeInstallResult extends NativeInstallProgress {
  cancelled?: boolean;
}

interface NativeSubscription {
  remove(): Promise<void> | void;
}

export interface NativeInstallerPlugin {
  install(options: Record<string, unknown>): Promise<NativeInstallResult>;
  cancel(): Promise<unknown>;
  addListener?(event: string, callback: (data: NativeInstallProgress) => void): NativeSubscription | Promise<NativeSubscription>;
}

interface CapacitorGlobal {
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
  Plugins?: Record<string, NativeInstallerPlugin | undefined>;
}

function capacitor(): CapacitorGlobal | null {
  return (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor ?? null;
}

/**
 * The version baked into the native shell at build time, so the banner can compare the release with
 * the app on the phone rather than with the daemon on the computer it is paired to.
 */
export function nativeAppVersion(doc: Document | null = typeof document === "undefined" ? null : document): string | null {
  if (!doc) return null;
  const value = doc.querySelector('meta[name="vicbot-native-version"]')?.getAttribute("content")?.trim();
  return value ? value.replace(/^v/i, "") : null;
}

/** The native bridge, or null outside the Android shell (a browser, iOS, the desktop page). */
export function nativeAndroidInstaller(): NativeInstallerPlugin | null {
  const cap = capacitor();
  if (!cap || cap.getPlatform?.() !== "android") return null;
  if (cap.isPluginAvailable && !cap.isPluginAvailable("VicBotInstaller")) return null;
  return cap.Plugins?.VicBotInstaller ?? null;
}

interface AndroidAssetCandidate {
  asset: UpdateAsset;
  sha256: string | null;
  sums: UpdateAsset | null;
}

function androidAssetCandidate(assets: readonly UpdateAsset[]): AndroidAssetCandidate | null {
  const asset = clientReleaseAsset(assets, "android");
  if (!asset || !/^https:\/\//i.test(asset.url)) return null;
  const sums = assets.find((entry) => CHECKSUM_ASSET_NAME.test(entry.name) && /^https:\/\//i.test(entry.url)) ?? null;
  return { asset, sha256: normalizeSha256(asset.sha256), sums };
}

/**
 * What the banner should offer on Android, or null when this is not the native Android shell.
 *
 * A native phone install is not a daemon mutation: it downloads the published APK and lets the
 * Android package installer update the app, so a standard-scope device may do it. A release without a
 * verifiable APK keeps the ordinary download link instead of a button that would install blind bytes.
 */
export function androidInstallOffer(status: AndroidUpdateStatus, nativeAvailable: boolean = nativeAndroidInstaller() !== null): AndroidInstallOffer | null {
  if (!nativeAvailable) return null;
  if (status.channel !== "release") return null;
  if (status.supported === false || status.problem) return { show: false, label: "", reason: status.problem ?? null };
  if (status.behind <= 0 || !status.latest) return { show: false, label: "", reason: null };
  const installed = nativeAppVersion();
  if (installed && compareSemver(status.latest, installed) <= 0) return { show: false, label: "", reason: null };
  const candidate = androidAssetCandidate(status.assets ?? []);
  if (!candidate) return { show: false, label: "", reason: t("updateInstallNoAsset") };
  if (!candidate.sha256 && !candidate.sums) return { show: false, label: "", reason: t("updateInstallNoChecksumOffer") };
  return { show: true, label: t("updateInstallAndroid"), reason: null };
}

/**
 * Resolves the APK and the digest the native bridge must check before launching it.
 *
 * The daemon commonly already attached the digest from GitHub's release metadata; when it did not,
 * the release's own checksum manifest is read here. A release with neither has no verified one-click
 * install, and the caller keeps the download link.
 */
export async function resolveAndroidInstallPlan(
  status: AndroidUpdateStatus,
  opts: { fetch?: typeof fetch } = {},
): Promise<AndroidInstallPlan | null> {
  if (status.channel !== "release" || status.behind <= 0 || !status.latest) return null;
  const installed = nativeAppVersion();
  if (installed && compareSemver(status.latest, installed) <= 0) return null;
  const candidate = androidAssetCandidate(status.assets ?? []);
  if (!candidate) return null;
  let digest = candidate.sha256;
  if (!digest && candidate.sums) {
    const doFetch = opts.fetch ?? fetch;
    const res = await doFetch(candidate.sums.url, {
      headers: { Accept: "text/plain", "User-Agent": "VicBot" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`the release checksum manifest returned HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_CHECKSUM_MANIFEST_BYTES) throw new Error("the release checksum manifest is implausibly large");
    const text = await res.text();
    if (text.length > MAX_CHECKSUM_MANIFEST_BYTES) throw new Error("the release checksum manifest is implausibly large");
    digest = normalizeSha256(parseChecksumManifest(text).get(candidate.asset.name) ?? null);
  }
  if (!digest) throw new Error(t("updateInstallNoChecksumOffer"));
  return {
    asset: candidate.asset.name,
    url: candidate.asset.url,
    version: status.latest.replace(/^v/i, ""),
    sha256: digest,
  };
}

const PHASES = new Set([
  "checking",
  "downloading",
  "verifying",
  "self-test",
  "installing",
  "staged",
  "restarting",
  "done",
  "failed",
  "cancelled",
]);

const FINAL_PHASES = new Set(["staged", "restarting", "done", "failed", "cancelled"]);

function stateFor(id: string, plan: AndroidInstallPlan): UpdateInstallState {
  return {
    id,
    phase: "checking",
    kind: "installer",
    asset: plan.asset,
    version: plan.version,
    bytes: 0,
    total: null,
    verified: null,
    message: null,
    problem: null,
    startedAt: Date.now(),
    endedAt: null,
  };
}

/** True for a state produced by this module rather than by `POST /v1/update/install`. */
export function isNativeInstall(install: UpdateInstallState | null | undefined): boolean {
  return install?.id?.startsWith(NATIVE_INSTALL_PREFIX) === true;
}

/**
 * Downloads, verifies and hands the APK to Android. Progress phases are the daemon's own phases, so
 * the page renders both kinds of install with one progress component.
 */
export async function startAndroidInstall(
  plan: AndroidInstallPlan,
  onState: (state: UpdateInstallState) => void,
  opts: { plugin?: NativeInstallerPlugin | null } = {},
): Promise<UpdateInstallState> {
  const plugin = opts.plugin ?? nativeAndroidInstaller();
  if (!plugin) {
    const missing = { ...stateFor(`${NATIVE_INSTALL_PREFIX}${Date.now().toString(36)}`, plan), phase: "failed" as const, problem: "the Android installer bridge is not available", endedAt: Date.now() };
    onState(missing);
    return missing;
  }
  const id = `${NATIVE_INSTALL_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  let current = stateFor(id, plan);

  const apply = (data: NativeInstallProgress): void => {
    const phase = data.phase && PHASES.has(data.phase) ? (data.phase as UpdateInstallState["phase"]) : current.phase;
    const total = data.total === null ? null : Number.isFinite(data.total) ? Number(data.total) : current.total;
    current = {
      ...current,
      phase,
      asset: data.asset ?? current.asset,
      version: data.version ?? current.version,
      bytes: Number.isFinite(data.bytes) ? Math.max(0, Number(data.bytes)) : current.bytes,
      total,
      verified: data.verified === "sha256" || data.verified === "none" ? data.verified : current.verified,
      message: data.message ?? current.message,
      problem: data.problem ?? current.problem,
      ...(FINAL_PHASES.has(phase) ? { endedAt: Date.now() } : {}),
    };
    onState(current);
  };

  onState(current);
  let subscription: NativeSubscription | null = null;
  try {
    if (plugin.addListener) subscription = await Promise.resolve(plugin.addListener("installProgress", apply));
  } catch {
    // Progress is an aid. A bridge that cannot report it can still install the verified download.
  }
  try {
    const result = await plugin.install({ url: plan.url, sha256: plan.sha256, version: plan.version, name: plan.asset });
    apply({ ...result, phase: result.phase && PHASES.has(result.phase) ? result.phase : "staged", verified: "sha256" });
    if (!FINAL_PHASES.has(current.phase)) apply({ phase: "staged", verified: "sha256" });
    return current;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const cancelled = current.phase === "cancelled" || /cancel/i.test(message);
    current = {
      ...current,
      phase: cancelled ? "cancelled" : "failed",
      problem: cancelled ? null : message,
      endedAt: Date.now(),
    };
    onState(current);
    return current;
  } finally {
    try {
      await subscription?.remove();
    } catch {}
  }
}

/** Stops a native download; the package installer is never interrupted once it is open. */
export async function cancelAndroidInstall(plugin: NativeInstallerPlugin | null = nativeAndroidInstaller()): Promise<void> {
  try {
    await plugin?.cancel();
  } catch {}
}

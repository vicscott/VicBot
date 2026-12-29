import { chooseInstallerAsset } from "../src/release-asset";
import type { UpdateHostView } from "../src/types";

export interface UpdateAsset {
  name: string;
  url: string;
  /** The release's published SHA-256, when the feed names one. */
  sha256?: string | null;
}

export type ClientPlatform = "android" | "ios" | "windows" | "macos" | "linux" | "unknown";

/** Capacitor injects this global in the native Android/iOS wrapper. */
function nativePlatform(): ClientPlatform | null {
  const cap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  const platform = cap?.getPlatform?.();
  return platform === "android" || platform === "ios" ? platform : null;
}

export function clientPlatform(ua = globalThis.navigator?.userAgent ?? "", platform: string = globalThis.navigator?.platform ?? ""): ClientPlatform {
  const native = nativePlatform();
  if (native) return native;
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(platform) && (globalThis.navigator?.maxTouchPoints ?? 0) > 1)) return "ios";
  if (/Win/i.test(platform) || /Windows/i.test(ua)) return "windows";
  if (/Mac/i.test(platform)) return "macos";
  if (/Linux|X11/i.test(platform)) return "linux";
  return "unknown";
}

const score = (name: string, target: ClientPlatform): number => {
  const lower = name.toLowerCase();
  if (target === "android") return lower.endsWith(".apk") ? 100 : 0;
  if (target === "ios") return lower.endsWith(".ipa") ? 100 : 0;
  if (target === "windows") return /\.(exe|msi)$/.test(lower) ? 100 : 0;
  if (target === "macos") {
    if (!lower.endsWith(".dmg")) return 0;
    if (lower.includes("universal")) return 90;
    // Safari does not expose the CPU architecture reliably. Do not send an Intel Mac an arm64-only
    // installer (or vice versa); the release page lets the person choose the right one.
    return lower.includes("arm64") || lower.includes("x64") || lower.includes("aarch64") ? 0 : 70;
  }
  if (target === "linux") return /\.(tar\.gz|appimage|deb|rpm)$/.test(lower) ? 100 : 0;
  return 0;
};

/** The download for this client, or null when only another platform's installer was published. */
export function clientReleaseAsset(assets: readonly UpdateAsset[], target = clientPlatform()): UpdateAsset | null {
  return assets
    .map((asset) => ({ asset, score: score(asset.name, target) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)[0]?.asset ?? null;
}

/**
 * Whether a name is a system installer for a host platform.
 *
 * Only used for a host view old enough to omit its CPU. A current daemon reports `arch`, and the
 * shared ranking used by both sides decides which installer is the right one.
 */
function installerFor(name: string, platform: string): boolean {
  const lower = name.toLowerCase();
  if (platform === "darwin") return lower.endsWith(".dmg");
  if (platform === "win32") return lower.endsWith(".exe") || lower.endsWith(".msi");
  return lower.endsWith(".appimage");
}

/** A host view from a daemon old enough to omit `arch` is still usable; it just cannot rank by CPU. */
export type HostInstallView = Pick<UpdateHostView, "kind" | "platform" | "binaryAsset"> & { arch?: string | null };

/**
 * The release asset this host would install, or null when the release publishes none.
 *
 * A self-install replaces a program, so the button must not be offered on the strength of a version
 * number alone: a release can be newer and still have no file for this machine. The daemon ranks the
 * same asset list by the host's CPU, so the page can name the exact file before the download starts.
 */
export function hostDownloadAsset(
  assets: readonly UpdateAsset[],
  host: HostInstallView | null | undefined,
): UpdateAsset | null {
  if (!host) return null;
  // A compiled install fetches one exact file name, which the release workflow publishes verbatim.
  if (host.kind === "binary") return assets.find((asset) => asset.name === host.binaryAsset) ?? null;
  if (host.kind !== "installer") return null;
  if (host.arch) return chooseInstallerAsset(assets, host.platform, host.arch);
  // A daemon from before the host view carried its CPU still names the platform; choose the first
  // installer of that kind rather than showing no button at all.
  return assets.find((asset) => installerFor(asset.name, host.platform)) ?? null;
}

/** The name of the asset above, for callers that only need to know whether one exists. */
export function hostInstallAsset(
  assets: readonly UpdateAsset[],
  host: HostInstallView | null | undefined,
): string | null {
  return hostDownloadAsset(assets, host)?.name ?? null;
}

/** The browser platform a node `process.platform` value corresponds to. */
export function hostClientPlatform(platform: string): ClientPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "unknown";
}

const INLINE_MARKDOWN: [RegExp, string][] = [
  [/!?\[([^\]]*)\]\([^)]*\)/g, "$1"],
  [/\*\*([^*]+)\*\*/g, "$1"],
  [/__([^_]+)__/g, "$1"],
  [/\*([^*]+)\*/g, "$1"],
  [/`([^`]+)`/g, "$1"],
  [/~~([^~]+)~~/g, "$1"],
];

/**
 * A published download's name: an installer extension, or one of the daemon binaries.
 *
 * Both are install guidance rather than news, and the banner already offers the right one for this
 * device, so repeating the names only pushes aside what actually changed.
 */
const INSTALLER_FILE = /\.(dmg|pkg|exe|msi|apk|ipa|zip|tar\.gz|appimage)\b|\bvicbot-(darwin|linux|windows)-(arm64|x64|aarch64)\b/i;

export interface ReleaseNoteOptions {
  /** How many lines the banner has room for. */
  limit?: number;
  /** The longest single line, in characters. */
  maxChars?: number;
  /** The tag being announced; a heading that only repeats it is dropped. */
  version?: string | null;
}

/**
 * A release body as the banner can show it.
 *
 * A GitHub release body is Markdown written for its own page: heading marks, bold, backticks, links,
 * and — in this project's releases — the whole install guide for every platform. The banner is one
 * short block under "new version available", so the marks come off, the link keeps its text, a
 * heading that merely repeats the version the banner already states is dropped, and the list stops
 * after a few lines. The release link is where the rest lives.
 */
export function releaseNoteLines(notes: string | null | undefined, opts: ReleaseNoteOptions = {}): string[] {
  const limit = opts.limit ?? 4;
  const maxChars = opts.maxChars ?? 220;
  const version = (opts.version ?? "").trim().replace(/^v/i, "").toLowerCase();
  if (!notes) return [];
  const out: string[] = [];
  // A wrapped continuation belongs to the bullet above it. When that bullet was install guidance, its
  // continuation is too, even though it names no file and looks like a sentence.
  let skipContinuation = false;
  let inFence = false;
  for (const raw of notes.split(/\r?\n/)) {
    const source = raw.trim();
    if (source.startsWith("```")) {
      inFence = !inFence;
      // Prose after a command block still belongs to the step that block belongs to.
      skipContinuation = true;
      continue;
    }
    if (!source) continue;
    // A shell block is a command to run on some other machine, never a change to read about.
    if (inFence) continue;
    // A heading is a label on the release page. The banner is not a page, so the label is dropped
    // rather than shown as a line with nothing under it.
    if (/^#{1,6}\s/.test(source)) {
      skipContinuation = false;
      continue;
    }
    // Numbered items in these bodies are setup steps ("1. 在电脑端允许监听…"), the same content as the
    // filenames the banner already replaces with a button.
    if (/^\d+[.)]\s/.test(source)) {
      skipContinuation = true;
      continue;
    }
    const startsBullet = /^[-*+]\s+/.test(source);
    if (skipContinuation && !startsBullet) continue;
    if (startsBullet) skipContinuation = false;
    // A horizontal rule is a separator, not a sentence.
    if (/^[-*_=~\s]+$/.test(source)) continue;
    let line = source.replace(/^[-*+]\s+/, "").replace(/^>\s*/, "");
    for (const [pattern, replacement] of INLINE_MARKDOWN) line = line.replace(pattern, replacement);
    line = line.replace(/\s+/g, " ").trim();
    if (!line) continue;
    // "VicBot v1.4.2 — 全平台安装包" says nothing the banner does not already say in its first line.
    if (version && /^vicbot/i.test(line) && line.toLowerCase().includes(version)) continue;
    // A line naming an installer file is the install guide. The banner already offers the right asset
    // for this device, so repeating the filenames only buries what actually changed.
    if (INSTALLER_FILE.test(line)) {
      skipContinuation = true;
      continue;
    }
    if (out.includes(line)) continue;
    out.push(line.length > maxChars ? line.slice(0, maxChars - 1).trimEnd() + "…" : line);
    if (out.length >= limit) break;
  }
  return out;
}

export interface UpdateAsset {
  name: string;
  url: string;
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

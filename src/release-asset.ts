/**
 * Choosing the published file a host may install.
 *
 * The daemon and the page answer the same question from the same asset list, so the ranking lives
 * here, with no Node or DOM dependency. The names are a contract with `.github/workflows/release.yml`:
 * a macOS disk image is architecture-specific, and an Intel host must never be handed an arm64 image
 * (or the reverse) just because it was the only `.dmg` in the release.
 */

export interface InstallerAsset {
  name: string;
  url: string;
  sha256?: string | null;
}

/** The CPU families a published file name can name. */
function archTokens(arch: string): string[] {
  if (arch === "arm64") return ["arm64", "aarch64"];
  if (arch === "x64") return ["x64", "amd64", "x86_64"];
  return arch ? [arch.toLowerCase()] : [];
}

const ALL_ARCH_TOKENS = ["arm64", "aarch64", "x64", "amd64", "x86_64"];

/** True when the name names this CPU, false when it names another one, null when it names neither. */
function namesArch(lowerName: string, arch: string): boolean | null {
  const tokens = archTokens(arch);
  const named = ALL_ARCH_TOKENS.filter((token) => new RegExp(`(^|[^a-z0-9])${token}([^a-z0-9]|$)`).test(lowerName));
  if (!named.length) return null;
  return named.some((token) => tokens.includes(token));
}

/**
 * The installer this host can run, or null when the release publishes none for it.
 *
 * A universal macOS build serves either CPU. A disk image that names the other CPU is not a
 * fallback: running it would fail at launch, after a download and a checksum check.
 */
export function chooseInstallerAsset<T extends InstallerAsset>(
  assets: readonly T[],
  platform: string,
  arch: string,
): T | null {
  const score = (name: string): number => {
    const lower = name.toLowerCase();
    if (platform === "darwin") {
      if (!lower.endsWith(".dmg")) return -1;
      if (lower.includes("universal")) return 30;
      const match = namesArch(lower, arch);
      if (match === true) return 40;
      if (match === false) return -1;
      return 10;
    }
    if (platform === "win32") {
      if (lower.endsWith("-setup.exe")) return 40;
      if (lower.endsWith(".msi")) return 30;
      if (lower.endsWith(".exe")) return 20;
      return -1;
    }
    if (lower.endsWith(".appimage")) {
      const match = namesArch(lower, arch);
      if (match === true) return 30;
      if (match === false) return -1;
      return 20;
    }
    return -1;
  };
  return (
    [...assets]
      .map((asset) => ({ asset, s: score(asset.name) }))
      .filter((entry) => entry.s >= 0)
      .sort((a, b) => b.s - a.s || a.asset.name.localeCompare(b.asset.name))[0]?.asset ?? null
  );
}

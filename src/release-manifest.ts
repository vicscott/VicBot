/**
 * The checksum manifest a release publishes beside its installers.
 *
 * The daemon, the page and the Android shell all answer the same question — "what bytes did the
 * release promise for this file?" — so the parser and the digest normalizer live in one module that
 * has no Node or DOM dependency.
 */

/** A download larger than this is not a checksum manifest for this program. */
export const MAX_CHECKSUM_MANIFEST_BYTES = 1024 * 1024;

/** The names the release workflow publishes the manifest under. */
export const CHECKSUM_ASSET_NAME = /^sha256sums(\.txt)?$/i;

/**
 * A SHA-256 in the forms a release feed writes it: a bare hex digest, `sha256:<hex>` (GitHub's asset
 * digest) or abbreviated by surrounding whitespace.
 */
export function normalizeSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(value.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

/** `<sha256>  <name>` lines, as `sha256sum` and `shasum -a 256` write them. */
export function parseChecksumManifest(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (!match) continue;
    // `sha256sum` prefixes a path with `./` when it was given one; the asset name is what we match on.
    const name = match[2]!.trim().split(/[\\/]/).at(-1) ?? "";
    if (name) out.set(name, match[1]!.toLowerCase());
  }
  return out;
}

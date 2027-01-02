import { compareSemver } from "./release-version";

export const UPDATE_DAY_MS = 24 * 60 * 60_000;
export const OFFICIAL_REPO = "vicscott/VicBot";
const stable = /^v?\d+\.\d+\.\d+$/i;
const packageName = /^(?:vicbot-(?:linux|darwin)-(?:x64|arm64)|vicbot-.*\.(?:apk|ipa|dmg|exe|msi|appimage|tar\.gz))$/i;

/** Tags can precede packaging. Only published releases with uploaded installers are actionable. */
export function packagedRelease(releases: unknown, tags?: Set<string>, android = false) {
  if (!Array.isArray(releases)) throw new Error("Invalid GitHub release list");
  return releases
    .filter(
      (r) =>
        r &&
        !r.draft &&
        !r.prerelease &&
        stable.test(r.tag_name) &&
        (!tags || tags.has(r.tag_name)) &&
        Array.isArray(r.assets) &&
        r.assets.some(
          (a: { name?: string; browser_download_url?: string; state?: string; size?: number }) =>
            a &&
            (!a.state || a.state === "uploaded") &&
            a.size !== 0 &&
            packageName.test(a.name ?? "") &&
            (!android || /\.apk$/i.test(a.name ?? "")) &&
            /^https:\/\//i.test(a.browser_download_url ?? ""),
        ),
    )
    .sort((a, b) => compareSemver(b.tag_name, a.tag_name))[0];
}

export async function taggedRelease(url: string, current: string, request: typeof fetch) {
  const signal = AbortSignal.timeout(15_000);
  async function read(path: string) {
    const response = await request(path, {
      signal,
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json", "User-Agent": `VicBot/${current}` },
    });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    return response.json();
  }
  const rows = await read(url);
  if (!Array.isArray(rows)) throw new Error("Invalid GitHub tag list");
  const tags = new Set<string>(rows.map((t) => t?.name).filter((name) => typeof name === "string" && stable.test(name)));
  const latest = packagedRelease(await read(url.replace("/tags?", "/releases?")), tags);
  return latest ?? { tag_name: current, assets: [] };
}

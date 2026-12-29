import { expect, test } from "bun:test";
import type { UpdateStatus } from "../src/update";
import { checkReleaseFeed, resetUpdateState } from "../src/update";
import { androidInstallOffer, isNativeInstall, resolveAndroidInstallPlan, startAndroidInstall, type NativeInstallerPlugin } from "../ui/update-install";
import type { UpdateAsset } from "../ui/update-asset";

const APK = "VicBot-1.5.0-Android.apk";
const DIGEST = "a".repeat(64);

function status(assets: UpdateAsset[], extra: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    supported: true,
    channel: "release",
    problem: null,
    branch: null,
    upstream: "release",
    current: "v1.4.1",
    latest: "v1.5.0",
    behind: 1,
    ahead: 0,
    dirty: false,
    commits: [],
    releaseUrl: "https://github.com/vicscott/VicBot/releases/tag/v1.5.0",
    assetUrl: null,
    releaseNotes: null,
    assets,
    checkedAt: 1,
    ...extra,
  };
}

test("Android offers a one-click update only for a published, verifiable APK", () => {
  const apk = { name: APK, url: `https://example.test/${APK}`, sha256: DIGEST };
  expect(androidInstallOffer(status([apk]), true)).toMatchObject({ show: true });
  expect(androidInstallOffer(status([apk]), false)).toBeNull();
  // A desktop release has nothing for the phone, and a release without a digest or manifest is a
  // download, not a one-click install.
  expect(androidInstallOffer(status([{ name: "VicBot-1.5.0-macOS-arm64.dmg", url: "https://example.test/a.dmg" }]), true)).toMatchObject({ show: false });
  expect(androidInstallOffer(status([{ name: APK, url: `https://example.test/${APK}` }]), true)).toMatchObject({ show: false });
  expect(androidInstallOffer(status([{ name: APK, url: "http://example.test/a.apk", sha256: DIGEST }]), true)).toMatchObject({ show: false });
  // The checksum manifest beside the APK is enough; the daemon need not have attached a digest yet.
  const withSums = [
    { name: APK, url: `https://example.test/${APK}` },
    { name: "SHA256SUMS", url: "https://example.test/SHA256SUMS" },
  ];
  expect(androidInstallOffer(status(withSums), true)).toMatchObject({ show: true });
});

test("the Android banner compares the release with the app on the phone", () => {
  const globe = globalThis as { document?: unknown };
  const saved = globe.document;
  globe.document = { querySelector: () => ({ getAttribute: () => "1.5.0" }) };
  try {
    const apk = { name: APK, url: `https://example.test/${APK}`, sha256: DIGEST };
    expect(androidInstallOffer(status([apk]), true)).toMatchObject({ show: false });
  } finally {
    if (saved === undefined) delete globe.document;
    else globe.document = saved;
  }
});

test("the Android plan uses the release digest, or reads the published checksum manifest", async () => {
  const apk = { name: APK, url: `https://example.test/${APK}`, sha256: DIGEST };
  const direct = await resolveAndroidInstallPlan(status([apk]));
  expect(direct).toEqual({ asset: APK, url: apk.url, version: "1.5.0", sha256: DIGEST });

  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(`${DIGEST}  ${APK}\n`, { status: 200 });
  }) as unknown as typeof fetch;
  const withSums = [
    { name: APK, url: `https://example.test/${APK}` },
    { name: "SHA256SUMS", url: "https://example.test/SHA256SUMS" },
  ];
  await expect(resolveAndroidInstallPlan(status(withSums), { fetch: fetchImpl })).resolves.toEqual({
    asset: APK,
    url: apk.url,
    version: "1.5.0",
    sha256: DIGEST,
  });
  expect(calls).toEqual(["https://example.test/SHA256SUMS"]);
  await expect(resolveAndroidInstallPlan(status([{ name: APK, url: `https://example.test/${APK}` }]))).rejects.toThrow(/checksum/i);
});

test("the native bridge's phases are the page's install phases", async () => {
  const seen: string[] = [];
  let removed = false;
  let listener: ((data: Record<string, unknown>) => void) | null = null;
  const plugin: NativeInstallerPlugin = {
    async install() {
      listener?.({ phase: "downloading", bytes: 50, total: 100 });
      listener?.({ phase: "verifying", bytes: 100, total: 100 });
      return { phase: "staged", bytes: 100, total: 100, verified: "sha256" };
    },
    async cancel() {},
    addListener(_event, callback) {
      listener = callback as (data: Record<string, unknown>) => void;
      return { remove: async () => void (removed = true) };
    },
  };
  const final = await startAndroidInstall(
    { asset: APK, url: `https://example.test/${APK}`, version: "1.5.0", sha256: DIGEST },
    (state) => seen.push(state.phase),
    { plugin },
  );
  expect(seen).toEqual(["checking", "downloading", "verifying", "staged"]);
  expect(final).toMatchObject({ phase: "staged", asset: APK, version: "1.5.0", verified: "sha256", kind: "installer" });
  expect(isNativeInstall(final)).toBe(true);
  expect(removed).toBe(true);
});

test("a cancelled native install is reported as cancelled, not failed", async () => {
  const plugin: NativeInstallerPlugin = {
    async install() {
      throw new Error("The update download was cancelled.");
    },
    async cancel() {},
  };
  const final = await startAndroidInstall(
    { asset: APK, url: `https://example.test/${APK}`, version: "1.5.0", sha256: DIGEST },
    () => {},
    { plugin },
  );
  expect(final.phase).toBe("cancelled");
  expect(isNativeInstall(final)).toBe(true);
});

test("a release feed turns GitHub's asset digest into the SHA-256 a client verifies", async () => {
  resetUpdateState();
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(
      JSON.stringify({
        tag_name: "v9.9.0",
        assets: [
          {
            name: APK,
            browser_download_url: `https://example.test/${APK}`,
            digest: `sha256:${DIGEST}`,
          },
          { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const found = await checkReleaseFeed({ feedUrl: "https://updates.example.test/latest.json", currentVersion: "1.4.1", fetch: fetchImpl });
  expect(found.assets?.find((asset) => asset.name === APK)?.sha256).toBe(DIGEST);
  // The digest was in the feed, so the checksum manifest is not fetched again.
  expect(calls).toEqual(["https://updates.example.test/latest.json"]);
});

test("a custom release manifest can list direct assets with their digests", async () => {
  resetUpdateState();
  const fetchImpl = (async () =>
    new Response(
      JSON.stringify({
        version: "9.9.0",
        assets: [{ name: APK, url: `https://example.test/${APK}`, sha256: DIGEST }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  const found = await checkReleaseFeed({ feedUrl: "https://updates.example.test/manifest.json", currentVersion: "1.4.1", fetch: fetchImpl });
  expect(found.assets).toEqual([{ name: APK, url: `https://example.test/${APK}`, sha256: DIGEST }]);
});

test("a feed without asset digests borrows the release's checksum manifest", async () => {
  resetUpdateState();
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("SHA256SUMS")) return new Response(`${DIGEST}  ${APK}\n`, { status: 200 });
    return new Response(
      JSON.stringify({
        tag_name: "v9.9.0",
        assets: [
          { name: APK, browser_download_url: `https://example.test/${APK}` },
          { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const found = await checkReleaseFeed({ feedUrl: "https://updates.example.test/latest.json", currentVersion: "1.4.1", fetch: fetchImpl });
  expect(found.assets?.find((asset) => asset.name === APK)?.sha256).toBe(DIGEST);
  expect(calls).toEqual(["https://updates.example.test/latest.json", "https://example.test/SHA256SUMS"]);
});

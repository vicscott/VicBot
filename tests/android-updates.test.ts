import { expect, test } from "bun:test";
import { ANDROID_RELEASE_FEED, androidReleaseStatus, checkStandaloneAndroidRelease } from "../ui/android-updates";

const APK = "VicBot-1.5.1-Android.apk";
const DIGEST = "b".repeat(64);

function githubRelease(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: "v1.5.1",
    html_url: "https://github.com/vicscott/VicBot/releases/tag/v1.5.1",
    body: "## VicBot v1.5.1\n\n- Fixed the update check.",
    assets: [
      {
        name: APK,
        browser_download_url: `https://github.com/vicscott/VicBot/releases/download/v1.5.1/${APK}`,
        digest: `sha256:${DIGEST}`,
      },
      {
        name: "SHA256SUMS",
        browser_download_url: "https://github.com/vicscott/VicBot/releases/download/v1.5.1/SHA256SUMS",
      },
    ],
    ...overrides,
  };
}

test("an unpaired phone reads GitHub's latest release and its APK digest", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(githubRelease()), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const status = await checkStandaloneAndroidRelease({ currentVersion: "1.5.0", fetch: fetchImpl, now: 42 });
  expect(calls.map((call) => call.url)).toEqual([ANDROID_RELEASE_FEED]);
  expect(calls[0]?.init?.cache).toBe("no-store");
  expect(status).toMatchObject({
    supported: true,
    channel: "release",
    problem: null,
    current: "v1.5.0",
    latest: "v1.5.1",
    behind: 1,
    releaseUrl: "https://github.com/vicscott/VicBot/releases/tag/v1.5.1",
    checkedAt: 42,
  });
  expect(status.assets).toEqual([
    {
      name: APK,
      url: `https://github.com/vicscott/VicBot/releases/download/v1.5.1/${APK}`,
      sha256: DIGEST,
    },
    {
      name: "SHA256SUMS",
      url: "https://github.com/vicscott/VicBot/releases/download/v1.5.1/SHA256SUMS",
    },
  ]);
});

test("the phone is not offered a release it already runs", () => {
  const status = androidReleaseStatus(githubRelease(), "1.5.1");
  expect(status.behind).toBe(0);
  expect(status.latest).toBe("v1.5.1");
  expect(androidReleaseStatus(githubRelease(), "1.5.2").behind).toBe(0);
});

test("a release feed without a per-asset digest keeps the checksum manifest for the bridge", () => {
  const data = githubRelease({
    assets: [
      { name: APK, browser_download_url: `https://example.test/${APK}` },
      { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
    ],
  });
  const status = androidReleaseStatus(data, "1.5.0");
  expect(status.assets).toEqual([
    { name: APK, url: `https://example.test/${APK}` },
    { name: "SHA256SUMS", url: "https://example.test/SHA256SUMS" },
  ]);
  expect(status.assetUrl).toBe(`https://example.test/${APK}`);
});

test("a custom manifest may carry sha256 directly", () => {
  const status = androidReleaseStatus({
    version: "1.5.1",
    assets: [{ name: APK, url: `https://example.test/${APK}`, sha256: DIGEST }],
  }, "1.5.0");
  expect(status.latest).toBe("v1.5.1");
  expect(status.assets[0]).toEqual({ name: APK, url: `https://example.test/${APK}`, sha256: DIGEST });
});

test("an unreachable release feed is reported, not thrown into the first screen", async () => {
  const fetchImpl = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  const status = await checkStandaloneAndroidRelease({ currentVersion: "1.5.0", fetch: fetchImpl });
  expect(status.behind).toBe(0);
  expect(status.latest).toBeNull();
  expect(status.problem).toContain("offline");
});

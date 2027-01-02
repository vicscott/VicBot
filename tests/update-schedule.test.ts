import { afterEach, beforeEach, expect, test } from "bun:test";
import { Store, useStore, db } from "../src/store";
import { checkPackages, checkReleaseFeed, resetUpdateState, updateIntervalMs, updateTick, UPDATE_ENV_KEYS } from "../src/update";
import { installTargetFor } from "../src/update-install";
import { UPDATE_DAY_MS } from "../src/tagged-release";
import { checkStandaloneAndroidRelease } from "../ui/android-updates";

const env = new Map(UPDATE_ENV_KEYS.map((key) => [key, process.env[key]]));
beforeEach(() => {
  for (const key of UPDATE_ENV_KEYS) delete process.env[key];
  resetUpdateState();
  useStore(new Store(":memory:"));
});
afterEach(() => {
  for (const [key, value] of env) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetUpdateState();
});
const asset = {
  name: "VicBot-9.10.0-Android.apk",
  browser_download_url: "https://example.org/app.apk",
  digest: `sha256:${"a".repeat(64)}`,
};
const release = { tag_name: "v9.10.0", assets: [asset] };
const releases = [
  { ...release, tag_name: "v9.9.0" },
  { ...release, tag_name: "v11.0.0", draft: true },
  { ...release, tag_name: "v12.0.0", prerelease: true },
  { ...release, tag_name: "v13.0.0-beta" },
  { ...release, tag_name: "v14.0.0", assets: [{ ...asset, name: "SHA256SUMS" }] },
  release,
];
function fixture(calls: string[], rows = releases) {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    return Response.json(url.includes("/tags?") ? rows.map((r) => ({ name: r.tag_name })) : [...rows, { ...release, tag_name: "v20.0.0" }]);
  }) as typeof fetch;
}
test("opening, concurrent windows and daemon startup share a lookup; daily boundary checks again", async () => {
  const calls: string[] = [];
  const opts = { fetch: fixture(calls) };
  const now = Date.now();
  expect(updateIntervalMs()).toBe(UPDATE_DAY_MS);
  const [first, second] = await Promise.all([checkPackages(now, opts), checkPackages(now, opts)]);
  expect(first).toBe(second);
  expect(first.latest).toBe("v9.10.0");
  expect(calls[0]).toBe("https://api.github.com/repos/vicscott/VicBot/tags?per_page=100");
  await checkPackages(now + 5000, opts);
  expect(await updateTick(now + UPDATE_DAY_MS - 1, opts)).toBeNull();
  expect(calls).toHaveLength(2);
  expect((await updateTick(now + UPDATE_DAY_MS, opts))?.behind).toBe(1);
  expect(calls).toHaveLength(4);
  expect(
    db()
      .cards({ open: true })
      .filter((c) => c.kind === "update"),
  ).toHaveLength(1);
  await checkPackages(now + UPDATE_DAY_MS + 120000, opts);
  expect(calls).toHaveLength(6);
});
test("disabled checks do no network work; explicit checks still work", async () => {
  process.env.VICBOT_UPDATE_CHECK = "0";
  const calls: string[] = [];
  const opts = { fetch: fixture(calls) };
  await checkPackages(Date.now(), opts);
  await updateTick(Date.now(), opts);
  expect(calls).toHaveLength(0);
  expect((await checkPackages(Date.now(), opts, true)).behind).toBe(1);
});
test("empty tags, missing packages, equal and older versions do not offer installation", async () => {
  for (const rows of [[], releases.slice(1, -1), [release]]) {
    for (const currentVersion of ["9.10.0", "10.0.0"]) {
      expect((await checkReleaseFeed({ fetch: fixture([], rows), currentVersion })).behind).toBe(0);
    }
  }
  expect((await checkReleaseFeed({ fetch: fixture([], releases.slice(1, -1)), currentVersion: "1.0.0" })).behind).toBe(0);
});
test("network errors never offer installation or replace the Bun runtime", async () => {
  const result = await checkPackages(Date.now(), { fetch: (async () => new Response("", { status: 403 })) as unknown as typeof fetch });
  expect(result.problem).toContain("403");
  expect(result.behind).toBe(0);
  expect(installTargetFor().kind).toBe("none");
});
test("standalone Android selects a stable tagged APK", async () => {
  const result = await checkStandaloneAndroidRelease({
    currentVersion: "1.0.0",
    fetch: (async () => Response.json(releases)) as unknown as typeof fetch,
  });
  expect(result.latest).toBe("v9.10.0");
  expect(result.behind).toBe(1);
});

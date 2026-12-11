import { afterEach, beforeEach, expect, test } from "bun:test";
import { bus } from "../src/bus";
import { feedbackRows, feedbackTick, setFeedbackSender, submitFeedback } from "../src/feedback";
import { Store, db, useStore } from "../src/store";
import {
  blockedReason,
  checkForUpdate,
  checkReleaseFeed,
  compareSemver,
  offerUpdate,
  pickReleaseAsset,
  resetUpdateState,
  updateIntervalMs,
  updateTick,
  type UpdateStatus,
} from "../src/update";

const saved = process.env.VICBOT_AGENTLY_CLI;
const savedFeed = process.env.VICBOT_UPDATE_FEED_URL;
const savedInterval = process.env.VICBOT_UPDATE_INTERVAL_MINUTES;
const savedCheck = process.env.VICBOT_UPDATE_CHECK;

beforeEach(() => {
  useStore(new Store(":memory:"));
  resetUpdateState();
});

afterEach(() => {
  setFeedbackSender(null);
  resetUpdateState();
  if (saved === undefined) delete process.env.VICBOT_AGENTLY_CLI;
  else process.env.VICBOT_AGENTLY_CLI = saved;
  if (savedFeed === undefined) delete process.env.VICBOT_UPDATE_FEED_URL;
  else process.env.VICBOT_UPDATE_FEED_URL = savedFeed;
  if (savedInterval === undefined) delete process.env.VICBOT_UPDATE_INTERVAL_MINUTES;
  else process.env.VICBOT_UPDATE_INTERVAL_MINUTES = savedInterval;
  if (savedCheck === undefined) delete process.env.VICBOT_UPDATE_CHECK;
  else process.env.VICBOT_UPDATE_CHECK = savedCheck;
});

test("feedback is stored, mailed with only what was typed, and redacts shaped secrets", async () => {
  const mails: { to: string; subject: string; body: string }[] = [];
  setFeedbackSender(async (to, subject, body) => void mails.push({ to, subject, body }));
  const r = await submitFeedback({ text: "The board is great. my password is hunter22", contact: "me@example.com", page: "#home" }, "local");
  expect(r).toMatchObject({ delivered: true, status: "sent", mailto: null });
  expect(mails).toHaveLength(1);
  expect(mails[0]!.to).toContain("@");
  expect(mails[0]!.subject).toStartWith("VicBot feedback: The board is great.");
  expect(mails[0]!.body).toContain("Contact: me@example.com");
  expect(mails[0]!.body).not.toContain("hunter22");
  expect(feedbackRows("sent")).toHaveLength(1);
});

test("a failed send stays pending with a mailto fallback and is retried by the timer", async () => {
  let fail = true;
  const mails: string[] = [];
  setFeedbackSender(async (_to, subject) => {
    if (fail) throw new Error("network down");
    mails.push(subject);
  });
  const r = await submitFeedback({ text: "Dark mode please" }, "local");
  expect(r.delivered).toBe(false);
  expect(r.status).toBe("pending");
  expect(r.mailto).toStartWith("mailto:");
  expect(decodeURIComponent(r.mailto!)).toContain("Dark mode please");
  fail = false;
  await feedbackTick(Date.now() + 11 * 60 * 1000);
  expect(mails).toHaveLength(1);
  expect(feedbackRows("pending")).toEqual([]);
});

test("feedback input is validated and rate limited", async () => {
  setFeedbackSender(async () => undefined);
  await expect(submitFeedback({ text: "  " }, "local")).rejects.toThrow("write some feedback");
  await expect(submitFeedback({ text: "hi", contact: "not an email" }, "local")).rejects.toThrow("email address");
  await expect(submitFeedback({ text: "x".repeat(5001) }, "local")).rejects.toThrow("5000");
  for (let i = 0; i < 10; i++) await submitFeedback({ text: `note ${i}` }, "local");
  await expect(submitFeedback({ text: "one more" }, "local")).rejects.toThrow("too much feedback");
});

test("an update is applied only as a clean fast-forward", () => {
  const base: UpdateStatus = { supported: true, channel: "git", problem: null, branch: "main", upstream: "origin/main", current: "a", latest: "b", behind: 2, ahead: 0, dirty: false, commits: [], checkedAt: 1 };
  expect(blockedReason(base)).toBeNull();
  expect(blockedReason({ ...base, behind: 0 })).toBe("already up to date");
  expect(blockedReason({ ...base, dirty: true })).toContain("uncommitted");
  expect(blockedReason({ ...base, ahead: 1 })).toContain("local commit");
  expect(blockedReason({ ...base, channel: "release" })).toContain("download");
  expect(blockedReason({ ...base, supported: false, problem: "not a git checkout" })).toBe("not a git checkout");
});

test("semver comparison and platform release asset picker choose the right installer", () => {
  expect(compareSemver("v1.2.0", "1.1.9")).toBeGreaterThan(0);
  expect(compareSemver("0.1.0", "0.1.0")).toBe(0);
  expect(compareSemver("0.1.0-beta.1", "0.1.0")).toBeLessThan(0);
  expect(compareSemver("2.0.0", "1.99.99")).toBeGreaterThan(0);

  const assets = [
    { name: "VicBot-0.2.0-macos-arm64.dmg", browser_download_url: "https://example.test/mac-arm64.dmg" },
    { name: "VicBot-0.2.0-macos-x64.dmg", browser_download_url: "https://example.test/mac-x64.dmg" },
    { name: "VicBot-0.2.0-win-x64.exe", browser_download_url: "https://example.test/win-x64.exe" },
    { name: "VicBot-0.2.0-linux-x64.tar.gz", browser_download_url: "https://example.test/linux-x64.tar.gz" },
  ];
  expect(pickReleaseAsset(assets, "darwin", "arm64")).toBe("https://example.test/mac-arm64.dmg");
  expect(pickReleaseAsset(assets, "win32", "x64")).toBe("https://example.test/win-x64.exe");
  expect(pickReleaseAsset(assets, "linux", "x64")).toBe("https://example.test/linux-x64.tar.gz");
});

test("release feed check pushes live SSE update events and opens one update card per version", async () => {
  const pushed: UpdateStatus[] = [];
  const off = bus.on((m) => {
    if (m.type === "update") pushed.push(m.status);
  });

  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        tag_name: "v9.9.0",
        html_url: "https://github.com/example/vicbot/releases/tag/v9.9.0",
        body: "- Add WeCom KF bridge\n- Add automatic push updates",
        assets: [
          { name: "VicBot-9.9.0-macos-arm64.dmg", browser_download_url: "https://github.com/example/vicbot/releases/download/v9.9.0/VicBot-9.9.0-macos-arm64.dmg" },
          { name: "VicBot-9.9.0-linux-x64.tar.gz", browser_download_url: "https://github.com/example/vicbot/releases/download/v9.9.0/VicBot-9.9.0-linux-x64.tar.gz" },
          { name: "VicBot-9.9.0-win-x64.exe", browser_download_url: "https://github.com/example/vicbot/releases/download/v9.9.0/VicBot-9.9.0-win-x64.exe" },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;

  try {
    process.env.VICBOT_UPDATE_FEED_URL = "https://updates.example.test/latest.json";
    process.env.VICBOT_UPDATE_INTERVAL_MINUTES = "15";
    expect(updateIntervalMs()).toBe(15 * 60_000);

    const status = await checkForUpdate({ fetch: mockFetch });
    expect(status.channel).toBe("release");
    expect(status.behind).toBe(1);
    expect(status.latest).toBe("v9.9.0");
    expect(status.releaseUrl).toContain("releases/tag/v9.9.0");
    expect(status.assetUrl).toContain("VicBot-9.9.0");
    expect(status.assets).toHaveLength(3);
    expect(status.assets?.map((a) => a.name)).toContain("VicBot-9.9.0-win-x64.exe");
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.latest).toBe("v9.9.0");

    // Calling offerUpdate twice for the same version opens only one card.
    offerUpdate(status);
    offerUpdate(status);
    const cards = db().cards().filter((c) => c.kind === "update");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.title).toContain("v9.9.0");

    // Offering a newer release retires the older update card.
    offerUpdate({ ...status, latest: "v9.10.0" });
    const open = db().cards({ open: true }).filter((c) => c.kind === "update");
    expect(open).toHaveLength(1);
    expect(open[0]!.title).toContain("v9.10.0");

    // updateTick respects interval throttling.
    const firstTick = await updateTick(Date.now() + 20 * 60_000, { fetch: mockFetch });
    expect(firstTick?.latest).toBe("v9.9.0");
    const throttled = await updateTick(Date.now() + 21 * 60_000, { fetch: mockFetch });
    expect(throttled).toBeNull();

    // Up-to-date feed returns behind=0.
    const same = await checkReleaseFeed({
      feedUrl: "https://updates.example.test/latest.json",
      currentVersion: "9.9.0",
      fetch: mockFetch,
    });
    expect(same.behind).toBe(0);
  } finally {
    off();
  }
});

import { beforeEach, expect, test } from "bun:test";
import { cancelScanLink, openScanLinks, pollScanLink, resetScanLinks, settleScanLink, startScanLink } from "../src/link-session";

beforeEach(() => resetScanLinks());

test("a scan offer carries a QR for its URL and polls as pending until the connector settles it", async () => {
  const offer = await startScanLink({
    provider: "feishu",
    url: "https://open.feishu.cn/open-apis/authen/v1/authorize?state=abc",
    instruction: "Scan with Feishu.",
  });
  expect(offer.qr.startsWith("data:image/png;base64,")).toBe(true);
  expect(offer.code).toBeNull();
  expect(offer.expiresAt).toBeGreaterThan(Date.now());
  expect(await pollScanLink("feishu", offer.id)).toMatchObject({ state: "pending" });
  settleScanLink(offer.id, { state: "done", value: { openId: "ou_1" } });
  expect(await pollScanLink("feishu", offer.id)).toMatchObject({ state: "done", value: { openId: "ou_1" } });
});

test("a finished scan is readable once, so a side effect cannot be repeated", async () => {
  const offer = await startScanLink({ provider: "x", url: "https://twitter.com/i/oauth2/authorize?x=1", instruction: "Scan." });
  settleScanLink(offer.id, { state: "done" });
  expect((await pollScanLink("x", offer.id)).state).toBe("done");
  expect((await pollScanLink("x", offer.id)).state).toBe("expired");
});

test("one connector cannot poll or cancel another's scan", async () => {
  const offer = await startScanLink({ provider: "telegram", url: "https://t.me/bot?start=abc", instruction: "Scan." });
  expect((await pollScanLink("x", offer.id)).state).toBe("expired");
  expect(cancelScanLink("feishu", offer.id)).toBe(false);
  expect(openScanLinks("telegram")).toHaveLength(1);
});

test("the connector's check runs at most once per poll, and its error becomes the session's state", async () => {
  let calls = 0;
  const offer = await startScanLink({
    provider: "outlook",
    url: "https://microsoft.com/devicelogin",
    code: "ABCD-1234",
    instruction: "Open the page.",
    check: async () => {
      calls += 1;
      await Bun.sleep(5);
      return calls === 1 ? { state: "pending" } : { state: "done", value: { account: "me@example.com" } };
    },
  });
  const [first, second] = await Promise.all([pollScanLink("outlook", offer.id), pollScanLink("outlook", offer.id)]);
  expect(calls).toBe(1);
  expect(first.state).toBe("pending");
  expect(second.state).toBe("pending");
  expect((await pollScanLink("outlook", offer.id)).value).toEqual({ account: "me@example.com" });

  const failing = await startScanLink({
    provider: "outlook",
    url: "https://microsoft.com/devicelogin",
    instruction: "Open the page.",
    check: async () => {
      throw new Error("the sign-in code expired");
    },
  });
  expect(await pollScanLink("outlook", failing.id)).toMatchObject({ state: "error", detail: "the sign-in code expired" });
});

test("an expired session says so instead of reporting a stale success", async () => {
  const offer = await startScanLink({ provider: "x", url: "https://x.com/i/oauth2/authorize", instruction: "Scan.", ttlMs: 30_000 });
  settleScanLink(offer.id, { state: "done" });
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    expect((await pollScanLink("x", offer.id)).state).toBe("expired");
    expect(openScanLinks("x")).toHaveLength(0);
  } finally {
    Date.now = realNow;
  }
});

test("only an http(s) or t.me link becomes a QR", async () => {
  await expect(startScanLink({ provider: "x", url: "javascript:alert(1)", instruction: "no" })).rejects.toThrow();
});

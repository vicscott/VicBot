import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetScanLinks } from "../src/link-session";
import { fileSelectedShares } from "../src/share-inbox";
import { routes } from "../src/server";
import { canonicalShareUrl, collectShared, planReply, sendPlannedReply, shareDedupeKey } from "../src/social";
import { db, Store, useStore } from "../src/store";
import { handleXCallback, saveXClient, setXInstalled, startXScan } from "../src/x";

/**
 * The social module, end to end against a synthetic X API.
 *
 * Nothing here talks to X, Xiaohongshu or any other network: the account is connected through the
 * real OAuth scan path with `fetch` stubbed to a fake provider, so the test proves the same code a
 * person runs, and a Xiaohongshu test asserts that no request was made at all.
 */

const XHS_TAIL = "复制本条信息，打开【小红书】App查看精彩内容！";
const XHS_SHORT = "https://xhslink.com/a/bCdEfG";
const XHS_FULL = "https://www.xiaohongshu.com/explore/6578abcdef0123456789abcd?xsec_token=AB&xsec_source=pc_share";

let dir = "";
const realFetch = globalThis.fetch;
const env = { ...process.env };

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

let calls: Call[] = [];
let authorId = "u-9";
let postText = "随访复核口诀：先对齐样本标签，再看批次效应。";

/** A fake X API: OAuth, the account, one readable post, and a reply. */
function stubX(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string") {
      body = init.body.startsWith("{") ? (JSON.parse(init.body) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(init.body));
    }
    calls.push({ url, method, body });
    if (url.includes("/oauth2/token")) return Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 7200 });
    if (url.includes("/users/me")) return Response.json({ data: { id: "u-me", username: "vicbot", name: "Vic" } });
    if (method === "POST" && url.endsWith("/tweets")) return Response.json({ data: { id: "reply-1" } });
    if (url.includes("/tweets/404")) return Response.json({ detail: "Could not find tweet with id: 404" }, { status: 404 });
    const tweet = /\/tweets\/(\d+)/.exec(url);
    if (tweet) {
      return Response.json({
        data: { id: tweet[1], text: postText, created_at: "2026-02-01T00:00:00Z", author_id: authorId },
        includes: { users: [{ id: authorId, username: "ada", name: "Ada Lovelace" }] },
      });
    }
    if (url.includes("/tweets")) return Response.json({ data: [] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
}

/** Connect the account through the real scan and callback, so reads use the stored token. */
async function connect(): Promise<void> {
  await saveXClient({ clientId: "client-1234567" });
  const offer = await startXScan();
  await handleXCallback("code-1", new URL(offer.url).searchParams.get("state")!);
}

const posts = (): Call[] => calls.filter((call) => call.method === "POST" && call.url.endsWith("/tweets"));

beforeEach(() => {
  useStore(new Store(":memory:"));
  dir = mkdtempSync(join(tmpdir(), "vicbot-social-"));
  process.env.VICBOT_X_DIR = dir;
  process.env.VICBOT_X_API = "https://x.test/2";
  process.env.VICBOT_X_TOKEN_URL = "https://x.test/oauth2/token";
  process.env.VICBOT_X_AUTHORIZE_URL = "https://x.test/i/oauth2/authorize";
  delete process.env.VICBOT_X_CLIENT_ID;
  delete process.env.VICBOT_X_CLIENT_SECRET;
  setXInstalled(true);
  resetScanLinks();
  calls = [];
  authorId = "u-9";
  postText = "随访复核口诀：先对齐样本标签，再看批次效应。";
  stubX();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

test("同一个帖子换个主机、换些跟踪参数只算一个地址；短链不被猜成整链", () => {
  const shared = [
    "https://x.com/ada/status/42?s=20&t=abcdef",
    "https://twitter.com/Ada/status/42",
    "https://mobile.x.com/ada/status/42/",
  ];
  expect(shared.map((url) => shareDedupeKey("x", url))).toEqual(["x:42", "x:42", "x:42"]);
  expect(canonicalShareUrl("x", shared[0]!)).toBe("https://x.com/ada/status/42");

  expect(canonicalShareUrl("xiaohongshu", XHS_FULL)).toBe("https://www.xiaohongshu.com/explore/6578abcdef0123456789abcd");
  expect(shareDedupeKey("xiaohongshu", XHS_FULL)).toBe("xhs:6578abcdef0123456789abcd");
  // A short link has no id until the page is opened, and this product never opens it.
  expect(canonicalShareUrl("xiaohongshu", `${XHS_SHORT}?xsec_token=AB`)).toBe(XHS_SHORT);
  expect(shareDedupeKey("xiaohongshu", XHS_SHORT)).not.toBe(shareDedupeKey("xiaohongshu", XHS_FULL));
});

test("转发 X 帖子：先读到作者，再带着作者与原帖地址入库", async () => {
  await connect();
  const outcome = await collectShared("这条值得留\nhttps://twitter.com/someone/status/42?s=20");

  expect(outcome.needsSelection).toBe(false);
  expect(outcome.saved).toBe(1);
  const row = outcome.results[0]!;
  expect(row.saved).toBe(true);
  expect(row.created).toBe(true);
  expect(row.shared).toBe("https://twitter.com/someone/status/42?s=20");
  // The address and the attribution come from X, not from the sharer's link.
  expect(row.url).toBe("https://x.com/ada/status/42");
  expect(row.item!.url).toBe("https://x.com/ada/status/42");
  expect(row.item!.authors).toEqual(["Ada Lovelace", "@ada"]);
  expect(row.item!.tags).toContain("x");
  expect(row.item!.note).toContain("Ada Lovelace (@ada)");
  expect(row.item!.note).toContain("https://x.com/ada/status/42");
  expect(row.item!.note).toContain(postText);
  expect(row.item!.title).toContain("随访复核口诀");

  const asked = calls.find((call) => call.url.includes("/tweets/42"));
  expect(asked!.url).toContain("expansions=author_id");
  expect(db().countSavedSources()).toBe(1);
});

test("a Telegram bookmark and a later X read share one library id even if the handle changed", async () => {
  const filed = await fileSelectedShares({ channel: "telegram", text: "https://twitter.com/old_handle/status/42?s=20" }, { device: "test", scope: "standard" });
  expect(filed.filed).toHaveLength(1);
  expect(calls).toHaveLength(0);
  await connect();
  const saved = await collectShared("https://x.com/ada/status/42");
  expect(saved.results[0]!.item?.id).toBe(filed.filed[0]!.item.id);
  expect(db().savedSources()).toHaveLength(1);
  expect(db().savedSources()[0]?.url).toBe("https://x.com/ada/status/42");
  expect(db().savedSources()[0]?.authors).toContain("@ada");
});

test("同一帖子再转发一次只合并，不会多出一行", async () => {
  await connect();
  await collectShared("https://twitter.com/ada/status/42?s=20");
  const again = await collectShared("https://x.com/ada/status/42");

  expect(again.saved).toBe(1);
  expect(again.results[0]!.created).toBe(false);
  expect(db().countSavedSources()).toBe(1);
  expect(db().savedSourceByUrl("https://x.com/ada/status/42")!.id).toBe((await collectShared("https://x.com/ada/status/42")).results[0]!.item!.id);
});

test("小红书分享只按链接与文案收藏，页面一次都没打开", async () => {
  const paste = `随访复核口诀：先对齐样本标签\n${XHS_SHORT}\n${XHS_TAIL}`;
  const outcome = await collectShared(paste);

  expect(outcome.saved).toBe(1);
  const row = outcome.results[0]!;
  expect(row.kind).toBe("xiaohongshu");
  expect(row.item!.url).toBe(XHS_SHORT);
  expect(row.item!.title).toBe("随访复核口诀：先对齐样本标签");
  expect(row.item!.tags).toContain("xiaohongshu");
  expect(row.item!.note).toContain("随访复核口诀：先对齐样本标签");
  expect(row.item!.note).not.toContain("打开【小红书】");
  expect(row.item!.originDetail).toContain("was not fetched");
  // No provider was called at all: not an X read, not a Xiaohongshu fetch, not a short-link expansion.
  expect(calls).toEqual([]);
});

test("一条消息带多个 X 帖子时，不选就不读也不存", async () => {
  await connect();
  const paste = "两个都看看\nhttps://x.com/ada/status/42\nhttps://x.com/ada/status/43";
  const outcome = await collectShared(paste);

  expect(outcome.needsSelection).toBe(true);
  expect(outcome.saved).toBe(0);
  expect(outcome.shares.map((share) => share.url)).toEqual(["https://x.com/ada/status/42", "https://x.com/ada/status/43"]);
  expect(calls.filter((call) => call.url.includes("/tweets/"))).toEqual([]);
  expect(db().countSavedSources()).toBe(0);

  const picked = await collectShared(paste, { only: [2] });
  expect(picked.saved).toBe(1);
  expect(picked.results[0]!.index).toBe(2);
  expect(picked.results[0]!.item!.url).toBe("https://x.com/ada/status/43");
  await expect(collectShared(paste, { only: [9] })).rejects.toThrow(/between 1 and 2/);
});

test("读不到就不存：未连接时给出可行动的原因，而不是存一条没有作者的链接", async () => {
  const outcome = await collectShared("https://x.com/ada/status/42");

  expect(outcome.saved).toBe(0);
  expect(outcome.results[0]!.item).toBeNull();
  expect(outcome.results[0]!.reason).toContain("not connected");
  expect(db().countSavedSources()).toBe(0);
});

test("回复先出计划：目标、原文和确认码，不发", async () => {
  await connect();
  const plan = await planReply("https://twitter.com/ada/status/42?s=20", "  这段值得跟进  ");

  expect(plan.sent).toBe(false);
  expect(plan.target.url).toBe("https://x.com/ada/status/42");
  expect(plan.target.author).toMatchObject({ username: "ada", name: "Ada Lovelace" });
  expect(plan.text).toBe("这段值得跟进");
  expect(plan.confirm).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}$/);
  expect(plan.next).toContain(`--confirm ${plan.confirm}`);
  // A plan is a read: the only writes are to the fake provider's read endpoints.
  expect(posts()).toEqual([]);

  await expect(planReply("https://x.com/ada", "hi")).rejects.toThrow(/post's own link/);
});

test("没有确认码、确认码不匹配、目标换了人，都不发", async () => {
  await connect();
  const text = "这段值得跟进";
  const plan = await planReply("https://x.com/ada/status/42", text);

  await expect(sendPlannedReply({ ref: "https://x.com/ada/status/42", text, confirm: "" })).rejects.toThrow(/never sent without a confirmation code/);
  await expect(sendPlannedReply({ ref: "https://x.com/ada/status/42", text, confirm: "0000-0000" })).rejects.toThrow(/does not match/);
  await expect(sendPlannedReply({ ref: "https://x.com/ada/status/42", text: `${text}。`, confirm: plan.confirm })).rejects.toThrow(/does not match/);
  expect(posts()).toEqual([]);

  const sent = await sendPlannedReply({ ref: "https://x.com/ada/status/42", text, confirm: plan.confirm });
  expect(sent).toMatchObject({ sent: true, id: "reply-1", url: "https://x.com/vicbot/status/reply-1" });
  expect(sent.target.url).toBe("https://x.com/ada/status/42");
  expect(posts()).toHaveLength(1);
  expect(posts()[0]!.body).toEqual({ text, reply: { in_reply_to_tweet_id: "42" } });
});

test("计划与发送之间帖子换了作者：旧确认码失效，什么也不发", async () => {
  await connect();
  const text = "这段值得跟进";
  const plan = await planReply("https://x.com/ada/status/42", text);

  authorId = "u-impostor";
  await expect(sendPlannedReply({ ref: "https://x.com/ada/status/42", text, confirm: plan.confirm })).rejects.toThrow(/does not match/);
  expect(posts()).toEqual([]);
});

test("a reply expires at five minutes and a changed original post needs review", async () => {
  await connect();
  const ref = "42", text = "Thanks";
  const plan = await planReply(ref, text, { now: () => 100 });
  expect(plan.expiresAt).toBe(300100);
  const input = { ref, text, confirm: plan.confirm };
  await expect(sendPlannedReply(input, { now: () => plan.expiresAt })).rejects.toThrow(/expired/);
  const fresh = await planReply(ref, text);
  postText += " (edited)";
  await expect(sendPlannedReply({ ...input, confirm: fresh.confirm })).rejects.toThrow(/does not match/);
  expect(posts()).toHaveLength(0);
});

test("concurrent confirmation and a retry after an uncertain send cannot send twice", async () => {
  await connect();
  const ref = "42", text = "Thanks";
  const { confirm } = await planReply(ref, text);
  const input = { ref, text, confirm };
  const attempts = await Promise.allSettled([sendPlannedReply(input), sendPlannedReply(input)]);
  expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
  expect(posts()).toHaveLength(1);
  const retry = { ref, text, confirm: (await planReply(ref, text)).confirm };
  await expect(sendPlannedReply(retry, { send: async () => { throw new Error("timeout"); } })).rejects.toThrow(/timeout/);
  await expect(sendPlannedReply(retry)).rejects.toThrow(/used/);
  expect(posts()).toHaveLength(1);
});

test("两个真实入口都接到同一个模块", async () => {
  await connect();
  const r = routes() as unknown as Record<string, { POST?: (req: Request, server: never) => Promise<Response> }>;
  const local = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const post = (path: string, body: unknown) =>
    Object.assign(
      new Request(`http://127.0.0.1:7420${path}`, { method: "POST", headers: { host: "127.0.0.1:7420", "content-type": "application/json" }, body: JSON.stringify(body) }),
      { params: {} },
    );

  // The X entry: read, then save — the same module the channels call.
  const read = await r["/v1/market/x"]!.POST!(post("/v1/market/x", { type: "read", ref: "https://x.com/ada/status/42" }), local);
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ post: { id: "42", url: "https://x.com/ada/status/42" } });

  const saved = await r["/v1/market/x"]!.POST!(post("/v1/market/x", { type: "save", ref: "https://x.com/ada/status/42" }), local);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ created: true, item: { url: "https://x.com/ada/status/42" }, target: { author: { username: "ada" } } });

  const plan = await r["/v1/market/x"]!.POST!(post("/v1/market/x", { type: "reply-plan", ref: "https://x.com/ada/status/42", text: "好的" }), local);
  expect(plan.status).toBe(200);
  const planBody = (await plan.json()) as { sent: boolean; confirm: string };
  expect(planBody.sent).toBe(false);
  expect(posts()).toEqual([]);

  const refused = await r["/v1/market/x"]!.POST!(post("/v1/market/x", { type: "reply", ref: "https://x.com/ada/status/42", text: "好的" }), local);
  expect(refused.status).toBe(409);
  expect(posts()).toEqual([]);

  const sent = await r["/v1/market/x"]!.POST!(post("/v1/market/x", { type: "reply", ref: "https://x.com/ada/status/42", text: "好的", confirm: planBody.confirm }), local);
  expect(sent.status).toBe(200);
  expect(posts()).toHaveLength(1);

  // The unified entry: one paste, one library row, and the same canonical address as the X entry.
  const social = await r["/v1/social"]!.POST!(post("/v1/social", { text: `标题行\n${XHS_SHORT}\n${XHS_TAIL}`, tags: ["methods"] }), local);
  expect(social.status).toBe(200);
  const outcome = (await social.json()) as { saved: number; results: { item: { url: string; tags: string[] } }[] };
  expect(outcome.saved).toBe(1);
  expect(outcome.results[0]!.item.url).toBe(XHS_SHORT);
  expect(outcome.results[0]!.item.tags).toContain("methods");
  expect(db().countSavedSources()).toBe(2);
});

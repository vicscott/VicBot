import { afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHarnesses } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import {
  decryptWechat,
  encryptWechat,
  encryptedReplyXml,
  handleWechatRequest,
  newWechatState,
  parseWechatMessage,
  splitWechatText,
  tagValue,
  textReplyXml,
  verifyWechatSignature,
  wechatSignature,
  wechatSender,
} from "../src/wechat";
import { safeWechatError, wechatConfig, wechatProblem, wechatReady, type WechatConfig } from "../src/wechat-config";
import { readWechatArticle } from "../src/wechat-article";
import { ensureMemory } from "../src/wake/memory";
import type { WechatArticle } from "../src/wechat-article";

setDefaultTimeout(15_000);

const AES_KEY = randomBytes(32).toString("base64").slice(0, 43);
const APP_ID = "wx_test_app";
const TOKEN = "wechat-test-token";
const TS = "1700000000";
const NOW = () => Number(TS) * 1000;
const NONCE = "nonce123";
const OPENID = "openid_owner";
let msgSeq = 0;
let previousMemory: string | undefined;

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
});

beforeEach(() => {
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  process.env.VICBOT_MEMORY_DIR = mkdtempSync(join(tmpdir(), "vicbot-wechat-"));
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
});

function cfg(over: Partial<WechatConfig> = {}): WechatConfig {
  return {
    token: TOKEN,
    aesKey: null,
    appId: null,
    appSecret: null,
    openIds: new Set([OPENID]),
    publicHost: "callback.test",
    callbackHost: "127.0.0.1",
    callbackPort: 0,
    path: "/wechat",
    api: "http://wechat.test",
    requireSafe: false,
    allowPublicBind: false,
    readArticles: false,
    ...over,
  };
}

function message(text: string, over: { from?: string; type?: string; msgId?: string; title?: string; description?: string; url?: string } = {}): string {
  const id = over.msgId ?? `m${++msgSeq}`;
  const fields = [
    "<ToUserName><![CDATA[gh_account]]></ToUserName>",
    `<FromUserName><![CDATA[${over.from ?? OPENID}]]></FromUserName>`,
    `<CreateTime>${TS}</CreateTime>`,
    `<MsgType><![CDATA[${over.type ?? "text"}]]></MsgType>`,
  ];
  if ((over.type ?? "text") === "link") {
    fields.push(`<Title><![CDATA[${over.title ?? ""}]]></Title>`);
    fields.push(`<Description><![CDATA[${over.description ?? ""}]]></Description>`);
    fields.push(`<Url><![CDATA[${over.url ?? ""}]]></Url>`);
  } else fields.push(`<Content><![CDATA[${text}]]></Content>`);
  fields.push(`<MsgId>${id}</MsgId>`);
  return `<xml>${fields.join("")}</xml>`;
}

function signedPost(xml: string, cfgIn: WechatConfig): Request {
  const signature = wechatSignature(cfgIn.token, TS, NONCE);
  return new Request(`http://callback.test/wechat?timestamp=${TS}&nonce=${NONCE}&signature=${signature}`, {
    method: "POST",
    headers: { host: "callback.test", "content-type": "text/xml" },
    body: xml,
  });
}

async function post(xml: string, cfgIn: WechatConfig, deps = {}): Promise<Response> {
  return handleWechatRequest(signedPost(xml, cfgIn), cfgIn, newWechatState(), { now: NOW, deadlineMs: 5000, ...deps });
}

async function replyText(res: Response): Promise<string> {
  const xml = await res.text();
  const content = tagValue(xml, "Content");
  if (content === null) throw new Error(`not a text reply: ${xml.slice(0, 200)}`);
  return content;
}

test("signature, AES envelope and AppID checks round-trip", () => {
  const plain = message("hello https://arxiv.org/abs/2401.12345");
  const encrypted = encryptWechat(plain, AES_KEY, APP_ID);
  expect(decryptWechat(encrypted, AES_KEY, APP_ID)).toBe(plain);
  expect(() => decryptWechat(encrypted, AES_KEY, "wx_other")).toThrow(/another AppID/);
  const signature = wechatSignature(TOKEN, TS, NONCE, encrypted);
  expect(verifyWechatSignature(TOKEN, TS, NONCE, encrypted, signature)).toBe(true);
  // Flip the first hex digit to a different one; replacing it with a fixed "0" left the signature
  // unchanged whenever it already started with "0" (about one run in sixteen).
  const tampered = (signature.startsWith("0") ? "1" : "0") + signature.slice(1);
  expect(verifyWechatSignature(TOKEN, TS, NONCE, encrypted, tampered)).toBe(false);
  expect(() => tagValue('<!DOCTYPE x><xml><FromUserName><![CDATA[a]]></FromUserName></xml>', "FromUserName")).toThrow(/declarations/);
});

test("GET verification works in plaintext and safe mode, and rejects a bad host", async () => {
  const plain = cfg();
  const signature = wechatSignature(plain.token, TS, NONCE);
  const ok = await handleWechatRequest(
    new Request(`http://callback.test/wechat?timestamp=${TS}&nonce=${NONCE}&signature=${signature}&echostr=hello`),
    plain,
    newWechatState(),
    { now: NOW },
  );
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe("hello");

  const echostr = encryptWechat("safe-ok", AES_KEY, APP_ID);
  const safe = cfg({ aesKey: AES_KEY, appId: APP_ID });
  const msgSig = wechatSignature(safe.token, TS, NONCE, echostr);
  const safeRes = await handleWechatRequest(
    new Request(`http://callback.test/wechat?timestamp=${TS}&nonce=${NONCE}&msg_signature=${msgSig}&echostr=${encodeURIComponent(echostr)}`),
    safe,
    newWechatState(),
    { now: NOW },
  );
  expect(safeRes.status).toBe(200);
  expect(await safeRes.text()).toBe("safe-ok");

  const bad = await handleWechatRequest(new Request("http://elsewhere.test/wechat?timestamp=1&nonce=2&signature=x&echostr=y"), plain);
  expect(bad.status).toBe(403);
});

test("a text post is saved, recalled and briefed; the same MsgId does not start a second task", async () => {
  const c = cfg();
  const xml = message("Interesting new paper https://arxiv.org/abs/2401.12345 #RAG", { msgId: "dedupe-1" });
  const first = await post(xml, c);
  expect(first.status).toBe(200);
  const text = await replyText(first);
  expect(text).toMatch(/Saved:/);
  expect(text).toContain("Briefing #");
  expect(db().tasks().length).toBe(1);
  const taskId = db().tasks()[0]!.id;

  const second = await post(xml, c);
  expect(await replyText(second)).toBe(text);
  expect(db().tasks().length).toBe(1);
  expect(db().tasks()[0]!.id).toBe(taskId);
});

test("an encrypted post gets an encrypted reply in safe mode", async () => {
  const c = cfg({ aesKey: AES_KEY, appId: APP_ID });
  const inner = message("paper: https://arxiv.org/abs/2402.00001 #test");
  const encrypted = encryptWechat(inner, AES_KEY, APP_ID);
  const outer = `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`;
  const msgSig = wechatSignature(c.token, TS, NONCE, encrypted);
  const req = new Request(`http://callback.test/wechat?timestamp=${TS}&nonce=${NONCE}&encrypt_type=aes&msg_signature=${msgSig}`, {
    method: "POST",
    headers: { host: "callback.test", "content-type": "text/xml" },
    body: outer,
  });
  const res = await handleWechatRequest(req, c, newWechatState(), { now: NOW, deadlineMs: 5000 });
  expect(res.status).toBe(200);
  const body = await res.text();
  const replyEncrypt = tagValue(body, "Encrypt");
  expect(replyEncrypt).toBeTruthy();
  const reply = decryptWechat(replyEncrypt!, AES_KEY, APP_ID);
  expect(tagValue(reply, "Content")).toMatch(/Saved:/);
  expect(tagValue(reply, "ToUserName")).toBe(OPENID);
});

test("unknown OpenIDs get their id and are never processed", async () => {
  const c = cfg({ openIds: new Set(["someone_else"]) });
  const res = await post(message("https://arxiv.org/abs/2401.12345", { from: "stranger" }), c);
  expect(await replyText(res)).toContain("stranger");
  expect(db().tasks()).toEqual([]);

  const empty = cfg({ openIds: new Set() });
  const res2 = await post(message("https://arxiv.org/abs/2401.12345"), empty);
  expect(await replyText(res2)).toContain("allowlist is empty");
  expect(db().tasks()).toEqual([]);
});

test("a WeChat article card is read; a real paper link is saved and briefed", async () => {
  const c = cfg();
  const url = "https://mp.weixin.qq.com/s/example";
  const article: WechatArticle = {
    url,
    title: "A new retrieval method",
    excerpt: "The authors introduce a new retrieval method and link the paper.",
    paperUrl: "https://arxiv.org/abs/2403.00003",
    fetched: true,
    note: null,
  };
  const res = await post(
    message("", { type: "link", title: article.title ?? "", description: "Read the paper", url }),
    c,
    { article: async () => article, readArticle: true },
  );
  const text = await replyText(res);
  expect(text).toContain("Saved:");
  expect(text).toContain("arxiv.org/abs/2403.00003");
  expect(text).toContain("WeChat article:");
  const tasks = db().tasks();
  expect(tasks.length).toBe(1);
  expect(tasks[0]!.id).toBeTruthy();
});

test("an article without a paper link is saved as a post and starts no briefing", async () => {
  const c = cfg();
  const url = "https://mp.weixin.qq.com/s/no-paper";
  const article: WechatArticle = {
    url,
    title: "A commentary",
    excerpt: "No paper link here.",
    paperUrl: null,
    fetched: true,
    note: null,
  };
  const res = await post(message("", { type: "link", title: article.title ?? "", description: "Commentary", url }), c, {
    article: async () => article,
    readArticle: true,
  });
  const text = await replyText(res);
  expect(text).toContain("No paper link found");
  expect(db().tasks()).toEqual([]);
  const saved = db().savedSources(10)[0]!;
  expect(saved.url).toBe(url);
  expect(saved.title).toBe("A commentary");
});

test("a paper link elsewhere in the forwarded text is saved instead of the article URL", async () => {
  const c = cfg();
  const articleUrl = "https://mp.weixin.qq.com/s/text-fallback";
  const paperUrl = "https://example.org/paper-fallback";
  const article: WechatArticle = {
    url: articleUrl,
    title: "An article whose page has no extractable paper link",
    excerpt: "The page could not be read.",
    paperUrl: null,
    fetched: false,
    note: "HTTP 503",
  };
  const res = await post(message(`${articleUrl} ${paperUrl} #fallback`), c, {
    article: async () => article,
    readArticle: true,
  });
  const text = await replyText(res);
  expect(text).toContain("Saved:");
  expect(text).toContain(paperUrl);
  expect(text).toContain("WeChat article:");
  expect(db().tasks().length).toBe(1);
  const saved = db().savedSources(10)[0]!;
  expect(saved.url).toBe(paperUrl);
  expect(saved.url).not.toBe(articleUrl);
});

test("an article page is fetched only with /read or the account opt-in", async () => {
  const c = cfg();
  const url = "https://mp.weixin.qq.com/s/opt-in";
  const paperUrl = "https://arxiv.org/abs/2406.00006";
  let calls = 0;
  const article: WechatArticle = {
    url,
    title: "A paper introduced in an article",
    excerpt: "The paper is linked below.",
    paperUrl,
    fetched: true,
    note: null,
  };
  const fetchArticle = async () => {
    calls += 1;
    return article;
  };

  const unread = await post(message("", { type: "link", title: article.title ?? "", description: "Read it", url }), c, {
    article: fetchArticle,
    readArticle: false,
  });
  expect(calls).toBe(0);
  const unreadText = await replyText(unread);
  expect(unreadText).toContain("Article page not read");
  expect(db().savedSources(10)[0]!.url).toBe(url);
  expect(db().tasks()).toEqual([]);

  const read = await post(message(`/read ${url}`), c, { article: fetchArticle, readArticle: false });
  expect(calls).toBe(1);
  expect(await replyText(read)).toContain(paperUrl);
  expect(db().tasks().length).toBe(1);
});

test("stale signed requests are refused and safe mode can be required", async () => {
  const c = cfg();
  const stale = await handleWechatRequest(signedPost(message("https://arxiv.org/abs/2406.00007"), c), c, newWechatState(), {
    now: () => NOW() + 301_000,
  });
  expect(stale.status).toBe(400);

  const safe = cfg({ requireSafe: true, aesKey: AES_KEY, appId: APP_ID });
  const plain = await handleWechatRequest(signedPost(message("https://arxiv.org/abs/2406.00008"), safe), safe, newWechatState(), {
    now: NOW,
  });
  expect(plain.status).toBe(400);
  expect(await plain.text()).toContain("Safe mode required");
});

test("the Host check compares the port and the config refuses a public bind without opt-in", async () => {
  const c = cfg({ publicHost: "callback.test" });
  const mismatched = await handleWechatRequest(
    new Request(`http://callback.test:7421/wechat?timestamp=${TS}&nonce=${NONCE}&signature=x&echostr=y`, {
      headers: { host: "callback.test:7421" },
    }),
    c,
    newWechatState(),
    { now: NOW },
  );
  expect(mismatched.status).toBe(403);

  expect(wechatProblem(cfg({ callbackHost: "0.0.0.0" }))).toContain("VICBOT_WECHAT_ALLOW_PUBLIC_BIND");
  expect(wechatProblem(cfg({ callbackHost: "10.0.0.5" }))).toBeNull();
  expect(wechatProblem(cfg({ requireSafe: true, aesKey: null }))).toContain("VICBOT_WECHAT_REQUIRE_SAFE");
});

test("/paper save skips the briefing, and a non-WeChat paper link uses the ordinary path", async () => {
  const c = cfg();
  const save = await post(message("/paper save https://arxiv.org/abs/2404.00004 #save"), c);
  expect(await replyText(save)).toContain("Saved:");
  expect(db().tasks()).toEqual([]);

  const direct = await post(message("https://example.org/paper-direct #direct"), c);
  expect(await replyText(direct)).toContain("Saved:");
  expect(db().tasks().length).toBe(1);
});

test("the article reader extracts a paper link, a title and a short excerpt", async () => {
  const html = `<!doctype html><html><head><title>Article title</title><meta property="og:title" content="A WeChat article"><meta property="og:description" content="Short description"></head><body><div id="js_content"><p>Body text</p><a href="https://arxiv.org/abs/2405.00005">阅读原文</a></div></body></html>`;
  const article = await readWechatArticle("https://mp.weixin.qq.com/s/reader", {
    fetch: (async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
  });
  expect(article.fetched).toBe(true);
  expect(article.title).toBe("A WeChat article");
  expect(article.paperUrl).toBe("https://arxiv.org/abs/2405.00005");
  expect(article.excerpt).toContain("Short description");
  expect(article.url).toBe("https://mp.weixin.qq.com/s/reader");
});

test("the article reader refuses redirects away from WeChat and reports fetch failures", async () => {
  const away = await readWechatArticle("https://mp.weixin.qq.com/s/redirect", {
    fetch: (async () => new Response("", { status: 302, headers: { location: "https://evil.test/x" } })) as unknown as typeof fetch,
  });
  expect(away.fetched).toBe(false);
  expect(away.note).toContain("redirected away");

  const fail = await readWechatArticle("https://mp.weixin.qq.com/s/fail", {
    fetch: (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch,
  });
  expect(fail.fetched).toBe(false);
  expect(fail.note).toContain("HTTP 503");
});

test("customer-service messages split by UTF-8 bytes and use the configured API", async () => {
  const long = "段落。\n\n".repeat(400) + "end";
  const parts = splitWechatText(long);
  expect(parts.length).toBeGreaterThan(1);
  for (const part of parts) expect(Buffer.byteLength(part, "utf8")).toBeLessThanOrEqual(1800);
  expect(parts.join("")).toContain("end");

  const calls: { url: string; body: unknown }[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/cgi-bin/token")) return Response.json({ access_token: "tok", expires_in: 7200 });
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ errcode: 0, errmsg: "ok" });
  }) as unknown as typeof fetch;
  const c = cfg({ appId: APP_ID, appSecret: "secret", api: "http://wechat.test" });
  const send = wechatSender(c, { fetch: fakeFetch })!;
  expect(await send(OPENID, "hello")).toBe(true);
  expect(calls[0]!.url).toContain("/cgi-bin/message/custom/send?access_token=tok");
  expect(calls[0]!.body).toMatchObject({ touser: OPENID, msgtype: "text", text: { content: "hello" } });
});

test("wechat config reads the environment and never needs a secret to be considered configured", () => {
  const saved = { ...process.env };
  try {
    process.env.VICBOT_WECHAT_TOKEN = "tok";
    process.env.VICBOT_WECHAT_PUBLIC_HOST = "callback.example.com";
    process.env.VICBOT_WECHAT_OPENIDS = "a,b";
    delete process.env.VICBOT_WECHAT_AES_KEY;
    const c = wechatConfig()!;
    expect(c.publicHost).toBe("callback.example.com");
    expect(c.openIds.size).toBe(2);
    expect(wechatProblem(c)).toBeNull();
    expect(wechatReady()).toBe(true);
    expect(safeWechatError(c, new Error("token tok leaked"))).toContain("[redacted]");

    process.env.VICBOT_WECHAT_PUBLIC_HOST = "";
    expect(wechatProblem(wechatConfig())).toContain("VICBOT_WECHAT_PUBLIC_HOST");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test("a text reply is well-formed and escapes CDATA terminators", async () => {
  const xml = textReplyXml("to", "from", "a ]]> b", 123);
  expect(tagValue(xml, "Content")).toBe("a ]]> b");
  expect(tagValue(xml, "ToUserName")).toBe("to");
  expect(tagValue(encryptedReplyXml("e", "s", "1", "n"), "Nonce")).toBe("n");
  expect(parseWechatMessage(message("hello")).content).toBe("hello");
});

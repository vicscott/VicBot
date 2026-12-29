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
import { findPaperLink, readWechatArticle, wechatArticleFromHtml } from "../src/wechat-article";
import { wechatInbox } from "../src/wechat-intake";
import { clearLookupCache } from "../src/lookup";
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
const PAPER_ACTOR = { device: "wechat:test", scope: "standard" as const };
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
    chat: false,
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

// Callback tests exercise routing and delivery with an unavailable catalog. Dedicated
// metadata tests inject their own responses. Keep the real callback deadline intact.
const offlineCatalog = { request: async () => new Response("", { status: 404 }) };

async function post(xml: string, cfgIn: WechatConfig, deps = {}): Promise<Response> {
  return handleWechatRequest(signedPost(xml, cfgIn), cfgIn, newWechatState(), { now: NOW, deadlineMs: 5000, lookup: offlineCatalog, ...deps });
}

async function postWithState(xml: string, cfgIn: WechatConfig, state: ReturnType<typeof newWechatState>, deps = {}): Promise<Response> {
  return handleWechatRequest(signedPost(xml, cfgIn), cfgIn, state, { now: NOW, deadlineMs: 5000, lookup: offlineCatalog, ...deps });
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
  const res = await handleWechatRequest(req, c, newWechatState(), { now: NOW, deadlineMs: 5000, lookup: offlineCatalog });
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
  expect(text).toContain("No paper link was selected");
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
  expect(saved.title).toBe(article.title);
});

test("a parsed article with a direct paper link saves evidence and starts separate tasks", async () => {
  const c = cfg({ readArticles: true });
  const url = "https://mp.weixin.qq.com/s/structured-paper";
  const html = `<html><head>
      <meta property="og:title" content="公众号文章标题">
      <meta name="citation_title" content="A real paper title">
      <meta name="citation_author" content="Ada Lovelace">
      <meta name="citation_doi" content="10.1234/structured">
      </head><body><div id="js_content">
      <h1>研究问题</h1><p>研究探讨证据选择能否改善检索回答的准确性和可靠性。</p>
      <h1>方法</h1><p>研究使用公开问答数据集比较两种检索方法，并报告准确率。</p>
      <h1>结果</h1><p>新方法将准确率从百分之六十提高到百分之七十五。</p>
      <h1>结论</h1><p>证据选择能够改善检索质量，但结论仍需外部验证。</p>
      <a href="https://doi.org/10.1234/structured">阅读原文</a>
      </div></body></html>`;
  const article = await readWechatArticle(url, {
    fetch: (async () => new Response(html, { headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
  });
  expect(c.readArticles).toBe(true);
  const result = await wechatInbox(url, { allowCatalog: false }, PAPER_ACTOR, {
    article: async () => article,
    readArticle: true,
    lookup: {
      request: async () => { throw new Error("a direct paper URL must not need recovery"); },
      lookupHost: async () => [{ address: "public-ip" }],
    },
  });
  expect(result.paperFound).toBe(true);
  expect(result.item.articlePaper?.title).toBe("A real paper title");
  expect(result.item.articleEvidence?.length).toBeGreaterThanOrEqual(4);
  expect(result.item.articleMetadata?.title).toBe("公众号文章标题");
  expect(result.understandingTask?.meta.articleUnderstanding).toBe(result.item.id);
  expect(result.task).not.toBeNull();
  expect(db().savedSource(result.item.id)?.articleEvidence?.length).toBeGreaterThanOrEqual(4);
});

test("a standard-scope article skips catalog requests when paper recovery is needed", async () => {
  const url = "https://mp.weixin.qq.com/s/no-catalog";
  const parsed = wechatArticleFromHtml(`<html><head><meta property="og:title" content="单细胞测序质量控制综述"></head><body><div id="js_content"><p>本文讨论单细胞测序质量控制、空间转录组和数据校正方法。</p></div></body></html>`, url);
  let calls = 0;
  const result = await wechatInbox(url, { brief: false }, PAPER_ACTOR, {
    article: async () => parsed,
    readArticle: true,
    lookup: { request: async () => { calls += 1; throw new Error("no catalog request expected"); } },
  });
  expect(calls).toBe(0);
  expect(result.paperFound).toBe(false);
  expect(result.item.articleRecovery?.reason).toContain("skipped");
  expect(result.item.articleRecovery?.queries.some((query) => query.startsWith("topic:"))).toBe(true);
  expect(parsed.record?.metadata.title).toBe("单细胞测序质量控制综述");
});

test("opted-in title recovery needs full scope even when explicit identifier lookup is allowed", async () => {
  const url = "https://mp.weixin.qq.com/s/recovery-scope";
  const parsed = wechatArticleFromHtml(`<html><head><meta property="og:title" content="A recovery scope test"></head><body><div id="js_content"><p>This article has enough body text to recover but no academic metadata.</p></div></body></html>`, url);
  let calls = 0;
  const lookup = { lookupHost: async () => [{address:'93.184.216.34'}],
    request: async () => { calls += 1; return new Response("unexpected"); } };
  const skipped = await wechatInbox(url, { brief: false, allowCatalog: true }, PAPER_ACTOR, { article: async () => parsed, readArticle: true, lookup });
  expect(calls).toBe(0);
  expect(skipped.recoveryStatus).toBe("not_found");
  expect(skipped.item.articleRecovery?.reason).toContain("full scope");
  await wechatInbox(url, {brief:false, allowRecovery:true}, PAPER_ACTOR, {article:async()=>parsed, readArticle:true, lookup});
  expect(calls).toBe(0);
  clearLookupCache();
  let resolutions = 0;
  await wechatInbox(url, {brief:false, allowRecovery:true}, {device:'test',scope:'full'}, {
    article:async()=>parsed, readArticle:true, lookup:{...lookup,lookupHost:async()=>{resolutions++;return [{address:'127.0.0.1'}];}},
  });
  expect(resolutions).toBeGreaterThan(0);
  expect(calls).toBe(0);
  // Failed lookups are cached for the same query. Exercise the public path independently.
  clearLookupCache();
  const recovered = await wechatInbox(url, { brief: false, allowRecovery: true }, { device: "test", scope: "full" }, { article: async () => parsed, readArticle: true, lookup });
  expect(calls).toBeGreaterThan(0);
  expect(recovered.item.articleRecovery?.queries.length).toBeGreaterThan(0);
});

test("a read WeChat card keeps its Chinese title, commentary and tags", async () => {
  const url = "https://mp.weixin.qq.com/s/chinese-card";
  const paperUrl = "https://arxiv.org/abs/2408.00008";
  const article: WechatArticle = {
    url,
    title: "WeChat article",
    excerpt: "Page text only.",
    paperUrl,
    fetched: true,
    note: null,
  };
  const raw = [
    "Title: 单细胞代谢重编程的新机制",
    "作者评论：这项工作把代谢和免疫连接起来，值得细读。#单细胞 #Metabolism",
    url,
  ].join("\n");
  const result = await wechatInbox(raw, { brief: false }, PAPER_ACTOR, {
    article: async () => article,
    readArticle: true,
  });
  expect(result.paperFound).toBe(true);
  expect(result.item.url).toBe(paperUrl);
  expect(result.item.title).toBe("单细胞代谢重编程的新机制");
  expect(result.item.note).toContain("作者评论：这项工作把代谢和免疫连接起来，值得细读。");
  expect(result.item.note).toContain("#单细胞");
  expect(result.item.note).toContain("Article excerpt (page text, unverified):");
  expect(result.item.note.split(url)).toHaveLength(2);
  expect(result.item.tags).toContain("单细胞");
  expect(result.item.tags).toContain("metabolism");
  expect(db().tasks()).toEqual([]);
});

test("an article without a paper link keeps the card description and tags", async () => {
  const url = "https://mp.weixin.qq.com/s/chinese-no-paper";
  const article: WechatArticle = {
    url,
    title: "微信公众平台",
    excerpt: "The article page did not expose a paper link.",
    paperUrl: null,
    fetched: true,
    note: null,
  };
  const raw = [
    "卡片描述：这篇综述整理了肿瘤微环境中的代谢通路。#综述 #肿瘤",
    url,
  ].join("\n");
  const result = await wechatInbox(raw, { brief: false }, PAPER_ACTOR, {
    article: async () => article,
    readArticle: true,
  });
  expect(result.paperFound).toBe(false);
  expect(result.item.url).toBe(url);
  expect(result.item.title).toBe("卡片描述：这篇综述整理了肿瘤微环境中的代谢通路。");
  expect(result.item.note).toContain("卡片描述：这篇综述整理了肿瘤微环境中的代谢通路。");
  expect(result.item.note).toContain("#综述");
  expect(result.item.note.split(url)).toHaveLength(2);
  expect(result.item.tags).toContain("综述");
  expect(result.item.tags).toContain("肿瘤");
  expect(db().tasks()).toEqual([]);
});

test("a forwarded card with no commentary saves no note", async () => {
  const url = "https://mp.weixin.qq.com/s/bare-card";
  const article: WechatArticle = {
    url,
    title: "WeChat article",
    excerpt: "",
    paperUrl: null,
    fetched: false,
    note: "Article page not read; only forwarded-card metadata is available.",
  };
  const result = await wechatInbox(url, { brief: false }, PAPER_ACTOR, {
    article: async () => article,
    readArticle: true,
  });
  // The card carries a title and a link, both already on the saved row; a note repeating them would
  // read as if the person had written something.
  expect(result.item.note).toBe("");
  expect(result.item.url).toBe(url);
});

test("a paper link found in the forwarded text keeps the person's commentary and tags", async () => {
  const articleUrl = "https://mp.weixin.qq.com/s/fallback-card";
  const paperUrl = "https://example.org/paper-42.pdf";
  const article: WechatArticle = {
    url: articleUrl,
    title: "微信公众平台",
    excerpt: "",
    paperUrl: null,
    fetched: true,
    note: null,
  };
  const raw = [
    "Title: 值得关注的图神经网络论文",
    "作者评论：图卷积和注意力结合得很好 #GNN #Graph",
    `${articleUrl} ${paperUrl}`,
  ].join("\n");
  const result = await wechatInbox(raw, { brief: false }, PAPER_ACTOR, {
    article: async () => article,
    readArticle: true,
  });
  expect(result.paperFound).toBe(true);
  expect(result.item.url).toBe(paperUrl);
  expect(result.item.title).toBe("值得关注的图神经网络论文");
  expect(result.item.note).toContain("作者评论：图卷积和注意力结合得很好");
  expect(result.item.note).toContain("#GNN");
  expect(result.item.tags).toContain("gnn");
  expect(result.item.tags).toContain("graph");
});

test("DOI extraction stops before Chinese annotation and sentence punctuation", async () => {
  const html = `<html><head><title>Cell paper</title></head><body><div id="js_content"><p>论文链接：10.1016/j.ccell.2024.08.005（点击收藏）</p></div></body></html>`;
  const article = await readWechatArticle("https://mp.weixin.qq.com/s/doi-cjk", {
    fetch: (async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
  });
  expect(article.paperUrl).toBe("https://doi.org/10.1016/j.ccell.2024.08.005");
  expect(findPaperLink([], "参见 10.1038/s41586-020-2649-2。")).toBe("https://doi.org/10.1038/s41586-020-2649-2");
  expect(findPaperLink([], "参见 (10.1038/s41586-020-2649-2)")).toBe("https://doi.org/10.1038/s41586-020-2649-2");
});

test("the reader extracts msg_source_url from scripts and decodes escaped URLs", async () => {
  const doiHtml = String.raw`<html><head><title>DOI source</title></head><body><div id="js_content"><p>阅读原文</p></div><script>var msg_source_url = "http:\/\/dx.doi.org\/10.1016\/j.ccell.2024.08.005";</script></body></html>`;
  const doiArticle = await readWechatArticle("https://mp.weixin.qq.com/s/source-doi", {
    fetch: (async () => new Response(doiHtml, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
  });
  expect(doiArticle.paperUrl).toBe("https://doi.org/10.1016/j.ccell.2024.08.005");

  const escapedHtml = String.raw`<html><head><title>Escaped source</title></head><body><div id="js_content"><p>No link here.</p></div><script>var msg_source_url = "\xZZ"; var source_url = "https:\/\/www.nature.com\/articles\/s41586-020-2649-2?utm_source=\x77\x65\x63\x68\x61\x74\u0026ref=share&amp;x=1";</script></body></html>`;
  const escapedArticle = await readWechatArticle("https://mp.weixin.qq.com/s/source-escaped", {
    fetch: (async () => new Response(escapedHtml, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch,
  });
  expect(escapedArticle.paperUrl).toBe(
    "https://www.nature.com/articles/s41586-020-2649-2?utm_source=wechat&ref=share&x=1",
  );
});

test("a default /read callback queues Core once and binds the saved source", async () => {
  const xml = message("/read https://mp.weixin.qq.com/s/content-callback", { msgId: "8056" });
  const c = cfg({ readArticles: false });
  const first = await replyText(await post(xml, c));
  expect(first).toContain("已收藏");
  expect(await replyText(await post(xml, c))).toBe(first);
  expect(db().tasks()).toHaveLength(1);
  expect(db().tasks()[0]!.meta.articleSourceId).toBe(db().savedSources(2)[0]!.id);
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

test("WeChat paper intake fills catalog metadata at standard scope", async () => {
  const c = cfg();
  const lookup = {
    lookupHost: async () => [{ address: "8.8.8.8" }],
    request: async (url: string) => {
      if (!url.startsWith("https://api.openalex.org/works")) return new Response("not found", { status: 404 });
      return Response.json({
        id: "https://openalex.org/W999",
        doi: "https://doi.org/10.1056/NEJMoa2401234",
        title: "DIPLOMA-2: Adjuvant therapy in pancreatic cancer",
        publication_year: 2026,
        authorships: [{ author: { display_name: "A. Author" } }],
        primary_location: { source: { display_name: "NEJM Evidence" } },
        type: "article",
        cited_by_count: 5,
      });
    },
  };
  const res = await post(message("/paper https://doi.org/10.1056/NEJMoa2401234 #PDAC"), c, { lookup, readArticle: false });
  expect(await replyText(res)).toContain("Saved:");
  const item = db().savedSources(10)[0]!;
  expect(item.title).toBe("DIPLOMA-2: Adjuvant therapy in pancreatic cancer");
  expect(item.authors).toEqual(["A. Author"]);
  expect(item.year).toBe(2026);
  expect(item.venue).toBe("NEJM Evidence");
  expect(item.metadataSource).toBe("openalex");
  expect(item.tags).toEqual(["pdac"]);
});

test("a later /read upgrades the same article row instead of creating a duplicate", async () => {
  const c = cfg();
  const base = "https://mp.weixin.qq.com/s?__biz=MzA1&mid=265&idx=1&sn=fixture";
  const firstUrl = `${base}&chksm=first&scene=1`;
  const secondUrl = `${base}&chksm=second&scene=7`;
  const paperUrl = "https://doi.org/10.1056/NEJMoa2401234";
  const lookup = {
    lookupHost: async () => [{ address: "8.8.8.8" }],
    request: async (url: string) => {
      if (!url.startsWith("https://api.openalex.org/works")) return new Response("not found", { status: 404 });
      return Response.json({
        id: "https://openalex.org/W998",
        doi: paperUrl,
        title: "DIPLOMA-2: Adjuvant therapy in pancreatic cancer",
        publication_year: 2026,
        authorships: [{ author: { display_name: "A. Author" } }],
        primary_location: { source: { display_name: "NEJM Evidence" } },
        type: "article",
        cited_by_count: 5,
      });
    },
  };

  const card = await post(
    message("", {
      type: "link",
      title: "NEJM Evidence重磅｜DIPLOMA-2",
      description: "Long-term outcomes in pancreatic cancer #PDAC #RPD",
      url: firstUrl,
    }),
    c,
    { lookup },
  );
  expect(await replyText(card)).toContain("Saved:");
  const before = db().savedSources(10);
  expect(before).toHaveLength(1);
  expect(before[0]!.title).toBe("NEJM Evidence重磅｜DIPLOMA-2");
  expect(before[0]!.tags).toEqual(["pdac", "rpd"]);

  const article: WechatArticle = {
    url: secondUrl,
    title: "NEJM Evidence重磅｜DIPLOMA-2",
    excerpt: "The paper is linked below.",
    paperUrl,
    fetched: true,
    note: null,
  };
  const read = await post(message(`/read ${secondUrl}`), c, { article: async () => article, lookup, readArticle: false });
  expect(await replyText(read)).toContain("Already saved");
  const after = db().savedSources(10);
  expect(after).toHaveLength(1);
  expect(after[0]!.id).toBe(before[0]!.id);
  expect(after[0]!.url).toBe(paperUrl.toLowerCase());
  expect(after[0]!.articleUrl).toBe(base);
  expect(after[0]!.note).toContain("Long-term outcomes");
  expect(after[0]!.tags).toEqual(["pdac", "rpd"]);
  expect(after[0]!.authors).toEqual(["A. Author"]);
  expect(after[0]!.venue).toBe("NEJM Evidence");
  expect(db().tasks()).toHaveLength(1);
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

test("chat mode accepts another turn before the first finishes and /new starts fresh", async () => {
  const c = cfg({ chat: true });
  const state = newWechatState();

  const first = await replyText(await postWithState(message("Help me plan a quiet train trip"), c, state));
  expect(first).toContain("Working in VicBot");
  const tasks = db().tasks();
  expect(tasks).toHaveLength(1);
  expect(state.current.get(OPENID)).toBe(tasks[0]!.id);

  const follow = await replyText(await postWithState(message("Add two garden stops to that plan"), c, state));
  expect(follow).toContain("Working in VicBot");
  expect(db().tasks()).toHaveLength(2);
  const next = state.current.get(OPENID)!;
  expect(next).not.toBe(tasks[0]!.id);
  expect(db().notes(tasks[0]!.id)).toHaveLength(0);

  const status = await replyText(await postWithState(message("/status"), c, state));
  expect(status).toContain(`#${next}`);

  const unknown = await replyText(await postWithState(message("/reset"), c, state));
  expect(unknown).toContain("Unknown command");
  expect(db().tasks()).toHaveLength(2);

  const fresh = await replyText(await postWithState(message("/new Plan a train trip to Kyoto"), c, state));
  expect(fresh).toContain("Working in VicBot");
  expect(db().tasks()).toHaveLength(3);
  expect(state.current.get(OPENID)).not.toBe(next);
});

test("chat mode keeps a plain link conversational, while /paper still saves a paper", async () => {
  const c = cfg({ chat: true });
  const state = newWechatState();

  const conversational = await replyText(
    await postWithState(
      message("", { type: "link", title: "The weekly note", description: "A note to summarize", url: "https://example.com/weekly-note" }),
      c,
      state,
    ),
  );
  expect(conversational).toContain("Working in VicBot");
  expect(db().tasks()).toHaveLength(1);
  expect(db().savedSources(10)).toEqual([]);

  const paper = await replyText(await postWithState(message("/paper https://arxiv.org/abs/2407.00007 #chat-paper"), c, state));
  expect(paper).toContain("Saved:");
  expect(paper).toContain("Briefing #");
  expect(db().tasks()).toHaveLength(2);
  expect(db().savedSources(10)[0]!.url).toContain("arxiv.org/abs/2407.00007");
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
    process.env.VICBOT_WECHAT_CHAT = "1";
    delete process.env.VICBOT_WECHAT_AES_KEY;
    const c = wechatConfig()!;
    expect(c.publicHost).toBe("callback.example.com");
    expect(c.openIds.size).toBe(2);
    expect(c.chat).toBe(true);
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

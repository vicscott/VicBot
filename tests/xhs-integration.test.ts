import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { articleDetail } from "../src/article-view";
import { libraryView } from "../src/library";
import { intake } from "../src/engine/tasks";
import { handleWecomKfMessage, newWecomKfState, type WecomKfRawMessage, type WecomKfTarget } from "../src/wecom-kf";
import { prepareArticleReading } from "../src/article-intake";
import type { WecomKfConfig } from "../src/wecom-kf-config";
import { handleTelegramUpdate, newTelegramState, type Sender, type TelegramConfig, type TelegramUpdate } from "../src/telegram";
import { socialCommand } from "../src/social/cli";
import { handleXhsShareText, readSavedXhsShare, saveXhsShareText, xhsShareMessage } from "../src/social/xhs";
import { xhsShareRef } from "../src/social/xhs-ref";
import type { XhsReadResult } from "../src/social/xhs-reader";
import { db, Store, useStore } from "../src/store";

/**
 * The Xiaohongshu integration, driven only through public seams and a synthetic reader.
 *
 * No test opens a socket, sends a real message or touches a personal profile. The channel senders,
 * the reader and the CLI HTTP call are all local fakes; each test asserts the same invariants the
 * production wiring relies on: the bookmark exists before a read, the canonical row never contains a
 * signature, a failed read never claims a body, and one shared note is one library row.
 */

setDefaultTimeout(15_000);

const NOTE_ID = "6578abcdef0123456789abcd";
const FULL = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=SECRET-TOKEN&xsec_source=pc_share`;
const CANONICAL = `https://www.xiaohongshu.com/explore/${NOTE_ID}`;
const SHORT = "https://xhslink.com/a/bCdEfG";
const TAIL = "复制本条信息，打开【小红书】App查看精彩内容！";
const BODY = "第一段：先对齐样本标签，再检查批次效应。这需要保留原始采样的全部步骤。\n\n第二段：复核时要记录日期、设备和观察者。";
const IMAGES = ["https://sns-img.example.test/a.jpg?imageView2/2/w/1080", "https://sns-img.example.test/b.jpg"];

const homes: string[] = [];

beforeEach(() => {
  useStore(new Store(":memory:"));
  const home = mkdtempSync(join(tmpdir(), "vicbot-xhs-integration-"));
  homes.push(home);
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_XHS_READ_SHARES = "0";
  delete process.env.VICBOT_WECOM_READ_ARTICLES;
});

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function reader(over: Partial<XhsReadResult> = {}): { read: (url: string) => Promise<XhsReadResult>; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    read: async (url: string) => {
      urls.push(url);
      return {
        status: "ok",
        url,
        noteId: NOTE_ID,
        title: "脑影像数据申请与复核步骤",
        author: "临床研究方法笔记",
        body: BODY,
        publishedAt: "2026-02-01",
        tags: ["影像", "方法"],
        images: IMAGES,
        ...over,
      };
    },
  };
}

test("read saves the canonical link, keeps the signature private, and stores usable structured evidence", async () => {
  const fake = reader();
  const paste = `随访复核口诀：先对齐样本标签\n${FULL}\n${TAIL}`;
  const result = await handleXhsShareText(paste, { mode: "read", reader: fake.read, language: "en" });

  expect(result.saved).toBe(1);
  expect(result.reads[0]).toMatchObject({ status: "ok", read: true, author: "临床研究方法笔记", publishedAt: "2026-02-01" });
  expect(fake.urls).toEqual([FULL]);

  const rows = db().savedSources();
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect(row.url).toBe(CANONICAL);
  expect(row.title).toBe("脑影像数据申请与复核步骤");
  expect(row.note).toContain("随访复核口诀");
  expect(row.note).not.toContain("xsec_token");
  expect(row.tags).toContain("xiaohongshu");
  expect(row.tags).toContain("影像");
  expect(row.authors).toEqual(["临床研究方法笔记"]);
  expect(row.articleMetadata).toMatchObject({
    source: "page",
    author: "临床研究方法笔记",
    publishedAt: "2026-02-01",
    coverImage: IMAGES[0],
    images: IMAGES,
  });
  expect(row.articleEvidence?.[0]).toMatchObject({ section: "xhs:body" });
  expect(row.articleEvidence?.[0]?.text).toContain("第一段");
  expect(row.articleContentPath).toBeTruthy();
  expect(row.originDetail).toContain("read in the browser");
  expect(articleDetail(row.id).content).toContain("第二段");
  expect(libraryView("观察者").items.map((item) => item.id)).toContain(row.id);

  // The exact address is available to the reader, but not to a row, a list or the reply.
  expect(xhsShareRef(CANONICAL)).toBe(FULL);
  expect(JSON.stringify(db().savedSources())).not.toContain("SECRET-TOKEN");
  expect(result.reply).not.toContain("SECRET-TOKEN");
  expect(JSON.stringify(result)).not.toContain("SECRET-TOKEN");
  expect(result.reply).toContain("Saved and read the note");
});

test("a signed reading address survives unsigned shares but is removed with the source", async () => {
  await handleXhsShareText(FULL, { mode: "save" });
  await handleXhsShareText(CANONICAL, { mode: "save" });
  expect(xhsShareRef(CANONICAL)).toBe(FULL);
  db().deleteSavedSource(db().savedSources()[0]!.id);
  expect(db().db.query("SELECT 1 FROM xhs_reader_refs").get()).toBeNull();
});

test("a person's title survives the reader's page title", async () => {
  const fake = reader();
  const result = await handleXhsShareText(`分享标题\n${FULL}`, {
    mode: "read",
    reader: fake.read,
    title: "我自己起的标题",
    titleSource: "person",
  });
  expect(result.shares[0]?.item.title).toBe("我自己起的标题");
  expect(result.reads[0]?.title).toBe("脑影像数据申请与复核步骤");
});

test("save only writes the bookmark and never starts the reader", async () => {
  const fake = reader();
  const paste = `标题\n${SHORT}\n${TAIL}`;
  const saved = saveXhsShareText(paste, { actor: { device: "test" } });
  expect(saved).toHaveLength(1);
  expect(fake.urls).toEqual([]);

  const row = db().savedSources()[0]!;
  expect(row.url).toBe(SHORT);
  expect(row.note).toContain("标题");
  expect(row.articleMetadata?.source).toBe("forwarded_card");
  expect(row.articleEvidence ?? []).toEqual([]);
  expect(row.articleContentPath ?? null).toBeNull();
  expect(xhsShareRef(SHORT)).toBe(SHORT);
});

test("a login wall keeps the bookmark and says the page was not read", async () => {
  const fake = reader({ status: "login-required", body: undefined, reason: "login required at https://www.xiaohongshu.com/explore/x?xsec_token=SECRET-TOKEN" });
  const result = await handleXhsShareText(`标题\n${FULL}`, { mode: "read", reader: fake.read, language: "en" });

  expect(result.saved).toBe(1);
  expect(result.reads[0]).toMatchObject({ status: "login-required", read: false });
  const row = db().savedSources()[0]!;
  expect(row.url).toBe(CANONICAL);
  expect(row.articleEvidence ?? []).toEqual([]);
  expect(row.articleContentPath ?? null).toBeNull();
  expect(result.reply).toContain("not read");
  expect(result.reply).not.toContain("Saved and read");
  expect(result.reply).not.toContain("SECRET-TOKEN");
  expect(result.reply).not.toMatch(/login-required|unavailable|readXhsNote/);
});

test("a partial result stores what is readable and reports the degradation", async () => {
  const fake = reader({ status: "partial", body: "只有一小段可读正文，其余被登录墙挡住。" });
  const result = await handleXhsShareText(`标题\n${FULL}`, { mode: "read", reader: fake.read, language: "en" });
  expect(result.reads[0]).toMatchObject({ status: "partial", read: true });
  expect(db().savedSources()[0]?.articleEvidence?.[0]?.text).toContain("一小段");
  expect(result.reply).toContain("part of the page");
});

test("a short link read stores its resolved note id without guessing a full link at save time", async () => {
  const fake = reader();
  const result = await handleXhsShareText(`标题\n${SHORT}`, { mode: "read", reader: fake.read, language: "en" });
  expect(result.shares[0]?.item.url).toBe(SHORT);
  expect(result.reads[0]?.noteId).toBe(NOTE_ID);
  expect(fake.urls).toEqual([SHORT]);
  expect(db().savedSources()[0]?.articleMetadata?.source).toBe("page");
});

test("a WeCom link card keeps a multi-line description, does not treat a question mark as a chat question, and reads through the injected plugin", async () => {
  const sent: string[] = [];
  const fake = reader();
  const cfg: WecomKfConfig = {
    corpId: "ww_test", corpSecret: "secret", token: "token", aesKey: "x".repeat(43),
    publicHost: "kf.example.test", callbackHost: "127.0.0.1", callbackPort: 7422, path: "/wecom-kf",
    api: "http://wecom.test", users: new Set(["wm_owner"]), openKfIds: new Set(), open: false,
    welcome: null, allowPublicBind: false, readArticles: false, readXhs: false, chat: true,
  };
  const msg: WecomKfRawMessage = {
    origin: 3, msgid: "xhs-card", open_kfid: "wk_1", external_userid: "wm_owner", msgtype: "link",
    link: {
      title: "脑影像数据申请",
      desc: "第一行说明\n第二行：是否适合新手？\n第三行仍属于摘要",
      url: FULL,
    },
  };
  const send = async (_target: WecomKfTarget, text: string) => { sent.push(text); return true; };
  const reply = await handleWecomKfMessage(msg, cfg, newWecomKfState(), { send, readXhs: fake.read, xhsRead: true });

  expect(reply).toContain("已收藏");
  expect(sent[0]).toContain("正在读取正文");
  expect(sent.at(-1)).toContain("已收藏并读取正文");
  expect(db().tasks()).toHaveLength(0);
  const row = db().savedSources()[0]!;
  expect(row.url).toBe(CANONICAL);
  expect(row.title).toBe("脑影像数据申请与复核步骤");
  expect(row.note).toContain("第二行：是否适合新手？");
  expect(row.note).toContain("第三行仍属于摘要");
  expect(row.note).not.toContain("xsec_token");
  expect(JSON.stringify(sent)).not.toContain("SECRET-TOKEN");
  expect(dbgThreadPerson()).toEqual([`脑影像数据申请\n${CANONICAL}`]);
  expect(db().thread().filter(row => row.author === "host").map(row => row.text)).toEqual(sent);
  expect(reply).toContain("内容初判");
  expect(reply).toContain("先对齐样本标签");
  expect(reply).not.toContain("公众号");
  expect(JSON.stringify(db().thread())).not.toContain("SECRET-TOKEN");
});

test("WeCom XHS production intake creates a durable preview and resumes that task on option 2", async () => {
  const cfg: WecomKfConfig = {
    corpId: "ww_test", corpSecret: "secret", token: "token", aesKey: "x".repeat(43),
    publicHost: "kf.example.test", callbackHost: "127.0.0.1", callbackPort: 7422, path: "/wecom-kf",
    api: "http://wecom.test", users: new Set(["wm_owner"]), openKfIds: new Set(), open: false,
    welcome: null, allowPublicBind: false, readArticles: true, readXhs: true, chat: true,
  };
  const state = newWecomKfState();
  const deps = { send: async () => true, xhsRead: true };
  const base = { origin: 3, open_kfid: "wk_1", external_userid: "wm_owner" };
  const msg = { ...base, msgtype: "link", msgid: "durable", link: { title: "请永久记住这条内容", url: FULL } };
  await handleWecomKfMessage(msg, cfg, state, deps);
  await handleWecomKfMessage(msg, cfg, state, deps);
  expect(db().tasks()).toHaveLength(1);
  const task = db().tasks()[0]!;
  expect(task.meta.articleDelivery).toBe("summarize");
  expect(task.meta.articleRequest).not.toContain("永久记住");
  expect(task.meta.readingPhase).toBe("preview");
  const fake = reader({ title: "操作教程：如何安装和配置工具", images: [] });
  const preview = await prepareArticleReading(task, { reader: fake.read });
  expect(fake.urls).toEqual([FULL]);
  expect(preview.task.status).toBe("waiting_input");
  expect(preview.task.meta.readingSummary).toContain("小红书速览");
  expect(preview.task.meta.readingSummary).toContain("先对齐样本标签");
  expect(db().cards({ open: true })[0]?.taskId).toBe(task.id);
  expect(JSON.stringify(db().thread())).not.toContain("SECRET-TOKEN");
  await handleWecomKfMessage({ ...base, msgtype: "text", msgid: "choose", text: { content: "2" } }, cfg, state, deps);
  expect(db().tasks()).toHaveLength(1);
  const resumed = db().task(task.id)!;
  expect(resumed.meta.readingPhase).toBe("deep");
  expect(resumed.meta.articleDelivery).toBe("summarize");
  const prepared = await prepareArticleReading(resumed, { reader: fake.read });
  expect(prepared.task.meta.articlePrepared).toBe("1");
  expect(fake.urls).toHaveLength(1);
});

function dbgThreadPerson(): string[] {
  return db().thread().filter((row) => row.author === "person").map((row) => row.text);
}

test("WeCom /read reads once and /paper save never starts the reader", async () => {
  const cfg: WecomKfConfig = {
    corpId: "ww_test", corpSecret: "secret", token: "token", aesKey: "x".repeat(43),
    publicHost: "kf.example.test", callbackHost: "127.0.0.1", callbackPort: 7422, path: "/wecom-kf",
    api: "http://wecom.test", users: new Set(["wm_owner"]), openKfIds: new Set(), open: false,
    welcome: null, allowPublicBind: false, readArticles: false, readXhs: false, chat: true,
  };
  const sent: string[] = [];
  const fake = reader();
  const send = async (_target: WecomKfTarget, text: string) => { sent.push(text); return true; };
  const base = { origin: 3, open_kfid: "wk_1", external_userid: "wm_owner", msgtype: "text" } as const;

  const auto = await handleWecomKfMessage({ ...base, msgid: "xhs-off", text: { content: FULL } }, cfg, newWecomKfState(), { send, readXhs: fake.read, xhsRead: false });
  expect(auto).toContain("/read");
  expect(auto).toContain("自动读取未开启");
  expect(db().thread().at(-1)?.text ?? null).toBe(auto);
  expect(dbgThreadPerson()).toEqual([CANONICAL]);
  expect(fake.urls).toEqual([]);

  const saveReply = await handleWecomKfMessage({ ...base, msgid: "xhs-save", text: { content: `/paper save ${FULL}` } }, cfg, newWecomKfState(), { send, readXhs: fake.read, xhsRead: true });
  expect(saveReply).toContain("只保存了分享文字和链接");
  expect(fake.urls).toEqual([]);

  const readReply = await handleWecomKfMessage({ ...base, msgid: "xhs-read", text: { content: `/read ${FULL}` } }, cfg, newWecomKfState(), { send, readXhs: fake.read, xhsRead: true });
  expect(readReply).toContain("已收藏并读取正文");
  expect(fake.urls).toEqual([FULL]);
  expect(db().tasks()).toHaveLength(0);
  expect(db().savedSources()).toHaveLength(1);

  const cached = await handleWecomKfMessage({ ...base, msgid: "xhs-cached", text: { content: FULL } }, cfg, newWecomKfState(), { send, readXhs: fake.read, xhsRead: true });
  expect(cached).toContain("先对齐样本标签");
  expect(fake.urls).toEqual([FULL]);

  const blocked = reader({ status: "login-required", body: undefined });
  const failed = await handleWecomKfMessage({ ...base, msgid: "xhs-login", text: { content: `/read ${FULL}` } }, cfg, newWecomKfState(), { send, readXhs: blocked.read });
  expect(failed).toContain("登录");
  expect(failed).not.toContain("内容初判");
  expect(db().thread().at(-1)?.text ?? null).toBe(failed);
  expect(db().savedSources()).toHaveLength(1);
});

test("a Telegram app share with a title is saved and read through a mock sender", async () => {
  const sent: string[] = [];
  const fake = reader();
  const cfg: TelegramConfig = { token: "t", chats: new Set(["42"]), api: "http://telegram.test", pollSec: 0 };
  const update = {
    update_id: 1,
    message: { message_id: 2, date: 0, chat: { id: 42, type: "private" }, from: { id: 42 }, text: `标题\n${SHORT}\n${TAIL}` },
  } as unknown as TelegramUpdate;
  const send: Sender = async (_chat, text) => { sent.push(text); return sent.length; };

  await handleTelegramUpdate(cfg, newTelegramState(), update, send, { readXhs: fake.read, xhsRead: true });

  expect(sent[0]).toContain("Reading the page now");
  expect(sent.at(-1)).toContain("Saved and read the note");
  expect(db().tasks()).toHaveLength(0);
  expect(db().savedSources()[0]?.url).toBe(SHORT);
  expect(fake.urls).toEqual([SHORT]);
});

test("the ordinary VicBot composer files a share without creating a triage task", async () => {
  process.env.VICBOT_XHS_READ_SHARES = "0";
  const result = intake(`随访复核口诀\n${SHORT}\n${TAIL}`, {}, { device: "web:test", scope: "standard" });
  expect(result.row).toBeDefined();
  expect(result.answer?.text).toContain("只保存了分享文字和链接");
  expect(db().tasks()).toHaveLength(0);
  expect(db().savedSources()).toHaveLength(1);
  expect(db().savedSources()[0]?.url).toBe(SHORT);
  expect(db().thread().filter((row) => row.author === "person").at(-1)?.text).toContain("随访复核口诀");
});

test("a pasted multiline note with a scientific question is filed without exposing the signature", () => {
  process.env.VICBOT_XHS_READ_SHARES = "0";
  const caption = "研究方法｜统一表型尺度\n核心科学问题：同一组遗传效应，为什么看起来不同？";
  const result = intake(`${caption}\n${FULL}`, {}, { device: "web:test", scope: "standard" });
  expect(result.row?.text).toContain(caption);
  expect(result.row?.text).not.toContain("SECRET-TOKEN");
  expect(db().savedSources()).toHaveLength(1);
  expect(db().tasks()).toHaveLength(0);
  expect(xhsShareMessage(`${caption}\n请分析这篇文章\n${FULL}`)).toBeNull();
});

test("Rednote error pages stop before library, model and article routing", () => {
  const broken = "https://www.rednote.com/404?source=%2F404%2Fsec%3Fxsec_token%3DPRIVATE&error_code=300031";
  const result = intake(broken, {}, { device: "web:test", scope: "standard" });
  expect(result.answer?.text).toContain("复制链接");
  expect(result.row?.text).not.toContain("PRIVATE");
  expect(db().tasks()).toHaveLength(0);
  expect(db().savedSources()).toHaveLength(0);
});

test("Rednote direct links take the same dedicated route as Xiaohongshu", async () => {
  const fake = reader();
  const link = FULL.replace("xiaohongshu.com", "rednote.com");
  expect(xhsShareMessage(link)).not.toBeNull();
  const result = await handleXhsShareText(link, { mode: "read", reader: fake.read });
  expect(result.reads[0]?.read).toBeTrue();
  expect(db().savedSources()[0]?.url).toBe(CANONICAL);
  expect(fake.urls).toEqual([link]);
});

test("an explicit instruction is not swallowed by the share path", () => {
  expect(xhsShareMessage(`帮我总结这个 ${SHORT}`)).toBeNull();
  expect(xhsShareMessage(`这个和 ${SHORT} 里的说法不一样，怎么看？`)).toBeNull();
  expect(xhsShareMessage(`标题\n${SHORT}\n${TAIL}`)).not.toBeNull();
  expect(xhsShareMessage(`99 脑科学博士发布了一篇小红书笔记，快来看吧！ 😆 abc123 😆 ${SHORT} ${TAIL}`)).not.toBeNull();
});

test("a hung reader becomes a timeout and leaves the bookmark readable", async () => {
  const never = () => new Promise<XhsReadResult>(() => {});
  const result = await handleXhsShareText(`标题\n${FULL}`, { mode: "read", reader: never, timeoutMs: 5, language: "en" });
  expect(result.reads[0]).toMatchObject({ status: "timeout", read: false });
  expect(result.reply).toContain("timed out");
  expect(db().savedSources()[0]?.url).toBe(CANONICAL);
  expect(db().savedSources()[0]?.articleEvidence ?? []).toEqual([]);
});

test("an automatic re-share reuses a page already read and does not call the reader again", async () => {
  const fake = reader();
  await handleXhsShareText(`标题\n${FULL}`, { mode: "read", reader: fake.read, read: true, language: "en" });
  const again = await handleXhsShareText(`标题\n${FULL}`, { mode: "auto", reader: fake.read, read: true, language: "en" });
  expect(fake.urls).toHaveLength(1);
  expect(again.reads).toEqual([]);
  expect(again.reply).toContain("already read");
});

test("concurrent reads of one note share one reader call", async () => {
  const fake = reader();
  const [saved] = saveXhsShareText(`标题\n${SHORT}`);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slow = async (url: string): Promise<XhsReadResult> => {
    fake.urls.push(url);
    await gate;
    return { status: "ok", url, noteId: NOTE_ID, title: "标题", body: BODY };
  };
  const first = readSavedXhsShare(saved!, { reader: slow });
  const second = readSavedXhsShare(saved!, { reader: slow });
  release();
  await Promise.all([first, second]);
  expect(fake.urls).toHaveLength(1);
});

test("the CLI sends action read for xhs read and no action for xhs save", async () => {
  const calls: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return Response.json({ shares: [], reads: [], saved: 0, reply: "" });
  }) as typeof fetch;
  console.log = () => {};
  try {
    await socialCommand(["xhs", "read", SHORT]);
    await socialCommand(["xhs", "save", SHORT]);
    expect(calls[0]).toMatchObject({ action: "read", text: SHORT });
    expect(calls[1]).not.toHaveProperty("action");
    expect(calls[1]).toMatchObject({ kinds: ["xiaohongshu"], text: SHORT });
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    process.exitCode = 0;
  }
});

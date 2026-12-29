import { beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { loadHarnesses } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { handleTelegramUpdate, newTelegramState, type Sender, type TelegramConfig, type TelegramUpdate } from "../src/telegram";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import {
  cleanSocialShareText,
  hasShareBoilerplate,
  isShareOnly,
  isShareWithTitle,
  sharesIn,
  shareKindOf,
  shareTitleFrom,
} from "../src/share-intake";
import { cleanSocialShareText as kfClean } from "../src/wecom-kf";

/**
 * One vocabulary for every door a share can come through.
 *
 * These are pure functions: a channel decides what to do with the answer, this only decides what the message
 * *is*. The cases below are the pastes that actually differ between apps — a Xiaohongshu note with its
 * "copy this and open the app" tail, an official-account article, an X post, an ordinary link, and a sentence
 * that merely happens to carry a URL.
 */

const XHS_TAIL = "复制本条信息，打开【小红书】App查看精彩内容！";
const ARTICLE = "https://mp.weixin.qq.com/s/AbCdEfGh12345";
const NOTE = "https://xhslink.com/a/bCdEfG";
const POST = "https://x.com/someone/status/1234567890";

test("分享尾巴被去掉，正文与链接原样保留", () => {
  const raw = `随访复核口诀：先对齐样本标签\n${NOTE}\n${XHS_TAIL}`;
  const cleaned = cleanSocialShareText(raw);
  expect(cleaned).toBe(`随访复核口诀：先对齐样本标签\n${NOTE}`);
  expect(cleaned).not.toContain("打开【小红书】");
});

test("三种小红书尾巴都能识别并清掉", () => {
  for (const tail of [XHS_TAIL, "复制后打开【小红书】查看笔记", "打开小红书App查看精彩内容"]) {
    expect(hasShareBoilerplate(tail)).toBe(true);
    expect(cleanSocialShareText(`标题\n${NOTE}\n${tail}`)).toBe(`标题\n${NOTE}`);
  }
  expect(hasShareBoilerplate("普通一句话，没有尾巴")).toBe(false);
});

test("清洗结果与客服桥原有实现逐字一致：切通道不能改变笔记形状", () => {
  const corpus = [
    `标题\n${NOTE}\n${XHS_TAIL}`,
    `\r\n\r\n标题\r\n${ARTICLE}\r\n复制后打开【小红书】查看精彩内容\r\n\r\n\r\n`,
    "  只有一个标题  ",
    `${POST}\n\n\n\n多说一句\n\n\n`,
    XHS_TAIL,
  ];
  for (const raw of corpus) expect(cleanSocialShareText(raw)).toBe(kfClean(raw));
});

test("链接分类：公众号 / 小红书 / X / 普通", () => {
  expect(shareKindOf(ARTICLE)).toBe("wechat-article");
  expect(shareKindOf(NOTE)).toBe("xiaohongshu");
  expect(shareKindOf("https://www.xiaohongshu.com/explore/abc")).toBe("xiaohongshu");
  expect(shareKindOf(POST)).toBe("x");
  expect(shareKindOf("https://twitter.com/someone/status/1")).toBe("x");
  expect(shareKindOf("https://example.com/paper")).toBe("other");
  expect(shareKindOf("不是链接")).toBe(null);
});

test("一条消息里的分享按出现顺序取出并去重", () => {
  const shares = sharesIn(`先看这个 ${ARTICLE}\n再看 ${NOTE}\n同一个 ${ARTICLE}`);
  expect(shares.map((share) => share.kind)).toEqual(["wechat-article", "xiaohongshu"]);
  expect(shares.map((share) => share.url)).toEqual([ARTICLE, NOTE]);
});

test("截断的链接不算分享：半个地址取不到东西", () => {
  const shares = sharesIn("文章 https://mp.weixin.qq.com/s/AbCdEfGh… 后面没了");
  expect(shares).toEqual([]);
});

test("只有链接才算纯分享", () => {
  expect(isShareOnly(NOTE)).toBe(true);
  expect(isShareOnly(`（${ARTICLE}）`)).toBe(true);
  expect(isShareOnly(`标题\n${NOTE}\n${XHS_TAIL}`)).toBe(false);
  expect(isShareOnly(`这个结论和 ${ARTICLE} 里的不一样，怎么看？`)).toBe(false);
  expect(isShareOnly("一句话也没有链接")).toBe(false);
});

test("标题 + 链接算分享；问句或多句不算", () => {
  expect(isShareWithTitle(`标题\n${NOTE}\n${XHS_TAIL}`)).toBe(true);
  expect(isShareWithTitle(`${NOTE}`)).toBe(true);
  expect(isShareWithTitle(`标题\n${ARTICLE}`)).toBe(true);
  // 问句：要回答，不要归档
  expect(isShareWithTitle(`这个和 ${ARTICLE} 里的结论不一样，怎么看？`)).toBe(false);
  expect(isShareWithTitle(`标题\n${ARTICLE}\n另外第 3 条也对不上`)).toBe(false);
  expect(isShareWithTitle("没有链接")).toBe(false);
});

test("标题取第一条不像链接的行", () => {
  expect(shareTitleFrom(`Nature Reviews Neuroscience｜经典环路\n${ARTICLE}\n${XHS_TAIL}`)).toBe(
    "Nature Reviews Neuroscience｜经典环路",
  );
  expect(shareTitleFrom(`${NOTE}\n副标题`)).toBe("副标题");
  expect(shareTitleFrom(NOTE)).toBe(null);
});

/**
 * The wiring, not just the vocabulary: the same paste has to behave the same way on every door.
 *
 * Telegram is the first channel switched over. WeCom customer service already files a bare article link, so
 * this asserts the two agree — and that a note pasted with its app-advertising tail loses the tail on the way
 * in, without a second message being turned into a different one.
 */

setDefaultTimeout(10_000);

const cfg: TelegramConfig = { token: "t", chats: new Set(["42"]), api: "http://telegram.test", pollSec: 0 };
let seq = 0;

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
});

function capture(): { sent: string[]; send: Sender } {
  const sent: string[] = [];
  let id = 0;
  const send: Sender = async (_chat, text) => {
    sent.push(text);
    return ++id;
  };
  return { sent, send };
}

function message(text: string): TelegramUpdate {
  return {
    update_id: ++seq,
    message: { message_id: ++seq, date: 0, chat: { id: 42, type: "private" }, from: { id: 42 }, text },
  } as unknown as TelegramUpdate;
}

const tasks = (): number => (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;

test("Telegram：单独一条公众号链接只收藏，不建任务", async () => {
  const { sent, send } = capture();
  const before = tasks();
  await handleTelegramUpdate(cfg, newTelegramState(), message(ARTICLE), send);
  expect(tasks()).toBe(before);
  const reply = sent.join("\n");
  expect(reply).toContain("Saved:");
  expect(reply).toContain(ARTICLE);
});

test("Telegram：粘贴小红书笔记时，广告尾巴被清掉后再进知识库", async () => {
  const { send } = capture();
  const before = tasks();
  await handleTelegramUpdate(cfg, newTelegramState(), message(`随访复核口诀怎么看\n${NOTE}\n${XHS_TAIL}`), send);
  expect(tasks()).toBe(before);
  const rows = db().savedSources();
  expect(rows).toHaveLength(1);
  expect(rows[0]!.note).toContain("随访复核口诀怎么看");
  expect(rows[0]!.note).not.toContain("打开【小红书】");
});

test("Telegram：没有尾巴的普通消息原样进入", async () => {
  const { send } = capture();
  await handleTelegramUpdate(cfg, newTelegramState(), message("队列甲主分析样本量定为 44"), send);
  expect(db().thread().at(-1)!.text).toBe("队列甲主分析样本量定为 44");
});

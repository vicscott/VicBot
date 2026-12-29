import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The Xiaohongshu reader against a synthetic Ego-Lite CLI and synthetic note DOM.
 *
 * No test opens a real browser, reads a profile, logs into an account or contacts Xiaohongshu. The
 * executable stands in for `ego-browser nodejs`: it receives the exact program the reader builds,
 * runs it against a tiny page API, and evaluates the generated DOM function against a fixture tree.
 */

const ROOT = mkdtempSync(join(tmpdir(), "vicbot-xhs-reader-"));
const STUB = join(ROOT, "ego-browser");
const SPEC = join(ROOT, "spec.json");
const EVENTS = join(ROOT, "events.txt");
const PROGRAM = join(ROOT, "program.txt");
const SAVED = {
  HOME: process.env.HOME,
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
  VICBOT_EGO_BROWSER: process.env.VICBOT_EGO_BROWSER,
  VICBOT_BROWSER: process.env.VICBOT_BROWSER,
  PATH: process.env.PATH,
  STUB_SPEC: process.env.STUB_SPEC,
  STUB_EVENTS: process.env.STUB_EVENTS,
  STUB_LOG: process.env.STUB_LOG,
};

process.env.HOME = ROOT;
process.env.VICBOT_HOME = join(ROOT, "vicbot");
process.env.VICBOT_MEMORY_DIR = join(ROOT, "memory");
process.env.VICBOT_BROWSER = "1";
process.env.VICBOT_EGO_BROWSER = STUB;
process.env.STUB_SPEC = SPEC;
process.env.STUB_EVENTS = EVENTS;
process.env.STUB_LOG = PROGRAM;
writeFileSync(STUB, readFileSync(join(import.meta.dir, "fixtures", "xhs-ego-stub.ts"), "utf8"));
chmodSync(STUB, 0o755);

const { readXhsNote } = await import("../src/social/xhs-reader");

const NOTE_ID = "6578abcdef0123456789abcd";
const OTHER_ID = "6578abcdef0123456789abce";
const CANONICAL = `https://www.xiaohongshu.com/explore/${NOTE_ID}`;
const FINAL = `${CANONICAL}?xsec_token=FINAL-SECRET&xsec_source=pc_share`;
const LONG = `${CANONICAL}?xsec_token=SHARED-SECRET&xsec_source=pc_share&utm_source=spam&s=tracking`;

type Dom = { tag: string; id?: string; className?: string; text?: string; attributes?: Record<string, string>; children?: Dom[]; hidden?: boolean };
type Spec = {
  finalUrl: string;
  title?: string;
  dom?: Dom;
  ownership?: string;
  ownershipAfterGoto?: string;
  gotoError?: string;
  infoError?: string;
  waitError?: string;
  waitForUrlError?: string;
  evaluateError?: string;
  finishError?: string;
  fail?: string;
};

function normalDom(): Dom {
  return {
    tag: "body",
    children: [
      { tag: "meta", attributes: { property: "og:title", content: "一项研究笔记" } },
      { tag: "div", id: "loginContainer", hidden: true, children: [{ tag: "span", text: "登录" }] },
      {
        tag: "div",
        id: "noteContainer",
        children: [
          {
            tag: "div",
            className: "note-content",
            children: [
              { tag: "a", className: "author-wrapper", children: [{ tag: "span", className: "username", text: "小作者" }] },
              { tag: "div", id: "detail-title", text: "一篇笔记标题" },
              {
                tag: "div",
                id: "detail-desc",
                children: [
                  { tag: "span", className: "note-text", text: "正文第一段\n第二段 #方法[话题]#" },
                  { tag: "span", className: "tag", text: "#方法" },
                ],
              },
              {
                tag: "div",
                className: "bottom-container",
                children: [{ tag: "span", className: "date", text: "2026-02-01 上海" }],
              },
            ],
          },
          {
            tag: "div",
            className: "media-container",
            children: [
              { tag: "img", attributes: { src: "https://sns-webpic-qc.xhscdn.com/2026/note.jpg?sign=IMAGE-SECRET" } },
              { tag: "img", attributes: { src: "https://evil.example/tracker.jpg" } },
            ],
          },
          {
            tag: "div",
            className: "comments-container",
            children: [
              {
                tag: "div",
                className: "comment-item",
                children: [
                  { tag: "span", className: "username", text: "评论者" },
                  { tag: "span", className: "note-text", text: "这是评论，不应出现" },
                ],
              },
            ],
          },
          {
            tag: "div",
            className: "recommend-list",
            children: [
              {
                tag: "div",
                className: "note-item",
                children: [
                  { tag: "img", attributes: { src: "https://sns-webpic-qc.xhscdn.com/recommend.jpg" } },
                  { tag: "span", text: "推荐笔记，不应出现" },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function imageOnlyDom(): Dom {
  return {
    tag: "body",
    children: [
      {
        tag: "div",
        id: "noteContainer",
        children: [
          {
            tag: "div",
            className: "note-content",
            children: [
              { tag: "a", className: "author-wrapper", children: [{ tag: "span", className: "username", text: "图片作者" }] },
              { tag: "div", id: "detail-title", text: "只有图片的笔记" },
            ],
          },
          {
            tag: "div",
            className: "media-container",
            children: [{ tag: "img", attributes: { src: "https://sns-webpic-qc.xhscdn.com/2026/image-only.jpg?sign=IMAGE-SECRET" } }],
          },
        ],
      },
    ],
  };
}

function baseSpec(overrides: Partial<Spec> = {}): Spec {
  return { finalUrl: FINAL, title: "小红书 - 你的生活指南", dom: normalDom(), ...overrides };
}

function useSpec(overrides: Partial<Spec> = {}): void {
  writeFileSync(SPEC, JSON.stringify(baseSpec(overrides)));
}

function events(): string[] {
  return readFileSync(EVENTS, "utf8").split("\n").filter(Boolean);
}

function program(): string {
  return readFileSync(PROGRAM, "utf8");
}

beforeEach(() => {
  writeFileSync(EVENTS, "");
  writeFileSync(PROGRAM, "");
  useSpec();
});

afterAll(() => {
  if (SAVED.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = SAVED.HOME;
  if (SAVED.VICBOT_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = SAVED.VICBOT_HOME;
  if (SAVED.VICBOT_MEMORY_DIR === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = SAVED.VICBOT_MEMORY_DIR;
  if (SAVED.VICBOT_EGO_BROWSER === undefined) delete process.env.VICBOT_EGO_BROWSER;
  else process.env.VICBOT_EGO_BROWSER = SAVED.VICBOT_EGO_BROWSER;
  if (SAVED.VICBOT_BROWSER === undefined) delete process.env.VICBOT_BROWSER;
  else process.env.VICBOT_BROWSER = SAVED.VICBOT_BROWSER;
  if (SAVED.PATH === undefined) delete process.env.PATH;
  else process.env.PATH = SAVED.PATH;
  for (const key of ["STUB_SPEC", "STUB_EVENTS", "STUB_LOG"] as const) {
    const value = SAVED[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(ROOT, { recursive: true, force: true });
});

test("官方 rednote 跳转必须保持相同的笔记 ID", async () => {
  useSpec({ finalUrl: `https://www.rednote.com/discovery/item/${NOTE_ID}` });
  expect((await readXhsNote(LONG)).status).toBe("ok");
  useSpec({ finalUrl: `https://www.rednote.com/discovery/item/${OTHER_ID}` });
  expect((await readXhsNote(LONG)).status).toBe("blocked");
});

test("读取整篇笔记：只返回笔记本身，评论、推荐、签名和跟踪参数都不出现", async () => {
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("ok");
  expect(result.url).toBe(CANONICAL);
  expect(result.noteId).toBe(NOTE_ID);
  expect(result.title).toBe("一篇笔记标题");
  expect(result.author).toBe("小作者");
  expect(result.body).toContain("正文第一段");
  expect(result.body).toContain("第二段");
  expect(result.body).not.toContain("这是评论");
  expect(result.body).not.toContain("推荐笔记");
  expect(result.publishedAt).toBe("2026-02-01 上海");
  expect(result.tags).toEqual(["方法"]);
  expect(result.images).toEqual(["https://sns-webpic-qc.xhscdn.com/2026/note.jpg"]);
  expect(JSON.stringify(result)).not.toContain("SECRET");
  expect(JSON.stringify(result)).not.toContain("xsec_token");
  expect(JSON.stringify(result)).not.toContain("utm_source");

  const seen = events();
  const goto = seen.find((event) => event.startsWith("goto:"));
  expect(goto).toBe(
    `goto:${CANONICAL}?xsec_token=SHARED-SECRET&xsec_source=pc_share`,
  );
  expect(seen).toContain("finish:0");
  expect(seen.join("\n")).not.toContain("page-close");
  expect(program()).not.toContain("page.click");
  expect(program()).not.toContain("page.fill");
  expect(program()).not.toContain("page.press");
});

test("短链交给浏览器落地：识别 note id，http 短链升级到 https，结果不含短链令牌", async () => {
  useSpec({ finalUrl: `${CANONICAL}?xsec_token=FINAL-SECRET` });
  const result = await readXhsNote("http://xhslink.com/a/bCdEfG?xsec_token=SHORT-SECRET");

  expect(result.status).toBe("ok");
  expect(result.noteId).toBe(NOTE_ID);
  expect(result.url).toBe(CANONICAL);
  expect(JSON.stringify(result)).not.toContain("SHORT-SECRET");
  expect(JSON.stringify(result)).not.toContain("FINAL-SECRET");
  expect(events()).toContain("goto:https://xhslink.com/a/bCdEfG?xsec_token=SHORT-SECRET");
  expect(events()).toContain("finish:0");
});

test("explore、discovery/item、item 三种长链接都规范到同一个 explore 地址", async () => {
  for (const route of ["explore", "discovery/item", "item"]) {
    useSpec();
    const result = await readXhsNote(`https://www.xiaohongshu.com/${route}/${NOTE_ID}?xsec_token=ROUTE-SECRET`);
    expect(result.status).toBe("ok");
    expect(result.noteId).toBe(NOTE_ID);
    expect(result.url).toBe(CANONICAL);
    expect(events()).toContain(`goto:https://www.xiaohongshu.com/${route}/${NOTE_ID}?xsec_token=ROUTE-SECRET`);
  }
});

test("Rednote gallery keeps slide order while the carousel is still loading", async () => {
  const dom = normalDom();
  const urls = Array.from({ length: 32 }, (_, i) => `https://sns-web-i10.rednotecdn.com/slide-${i}.webp`);
  dom.children!.push({ tag: "meta", attributes: { name: "og:image", content: "https://www.xiaohongshu.com/site-icon.png" } });
  for (const url of urls) dom.children!.push({ tag: "meta", attributes: { property: "og:image", content: url + "?sign=SECRET" } });
  useSpec({ dom });
  const result = await readXhsNote(LONG);
  expect(result.images).toEqual(urls);
  expect(JSON.stringify(result)).not.toContain("SECRET");
});

test("图片笔记返回可取图片且不臆造正文", async () => {
  useSpec({ dom: imageOnlyDom() });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("ok");
  expect(result.title).toBe("只有图片的笔记");
  expect(result.author).toBe("图片作者");
  expect(result.body).toBeUndefined();
  expect(result.images).toEqual(["https://sns-webpic-qc.xhscdn.com/2026/image-only.jpg"]);
});

test("没有正文节点时只把页面摘要标成 partial，不冒充完整正文", async () => {
  useSpec({
    dom: {
      tag: "body",
      children: [
        { tag: "meta", attributes: { property: "og:description", content: "页面摘要" } },
        {
          tag: "div",
          id: "noteContainer",
          children: [
            {
              tag: "div",
              className: "note-content",
              children: [
                { tag: "a", className: "author-wrapper", children: [{ tag: "span", className: "username", text: "摘要作者" }] },
                { tag: "div", id: "detail-title", text: "摘要笔记" },
              ],
            },
          ],
        },
      ],
    },
  });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("partial");
  expect(result.body).toBe("页面摘要");
  expect(result.reason).toContain("full note text");
});

test("短链跳到站外或换到另一篇笔记时，在读取 DOM 之前拒绝", async () => {
  useSpec({ finalUrl: `https://evil.example/explore/${NOTE_ID}` });
  const offsite = await readXhsNote(LONG);
  expect(offsite.status).toBe("blocked");
  expect(offsite.url).toBe(CANONICAL);
  expect(offsite.reason).not.toContain("evil.example");
  expect(events()).not.toContain("evaluate");

  writeFileSync(EVENTS, "");
  useSpec({ finalUrl: `https://www.xiaohongshu.com/explore/${OTHER_ID}?xsec_token=OTHER-SECRET` });
  const changed = await readXhsNote(LONG);
  expect(changed.status).toBe("blocked");
  expect(changed.url).toBe(CANONICAL);
  expect(events()).not.toContain("evaluate");
  expect(events()).toContain("finish:0");
});

test("登录墙明确降级，不返回墙后内容", async () => {
  useSpec({
    dom: {
      tag: "body",
      children: [{ tag: "div", id: "loginContainer", children: [{ tag: "span", text: "请先登录" }] }],
    },
  });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("login-required");
  expect(result.url).toBe(CANONICAL);
  expect(result.title).toBeUndefined();
  expect(result.body).toBeUndefined();
  expect(events()).toContain("finish:0");
});

test("验证码或风控页明确降级为 blocked", async () => {
  useSpec({
    dom: {
      tag: "body",
      children: [{ tag: "div", className: "captcha-container", children: [{ tag: "span", text: "请完成验证" }] }],
    },
  });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("blocked");
  expect(result.url).toBe(CANONICAL);
  expect(result.title).toBeUndefined();
  expect(result.reason).toContain("verification");
});

test("已删除或不可见的笔记明确降级为 unavailable", async () => {
  useSpec({ dom: { tag: "body", children: [{ tag: "span", text: "笔记不存在" }] } });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("unavailable");
  expect(result.url).toBe(CANONICAL);
  expect(result.title).toBeUndefined();
  expect(result.reason).toContain("deleted");
});

test("用户接管时停止并且不关闭任务空间", async () => {
  useSpec({ ownership: "user_control" });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("blocked");
  expect(result.reason).toContain("took over");
  expect(events()).not.toContain("goto");
  expect(events()).not.toContain("finish:0");
});

test("导航后用户接管时也不再读 DOM，且不调用 finish", async () => {
  useSpec({ ownershipAfterGoto: "user_control" });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("blocked");
  expect(events().some((event) => event.startsWith("goto:"))).toBe(true);
  expect(events()).not.toContain("evaluate");
  expect(events()).not.toContain("finish:0");
});

test("页面导航超时是 timeout，并且仍然清理自己创建的空间", async () => {
  useSpec({ gotoError: "Timeout 5000ms exceeded" });
  const result = await readXhsNote(LONG, { timeoutMs: 5_000 });

  expect(result.status).toBe("timeout");
  expect(result.url).toBe(CANONICAL);
  expect(events()).toContain("finish:0");
});

test("Ego-Lite CLI 失败时是 error，不暴露底层文本", async () => {
  useSpec({ fail: "ego lite is not running" });
  const result = await readXhsNote(LONG);

  expect(result.status).toBe("error");
  expect(result.url).toBe(CANONICAL);
  expect(result.reason).not.toContain("not running");
});

test("注入 runner 可以测试超时清理和部分字段", async () => {
  let calls = 0;
  const timeout = await readXhsNote(LONG, {
    run: async () => {
      calls += 1;
      if (calls === 1) throw new Error("ego lite did not answer within 5s; check that the browser is running");
      return {};
    },
  });
  expect(timeout.status).toBe("timeout");
  expect(calls).toBe(2);
  expect(timeout.url).toBe(CANONICAL);

  const partial = await readXhsNote(LONG, {
    run: async () => ({ kind: "page", noteId: NOTE_ID, data: { title: "标题", body: "正文", markers: {} }, cleaned: true }),
  });
  expect(partial.status).toBe("partial");
  expect(partial.url).toBe(CANONICAL);
  expect(partial.reason).toContain("author");

  const images = await readXhsNote(LONG, {
    run: async () => ({
      kind: "page",
      noteId: NOTE_ID,
      data: {
        title: "标题",
        author: "作者",
        body: "正文",
        images: ["https://sns-webpic-qc.xhscdn.com/a.jpg?sign=INJECTED-SECRET", "https://evil.example/a.jpg"],
        markers: {},
      },
      cleaned: true,
    }),
  });
  expect(images.status).toBe("ok");
  expect(images.images).toEqual(["https://sns-webpic-qc.xhscdn.com/a.jpg"]);
  expect(JSON.stringify(images)).not.toContain("INJECTED-SECRET");
});

test("非法地址一律 invalid，且不回显输入中的秘密", async () => {
  const cases = [
    "不是链接",
    "javascript:alert(1)",
    "//www.xiaohongshu.com/explore/" + NOTE_ID,
    "ftp://www.xiaohongshu.com/explore/" + NOTE_ID,
    `https://user:pass@www.xiaohongshu.com/explore/${NOTE_ID}`,
    `https://www.xiaohongshu.com:8443/explore/${NOTE_ID}`,
    `https://www.xiaohongshu.com./explore/${NOTE_ID}`,
    `https://evil.example/explore/${NOTE_ID}?xsec_token=EVIL-SECRET`,
    `https://www.xiaohongshu.com.evil.example/explore/${NOTE_ID}`,
    `https://www.xiaohongshu.com/explore/${NOTE_ID}#fragment`,
    `https://www.xiaohongshu.com/explore/${NOTE_ID}/extra`,
    `https://www.xiaohongshu.com/note/${NOTE_ID}`,
    `http://www.xiaohongshu.com/explore/${NOTE_ID}`,
    "https://xhslink.com/x/bCdEfG",
    "https://www.xiaohongshu.com/explore/short",
    "https://www.xiaohongshu.com/explore/" + NOTE_ID + "\u0000",
    "x".repeat(9_000),
  ];
  for (const raw of cases) {
    const result = await readXhsNote(raw);
    expect(result.status).toBe("invalid");
    expect(result.url).toBe("");
    expect(JSON.stringify(result)).not.toContain("EVIL-SECRET");
  }
});

test("分享参数只用于导航，不进入脚本执行路径", async () => {
  useSpec();
  const payload = encodeURIComponent('"); throw new Error("pwned"); //');
  const result = await readXhsNote(`https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=${payload}`);

  expect(result.status).toBe("ok");
  const goto = events().find((event) => event.startsWith("goto:"));
  expect(goto).toContain("xsec_token=%22%29");
  expect(goto).not.toContain('throw new Error("pwned")');
  expect(program()).not.toContain('throw new Error("pwned")');
});

test("没有 Ego-Lite 可执行文件时返回 error，不尝试真实页面", async () => {
  const previousBin = process.env.VICBOT_EGO_BROWSER;
  const previousPath = process.env.PATH;
  try {
    process.env.VICBOT_EGO_BROWSER = join(ROOT, "missing-ego-browser");
    process.env.PATH = join(ROOT, "empty-path");
    const result = await readXhsNote(LONG);
    expect(result.status).toBe("error");
    expect(result.url).toBe(CANONICAL);
    expect(result.reason).toContain("Ego-Lite");
  } finally {
    if (previousBin === undefined) delete process.env.VICBOT_EGO_BROWSER;
    else process.env.VICBOT_EGO_BROWSER = previousBin;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

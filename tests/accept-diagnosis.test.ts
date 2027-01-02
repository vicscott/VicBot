import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Offline acceptance for evidence and natural diagnosis.
 *
 * Every home is a fresh temporary directory, every image address is synthetic, and the reader,
 * loader, vision and page hooks are injected. No real host, model, channel or network is contacted.
 */

const ROOT = mkdtempSync(join(tmpdir(), "vicbot-accept-diagnosis-"));
const SAVED = {
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
};
process.env.VICBOT_HOME = join(ROOT, "home");
process.env.VICBOT_MEMORY_DIR = join(ROOT, "memory");

const {
  conversationDiagnosis,
  conversationDiagnosisReply,
  mediaSourceVersion,
  parseReadingImageFactsRecord,
  readingDiagnosisFacts,
  readingImageFactsJson,
  redactSensitiveText,
} = await import("../src/answer/conversation-request");
const { prepareArticleReading } = await import("../src/article-intake");
const { db, Store, useStore } = await import("../src/store");
const { saveXhsShare } = await import("../src/social/xhs");
const { startSourceReading } = await import("../src/reading-task");

afterAll(() => {
  if (SAVED.VICBOT_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = SAVED.VICBOT_HOME;
  if (SAVED.VICBOT_MEMORY_DIR === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = SAVED.VICBOT_MEMORY_DIR;
  rmSync(ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
});

const NOTE_ID = "6578abcdef0123456789abcd";
const SHARE_URL = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=SECRET-TOKEN`;
const IMAGES = ["https://images.example.test/one.png", "https://images.example.test/two.png"];
const BODY = "合成正文：先记录样本标签，再核对批次效应。";

function png(seed: number): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let index = 8; index < bytes.length; index += 1) bytes[index] = seed;
  return bytes;
}

function reader(target: string) {
  return { status: "ok" as const, url: target, noteId: NOTE_ID, title: "合成图片笔记", body: BODY, images: IMAGES };
}

async function preparedImageTask() {
  const saved = saveXhsShare({ url: SHARE_URL, title: "合成图片笔记", text: "分享文字" }, { actor: { device: "test" } });
  const started = startSourceReading({
    url: SHARE_URL,
    kind: "xiaohongshu",
    title: "合成图片笔记",
    text: "分享文字",
    language: "zh",
    delivery: "read-and-remember",
    actor: { device: "test", scope: "standard" },
    sourceId: saved.item.id,
    reader: async (target) => reader(target),
  });
  const prepared = await prepareArticleReading(db().task(started.task.id)!, {
    reader: async (target) => reader(target),
    image: async (target) => {
      if (target.endsWith("two.png")) throw new Error("fetch failed at https://images.example.test/two.png?token=SECRET-TOKEN");
      return png(1);
    },
    vision: async () => ["第一张图的说明。"],
  });
  return {
    prepared,
    source: db().savedSource(saved.item.id)!,
    task: db().task(prepared.task.id)!,
  };
}

describe("a historical image record is never denied", () => {
  const note = "配图共 2 张，视觉模型提取 0 张，重复 0 张，下载失败 2 张（第 1、2 张），识别失败 0 张，超出上限 0 张。未读取的内容不能推断。";

  test("the failure note stays verbatim while later text no longer says no record exists", () => {
    const text = conversationDiagnosisReply("diagnose", { status: "failed", readingImageNote: note }, "zh");
    expect(text.split("\n")[0]).toBe("这次阅读没有完成。");
    expect(text).toContain(`历史图片记录（原文）：${note}`);
    expect(text).toContain("获取失败数量：未知");
    expect(text).toContain("识别失败数量：未知");
    expect(text).not.toContain("现有记录没有确认获取或识别失败");
    expect(text).toContain("历史图片记录只是原文");
    expect(text).toContain("不能据此推断");
    expect(text).toContain("登录证据：无记录（不能据此判断未登录）");
    expect(text).not.toContain("已登录");
    expect(text).not.toContain("下载失败数量：2");
  });

  test("an unrecorded status names the missing status and still acknowledges the historical note", () => {
    const text = conversationDiagnosisReply("diagnose", { status: null, readingImageNote: note }, "zh");
    expect(text.split("\n")[0]).toBe("这次阅读的最终状态没有记录，但宿主留下过下面的历史图片记录。");
    expect(text).toContain("状态：未知（任务状态未记录）");
    expect(text).toContain(note);
    expect(text).not.toContain("宿主未记录");
    expect(text).not.toContain("现有记录没有确认");
  });

  test("a short status answer does not deny the historical record either", () => {
    const text = conversationDiagnosisReply("status", { status: "failed", readingImageNote: note }, "zh");
    expect(text).toContain("状态：failed");
    expect(text).toContain("有一条历史图片记录");
    expect(text).not.toContain("现有记录没有确认失败原因");
    expect(text).not.toContain("下载失败 2 张（第 1、2 张）张");
  });
});

describe("attempt binding and old records", () => {
  test("the prepared record carries the attempt and reads back on the same attempt", async () => {
    const { task, source, prepared } = await preparedImageTask();
    const record = parseReadingImageFactsRecord(task.meta.readingImageFacts);
    expect(record).not.toBeNull();
    expect(record!.attempt).toBe(Number(task.meta.readingAttempts));
    expect(record!.acquisitionFailures).toBe(1);
    expect(record!.failures.map((item) => [item.ordinal, item.stage, item.code])).toEqual([
      [2, "acquisition", "network"],
    ]);

    const facts = readingDiagnosisFacts({
      status: task.status,
      meta: task.meta,
      source,
      sourceVersion: mediaSourceVersion(source),
    });
    expect(facts.staleMedia).toBeUndefined();
    expect(facts.acquired).toBe(1);
    expect(facts.acquisitionFailures).toBe(1);
    const text = conversationDiagnosisReply("diagnose", facts, "zh");
    expect(text).toContain("已发现数量：2");
    expect(text).toContain("获取失败数量：1");
    expect(text).toContain("第 2 张 获取=network");
    expect(prepared.task.meta.articlePrepared).toBe("1");
  });

  test("the same request on a later attempt ignores the earlier attempt's counts and failures", async () => {
    const { task, source } = await preparedImageTask();
    const sourceVersion = mediaSourceVersion(source);
    const retryMeta = { ...task.meta, readingAttempts: String(Number(task.meta.readingAttempts) + 1) };
    const facts = readingDiagnosisFacts({ status: "queued", meta: retryMeta, source, sourceVersion });
    expect(facts.staleMedia).toBeTrue();
    expect(facts.acquired).toBeNull();
    expect(facts.read).toBeNull();
    expect(facts.failures).toBeUndefined();
    expect(conversationDiagnosisReply("diagnose", facts, "zh"))
      .toContain("图片记录与当前请求或来源版本不一致");
  });

  test("an old record with no attempt is readable on the first attempt and stale after a retry", () => {
    const source = { id: "s_old", url: "https://example.test/old", articleMetadata: { images: IMAGES } };
    const sourceVersion = mediaSourceVersion(source);
    const legacy = readingImageFactsJson({
      requestId: "req-old",
      sourceId: source.id,
      sourceVersion,
      discovered: 2,
      downloaded: 1,
      stored: 1,
      recognized: 1,
      read: 1,
      duplicates: 0,
      skipped: 0,
      acquisitionFailures: 1,
      recognitionFailures: 0,
      failures: [{ ordinal: 2, stage: "acquisition", code: "timeout" }],
    });
    const baseMeta = { articleRequestId: "req-old", readingImageFacts: legacy };

    const first = readingDiagnosisFacts({ status: "failed", meta: { ...baseMeta, readingAttempts: "1" }, source, sourceVersion });
    expect(first.staleMedia).toBeUndefined();
    expect(first.acquired).toBe(1);

    const retried = readingDiagnosisFacts({ status: "failed", meta: { ...baseMeta, readingAttempts: "2" }, source, sourceVersion });
    expect(retried.staleMedia).toBeTrue();
    expect(retried.acquired).toBeNull();
  });

  test("the older failure array is still read without inventing a login wall", () => {
    const source = { articleMetadata: { images: IMAGES } };
    const legacy = JSON.stringify([
      { ordinal: 1, stage: "acquisition", code: "login-required", reason: "see https://images.example.test/one.png?token=SECRET-TOKEN" },
      { ordinal: 2, stage: "acquisition", code: "network", reason: "socket closed" },
    ]);
    const facts = readingDiagnosisFacts({ status: "failed", meta: { readingImageFailures: legacy }, source });
    expect(facts.failures!.map((item) => item.code)).toEqual(["login-required", "network"]);
    expect(conversationDiagnosis(facts).loginWall).toBeTrue();
    expect(conversationDiagnosis(facts).loginRequired).toEqual([1]);
    const text = conversationDiagnosisReply("diagnose", facts, "zh");
    expect(text).toContain("第 1 张返回登录墙（已确认需要登录）");
    expect(text).not.toContain("SECRET-TOKEN");
  });
});

describe("error redaction and privacy", () => {
  test("credentials, query strings and secret parameters never reach a diagnosis reply", () => {
    const raw = "fetch failed at https://user:pass-value@images.example.test/a.png?token=SECRET-TOKEN&sign=PRIVATE; xsec_token=SECRET-TOKEN";
    const safe = redactSensitiveText(raw);
    expect(safe).toContain("https://images.example.test/a.png");
    expect(safe).not.toContain("pass-value");
    expect(safe).not.toContain("SECRET-TOKEN");
    expect(safe).not.toContain("PRIVATE");

    const text = conversationDiagnosisReply("diagnose", { status: "failed", failureReason: raw }, "zh");
    expect(text).toContain("记录的原因：");
    expect(text).toContain("images.example.test/a.png");
    expect(text).not.toContain("pass-value");
    expect(text).not.toContain("SECRET-TOKEN");
    expect(text).not.toContain("PRIVATE");

    const facts = readingDiagnosisFacts({ status: "failed", meta: { readingError: raw } });
    expect(facts.failureReason).toContain("images.example.test/a.png");
    expect(facts.failureReason).not.toContain("pass-value");
    expect(facts.failureReason).not.toContain("SECRET-TOKEN");
    expect(facts.failureReason).not.toContain("PRIVATE");

    const taskFacts = readingDiagnosisFacts({
      status: "blocked",
      statusReason: "Requirement extraction unavailable (timeout).",
      subject: "task",
    });
    const taskStatus = conversationDiagnosisReply("status", taskFacts, "zh");
    expect(taskStatus).toContain("这次任务没有完成。");
    expect(taskStatus).not.toContain("这次阅读没有完成");
    expect(taskStatus).toContain("Requirement extraction unavailable (timeout).");
  });

  test("the intake stores a sanitized reading error and no image address or secret", async () => {
    const started = startSourceReading({
      url: "https://example.test/synthetic-article",
      kind: "web",
      title: "Synthetic article",
      text: "Read it",
      language: "zh",
      delivery: "read-and-remember",
      actor: { device: "test", scope: "standard" },
    });
    const secretUrl = "https://user:pass-value@images.example.test/a.png?xsec_token=SECRET-TOKEN&sign=PRIVATE";
    await expect(prepareArticleReading(db().task(started.task.id)!, {
      page: async () => { throw new Error(`direct fetch failed at ${secretUrl}`); },
      browser: async () => { throw new Error("browser fallback unavailable"); },
    })).rejects.toThrow(/没能读到这篇文章的正文/);

    const task = db().task(started.task.id)!;
    expect(task.meta.readingError).toContain("direct fetch failed");
    expect(task.meta.readingError).not.toContain("pass-value");
    expect(task.meta.readingError).not.toContain("SECRET-TOKEN");
    expect(task.meta.readingError).not.toContain("PRIVATE");
    expect(task.meta.readingError).not.toMatch(/[?#]/);
  });

  test("a restored record stores only counts and safe categories, never an address or exception", async () => {
    const { task } = await preparedImageTask();
    const stored = String(task.meta.readingImageFacts);
    for (const image of IMAGES) expect(stored).not.toContain(image);
    expect(stored).not.toContain("SECRET-TOKEN");
    expect(stored).not.toContain("fetch failed");
    expect(String(task.meta.readingImageFailures)).not.toContain("SECRET-TOKEN");
    expect(String(task.meta.readingImageFailures)).not.toContain("fetch failed");
  });
});

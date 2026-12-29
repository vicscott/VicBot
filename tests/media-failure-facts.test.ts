import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationTargetWindow } from "../src/answer/conversation-targets";
import type { IntakeOptions } from "../src/engine/tasks";
import type { SemanticPlan } from "../src/semantics/intake";

/**
 * Offline evidence for structured media diagnosis.
 *
 * Every image address is synthetic, the reader, loader, vision and store hook are injected, and the
 * database is an in-memory store. Nothing here resolves a real host, sends a message or calls a
 * model. The tests assert that the intake writes one structured media record bound to the request
 * and source version, that diagnosis reads it back with safe categories only, and that `status` and
 * `diagnose` answer differently without inventing an image census for a non-image failure.
 */

const ROOT = mkdtempSync(join(tmpdir(), "vicbot-media-failure-facts-"));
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
} = await import("../src/answer/conversation-request");
const { prepareArticleReading } = await import("../src/article-intake");
const { resolveConversationTurn } = await import("../src/answer/conversation-entry");
const { grantForContext, permissionDigest } = await import("../src/context/scope");
const { channelGrant } = await import("../src/answer/store");
const { configuredMemoryEpoch } = await import("../src/answer/epoch");
const { projectForTask } = await import("../src/wake/memory");
const { startSourceReading } = await import("../src/reading-task");
const { saveXhsShare } = await import("../src/social/xhs");
const { db, Store, useStore } = await import("../src/store");

afterAll(() => {
  if (SAVED.VICBOT_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = SAVED.VICBOT_HOME;
  if (SAVED.VICBOT_MEMORY_DIR === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = SAVED.VICBOT_MEMORY_DIR;
  rmSync(ROOT, { recursive: true, force: true });
});

function fixture(seed: number): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < bytes.length; i += 1) bytes[i] = seed;
  return bytes;
}

function ordinalOf(url: string): number {
  return Number(/n(\d+)\.png$/.exec(url)?.[1] ?? 0);
}

/**
 * Eleven images: one download failure, one duplicate, one recognition miss, one store failure and
 * one skipped position. The remaining images are read in order.
 */
async function preparedImageTask() {
  useStore(new Store(":memory:"));
  const noteId = "6578abcdef0123456789abcd";
  const url = `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=SECRET-TOKEN&xsec_source=pc_share`;
  const images = Array.from({ length: 11 }, (_, index) => `https://images.example.test/n${index + 1}.png`);
  const saved = saveXhsShare({ url, title: "带图笔记", text: "分享文字" }, { actor: { device: "test" } });
  const started = startSourceReading({
    url,
    kind: "xiaohongshu",
    title: "带图笔记",
    text: "分享文字",
    language: "zh",
    delivery: "read-and-remember",
    actor: { device: "test", scope: "standard" },
    sourceId: saved.item.id,
    reader: async (target) => ({ status: "ok", url: target, noteId, title: "带图笔记", body: "正文", images }),
  });
  const prepared = await prepareArticleReading(db().task(started.task.id)!, {
    reader: async (target) => ({ status: "ok", url: target, noteId, title: "带图笔记", body: "正文", images }),
    image: async (target) => {
      if (ordinalOf(target) === 2) throw new Error("fetch failed for https://images.example.test/n2.png?token=SECRET-TOKEN");
      return fixture(ordinalOf(target));
    },
    vision: async (batch) => batch.map((bytes) => {
      const ordinal = bytes[8]!;
      if (ordinal === 4) return "";
      if (ordinal === 1 || ordinal === 3) return "同一段图片说明。";
      return `图片 ${ordinal} 的说明。`;
    }),
    onImage: (_source, image) => {
      if (image.ordinal === 6) throw new Error("the disk is full at /private/secret/path");
    },
  });
  return { prepared, saved, images, url };
}

describe("structured media diagnosis", () => {
  test("the intake stores download, store, recognition, read, duplicate, skipped and failure codes against the request and source version", async () => {
    const { prepared, saved, images, url } = await preparedImageTask();
    const task = db().task(prepared.task.id)!;
    const source = db().savedSource(saved.item.id)!;
    const record = parseReadingImageFactsRecord(task.meta.readingImageFacts);

    expect(record).not.toBeNull();
    expect(record!.requestId).toBe(task.meta.articleRequestId ?? null);
    expect(record!.sourceId).toBe(source.id);
    expect(record!.sourceVersion).toBe(mediaSourceVersion(source));
    expect(record!.discovered).toBe(11);
    expect(record!.downloaded).toBe(9);
    expect(record!.stored).toBe(8);
    expect(record!.recognized).toBe(8);
    expect(record!.read).toBe(7);
    expect(record!.duplicates).toBe(1);
    expect(record!.skipped).toBe(1);
    expect(record!.acquisitionFailures).toBe(2);
    expect(record!.recognitionFailures).toBe(1);
    expect(record!.failures.map((item) => [item.ordinal, item.stage, item.code]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [2, "acquisition", "network"],
      [4, "recognition", "recognition"],
      [6, "acquisition", "store"],
    ]);
    const stored = String(task.meta.readingImageFacts);
    for (const image of images) expect(stored).not.toContain(image);
    expect(stored).not.toContain("SECRET");
    expect(stored).not.toContain(url);
    expect(stored).not.toContain("/private/secret/path");

    // The older failure array keeps its exact shape for readers that already parse it.
    const legacy = JSON.parse(String(task.meta.readingImageFailures)) as Array<{ ordinal: number; stage: string; code: string }>;
    expect(legacy.map((item) => [item.ordinal, item.stage, item.code]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [2, "acquisition", "network"],
      [4, "recognition", "recognition"],
      [6, "acquisition", "store"],
    ]);
  });

  test("real diagnosis reads the stored counts and safe categories back", async () => {
    const { prepared, saved } = await preparedImageTask();
    const task = db().task(prepared.task.id)!;
    const source = db().savedSource(saved.item.id)!;
    const facts = readingDiagnosisFacts({
      status: task.status,
      meta: task.meta,
      source,
      sourceVersion: mediaSourceVersion(source),
    });

    expect(facts.discovered).toBe(11);
    expect(facts.acquired).toBe(9);
    expect(facts.stored).toBe(8);
    expect(facts.recognized).toBe(8);
    expect(facts.read).toBe(7);
    expect(facts.duplicates).toBe(1);
    expect(facts.skipped).toBe(1);
    expect(facts.acquisitionFailures).toBe(2);
    expect(facts.recognitionFailures).toBe(1);
    expect(facts.staleMedia).toBeUndefined();
    expect(conversationDiagnosis(facts).causeUnknown).toBeFalse();
    expect(conversationDiagnosis(facts).loginWall).toBeFalse();

    const diagnose = conversationDiagnosisReply("diagnose", facts, "zh");
    expect(diagnose).toContain("已发现数量：11");
    expect(diagnose).toContain("已获取数量：9");
    expect(diagnose).toContain("已存储数量：8");
    expect(diagnose).toContain("已识别数量：8");
    expect(diagnose).toContain("已读取数量：7");
    expect(diagnose).toContain("获取失败数量：2");
    expect(diagnose).toContain("识别失败数量：1");
    expect(diagnose).toContain("重复数量：1");
    expect(diagnose).toContain("超出上限数量：1");
    expect(diagnose).toContain("失败分类：");
    expect(diagnose).toContain("第 2 张 获取=network");
    expect(diagnose).toContain("第 4 张 识别=recognition");
    expect(diagnose).toContain("第 6 张 获取=store");
    expect(diagnose).not.toContain("登录后可以重试");
    expect(diagnose).not.toContain("https://");
    expect(diagnose).not.toContain("SECRET");

    const status = conversationDiagnosisReply("status", facts, "zh");
    expect(status).toContain(`状态：${task.status}`);
    expect(status).toContain("配图：发现 11 张，已读取 7 张，失败 3 张。");
    expect(status).not.toContain("获取失败数量");
    expect(status).not.toContain("失败分类");

    const english = conversationDiagnosisReply("status", facts, "en");
    expect(english).toContain("Images: discovered 11, read 7, failed 3.");
  });

  test("a record from another request or source version is ignored instead of shown against the live task", async () => {
    const { prepared, saved } = await preparedImageTask();
    const task = db().task(prepared.task.id)!;
    const source = db().savedSource(saved.item.id)!;

    const otherRequest = readingDiagnosisFacts({
      status: "failed",
      meta: { ...task.meta, articleRequestId: "another-request" },
      source,
      sourceVersion: mediaSourceVersion(source),
    });
    expect(otherRequest.acquired).toBeNull();
    expect(otherRequest.failures).toBeUndefined();
    expect(otherRequest.staleMedia).toBeTrue();
    expect(conversationDiagnosisReply("diagnose", otherRequest, "zh")).toContain("图片记录与当前请求或来源版本不一致");

    const otherVersion = readingDiagnosisFacts({
      status: "failed",
      meta: task.meta,
      source,
      sourceVersion: "another-source-version",
    });
    expect(otherVersion.staleMedia).toBeTrue();
    expect(otherVersion.acquisitionFailures).toBeNull();

    const otherSource = readingDiagnosisFacts({
      status: "failed",
      meta: task.meta,
      source: { ...source, id: "another-source" },
      sourceVersion: mediaSourceVersion(source),
    });
    expect(otherSource.staleMedia).toBeTrue();
    expect(otherSource.read).toBeNull();
  });

  test("the older failure array is read as structured evidence and a sign-in suggestion needs a confirmed wall", async () => {
    const source = { articleMetadata: { images: ["https://images.example.test/a.png", "https://images.example.test/b.png"] } };
    const legacy = JSON.stringify([
      { ordinal: 2, stage: "acquisition", code: "login-required", reason: "see https://images.example.test/b.png?token=SECRET" },
      { ordinal: 1, stage: "recognition", code: "recognition", reason: "vision exception" },
      { ordinal: 3, stage: "acquisition", code: "not-a-pipeline-code", reason: "ignored" },
    ]);
    const facts = readingDiagnosisFacts({
      status: "failed",
      meta: { readingImageFailures: legacy, readingStage: "login" },
      source,
    });
    expect(facts.discovered).toBe(2);
    expect(facts.acquisitionFailures).toBe(1);
    expect(facts.recognitionFailures).toBe(1);
    expect(facts.failures!.map((item) => item.code)).toEqual(["login-required", "recognition"]);
    const diagnosis = conversationDiagnosis(facts);
    expect(diagnosis.loginWall).toBeTrue();
    expect(diagnosis.loginRequired).toEqual([2]);

    const text = conversationDiagnosisReply("diagnose", facts, "zh");
    expect(text).toContain("第 2 张返回登录墙（已确认需要登录）；登录后可以重试这几张。");
    expect(text).toContain("第 2 张 获取=login-required");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("SECRET");

    const refused = readingDiagnosisFacts({
      status: "failed",
      meta: {
        readingImageFailures: JSON.stringify([{ ordinal: 3, stage: "acquisition", code: "unauthorized" }]),
        readingStage: "login",
      },
      source,
    });
    expect(conversationDiagnosis(refused).loginWall).toBeFalse();
    const refusedText = conversationDiagnosisReply("diagnose", refused, "zh");
    expect(refusedText).toContain("登录证据：readingStage=login");
    expect(refusedText).not.toContain("登录后可以重试");
  });

  test("the entry answers status and diagnose from the same stored record with different shapes", async () => {
    const { prepared } = await preparedImageTask();
    const task = db().task(prepared.task.id)!;
    const grant = channelGrant(grantForContext(task.id, "full"), "test", "full");
    const window: ConversationTargetWindow = {
      version: 1,
      at: Date.now(),
      expiresAt: Date.now() + 60_000,
      actorDevice: "test",
      actorScope: "full",
      parallel: null,
      projectId: projectForTask(task).id,
      taskId: task.id,
      rootTaskId: task.id,
      permission: permissionDigest(grant),
      memoryEpoch: configuredMemoryEpoch() ?? "0",
      targets: [{
        code: "c1", kind: "conversation", taskId: task.id, title: "current conversation",
        sourceId: null, delivered: false, current: true, previous: false, mediaOrdinals: [], removable: false,
        origin: "conversation", rowId: null, sourceVersion: null, messageVersion: null,
      }],
      currentCode: "c1",
      previousCode: null,
    };
    const opts = { taskId: task.id, context: task.id, fresh: false } as unknown as IntakeOptions;
    const turnFor = (action: "status" | "diagnose") => resolveConversationTurn({
      plan: {
        language: "zh",
        understanding: {
          language: "zh", needsClarification: false, relation: "follow-up", intents: [],
          conversationRequest: { action },
        },
      } as unknown as SemanticPlan,
      window,
      opts,
      actor: { device: "test", scope: "full" },
    });

    const status = turnFor("status");
    expect(status.kind).toBe("plan");
    if (status.kind !== "plan") return;
    expect(status.plan.answerReply).toContain("配图：发现 11 张");
    expect(status.plan.answerReply).not.toContain("获取失败数量");

    const diagnose = turnFor("diagnose");
    expect(diagnose.kind).toBe("plan");
    if (diagnose.kind !== "plan") return;
    expect(diagnose.plan.answerReply).toContain("已存储数量：8");
    expect(diagnose.plan.answerReply).toContain("第 6 张 获取=store");
  });

  test("a non-image failure gets a concise cause, not an image census", async () => {
    const facts = readingDiagnosisFacts({ status: "failed", meta: { readingError: "未能打开登录页面。" } });
    const diagnose = conversationDiagnosisReply("diagnose", facts, "zh");
    expect(diagnose).toContain("状态：failed");
    expect(diagnose).toContain("记录的原因：未能打开登录页面。");
    expect(diagnose).not.toContain("已发现数量");
    expect(diagnose).not.toContain("获取失败数量");
    expect(diagnose).not.toContain("识别失败数量");

    const status = conversationDiagnosisReply("status", facts, "zh");
    expect(status).toContain("状态：failed");
    expect(status).not.toContain("配图");

    const unknown = conversationDiagnosisReply("diagnose", { status: "failed" }, "en");
    expect(unknown).toContain("Status: failed");
    expect(unknown).not.toContain("Discovered");
    expect(unknown).toContain("Cause unknown");
  });

  test("the historical image note is quoted verbatim and never parsed into counts", async () => {
    const note = "配图共 3 张，视觉模型提取 1 张，重复 0 张，下载失败 1 张（第 1 张），识别失败 1 张（第 2 张），超出上限 1 张。未读取的内容不能推断。";
    const facts = readingDiagnosisFacts({ status: "failed", meta: { readingImageNote: note } });
    expect(facts.readingImageNote).toBe(note);
    expect(facts.recognized).toBeNull();
    expect(facts.acquisitionFailures).toBeNull();
    expect(facts.recognitionFailures).toBeNull();
    const text = conversationDiagnosisReply("diagnose", facts, "zh");
    expect(text).toContain(`历史图片记录（原文）：${note}`);
    expect(text).toContain("获取失败数量：未知");
    expect(text).not.toContain("获取失败数量：1");
  });
});

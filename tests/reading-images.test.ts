import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareArticleReading } from "../src/article-intake";
import { persistArticleUnderstanding } from "../src/article-understanding";
import { renderArticleBrief } from "../src/article-brief";
import { emptyArticleRecord } from "../src/article-store";
import { readArticleArtifact } from "../src/article-store";
import { contentCoverage } from "../src/content-coverage";
import { createTask } from "../src/engine/create";
import { saveSource, updateArticleSource } from "../src/library";
import { readingConnections } from "../src/reading-connections";
import { appendImageEvidence, collectReadingImageEvidence, hasLegacyImageEvidence, isLegacyImageEvidence, isReadingImageEvidence, readingImageLabel, readingImageSummary } from "../src/reading-images";
import { startSourceReading } from "../src/reading-task";
import { saveXhsShare } from "../src/social/xhs";
import type { XhsReadResult } from "../src/social/xhs-reader";
import { db, Store, useStore } from "../src/store";

const NOTE_ID = "6578abcdef0123456789abcd";
const FULL = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=SECRET-TOKEN&xsec_source=pc_share`;
const CANONICAL = `https://www.xiaohongshu.com/explore/${NOTE_ID}`;
const IMAGES = ["https://sns-webpic-qc.xhscdn.com/2026/p4-a.jpg", "https://sns-webpic-qc.xhscdn.com/2026/p4-b.jpg"];
const BODY = "图文笔记正文：先记录样本标签，再核对批次效应。";
const homes: string[] = [];
const savedMemoryDir = process.env.VICBOT_MEMORY_DIR;
const actor = { device: "test", scope: "standard" as const };

beforeEach(() => {
  useStore(new Store(":memory:"));
  const home = mkdtempSync(join(tmpdir(), "vicbot-p4-images-"));
  homes.push(home);
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
});

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  if (savedMemoryDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = savedMemoryDir;
});

function reader(overrides: Partial<XhsReadResult> = {}): (url: string) => Promise<XhsReadResult> {
  return async (url) => ({
    status: "ok",
    url,
    noteId: NOTE_ID,
    title: "图片笔记",
    author: "作者",
    body: BODY,
    images: IMAGES,
    ...overrides,
  });
}

function start(imageReader: (url: string) => Promise<XhsReadResult>) {
  const saved = saveXhsShare({ url: FULL, title: "图片笔记", text: "分享文字" }, { actor: { device: "test" } });
  return startSourceReading({
    url: FULL,
    kind: "xiaohongshu",
    title: "图片笔记",
    text: "分享文字",
    language: "zh",
    delivery: "read-and-remember",
    actor,
    sourceId: saved.item.id,
    reader: imageReader,
  });
}

function visionByByte(texts: Record<number, string>) {
  return async (images: Uint8Array[]) => images.map(bytes => texts[bytes[0]!] ?? "");
}

async function prepare(started: ReturnType<typeof start>, texts: Record<number, string>) {
  return prepareArticleReading(db().task(started.task.id)!, {
    reader: reader({ status: "partial", body: undefined }),
    image: async (url) => new Uint8Array([url === IMAGES[0] ? 1 : 2]),
    vision: visionByByte(texts),
  });
}

describe("image evidence collection", () => {
  test("only the first ten images are eligible, retries fill missing positions without renumbering", async () => {
    const urls = Array.from({length: 13}, (_,i) => "https://cdn.example.org/" + (i+1));
    const requested: number[] = [];
    const input = { urls, sectionName: "xhs:image", image: async (url: string) => {
      const n = Number(new URL(url).pathname.slice(1)); requested.push(n); return new Uint8Array([n]);
    }, vision: async (images: Uint8Array[]) => images.map(b => "图" + b[0]) };
    const first = await collectReadingImageEvidence({ ...input, vision: async images => images.map(b => b[0] === 4 ? "" : "图" + b[0]) });
    expect(requested).toEqual([1,2,3,4,5,6,7,8,9,10]);
    expect(first.skipped).toBe(3);
    expect(first.unresolved).toBe(1);
    requested.length = 0;
    const second = await collectReadingImageEvidence({ ...input, previous: appendImageEvidence([], first.sections, CANONICAL) });
    expect(requested).toEqual([4]);
    expect(second.sections.map(s => s.text)).toEqual(Array.from({ length: 10 }, (_,i) => "图" + (i+1)));
  });

  test("X photo evidence becomes part of the same saved message", async () => {
    const url = "https://x.com/test/status/1234567890123456789";
    const started = startSourceReading({ url, kind: "x", title: "图片消息", text: "读取", language: "zh", delivery: "summarize", actor: { device: "local", scope: "full" } });
    const prepared = await prepareArticleReading(started.task, {
      xreader: async () => ({ url, id: "1234567890123456789", author: {id:"1", username:"test", name:"Test"}, createdAt:"", text:"一条带图的帖子", images:["https://pbs.twimg.com/media/X.jpg"] }),
      image: async () => new Uint8Array([1]), vision: async () => ["红色扇形占比 65%"],
    });
    expect(prepared.context.text).toContain("红色扇形占比 65%");
    const item = db().savedSource(started.source.id)!;
    expect(readArticleArtifact(item.id, item.articleContentPath)).toContain("红色扇形占比 65%");
    expect(prepared.context.text).not.toContain("firstAuthor");
  });
  test("keeps image order, deduplicates the page and earlier images, and never leaks URLs", async () => {
    const coverage = await collectReadingImageEvidence({
      urls: ["https://cdn.example.test/a.jpg?sign=SECRET"],
      body: "第一段：先对齐样本标签，再核对批次效应，最后记录观察者。",
      language: "zh",
      sectionName: "xhs:image",
      image: async () => new Uint8Array([1]),
      vision: async () => ["第一段：先对齐样本标签，再核对批次效应，最后记录观察者。"],
    });
    expect(coverage.sections).toHaveLength(0);
    expect(coverage.duplicate).toBe(1);
    expect(coverage.unresolved).toBe(0);
    expect(coverage.note).not.toContain("SECRET");
    expect(coverage.note).not.toContain("cdn.example.test");
  });

  test("reports an unavailable vision model once and does not invent image content", async () => {
    const coverage = await collectReadingImageEvidence({
      urls: IMAGES,
      language: "en",
      image: async () => new Uint8Array([1]),
      vision: async () => {
        throw new Error("unavailable");
      },
    });
    expect(coverage.note).not.toContain("OCR");
    expect(coverage.resolved).toBe(0);
    expect(coverage.unresolved).toBe(2);
    expect(coverage.note).toContain("Recognition failures: 2");
    expect(coverage.note).not.toContain(IMAGES[0]!);
  });

  test("appending images keeps body evidence first and trims only the body tail", () => {
    const existing = Array.from({ length: 4 }, (_, index) => ({
      id: `e${index + 1}`,
      section: "xhs:body",
      text: `正文段落 ${index + 1}，足够长以保留为证据。`,
      sourceUrl: CANONICAL,
    }));
    const merged = appendImageEvidence(existing, [
      { section: "xhs:image 1", text: "图片中的文字步骤一：先登记。", },
      { section: "xhs:image 2", text: "图片中的文字步骤二：再复核。", },
    ], CANONICAL, 3);
    expect(merged.map((item) => item.section)).toEqual(["xhs:body", "xhs:image 1", "xhs:image 2"]);
    expect(merged.map((item) => item.id)).toEqual(["e1", "e2", "e3"]);
  });
});

describe("Xiaohongshu images enter the unified reading", () => {
  test("vision handles diagrams and follow-ups reuse the original images", async () => {
    const started = start(reader());

    const prepared = await prepareArticleReading(db().task(started.task.id)!, {
      reader: reader(),
      image: async url => new Uint8Array([url === IMAGES[0] ? 1 : 2]),
      vision: async bytes => bytes.map(b => b[0] === 1 ? "蓝线高于红线" : "第二张图片说明各个地区的交通费用与出行时间。"),
    });
    const source = db().savedSource(started.source.id)!;
    expect(source.articleEvidence?.map(e => e.section)).toEqual(["xhs:body", "xhs:image 1 (vision)", "xhs:image 2 (vision)"]);
    expect(prepared.task.meta.readingImageNote).toContain("视觉模型提取 2 张");
    expect(prepared.context.text).toContain("蓝线高于红线");
    expect(contentCoverage(source, "zh").label).toContain("来源正文与图片文字");
    const { articleReadingContext } = await import("../src/article-intake");
    const followUp = articleReadingContext(source, "zh", "read");
    expect(followUp.text).toContain("蓝线高于红线");
    expect(followUp.text).toContain("交通费用");
    const raw = readArticleArtifact(source.id, source.articleContentPath)!;
    expect(raw).toContain(BODY);
    expect(raw).toContain("蓝线高于红线");
    expect(raw).toContain("交通费用");
    expect(followUp.text).not.toContain("SECRET-TOKEN");
  });

  test("failed downloads preserve numbering and a vision outage leaves gaps without local recognition", async () => {
    const result = await collectReadingImageEvidence({ urls: IMAGES, language: "zh", sectionName: "xhs:image",
      image: async url => { if (url === IMAGES[0]) throw new Error("SECRET"); return new Uint8Array([2]); },
      vision: async () => { throw new Error("SECRET"); },
    });
    expect(result.sections).toEqual([]);
    expect(result.note).toContain("下载失败 1 张（第 1 张）");
    expect(result.note).toContain("识别失败 1 张（第 2 张）");
    expect(result.note).not.toContain("SECRET");
  });

  test("only valid, ordered image responses can be attributed to an attachment", async () => {
    const { parseVision, visionInput } = await import("../src/engine/message-vision");
    const { indexes, images } = visionInput([new Uint8Array([1]), Buffer.from("RIFF0000WEBPtest")]);
    expect(indexes).toEqual([1]);
    expect(images[0]?.mimeType).toBe("image/webp");
    expect(parseVision('[{"image":1,"text":"A https://example.org/?sign=private","visual":"圆形"}]', indexes, 2)).toEqual(["", "A\n图示描述：圆形"]);
    expect(parseVision('[{"image":2,"text":"A","visual":"圆形"}]', indexes, 2)).toEqual(["", ""]);
    expect(parseVision('not JSON', indexes, 2)).toEqual(["", ""]);
  });
  test("an image-only note becomes readable from ordered vision evidence", async () => {
    const started = start(reader({ status: "partial", body: undefined, images: IMAGES }));
    const prepared = await prepareArticleReading(db().task(started.task.id)!, {
      reader: reader({ status: "partial", body: undefined }),
      image: async (url) => new Uint8Array([url === IMAGES[0] ? 1 : 2]),
      vision: visionByByte({ 1: "图片一：先对齐样本标签，再核对批次效应，最后记录观察者。", 2: "图片二：记录日期、设备型号、观察者和批次编号。" }),
    });
    const source = db().savedSource(started.source.id)!;
    expect(prepared.task.meta.articlePrepared).toBe("1");
    expect(prepared.task.meta.readingImageNote).toContain("视觉模型");
    expect(source.articleEvidence?.map((item) => item.section)).toEqual(["xhs:image 1 (vision)", "xhs:image 2 (vision)"]);
    expect(source.articleEvidence?.map((item) => item.text)).toEqual([
      "图片一：先对齐样本标签，再核对批次效应，最后记录观察者。",
      "图片二：记录日期、设备型号、观察者和批次编号。",
    ]);
    expect(prepared.context.text).toContain("图片一");
    expect(prepared.context.text).toContain("视觉模型");
    expect(contentCoverage(source, "zh").label).toContain("来源图片文字");
    expect(renderArticleBrief(source, "zh")).toContain("图片证据");
    const persisted = persistArticleUnderstanding(source.id, JSON.stringify({
      contentPrimary: "tutorial",
      contentTags: [],
      summary: "图片笔记给出了样本标签与批次效应的核对步骤。",
      summaryEvidenceIds: ["e1"],
      conclusions: [{ text: "先对齐样本标签。", evidenceIds: ["e1"] }],
      methods: [{ text: "记录设备型号和观察者。", evidenceIds: ["e2"] }],
      limitations: [{ text: "部分图片未读取。", evidenceIds: ["e2"] }],
      language: "zh",
      evidenceIds: ["e1", "e2"],
      gaps: [],
    }), "zh");
    expect(persisted.understanding.contentPrimary).toBe("tutorial");
    expect(persisted.understanding.briefText).toContain("配图证据");
    expect(source.articleContentPath).toBeTruthy();
    expect(JSON.stringify(db().task(started.task.id)!.meta)).not.toContain("SECRET-TOKEN");
    expect(JSON.stringify(prepared.context)).not.toContain("SECRET-TOKEN");
  });

  test("image text is appended after the note body and duplicates are cited once", async () => {
    const started = start(reader({ status: "ok", body: BODY }));
    const prepared = await prepareArticleReading(db().task(started.task.id)!, {
      reader: reader({ status: "ok", body: BODY }),
      image: async (url) => new Uint8Array([url === IMAGES[0] ? 1 : 2]),
      vision: visionByByte({ 1: BODY, 2: "图片二：补充记录设备型号、观察者和批次编号。" }),
    });
    const source = db().savedSource(started.source.id)!;
    expect(prepared.task.meta.articlePrepared).toBe("1");
    expect(source.articleEvidence?.map((item) => item.section)).toEqual(["xhs:body", "xhs:image 2 (vision)"]);
    expect(source.articleEvidence?.map((item) => item.text)).toEqual([BODY, "图片二：补充记录设备型号、观察者和批次编号。"]);
    expect(source.articleEvidence?.filter((item) => item.text === BODY)).toHaveLength(1);
  });

  test("a body survives an unavailable vision model, and the downgrade is recorded", async () => {
    const started = start(reader({ status: "ok", body: BODY }));
    const prepared = await prepareArticleReading(db().task(started.task.id)!, {
      reader: reader({ status: "ok", body: BODY }),
      image: async () => new Uint8Array([1]),
      vision: async () => {
        throw new Error("unavailable");
      },
    });
    const source = db().savedSource(started.source.id)!;
    expect(prepared.task.meta.articlePrepared).toBe("1");
    expect(prepared.task.meta.readingImageNote).toContain("识别失败");
    expect(source.articleEvidence?.map((item) => item.section)).toEqual(["xhs:body"]);
    expect(readingImageLabel(source, "zh")).toContain("没有形成独立图片证据");
    expect(db().events(started.task.id).some((event) => event.event.kind === "notice" && event.event.text.includes("识别失败"))).toBeTrue();
  });

  test("stored image addresses can be read by vision when the reader is unavailable on a later attempt", async () => {
    const started = start(reader({ status: "partial", body: undefined, images: IMAGES }));
    updateArticleSource(started.source.id, {
      articleMetadata: { title: "图片笔记", articleType: "image", source: "page", images: IMAGES },
    });
    const prepared = await prepareArticleReading(db().task(started.task.id)!, {
      reader: async () => ({ status: "error", url: FULL, reason: "plugin unavailable" }),
      image: async (url) => new Uint8Array([url === IMAGES[0] ? 1 : 2]),
      vision: visionByByte({ 1: "图片一：先对齐样本标签，再核对批次效应，最后记录观察者。", 2: "图片二：记录日期、设备型号、观察者和批次编号。" }),
    });
    const source = db().savedSource(started.source.id)!;
    expect(prepared.task.meta.articlePrepared).toBe("1");
    expect(source.articleEvidence?.map((item) => item.section)).toEqual(["xhs:image 1 (vision)", "xhs:image 2 (vision)"]);
    expect(JSON.stringify(prepared.context)).not.toContain("SECRET-TOKEN");
  });

  test("without a body, an unavailable vision model fails readably and keeps the bookmark", async () => {
    const started = start(reader({ status: "partial", body: undefined, images: IMAGES }));
    await expect(prepareArticleReading(db().task(started.task.id)!, {
      reader: reader({ status: "partial", body: undefined }),
      image: async () => new Uint8Array([1]),
      vision: async () => {
        throw new Error("unavailable");
      },
    })).rejects.toThrow("识别失败");
    const source = db().savedSource(started.source.id)!;
    expect(source.articleEvidence ?? []).toEqual([]);
    expect(source.articleContentPath ?? null).toBeNull();
    expect(db().task(started.task.id)!.meta.readingError).toContain("识别失败");
    expect(JSON.stringify(db().task(started.task.id)!.meta)).not.toContain("SECRET-TOKEN");
  });
});

test("coverage and the brief mark image-only and mixed image text without claiming page text", () => {
  const imageOnly = saveSource({
    url: CANONICAL,
    articleMetadata: { title: "图片笔记", articleType: "image", source: "page", images: IMAGES },
    articleEvidence: [
      { id: "e1", section: "xhs:image 1", text: "图片一：先对齐样本标签，再核对批次效应。", sourceUrl: CANONICAL },
    ],
  }).item;
  const imageCoverage = contentCoverage(imageOnly, "zh");
  expect(imageCoverage.level).toBe("source");
  expect(imageCoverage.label).toContain("来源图片文字");
  expect(imageCoverage.prompt).toContain("图片");
  expect(imageCoverage.prompt).toContain("缺口");

  const mixed = saveSource({
    url: `${CANONICAL}-mixed`,
    articleMetadata: { title: "图文笔记", articleType: "text", source: "page", images: IMAGES },
    articleEvidence: [
      { id: "e1", section: "xhs:body", text: BODY, sourceUrl: CANONICAL },
      { id: "e2", section: "xhs:image 1", text: "图片一：补充记录观察者和批次编号。", sourceUrl: CANONICAL },
    ],
  }).item;
  expect(contentCoverage(mixed, "en").label).toContain("Source text and image text");
  expect(contentCoverage(mixed, "zh").prompt).toContain("图片识别");
});

test("legacy image sections stay readable but never count as vision success", () => {
  const source = saveSource({
    url: CANONICAL + "-legacy",
    articleMetadata: { title: "旧图片笔记", articleType: "image", source: "page", images: IMAGES },
    articleEvidence: [
      { id: "e1", section: "OCR 1", text: "旧版图片识别文字：样本标签。", sourceUrl: CANONICAL },
      { id: "e2", section: "OCR 2", text: "旧版图片识别文字：批次效应。", sourceUrl: CANONICAL },
    ],
  }).item;
  expect(isReadingImageEvidence({ section: "OCR 1" })).toBeTrue();
  expect(isLegacyImageEvidence({ section: "OCR 1" })).toBeTrue();
  expect(hasLegacyImageEvidence(source.articleEvidence)).toBeTrue();
  const summary = readingImageSummary(source);
  expect(summary.resolved).toBe(2);
  expect(summary.vision).toBe(0);
  expect(summary.legacy).toBe(2);
  expect(readingImageLabel(source, "zh")).toContain("旧版图片文字");
  expect(readingImageLabel(source, "zh")).toContain("未计入视觉模型识别成功");
  expect(contentCoverage(source, "zh").label).toContain("来源图片文字");
});

describe("authorized personal association after independent reading", () => {
  function understanding() {
    return {
      ...emptyArticleRecord().understanding,
      status: "complete" as const,
      contentPrimary: "tutorial" as const,
      contentTags: [],
      summary: "UK Biobank 数据核对与批次效应检查步骤。",
      summaryEvidenceIds: ["e1"],
      entities: [{ name: "UK Biobank", kind: "dataset" as const, evidenceIds: ["e1"] }],
      keywords: ["UK Biobank", "batch effects"],
      conclusions: [{ text: "先对齐样本标签。", evidenceIds: ["e1"] }],
      evidenceIds: ["e1"],
      language: "zh" as const,
      generatedAt: Date.now(),
    };
  }

  test("a practical note links its saved evidence, project, source task and related saved record", () => {
    const task = createTask({ goal: "阅读图片笔记", route: "explore", effort: "standard", meta: { actorScope: "standard", project: "p4", projectLabel: "P4 统一理解" } });
    const source = saveSource({
      url: CANONICAL,
      title: "图片笔记",
      taskId: task.id,
      articleEvidence: [{ id: "e1", section: "xhs:image 1", text: "UK Biobank 数据核对步骤：先对齐样本标签。", sourceUrl: CANONICAL }],
      articleUnderstanding: understanding(),
    }).item;
    const related = saveSource({
      url: "https://example.org/uk-biobank-notes",
      title: "UK Biobank 记录",
      taskId: task.id,
      articleEvidence: [{ id: "e1", section: "body", text: "UK Biobank 的样本标签需要先对齐。", sourceUrl: "https://example.org/uk-biobank-notes" }],
      articleUnderstanding: understanding(),
    }).item;
    const sibling = createTask({ goal: "核对 UK Biobank 样本标签与批次效应", route: "explore", effort: "standard", meta: { actorScope: "standard", project: "p4", projectLabel: "P4 统一理解" } });
    const otherProject = createTask({ goal: "核对 UK Biobank 样本标签与批次效应", route: "explore", effort: "standard", meta: { actorScope: "standard", project: "other", projectLabel: "Other" } });
    const text = readingConnections(task, source);
    expect(text).toContain("原文证据");
    expect(text).toContain("所属项目");
    expect(text).toContain("P4 统一理解");
    expect(text).toContain("推断关联");
    expect(text).toContain(related.id);
    expect(text).toContain(`相关任务 #${sibling.id}`);
    expect(text).not.toContain(otherProject.id);
    expect(readingConnections({ ...task, meta: { ...task.meta, actorScope: "notify" } }, source)).toBe("");
    expect(readingConnections({ ...task, meta: { ...task.meta, actorScope: "standard", articleDelivery: "save" } }, source)).toBe("");
  });
});

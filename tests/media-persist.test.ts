import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The real host paths that persist an original image before recognition: an article reading and a
 * person's own message. Every fixture is synthetic, every home is a fresh temporary directory and
 * no page, model, channel or network is called.
 */
const savedHome = process.env.VICBOT_HOME;
const savedMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-media-persist-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-media-persist-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const { ATTACHMENT_DIR } = await import("../src/config");
const { blobPath, claimForTask, orderedFiles, startupAttachments, uploadAttachment } = await import("../src/attachments");
const { articleImageStore, prepareArticleReading } = await import("../src/article-intake");
const { createTask } = await import("../src/engine/create");
const { personSaid } = await import("../src/engine/host");
const { prepareMessageImages } = await import("../src/engine/message-vision");
const { MEDIA, messageMediaDeadline, readMessageImage, readSourceImage, storeMessageAttachment, storeSourceImage, sweepMedia, withdrawMessageImages } = await import("../src/media/store");
type MediaAccess = import("../src/media/store").MediaAccess;
const { saveSource } = await import("../src/library");
const { db, Store, useStore } = await import("../src/store");
const { seedTemplates } = await import("../src/templates");
const { watchTick } = await import("../src/watch");
const { saveXhsShare } = await import("../src/social/xhs");

type Task = import("../src/types").Task;
type SavedSource = import("../src/types").SavedSource;

const DEVICE = "desktop:persist-owner";
const PARALLEL = "persist-lane";
const NOTE_ID = "6578abcdef0123456789abcd";
const NOTE_URL = `https://www.xiaohongshu.com/explore/${NOTE_ID}`;
const BODY = "图文笔记正文：先记录样本标签，再核对批次效应。";
const IMAGE_URLS = [
  "https://sns-webpic-qc.xhscdn.com/2026/persist-a.png",
  "https://sns-webpic-qc.xhscdn.com/2026/persist-b.png",
  "https://sns-webpic-qc.xhscdn.com/2026/persist-c.png",
];
const MEDIA_DEFAULTS = { ...MEDIA };

function png(seed: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes[39] = seed & 0xff;
  return bytes;
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function imageBytes(url: string): Uint8Array {
  return png(IMAGE_URLS.indexOf(url) + 11);
}

function taskOf(extra: Record<string, string> = {}): Task {
  return createTask({
    title: "Synthetic image reading",
    goal: "Read this synthetic image post",
    route: "explore",
    effort: "quick",
    meta: { actorDevice: DEVICE, actorScope: "standard", parallel: PARALLEL, ...extra },
  });
}

function accessOf(task: Task, overrides: { device?: string; scope?: "full" | "standard" | "notify"; parallel?: string; taskId?: string } = {}): MediaAccess {
  return {
    actor: { device: overrides.device ?? DEVICE, scope: overrides.scope ?? "standard" },
    parallel: overrides.parallel ?? PARALLEL,
    taskId: overrides.taskId ?? task.id,
  };
}

function metadata() {
  return {
    title: "Synthetic image note",
    accountName: "Synthetic account",
    accountAlias: null,
    author: "Synthetic author",
    description: null,
    publishedAt: "2026-01-01",
    coverImage: IMAGE_URLS[0]!,
    articleType: "image" as const,
    copyright: null,
    source: "page" as const,
    images: [...IMAGE_URLS],
  };
}

function saveNote(owner: Task | null = null, evidence = false): SavedSource {
  return saveSource({
    url: NOTE_URL,
    articleUrl: NOTE_URL,
    title: "Synthetic image note",
    articleMetadata: metadata(),
    ...(evidence ? { articleEvidence: [{ id: "e1", section: "xhs:body", text: BODY, sourceUrl: NOTE_URL }] } : {}),
    ...(owner ? { taskId: owner.id, rootId: owner.rootId } : {}),
    origin: "manual",
  }, { device: owner?.meta.actorDevice ?? DEVICE }).item;
}

function reader(url: string) {
  return {
    status: "ok" as const,
    url,
    noteId: NOTE_ID,
    title: "Synthetic image note",
    body: BODY,
    images: [...IMAGE_URLS],
  };
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
  Object.assign(MEDIA, MEDIA_DEFAULTS);
});

afterEach(() => {
  Object.assign(MEDIA, MEDIA_DEFAULTS);
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = savedHome;
  if (savedMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = savedMemory;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
});

describe("article originals on the real preparation path", () => {
  test("a social read stores every original before recognition, with articleSourceId already bound and no vision", async () => {
    const source = saveNote();
    const task = taskOf({ articleUrl: NOTE_URL, readingSourceKind: "xiaohongshu", articleRequestId: "req-persist-social", articleReading: "1" });
    const seenBinding: string[] = [];

    const prepared = await prepareArticleReading(task, {
      reader: async (url) => reader(url),
      image: async (url) => ({ bytes: imageBytes(url), mime: "image/png" }),
      onImage: async (current, image) => {
        seenBinding.push(db().task(task.id)!.meta.articleSourceId ?? "");
        await articleImageStore(task.id)(current, image);
      },
    });

    expect(seenBinding).toEqual([source.id, source.id, source.id]);
    expect(prepared.task.meta.articlePrepared).toBe("1");
    expect(prepared.task.meta.articleSourceId).toBe(source.id);
    const saved = db().savedSource(source.id)!;
    const access = accessOf(task);
    for (const ordinal of [1, 2, 3]) {
      const read = await readSourceImage(access, saved, ordinal);
      expect(read?.ordinal).toBe(ordinal);
      expect(read?.bytes).toEqual(imageBytes(IMAGE_URLS[ordinal - 1]!));
      expect(read?.sha256).toBe(digest(imageBytes(IMAGE_URLS[ordinal - 1]!)));
    }
    expect(await readSourceImage(access, saved, 4)).toBeNull();
    expect(JSON.parse(prepared.task.meta.readingImageFailures ?? "[]")).toEqual([]);
    // No vision model was supplied: the page body remains usable and no image text is invented.
    expect(prepared.context.text).toContain(BODY);
    expect(saved.articleEvidence?.some((item) => item.section.includes("image")) ?? false).toBeFalse();
  });

  test("one refused original is a structured gap and never blocks image text from another position", async () => {
    const source = saveNote();
    const task = taskOf({ articleUrl: NOTE_URL, readingSourceKind: "xiaohongshu", articleRequestId: "req-persist-gap", articleReading: "1" });

    const prepared = await prepareArticleReading(task, {
      reader: async (url) => reader(url),
      image: async (url) => ({ bytes: imageBytes(url), mime: "image/png" }),
      vision: async (images) => images.map((bytes) => `合成图 ${bytes[39]}`),
      onImage: async (current, image) => {
        if (image.ordinal === 2) throw new Error("synthetic original write failure");
        await articleImageStore(task.id)(current, image);
      },
    });

    expect(prepared.context.text).toContain("合成图 13");
    expect(prepared.context.text).toContain("合成图 11");
    const saved = db().savedSource(source.id)!;
    const access = accessOf(task);
    expect((await readSourceImage(access, saved, 1))?.bytes).toEqual(imageBytes(IMAGE_URLS[0]!));
    expect(await readSourceImage(access, saved, 2)).toBeNull();
    expect((await readSourceImage(access, saved, 3))?.bytes).toEqual(imageBytes(IMAGE_URLS[2]!));

    const failures = JSON.parse(prepared.task.meta.readingImageFailures ?? "[]") as Array<Record<string, unknown>>;
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      ordinal: 2,
      stage: "acquisition",
      code: "store",
      retryable: false,
      attempts: 1,
    });
    expect(typeof failures[0]!.reason).toBe("string");
    expect(String(prepared.task.meta.readingImageFailures)).not.toContain("synthetic original write failure");
  });

  test("reusing a library row in another channel lane does not grant its original images", async () => {
    const owner = taskOf({ actorDevice: "wecom-kf:alice", parallel: "kf:alice" });
    const source = saveNote(owner, true);
    await storeSourceImage(accessOf(owner, { device: "wecom-kf:alice", parallel: "kf:alice" }), source, {
      bytes: png(1), mime: "image/png", ordinal: 1,
    });

    const other = taskOf({ actorDevice: "wecom-kf:bob", parallel: "kf:bob", articleUrl: NOTE_URL, readingSourceKind: "xiaohongshu", articleRequestId: "req-persist-reuse", articleReading: "1" });
    const prepared = await prepareArticleReading(other, {
      image: async (url) => ({ bytes: imageBytes(url), mime: "image/png" }),
      onImage: articleImageStore(other.id),
    });

    const access = accessOf(other, { device: "wecom-kf:bob", parallel: "kf:bob" });
    await expect(readSourceImage(access, db().savedSource(source.id)!, 1)).rejects.toMatchObject({ status: 403 });
    await expect(storeSourceImage(access, db().savedSource(source.id)!, { bytes: png(2), mime: "image/png", ordinal: 2 })).rejects.toMatchObject({ status: 403 });

    const failures = JSON.parse(prepared.task.meta.readingImageFailures ?? "[]") as Array<Record<string, unknown>>;
    expect(failures.map((item) => [item.ordinal, item.stage, item.code])).toEqual([
      [1, "acquisition", "store"],
      [2, "acquisition", "store"],
      [3, "acquisition", "store"],
    ]);
    // The article text was already saved, so the second conversation still gets a reading; only the
    // originals stay with the identity that acquired them.
    expect(prepared.context.text).toContain(BODY);
  });
});

describe("message originals and cleanup", () => {
  async function upload(name: string, bytes: Uint8Array): Promise<import("../src/types").Attachment> {
    return uploadAttachment(
      new Request("http://127.0.0.1:7420/v1/attachments", {
        method: "POST",
        headers: { host: "127.0.0.1:7420", "content-type": "image/png", "x-vicbot-name": name },
        body: bytes as unknown as BodyInit,
      }),
      { device: DEVICE },
    );
  }

  test("user images are bound by message ordinal before vision and remain readable after a vision outage", async () => {
    const task = taskOf({ role: "chat" });
    const files = [await upload("one.png", png(1)), await upload("two.png", png(2)), await upload("three.png", png(3))];
    const refs = claimForTask(files.map((file) => db().storedAttachment(file.id)!), task.id, { device: DEVICE });
    const row = personSaid("图里有什么？", task.id, null, null, refs);

    let storedBeforeVision = -1;
    await prepareMessageImages(task.id, async () => {
      const count = db().db.query("SELECT COUNT(*) AS n FROM media_image WHERE message_id = ?").get(row.id) as { n: number };
      storedBeforeVision = count.n;
      throw new Error("synthetic vision outage");
    });
    expect(storedBeforeVision).toBe(3);

    const access = accessOf(task);
    for (const [index, file] of orderedFiles(files).entries()) {
      const read = await readMessageImage(access, row, index + 1);
      expect(read?.ordinal).toBe(index + 1);
      expect(read?.messageId).toBe(row.id);
      expect(read?.attachmentId).toBe(file.id);
      expect(read?.expiresAt).toBeGreaterThan(Date.now());
      expect(read?.bytes).toEqual(png(index + 1));
    }
    expect(await readMessageImage(access, row, 4)).toBeNull();
  });

  test("the periodic media sweep expires source media without deleting a person's attachment", async () => {
    MEDIA.ttlMs = 1;
    const task = taskOf();
    const source = saveNote(task, true);
    const access = accessOf(task);
    await storeSourceImage(access, source, { bytes: png(7), mime: "image/png", ordinal: 1 });

    const file = await upload("kept.png", png(9));
    const refs = claimForTask([db().storedAttachment(file.id)!], task.id, { device: DEVICE });
    const row = personSaid("保留这张图", task.id, null, null, refs);
    const recorded = await storeMessageAttachment(access, row, file, 1);
    expect(recorded.expiresAt).toBe(messageMediaDeadline(row.ts));
    const stored = db().storedAttachment(file.id)!;

    await Bun.sleep(2);
    expect(watchTick(Date.now())).toBe(0);

    // The source reference expired. The message image is still inside its fixed 48-hour window, so
    // its own attachment remains readable even after the media row was swept. The person's bytes
    // are never owned by the media sweep.
    expect(await readSourceImage(access, db().savedSource(source.id)!, 1)).toBeNull();
    expect((await readMessageImage(access, row, 1))?.bytes).toEqual(png(9));
    expect(db().storedAttachment(file.id)).not.toBeNull();
    expect(existsSync(blobPath(stored.sha256))).toBeTrue();

    startupAttachments();
    expect(existsSync(blobPath(stored.sha256))).toBeTrue();
    expect((await readMessageImage(access, row, 1))?.bytes).toEqual(png(9));
    expect(sweepMedia(Date.now() + 365 * 24 * 60 * 60 * 1000).messages).toBe(0);
    expect((await readMessageImage(access, row, 1))?.bytes).toEqual(png(9));
  });

  test("a withdrawn message is not sent to vision from its original attachment", async () => {
    const task = taskOf({ role: "chat" });
    const file = await upload("withdrawn.png", png(13));
    const refs = claimForTask([db().storedAttachment(file.id)!], task.id, { device: DEVICE });
    const row = personSaid("撤回的图", task.id, null, null, refs);
    await storeMessageAttachment(accessOf(task), row, file, 1);
    expect(withdrawMessageImages(accessOf(task), row)).toBe(1);

    let calls = 0;
    await prepareMessageImages(task.id, async () => {
      calls += 1;
      return ["不应识别撤回的图"];
    });

    expect(calls).toBe(0);
    expect(db().storedAttachment(file.id)!.status).toBe("empty");
  });

  test("a message older than the fixed window is neither re-bound nor sent to vision", async () => {
    const task = taskOf({ role: "chat" });
    const file = await upload("old.png", png(12));
    const refs = claimForTask([db().storedAttachment(file.id)!], task.id, { device: DEVICE });
    const row = personSaid("很久以前的图", task.id, null, null, refs);
    db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(Date.now() - 49 * 60 * 60 * 1000, row.id);

    let calls = 0;
    await prepareMessageImages(task.id, async () => {
      calls += 1;
      return ["不应读取旧图"];
    });

    expect(calls).toBe(0);
    expect(db().storedAttachment(file.id)!.status).toBe("empty");
    sweepMedia();
    const rows = db().db.query("SELECT COUNT(*) AS n FROM media_image WHERE message_id = ?").get(row.id) as { n: number };
    expect(rows.n).toBe(0);
    await expect(readMessageImage(accessOf(task), row, 1)).rejects.toMatchObject({ status: 410 });
  });
});

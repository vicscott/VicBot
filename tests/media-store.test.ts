import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobPath, claimForTask, removeAttachment, startupAttachments, uploadAttachment } from "../src/attachments";
import { ATTACHMENT_DIR } from "../src/config";
import { createTask } from "../src/engine/create";
import {
  MEDIA,
  MESSAGE_MEDIA_TTL_MS,
  acquireSourceImages,
  mediaBlobPath,
  messageMediaDeadline,
  readMessageImage,
  readSourceImage,
  sourceMediaVersion,
  storeMessageAttachment,
  storeMessageImage,
  storeSourceAttachment,
  storeSourceImage,
  sweepMedia,
  withdrawMessageImages,
  type MediaAccess,
} from "../src/media/store";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Attachment, AttachmentRef, SavedSource, Task, ThreadRow } from "../src/types";

const DEVICE = "wecom-kf:alice";
const PARALLEL = "kf:media";
const ARTICLE_URL = "https://mp.weixin.qq.com/s/media-fixture";
const IMAGES = [
  "https://mmbiz.qpic.cn/mmbiz_jpg/first/0?wx_fmt=jpeg",
  "https://mmbiz.qpic.cn/mmbiz_jpg/second/0?wx_fmt=jpeg",
  "https://mmbiz.qpic.cn/mmbiz_png/third/0?wx_fmt=png",
];

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const PNG = new Uint8Array(40);
PNG.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
PNG.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 12);

const MEDIA_DEFAULTS = { ...MEDIA };
const memoryDir = mkdtempSync(join(tmpdir(), "vicbot-media-memory-"));

beforeEach(() => {
  process.env.VICBOT_MEMORY_DIR = memoryDir;
  useStore(new Store(":memory:"));
  seedTemplates();
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
  Object.assign(MEDIA, MEDIA_DEFAULTS);
});

afterEach(() => {
  Object.assign(MEDIA, MEDIA_DEFAULTS);
});

afterAll(() => {
  rmSync(memoryDir, { recursive: true, force: true });
});

function makeTask(extra: Record<string, string> = {}): Task {
  return createTask({
    title: "Media test",
    goal: "Show images",
    route: "explore",
    effort: "quick",
    meta: { actorDevice: DEVICE, actorScope: "standard", parallel: PARALLEL, ...extra },
  });
}

function mediaAccess(task: Task, overrides: { device?: string; scope?: "full" | "standard" | "notify"; parallel?: string; taskId?: string } = {}): MediaAccess {
  return {
    actor: { device: overrides.device ?? DEVICE, scope: overrides.scope ?? "standard" },
    parallel: overrides.parallel ?? PARALLEL,
    taskId: overrides.taskId ?? task.id,
  };
}

function sourceFixture(overrides: Partial<SavedSource> = {}): SavedSource {
  return {
    id: "lib_media_fixture",
    url: "https://example.org/article",
    articleUrl: ARTICLE_URL,
    title: "A saved article",
    note: "",
    tags: [],
    origin: "reported",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    articleMetadata: {
      title: "A saved article",
      accountName: "Example account",
      accountAlias: null,
      author: null,
      description: null,
      publishedAt: "2026-01-01",
      coverImage: IMAGES[0]!,
      articleType: "post",
      copyright: null,
      images: [...IMAGES],
    },
    ...overrides,
  };
}

function saveSource(overrides: Partial<SavedSource> = {}): SavedSource {
  const source = sourceFixture(overrides);
  db().putSavedSource(source);
  return source;
}

async function uploadImage(name: string, bytes: Uint8Array, device = DEVICE): Promise<Attachment> {
  return uploadAttachment(
    new Request("http://127.0.0.1:7420/v1/attachments", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", "content-type": "image/jpeg", "x-vicbot-name": name },
      body: bytes as unknown as BodyInit,
    }),
    { device },
  );
}

function claim(task: Task, file: Attachment, device = DEVICE): AttachmentRef[] {
  return claimForTask([db().storedAttachment(file.id)!], task.id, { device });
}

function message(task: Task, attachments: AttachmentRef[] = [], text = "here are the images"): ThreadRow {
  return db().addThread({
    author: "person",
    kind: "say",
    text,
    taskId: task.id,
    cardId: null,
    pointer: `task:${task.id}`,
    delivery: "sent",
    attachments,
  });
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Move the message itself into the past; retention is anchored to this timestamp. */
function ageMessage(row: ThreadRow, ageMs: number): void {
  db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(Date.now() - ageMs, row.id);
}

function messageMediaRows(messageId: number): number {
  return Number((db().db.query("SELECT COUNT(*) AS n FROM media_image WHERE message_id = ?").get(messageId) as { n: number }).n);
}

describe("source media version", () => {
  test("ignores a new updatedAt and parsed image descriptions, but follows the images and article identity", () => {
    const source = sourceFixture();
    const version = sourceMediaVersion(source);

    expect(sourceMediaVersion({ ...source, updatedAt: source.updatedAt + 10_000 })).toBe(version);
    expect(sourceMediaVersion({ ...source, note: "a person's note", tags: ["topic"] })).toBe(version);
    expect(
      sourceMediaVersion({
        ...source,
        updatedAt: source.updatedAt + 20_000,
        articleEvidence: [{ id: "e1", section: "image 1 (vision)", text: "解析出的图片说明", sourceUrl: ARTICLE_URL }],
      }),
    ).toBe(version);

    expect(sourceMediaVersion({ ...source, title: "A different title" })).not.toBe(version);
    expect(sourceMediaVersion({ ...source, url: "https://example.org/another" })).not.toBe(version);
    expect(sourceMediaVersion({ ...source, doi: "10.1000/media" })).not.toBe(version);
    expect(
      sourceMediaVersion({
        ...source,
        articleMetadata: { ...source.articleMetadata!, images: [IMAGES[1]!, IMAGES[0]!, IMAGES[2]!] },
      }),
    ).not.toBe(version);
  });
});

describe("staged source images", () => {
  test("stores bytes by hash, reads them back, and preserves an ordinal gap", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);

    const first = await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });
    const third = await storeSourceImage(access, source, { bytes: PNG, mime: "image/png", ordinal: 3 });
    expect(first.sha256).toBe(digest(JPEG));
    expect(first.sourceId).toBe(source.id);
    expect(first.sourceVersion).toBe(sourceMediaVersion(source));
    expect(first.expiresAt).toBeGreaterThan(Date.now());

    const readFirst = await readSourceImage(access, source, 1);
    expect(readFirst?.bytes).toEqual(JPEG);
    expect(readFirst?.mime).toBe("image/jpeg");
    expect(await readSourceImage(access, source, 2)).toBeNull();
    const readThird = await readSourceImage(access, source, 3);
    expect(readThird?.bytes).toEqual(PNG);
    expect(readThird?.sha256).toBe(third.sha256);

    expect(existsSync(mediaBlobPath(first.sha256))).toBe(true);
    expect(db().countAttachments()).toBe(0);
  });

  test("reuses an existing attachment blob instead of writing a second copy", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);
    const file = await uploadImage("same-bytes.jpg", JPEG);

    const record = await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });
    expect(record.attachmentId).toBe(file.id);
    expect(existsSync(mediaBlobPath(digest(JPEG)))).toBe(false);
    expect((await readSourceImage(access, source, 1))?.bytes).toEqual(JPEG);
  });

  test("is idempotent for the same ordinal and refuses a different image there", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);

    const first = await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });
    const again = await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });
    expect(again.sha256).toBe(first.sha256);

    await expect(storeSourceImage(access, source, { bytes: PNG, mime: "image/png", ordinal: 1 })).rejects.toMatchObject({ status: 409 });
  });

  test("stays readable after a body supplement writes metadata and image evidence", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);
    await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });

    const supplemented: SavedSource = {
      ...source,
      updatedAt: source.updatedAt + 5_000,
      articleMetadata: { ...source.articleMetadata!, description: "正文补充后的摘要", source: "page" },
      articleEvidence: [{ id: "e1", section: "image 1 (vision)", text: "同一张图片的解析说明", sourceUrl: ARTICLE_URL }],
    };
    db().putSavedSource(supplemented);

    expect((await readSourceImage(access, supplemented, 1))?.bytes).toEqual(JPEG);
  });

  test("validates MIME against the bytes, ordinal bounds and image size", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);

    await expect(storeSourceImage(access, source, { bytes: JPEG, mime: "image/png", ordinal: 1 })).rejects.toMatchObject({ status: 415 });
    await expect(storeSourceImage(access, source, { bytes: new Uint8Array([1, 2, 3]), mime: "image/jpeg", ordinal: 1 })).rejects.toMatchObject({
      status: 415,
    });
    await expect(storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 0 })).rejects.toMatchObject({ status: 400 });
    await expect(storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: MEDIA.maxImagesPerSource + 1 })).rejects.toMatchObject({
      status: 400,
    });

    MEDIA.maxImageBytes = 4;
    await expect(storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 })).rejects.toMatchObject({ status: 413 });
  });

  test("expires a source reference and lets the next store clean it automatically", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);
    MEDIA.ttlMs = 1;
    MEDIA.maxItems = 1;

    await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });
    await Bun.sleep(2);
    await expect(readSourceImage(access, source, 1)).rejects.toMatchObject({ status: 410 });

    // The store's own sweep makes room; a stale expired row is not a capacity failure.
    const second = await storeSourceImage(access, source, { bytes: PNG, mime: "image/png", ordinal: 2 });
    expect(second.ordinal).toBe(2);
  });

  test("enforces capacity without evicting a live reference", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);
    MEDIA.maxItems = 1;

    await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });
    await expect(storeSourceImage(access, source, { bytes: PNG, mime: "image/png", ordinal: 2 })).rejects.toMatchObject({ status: 409 });
    expect((await readSourceImage(access, source, 1))?.bytes).toEqual(JPEG);

    MEDIA.maxItems = MEDIA_DEFAULTS.maxItems;
    MEDIA.maxBytes = 1;
    await expect(storeSourceImage(access, source, { bytes: PNG, mime: "image/png", ordinal: 3 })).rejects.toMatchObject({ status: 409 });
  });
});

describe("direct attachment references", () => {
  test("reuses the original WeChat attachment blob and never deletes it", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);
    const file = await uploadImage("wechat.jpg", JPEG);
    const stored = db().storedAttachment(file.id)!;

    const record = await storeSourceAttachment(access, source, file, 1);
    expect(record.attachmentId).toBe(file.id);
    expect(record.sha256).toBe(stored.sha256);
    expect(record.mime).toBe("image/jpeg");
    expect(existsSync(mediaBlobPath(stored.sha256))).toBe(false);
    expect(db().countAttachments()).toBe(1);

    // Writing a parsed description into the same attachment changes its row, not the image identity.
    db().finishAttachment(file.id, {
      status: "ready",
      pages: null,
      text: "图片里是一张示意图。",
      textChars: 9,
      textTruncated: false,
      error: null,
    });
    expect((await readSourceImage(access, source, 1))?.bytes).toEqual(JPEG);

    expect(removeAttachment(file.id)).toBe(true);
    expect(existsSync(blobPath(stored.sha256))).toBe(true);
    startupAttachments();
    expect(existsSync(blobPath(stored.sha256))).toBe(true);
    expect((await readSourceImage(access, source, 1))?.bytes).toEqual(JPEG);

    sweepMedia(Date.now() + MEDIA_DEFAULTS.ttlMs + 1);
    startupAttachments();
    expect(existsSync(blobPath(stored.sha256))).toBe(false);
  });
});

describe("message images", () => {
  test("reads the original attachment directly, then reads a stored reference", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("message.jpg", JPEG);
    const row = message(task, claim(task, file));

    const direct = await readMessageImage(access, row, 1);
    expect(direct?.bytes).toEqual(JPEG);
    expect(direct?.messageId).toBe(row.id);
    expect(direct?.attachmentId).toBe(file.id);

    const stored = await storeMessageAttachment(access, row, file, 1);
    expect(stored.messageId).toBe(row.id);
    expect(stored.expiresAt).toBeGreaterThan(Date.now());
    expect((await readMessageImage(access, row, 1))?.sha256).toBe(digest(JPEG));
    expect(await readMessageImage(access, row, 2)).toBeNull();
  });

  test("stores a host-downloaded message image under its own ordinal", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const row = message(task);

    const stored = await storeMessageImage(access, row, { bytes: PNG, mime: "image/png", ordinal: 2 });
    expect(stored.messageId).toBe(row.id);
    expect((await readMessageImage(access, row, 2))?.bytes).toEqual(PNG);
    expect(await readMessageImage(access, row, 1)).toBeNull();
  });

  test("refuses another channel, another parallel key, another task and a notify scope", async () => {
    const task = makeTask();
    const file = await uploadImage("channel.jpg", JPEG);
    const row = message(task, claim(task, file));

    await expect(readMessageImage(mediaAccess(task, { device: "wecom-kf:mallory" }), row, 1)).rejects.toMatchObject({ status: 403 });
    await expect(readMessageImage(mediaAccess(task, { parallel: "kf:other" }), row, 1)).rejects.toMatchObject({ status: 403 });
    await expect(readMessageImage(mediaAccess(task, { scope: "notify" }), row, 1)).rejects.toMatchObject({ status: 403 });

    const other = makeTask();
    await expect(readMessageImage(mediaAccess(other), row, 1)).rejects.toMatchObject({ status: 403 });
  });

  test("refuses a suppressed message and a withdrawn image", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("withdraw.jpg", JPEG);
    const row = message(task, claim(task, file));

    expect(await readMessageImage(access, row, 1)).not.toBeNull();
    expect(withdrawMessageImages(access, row)).toBe(0);
    await storeMessageAttachment(access, row, file, 1);
    expect(withdrawMessageImages(access, row)).toBe(1);
    await expect(readMessageImage(access, row, 1)).rejects.toMatchObject({ status: 403 });

    const suppressed = message(task, claim(task, await uploadImage("suppressed.jpg", JPEG)), "suppressed");
    db().db.query("UPDATE thread SET delivery = 'suppressed' WHERE id = ?").run(suppressed.id);
    await expect(readMessageImage(access, suppressed, 1)).rejects.toMatchObject({ status: 403 });
  });

  test("keeps message media through a sweep, keeps shared bytes alive, and removes it with the message", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("history.jpg", JPEG);
    const stored = db().storedAttachment(file.id)!;
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);

    db().db.query("UPDATE media_image SET created_at = 1").run();
    sweepMedia(Date.now() + 365 * 24 * 60 * 60 * 1000);
    // The temporary reference expires, while the user's own attachment remains readable.
    expect((await readMessageImage(access, row, 1))?.bytes).toEqual(JPEG);

    expect(removeAttachment(file.id)).toBe(true);
    startupAttachments();
    expect(existsSync(blobPath(stored.sha256))).toBe(false);
    expect((await readMessageImage(access, row, 1))).toBeNull();

    db().db.query("DELETE FROM thread WHERE id = ?").run(row.id);
    expect(sweepMedia(Date.now() + 365 * 24 * 60 * 60 * 1000).messages).toBe(0);
    await expect(readMessageImage(access, row, 1)).rejects.toMatchObject({ status: 404 });
    startupAttachments();
    expect(existsSync(blobPath(stored.sha256))).toBe(false);
  });
  test("a message past its fixed window is not readable through the original attachment after a sweep", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("expired.jpg", JPEG);
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);

    ageMessage(row, 49 * 60 * 60 * 1000);
    const swept = sweepMedia(Date.now() + 49 * 60 * 60 * 1000);
    expect(swept.expired).toBe(1);
    expect(messageMediaRows(row.id)).toBe(0);

    // The row is gone, but the message time itself closes the direct-attachment fallback.
    await expect(readMessageImage(access, row, 1)).rejects.toMatchObject({ status: 410 });
  });

  test("a legacy row without an expiry is still cleaned when its message window closes", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("legacy-null.jpg", JPEG);
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);
    db().db.query("UPDATE media_image SET expires_at = NULL WHERE message_id = ?").run(row.id);
    ageMessage(row, 49 * 60 * 60 * 1000);

    const swept = sweepMedia();
    expect(swept.expired).toBe(1);
    expect(messageMediaRows(row.id)).toBe(0);
    await expect(readMessageImage(access, row, 1)).rejects.toMatchObject({ status: 410 });
  });

  test("the direct path reports the fixed message deadline instead of an open-ended reference", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("deadline.jpg", JPEG);
    const row = message(task, claim(task, file));

    const direct = await readMessageImage(access, row, 1);
    expect(direct?.createdAt).toBe(row.ts);
    expect(direct?.expiresAt).toBe(messageMediaDeadline(row.ts));
    expect(direct?.expiresAt).toBe(row.ts + MESSAGE_MEDIA_TTL_MS);

    const stored = await storeMessageAttachment(access, row, file, 1);
    expect(stored.expiresAt).toBe(messageMediaDeadline(row.ts));
  });

  test("a withdrawal is a tombstone that survives the expiry sweep and blocks re-storing", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("withdraw-sweep.jpg", JPEG);
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);

    expect(withdrawMessageImages(access, row)).toBe(1);
    expect(messageMediaRows(row.id)).toBe(0);
    sweepMedia(Date.now() + 365 * 24 * 60 * 60 * 1000);

    // The row and its bytes may be gone; the denial is not.
    await expect(readMessageImage(access, row, 1)).rejects.toMatchObject({ status: 403 });
    await expect(storeMessageAttachment(access, row, file, 1)).rejects.toMatchObject({ status: 403 });
  });

  test("a legacy withdrawn row is transferred to the tombstone before its sweep", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("legacy-withdraw.jpg", JPEG);
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);
    db().db.query("UPDATE media_image SET withdrawn_at = ? WHERE message_id = ?").run(Date.now(), row.id);

    expect(sweepMedia(Date.now() + 365 * 24 * 60 * 60 * 1000).withdrawn).toBe(1);
    await expect(readMessageImage(access, row, 1)).rejects.toMatchObject({ status: 403 });
  });

  test("a re-store after the sweep cannot revive an expired message", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("no-revive.jpg", JPEG);
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);

    ageMessage(row, 49 * 60 * 60 * 1000);
    sweepMedia(Date.now() + 49 * 60 * 60 * 1000);
    expect(messageMediaRows(row.id)).toBe(0);
    await expect(storeMessageAttachment(access, row, file, 1)).rejects.toMatchObject({ status: 410 });
    expect(messageMediaRows(row.id)).toBe(0);
    await expect(readMessageImage(access, row, 1)).rejects.toMatchObject({ status: 410 });
  });

  test("re-storing a live ordinal does not extend the original deadline", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("no-refresh.jpg", JPEG);
    const row = message(task, claim(task, file));
    const first = await storeMessageAttachment(access, row, file, 1);
    const again = await storeMessageAttachment(access, row, file, 1);
    expect(again.expiresAt).toBe(first.expiresAt);

    db().db.query("UPDATE media_image SET expires_at = ? WHERE message_id = ?").run(Date.now() - 1, row.id);
    const refreshed = await storeMessageAttachment(access, row, file, 1);
    expect(refreshed.expiresAt).toBe(messageMediaDeadline(row.ts));
    expect(refreshed.expiresAt).toBe(first.expiresAt);
  });

  test("a withdrawal that lands while bytes are loading is not ignored", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("race.jpg", JPEG);
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);

    const pending = readMessageImage(access, row, 1);
    expect(withdrawMessageImages(access, row)).toBe(1);
    await expect(pending).rejects.toMatchObject({ status: 403 });
  });

  test("a removal that lands while bytes are loading closes the read", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("race-removed.jpg", JPEG);
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);

    const pending = readMessageImage(access, row, 1);
    db().db.query("DELETE FROM media_image WHERE message_id = ?").run(row.id);
    db().db.query("DELETE FROM attachments WHERE id = ?").run(file.id);
    await expect(pending).resolves.toBeNull();
  });

  test("concurrent stores of the same ordinal converge on one row", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("concurrent.jpg", JPEG);
    const row = message(task, claim(task, file));

    const [first, second] = await Promise.all([
      storeMessageAttachment(access, row, file, 1),
      storeMessageAttachment(access, row, file, 1),
    ]);
    expect(first.sha256).toBe(digest(JPEG));
    expect(second.sha256).toBe(first.sha256);
    expect(messageMediaRows(row.id)).toBe(1);
    expect((await readMessageImage(access, row, 1))?.bytes).toEqual(JPEG);
  });

  test("removing an attachment forbids a live stored reference and releases its blob", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("removed.jpg", JPEG);
    const stored = db().storedAttachment(file.id)!;
    const row = message(task, claim(task, file));
    await storeMessageAttachment(access, row, file, 1);
    expect(existsSync(blobPath(stored.sha256))).toBe(true);

    expect(removeAttachment(file.id)).toBe(true);
    expect(existsSync(blobPath(stored.sha256))).toBe(false);
    expect(await readMessageImage(access, row, 1)).toBeNull();
  });

  test("a staged blob shared by two messages survives one withdrawal and is removed with the last expiry", async () => {
    const first = makeTask();
    const second = makeTask();
    const firstAccess = mediaAccess(first);
    const secondAccess = mediaAccess(second);
    const firstRow = message(first);
    const secondRow = message(second);
    await storeMessageImage(firstAccess, firstRow, { bytes: PNG, mime: "image/png", ordinal: 1 });
    await storeMessageImage(secondAccess, secondRow, { bytes: PNG, mime: "image/png", ordinal: 1 });
    expect(existsSync(mediaBlobPath(digest(PNG)))).toBe(true);

    expect(withdrawMessageImages(firstAccess, firstRow)).toBe(1);
    expect(existsSync(mediaBlobPath(digest(PNG)))).toBe(true);
    expect((await readMessageImage(secondAccess, secondRow, 1))?.bytes).toEqual(PNG);

    ageMessage(secondRow, 49 * 60 * 60 * 1000);
    sweepMedia(Date.now() + 49 * 60 * 60 * 1000);
    expect(existsSync(mediaBlobPath(digest(PNG)))).toBe(false);
    await expect(readMessageImage(secondAccess, secondRow, 1)).rejects.toMatchObject({ status: 410 });
  });

  test("deleting one message counts its media row and keeps a shared attachment for the other", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const file = await uploadImage("shared-history.jpg", JPEG);
    const stored = db().storedAttachment(file.id)!;
    const refs = claim(task, file);
    const first = message(task, refs);
    const second = message(task, refs);
    await storeMessageAttachment(access, first, file, 1);
    await storeMessageAttachment(access, second, file, 1);

    db().db.query("DELETE FROM thread WHERE id = ?").run(first.id);
    const swept = sweepMedia();
    expect(swept.messages).toBe(1);
    expect(swept.detached).toBe(0);
    expect((await readMessageImage(access, second, 1))?.bytes).toEqual(JPEG);
    expect(existsSync(blobPath(stored.sha256))).toBe(true);
  });
});

describe("source access and replacement", () => {
  test("refuses a source reference from another task even in the same project", async () => {
    const first = makeTask();
    const second = makeTask();
    const source = saveSource({ taskId: first.id, rootId: first.rootId });
    await storeSourceImage(mediaAccess(first), source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });

    await expect(readSourceImage(mediaAccess(second), source, 1)).rejects.toMatchObject({ status: 403 });
  });

  test("refuses a source from another project and a notify scope", async () => {
    const first = makeTask({ projectId: "prj_first" });
    const second = makeTask({ projectId: "prj_second" });
    const source = saveSource({ taskId: first.id, rootId: first.rootId });
    await storeSourceImage(mediaAccess(first), source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });

    await expect(readSourceImage(mediaAccess(second), source, 1)).rejects.toMatchObject({ status: 403 });
    await expect(readSourceImage(mediaAccess(first, { scope: "notify" }), source, 1)).rejects.toMatchObject({ status: 403 });
  });

  test("refuses a removed source and a source whose identity changed", async () => {
    const task = makeTask();
    const access = mediaAccess(task);
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    await storeSourceImage(access, source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });

    const replaced = { ...source, title: "Replaced article", updatedAt: source.updatedAt + 1 };
    db().putSavedSource(replaced);
    expect(sweepMedia().stale).toBe(1);
    await expect(readSourceImage(access, source, 1)).rejects.toMatchObject({ status: 409 });
    expect(await readSourceImage(access, replaced, 1)).toBeNull();
    await storeSourceImage(access, replaced, { bytes: PNG, mime: "image/png", ordinal: 1 });
    expect((await readSourceImage(access, replaced, 1))?.bytes).toEqual(PNG);

    db().deleteSavedSource(replaced.id);
    expect(sweepMedia().stale).toBe(1);
    await expect(readSourceImage(access, replaced, 1)).rejects.toMatchObject({ status: 404 });
  });

  test("refuses an unknown task, a cancelled conversation and a semantic draft", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    await storeSourceImage(mediaAccess(task), source, { bytes: JPEG, mime: "image/jpeg", ordinal: 1 });

    await expect(readSourceImage(mediaAccess(task, { taskId: "t_missing" }), source, 1)).rejects.toMatchObject({ status: 404 });

    const cancelled = makeTask();
    db().patchTask(cancelled.id, { status: "cancelled" });
    await expect(readSourceImage(mediaAccess(cancelled), source, 1)).rejects.toMatchObject({ status: 409 });

    const draft = makeTask({ kind: "semantic-intake" });
    await expect(readSourceImage(mediaAccess(draft), source, 1)).rejects.toMatchObject({ status: 403 });
  });
});

describe("acquireSourceImages", () => {
  test("uses the injected loader, preserves a failed ordinal and never renumbers", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);
    const calls: Array<{ ordinal: number; url: string; sourceId: string }> = [];

    const result = await acquireSourceImages(access, source, async (current, image) => {
      calls.push({ ordinal: image.ordinal, url: image.url, sourceId: current.id });
      if (image.ordinal === 2) throw new Error("synthetic download failure");
      return { bytes: image.ordinal === 3 ? PNG : JPEG, mime: image.ordinal === 3 ? "image/png" : "image/jpeg", ordinal: image.ordinal };
    });

    expect(calls.map((call) => call.ordinal)).toEqual([1, 2, 3]);
    expect(calls.every((call) => call.sourceId === source.id)).toBe(true);
    expect(result.stored.map((item) => item.ordinal)).toEqual([1, 3]);
    expect(result.gaps).toMatchObject([{ ordinal: 2 }]);
    expect(result.skipped).toBe(0);
    expect(result.note).toContain("gaps");
    expect(await readSourceImage(access, source, 2)).toBeNull();
    expect((await readSourceImage(access, source, 3))?.bytes).toEqual(PNG);
  });

  test("turns an invalid returned ordinal into that position's gap", async () => {
    const task = makeTask();
    const source = saveSource({ taskId: task.id, rootId: task.rootId });
    const access = mediaAccess(task);

    const result = await acquireSourceImages(access, source, (_current, image) => ({
      bytes: JPEG,
      mime: "image/jpeg",
      ordinal: image.ordinal + 1,
    }));

    expect(result.stored).toEqual([]);
    expect(result.gaps.map((gap) => gap.ordinal)).toEqual([1, 2, 3]);
    expect(await readSourceImage(access, source, 1)).toBeNull();
  });
});

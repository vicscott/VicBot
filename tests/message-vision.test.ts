import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENTS, orderedFiles, refOf, uploadAttachment } from "../src/attachments";
import { ATTACHMENT_DIR } from "../src/config";
import { createTask } from "../src/engine/create";
import { personSaid } from "../src/engine/host";
import { prepareMessageImages } from "../src/engine/message-vision";
import { intake } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";
import type { Attachment } from "../src/types";

const actor = { device: "local", scope: "full" as const };

function png(n: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes[39] = n & 0xff;
  return bytes;
}

async function upload(name: string, bytes: Uint8Array): Promise<Attachment> {
  return uploadAttachment(
    new Request("http://127.0.0.1:7420/v1/attachments", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", "content-type": "image/png", "x-vicbot-name": encodeURIComponent(name) },
      body: bytes as unknown as BodyInit,
    }),
    actor,
  );
}

function notices(taskId: string): string[] {
  return db().events(taskId).flatMap(row => row.event.kind === "notice" && "text" in row.event ? [row.event.text] : []);
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
  ATTACHMENTS.maxFilesPerMessage = 10;
  ATTACHMENTS.maxFilesPerTask = 20;
});

afterEach(() => {
  ATTACHMENTS.maxFilesPerMessage = 10;
  ATTACHMENTS.maxFilesPerTask = 20;
});

describe("original message images", () => {
  test("zero images performs no model call and records no gap", async () => {
    const task = createTask({ goal: "没有图片", route: "explore", effort: "quick", role: "chat" });
    let calls = 0;
    await prepareMessageImages(task.id, async () => { calls++; return []; });
    expect(calls).toBe(0);
    expect(notices(task.id)).toEqual([]);
  });

  test("ten images are read in order and saved on their own attachment rows", async () => {
    const files: Attachment[] = [];
    for (let i = 1; i <= 10; i++) files.push(await upload(`p${i}.png`, png(i)));
    const { task } = intake("图里有什么？", { fresh: true, attachments: files.map(file => file.id) }, actor);
    const seen: number[][] = [];
    await prepareMessageImages(task!.id, async images => {
      seen.push(images.map(bytes => bytes[39]!));
      return images.map(bytes => `第${bytes[39]}张图`);
    });
    expect(seen.flat()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const file of files) {
      const stored = db().storedAttachment(file.id)!;
      const n = Number(file.name.match(/\d+/)?.[0]);
      expect(stored.status).toBe("ready");
      expect(stored.text).toBe(`第${n}张图`);
    }
    expect(notices(task!.id)).toEqual([]);
  });

  test("eleven images send only the first ten and name the unread rest", async () => {
    const files: Attachment[] = [];
    for (let i = 1; i <= 11; i++) files.push(await upload(`p${i}.png`, png(i)));
    const task = createTask({ goal: "图里有什么？", route: "explore", effort: "quick", role: "chat" });
    db().claimAttachments(files.map(file => file.id), task.id, task.rootId, actor.device);
    const seen: number[] = [];
    await prepareMessageImages(task.id, async images => {
      seen.push(...images.map(bytes => bytes[39]!));
      return images.map(bytes => `第${bytes[39]}张图`);
    });
    const ordered = orderedFiles(files);
    expect(seen).toHaveLength(10);
    expect(seen).toEqual(ordered.slice(0, 10).map(file => Number(file.name.match(/\d+/)?.[0])));
    expect(db().storedAttachment(ordered[10]!.id)!.status).toBe("empty");
    expect(notices(task.id).some(text => text.includes("超出原序前 10 张"))).toBeTrue();
  });

  test("a follow-up message reads its own images after the first message used ten", async () => {
    const first: Attachment[] = [];
    for (let i = 1; i <= 10; i++) first.push(await upload(`first-${i}.png`, png(i)));
    const { task } = intake("第一组图片", { fresh: true, attachments: first.map(file => file.id) }, actor);
    let firstSeen = 0;
    await prepareMessageImages(task!.id, async images => {
      firstSeen += images.length;
      return images.map(bytes => `第一组图${bytes[39]}`);
    });
    expect(firstSeen).toBe(10);
    const second = [await upload("second-11.png", png(11)), await upload("second-12.png", png(12))];
    intake("第二组图片", { taskId: task!.id, attachments: second.map(file => file.id) }, actor);
    let secondSeen: number[] = [];
    await prepareMessageImages(task!.id, async images => {
      secondSeen = images.map(bytes => bytes[39]!);
      return images.map(bytes => `第二组图${bytes[39]}`);
    });
    expect(secondSeen).toEqual([11, 12]);
    expect(db().storedAttachment(second[0]!.id)!.text).toBe("第二组图11");
    expect(db().storedAttachment(second[1]!.id)!.text).toBe("第二组图12");
  });

  test("a real thread row with eleven images never re-reads the eleventh after the first ten are cached", async () => {
    const files: Attachment[] = [];
    for (let i = 1; i <= 10; i++) files.push(await upload(`same-${i}.png`, png(1)));
    files.push(await upload("eleventh.png", png(2)));
    const task = createTask({ goal: "十一张", route: "explore", effort: "quick", role: "chat" });
    db().claimAttachments(files.map(file => file.id), task.id, task.rootId, actor.device);
    personSaid("十一张", task.id, null, null, files.map(file => refOf(file)));
    let calls = 0;
    const seen: number[][] = [];
    await prepareMessageImages(task.id, async images => {
      calls += 1;
      seen.push(images.map(bytes => bytes[39]!));
      return images.map(() => "前十张共同文字");
    });
    expect(calls).toBe(1);
    expect(seen.flat()).toEqual([1]);
    expect(db().storedAttachment(files[10]!.id)!.status).toBe("empty");
    await prepareMessageImages(task.id, async images => { calls += 1; return images.map(() => "不应再调用"); });
    expect(calls).toBe(1);
    expect(db().storedAttachment(files[10]!.id)!.status).toBe("empty");
  });

  test("two thread rows in the same turn are read independently beyond a combined ten", async () => {
    const files: Attachment[] = [];
    for (let i = 1; i <= 12; i++) files.push(await upload(`row-${i}.png`, png(i)));
    const task = createTask({ goal: "两条消息", route: "explore", effort: "quick", role: "chat" });
    db().claimAttachments(files.map(file => file.id), task.id, task.rootId, actor.device);
    personSaid("第一条", task.id, null, null, files.slice(0, 6).map(file => refOf(file)));
    personSaid("第二条", task.id, null, null, files.slice(6).map(file => refOf(file)));
    const seen: number[] = [];
    await prepareMessageImages(task.id, async images => {
      seen.push(...images.map(bytes => bytes[39]!));
      return images.map(bytes => `图${bytes[39]}`);
    });
    expect(seen.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    for (const file of files) expect(db().storedAttachment(file.id)!.status).toBe("ready");
  });

  test("a gap is numbered inside its own message, not across all messages", async () => {
    const files = [await upload("n1.png", png(1)), await upload("n2.png", png(2)), await upload("n3.png", png(3)), await upload("n4.png", png(4))];
    const task = createTask({ goal: "图号", route: "explore", effort: "quick", role: "chat" });
    db().claimAttachments(files.map(file => file.id), task.id, task.rootId, actor.device);
    personSaid("第一条", task.id, null, null, files.slice(0, 2).map(file => refOf(file)));
    personSaid("第二条", task.id, null, null, files.slice(2).map(file => refOf(file)));
    await prepareMessageImages(task.id, async images => images.map(bytes => bytes[39] === 3 ? "" : `图${bytes[39]}`));
    expect(notices(task.id).some(text => text.includes("第 2 条消息的第 1 张"))).toBeTrue();
  });

  test("a failed recognition names the exact image number and leaves that position empty", async () => {
    const files = [await upload("a.png", png(1)), await upload("b.png", png(2)), await upload("c.png", png(3))];
    const { task } = intake("这三张图里有什么？", { fresh: true, attachments: files.map(file => file.id) }, actor);
    await prepareMessageImages(task!.id, async images => images.map(bytes => bytes[39] === 2 ? "" : `图${bytes[39]}`));
    const ordered = orderedFiles(files);
    expect(ordered.map(file => db().storedAttachment(file.id)!.status)).toEqual(["ready", "empty", "ready"]);
    expect(notices(task!.id).some(text => text.includes("第 2 张"))).toBeTrue();
  });

  test("byte-identical images make one model request and share the text", async () => {
    const files = [await upload("same-a.png", png(1)), await upload("same-b.png", png(1))];
    const { task } = intake("两张一样的图", { fresh: true, attachments: files.map(file => file.id) }, actor);
    let calls = 0;
    await prepareMessageImages(task!.id, async images => {
      calls += 1;
      return images.map(() => "同一张图里的文字");
    });
    expect(calls).toBe(1);
    for (const file of files) expect(db().storedAttachment(file.id)!.text).toBe("同一张图里的文字");
  });

  test("a later identical image reuses text already stored in the same conversation", async () => {
    const first = await upload("cache-a.png", png(7));
    const { task } = intake("第一张", { fresh: true, attachments: [first.id] }, actor);
    let calls = 0;
    await prepareMessageImages(task!.id, async images => { calls++; return images.map(() => "缓存文本"); });
    const second = await upload("cache-b.png", png(7));
    db().claimAttachments([second.id], task!.id, task!.rootId, actor.device);
    await prepareMessageImages(task!.id, async images => { calls++; return images.map(() => "不应再调用"); });
    expect(calls).toBe(1);
    expect(db().storedAttachment(second.id)!.text).toBe("缓存文本");
  });

  test("reopening the store reuses saved image text without a second model call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vicbot-message-vision-"));
    const path = join(dir, "store.db");
    useStore(new Store(path));
    const file = await upload("restart.png", png(5));
    const { task } = intake("重启后还在吗", { fresh: true, attachments: [file.id] }, actor);
    let calls = 0;
    await prepareMessageImages(task!.id, async images => { calls++; return images.map(() => "重启前识别"); });
    expect(calls).toBe(1);
    db().close();
    useStore(new Store(path));
    await prepareMessageImages(task!.id, async images => { calls++; return images.map(() => "不应再调用"); });
    expect(calls).toBe(1);
    expect(db().storedAttachment(file.id)!.text).toBe("重启前识别");
    rmSync(dir, { recursive: true, force: true });
  });
});

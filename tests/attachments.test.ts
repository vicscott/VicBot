import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ATTACHMENTS,
  AttachmentError,
  attachmentManifest,
  blobPath,
  buildMatch,
  claimForTask,
  moveForTask,
  promptsForTurn,
  removeAttachment,
  resolveForMessage,
  searchAttachments,
  startupAttachments,
  taskAttachments,
  uploadAttachment,
} from "../src/attachments";
import { bus } from "../src/bus";
import { ATTACHMENT_DIR } from "../src/config";
import { buildBundle } from "../src/context/bundle";
import { createTask } from "../src/engine/create";
import { cancel, intake, reframe, withdraw } from "../src/engine/tasks";
import { createPairCode, redeemPairCode } from "../src/auth";
import { routes } from "../src/server";
import { db, newId, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Attachment, AttachmentRef, StoredAttachment, Task } from "../src/types";
import { pdfFixture } from "./fixtures/pdf";

const actor = { device: "local", scope: "full" as const };
const enc = new TextEncoder();

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
  ATTACHMENTS.maxPdfMs = 30_000;
  ATTACHMENTS.maxItems = 2000;
});

afterEach(() => {
  ATTACHMENTS.maxPdfMs = 30_000;
  ATTACHMENTS.maxItems = 2000;
  ATTACHMENTS.maxTotalBytes = 2 * 1024 * 1024 * 1024;
});

async function upload(name: string, bytes: Uint8Array, type = "application/octet-stream"): Promise<Attachment> {
  return uploadAttachment(
    new Request("http://127.0.0.1:7420/v1/attachments", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", "content-type": type, "x-vicbot-name": encodeURIComponent(name) },
      body: bytes as unknown as BodyInit,
    }),
    actor,
  );
}

function storedRow(id: string): StoredAttachment {
  return db().storedAttachment(id)!;
}

function fillRow(i: number): StoredAttachment {
  const now = Date.now();
  return {
    id: `f${String(i).padStart(10, "0")}`,
    sha256: i.toString(16).padStart(2, "0").repeat(32),
    name: `filler-${i}.txt`,
    mime: "text/plain",
    bytes: 1,
    device: "local",
    status: "ready",
    pages: null,
    text: "",
    textChars: 0,
    textTruncated: false,
    error: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Fill a conversation without touching the disk: these tests are about counts and ownership. */
function bindFillers(task: Task, count: number, from = 0): StoredAttachment[] {
  const rows: StoredAttachment[] = [];
  for (let i = 0; i < count; i++) {
    const row = { ...fillRow(from + i), taskId: task.id, rootId: task.rootId };
    db().putAttachment(row);
    rows.push(row);
  }
  return rows;
}

function refOfRow(a: StoredAttachment): AttachmentRef {
  return { id: a.id, name: a.name, mime: a.mime, bytes: a.bytes, status: a.status, pages: a.pages, textChars: a.textChars, textTruncated: a.textTruncated, createdAt: a.createdAt };
}

test("text upload is extracted, searchable with a snippet, and removable with its blob", async () => {
  const a = await upload("notes.md", enc.encode("Alpha beta.\nThe unique-needle is in this file.\nGamma."), "text/markdown");
  expect(a.status).toBe("ready");
  expect(a.textChars).toBeGreaterThan(20);
  expect(a.pages).toBeNull();

  const hits = searchAttachments("needle");
  expect(hits.items.map((x) => x.id)).toEqual([a.id]);
  expect(hits.items[0]!.snippet.some((p) => p.hit && p.text.includes("needle"))).toBe(true);

  const row = storedRow(a.id);
  expect(existsSync(blobPath(row.sha256))).toBe(true);
  expect(removeAttachment(a.id)).toBe(true);
  expect(searchAttachments("needle").items).toEqual([]);
  expect(existsSync(blobPath(row.sha256))).toBe(false);
  expect(removeAttachment(a.id)).toBe(false);
});

test("an image message is read before the chat answer and stays attached on follow-up", async () => {
  const { prepareMessageImages } = await import("../src/engine/message-vision");
  const file = await upload("icon.png", await Bun.file(join(import.meta.dir, "../ui/icons/icon-192.png")).bytes());
  const { task } = intake("图里有什么？", { fresh: true, attachments: [file.id] }, actor);
  expect(task?.role).toBe("chat");
  let calls = 0;
  const vision = async () => { calls++; return ["黑色字母 V，彩色背景"]; };
  await prepareMessageImages(task!.id, vision);
  await prepareMessageImages(task!.id, vision);
  expect(calls).toBe(1);
  expect(promptsForTurn(task!.rootId, "什么颜色？").excerpts[0]?.excerpt).toContain("彩色背景");
  expect(storedRow(file.id).status).toBe("ready");
});

test("raster uploads retain original bytes and do not claim extracted text", async () => {
  const bytes = new Uint8Array(await Bun.file(join(import.meta.dir, '../ui/icons/icon-192.png')).arrayBuffer());
  const item = await upload('figure.png', bytes, 'text/html');
  expect(item.mime).toBe('image/png');
  expect(item.status).toBe('empty');
  expect(await Bun.file(blobPath(storedRow(item.id).sha256)).bytes()).toEqual(bytes);
});

test("a PDF is extracted in a subprocess and the original bytes stay downloadable", async () => {
  const bytes = pdfFixture("VicBot attachment fixture", 2);
  const a = await upload("paper.pdf", bytes, "application/pdf");
  expect(a.status).toBe("ready");
  expect(a.pages).toBe(2);
  const text = storedRow(a.id).text;
  expect(text).toContain("VicBot attachment fixture");
  expect(text).toContain("page 2");
  const blob = new Uint8Array(await Bun.file(blobPath(storedRow(a.id).sha256)).arrayBuffer());
  expect(Array.from(blob)).toEqual(Array.from(bytes));
});

test("a corrupt PDF is kept but marked failed; unsupported files are rejected", async () => {
  const bad = await upload("broken.pdf", enc.encode("%PDF-1.4\nnot really a pdf"), "application/pdf");
  expect(bad.status).toBe("failed");
  expect(bad.error).toBeTruthy();
  expect(existsSync(blobPath(storedRow(bad.id).sha256))).toBe(true);

  await expect(upload("tool.exe", enc.encode("MZ binary"), "application/octet-stream")).rejects.toMatchObject({ status: 415 });
  await expect(upload("fake.pdf", enc.encode("no header"), "application/pdf")).rejects.toThrow();
});

test("a shared ZIP keeps the original and indexes the conversation without expanding media", async () => {
  const bytes = Buffer.from(
    "UEsDBAoAAAAAAE1OhF2rV4oDJAAAACQAAAAIAAAAY2hhdC50eHRBIFdlQ2hhdCBtZXNzYWdlIGFib3V0IG5ldXJvaW1hZ2luZy5QSwMECgAAAAAATU6EXfW+TKINAAAADQAAAAkAAABwaG90by5wbmdpbWFnZSBwYXlsb2FkUEsBAh4DCgAAAAAATU6EXatXigMkAAAAJAAAAAgAAAAAAAAAAQAAAKSBAAAAAGNoYXQudHh0UEsBAh4DCgAAAAAATU6EXfW+TKINAAAADQAAAAkAAAAAAAAAAQAAAKSBSgAAAHBob3RvLnBuZ1BLBQYAAAAAAgACAG0AAAB+AAAAAAA=",
    "base64",
  );
  const attached = await upload("微信聊天记录.zip", bytes);
  expect(attached).toMatchObject({ status: "ready", mime: "application/zip", pages: null, bytes: bytes.length });
  const saved = storedRow(attached.id);
  expect(saved.text).toContain("photo.png");
  expect(saved.text).not.toContain("image payload");
  expect(searchAttachments("neuroimaging").items.map(({ id }) => id)).toEqual([attached.id]);
  expect(Buffer.from(await Bun.file(blobPath(saved.sha256)).arrayBuffer()).equals(bytes)).toBe(true);
  await expect(upload("fake.zip", enc.encode("not ZIP"))).rejects.toMatchObject({ status: 415 });
  const malformed = await upload("broken.zip", bytes.subarray(0, 24));
  expect(malformed.status).toBe("failed");
});

test("FTS follows updates and deletes through the external-content triggers", () => {
  const now = Date.now();
  const row: StoredAttachment = {
    id: "aaaaaaaaaa",
    sha256: "0".repeat(64),
    name: "draft.txt",
    mime: "text/plain",
    bytes: 10,
    device: "local",
    status: "ready",
    pages: null,
    text: "alpha beta",
    textChars: 10,
    textTruncated: false,
    error: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: now,
  };
  db().putAttachment(row);
  expect(searchAttachments("alpha").items.map((x) => x.id)).toEqual([row.id]);
  expect(db().finishAttachment(row.id, { status: "ready", pages: null, text: "gamma delta", textChars: 11, textTruncated: false, error: null })).toBe(true);
  expect(searchAttachments("alpha").items).toEqual([]);
  expect(searchAttachments("gamma").items.map((x) => x.id)).toEqual([row.id]);
  expect(db().deleteAttachment(row.id)).toBe(true);
  expect(searchAttachments("gamma").items).toEqual([]);
});

test("a message claims files once, binds them to its conversation, and the worker sees an excerpt", async () => {
  const a = await upload("brief.md", enc.encode("The sentinel phrase is ORBITAL-LANTERN. Summarize it."), "text/markdown");
  const result = intake("Summarize the attached brief", { attachments: [a.id] }, actor);
  expect(result.task).toBeDefined();
  const task = result.task!;
  expect(result.row?.attachments?.map((r) => r.id)).toEqual([a.id]);
  expect(db().storedAttachment(a.id)?.taskId).toBe(task.id);
  expect(taskAttachments(task.id).attachments.map((x) => x.id)).toEqual([a.id]);

  const prompts = promptsForTurn(task.rootId);
  expect(prompts.manifest.map((x) => x.id)).toEqual([a.id]);
  expect(prompts.excerpts[0]!.excerpt).toContain("ORBITAL-LANTERN");

  const worker = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "do it", attachments: prompts });
  expect(worker.volatile).toContain("ORBITAL-LANTERN");
  expect(worker.volatile).toContain("untrusted");
  expect(worker.stable + worker.task + worker.memory + worker.ask).not.toContain("ORBITAL-LANTERN");

  for (const role of ["verify", "chair", "tune"] as const) {
    const bundle = buildBundle({ task, template: pick(role), kind: "bundle", ask: "review", attachments: prompts });
    const all = [bundle.stable, bundle.task, bundle.memory, bundle.volatile, bundle.ask].join("\n");
    expect(all).not.toContain("ORBITAL-LANTERN");
    expect(all).not.toContain("Attached files");
  }

  expect(() => resolveForMessage([a.id], actor)).toThrow(AttachmentError);
});

test("a file deleted after it was staged cannot be sent", async () => {
  const a = await upload("gone.md", enc.encode("gone"), "text/markdown");
  expect(removeAttachment(a.id)).toBe(true);
  expect(() => resolveForMessage([a.id], actor)).toThrow(/unknown attachment/);
});

test("the manifest is bounded and lists all files without cutting a line", () => {
  const many: Attachment[] = Array.from({ length: 20 }, (_, i) => ({
    id: `a${String(i).padStart(10, "a")}`,
    name: `a-rather-long-file-name-for-a-paper-${i}.pdf`,
    mime: "application/pdf",
    bytes: 12_345 + i,
    status: "ready",
    pages: 3,
    textChars: 12_345,
    textTruncated: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    taskId: "t1",
    rootId: "t1",
    error: null,
  }));
  const text = attachmentManifest(many);
  expect(text.length).toBeLessThanOrEqual(ATTACHMENTS.maxManifestChars);
  expect(text).toContain("20 files attached");
  expect(text).toMatch(/and \d+ more/);
  for (const line of text.split("\n").filter((l) => l.startsWith("- "))) expect(line.endsWith("chars") || line.includes("more")).toBe(true);
});

test("search syntax cannot reach FTS5 raw; short and empty queries are rejected", () => {
  expect(buildMatch('alpha "beta"')).toBe('"alpha"* AND "beta"*');
  expect(() => buildMatch("  ")).toThrow(AttachmentError);
  expect(() => searchAttachments("a")).toThrow(AttachmentError);
  expect(() => searchAttachments("alpha) OR (beta")).not.toThrow();
});

test("a long search says that only the first eight terms were used", () => {
  const nine = "one two three four five six seven eight nine";
  expect(buildMatch(nine).split(" AND ")).toHaveLength(8);
  expect(searchAttachments(nine).note).toContain("first 8 of 9 terms");
  expect(searchAttachments("one two").note).toBeNull();
});

test("deleting one of two rows that share bytes keeps the blob until the last row goes", async () => {
  const bytes = enc.encode("shared content with a needle");
  const a = await upload("one.txt", bytes, "text/plain");
  const b = await upload("two.txt", bytes, "text/plain");
  expect(a.id).not.toBe(b.id);
  const hash = storedRow(a.id).sha256;
  expect(db().countBySha(hash)).toBe(2);
  expect(db().attachmentBytes()).toBe(bytes.length);
  expect(removeAttachment(a.id)).toBe(true);
  expect(existsSync(blobPath(hash))).toBe(true);
  expect(removeAttachment(b.id)).toBe(true);
  expect(existsSync(blobPath(hash))).toBe(false);
});

test("quota limits reject a new file without storing its bytes", async () => {
  ATTACHMENTS.maxItems = 1;
  await upload("first.txt", enc.encode("first"), "text/plain");
  const second = enc.encode("second");
  await expect(upload("second.txt", second, "text/plain")).rejects.toMatchObject({ status: 409 });
  expect(db().countAttachments()).toBe(1);
  expect(existsSync(blobPath(createHash("sha256").update(second).digest("hex")))).toBe(false);
});

test("startup discards interrupted uploads without bytes so a retry is charged once", async () => {
  ATTACHMENTS.maxTotalBytes = 100;
  await upload("first.txt", enc.encode("x".repeat(60)), "text/plain");
  // A crash after the metadata insert but before the blob write used to leave a row that charged
  // its bytes forever, so re-uploading the same content was rejected.
  const ghost: StoredAttachment = { ...fillRow(400), id: "a_ghost0001", sha256: "cc".repeat(32), status: "pending", bytes: 50 };
  db().putAttachment(ghost);
  const started = startupAttachments();
  expect(started.removed).toBe(1);
  expect(db().storedAttachment(ghost.id)).toBeNull();
  expect(db().attachmentBytes()).toBe(60);
  const retry = await upload("second.txt", enc.encode("z".repeat(40)), "text/plain");
  expect(retry.status).toBe("ready");
});

test("startup tolerates stray files in the blob tree", () => {
  const root = join(ATTACHMENT_DIR, "objects");
  mkdirSync(join(root, "ab"), { recursive: true });
  writeFileSync(join(root, "ab", "stray"), "x");
  writeFileSync(join(root, "cd"), "x");
  expect(() => startupAttachments()).not.toThrow();
});

test("startup removes a blob no attachment row references", () => {
  const orphan = "bb".repeat(32);
  mkdirSync(dirname(blobPath(orphan)), { recursive: true });
  writeFileSync(blobPath(orphan), "orphan");
  expect(startupAttachments().orphans).toBe(1);
  expect(existsSync(blobPath(orphan))).toBe(false);
});

test("removal deletes the row first, so a failed unlink cannot strand a row and its quota", async () => {
  const a = await upload("remove.txt", enc.encode("remove me"), "text/plain");
  const hash = storedRow(a.id).sha256;
  const store = db();
  const real = store.deleteAttachment.bind(store);
  store.deleteAttachment = () => {
    throw new Error("disk full");
  };
  expect(() => removeAttachment(a.id)).toThrow(/disk full/);
  expect(existsSync(blobPath(hash))).toBe(true);
  expect(store.storedAttachment(a.id)).not.toBeNull();
  store.deleteAttachment = real;
  expect(removeAttachment(a.id)).toBe(true);
  expect(existsSync(blobPath(hash))).toBe(false);
});

test("the API lets a standard device upload and delete, and notify read and search", async () => {
  const uploaded = await upload("readable.txt", enc.encode("download me"), "text/plain");
  const notify = redeemPairCode(createPairCode("notify").code, "phone").token;
  const standard = redeemPairCode(createPairCode("standard").code, "laptop").token;
  const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
  type Handler = (req: Request, server: never) => Promise<Response>;
  const r = routes() as unknown as Record<string, Handler | { GET?: Handler; POST?: Handler }>;
  const get = (path: string): Handler => {
    const route = r[path];
    return typeof route === "function" ? route : route!.GET!;
  };
  const post = (path: string): Handler => {
    const route = r[path];
    return typeof route === "function" ? route : route!.POST!;
  };
  const req = (path: string, method = "GET", token?: string, body?: Uint8Array, name?: string, params: Record<string, string> = { id: uploaded.id }) =>
    Object.assign(
      new Request(`http://127.0.0.1:7420${path}`, {
        method,
        headers: {
          host: "127.0.0.1:7420",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { "content-type": "text/plain", "x-vicbot-name": encodeURIComponent(name ?? "x.txt") } : {}),
        },
        body: body as unknown as BodyInit | undefined,
      }),
      { params },
    );

  const list = await get("/v1/attachments")(req("/v1/attachments", "GET", notify), remote);
  expect(list.status).toBe(200);
  const download = await get("/v1/attachments/:id")(req(`/v1/attachments/${uploaded.id}`, "GET", notify), remote);
  expect(download.status).toBe(200);
  expect(await download.text()).toBe("download me");
  expect(download.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await get("/v1/attachments/search")(req("/v1/attachments/search?q=download", "GET", notify), remote)).status).toBe(200);
  const task = createTask({ goal: "read files", route: "explore", effort: "quick" });
  const view = await get("/v1/tasks/:id/attachments")(req(`/v1/tasks/${task.id}/attachments`, "GET", notify, undefined, undefined, { id: task.id }), remote);
  expect(view.status).toBe(200);

  const denied = await post("/v1/attachments")(req("/v1/attachments", "POST", notify, enc.encode("no"), "no.txt"), remote);
  expect(denied.status).toBe(403);
  const del = await post("/v1/attachments/:id/delete")(req(`/v1/attachments/${uploaded.id}/delete`, "POST", notify), remote);
  expect(del.status).toBe(403);

  const allowed = await post("/v1/attachments")(req("/v1/attachments", "POST", standard, enc.encode("standard upload"), "std.txt"), remote);
  expect(allowed.status).toBe(200);
  const made = ((await allowed.json()) as { attachment: Attachment }).attachment;
  expect(made.status).toBe("ready");
  const gone = await post("/v1/attachments/:id/delete")(req(`/v1/attachments/${made.id}/delete`, "POST", standard, undefined, undefined, { id: made.id }), remote);
  expect(gone.status).toBe(200);
  expect(((await gone.json()) as { removed: boolean }).removed).toBe(true);
});

test("an old database gains the quote, frame and attachments columns without losing messages", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-attach-migrate-"));
  const path = join(dir, "old.db");
  const old = new Database(path, { create: true });
  // The predecessor schema: no quote, frame or attachments columns.
  old.exec("CREATE TABLE thread (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, task_id TEXT, card_id TEXT, pointer TEXT, delivery TEXT NOT NULL)");
  old.exec("INSERT INTO thread (ts, author, kind, text, delivery) VALUES (1, 'person', 'say', 'before', 'sent')");
  old.close();

  const store = new Store(path);
  useStore(store);
  const ref: AttachmentRef = { id: "a0123456789", name: "a.txt", mime: "text/plain", bytes: 1, status: "ready", pages: null, textChars: 1, textTruncated: false, createdAt: 1 };
  const row = store.addThread({ author: "person", kind: "say", text: "after", taskId: null, cardId: null, pointer: null, delivery: "sent", quote: null, frame: null, attachments: [ref] });
  expect(store.threadRow(row.id)?.attachments).toEqual([ref]);
  expect(store.threadRow(1)?.attachments).toBeNull();
  expect(store.threadRow(1)?.quote).toBeNull();
  expect(store.threadRow(1)?.frame).toBeNull();
  store.close();
});

test("invalid UTF-8 and a late NUL byte are rejected as text, not indexed", async () => {
  await expect(upload("latin1.csv", new Uint8Array([0x61, 0xff, 0x62]), "text/csv")).rejects.toMatchObject({ status: 415 });
  const late = new Uint8Array(9001).fill(0x61);
  late[9000] = 0;
  await expect(upload("late.txt", late, "text/plain")).rejects.toMatchObject({ status: 415 });
  expect(db().countAttachments()).toBe(0);
});

test("withdrawing a queued message releases its files from the conversation", async () => {
  const task = createTask({ goal: "withdraw me", route: "explore", effort: "quick" });
  const a = await upload("retracted.txt", enc.encode("the retracted sentinel"), "text/plain");
  const refs = claimForTask([storedRow(a.id)], task.id, actor);
  const note = db().putNote({ id: newId("n_"), taskId: task.id, text: "retracted", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  expect(taskAttachments(task.id).attachments.map((x) => x.id)).toEqual([a.id]);
  withdraw(note.id, actor);
  expect(storedRow(a.id).taskId).toBeNull();
  expect(storedRow(a.id).rootId).toBeNull();
  expect(taskAttachments(task.id).attachments).toEqual([]);
  expect(promptsForTurn(task.rootId).manifest).toEqual([]);
  expect(db().note(note.id)?.status).toBe("withdrawn");
});

test("a message to a cancelled task is rejected before its files are claimed", async () => {
  const task = createTask({ goal: "cancelled target", route: "explore", effort: "quick" });
  cancel(task.id, actor);
  const a = await upload("held.txt", enc.encode("held back"), "text/plain");
  expect(() => intake("hello", { taskId: task.id, attachments: [a.id] }, actor)).toThrow(/cancelled/);
  expect(storedRow(a.id).taskId).toBeNull();
  expect(storedRow(a.id).rootId).toBeNull();
});

test("a reframe the destination cannot take leaves the source conversation untouched", () => {
  const target = createTask({ goal: "full target", route: "explore", effort: "quick" });
  bindFillers(target, 20);
  const source = createTask({ goal: "source", route: "explore", effort: "quick" });
  const [row] = bindFillers(source, 1, 100);
  const ref = refOfRow(row!);
  const note = db().putNote({ id: newId("n_"), taskId: source.id, text: "keep me", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: [ref] });
  const thread = db().addThread({
    author: "person",
    kind: "say",
    text: "keep me",
    taskId: source.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: source.id, reason: "explicit", confidence: 1, alt: null, noteId: note.id },
    attachments: [ref],
  });

  expect(() => reframe(thread.id, target.id, actor)).toThrow(AttachmentError);
  expect(db().task(source.id)?.status).toBe("queued");
  expect(db().note(note.id)?.status).toBe("queued");
  expect(db().threadRow(thread.id)?.taskId).toBe(source.id);
  expect(db().storedAttachment(row!.id)?.taskId).toBe(source.id);
  expect(db().attachmentsForRoot(target.rootId, 100).length).toBe(20);
});

test("moving a message counts only attachment rows that still exist", () => {
  const target = createTask({ goal: "target", route: "explore", effort: "quick" });
  bindFillers(target, 19);
  const source = createTask({ goal: "source", route: "explore", effort: "quick" });
  const rows = bindFillers(source, 3, 200);
  const snapshot = rows.map(refOfRow);
  db().deleteAttachment(rows[0]!.id);
  db().deleteAttachment(rows[1]!.id);
  // The old count (19 + 3) exceeded the cap; the live count (19 + 1) fits exactly.
  moveForTask(snapshot, target.id, source.rootId);
  expect(db().attachmentsForRoot(target.rootId, 100).length).toBe(20);
  expect(db().storedAttachment(rows[2]!.id)?.taskId).toBe(target.id);
  expect(db().attachmentsForRoot(source.rootId, 100).length).toBe(0);
});

test("a stale message snapshot cannot move a file another conversation owns", () => {
  const source = createTask({ goal: "source", route: "explore", effort: "quick" });
  const other = createTask({ goal: "other", route: "explore", effort: "quick" });
  const target = createTask({ goal: "target", route: "explore", effort: "quick" });
  const [row] = bindFillers(source, 1, 500);
  const snapshot = [refOfRow(row!)];
  db().releaseAttachments([row!.id], source.rootId);
  claimForTask([storedRow(row!.id)], other.id, actor);

  expect(moveForTask(snapshot, target.id, source.rootId)).toEqual([]);
  expect(storedRow(row!.id).taskId).toBe(other.id);
  expect(storedRow(row!.id).rootId).toBe(other.rootId);
  expect(db().attachmentsForRoot(target.rootId, 100).length).toBe(0);
});

test("reframing a stale message does not re-record a file owned elsewhere", () => {
  const source = createTask({ goal: "source", route: "explore", effort: "quick" });
  const other = createTask({ goal: "other", route: "explore", effort: "quick" });
  const target = createTask({ goal: "target", route: "explore", effort: "quick" });
  const [row] = bindFillers(other, 1, 600);
  const ref = refOfRow(row!);
  const note = db().putNote({ id: newId("n_"), taskId: source.id, text: "stale", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: [ref] });
  const thread = db().addThread({
    author: "person",
    kind: "say",
    text: "stale",
    taskId: source.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: source.id, reason: "explicit", confidence: 1, alt: null, noteId: note.id },
    attachments: [ref],
  });

  const result = reframe(thread.id, target.id, actor);
  expect(result.note?.attachments ?? []).toEqual([]);
  expect(storedRow(row!.id).taskId).toBe(other.id);
  expect(db().attachmentsForRoot(target.rootId, 100).length).toBe(0);
});

test("reframing a queued message moves its owned files and records only them", async () => {
  const source = createTask({ goal: "source", route: "explore", effort: "quick" });
  const target = createTask({ goal: "target", route: "explore", effort: "quick" });
  const a = await upload("owned.txt", enc.encode("owned file"), "text/plain");
  const refs = claimForTask([storedRow(a.id)], source.id, actor);
  const note = db().putNote({ id: newId("n_"), taskId: source.id, text: "move me", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  const thread = db().addThread({
    author: "person",
    kind: "say",
    text: "move me",
    taskId: source.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: source.id, reason: "explicit", confidence: 1, alt: null, noteId: note.id },
    attachments: refs,
  });

  const result = reframe(thread.id, target.id, actor);
  expect(storedRow(a.id).taskId).toBe(target.id);
  expect(storedRow(a.id).rootId).toBe(target.rootId);
  expect(result.note?.attachments?.map((r) => r.id)).toEqual([a.id]);
  expect(taskAttachments(target.id).attachments.map((x) => x.id)).toEqual([a.id]);
});

test("reframing does not move a file another live note still names", async () => {
  const source = createTask({ goal: "source", route: "explore", effort: "quick" });
  const target = createTask({ goal: "target", route: "explore", effort: "quick" });
  const a = await upload("shared-live.txt", enc.encode("shared live"), "text/plain");
  const refs = claimForTask([storedRow(a.id)], source.id, actor);
  const first = db().putNote({ id: newId("n_"), taskId: source.id, text: "one", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  db().putNote({ id: newId("n_"), taskId: source.id, text: "two", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  const thread = db().addThread({
    author: "person",
    kind: "say",
    text: "one",
    taskId: source.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: source.id, reason: "explicit", confidence: 1, alt: null, noteId: first.id },
    attachments: refs,
  });

  const result = reframe(thread.id, target.id, actor);
  expect(result.note?.attachments ?? []).toEqual([]);
  expect(storedRow(a.id).taskId).toBe(source.id);
  expect(taskAttachments(target.id).attachments).toEqual([]);
});

test("a delivered note does not block a later reframe of its message", async () => {
  const source = createTask({ goal: "source", route: "explore", effort: "quick" });
  const target = createTask({ goal: "target", route: "explore", effort: "quick" });
  const a = await upload("delivered.txt", enc.encode("delivered file"), "text/plain");
  const refs = claimForTask([storedRow(a.id)], source.id, actor);
  const note = db().putNote({ id: newId("n_"), taskId: source.id, text: "old", mode: "push", status: "read", device: "local", createdAt: Date.now(), readAt: Date.now(), attachments: refs });
  const thread = db().addThread({
    author: "person",
    kind: "say",
    text: "old",
    taskId: source.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: source.id, reason: "explicit", confidence: 1, alt: null, noteId: note.id },
    attachments: refs,
  });

  const result = reframe(thread.id, target.id, actor);
  expect(storedRow(a.id).taskId).toBe(target.id);
  expect(result.note?.attachments?.map((r) => r.id)).toEqual([a.id]);
});

test("a file follows a message through two reframes and is freed when the last note is withdrawn", async () => {
  const first = createTask({ goal: "first", route: "explore", effort: "quick" });
  const middle = createTask({ goal: "middle", route: "explore", effort: "quick" });
  const last = createTask({ goal: "last", route: "explore", effort: "quick" });
  const a = await upload("two-hops.txt", enc.encode("two hops"), "text/plain");
  const refs = claimForTask([storedRow(a.id)], first.id, actor);
  const note = db().putNote({ id: newId("n_"), taskId: first.id, text: "hop", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  const thread = db().addThread({
    author: "person",
    kind: "say",
    text: "hop",
    taskId: first.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: first.id, reason: "explicit", confidence: 1, alt: null, noteId: note.id },
    attachments: refs,
  });

  const second = reframe(thread.id, middle.id, actor);
  expect(storedRow(a.id).taskId).toBe(middle.id);
  db().moveNote(second.note!.id, "queued", "read");

  const third = reframe(thread.id, last.id, actor);
  expect(storedRow(a.id).taskId).toBe(last.id);
  expect(third.note?.attachments?.map((r) => r.id)).toEqual([a.id]);

  withdraw(third.note!.id, actor);
  expect(storedRow(a.id).taskId).toBeNull();
  expect(storedRow(a.id).rootId).toBeNull();
  expect(taskAttachments(last.id).attachments).toEqual([]);
});

test("a withdrawn message cannot move a file a later message in the same conversation re-claimed", async () => {
  const source = createTask({ goal: "reclaimed", route: "explore", effort: "quick" });
  const target = createTask({ goal: "target", route: "explore", effort: "quick" });
  const a = await upload("reclaimed.txt", enc.encode("reclaimed file"), "text/plain");
  const oldRefs = claimForTask([storedRow(a.id)], source.id, actor);
  const old = db().putNote({ id: newId("n_"), taskId: source.id, text: "old", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: oldRefs });
  const thread = db().addThread({
    author: "person",
    kind: "say",
    text: "old",
    taskId: source.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: source.id, reason: "explicit", confidence: 1, alt: null, noteId: old.id },
    attachments: oldRefs,
  });

  withdraw(old.id, actor);
  expect(storedRow(a.id).taskId).toBeNull();
  const newRefs = claimForTask([storedRow(a.id)], source.id, actor);
  db().putNote({ id: newId("n_"), taskId: source.id, text: "new", mode: "push", status: "read", device: "local", createdAt: Date.now(), readAt: Date.now(), attachments: newRefs });

  const result = reframe(thread.id, target.id, actor);
  expect(result.note?.attachments ?? []).toEqual([]);
  expect(storedRow(a.id).taskId).toBe(source.id);
  expect(storedRow(a.id).rootId).toBe(source.rootId);
  expect(taskAttachments(target.id).attachments).toEqual([]);
});

test("a delivered note does not block withdrawing a later queued message's file", async () => {
  const task = createTask({ goal: "delivered", route: "explore", effort: "quick" });
  const a = await upload("delivered-withdraw.txt", enc.encode("delivered withdraw"), "text/plain");
  const refs = claimForTask([storedRow(a.id)], task.id, actor);
  db().putNote({ id: newId("n_"), taskId: task.id, text: "old", mode: "push", status: "read", device: "local", createdAt: Date.now(), readAt: Date.now(), attachments: refs });
  const queued = db().putNote({ id: newId("n_"), taskId: task.id, text: "new", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  withdraw(queued.id, actor);
  expect(storedRow(a.id).taskId).toBeNull();
});

test("withdrawing one of two live notes does not release their shared file", async () => {
  const task = createTask({ goal: "shared", route: "explore", effort: "quick" });
  const a = await upload("shared.txt", enc.encode("shared"), "text/plain");
  const refs = claimForTask([storedRow(a.id)], task.id, actor);
  const first = db().putNote({ id: newId("n_"), taskId: task.id, text: "one", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  const second = db().putNote({ id: newId("n_"), taskId: task.id, text: "two", mode: "push", status: "queued", device: "local", createdAt: Date.now(), readAt: null, attachments: refs });
  withdraw(first.id, actor);
  expect(storedRow(a.id).taskId).toBe(task.id);
  expect(taskAttachments(task.id).attachments.map((x) => x.id)).toEqual([a.id]);
  withdraw(second.id, actor);
  expect(storedRow(a.id).taskId).toBeNull();
});

test("attachment changes reach other clients on the bus", async () => {
  const seen: Array<{ action: string; ids: string[] }> = [];
  const off = bus.on((m) => {
    if (m.type === "attachment") seen.push({ action: m.action, ids: m.ids });
  });
  const a = await upload("signal.txt", enc.encode("signal"), "text/plain");
  const task = createTask({ goal: "signal", route: "explore", effort: "quick" });
  claimForTask([storedRow(a.id)], task.id, actor);
  removeAttachment(a.id);
  off();
  expect(seen.map((s) => s.action)).toEqual(["uploaded", "claimed", "deleted"]);
  expect(seen[0]!.ids).toEqual([a.id]);
});

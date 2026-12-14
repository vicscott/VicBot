import { beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { ATTACHMENTS } from "../src/attachments";
import { openCard } from "../src/engine/host";
import { loadHarnesses } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { safeTelegramError } from "../src/telegram-config";
import { attachTelegramForwarding, handleTelegramUpdate, newTelegramState, splitMessage, startTelegram, type Sender, type TelegramConfig, type TelegramUpdate } from "../src/telegram";
import { seedTemplates } from "../src/templates";
import type { StoredAttachment, Task, ThreadRow } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { pdfFixture } from "./fixtures/pdf";

setDefaultTimeout(10_000);

const cfg: TelegramConfig = { token: "test-token", chats: new Set(["42"]), api: "http://telegram.test", pollSec: 0 };
let seq = 0;
let msgId = 0;

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
});

beforeEach(() => {
  // The preload gives the whole run a fresh VICBOT_HOME, so this store is isolated from real data.
  useStore(new Store(":memory:"));
  seedTemplates();
});

function capture(): { sent: { chat: string; text: string }[]; send: Sender } {
  const sent: { chat: string; text: string }[] = [];
  let id = 0;
  const send: Sender = async (chat, text) => {
    sent.push({ chat, text });
    return ++id;
  };
  return { sent, send };
}

function update(text: string, opts: { chat?: number; type?: string; replyTo?: number; replyText?: string } = {}): TelegramUpdate {
  const chat = opts.chat ?? 42;
  return {
    update_id: ++seq,
    message: {
      message_id: ++msgId,
      date: Date.now(),
      chat: { id: chat, type: opts.type ?? "private" },
      from: { id: chat, first_name: "Test" },
      text,
      ...(opts.replyTo || opts.replyText ? { reply_to_message: { message_id: opts.replyTo ?? ++msgId, ...(opts.replyText ? { text: opts.replyText } : {}) } } : {}),
    },
  };
}

function documentUpdate(
  document: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number },
  opts: { caption?: string; chat?: number; type?: string } = {},
): TelegramUpdate {
  const chat = opts.chat ?? 42;
  return {
    update_id: ++seq,
    message: {
      message_id: ++msgId,
      date: Date.now(),
      chat: { id: chat, type: opts.type ?? "private" },
      from: { id: chat, first_name: "Test" },
      document: { file_id: document.file_id ?? "", ...document },
      ...(opts.caption ? { caption: opts.caption } : {}),
    },
  };
}

function voiceUpdate(file: { file_id?: string; mime_type?: string; file_size?: number }, opts: { chat?: number; type?: string } = {}): TelegramUpdate {
  const chat = opts.chat ?? 42;
  return {
    update_id: ++seq,
    message: {
      message_id: ++msgId,
      date: Date.now(),
      chat: { id: chat, type: opts.type ?? "private" },
      from: { id: chat, first_name: "Test" },
      voice: { file_id: file.file_id ?? "", duration: 2, ...file },
    },
  };
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t_root",
    title: "A task",
    goal: "Do it",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    rootId: "t_root",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}

function fillerAttachment(i: number, taskId: string): StoredAttachment {
  const now = Date.now();
  return {
    id: `a_fill_${String(i).padStart(3, "0")}`,
    sha256: i.toString(16).padStart(2, "0").repeat(32),
    name: `filler-${i}.txt`,
    mime: "text/plain",
    bytes: 1,
    device: "telegram:42",
    status: "ready",
    pages: null,
    text: "",
    textChars: 0,
    textTruncated: false,
    error: null,
    taskId,
    rootId: taskId,
    createdAt: now,
    updatedAt: now,
  };
}

test("long answers are split under Telegram's message limit", () => {
  const parts = splitMessage(`${"paragraph text\n\n".repeat(600)}end`);
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts) expect(p.length).toBeLessThanOrEqual(3800);
  expect(parts.at(-1)).toContain("end");
});

test("unknown chats and groups are refused without creating a task", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  await handleTelegramUpdate(cfg, state, update("hello", { chat: 99 }), send);
  expect(sent[0]!.text).toContain("private");
  expect(sent[0]!.text).toContain("99");
  expect(db().tasks()).toEqual([]);

  await handleTelegramUpdate(cfg, state, update("hello", { type: "group" }), send);
  expect(sent.at(-1)!.text).toContain("private chat");
  expect(db().tasks()).toEqual([]);

  await handleTelegramUpdate(cfg, state, documentUpdate({ file_id: "f1", file_name: "note.txt" }, { chat: 99 }), send);
  expect(sent.at(-1)!.text).toContain("private");
  await handleTelegramUpdate(cfg, state, documentUpdate({ file_id: "f1", file_name: "note.txt" }, { type: "group" }), send);
  expect(sent.at(-1)!.text).toContain("private chat");
  expect(db().tasks()).toEqual([]);
});

test("an allowlisted Telegram document goes through the attachment store into a task", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const body = "hello from telegram";
  const bytes = new TextEncoder().encode(body);
  let downloads = 0;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/botTEST/getFile") {
        return Response.json({ ok: true, result: { file_path: "documents/note.txt", file_size: bytes.length } });
      }
      if (url.pathname === "/file/botTEST/documents/note.txt") {
        downloads += 1;
        return new Response(body, { headers: { "content-type": "text/plain", "content-length": String(bytes.length) } });
      }
      return Response.json({ ok: false, description: "unexpected method" }, { status: 404 });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(
      localCfg,
      state,
      documentUpdate({ file_id: "f1", file_name: "note.txt", mime_type: "text/plain", file_size: bytes.length }, { caption: "What does this say?" }),
      send,
    );
    const tasks = db().tasks();
    expect(tasks).toHaveLength(1);
    const mailed = sent.map((s) => s.text).join("\n");
    expect(mailed).toContain(`#${tasks[0]!.id}`);
    expect(mailed).toContain("note.txt");
    expect(state.current.get("42")).toBe(tasks[0]!.id);
    const files = db().attachmentsForRoot(tasks[0]!.rootId);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "note.txt", bytes: bytes.length, status: "ready", taskId: tasks[0]!.id });
    const stored = db().storedAttachment(files[0]!.id)!;
    expect(stored.device).toBe("telegram:42");
    expect(stored.text).toContain(body);
    expect(downloads).toBe(1);
    const person = db().thread(0, 20).find((r) => r.author === "person" && r.text.includes("What does this say?"));
    expect(person).toBeTruthy();
  } finally {
    api.stop(true);
  }
});

test("an allowlisted Telegram voice note is transcribed and framed as text", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const audio = new Uint8Array([79, 103, 103, 83]);
  let downloaded = 0;
  let gotMime = "";
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/botTEST/getFile") return Response.json({ ok: true, result: { file_path: "voice/file_1.oga", file_size: audio.length } });
      if (url.pathname === "/file/botTEST/voice/file_1.oga") {
        downloaded += 1;
        return new Response(audio, { headers: { "content-type": "audio/ogg", "content-length": String(audio.length) } });
      }
      return Response.json({ ok: false, description: "unexpected method" }, { status: 404 });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(
      localCfg,
      state,
      voiceUpdate({ file_id: "v1", mime_type: "audio/ogg", file_size: audio.length }),
      send,
      {
        transcribe: async (bytes, mime) => {
          expect(bytes).toEqual(audio);
          gotMime = mime;
          return "What is today's plan?";
        },
      },
    );
    expect(downloaded).toBe(1);
    expect(gotMime).toBe("audio/ogg");
    expect(sent[0]!.text).toBe("Heard: What is today's plan?");
    expect(sent.slice(1).map((x) => x.text).join("\n")).not.toContain("not supported");
    expect(db().thread(0, 20).some((r) => r.author === "person" && r.text.includes("today's plan"))).toBe(true);
  } finally {
    api.stop(true);
  }
});

test("a Telegram document with no caption uses the default summarise prompt", async () => {
  const state = newTelegramState();
  const { send } = capture();
  const bytes = new TextEncoder().encode("body");
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/botTEST/getFile") return Response.json({ ok: true, result: { file_path: "documents/plain.txt" } });
      if (url.pathname === "/file/botTEST/documents/plain.txt") return new Response("body", { headers: { "content-length": String(bytes.length) } });
      return new Response("missing", { status: 404 });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "f2", file_name: "plain.txt", mime_type: "text/plain" }), send);
    const person = db().thread(0, 20).find((r) => r.author === "person");
    expect(person?.text).toContain("Summarize the attached file.");
    expect(db().tasks()).toHaveLength(1);
  } finally {
    api.stop(true);
  }
});

test("an oversized or malformed Telegram document is refused before download", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  let downloads = 0;
  let filePath = "documents/big.pdf";
  let includePath = true;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/botTEST/getFile") return Response.json({ ok: true, result: includePath ? { file_path: filePath } : {} });
      downloads += 1;
      if (!filePath.endsWith("big.txt")) return new Response("x");
      let sent = 0;
      const chunk = new Uint8Array(1024);
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (sent > ATTACHMENTS.maxTextBytes) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
            sent += chunk.byteLength;
          },
        }),
      );
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(
      localCfg,
      state,
      documentUpdate({ file_id: "big", file_name: "big.pdf", mime_type: "application/pdf", file_size: ATTACHMENTS.maxFileBytes + 1 }),
      send,
    );
    expect(sent.at(-1)!.text).toContain(`larger than ${ATTACHMENTS.maxFileBytes / 1024 / 1024} MiB`);
    expect(downloads).toBe(0);
    expect(db().tasks()).toEqual([]);

    filePath = "../secret";
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "bad", file_name: "note.txt", mime_type: "text/plain" }), send);
    expect(sent.at(-1)!.text).toContain("unusable file path");
    expect(downloads).toBe(0);
    expect(db().tasks()).toEqual([]);

    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "", file_name: "note.txt", mime_type: "text/plain" }), send);
    expect(sent.at(-1)!.text).toContain("no file id");
    expect(downloads).toBe(0);

    includePath = false;
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "no-path", file_name: "note.txt", mime_type: "text/plain" }), send);
    expect(sent.at(-1)!.text).toContain("unusable file path");
    expect(downloads).toBe(0);

    includePath = true;
    filePath = "documents/big.txt";
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "big-body", file_name: "big.txt", mime_type: "text/plain" }), send);
    expect(sent.at(-1)!.text).toContain("larger than 2 MiB");
    expect(downloads).toBe(1);
    expect(db().tasks()).toEqual([]);
  } finally {
    api.stop(true);
  }
});

test("an unsupported Telegram document is rejected without leaving a file", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/botTEST/getFile") return Response.json({ ok: true, result: { file_path: "documents/tool.exe" } });
      return new Response("MZ", { headers: { "content-type": "application/octet-stream" } });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "exe", file_name: "tool.exe", mime_type: "application/octet-stream", file_size: 2 }), send);
    expect(sent.at(-1)!.text).toContain("unsupported file type");
    expect(db().tasks()).toEqual([]);
    expect(db().countAttachments()).toBe(0);
  } finally {
    api.stop(true);
  }
});

test("Bot API calls and file downloads refuse redirects without contacting the destination", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  let stolen = 0;
  let redirectGetFile = false;
  const destination = Bun.serve({
    port: 0,
    fetch() {
      stolen += 1;
      return new Response("a different host");
    },
  });
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (redirectGetFile || !url.pathname.endsWith("/getFile")) {
        return new Response(null, { status: 302, headers: { location: `${destination.url.origin}/steal` } });
      }
      return Response.json({ ok: true, result: { file_path: "documents/note.txt" } });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    redirectGetFile = true;
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "redirect-api", file_name: "note.txt", mime_type: "text/plain" }), send);
    expect(sent.at(-1)!.text).toContain("getFile redirected");

    redirectGetFile = false;
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "redirect-file", file_name: "note.txt", mime_type: "text/plain" }), send);
    expect(sent.at(-1)!.text).toContain("download redirected");
    expect(stolen).toBe(0);
    expect(db().tasks()).toEqual([]);
    expect(db().countAttachments()).toBe(0);
  } finally {
    api.stop(true);
    destination.stop(true);
  }
});

test("a failed download leaves no file and does not echo the token", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const secret = "654321:DOWNLOAD-SECRET";
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "documents/note.txt" } });
      return new Response(`server said ${secret}`, { status: 500 });
    },
  });
  const localCfg: TelegramConfig = { token: secret, chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "down-fail", file_name: "note.txt", mime_type: "text/plain" }), send);
    const reply = sent.at(-1)!.text;
    expect(reply).toContain("download failed (HTTP 500)");
    expect(reply).not.toContain(secret);
    expect(db().tasks()).toEqual([]);
    expect(db().countAttachments()).toBe(0);
  } finally {
    api.stop(true);
  }
});

test("a .pdf keeps the PDF cap when Telegram reports a text MIME", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const bytes = pdfFixture("Large PDF fixture", 1, 3 * 1024 * 1024);
  expect(bytes.length).toBeGreaterThan(ATTACHMENTS.maxTextBytes);
  expect(bytes.length).toBeLessThan(ATTACHMENTS.maxFileBytes);
  let downloads = 0;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "documents/report.pdf", file_size: bytes.length } });
      downloads += 1;
      return new Response(bytes.buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(
      localCfg,
      state,
      documentUpdate({ file_id: "large-pdf", file_name: "report.pdf", mime_type: "text/plain", file_size: bytes.length }, { caption: "Summarize this PDF." }),
      send,
    );
    const tasks = db().tasks();
    expect(tasks).toHaveLength(1);
    const files = db().attachmentsForRoot(tasks[0]!.rootId);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "report.pdf", bytes: bytes.length, status: "ready", taskId: tasks[0]!.id });
    expect(db().storedAttachment(files[0]!.id)!.text).toContain("Large PDF fixture");
    expect(downloads).toBe(1);
    expect(sent.map((s) => s.text).join("\n")).toContain("report.pdf");
  } finally {
    api.stop(true);
  }
}, 15_000);

test("misleading PDF metadata cannot raise the store's text limit", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const bytes = new Uint8Array(ATTACHMENTS.maxTextBytes + 1024).fill(0x61);
  let downloads = 0;
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "documents/note.txt", file_size: bytes.length } });
      downloads += 1;
      return new Response(bytes, { headers: { "content-type": "text/plain" } });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "fake-pdf", file_name: "note.txt", mime_type: "application/pdf", file_size: bytes.length }), send);
    expect(sent.at(-1)!.text).toContain(`text files are limited to ${ATTACHMENTS.maxTextBytes / 1024 / 1024} MiB`);
    expect(downloads).toBe(1);
    expect(db().tasks()).toEqual([]);
    expect(db().countAttachments()).toBe(0);
  } finally {
    api.stop(true);
  }
});

test("a failed extraction discards the file and reports why", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const bytes = new TextEncoder().encode("%PDF-1.4\nnot really a pdf");
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "documents/broken.pdf", file_size: bytes.length } });
      return new Response(bytes, { headers: { "content-type": "application/pdf" } });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "broken", file_name: "broken.pdf", mime_type: "application/pdf", file_size: bytes.length }), send);
    expect(sent.at(-1)!.text).toContain("could not read broken.pdf");
    expect(db().tasks()).toEqual([]);
    expect(db().countAttachments()).toBe(0);
  } finally {
    api.stop(true);
  }
}, 15_000);

test("an empty document is attached with a visible warning", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const bytes = new TextEncoder().encode(" \n\t ");
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "documents/blank.txt", file_size: bytes.length } });
      return new Response(bytes, { headers: { "content-type": "text/plain" } });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "blank", file_name: "blank.txt", mime_type: "text/plain", file_size: bytes.length }, { caption: "What is here?" }), send);
    const tasks = db().tasks();
    expect(tasks).toHaveLength(1);
    expect(sent.map((s) => s.text).join("\n")).toContain("no text extracted (empty or scanned)");
    const files = db().attachmentsForRoot(tasks[0]!.rootId);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "blank.txt", status: "empty", taskId: tasks[0]!.id });
  } finally {
    api.stop(true);
  }
});

test("an intake rejection discards the unclaimed upload", async () => {
  const store = useStore(new Store(":memory:"));
  seedTemplates();
  const state = newTelegramState();
  const { sent, send } = capture();
  store.putTask(task({ id: "t_root", status: "working" }));
  for (let i = 0; i < ATTACHMENTS.maxFilesPerTask; i++) store.putAttachment(fillerAttachment(i, "t_root"));
  state.current.set("42", "t_root");
  state.rootChat.set("t_root", "42");
  const bytes = new TextEncoder().encode("hello file");
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "documents/extra.txt", file_size: bytes.length } });
      return new Response(bytes, { headers: { "content-type": "text/plain" } });
    },
  });
  const localCfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "extra", file_name: "extra.txt", mime_type: "text/plain", file_size: bytes.length }, { caption: "Read this too" }), send);
    expect(sent.at(-1)!.text).toContain(`at most ${ATTACHMENTS.maxFilesPerTask} files`);
    expect(db().tasks()).toHaveLength(1);
    expect(db().countAttachments()).toBe(ATTACHMENTS.maxFilesPerTask);
  } finally {
    api.stop(true);
  }
});

test("Bot API failures redact the token", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const secret = "123456:SECRET-not-in-chat";
  const api = Bun.serve({
    port: 0,
    fetch() {
      return Response.json({ ok: false, description: `unauthorized ${secret}` }, { status: 401 });
    },
  });
  const localCfg: TelegramConfig = { token: secret, chats: new Set(["42"]), api: api.url.origin, pollSec: 0 };
  try {
    expect(safeTelegramError(localCfg, new Error(`GET ${localCfg.api}/file/bot${secret}/documents/x`))).not.toContain(secret);
    await handleTelegramUpdate(localCfg, state, documentUpdate({ file_id: "denied", file_name: "note.txt", mime_type: "text/plain" }), send);
    const reply = sent.at(-1)!.text;
    expect(reply).toContain("[redacted]");
    expect(reply).not.toContain(secret);
    expect(db().countAttachments()).toBe(0);
  } finally {
    api.stop(true);
  }
});

test("voice notes without a configured endpoint and photos are refused clearly", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  const voice: TelegramUpdate = {
    update_id: ++seq,
    message: { message_id: ++msgId, date: Date.now(), chat: { id: 42, type: "private" }, voice: { file_id: "v1" } },
  };
  await handleTelegramUpdate(cfg, state, voice, send);
  expect(sent.at(-1)!.text).toContain("Voice transcription is not configured");
  const photo: TelegramUpdate = {
    update_id: ++seq,
    message: { message_id: ++msgId, date: Date.now(), chat: { id: 42, type: "private" }, photo: [{}] },
  };
  await handleTelegramUpdate(cfg, state, photo, send);
  expect(sent.at(-1)!.text).toContain("Photos are not supported");
  expect(db().tasks()).toEqual([]);
});

test("an allowlisted private chat gets /id and /status without a model call", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  await handleTelegramUpdate(cfg, state, update("/id"), send);
  expect(sent.at(-1)!.text).toBe("chat id 42");
  await handleTelegramUpdate(cfg, state, update("/status"), send);
  expect(sent.at(-1)!.text).toContain("Nothing is running");
  expect(db().tasks()).toEqual([]);
});

test("/paper save records a forwarded post without starting a task", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  await handleTelegramUpdate(cfg, state, update("/paper save Title: A Telegram paper https://example.org/tg-paper #tg"), send);
  expect(sent.at(-1)!.text).toContain("Saved");
  expect(sent.at(-1)!.text).toContain("No related saved record");
  const saved = db().savedSources(10).find((x) => x.url === "https://example.org/tg-paper");
  expect(saved?.title).toBe("A Telegram paper");
  expect(saved?.tags).toContain("tg");
  expect(db().tasks()).toEqual([]);
});

test("/paper on a replied post starts a briefing and owns the chat's report", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  await handleTelegramUpdate(cfg, state, update("/paper", { replyText: "Title: A brief paper https://example.org/tg-brief #brief" }), send);
  const tasks = db().tasks();
  expect(tasks.length).toBe(1);
  expect(tasks[0]!.meta.paper).toBeTruthy();
  expect(sent.at(-1)!.text).toContain(`Briefing #${tasks[0]!.id}`);
  expect(state.current.get("42")).toBe(tasks[0]!.id);
  expect(state.rootChat.get(tasks[0]!.rootId)).toBe("42");
});

test("a new message starts a conversation and is acknowledged", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  await handleTelegramUpdate(cfg, state, update("explain quickly what a monad is"), send);
  const tasks = db().tasks();
  expect(tasks.length).toBe(1);
  expect(sent.at(-1)!.text).toContain(`#${tasks[0]!.id}`);
  expect(sent.at(-1)!.text).toContain("Working");
  expect(state.current.get("42")).toBe(tasks[0]!.id);
  expect(state.rootChat.get(tasks[0]!.rootId)).toBe("42");
});

test("an option id answers an open card; free text answers a replied-to card", async () => {
  const store = useStore(new Store(":memory:"));
  seedTemplates();
  const state = newTelegramState();
  const { sent, send } = capture();
  // A question card belongs to a task parked on waiting_input; the bridge only answers cards.
  store.putTask(task({ id: "t_root", status: "waiting_input" }));
  state.current.set("42", "t_root");
  state.rootChat.set("t_root", "42");

  const pick = openCard({ taskId: "t_root", kind: "question", title: "Pick one", body: "Which?", options: [{ id: "yes", label: "Yes" }], allowText: false });
  await handleTelegramUpdate(cfg, state, update("yes"), send);
  expect(store.card(pick.id)!.status).toBe("answered");
  expect(sent.at(-1)!.text).toContain("Yes");

  const ask = openCard({ taskId: "t_root", kind: "question", title: "Tell me", body: "Details?", options: [], allowText: true });
  state.cardAt.set("42:777", ask.id);
  await handleTelegramUpdate(cfg, state, update("the details", { replyTo: 777 }), send);
  expect(store.card(ask.id)!.answer).toMatchObject({ option: null, text: "the details" });
  expect(sent.at(-1)!.text).toBe("Answer sent.");
});

test("the poll loop bootstraps the offset and delivers a command through the HTTP API", async () => {
  const sent: string[] = [];
  let polls = 0;
  const api = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = (await req.json()) as { offset?: number; text?: string };
      if (url.pathname.endsWith("/getUpdates")) {
        if (body.offset === -1) return Response.json({ ok: true, result: [{ update_id: 5, message: { message_id: 1, date: Date.now(), chat: { id: 42, type: "private" }, text: "old" } }] });
        polls++;
        await Bun.sleep(10);
        if (polls === 1) return Response.json({ ok: true, result: [{ update_id: 6, message: { message_id: 2, date: Date.now(), chat: { id: 42, type: "private" }, text: "/id" } }] });
        return Response.json({ ok: true, result: [] });
      }
      if (url.pathname.endsWith("/sendMessage")) {
        sent.push(String(body.text));
        return Response.json({ ok: true, result: { message_id: 9 } });
      }
      return Response.json({ ok: false, description: "unexpected method" }, { status: 404 });
    },
  });
  const previous = { token: process.env.VICBOT_TELEGRAM_TOKEN, chats: process.env.VICBOT_TELEGRAM_CHATS, api: process.env.VICBOT_TELEGRAM_API, poll: process.env.VICBOT_TELEGRAM_POLL_SEC };
  process.env.VICBOT_TELEGRAM_TOKEN = "TEST";
  process.env.VICBOT_TELEGRAM_CHATS = "42";
  process.env.VICBOT_TELEGRAM_API = api.url.origin;
  process.env.VICBOT_TELEGRAM_POLL_SEC = "0";
  const bridge = startTelegram();
  try {
    expect(bridge).not.toBeNull();
    for (let i = 0; i < 100 && !sent.includes("chat id 42"); i++) await Bun.sleep(20);
    expect(sent).toContain("chat id 42");
    expect(sent).not.toContain("old");
  } finally {
    bridge?.stop();
    api.stop(true);
    for (const [key, value] of [["VICBOT_TELEGRAM_TOKEN", previous.token], ["VICBOT_TELEGRAM_CHATS", previous.chats], ["VICBOT_TELEGRAM_API", previous.api], ["VICBOT_TELEGRAM_POLL_SEC", previous.poll]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a token with an empty allowlist is a bot that serves nobody, not an open bot", async () => {
  // The bridge itself no longer refuses to start on an empty allowlist — that is the state a bind
  // starts from. What has to hold is the serving rule: an unlisted chat gets a refusal and no task.
  const said: string[] = [];
  const before = db().tasks().length;
  await handleTelegramUpdate(
    { token: "TEST", chats: new Set<string>(), api: "http://telegram.test", pollSec: 0 },
    newTelegramState(),
    { update_id: 1, message: { message_id: 1, date: 1, chat: { id: 999, type: "private" }, text: "hello" } },
    async (_id, text) => {
      said.push(text);
      return null;
    },
  );
  expect(db().tasks().length).toBe(before);
  expect(said[0]).toContain("999");
  expect(said[0]).toContain("private");

  // A group is ignored even more quietly: any member could otherwise act as the owner, so there is
  // nothing to answer and no task to start.
  await handleTelegramUpdate(
    { token: "TEST", chats: new Set(["42"]), api: "http://telegram.test", pollSec: 0 },
    newTelegramState(),
    { update_id: 2, message: { message_id: 2, date: 1, chat: { id: -100, type: "group" }, text: "hello" } },
    async (_id, text) => {
      said.push(text);
      return null;
    },
  );
  expect(db().tasks().length).toBe(before);
  expect(said).toHaveLength(1);
});

test("reports and new cards reach the chat that owns the conversation", async () => {
  const store = useStore(new Store(":memory:"));
  seedTemplates();
  const state = newTelegramState();
  const { sent, send } = capture();
  store.putTask(task({ id: "t_root" }));
  state.rootChat.set("t_root", "42");
  const off = attachTelegramForwarding(cfg, state, send);
  try {
    const row: ThreadRow = { id: 1, ts: Date.now(), author: "host", kind: "report", text: "Done: #t_root", taskId: "t_root", cardId: null, pointer: "task:t_root", delivery: "sent" };
    const { bus } = await import("../src/bus");
    bus.emit({ type: "thread", row });
    expect(sent.at(-1)!.text).toBe("Done: #t_root");

    const card = openCard({ taskId: "t_root", kind: "question", title: "Need a decision", body: "Which way?", options: [{ id: "a", label: "A" }], allowText: true });
    await Bun.sleep(10);
    expect(sent.at(-1)!.text).toContain("Need a decision");
    expect(state.cardAt.get("42:2")).toBe(card.id);
  } finally {
    off();
  }
});

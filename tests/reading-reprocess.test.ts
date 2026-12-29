import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../src/auth";
import { setContentPolicy } from "../src/content-policy";
import { handleIncomingMessage } from "../src/message-intake";
import { legacyReadingView, reprocessSavedReadings } from "../src/reading-reprocess";
import { prepareArticleReading } from "../src/article-intake";
import { saveSource, updateArticleSource } from "../src/library";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";

const dirs: string[] = [];
const originalPolicy = process.env.VICBOT_CONTENT_POLICY;
const originalXhs = process.env.VICBOT_XHS_READ_SHARES;
const originalWecom = process.env.VICBOT_WECOM_READ_ARTICLES;

beforeEach(() => {
  useStore(new Store(":memory:"));
  const dir = mkdtempSync(join(tmpdir(), "vicbot-reprocess-"));
  dirs.push(dir);
  process.env.VICBOT_CONTENT_POLICY = join(dir, "content-policy.json");
  delete process.env.VICBOT_XHS_READ_SHARES;
  delete process.env.VICBOT_WECOM_READ_ARTICLES;
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of [
    ["VICBOT_CONTENT_POLICY", originalPolicy],
    ["VICBOT_XHS_READ_SHARES", originalXhs],
    ["VICBOT_WECOM_READ_ARTICLES", originalWecom],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const actor = { device: "test", scope: "standard" as const };

function saved(url = "https://example.org/tutorial", title = "Tutorial") {
  return saveSource({ url, title, note: "旧收藏" }, { device: "test" }).item;
}

function readingTasks() {
  return db().tasks(50).filter((task) => task.meta.articleReading === "1");
}

type Handler = (req: Request & { params: Record<string, string> }, server: never) => Promise<Response>;
const handlers = () => (routes() as unknown as Record<string, { GET: Handler; POST: Handler }>)["/v1/library/reprocess"]!;

function token(scope: "full" | "standard" | "notify", suffix = scope): string {
  const raw = `vb_reprocess_${suffix}_token`;
  db().addDevice({ id: `d_${suffix}`, name: suffix, scope, createdAt: 1, lastSeen: 1, revoked: false }, sha256(raw));
  return raw;
}

function request(method: "GET" | "POST", raw?: string, body?: unknown): Request & { params: Record<string, string> } {
  return Object.assign(
    new Request("http://127.0.0.1:7420/v1/library/reprocess", {
      method,
      headers: {
        host: "127.0.0.1:7420",
        ...(raw ? { authorization: `Bearer ${raw}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { params: {} },
  );
}

const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;

test("the view lists old saved links without opening anything", () => {
  const unread = saved("https://example.org/a", "A");
  const read = saved("https://example.org/b", "B");
  updateArticleSource(read.id, { articleEvidence: [{ id: "e1", section: "page", text: "Already read.", sourceUrl: read.url }] });

  const view = legacyReadingView();
  expect(view.items.find((item) => item.sourceId === unread.id)).toMatchObject({ status: "unread", kind: "web", taskId: null });
  expect(view.items.some((item) => item.sourceId === read.id)).toBe(false);
  expect(view.unread).toBe(1);
  expect(readingTasks()).toHaveLength(0);
});

test("selected old links start the real durable reading task, and a repeated call reuses it", () => {
  const first = saved("https://example.org/one", "One");
  const second = saved("https://example.org/two", "Two");

  const processed = reprocessSavedReadings([first.id], actor);
  expect(processed).toMatchObject({ requested: 1, started: 1, retried: 0, reused: 0, skipped: 0 });
  expect(processed.items[0]).toMatchObject({ sourceId: first.id, state: "started", kind: "web" });
  const taskId = processed.items[0]!.taskId!;
  const task = db().task(taskId)!;
  expect(task.meta.articleReading).toBe("1");
  expect(task.meta.readingSourceKind).toBe("web");
  expect(task.meta.readingSourceId).toBe(first.id);
  expect(db().savedSource(first.id)?.understandingTaskId).toBe(taskId);
  expect(readingTasks()).toHaveLength(1);
  expect(readingTasks().some((entry) => entry.meta.readingSourceId === second.id)).toBe(false);

  const again = reprocessSavedReadings([first.id], actor);
  expect(again).toMatchObject({ requested: 1, started: 0, retried: 0, reused: 1, skipped: 0 });
  expect(again.items[0]).toMatchObject({ state: "reused", taskId });
  expect(readingTasks()).toHaveLength(1);

  updateArticleSource(first.id, { articleEvidence: [{ id: "e1", section: "page", text: "Read now.", sourceUrl: first.url }] });
  const complete = reprocessSavedReadings([first.id], actor);
  expect(complete.items[0]).toMatchObject({ state: "read", taskId });
  expect(readingTasks()).toHaveLength(1);

  // A second, independent source still has no task because it was never selected.
  const selected = reprocessSavedReadings([second.id], actor);
  expect(selected.items[0]).toMatchObject({ state: "started", kind: "web" });
  expect(readingTasks()).toHaveLength(2);
});

test("an active task is joined, a failed task retries in place, and a finished task without evidence is not cloned", () => {
  const source = saved("https://example.org/retry", "Retry");
  const first = reprocessSavedReadings([source.id], actor);
  const taskId = first.items[0]!.taskId!;

  const joined = reprocessSavedReadings([source.id], actor);
  expect(joined.items[0]).toMatchObject({ state: "reused", taskId });
  expect(readingTasks()).toHaveLength(1);

  db().transition(taskId, ["queued", "needs_route"], "failed", { statusReason: "reader failed" });
  const retried = reprocessSavedReadings([source.id], actor);
  expect(retried.items[0]).toMatchObject({ state: "retried", taskId });
  expect(readingTasks()).toHaveLength(1);

  db().transition(taskId, ["queued"], "done", {});
  const incomplete = reprocessSavedReadings([source.id], actor);
  expect(incomplete.items[0]).toMatchObject({ state: "incomplete", taskId });
  expect(readingTasks()).toHaveLength(1);
});

test("an X post is not read by a standard device, whether it was shared or selected from old saves", () => {
  const post = saved("https://x.com/researcher/status/1234567890", "X post");
  const view = legacyReadingView(actor);
  expect(view.items.find((item) => item.sourceId === post.id)).toMatchObject({ status: "blocked", kind: "x" });
  const processed = reprocessSavedReadings([post.id], actor);
  expect(processed.items[0]).toMatchObject({ state: "blocked", kind: "x" });
  expect(processed.items[0]!.reason).toContain("full-access");
  expect(readingTasks()).toHaveLength(0);
});

test("the content policy blocks reprocessing and the task start in the same way", async () => {
  setContentPolicy({ mode: "disabled" });
  const source = saved("https://example.org/blocked", "Blocked");
  expect(legacyReadingView().items[0]).toMatchObject({ status: "blocked" });

  const processed = reprocessSavedReadings([source.id], actor);
  expect(processed.items[0]).toMatchObject({ state: "blocked" });
  expect(readingTasks()).toHaveLength(0);

  const outcome = await handleIncomingMessage(
    { channel: "app", conversationId: "c1", text: source.url, source: "app-share" },
    { actor, read: { article: true }, record: false, language: "en" },
  );
  expect(outcome.handled).toBe(true);
  expect(outcome.reading?.taskId ?? null).toBeNull();
  expect(outcome.reply).toContain("Content reading is disabled");
  expect(readingTasks()).toHaveLength(0);
});

test("a share without an injected reader goes through the durable task, and manual still allows an explicit read", async () => {
  setContentPolicy({ mode: "manual" });
  const url = "https://example.org/durable";
  const auto = await handleIncomingMessage(
    { channel: "app", conversationId: "c1", text: url, source: "app-share" },
    { actor, read: { article: true }, record: false, language: "en" },
  );
  expect(auto.reading?.taskId ?? null).toBeNull();
  expect(readingTasks()).toHaveLength(0);

  const explicit = await handleIncomingMessage(
    { channel: "telegram", conversationId: "42", messageId: "m1", text: `/read ${url}` },
    { actor: { device: "test", scope: "standard" }, record: false, language: "en" },
  );
  expect(explicit.reading?.taskId).toBeTruthy();
  expect(readingTasks()).toHaveLength(1);
  const task = db().task(explicit.reading!.taskId!)!;
  expect(task.meta.readingSourceKind).toBe("web");

  const prepared = await prepareArticleReading(task, {
    page: async (target) => ({
      url: target,
      finalUrl: target,
      status: 200,
      contentType: "text/html",
      bytes: 100,
      text: null,
      html: "<html><head><title>Durable tutorial</title></head><body><p>先登记样本标签，再复核批次效应。</p><p>最后保存观察记录，并核对来源。</p></body></html>",
      error: null,
      blocked: false,
    }),
    lookup: { lookupHost: async () => [{ address: "1.1.1.1" }], request: async () => { throw new Error("unexpected lookup"); } },
  });
  expect(prepared.task.meta.articlePrepared).toBe("1");
  expect(db().savedSource(prepared.task.meta.articleSourceId!)?.articleEvidence?.length).toBeGreaterThan(0);
});

test("the reprocess API selects sources, is idempotent, and is closed to notify-only devices", async () => {
  const first = saved("https://example.org/api-one", "API one");
  const second = saved("https://example.org/api-two", "API two");
  const standard = token("standard");
  const notify = token("notify");
  const api = handlers();

  const view = await api.GET(request("GET", standard), remote);
  expect(view.status).toBe(200);
  expect((await view.json() as ReturnType<typeof legacyReadingView>).items.map((item) => item.sourceId)).toContain(first.id);

  const denied = await api.POST(request("POST", notify, { ids: [first.id] }), remote);
  expect(denied.status).toBe(403);
  expect(readingTasks()).toHaveLength(0);

  const started = await api.POST(request("POST", standard, { ids: [first.id] }), remote);
  expect(started.status).toBe(200);
  const firstResult = await started.json() as ReturnType<typeof reprocessSavedReadings>;
  expect(firstResult.items[0]).toMatchObject({ sourceId: first.id, state: "started" });
  const taskId = firstResult.items[0]!.taskId!;
  expect(readingTasks()).toHaveLength(1);
  expect(readingTasks().some((entry) => entry.meta.readingSourceId === second.id)).toBe(false);

  const repeated = await api.POST(request("POST", standard, { ids: [first.id] }), remote);
  expect(repeated.status).toBe(200);
  const repeatedResult = await repeated.json() as ReturnType<typeof reprocessSavedReadings>;
  expect(repeatedResult.items[0]).toMatchObject({ sourceId: first.id, state: "reused", taskId });
  expect(readingTasks()).toHaveLength(1);

  expect((await api.POST(request("POST", standard, { ids: [] }), remote)).status).toBe(400);
  expect((await api.POST(request("POST", standard, { ids: ["lib_missing"] }), remote)).status).toBe(200);
  expect(db().db.query("SELECT action FROM ledger WHERE action = ?").all("reading.reprocess").length).toBe(3);
});

test("the library page offers the selection and the real reprocess endpoint", async () => {
  const { readFileSync } = await import("node:fs");
  const ui = readFileSync(join(import.meta.dir, "..", "ui", "features/library/windows.ts"), "utf8");
  expect(ui).toContain('"/v1/library/reprocess"');
  expect(ui).toContain("Read selected");
  expect(ui).toContain("run.disabled = !picked.size");
});

import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairCode, redeemPairCode } from "../src/auth";
import { createTask } from "../src/engine/create";
import { saveSource } from "../src/library";
import { SearchError, searchView, threadContext, threadPage } from "../src/search";
import { routes } from "../src/server";
import { closeDb, db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { SearchView, Task, ThreadRow } from "../src/types";

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
});

function say(text: string, task: Task | null, delivery: ThreadRow["delivery"] = "sent"): ThreadRow {
  return db().addThread({ author: "person", kind: "say", text, taskId: task?.id ?? null, cardId: null, pointer: null, delivery });
}

function task(goal: string, parent?: Task): Task {
  return createTask({ goal, route: "explore", effort: "quick", ...(parent ? { parent } : {}) });
}

test("conversations are searched by root title and goal, messages by text", () => {
  const root = task("Plan the memory palace experiment");
  const child = task("an internal step nobody searches for", root);
  say("we discussed the memory palace and its rooms", child);
  const view = searchView("memory palace");
  expect(view.conversations.map((c) => c.id)).toContain(root.id);
  expect(view.conversations.map((c) => c.id)).not.toContain(child.id);
  expect(view.messages).toHaveLength(1);
  expect(view.messages[0]!.conversationId).toBe(root.id);
  expect(view.messages[0]!.conversationTitle).toBe(root.title);
  expect(view.messages[0]!.snippet.filter((p) => p.hit).map((p) => p.text.toLowerCase()).join(" ")).toContain("memory");
});

test("a merged conversation is not offered as a search result", () => {
  const root = task("the surviving conversation");
  const merged = task("unique merged phrase");
  merged.meta.mergedInto = root.id;
  db().putTask(merged);
  const view = searchView("unique merged phrase");
  expect(view.conversations.map((c) => c.id)).not.toContain(merged.id);
  expect(view.conversations).toHaveLength(0);
});

test("hostile FTS syntax is literal text, never an operator", () => {
  const t = task("quotes and operators");
  say(`we typed "NEAR(" and * and a quote ' into the chat`, t);
  for (const q of ['"NEAR("', "NEAR(", "**", "--", "()", "a OR b", 'x" OR "y', "' OR 1=1 --"]) {
    const view = searchView(q);
    expect(view.query).toBe(q.trim());
  }
  expect(searchView("NEAR(").messages).toHaveLength(1);
});

test("saved Library sources are a bounded metadata-only search group", () => {
  const first = saveSource({
    url: "https://example.org/cohort-methods",
    title: "Cohort methods handbook",
    note: "Recruitment and measurement notes.",
    tags: ["cohort", "methods"],
  }).item;
  saveSource({ url: "https://example.net/cohort-data", title: "Cohort data dictionary" });
  saveSource({ url: "https://example.com/unrelated", title: "Unrelated reading" });

  const view = searchView("cohort");
  expect(view.library.map((hit) => hit.id)).toContain(first.id);
  expect(view.library.every((hit) => hit.title.toLowerCase().includes("cohort"))).toBe(true);
  expect(view.library[0]).not.toHaveProperty("note");
  expect(view.library[0]!.snippet.map((part) => part.text).join("")).toContain("Cohort");

  const bounded = searchView("cohort", 1);
  expect(bounded.library).toHaveLength(1);
  expect(bounded.truncated).toBe(true);
});

test("the substring scan treats LIKE wildcards as literal text", () => {
  const t = task("wildcard notes");
  say("progress is 100% and the key is a_b", t);
  expect(searchView("0%").messages).toHaveLength(1);
  expect(searchView("a_").messages).toHaveLength(1);
  say("progress is 1000 and the key is axb", t);
  expect(searchView("0%").messages).toHaveLength(1);
  expect(searchView("a_").messages).toHaveLength(1);
});

test("short terms and two-character CJK use the substring scan; three CJK characters use the index", () => {
  const t = task("记忆 palace");
  say("关于记忆系统的讨论", t);
  const short = searchView("记忆");
  expect(short.note).toContain("substring scan");
  expect(short.messages).toHaveLength(1);
  expect(short.messages[0]!.snippet.some((p) => p.hit && p.text.includes("记忆"))).toBe(true);
  const indexed = searchView("记忆系");
  expect(indexed.note ?? "").not.toContain("used a local substring scan");
  expect(indexed.messages).toHaveLength(1);
});

test("suppressed rows are excluded from results and cannot be opened", () => {
  const t = task("hidden notes");
  const hidden = say("this secret memory is suppressed", t, "suppressed");
  expect(searchView("secret memory").messages).toHaveLength(0);
  let failure: unknown = null;
  try {
    threadContext(String(hidden.id));
  } catch (err) {
    failure = err;
  }
  expect(failure).toBeInstanceOf(SearchError);
  expect((failure as SearchError).status).toBe(404);
});

test("context opens a message older than the newest 300 rows, resolving the root conversation", () => {
  const root = task("a long conversation");
  const child = task("a child step of the long conversation", root);
  const first = say("the earliest memory in this conversation", child);
  for (let i = 0; i < 340; i++) say(`later filler number ${i}`, child);
  expect(db().thread(0, 300).some((r) => r.id === first.id)).toBe(false);
  const conversationHit = searchView("long conversation").conversations.find((c) => c.id === root.id);
  expect(conversationHit?.latestRowId).toBe(db().thread(0, 1)[0]!.id);
  const ctx = threadContext(String(first.id), "5", "5");
  expect(ctx.anchorId).toBe(first.id);
  expect(ctx.conversationId).toBe(root.id);
  expect(ctx.rows[0]!.id).toBe(first.id);
  expect(ctx.rows).toHaveLength(6);
  expect(ctx.hasOlder).toBe(false);
  expect(ctx.hasNewer).toBe(true);
  expect(ctx.olderId).toBeNull();
  expect(ctx.newerId).toBeGreaterThan(ctx.rows[ctx.rows.length - 1]!.id);
  expect(ctx.tasks.map((t) => t.id)).toEqual(expect.arrayContaining([root.id, child.id]));
  expect(ctx.rows.every((r) => r.delivery !== "suppressed")).toBe(true);
});

test("context reports older and newer rows it left out", () => {
  const t = task("middle of a history");
  const rows = Array.from({ length: 9 }, (_, i) => say(`entry number ${i}`, t));
  const mid = rows[4]!;
  const ctx = threadContext(String(mid.id), "2", "3");
  expect(ctx.rows.map((r) => r.id)).toEqual([rows[2]!.id, rows[3]!.id, mid.id, rows[5]!.id, rows[6]!.id, rows[7]!.id]);
  expect(ctx.hasOlder).toBe(true);
  expect(ctx.hasNewer).toBe(true);
  expect(ctx.olderId).toBe(rows[1]!.id);
  expect(ctx.newerId).toBe(rows[8]!.id);
  const all = threadContext(String(mid.id), "100", "100");
  expect(all.olderId).toBeNull();
  expect(all.newerId).toBeNull();
  expect(all.hasOlder).toBe(false);
  expect(all.hasNewer).toBe(false);
});

test("the indexes follow inserts, edits, deletes and task title changes", () => {
  const t = task("index maintenance");
  const row = say("a durable phrase about lighthouses", t);
  expect(searchView("lighthouses").messages).toHaveLength(1);
  db().db.query("UPDATE thread SET text = ? WHERE id = ?").run("a durable phrase about observatories", row.id);
  expect(searchView("lighthouses").messages).toHaveLength(0);
  expect(searchView("observatories").messages).toHaveLength(1);
  db().db.query("DELETE FROM thread WHERE id = ?").run(row.id);
  expect(searchView("observatories").messages).toHaveLength(0);
  t.title = "renamed to cartography";
  t.goal = "now about cartography";
  db().putTask(t);
  expect(searchView("cartography").conversations.map((c) => c.id)).toContain(t.id);
  expect(searchView("index maintenance").conversations.map((c) => c.id)).not.toContain(t.id);
  db().db.query("DELETE FROM tasks WHERE id = ?").run(t.id);
  expect(searchView("cartography").conversations.map((c) => c.id)).not.toContain(t.id);
});

test("rows and tasks written before the index existed are backfilled once", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-search-"));
  const path = join(dir, "vic.sqlite");
  try {
    const first = useStore(new Store(path));
    seedTemplates();
    const root = task("a legacy palace of memory");
    say("an old message about the legacy palace", root);
    first.db.exec(`
      DROP TRIGGER thread_fts_ai;
      DROP TRIGGER thread_fts_ad;
      DROP TRIGGER thread_fts_au;
      DROP TABLE thread_fts;
      DROP TRIGGER task_fts_ai;
      DROP TRIGGER task_fts_au;
      DROP TRIGGER task_fts_ad;
      DROP TABLE task_fts;
      DELETE FROM index_meta;
    `);
    first.close();
    useStore(new Store(path));
    const view = searchView("legacy palace");
    expect(view.conversations.map((c) => c.id)).toContain(root.id);
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0]!.conversationId).toBe(root.id);
  } finally {
    closeDb();
    useStore(new Store(":memory:"));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a notify device can search and read context", async () => {
  const t = task("phone-readable memory");
  const row = say("a message the phone may find", t);
  const notify = redeemPairCode(createPairCode("notify").code, "phone").token;
  const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
  type Handler = (req: Request, server: never) => Promise<Response>;
  const r = routes() as unknown as Record<string, Handler | { GET?: Handler; POST?: Handler }>;
  const get = (path: string): Handler => {
    const route = r[path];
    return typeof route === "function" ? route : route!.GET!;
  };
  const req = (path: string, params: Record<string, string> = {}) =>
    Object.assign(new Request(`http://127.0.0.1:7420${path}`, { headers: { host: "127.0.0.1:7420", authorization: `Bearer ${notify}` } }), { params });

  const found = await get("/v1/search")(req("/v1/search?q=phone"), remote);
  expect(found.status).toBe(200);
  const view = (await found.json()) as SearchView;
  expect(view.messages.map((m) => m.rowId)).toContain(row.id);

  const context = await get("/v1/thread/:id/context")(req(`/v1/thread/${row.id}/context`, { id: String(row.id) }), remote);
  expect(context.status).toBe(200);
  expect(((await context.json()) as { anchorId: number }).anchorId).toBe(row.id);

  const short = await get("/v1/search")(req("/v1/search?q=a"), remote);
  expect(short.status).toBe(400);
  const badLimit = await get("/v1/search")(req("/v1/search?q=phone&limit=abc"), remote);
  expect(badLimit.status).toBe(400);
  const missing = await get("/v1/thread/:id/context")(req("/v1/thread/999999/context", { id: "999999" }), remote);
  expect(missing.status).toBe(404);
});

test("history pages are bounded, stable and exclude suppressed rows", () => {
  const root = task("a long history");
  const rows = Array.from({ length: 205 }, (_, index) => db().addThread({
    author: "person",
    kind: "say",
    text: `history row ${index}`,
    taskId: root.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
  }) as ThreadRow);
  say("suppressed newest row", root, "suppressed");

  const newest = threadPage(new URLSearchParams({ before: "40" }));
  expect(newest.rows).toHaveLength(40);
  expect(newest.rows.map((row) => row.id)).toEqual(rows.slice(165).map((row) => row.id));
  expect(newest.olderId).toBe(rows[165]!.id);
  expect(newest.hasOlder).toBe(true);
  expect(newest.tasks.map((item) => item.id)).toContain(root.id);

  const middle = threadPage(new URLSearchParams({ before: "20", anchor: String(rows[100]!.id) }));
  expect(middle.rows.map((row) => row.id)).toEqual(rows.slice(80, 100).map((row) => row.id));
  expect(middle.olderId).toBe(rows[80]!.id);
  expect(middle.rows.every((row) => row.delivery !== "suppressed")).toBe(true);

  let cursor = newest.olderId!;
  const walked: number[] = newest.rows.map((row) => row.id);
  for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
    const page = threadPage(new URLSearchParams({ before: "40", anchor: String(cursor) }));
    walked.push(...page.rows.map((row) => row.id));
    if (!page.olderId) break;
    cursor = page.olderId;
  }
  walked.sort((a, b) => a - b);
  expect(walked).toEqual(rows.map((row) => row.id));
  expect(new Set(walked).size).toBe(walked.length);
});

test("history pages scope to one conversation and resolve child task roots", () => {
  const root = task("scoped history");
  const child = task("an internal history step", root);
  const other = task("another conversation");
  const first = say("first child message", child);
  say("unrelated message", other);
  const second = say("second child message", child);
  say("unrelated later message", other);
  const page = threadPage(new URLSearchParams({ before: "40", conversation: root.id }));
  expect(page.rows.map((row) => row.id)).toEqual([first.id, second.id]);
  expect(page.tasks.map((item) => item.id)).toEqual(expect.arrayContaining([root.id, child.id]));
  expect(page.tasks.map((item) => item.id)).not.toContain(other.id);
  expect(page.hasOlder).toBe(false);
  expect(page.olderId).toBeNull();
  expect(page.conversationId).toBe(root.id);
});

test("Home history finds durable direct answers outside the latest 300 rows and pages without tasks", () => {
  const q = say("泛基因组相关的有哪些文章", null);
  const a = db().addThread({ author: "host", kind: "say", text: "一篇论文", taskId: null, cardId: null, pointer: "topic:reading-list", delivery: "sent" });
  const root = task("Other conversation");
  for (let i=0; i<301; i++) say("other", root);
  say("hidden", null, "suppressed");
  const page = threadPage(new URLSearchParams({ standalone: "1", before: "1" }));
  expect(page.rows.map(r => r.id)).toEqual([a.id]);
  expect(page.hasOlder).toBeTrue();
  const older = threadPage(new URLSearchParams({ standalone: "1", anchor: String(page.olderId) }));
  expect(older.rows.map(r => r.id)).toEqual([q.id]);
  expect(older.hasOlder).toBeFalse();
  expect(() => threadPage(new URLSearchParams({ standalone: "1", conversation: root.id }))).toThrow();
});

test("history page validation rejects malformed and unbounded cursors", () => {
  for (const params of [
    { before: "-1" }, { before: "0" }, { before: "1.5" }, { before: "201" }, { before: "abc" },
    { after: "1" }, { afterId: "1" }, { anchor: "-1" }, { anchor: "1.5" }, { anchor: "abc" },
  ] as Record<string, string>[]) {
    let failure: unknown = null;
    try {
      threadPage(new URLSearchParams(params));
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(SearchError);
    expect((failure as SearchError).status).toBe(400);
  }
});

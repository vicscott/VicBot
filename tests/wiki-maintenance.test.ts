import { beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import {
  drainWikiQueue,
  enqueueWikiJob,
  forgetSource,
  history,
  listPages,
  readPage,
  readablePages,
  revert,
  validateSuggestion,
  writePage,
  wikiDir,
} from "../src/wiki";
import { grantForTask } from "../src/context/scope";
import type { Task } from "../src/types";

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-wiki-"));
  process.env.VICBOT_HOME = home;
  useStore(new Store(":memory:"));
});

function page(title: string, body: string, sources = [{ id: "t1", kind: "task" as const, version: "1" }]) {
  return writePage({ kind: "topics", title, body, scope: "personal:local", sources, origin: "task-done" });
}

test("a page keeps its sources, its version and a file a person can read", () => {
  const written = page("标准化口径", "A 用 mean-centering，B 用 z-score。");
  expect(written.problem).toBeNull();
  const read = readPage("topics", written.page!.slug)!;
  expect(read.body).toContain("mean-centering");
  expect(read.sources).toHaveLength(1);
  expect(existsSync(join(wikiDir(), "topics", written.page!.slug + ".md"))).toBe(true);
  // The markdown file carries the metadata, so a person editing it by hand is not editing a black box.
  const raw = require("node:fs").readFileSync(join(wikiDir(), "topics", written.page!.slug + ".md"), "utf8") as string;
  expect(raw).toContain("sources: task:t1@1");
});

test("a claim with no source is refused", () => {
  const refused = writePage({ kind: "topics", title: "没有来源的结论", body: "研究表明这个方案更好。", scope: "personal:local", sources: [], origin: "task-done" });
  expect(refused.page).toBeNull();
  expect(refused.problem).toContain("no sources");
});

test("a hand edit wins, and a generated change must stop and say so", () => {
  const first = page("决策记录", "先对齐口径。");
  const edited = writePage({ kind: "topics", title: "决策记录", body: "先对齐口径，再由我确认。", scope: "personal:local", sources: [{ id: "t1", kind: "task", version: "1" }], origin: "person" });
  expect(edited.page!.edited).toBe(true);
  const generated = writePage({ kind: "topics", title: "决策记录", body: "先对齐口径，然后自动重跑。", scope: "personal:local", sources: [{ id: "t2", kind: "task", version: "1" }], origin: "task-done" });
  expect(generated.page).toBeNull();
  expect(generated.problem).toContain("edited by hand");
  expect(readPage("topics", first.page!.slug)!.body).toContain("由我确认");
});

test("a version mismatch is a conflict, not an overwrite", () => {
  const first = page("并发页", "第一版内容。");
  const stale = writePage({ kind: "topics", title: "并发页", body: "第二版内容。", scope: "personal:local", sources: [{ id: "t2", kind: "task", version: "1" }], origin: "task-done", expectedVersion: first.page!.version });
  expect(stale.problem).toBeNull();
  const tooStale = writePage({ kind: "topics", title: "并发页", body: "第三版内容。", scope: "personal:local", sources: [{ id: "t3", kind: "task", version: "1" }], origin: "task-done", expectedVersion: first.page!.version });
  expect(tooStale.page).toBeNull();
  expect(tooStale.problem).toContain("the page changed");
});

test("B then C then back to B: the history keeps both reasons and both sources", () => {
  page("用哪个数据集", "B：用内部集，理由是 2021 随访字段齐全。");
  page("用哪个数据集", "C：改用公开集，理由是内部集无法共享。", [{ id: "t2", kind: "task", version: "2" }]);
  const pages = listPages();
  expect(pages).toHaveLength(1);
  expect(pages[0]!.version).toBe(2);
  const versions = history(pages[0]!.id);
  expect(versions.map((row) => row.version)).toEqual([2, 1]);
  const restored = revert(pages[0]!.id, 1)!;
  expect(restored.body).toContain("B：用内部集");
  // A revert is a new version, not a deletion: the reason for C is still in the record.
  expect(restored.version).toBe(3);
  expect(history(pages[0]!.id).map((row) => row.version)).toEqual([3, 2, 1]);
});

test("the queue applies what it can and records why it could not", () => {
  enqueueWikiJob({ pageId: "wiki:topics:x", reason: "task-done", payload: JSON.stringify({ kind: "topics", title: "队列页", body: "由队列写入的一页内容。", sources: [{ id: "t1", kind: "task", version: "1" }], scope: "personal:local" }) });
  enqueueWikiJob({ pageId: "wiki:topics:y", reason: "task-done", payload: JSON.stringify({ kind: "topics", title: "无来源", body: "这段话没有任何来源支撑。", sources: [], scope: "personal:local" }) });
  enqueueWikiJob({ pageId: "wiki:topics:z", reason: "task-done", payload: "not json" });
  const report = drainWikiQueue();
  expect(report.applied).toBe(1);
  expect(report.skipped).toBe(1);
  expect(report.failed).toBe(1);
  expect(report.remaining).toBe(0);
  const jobs = db().db.query("SELECT status, problem FROM wiki_job ORDER BY status").all() as { status: string; problem: string | null }[];
  expect(jobs.map((job) => job.status).sort()).toEqual(["applied", "failed", "skipped"]);
  // A retry is a new attempt on the same job, and the reason stays attached.
  expect(jobs.some((job) => job.problem?.includes("needs sources"))).toBe(true);
  expect(jobs.some((job) => job.problem?.includes("Parse"))).toBe(true);
});

test("a withdrawn source is removed from every page that cited it, and the page says it is partial", () => {
  page("引用页一", "结论一。", [{ id: "t9", kind: "task", version: "1" }]);
  page("引用页二", "结论二。", [{ id: "t9", kind: "task", version: "1" }, { id: "t10", kind: "task", version: "1" }]);
  expect(forgetSource("t9")).toBe(2);
  const pages = listPages();
  expect(pages.every((item) => item.partial)).toBe(true);
  expect(pages.every((item) => !item.sources.some((source) => source.id === "t9"))).toBe(true);
});

test("a model's suggestion is only a suggestion, and a secret is not a claim", () => {
  const valid = validateSuggestion({ kind: "topics", title: "建议页", body: "一段有来源的建议内容。", sources: [{ id: "t1", kind: "task", version: "1" }], scope: "personal:local" });
  expect(valid.problem).toBeNull();
  const noSource = validateSuggestion({ kind: "topics", title: "建议页", body: "没有来源的建议内容。", sources: [] });
  expect(noSource.problem).toContain("sources");
  const secret = validateSuggestion({ kind: "topics", title: "凭据", body: "api_key = sk-1234567890", sources: [{ id: "t1", kind: "task", version: "1" }] });
  expect(secret.problem).toContain("secret");
});

test("a page is readable only inside its scope", () => {
  page("私人页", "只在我的范围里。");
  writePage({ kind: "projects", title: "项目页", body: "项目 p1 的进度。", scope: "proj:p1", sources: [{ id: "t2", kind: "task", version: "1" }], origin: "task-done" });
  const host = grantForTask({ id: "t1", title: "t", goal: "g", role: "chat", rootId: "t1", meta: {} } as unknown as Task);
  expect(readablePages(host).map((item) => item.title)).toContain("私人页");
  expect(readablePages(host).map((item) => item.title)).not.toContain("项目页");
  const coder = grantForTask({ id: "t2", title: "t", goal: "g", role: "build", rootId: "t2", meta: {} } as unknown as Task);
  expect(readablePages(coder)).toHaveLength(0);
});

test("a wiki directory that disappears is recreated by the next write, not fatal", () => {
  page("先写一页", "内容一。");
  rmSync(wikiDir(), { recursive: true, force: true });
  expect(listPages()).toHaveLength(0);
  const again = page("先写一页", "内容一。");
  expect(again.problem).toBeNull();
  expect(listPages()).toHaveLength(1);
});

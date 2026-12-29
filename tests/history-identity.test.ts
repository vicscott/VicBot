import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { saveSource, updateSource } from "../src/library";
import { resetFlags } from "../src/flags";
import { grantForContext } from "../src/context/scope";
import { readPersonalHistory } from "../src/answer/history";
import { setMemoryEpochSource } from "../src/answer/epoch";
import type { SavedSource, Task, ThreadRow } from "../src/types";

/**
 * One conversation can hold several papers in sequence. These samples prove a row stays with the
 * paper it was written about, including after `task.meta.articleSourceId` has moved on, and that a
 * question, start notice, old query or receipt is never promoted to an article. Synthetic records
 * only: an isolated Home, no network, no model.
 */

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-history-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

function makeTask(title: string, meta: Record<string, string> = {}): Task {
  return createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel: "history", ...meta } });
}

function setRowTime(row: ThreadRow, at: number): ThreadRow {
  db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(at, row.id);
  return { ...row, ts: at };
}

function addPerson(task: Task, text: string, at: number, extra: Partial<Pick<ThreadRow, "frame" | "quote">> = {}, sourceId?: string): ThreadRow {
  const row = db().addThread({ author: "person", kind: "say", text, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent", ...extra }, sourceId);
  return setRowTime(row, at);
}

function addHost(task: Task, text: string, at: number, kind: ThreadRow["kind"] = "report"): ThreadRow {
  const row = hostSay(text, task.id, kind);
  return setRowTime(row, at);
}

function paper(title: string, doi: string): NonNullable<SavedSource["articlePaper"]> {
  return {
    doi, title, authors: ["Chen"], year: 2024, venue: "Cell", type: "article",
    pmid: null, arxiv: null, url: null, volume: null, issue: null, pages: null,
    firstAuthor: "Chen", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
  };
}

function saveArticle(title: string, doi: string, body: string, taskId?: string): SavedSource {
  return saveSource({
    url: `https://doi.org/${doi}`,
    title,
    doi,
    taskId,
    origin: "observed",
    articlePaper: paper(title, doi),
    articleEvidence: [{ id: `e-${doi}`, sourceUrl: `https://example.org/${doi}`, section: "paper:page:1", text: body }],
  }).item;
}

function setSourceTime(source: SavedSource, at: number): SavedSource {
  const next = { ...source, createdAt: at, updatedAt: at };
  db().putSavedSource(next);
  return next;
}

test("a later paper in one conversation leaves earlier rows on the paper that was current then", () => {
  const talk = makeTask("睡眠研究对话");
  const first = setSourceTime(saveArticle("睡眠与记忆巩固", "10.1234/history.sleep-a", "睡眠纺锤波参与记忆巩固。", talk.id), 1_000);
  const old = addPerson(talk, "这篇研究说明了记忆巩固的过程。", 1_500, {}, first.id);
  const question = addPerson(talk, "我之前看过哪些关于睡眠的研究？", 1_600);
  const start = addHost(talk, `已开始阅读任务 #${talk.id} · pi。`, 1_700, "status");
  const query = addHost(talk, "正在查找原文。", 1_800, "say");
  const receipt = addHost(talk, "检索回执：已找到 1 条来源。", 1_900, "say");
  const personQuery = addPerson(talk, "查找关于睡眠的更多论文。", 1_950);
  const second = setSourceTime(saveArticle("睡眠与情绪调节", "10.1234/history.sleep-b", "睡眠与情绪调节相关。", talk.id), 3_000);
  db().patchTask(talk.id, { meta: { ...db().task(talk.id)!.meta, articleSourceId: second.id } });
  const newer = addPerson(talk, "这篇研究说明了情绪调节的过程。", 3_500, {}, second.id);
  const oldAgain = addPerson(talk, "又看了一遍 10.1234/history.sleep-a。", 4_000);

  const read = readPersonalHistory("睡眠", grantForContext(null, "full"));
  const firstItem = read.all.find((item) => item.title === "睡眠与记忆巩固");
  const secondItem = read.all.find((item) => item.title === "睡眠与情绪调节");
  expect(firstItem).toBeDefined();
  expect(secondItem).toBeDefined();
  expect(firstItem!.activities.some((activity) => activity.row === old.id)).toBe(true);
  expect(firstItem!.activities.some((activity) => activity.row === newer.id)).toBe(false);
  expect(secondItem!.activities.some((activity) => activity.row === newer.id)).toBe(true);
  expect(secondItem!.activities.some((activity) => activity.row === old.id)).toBe(false);
  expect(firstItem!.activities.some((activity) => activity.row === oldAgain.id)).toBe(true);
  for (const row of [question, start, query, receipt, personQuery]) {
    expect(read.all.flatMap((item) => item.activities).some((activity) => activity.row === row.id)).toBe(false);
  }
  expect(first.id).not.toBe(second.id);
});

test("an explicit row binding wins, and a binding to another task drops the row", () => {
  const talk = makeTask("绑定优先");
  const first = setSourceTime(saveArticle("睡眠与记忆巩固", "10.1234/history.bind-a", "睡眠纺锤波参与记忆巩固。", talk.id), 1_000);
  const second = setSourceTime(saveArticle("睡眠与情绪调节", "10.1234/history.bind-b", "睡眠与情绪调节相关。", talk.id), 3_000);
  db().patchTask(talk.id, { meta: { ...db().task(talk.id)!.meta, articleSourceId: second.id } });
  const bound = addPerson(talk, "这篇研究说明了记忆巩固。", 1_500);
  const invalid = addPerson(talk, "这篇研究说明了情绪调节。", 1_600);
  const store = db() as Store & { articleBinding?: (rowId: number) => { sourceId: string; taskId: string } | null };
  store.articleBinding = (rowId) => rowId === bound.id
    ? { sourceId: second.id, taskId: talk.id }
    : rowId === invalid.id ? { sourceId: first.id, taskId: "t_missing" } : null;
  try {
    const read = readPersonalHistory("睡眠", grantForContext(null, "full"));
    const firstItem = read.all.find((item) => item.title === "睡眠与记忆巩固")!;
    const secondItem = read.all.find((item) => item.title === "睡眠与情绪调节")!;
    expect(secondItem.activities.some((activity) => activity.row === bound.id)).toBe(true);
    expect(firstItem.activities.some((activity) => activity.row === bound.id)).toBe(false);
    expect(read.all.flatMap((item) => item.activities).some((activity) => activity.row === invalid.id)).toBe(false);
  } finally {
    Reflect.deleteProperty(store, "articleBinding");
  }
});

test("a summary over an empty record is not a reading event", () => {
  const talk = makeTask("睡眠概述任务");
  const empty = setSourceTime(saveSource({ url: "https://example.org/history-empty", title: "睡眠研究概述", taskId: talk.id }).item, 1_000);
  db().patchTask(talk.id, { meta: { ...db().task(talk.id)!.meta, articleSourceId: empty.id } });
  const report = addHost(talk, "这篇睡眠研究概述已经整理完毕。", 2_000, "report");

  const read = readPersonalHistory("睡眠", grantForContext(null, "full"));
  expect(read.all.some((item) => item.title === "睡眠研究概述")).toBe(true);
  expect(read.all.flatMap((item) => item.activities).some((activity) => activity.row === report.id)).toBe(false);
});

test("conversation-only research, a review as background and a foreign-language library paper survive", () => {
  const talk = makeTask("睡眠讨论");
  const statement = addPerson(talk, "这篇关于睡眠纺锤波的研究比较了两组被试。", 1_000);
  const reviewTask = makeTask("睡眠研究综述");
  const review = addHost(reviewTask, "这篇综述回顾了睡眠与记忆的现有研究，只作背景。", 2_000, "report");
  const foreign = saveSource({ url: "https://example.org/history-spindles", title: "Sleep spindles and memory consolidation", origin: "manual" }).item;

  const read = readPersonalHistory("睡眠 sleep", grantForContext(null, "full"), { activities: new Map([[statement.id, "discussed"]]) });
  const research = read.all.find((item) => item.title.includes("睡眠纺锤波"));
  const background = read.all.find((item) => item.title === "睡眠研究综述");
  const library = read.all.find((item) => item.title === "Sleep spindles and memory consolidation");
  expect(research).toBeDefined();
  expect(research!.activities.some((activity) => activity.row === statement.id)).toBe(true);
  expect(background).toBeDefined();
  expect(background!.relevance).toBe("background");
  expect(background!.activities.some((activity) => activity.row === review.id)).toBe(true);
  expect(library).toBeDefined();
  expect(library!.identity.kind).toBe("url");
  expect(library!.activities.some((activity) => activity.sourceId === foreign.id)).toBe(true);
});

test("every hop rechecks permission, a revoked source stays hidden and a withdrawn row never counts", () => {
  const allowed = makeTask("睡眠可见对话");
  const hidden = makeTask("睡眠不可见对话", { project: "proj-history-hidden" });
  const visible = setSourceTime(saveArticle("睡眠与记忆巩固", "10.1234/history.perm-a", "睡眠纺锤波参与记忆巩固。", allowed.id), 1_000);
  const hiddenSource = setSourceTime(saveArticle("睡眠与情绪调节", "10.1234/history.perm-b", "睡眠与情绪调节相关。", hidden.id), 1_000);
  const disabled = setSourceTime(saveArticle("睡眠与梦", "10.1234/history.perm-c", "睡眠与梦的内容。", allowed.id), 1_000);
  updateSource(disabled.id, { articleMemory: { status: "disabled", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null } });
  const kept = addPerson(allowed, "这篇研究说明了记忆巩固的过程。", 1_400, {}, visible.id);
  const withdrawn = addPerson(allowed, "这篇研究说明了记忆巩固的细节。", 1_500, {
    frame: { decision: "continue", taskId: allowed.id, reason: "similar", confidence: 1, alt: null, noteId: "n_history_withdrawn" },
  }, visible.id);
  db().putNote({ id: "n_history_withdrawn", taskId: allowed.id, text: "withdrawn", mode: "push", status: "queued", device: "local", createdAt: 1_500, readAt: null, attachments: null } as never);
  db().moveNote("n_history_withdrawn", "queued", "withdrawn");
  const hiddenRow = addPerson(hidden, "这篇研究说明了情绪调节。", 1_500, {}, hiddenSource.id);
  const revokedRow = addPerson(allowed, "这篇研究也讨论了 10.1234/history.perm-c 的内容。", 1_600);

  const grant = { ...grantForContext(null, "full"), scopes: [`conv:${allowed.rootId || allowed.id}`] };
  const read = readPersonalHistory("睡眠", grant);
  const titles = read.all.map((item) => item.title);
  expect(titles).toContain("睡眠与记忆巩固");
  expect(titles).not.toContain("睡眠与情绪调节");
  expect(titles).not.toContain("睡眠与梦");
  const rows = new Set(read.all.flatMap((item) => item.activities.map((activity) => activity.row)).filter((row): row is number => row != null));
  expect(rows.has(kept.id)).toBe(true);
  expect(rows.has(withdrawn.id)).toBe(false);
  expect(rows.has(hiddenRow.id)).toBe(false);
  // A message that names a revoked source is dropped instead of being attached to the other paper.
  expect(rows.has(revokedRow.id)).toBe(false);
  expect(read.all.find((item) => item.title === "睡眠与记忆巩固")!.activities.some((activity) => activity.row === revokedRow.id)).toBe(false);
  expect(visible.id).not.toBe(hiddenSource.id);
});

import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { saveSource } from "../src/library";
import { emptyArticleRecord } from "../src/article-store";
import { resetFlags } from "../src/flags";
import { grantForContext } from "../src/context/scope";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { readPersonalHistory } from "../src/answer/history";
import type { ArticleMetadata, ArticleUnderstanding, SavedSource, Task, ThreadRow } from "../src/types";

/**
 * The evidence behind a personal-history answer. Confirmed reading, a save, a discussion and VicBot's
 * own reading are separate activities; one study stored in two places is one study; a note, tag, URL
 * or a single incidental word never makes an unrelated paper on-topic; and an "original paper"
 * question never falls back to a commentary-only row. Synthetic records only: no network, no model.
 */

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-history-upgrade-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

function makeTask(title: string): Task {
  return createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel: "history-upgrade" } });
}

function setRowTime(row: ThreadRow, at: number): ThreadRow {
  db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(at, row.id);
  return { ...row, ts: at };
}

function person(task: Task, text: string, at: number, sourceId?: string): ThreadRow {
  const row = db().addThread({ author: "person", kind: "say", text, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" }, sourceId);
  return setRowTime(row, at);
}

function host(task: Task, text: string, at: number, kind: ThreadRow["kind"] = "report"): ThreadRow {
  return setRowTime(hostSay(text, task.id, kind), at);
}

function paper(title: string, doi: string) {
  return {
    doi, title, authors: ["Chen"], year: 2026, venue: "Cell", type: "article",
    pmid: null, arxiv: null, url: null, volume: null, issue: null, pages: null,
    firstAuthor: "Chen", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
  };
}

function understanding(evidenceIds: string[]): ArticleUnderstanding {
  const base = emptyArticleRecord().understanding;
  return {
    ...base,
    status: "complete",
    researchQuestion: "How does sleep support memory?",
    researchQuestionEvidenceIds: [evidenceIds[0]!],
    methods: [{ text: "Sleep was recorded with EEG.", evidenceIds: [evidenceIds[0]!] }],
    findings: [{ text: "Spindles tracked overnight consolidation.", evidenceIds: [evidenceIds[1] ?? evidenceIds[0]!] }],
    data: [{
      name: "cohort", source: null, sample: "n=46", variables: [], availability: null,
      evidenceIds: [evidenceIds[2] ?? evidenceIds[0]!],
    }],
    evidenceIds: [...evidenceIds],
    generatedAt: 2_000,
  };
}

function saveArticle(
  title: string,
  doi: string,
  body: string,
  taskId: string | null,
  options: { aiReading?: boolean; wechat?: boolean; observed?: boolean } = {},
): SavedSource {
  const ids = ["e1", "e2", "e3"];
  const url = options.wechat ? `https://mp.weixin.qq.com/s/${doi.replace(/[^a-z0-9]/giu, "")}` : `https://example.org/${doi}`;
  const evidence = options.wechat
    ? [{ id: "e1", sourceUrl: url, section: "wechat:body", text: body }]
    : ids.map((id, index) => ({
        id,
        sourceUrl: `https://example.org/article/${doi}`,
        section: index === 0 ? "paper:page:1" : index === 1 ? "paper:page:2" : "paper:page:3",
        text: index === 0 ? body : `${body} Excerpt ${index + 1}.`,
      }));
  const articleMetadata: ArticleMetadata | null = options.wechat
    ? {
        title, accountName: "Test account", accountAlias: null, author: "Author", description: "A shared commentary.",
        publishedAt: "2026-01-02T00:00:00.000Z", coverImage: null, articleType: "post", copyright: null, source: "page",
      }
    : null;
  return saveSource({
    url,
    title,
    taskId,
    origin: options.wechat || options.observed ? "observed" : "manual",
    articlePaper: options.wechat ? null : paper(title, doi),
    articleMetadata,
    articleEvidence: evidence,
    ...(options.aiReading ? { articleUnderstanding: understanding(evidence.map((item) => item.id)) } : {}),
  }).item;
}

function setSourceTime(source: SavedSource, at: number): SavedSource {
  const next = { ...source, createdAt: at, updatedAt: at };
  db().putSavedSource(next);
  return next;
}

test("confirmed reading, saving, discussion and VicBot's reading stay separate evidence", () => {
  const confirmedTask = makeTask("确认阅读");
  const confirmedSource = setSourceTime(saveArticle("睡眠与记忆巩固", "10.1234/upgrade.confirmed", "Sleep spindles support memory.", confirmedTask.id, { aiReading: true }), 1_000);
  db().patchTask(confirmedTask.id, { meta: { ...db().task(confirmedTask.id)!.meta, articleSourceId: confirmedSource.id } });
  const readRow = person(confirmedTask, "我看过这篇论文。", 2_000, confirmedSource.id);
  host(confirmedTask, "这篇睡眠研究已经整理完毕。", 2_100);

  const savedTask = makeTask("只保存");
  const savedSource = setSourceTime(saveArticle("睡眠与情绪调节", "10.1234/upgrade.saved", "Sleep and emotion.", savedTask.id), 1_000);
  db().patchTask(savedTask.id, { meta: { ...db().task(savedTask.id)!.meta, articleSourceId: savedSource.id } });
  const savedRow = person(savedTask, "我保存过这篇论文。", 2_000, savedSource.id);

  const discussedTask = makeTask("只讨论");
  const discussedSource = setSourceTime(saveArticle("睡眠与脑电", "10.1234/upgrade.discussed", "Sleep EEG.", discussedTask.id), 1_000);
  db().patchTask(discussedTask.id, { meta: { ...db().task(discussedTask.id)!.meta, articleSourceId: discussedSource.id } });
  const discussedRow = person(discussedTask, "我们讨论过这篇论文。", 2_000, discussedSource.id);

  const aiTask = makeTask("只由 AI 阅读");
  const aiSource = setSourceTime(saveArticle("睡眠与梦", "10.1234/upgrade.ai", "Sleep and dreams.", aiTask.id, { aiReading: true, observed: true }), 1_000);

  const read = readPersonalHistory("睡眠 sleep", grantForContext(null, "full"), {activities: new Map([[readRow.id, "confirmed-read"], [savedRow.id, "saved"], [discussedRow.id, "discussed"]])});
  const confirmed = read.all.find((item) => item.activities.some((activity) => activity.row === readRow.id))!;
  const saved = read.all.find((item) => item.activities.some((activity) => activity.row === savedRow.id))!;
  const discussed = read.all.find((item) => item.activities.some((activity) => activity.row === discussedRow.id))!;
  const ai = read.all.find((item) => item.activities.some((activity) => activity.sourceId === aiSource.id))!;

  expect(confirmed.activities.find((activity) => activity.row === readRow.id)?.kind).toBe("confirmed-read");
  expect(confirmed.activities.find((activity) => activity.row === readRow.id)?.actor).toBe("user");
  expect(confirmed.activities.find((activity) => activity.row === readRow.id)?.role).toBe("paper");
  expect(confirmed.historyEvidence?.personRead).toBe(true);
  expect(confirmed.historyEvidence?.confirmedRead.some((activity) => activity.row === readRow.id)).toBe(true);
  expect(confirmed.historyEvidence?.aiRead.every((activity) => activity.actor === "vicbot")).toBe(true);

  expect(saved.activities.find((activity) => activity.row === savedRow.id)?.kind).toBe("saved");
  expect(saved.historyEvidence?.confirmedRead).toHaveLength(0);
  expect(saved.historyEvidence?.personRead).toBe(false);

  expect(discussed.activities.find((activity) => activity.row === discussedRow.id)?.kind).toBe("discussed");
  expect(discussed.historyEvidence?.personRead).toBe(false);

  expect(ai.activities.some((activity) => activity.kind === "bot-read" && activity.actor === "vicbot")).toBe(true);
  expect(ai.activities.some((activity) => activity.kind === "confirmed-read")).toBe(false);
  expect(ai.historyEvidence?.confirmedRead).toHaveLength(0);
  expect(ai.historyEvidence?.aiRead.length).toBeGreaterThan(0);
  expect(ai.historyEvidence?.personRead).toBe(false);
  expect(ai.fields?.activity?.status).toBe("reported");
  expect(confirmed.fields?.activity?.status).toBe("sourced");
});

test("one study stored as a library row and a conversation row is one study", () => {
  const sourceTask = makeTask("资料库里的同一项研究");
  const source = setSourceTime(saveSource({
    url: "https://example.org/upgrade/dedup-paper",
    title: "Distinctive Shared Sleep Study Title",
    taskId: sourceTask.id,
    origin: "manual",
  }).item, 1_000);
  const talk = makeTask("另一段对话");
  const row = person(talk, "Distinctive Shared Sleep Study Title\n我看过这篇论文。", 2_000);

  const read = readPersonalHistory("睡眠 sleep", grantForContext(null, "full"), {activities: new Map([[row.id, "confirmed-read"]])});
  const matches = read.all.filter((item) => item.title === "Distinctive Shared Sleep Study Title");
  expect(matches).toHaveLength(1);
  expect(matches[0]!.activities.some((activity) => activity.sourceId === source.id)).toBe(true);
  expect(matches[0]!.activities.some((activity) => activity.row === row.id)).toBe(true);
  expect(matches[0]!.historyEvidence?.sourceIds).toContain(source.id);
  expect(matches[0]!.historyEvidence?.personRead).toBe(true);
});

test("the same title with two verified DOIs remains two studies", () => {
  const task = makeTask("同名不同论文");
  saveSource({ url: "https://example.org/upgrade/doi-a", title: "Shared Sleep Title", doi: "10.1234/upgrade.a", taskId: task.id, origin: "manual" });
  saveSource({ url: "https://example.org/upgrade/doi-b", title: "Shared Sleep Title", doi: "10.1234/upgrade.b", taskId: task.id, origin: "manual" });

  const read = readPersonalHistory("睡眠 sleep", grantForContext(null, "full"));
  expect(read.all.filter((item) => item.title === "Shared Sleep Title")).toHaveLength(2);
});

test("a note, tag, URL or one incidental body word cannot make an unrelated paper on-topic", () => {
  saveSource({
    url: "https://example.org/upgrade/sleep-in-the-url",
    title: "Urban traffic model",
    note: "睡眠研究笔记",
    tags: ["sleep"],
    venue: "Sleep",
    doi: "10.1234/upgrade.traffic",
    origin: "manual",
  });
  saveSource({
    url: "https://example.org/upgrade/incidental",
    title: "Genome assembly methods",
    articleEvidence: [{ id: "e1", sourceUrl: "https://example.org/upgrade/incidental", section: "body", text: "Sleep quality was recorded as a covariate." }],
    origin: "manual",
  });
  saveSource({ url: "https://example.org/upgrade/relevant-title", title: "Sleep spindles and memory", origin: "manual" });

  const read = readPersonalHistory("睡眠 sleep", grantForContext(null, "full"));
  const titles = read.all.map((item) => item.title);
  expect(titles).toContain("Sleep spindles and memory");
  expect(titles).not.toContain("Urban traffic model");
  expect(titles).not.toContain("Genome assembly methods");
});

test("an original-paper question keeps the paper and never falls back to its commentary", () => {
  const commentary = saveArticle(
    "公众号解读：一项睡眠研究",
    "10.1234/upgrade.commentary",
    "这篇公众号解读提到睡眠与记忆，但没有给出论文原文。",
    null,
    { wechat: true },
  );
  const paperSource = saveArticle(
    "睡眠纺锤波与记忆巩固",
    "10.1234/upgrade.original",
    "睡眠纺锤波支持记忆巩固。",
    null,
  );

  const read = readPersonalHistory("我之前读过的睡眠论文原文", grantForContext(null, "full"), {}, {kind:"original", include:[["睡眠","sleep"]]});
  expect(read.all.some((item) => item.activities.some((activity) => activity.sourceId === commentary.id))).toBe(false);
  const original = read.all.find((item) => item.activities.some((activity) => activity.sourceId === paperSource.id));
  expect(original).toBeDefined();
  expect(original!.historyEvidence?.originalPaper?.doi).toBe("10.1234/upgrade.original");
  expect(original!.historyEvidence?.originalPaper?.paperText).toBe(true);
});

test("an original-paper question with only a commentary returns no commentary fallback", () => {
  const commentary = saveArticle(
    "公众号解读：一项睡眠研究",
    "10.1234/upgrade.only-commentary",
    "这篇公众号解读提到睡眠与记忆，但没有给出论文原文。",
    null,
    { wechat: true },
  );

  const read = readPersonalHistory("我之前读过的睡眠论文原文", grantForContext(null, "full"), {}, {kind:"original", include:[["睡眠","sleep"]]});
  expect(read.all.some((item) => item.activities.some((activity) => activity.sourceId === commentary.id))).toBe(false);
  expect(read.total).toBe(0);
});

test("an explicitly bound 'this paper' row attaches to the matching article, not the newest unrelated one", () => {
  const task = makeTask("一段先后读了两篇论文的对话");
  const relevant = setSourceTime(saveSource({
    url: "https://example.org/upgrade/timed-relevant",
    title: "Sleep and memory consolidation",
    taskId: task.id,
    origin: "manual",
  }).item, 1_000);
  const unrelated = setSourceTime(saveSource({
    url: "https://example.org/upgrade/timed-unrelated",
    title: "Urban traffic model",
    taskId: task.id,
    origin: "manual",
  }).item, 3_000);
  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, articleSourceId: unrelated.id } });
  const row = person(task, "我看过这篇论文。", 4_000, relevant.id);

  const read = readPersonalHistory("睡眠 sleep", grantForContext(null, "full"));
  const item = read.all.find((candidate) => candidate.activities.some((activity) => activity.sourceId === relevant.id));
  expect(item).toBeDefined();
  expect(item!.activities.some((activity) => activity.row === row.id)).toBe(true);
  expect(read.all.some((candidate) => candidate.activities.some((activity) => activity.sourceId === unrelated.id))).toBe(false);
  expect(read.all.flatMap((candidate) => candidate.activities).some((activity) => activity.row === row.id && activity.sourceId === unrelated.id)).toBe(false);
});

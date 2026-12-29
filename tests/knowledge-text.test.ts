import { beforeAll, beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import {
  answerProposal,
  backfillDefaultKeywords,
  ensureNode,
  extractKeywords,
  kgDetail,
  kgList,
  kgReset,
  kgUpdate,
  proposalForRow,
  proposeKeywordsFor,
  recordDefaultKeywords,
} from "../src/kg";
import { cleanKnowledgeText, cleanKnowledgeTextWithOffsets, joinBrokenText, matchedSnippet } from "../src/knowledge/text";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";

beforeAll(() => {
  useStore(new Store(":memory:"));
});

beforeEach(() => {
  seedTemplates();
  kgReset();
  db().db.exec("DELETE FROM thread; DELETE FROM tasks;");
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t_default01",
    title: "single-cell sequencing benchmark",
    goal: "Compare single-cell sequencing pipelines",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: "t_default01",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["chat"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    result: "The single-cell sequencing benchmark compares pipelines. Perturb-seq is one approach.",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as unknown as Task;
}

function conversation(over: Partial<Task> = {}): { taskId: string; threadId: number } {
  const store = db();
  const t = task(over);
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "Perturb-seq 怎么样", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const row = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 能给出扰动效应。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  return { taskId: t.id, threadId: row.id };
}

test("invisible bytes and Chinese typographic spaces are removed without touching science", () => {
  expect(cleanKnowledgeText("泛\u200B 基 因 组 学 与 DNA 测 序")).toBe("泛基因组学与 DNA 测序");
  expect(cleanKnowledgeText("浓度 5 μg/mL，温度 37 ± 0.5 °C，p < 0.05，H₂O 与 CO₂")).toBe(
    "浓度 5 μg/mL，温度 37 ± 0.5 °C，p < 0.05，H₂O 与 CO₂",
  );
  // Numbers, ranges and units are meaning; only the Han–Han and punctuation gaps go.
  expect(cleanKnowledgeText("1 000 与 10 – 20；单 细 胞 测 序")).toBe("1 000 与 10 – 20；单细胞测序");
  // A replacement glyph is garbage, but it separates tokens rather than joining them.
  expect(cleanKnowledgeText("基因�组 与 cDNA")).toBe("基因组与 cDNA");
  // Newlines and paragraph breaks survive; indentation and trailing layout do not.
  expect(cleanKnowledgeText("  第一 段　内容 \n\n\n 第二 段\t 内容  ")).toBe("第一段内容\n\n第二段内容");
  // CRLF is one line break, not a blank line.
  expect(cleanKnowledgeText("第一行\r\n第二行\r\n\r\n第三行")).toBe("第一行\n第二行\n\n第三行");
});

test("broken Han and Latin line breaks are joined for reading, not rewritten in the record", () => {
  expect(joinBrokenText("图结构泛 基因组\n数据来自 Piggy-\nBac 载体，共 453 个样本。")).toBe(
    "图结构泛基因组数据来自 PiggyBac 载体，共 453 个样本。",
  );
  // A paragraph gap remains a gap; only a hard line inside a Han word is repaired.
  expect(joinBrokenText("第一段\n\n第二段")).toBe("第一段\n\n第二段");
  // The original text is untouched by the helper.
  const original = "图结构泛 基因组\nPiggy-\nBac";
  expect(joinBrokenText(original)).toBe("图结构泛基因组\nPiggyBac");
  expect(original).toBe("图结构泛 基因组\nPiggy-\nBac");
});

test("a snippet is the matched passage, never a bare URL", () => {
  const text = "图结构泛 基因组\n数据来自 Piggy-\nBac 载体，共 453 个样本。";
  expect(matchedSnippet(text, ["泛基", "基因", "因组"])).toContain("图结构泛基因组");
  expect(matchedSnippet(text, ["PiggyBac"])).toContain("PiggyBac");
  expect(matchedSnippet("https://example.org/only-a-url", [])).toBe("");
});

test("the cleaned text keeps a map back to the original offsets", () => {
  const source = "泛\u200B 基 因 组";
  const result = cleanKnowledgeTextWithOffsets(source);
  expect(result.text).toBe("泛基因组");
  const at = result.text.indexOf("基因组");
  expect(at).toBeGreaterThan(0);
  const mapped = result.text.slice(at).split("").map((_, index) => source[result.offsets[at + index]!]).join("");
  expect(mapped).toBe("基因组");
  // Idempotent: the intake boundary may run cleaning more than once.
  expect(cleanKnowledgeText(result.text)).toBe(result.text);
});

test("a professional term is offered on one occurrence, including its spaced and hyphenated forms", () => {
  const labels = extractKeywords("泛 基因组 分析揭示了 pangenome、pan-genome 与 ATAC-seq 的差异。", 10).map((candidate) => candidate.label);
  expect(labels).toContain("泛基因组");
  expect(labels).toContain("pangenome");
  expect(labels).toContain("pan-genome");
  expect(labels).toContain("ATAC-seq");
  // A generic sentence word is not promoted just because it sits beside a term.
  expect(labels).not.toContain("分析");
});

test('project Talk reports stay out of the unscoped automatic keyword index',()=>{
  const {taskId,threadId}=conversation();
  const task=db().task(taskId)!;
  db().patchTask(taskId,{meta:{...task.meta,project:'海湾',projectBound:'1'}});
  expect(recordDefaultKeywords(taskId,threadId)?.status).toBe('excluded');
  expect(db().db.query('SELECT * FROM kg_default_keyword WHERE task_id=?').get(taskId)).toBeNull();
});

test("an unanswered report gets automatic, unconfirmed defaults, once", () => {
  const { taskId, threadId } = conversation();
  const offer = proposeKeywordsFor(taskId, threadId)!;
  const first = recordDefaultKeywords(taskId, threadId)!;
  expect(first.status).toBe("added");
  expect(first.added.length).toBeGreaterThan(0);
  expect(new Set(first.labels).size).toBe(first.labels.length);
  expect(offer.items.length).toBeGreaterThan(0);

  const markers = db().db.query("SELECT node_id, task_id, weight FROM kg_default_keyword").all() as { node_id: string; task_id: string; weight: number }[];
  expect(markers.length).toBe(first.labels.length);
  expect(markers.every((marker) => marker.task_id === taskId && marker.weight === 1)).toBe(true);
  const mentions = db().db.query("SELECT node_id, origin, weight FROM kg_mention WHERE source = 'task' AND ref = ?").all(taskId) as { node_id: string; origin: string; weight: number }[];
  expect(mentions.length).toBe(first.labels.length);
  expect(mentions.every((mention) => mention.origin === "auto" && mention.weight === 1)).toBe(true);
  const nodes = kgList({ all: true }).nodes.filter((node) => first.labels.includes(node.label));
  expect(nodes.length).toBe(first.labels.length);
  expect(nodes.every((node) => !node.confirmed)).toBe(true);

  const second = recordDefaultKeywords(taskId, threadId)!;
  expect(second.status).toBe("kept");
  expect(second.added).toEqual([]);
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword").get() as { n: number }).n).toBe(markers.length);
});

test("an older automatic mention is not relabelled as a new default", () => {
  const taskId = "t_auto01";
  const store = db();
  const t = task({ id: taskId, title: "泛基因组", result: "泛基因组 分析。" });
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "泛基因组", taskId, cardId: null, pointer: null, delivery: "sent" });
  const row = store.addThread({ author: "host", kind: "report", text: "泛基因组 分析。", taskId, cardId: null, pointer: null, delivery: "sent" });
  const offer = proposeKeywordsFor(taskId, row.id)!;
  const label = offer.items.find((item) => item.label === "泛基因组")?.label;
  expect(label).toBeDefined();
  const node = ensureNode("泛基因组")!;
  db().db.query("INSERT INTO kg_mention (node_id, source, ref, title, snippet, weight, origin, ts) VALUES (?, 'task', ?, '', '', 2, 'auto', ?)").run(node.id, taskId, Date.now());

  const result = recordDefaultKeywords(taskId, row.id)!;
  expect(result.added).not.toContain(label!);
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword WHERE task_id = ?").get(taskId) as { n: number }).n).toBe(0);
  const mention = db().db.query("SELECT origin, weight FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?").get(node.id, taskId) as { origin: string; weight: number };
  expect(mention).toEqual({ origin: "auto", weight: 2 });
});

test("skipping the offer removes every default it created and leaves no new one", () => {
  const { taskId, threadId } = conversation({ result: "泛基因组 分析。" });
  const offer = proposeKeywordsFor(taskId, threadId)!;
  const defaults = recordDefaultKeywords(taskId, threadId)!;
  expect(defaults.added.length).toBeGreaterThan(0);

  answerProposal(offer.id, { skipped: true });
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword").get() as { n: number }).n).toBe(0);
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_mention WHERE source = 'task' AND ref = ?").get(taskId) as { n: number }).n).toBe(0);
  const after = recordDefaultKeywords(taskId, threadId)!;
  expect(after.status).toBe("skipped");
  expect(after.labels).toEqual([]);
  // A skipped report is not recreated by the startup sweep either.
  expect(backfillDefaultKeywords().reports).toBe(0);
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword").get() as { n: number }).n).toBe(0);
});

test("a choice replaces the kept default and removes the defaults the person did not keep", () => {
  const { taskId, threadId } = conversation();
  const offer = proposeKeywordsFor(taskId, threadId)!;
  const defaults = recordDefaultKeywords(taskId, threadId)!;
  expect(defaults.labels.length).toBeGreaterThan(1);
  const kept = defaults.labels[0]!;

  answerProposal(offer.id, { selected: [kept], explicit: [kept] });
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword").get() as { n: number }).n).toBe(0);
  const mentions = db().db.query("SELECT node_id, origin FROM kg_mention WHERE source = 'task' AND ref = ?").all(taskId) as { node_id: string; origin: string }[];
  expect(mentions.length).toBe(1);
  expect(mentions[0]!.origin).toBe("person");
  const node = kgList({ q: kept }).nodes.find((candidate) => candidate.label === kept)!;
  expect(node.confirmed).toBe(true);
  expect(kgDetail(node.id)!.tasks[0]!.origin).toBe("person");
});

test("hiding a concept removes its default and a later backfill does not bring it back", () => {
  const { taskId, threadId } = conversation();
  const offer = proposeKeywordsFor(taskId, threadId)!;
  const defaults = recordDefaultKeywords(taskId, threadId)!;
  const hiddenLabel = defaults.labels[0]!;
  const marker = db().db.query("SELECT node_id FROM kg_default_keyword WHERE label = ?").get(hiddenLabel) as { node_id: string };
  const node = kgList({ all: true, q: hiddenLabel }).nodes.find((candidate) => candidate.label === hiddenLabel)!;
  expect(node.id).toBe(marker.node_id);

  kgUpdate(node.id, { hidden: true });
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword WHERE node_id = ?").get(node.id) as { n: number }).n).toBe(0);
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?").get(node.id, taskId) as { n: number }).n).toBe(0);

  const again = recordDefaultKeywords(taskId, threadId)!;
  expect(again.labels).not.toContain(hiddenLabel);
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword WHERE node_id = ?").get(node.id) as { n: number }).n).toBe(0);
  // The open offer still exists so the person can choose something else.
  expect(proposalForRow(threadId)?.status).toBe("open");
  expect(offer.items.some((item) => item.label === hiddenLabel)).toBe(true);
});

test("a later round owns a repeated default, and skipping the older offer cannot remove it", () => {
  const store = db();
  const t = task();
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "Perturb-seq 怎么样", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const firstRow = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 能给出扰动效应。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const firstOffer = proposeKeywordsFor(t.id, firstRow.id)!;
  const first = recordDefaultKeywords(t.id, firstRow.id)!;
  const label = first.labels.find((entry) => entry.includes("Perturb"))!;
  const marker = db().db.query("SELECT node_id FROM kg_default_keyword WHERE label = ?").get(label) as { node_id: string };

  const secondRow = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 在新一轮里也稳定。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  proposeKeywordsFor(t.id, secondRow.id);
  const second = recordDefaultKeywords(t.id, secondRow.id)!;
  expect(second.labels).toContain(label);
  const moved = db().db.query("SELECT thread_id FROM kg_default_keyword WHERE node_id = ?").get(marker.node_id) as { thread_id: number };
  expect(moved.thread_id).toBe(secondRow.id);

  answerProposal(firstOffer.id, { skipped: true });
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword WHERE node_id = ?").get(marker.node_id) as { n: number }).n).toBe(1);
  const mention = db().db.query("SELECT origin FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?").get(marker.node_id, t.id) as { origin: string };
  expect(mention.origin).toBe("auto");
});

test("startup backfill handles only the latest report of a task", () => {
  const store = db();
  const t = task();
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "Perturb-seq 怎么样", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const oldRow = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 的旧一轮。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const latestRow = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 的最新一轮。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });

  const result = backfillDefaultKeywords();
  expect(result.reports).toBe(1);
  expect(proposalForRow(oldRow.id)).toBeNull();
  expect(proposalForRow(latestRow.id)?.status).toBe("open");
  const markers = db().db.query("SELECT thread_id FROM kg_default_keyword").all() as { thread_id: number }[];
  expect(markers.length).toBeGreaterThan(0);
  expect(markers.every((marker) => marker.thread_id === latestRow.id)).toBe(true);
});

test("startup backfill catches up an unanswered report once and creates the offer", () => {
  const { threadId } = conversation();
  const first = backfillDefaultKeywords();
  expect(first.reports).toBe(1);
  expect(first.added).toBeGreaterThan(0);
  expect(proposalForRow(threadId)?.status).toBe("open");
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword").get() as { n: number }).n).toBeGreaterThan(0);

  const markerCount = (db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword").get() as { n: number }).n;
  const second = backfillDefaultKeywords();
  expect(second.added).toBe(0);
  expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword").get() as { n: number }).n).toBe(markerCount);
});

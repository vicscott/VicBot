import { beforeAll, beforeEach, expect, test } from "bun:test";
import { bus } from "../src/bus";
import { Store, db, useStore } from "../src/store";
import { answerProposal, addMention, backfillKeywordOffers, ensureNode, extractKeywords, kgDetail, kgList, kgRebuild, kgUpdate, normalize, proposalForRow, proposeKeywordsFor } from "../src/kg";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";

beforeAll(() => {
  useStore(new Store(":memory:"));
});

beforeEach(() => {
  seedTemplates();
  const store = db();
  store.db.exec("DELETE FROM kg_proposal; DELETE FROM kg_mention; DELETE FROM kg_node; DELETE FROM kg_meta; DELETE FROM thread; DELETE FROM tasks;");
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t_kg0000001",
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
    rootId: "t_kg0000001",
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
    // The parameter existed but was never applied: every caller that passed a different id silently got
    // the same task, which is exactly the kind of thing a test should not do quietly.
    ...over,
  } as unknown as Task;
}

test("a phrase that recurs on its own wins over one that only appears inside a longer phrase", () => {
  const text = "单细胞测序很重要。单细胞测序的流程很长。单细胞测序能发现问题。";
  const labels = extractKeywords(text, 6).map((c) => c.label);
  expect(labels).toContain("单细胞测序");
  // Every 单细胞 occurrence is inside 单细胞测序, so the shorter form is not a unit here.
  expect(labels).not.toContain("细胞测序");
});

test("a window that always runs on into the same character is a cut, not a word", () => {
  // Followed by 构 and 的 in turn: those are the words after it, so the phrase is a unit.
  const unit = "这座建筑由钢筋混凝土构成。钢筋混凝土的强度取决于配比。";
  expect(extractKeywords(unit, 6).map((c) => c.label)).toContain("钢筋混凝土");
  // Every occurrence runs on into 特: the six-character window is one word, cut one character short.
  const cut = "总参谋长埃森科特出席了会议。另一条消息说总参谋长埃森科特已经卸任。";
  const labels = extractKeywords(cut, 6).map((c) => c.label);
  expect(labels).not.toContain("总参谋长埃森科");
  expect(labels).toContain("总参谋长埃森科特");
});

test("filler phrases and clause-crossing fragments are not offered", () => {
  const text = "我们可以通过这个方法解决问题。了的结果是在这个过程中。";
  const labels = extractKeywords(text, 8).map((c) => c.label);
  expect(labels).not.toContain("我们");
  expect(labels).not.toContain("可以");
  expect(labels).not.toContain("问题");
  // A candidate that contains a particle crosses a clause boundary.
  expect(labels.every((label) => !/[的了着过吗呢]/.test(label))).toBe(true);
});

test("receipts, retrieval counts and buttons cannot create keyword candidates", () => {
  expect(extractKeywords("资料库共 13 条 DNA\n已收录 RNA\n回复「PCR」查看\nSaved sources: ATAC-seq")).toEqual([]);
});

test("an acronym is a keyword even when it appears once, and the same text gives the same list", () => {
  const text = "We ran Perturb-seq on the cells. RAG and CRISPR came up once.";
  const first = extractKeywords(text, 6).map((c) => c.label);
  const second = extractKeywords(text, 6).map((c) => c.label);
  expect(first).toEqual(second);
  expect(first).toContain("RAG");
  expect(first).toContain("CRISPR");
});

test("spacing, case and hyphens are not meaning", () => {
  expect(normalize("Single-Cell  Sequencing")).toBe("single cell sequencing");
  expect(normalize("Perturb_seq")).toBe("perturb seq");
});

test("an offer rides on the answer, and the person's choice decides the weight", () => {
  const store = db();
  const t = task();
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "看看 single-cell sequencing 的基准。single-cell sequencing 我跑过三次。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const row = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 是其中一种。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });

  const offer = proposeKeywordsFor(t.id, row.id);
  expect(offer).not.toBeNull();
  expect(offer!.items.length).toBeGreaterThan(0);
  expect(offer!.items.length).toBeLessThanOrEqual(10);
  expect(offer!.items.every((item) => item.selected)).toBe(true);

  // The row the client already holds carries the offer, so no extra request per past round.
  const seen = store.thread().find((r) => r.id === row.id);
  expect(seen?.keywords?.id).toBe(offer!.id);

  // A label the person themselves wrote, which is the case the weight table calls a full choice.
  const said = "看看 single-cell sequencing 的基准。single-cell sequencing 我跑过三次。";
  const label = offer!.items.find((item) => said.includes(item.label))!.label;
  answerProposal(offer!.id, { selected: [label], explicit: [label] });
  const detail = kgDetail(kgList({ q: label }).nodes[0]!.id)!;
  // Chosen explicitly, and the phrase is in the person's own message: full weight.
  expect(detail.tasks[0]!.weight).toBe(3);
  expect(detail.tasks[0]!.origin).toBe("person");
  expect(detail.node.confirmed).toBe(true);
});

test("leaving the defaults alone is not the same statement as choosing", () => {
  const store = db();
  const t = task();
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "Perturb-seq 怎么样", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const row = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 能给出扰动效应。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const offer = proposeKeywordsFor(t.id, row.id)!;
  const label = offer.items.find((item) => item.label.includes("Perturb"))?.label ?? offer.items[0]!.label;
  answerProposal(offer.id, { selected: [label] });
  const node = kgList({ q: label }).nodes[0]!;
  expect(kgDetail(node.id)!.tasks[0]!.weight).toBeCloseTo(3 * 0.7, 2);
});

test("a typed keyword is kept at full weight even when the machine never offered it", () => {
  const store = db();
  const t = task();
  store.putTask(t);
  const row = store.addThread({ author: "host", kind: "report", text: "基准结果如下。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const offer = proposeKeywordsFor(t.id, row.id);
  if (!offer) return;
  answerProposal(offer.id, { selected: [], custom: ["Perturb-seq"], explicit: ["Perturb-seq"] });
  const node = kgList({ q: "Perturb" }).nodes.find((n) => n.label === "Perturb-seq")!;
  expect(node).toBeDefined();
  expect(kgDetail(node.id)!.tasks[0]!.weight).toBe(1.5);
});

test("a skipped offer records nothing and is not shown again", () => {
  const store = db();
  const t = task();
  store.putTask(t);
  const row = store.addThread({ author: "host", kind: "report", text: "single-cell sequencing 的基准。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const offer = proposeKeywordsFor(t.id, row.id)!;
  const after = answerProposal(offer.id, { skipped: true })!;
  expect(after.status).toBe("skipped");
  expect(kgList({}).nodes).toEqual([]);
});

test("an unconfirmed concept seen once stays out of the list but is counted", () => {
  const node = ensureNode("CRISPR base editing")!;
  addMention(node.id, "task", "t_one", { weight: 2, origin: "auto", snippet: "…" });
  expect(kgList({}).nodes).toEqual([]);
  expect(kgList({}).single).toBe(1);
  // Confirmed by a person, one mention is enough to show.
  const confirmed = ensureNode("Perturb-seq", { confirmed: true })!;
  addMention(confirmed.id, "task", "t_two", { weight: 3, origin: "person", snippet: "…" });
  expect(kgList({}).nodes.map((n) => n.label)).toEqual(["Perturb-seq"]);
  // And the unfiltered view exposes the guess for the person to confirm or hide.
  expect(kgList({ all: true }).nodes.length).toBe(2);
});

test("related concepts come from records that mention both, with a countable reason", () => {
  const a = ensureNode("single-cell sequencing", { confirmed: true })!;
  const b = ensureNode("Perturb-seq", { confirmed: true })!;
  const c = ensureNode("spatial transcriptomics", { confirmed: true })!;
  addMention(a.id, "task", "t_shared", { weight: 3, origin: "person" });
  addMention(b.id, "task", "t_shared", { weight: 3, origin: "person" });
  addMention(c.id, "task", "t_other", { weight: 3, origin: "person" });
  const detail = kgDetail(a.id)!;
  expect(detail.related).toEqual([{ id: b.id, label: "Perturb-seq", together: 1 }]);
  expect(detail.timeline.at(-1)!.count).toBe(1);
});

test("a rebuild reads the record, confirms nothing, and is repeatable", () => {
  const store = db();
  const t = task({ id: "t_kg0000002", title: "single-cell sequencing benchmark" });
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "single-cell sequencing 和 Perturb-seq 都跑一遍", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const first = kgRebuild();
  expect(first.artifacts).toBeGreaterThan(0);
  expect(first.mentions).toBeGreaterThan(0);
  const second = kgRebuild();
  // Re-running does not multiply mentions: one record, one mention per concept.
  expect(second.mentions).toBe(first.mentions);
  expect(second.nodes).toBe(first.nodes);
  // Nothing is confirmed by a rebuild, so the list is empty until a person agrees.
  expect(kgList({}).nodes).toEqual([]);
  expect(kgList({ all: true }).nodes.length).toBeGreaterThan(0);
});

test("a candidate needs a reason to be a row: a name, a recurrence, or a person", () => {
  // A single phrase lifted out of a news article in one use is noise. That is most of the record.
  const fragment = ensureNode("作模拟数据")!;
  addMention(fragment.id, "task", "t_noise", { weight: 1, origin: "auto" });
  const plainWord = ensureNode("status")!;
  addMention(plainWord.id, "task", "t_noise2", { weight: 1, origin: "auto" });


  // An acronym seen once is exactly what a reader wants to keep, so the label's shape is enough.
  const acronym = ensureNode("ALK")!;
  addMention(acronym.id, "task", "t_once", { weight: 1, origin: "auto" });
  const named = ensureNode("Nature Energy")!;
  addMention(named.id, "task", "t_once2", { weight: 1, origin: "auto" });
  const hyphenated = ensureNode("Perturb-seq")!;
  addMention(hyphenated.id, "task", "t_once3", { weight: 1, origin: "auto" });

  // A plain word earns its row by coming back.
  const recurring = ensureNode("Gurobi")!;
  addMention(recurring.id, "task", "t_r1", { weight: 1, origin: "auto" });
  addMention(recurring.id, "task", "t_r2", { weight: 1, origin: "auto" });

  const view = kgList({ all: true, sort: "label" });
  expect(view.nodes.map((n) => n.label)).toEqual(["ALK", "Gurobi", "Nature Energy", "Perturb-seq"]);
  // Confirmed concepts show whatever their label looks like or their count says.
  const chosen = ensureNode("作模拟数据")!;
  kgUpdate(chosen.id, { confirmed: true });
  expect(kgList({ sort: "label" }).nodes.map((n) => n.label)).toEqual(["作模拟数据"]);
  // The note the empty state shows counts the same set the toggle reveals.
  expect(kgList({}).single).toBe(4);
});

test("an answer given before the offer existed is caught up, once, and only while it is still the last word", () => {
  const store = db();
  // Answered, offer missing: caught up.
  const old = task({ id: "t_kg0000old", result: "Perturb-seq 在两次重复里都稳定。Perturb-seq 给出了扰动效应。" });
  store.putTask(old);
  store.addThread({ author: "person", kind: "say", text: "看看 Perturb-seq", taskId: old.id, cardId: null, pointer: null, delivery: "sent" });
  const oldRow = store.addThread({ author: "host", kind: "report", text: old.result!, taskId: old.id, cardId: null, pointer: null, delivery: "sent" });
  // Superseded: a later message means the person has already moved on.
  const moved = task({ id: "t_kg0000mvd", result: "Perturb-seq 已经讨论过了。Perturb-seq 这一轮不再重跑。" });
  store.putTask(moved);
  store.addThread({ author: "person", kind: "say", text: "看看 Perturb-seq", taskId: moved.id, cardId: null, pointer: null, delivery: "sent" });
  store.addThread({ author: "host", kind: "report", text: moved.result!, taskId: moved.id, cardId: null, pointer: null, delivery: "sent" });
  store.addThread({ author: "person", kind: "say", text: "先放着吧", taskId: moved.id, cardId: null, pointer: null, delivery: "sent" });

  expect(backfillKeywordOffers()).toBe(1);
  expect(proposalForRow(oldRow.id)?.status).toBe("open");
  expect(store.thread().find((row) => row.id === oldRow.id)?.keywords?.id).toBe(proposalForRow(oldRow.id)?.id);

  // Running again changes nothing: an offer already made is not remade on every restart.
  expect(backfillKeywordOffers()).toBe(0);
});

test("the offer is published with its row, so a page showing the answer does not have to reload", () => {
  const store = db();
  const t = task();
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "看看 single-cell sequencing 的基准", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const row = store.addThread({ author: "host", kind: "report", text: "Perturb-seq 是其中一种。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });

  const frames: Array<{ id: number; offerId: string | null; status: string | null; items: number }> = [];
  const stop = bus.on((message) => {
    if (message.type === "thread") frames.push({ id: message.row.id, offerId: message.row.keywords?.id ?? null, status: message.row.keywords?.status ?? null, items: message.row.keywords?.items.length ?? 0 });
  });
  const offer = proposeKeywordsFor(t.id, row.id)!;
  // The row was published a moment before the offer existed. Re-publishing it is what makes the picker
  // appear on a page that is already open, with no request and no reload.
  expect(frames.at(-1)!.id).toBe(row.id);
  expect(frames.at(-1)!.offerId).toBe(offer.id);
  expect(frames.at(-1)!.status).toBe("open");
  expect(frames.at(-1)!.items).toBe(offer.items.length);

  answerProposal(offer.id, { selected: [offer.items[0]!.label], explicit: [] });
  // And the settled row goes out the same way: otherwise every other device replaces the receipt with
  // a bare message.
  const settled = frames.at(-1)!;
  expect(settled.id).toBe(row.id);
  expect(settled.status).toBe("saved");
  stop();
});


test("a phrase that only ever appears inside one repeated sentence is a copy, not a concept", () => {
  const labels = extractKeywords("蒙特卡洛模拟给出了弃风率的分布。蒙特卡洛模拟给出了弃风率的分布。", 6).map((c) => c.label);
  // Every interior window carries the same two neighbours both times, and a cut-off copy at a field
  // edge is no evidence of anything. A term travels; a copied sentence does not.
  expect(labels).toEqual([]);
});

test("an answer that reads the question back is not counted as a second mention", () => {
  const store = db();
  const goal = "看看这个实验到底在测什么，用一个足够长的句子说清楚";
  const t = task();
  t.goal = goal;
  t.title = goal;
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: goal, taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const answer = "Done: #" + t.id + " " + goal + "\n\nPerturb-seq 给出了扰动效应，Perturb-seq 在两次重复里都稳定。";
  const row = store.addThread({ author: "host", kind: "report", text: answer, taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  store.patchTask(t.id, { result: answer });
  const labels = proposeKeywordsFor(t.id, row.id)?.items.map((item) => item.label) ?? [];
  // A window of the person's own sentence must not come back as a suggestion: the answer restating the
  // question made every one of them look twice as common as it is.
  expect(labels.some((label) => label.includes("实验到底"))).toBe(false);
  // What the answer itself keeps saying is still offered.
  expect(labels).toContain("Perturb-seq");
});

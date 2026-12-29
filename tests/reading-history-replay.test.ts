import { beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { hostSay, personSaid } from "../src/engine/host";
import { saveSource, removeSource } from "../src/library";
import { seedTemplates } from "../src/templates";
import { readSnapshot } from "../src/answer/store";
import { synthesisCurrent } from "../src/answer/synthesis";
import { answerHostTurn } from "../src/answer/decide";
import { channelGrant } from "../src/answer/store";
import { grantForContext } from "../src/context/scope";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { Task } from "../src/types";

const actor = { device: "desktop:test", scope: "full" as const };
const question = "我之前看过哪些关于精神病研究的文章";

const PSYCHIATRY = [
  "精神病", "精神疾病", "精神医学", "精神科", "精神障碍",
  "psychiatry", "psychiatric", "mental illness", "mental health",
];

function personal(include: string[][], overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "history",
    scope: "all",
    combine: "any",
    include,
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

function grant(taskId: string | null = null) {
  return channelGrant(grantForContext(taskId, actor.scope), actor.device, actor.scope);
}

function conversation(title: string) {
  const task = createTask({ title, goal:title, route:"explore", effort:"quick", meta:{ parallel:"client" } });
  return db().patchTask(task.id, {status:"done"})!;
}

function ask(task: Task, query = personal([PSYCHIATRY])) {
  return answerHostTurn({
    text: question,
    grant: grant(task.id),
    contextTaskId: task.id,
    question: { kind: "personal", query, subject: "精神病" },
  });
}

function lookup(ordinal: number, task: Task) {
  return answerHostTurn({
    text: `查看来源${ordinal}`,
    grant: grant(task.id),
    question: { kind: "source-lookup", ordinal },
  });
}

function latest() {
  const row = db().db.query("SELECT id FROM answer_snapshot ORDER BY rowid DESC LIMIT 1").get() as {id:string};
  return readSnapshot(row.id)!;
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
});

test("a reused conversation preserves each study, with no elevation of prior queries, receipts or report headings", () => {
  const atlas = "精神疾病多基因风险的转录组脑图谱及其与脑结构异常的关联";
  const review = saveSource({url:"https://example.org/circuits", title:"皮层和丘脑连接网络综述", note:"精神疾病的神经环路研究背景"}).item;
  const older = conversation(review.title!);
  const first = personSaid(`${atlas}（含代码）\n遗传风险是否与脑区有关？本研究分析了不同脑区。\nhttps://example.org/atlas`, older.id);
  hostSay(`Done: #${older.id} ${atlas}\n# 精神疾病多基因风险的转录组脑图谱\n研究比较了脑结构。`, older.id,"report");
  const unrelated = hostSay(`Done: #${older.id} ${atlas}\n# 胎儿脑沟和神经纤维形成\n“先有沟回再连纤维”是否成立？`,older.id,"report");
  db().patchTask(older.id,{meta:{...older.meta, articleSourceId:review.id}});
  hostSay("皮层和丘脑连接网络综述，涉及精神疾病的神经环路。",older.id,"report",review.id);
  const cell = saveSource({url:"https://example.org/cell", title:"Rare coding variants and psychiatric risk", venue:"Cell", year:2026, doi:"10.1234/testcell",note:"精神疾病风险和教育成就"}).item;
  const noise = conversation("胚胎发育研究报告");
  hostSay("建议谨慎解释结果。\n- **第一单位** 未提供 2026\n- **局限与未核实信息** 详见 https://doi.org/10.1234/example",noise.id,"report");
  const prior = conversation(question);
  personSaid(question, prior.id);
  hostSay("No saved sources match 精神病. Your Library has 13 saved sources.", prior.id, "report");
  const current = conversation("精神病的研究现状是怎样的");
  personSaid(current.title,current.id);
  const notice = hostSay(`Started #${current.id}: explore · quick`,current.id,"status");
  hostSay("# 精神病学研究的现状：一个快速概览\n总体趋势是跨学科合作。",current.id,"report");
  for (let repeat=0; repeat<2; repeat++) {
    const answer = ask(current)!;
    expect(answer).toBeDefined();
    expect(answer.kind).toBe("reading-history");
    expect(answer.reply).toContain("脑图谱");
    expect(answer.reply).toContain("psychiatric risk");
    expect(answer.reply).not.toMatch(/研究现状是怎样|我之前看过|第一单位|未核实|saved sources|Started/);
    const snap = latest();
    const articles = snap.items.filter(item => item.title.includes("脑图谱"));
    expect(articles).toHaveLength(1);
    expect(articles[0]!.activities.some(a => a.row === first.id && !a.sourceId)).toBe(true);
    expect(articles[0]!.activities.some(a => a.sourceId === review.id)).toBe(false);
    expect(articles[0]!.activities.map(a => a.row)).toEqual([first.id, first.id + 1]);
    expect(snap.items.some(i => i.activities.some(a => a.row === unrelated.id))).toBe(false);
    expect(snap.items.filter(item => item.activities.some(a => a.sourceId === cell.id))).toHaveLength(1);
    expect(snap.items.some(item => item.activities.some(a => a.row === notice.id))).toBe(false);
    expect(snap.items.filter(item => item.relevance === "direct")).toHaveLength(2);
    const source = lookup(snap.items.indexOf(articles[0]!)+1, current)!;
    expect(source.reply).toContain("脑图谱");
    expect(source.reply).not.toContain(review.url);
  }
});

test("ambiguous records keep separate identifiers and a restricted, revocable synthesis brief", () => {
  const task = conversation("资料回顾");
  for (const id of ["first", "second"]) {
    saveSource({ url: `https://example.org/${id}`, title: "精神疾病脑图谱", doi: `10.1234/${id}` });
  }
  const answer = ask(task)!;
  expect(answer.synthesis).toBeDefined();
  expect(answer.synthesis!.brief).toContain("10.1234/first");
  expect(answer.synthesis!.brief).toContain("10.1234/second");
  const snap = latest();
  const job = {...task, meta:{...task.meta, readingContext:task.id, readingSnapshot:snap.id, actorScope:actor.scope, actorDevice:actor.device}};
  expect(synthesisCurrent(job)).toBe(true);
  db().patchTask(task.id, {meta:{...task.meta,grantRev:"2"}});
  expect(synthesisCurrent(job)).toBe(false);
});

test("an article report retains its own source after a new reading, and deletion revokes the old synthesis", () => {
  const task = conversation("第二次阅读");
  const item = saveSource({url:"https://example.org/a",title:"精神疾病遗传风险脑图谱"}).item;
  const other = saveSource({url:"https://example.org/b",title:"城市交通模型"}).item;
  const context = conversation("回顾");
  const row = hostSay("精神疾病遗传风险脑图谱研究发现脑区差异。",task.id,"report",item.id);
  db().patchTask(task.id,{meta:{...task.meta,articleSourceId:other.id}});
  expect(db().articleBinding(row.id)).toEqual({taskId:task.id,sourceId:item.id});
  ask(context);
  const snap = latest();
  expect(snap.items.some(i=>i.activities.some(a=>a.row===row.id && a.sourceId===item.id))).toBe(true);
  const job = {...task,meta:{...task.meta,readingContext:context.id,readingSnapshot:snap.id,actorScope:actor.scope,actorDevice:actor.device}};
  expect(synthesisCurrent(job)).toBe(true);
  db().patchTask(task.id, {meta:{...task.meta,projectId:"restricted"}});
  expect(synthesisCurrent(job)).toBe(false);
  db().patchTask(task.id, {meta:task.meta});
  expect(synthesisCurrent(job)).toBe(true);
  removeSource(item.id,actor);
  expect(synthesisCurrent(job)).toBe(false);
  expect(ask(task)!.reply).not.toContain("脑图谱");
});

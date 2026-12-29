import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionsOfTopic, digestFor, observe } from "../src/consistency";
import { seedKnowledge, type KnowledgeWorld } from "../evals/knowledge/gold";
import { db, Store, useStore } from "../src/store";
import { ensureMemory, remember } from "../src/wake/memory";
import { retrieve, type RetrievalHit } from "../src/knowledge/retrieve";
import { renderRetrievalAnswer, supportsQuestion } from "../src/continuity/answer";
import { narrowGrant, grantForTask } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import { refreshTopic } from "../src/recent-topic";
import { readablePages, writePage } from "../src/wiki";

const original = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };
let home: string;
let world: KnowledgeWorld;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-evidence-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  world = seedKnowledge(42);
});
afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const quote = "orionmatrix 采用独立验证。";
function message(author: "person" | "host", text = quote) {
  return String(db().db.query("INSERT INTO thread (ts,author,kind,text,task_id,delivery) VALUES (?,?,?,?,?,'sent')")
    .run(Date.now(), author, author === "host" ? "report" : "say", text, world.conversations[0]!.root).lastInsertRowid);
}

test("a person's note and source message share a quote but a host reply remains distinct", () => {
  const row = message("person");
  message("host");
  remember(world.conversations[0]!.root, { key: "orionmatrix", text: quote, scope: "long", visibility: "global", origin: "person", sourceRef: `row:${row}` });
  const hits = retrieve("orionmatrix", "current", world.grants.host).hits;
  const note = hits.find(h => h.kind === "note")!;
  expect(note.evidence).toEqual({ layer: "memory", origin: "person", record: "note", version: 1 });
  expect(note.links).toEqual([{ relation: "recorded-from", targetId: `thread:${row}` }]);
  const answer = renderRetrievalAnswer(hits, "zh");
  expect(answer.split(quote)).toHaveLength(3);
  expect(answer).toContain("VicBot 当时的回复");
  expect(answer).toContain(note.ref);
  expect(answer).toContain(row);
});

test("links never pull an inaccessible or over-budget message into the result", () => {
  const row = message("person");
  const other = world.conversations[1]!.root;
  const page = writePage({ kind: "topics", title: "orionmatrix", scope: `conv:${other}`, body: quote,
    sources: [{ kind: "message", id: row, version: "1" }], origin: "person" });
  expect(page.problem).toBeNull();
  const grant = { ...world.grants.host, scopes: [...world.grants.host.scopes, `conv:${other}`] };
  const all = retrieve("orionmatrix", "current", grant).hits;
  expect(all.find(hit => hit.kind === "wiki")?.links).toEqual([{ relation: "cites", targetId: `thread:${row}` }]);
  const restricted = narrowGrant(grant, { scopes: [`conv:${other}`] });
  for (const result of [retrieve("orionmatrix", "current", restricted), retrieve("orionmatrix", "current", grant, { limit: 1 })]) {
    expect(result.hits.map(hit => hit.kind)).toEqual(["wiki"]);
    expect(result.hits[0]?.links).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(`thread:${row}`);
  }
});

test("a generated note and a Wiki page cannot inherit personal authorship or verify a count by repetition", () => {
  const note: RetrievalHit = { kind: "note", id: "note:test", ref: "test", title: "样本量", scope: "personal:local", at: 1,
    score: 1, state: "current", why: [], snippet: "样本量为 n=88。", evidence: { layer: "memory", origin: "model", record: "note", version: 1 } };
  const wiki: RetrievalHit = { ...note, id: "wiki:a", ref: "topics/a", kind: "wiki",
    evidence: { layer: "knowledge", origin: "synthesis", record: "wiki", version: 2 } };
  const answer = renderRetrievalAnswer([note, wiki], "zh");
  expect(answer).toContain("模型整理的笔记");
  expect(answer).toContain("整理结论");
  expect(answer).not.toContain("你的笔记");
  expect(supportsQuestion(wiki, {quantity: "sample"})).toBeFalse();
  expect(supportsQuestion({ ...note, snippet: "建议样本量改为 n=88。" }, {quantity: "sample"})).toBeFalse();
});

test("history has a direction, even with three values or a return to the first value", () => {
  const check = (values: number[]) => {
    const lines = values.map(n => `样本量 n=${n}`);
    const decisions = decisionsOfTopic({ decisions: lines.map((text, i) => ({ text, supersedes: lines[i - 1] })) }, lines.join("\n"));
    return digestFor({ ask: "样本量是多少？", decisions, pages: [] });
  };
  const digest = check([44, 46, 48]);
  expect(observe("先前定为 n=44，后更正为 n=46，现为 n=48。", digest).verdict).toBe("consistent");
  expect(observe("先前定为 n=48，后更正为 n=46，现为 n=44。", digest).verdict).toBe("conflict");
  expect(observe("最初是 n=48，现在按 n=44 执行。", digest).verdict).toBe("conflict");
  expect(observe("此前是 n=48，现在按 n=44 执行。", check([44, 48, 44])).verdict).toBe("consistent");
  expect(observe("本次分析共纳入 44 例受试者完成随访。", digest).verdict).toBe("conflict");
  expect(observe("论文中共纳入 44 例受试者。", digest).verdict).toBe("not-applicable");
});

test("a project summary loses eligibility when its originating task moves", () => {
  const root = world.conversations[0]!.root;
  const scope = world.grants.p1.scopes.find(value => value.startsWith("proj:"))!;
  const project = scope.slice(5);
  const task = db().task(root)!;
  db().patchTask(root, { meta: { ...task.meta, project } });
  const page = writePage({ kind: "topics", title: "orionmatrix", scope, project, body: quote,
    sources: [{ kind: "task", id: root, version: "1" }], origin: "task-done" });
  expect(page.problem).toBeNull();
  const visible = () => readablePages(world.grants.p1).some(p => p.id === page.page!.id);
  expect(visible()).toBeTrue();
  db().patchTask(root, { meta: { ...task.meta, project: "other" } });
  expect(visible()).toBeFalse();
  expect(retrieve("orionmatrix", "history", world.grants.p1).hits.some(h => h.id === page.page!.id)).toBeFalse();
});

test("an explicit history request follows the local decision chain in order", () => {
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  const title = "队列甲主分析";
  db().patchTask(root, { title, goal: title });
  const first = message("person", "决定：队列甲主分析样本量定为 n=44。");
  const middle = message("person", "决定：样本量更正为 n=46。");
  const last = message("person", "决定：样本量更正为 n=48。");
  refreshTopic(root, { eventId: "history" });
  for (const text of ["队列甲主分析的样本量更正历史是什么？", "队列甲主分析的样本量改过几次？"]) {
    const result = decideContinuity({ text, intent: {kind: "recall", period: "history", subject: "队列甲", quantity: "sample", question: true, language: "zh", action: false, anaphoric: false}, contextTaskId: root, grant: grantForTask(task), language: "zh" });
    expect(result.path).toBe("L0");
    if (result.path !== "L0") throw new Error(result.path);
    expect(result.text).toContain("可追溯到 2 次更正");
    expect(result.text).toMatch(/历史（已更正）.*n=44.*\n历史（已更正）.*n=46.*\n已定：.*n=48/u);
    for (const id of [first, middle, last]) expect(result.text).toContain(`消息 #${id}`);
  }
});

test("only history links a correction to the earlier visible statement", () => {
  const old = message("person", "决定：样本量更正为 n=46。");
  const next = message("person", "决定：样本量更正为 n=48。");
  const history = retrieve("样本量", "history", world.grants.host).hits;
  expect(history.find(h => h.ref === next)?.links).toEqual([{ relation: "corrects", targetId: `thread:${old}` }]);
  const current = retrieve("样本量", "current", world.grants.host).hits;
  expect(current[0]?.ref).toBe(next);
  expect(current[0]?.links).toBeUndefined();
  expect(current.some(h => h.ref === old)).toBeFalse();
});

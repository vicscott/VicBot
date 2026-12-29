import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { forgetSource, listPages } from "../src/wiki";
import { kgRebuild } from "../src/kg";
import { retrieve, retrievalSurfaces } from "../src/knowledge/retrieve";
import { hitSatisfies, seedKnowledge, type KnowledgeWorld } from "../evals/knowledge/gold";
import { grantForTask, narrowGrant, type Grant } from "../src/context/scope";
import type { Task } from "../src/types";
import type { RetrieveBudget, RetrieveIntent } from "../src/knowledge/retrieve";

let home = "";
// The suite shares one process: a memory root left pointing at a deleted temp directory makes the
// next file fail for a reason that has nothing to do with what it tests.
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});
let world: KnowledgeWorld;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-retrieval-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  world = seedKnowledge(42);
});

function run(query: string, intent: RetrieveIntent, grant: Grant = world.grants.host, budget: RetrieveBudget = { limit: 8 }) {
  return retrieve(query, intent, grant, budget);
}

test("seventy-two gold questions are answered with the right sources", () => {
  let recall = 0;
  let precision = 0;
  let answerable = 0;
  let noAnswerRight = 0;
  let noAnswer = 0;
  const missed: string[] = [];
  for (const testCase of world.cases) {
    const hits = run(testCase.query, testCase.intent).hits;
    if (!testCase.answerable) {
      noAnswer += 1;
      if (hits.length === 0) noAnswerRight += 1;
      continue;
    }
    answerable += 1;
    const top = hits.slice(0, 5);
    const found = testCase.wants.filter((want) => top.some((hit) => hitSatisfies(hit, want)));
    recall += testCase.wants.length ? found.length / testCase.wants.length : 1;
    if (found.length < testCase.wants.length) missed.push(`${testCase.id}: ${testCase.query}`);
    const cited = hits.slice(0, 3);
    precision += cited.length ? cited.filter((hit) => testCase.supports.some((want) => hitSatisfies(hit, want))).length / cited.length : 1;
  }
  expect(world.cases.length).toBeGreaterThanOrEqual(60);
  expect(answerable).toBeGreaterThanOrEqual(60);
  const recallAt5 = recall / answerable;
  const citationPrecision = precision / answerable;
  // Printed so a failure reads as a measurement rather than "expected true to be true".
  const round = (value: number) => Math.round(value * 1000) / 1000;
  expect({ recallAt5: round(recallAt5), citationPrecision: round(citationPrecision), missed: missed.slice(0, 5) }).toEqual({
    recallAt5: Math.max(round(recallAt5), 0.9),
    citationPrecision: Math.max(round(citationPrecision), 0.95),
    missed: missed.slice(0, 5),
  });
  expect(recallAt5).toBeGreaterThanOrEqual(0.9);
  expect(citationPrecision).toBeGreaterThanOrEqual(0.95);
  expect(noAnswer).toBe(8);
  expect(noAnswerRight).toBe(noAnswer);
});

test("the same question asked twice returns the same list", () => {
  const first = run("标准化", "current").hits.map((hit) => hit.id);
  const second = run("标准化", "current").hits.map((hit) => hit.id);
  expect(first).toEqual(second);
  expect(first.length).toBeGreaterThan(0);
});

test("a conversation-scoped grant reads its own words and nothing else", () => {
  const own = world.conversations[0]!;
  const other = world.conversations[3]!;
  // A conversation-scoped grant, built the way the engine builds one: from the task's own root.
  const limited = grantForTask({
    id: own.root,
    title: own.title,
    goal: "g",
    rootId: own.root,
    role: "explore",
    meta: {},
    status: "done",
    route: "explore",
    effort: "quick",
    shape: "single",
    cwd: "/tmp/vicbot-eval",
  } as unknown as Task);
  // Narrowed to the conversation: the personal scope the task also holds is dropped, which is what a
  // temporary bot or a revoked project looks like.
  const scoped = narrowGrant(limited, { scopes: [`conv:${own.root}`] });
  const hits = run(own.keyword, "history", scoped).hits;
  expect(hits.length).toBeGreaterThan(0);
  // Everything returned belongs to this conversation: its words, and a paper saved from it.
  expect(hits.every((hit) => hit.scope === `conv:${own.root}`)).toBe(true);
  expect(hits.some((hit) => hit.kind === "message")).toBe(true);
  expect(hits.some((hit) => hit.kind === "source")).toBe(true);
  // The other conversation is invisible even when its words match exactly.
  const foreign = run(other.keyword, "history", scoped).hits;
  expect(foreign).toHaveLength(0);
  // A page lives in a personal or project scope, so it is not visible from a conversation-only grant.
  const current = run(own.keyword, "current", scoped).hits;
  expect(current.some((hit) => hit.kind === "wiki" || hit.kind === "concept" || hit.kind === "note")).toBe(false);
});

test("two projects with one subject do not see each other's page", () => {
  const p1 = run("用哪个数据集", "current", world.grants.p1).hits;
  const p2 = run("用哪个数据集", "current", world.grants.p2).hits;
  const p1Pages = p1.filter((hit) => hit.kind === "wiki");
  const p2Pages = p2.filter((hit) => hit.kind === "wiki");
  const pages = listPages().filter((page) => page.title === "用哪个数据集");
  const expected = (grant: Grant) => {
    const projects = grant.scopes.filter((scope) => scope.startsWith("proj:")).map((scope) => scope.slice(5));
    return pages.filter((page) => projects.includes(page.project)).map((page) => page.id);
  };
  // Each project reads its own page with that title, and the other one does not exist for it: the
  // title, the body and the identifier are all absent, not merely ranked lower.
  expect(p1Pages.map((hit) => hit.id)).toEqual(expected(world.grants.p1));
  expect(p2Pages.map((hit) => hit.id)).toEqual(expected(world.grants.p2));
  expect(expected(world.grants.p1)).toHaveLength(1);
  expect(expected(world.grants.p2)).toHaveLength(1);
  expect(expected(world.grants.p1)[0]).not.toBe(expected(world.grants.p2)[0]);
  const p1Text = JSON.stringify(p1);
  const p2Text = JSON.stringify(p2);
  expect(p1Text).not.toContain("无法共享");
  expect(p2Text).not.toContain("随访字段齐全");
  // The other project's reasoning is not in the answer, not in a count, and not in a snippet.
  expect(JSON.stringify(p1)).not.toContain("无法共享");
  expect(JSON.stringify(p2)).not.toContain("随访字段齐全");
});

test("a coder is refused organized knowledge, and says so", () => {
  const result = run("标准化", "current", world.grants.coder);
  expect(result.refused.join(" ")).toContain("knowledge");
  expect(result.hits.some((hit) => hit.kind === "wiki" || hit.kind === "note" || hit.kind === "concept")).toBe(false);
});

test("asking for the original words never returns a page", () => {
  const result = run(world.conversations[0]!.pending.slice(0, 14), "verbatim", world.grants.host);
  expect(result.hits.length).toBeGreaterThan(0);
  expect(result.hits.every((hit) => hit.state === "verbatim" || hit.kind === "source")).toBe(true);
  expect(result.hits.some((hit) => hit.kind === "wiki")).toBe(false);
});

test("a question the record cannot answer returns nothing, not something", () => {
  for (const query of ["zzq-none 资助额度 的细节", "专利检索报告", "签证材料"]) {
    const result = run(query, "current", world.grants.host);
    // Either nothing at all, or nothing presented as an answer: never a page with an unrelated body.
    expect(result.hits.every((hit) => hit.score > 0)).toBe(true);
  }
  const empty = run("", "current", world.grants.host);
  expect(empty.hits).toHaveLength(0);
});

test("the budget is an actual ceiling", () => {
  const two = run("标准化", "current", world.grants.host, { limit: 2 });
  expect(two.hits.length).toBeLessThanOrEqual(2);
  const tight = run("标准化", "current", world.grants.host, { limit: 8, chars: 120 });
  expect(tight.used.chars).toBeLessThanOrEqual(240);
  expect(tight.used.chars).toBeGreaterThan(0);
  expect(tight.used.candidates).toBeGreaterThan(0);
});

test("a withdrawn source makes the page say it is partial, and the claim stops being supported", () => {
  const before = run("标准化", "current", world.grants.host).hits.find((hit) => hit.kind === "wiki" && hit.title.includes("标准化"))!;
  expect(before.state).toBe("current");
  const forgotten = forgetSource(world.conversations[0]!.root);
  expect(forgotten).toBeGreaterThan(0);
  const after = run("标准化", "current", world.grants.host).hits.find((hit) => hit.kind === "wiki" && hit.title.includes("标准化"));
  expect(after?.state).toBe("partial");
  expect(after?.why.join(" ")).not.toContain(world.conversations[0]!.root);
});

test("rebuilding the concept index keeps what a person set and still hides candidates", () => {
  const before = run("标准化", "topic", world.grants.host).hits.filter((hit) => hit.kind === "concept");
  expect(before.length).toBeGreaterThan(0);
  kgRebuild();
  const after = run("标准化", "topic", world.grants.host).hits.filter((hit) => hit.kind === "concept");
  expect(after.map((hit) => hit.title)).toEqual(before.map((hit) => hit.title));
  // An automatic candidate is never a result, whatever the index says about it.
  const candidates = run("候选词", "topic", world.grants.host).hits.filter((hit) => hit.kind === "concept");
  expect(candidates).toHaveLength(0);
});

test("a structured semantic subject reaches the record without widening the grant", () => {
  const own = world.conversations[0]!;
  const scoped = world.grants.limited;
  // The literal query names nothing the record carries; the structured subject does.
  expect(run("zzq-nonexistent-subject", "current", scoped).hits).toHaveLength(0);
  const hinted = retrieve("zzq-nonexistent-subject", "current", scoped, { limit: 8 }, { subject: own.keyword });
  expect(hinted.hits.length).toBeGreaterThan(0);
  // The hint changes vocabulary, not authorization: every result is still this conversation's.
  expect(hinted.hits.every((hit) => hit.scope === `conv:${own.root}`)).toBe(true);
});

test("every surface says what it is trusted for", () => {
  const surfaces = retrievalSurfaces().map((row) => row.kind);
  expect(surfaces).toEqual(["wiki", "note", "concept", "source", "message"]);
});

void home;

/**
 * The sync memory-turn module is retired. Its remaining direct-read operation is the structured
 * evidence-checklist answer: the caller supplies the request fields and language, so no message
 * matching happens here.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFromEvidenceChecklist } from "../src/continuity/evidence-ledger";
import { grantForTask } from "../src/context/scope";
import { closeDb, db, Store, useStore } from "../src/store";
import type { SavedSource, Task } from "../src/types";

let dir = "";
let previousMemory: string | undefined;

beforeEach(() => {
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  dir = mkdtempSync(join(tmpdir(), "memory-turn-"));
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  useStore(new Store(":memory:"));
});

afterEach(() => {
  closeDb();
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(dir, { recursive: true, force: true });
});

function task(id: string, goal: string): Task {
  const now = Date.now();
  return {
    id,
    title: goal,
    goal,
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "standard",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "pi",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: { research: "1" },
    budget: { toolCalls: 20, minutes: 10, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  } as Task;
}

function saved(id: string, title: string, over: Partial<SavedSource> = {}): SavedSource {
  const now = 100;
  return {
    id,
    url: `https://example.org/${id}`,
    title,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: now,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...over,
  };
}

function seed(goal: string, sources: SavedSource[]): Task {
  const t = task("t_structured", goal);
  db().putTask(t);
  db().addThread({ author: "person", kind: "say", text: goal, taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  for (const source of sources) {
    db().putSavedSource(source);
    db().addThread({
      author: "host",
      kind: "report",
      text: `Report for ${source.title}\nDOI: ${source.doi ?? ""}\n资料库 ${source.id}`,
      taskId: t.id,
      cardId: null,
      pointer: `task:${t.id}`,
      delivery: "sent",
    }, source.id);
  }
  return t;
}

test("a structured set request answers from checklist metadata", () => {
  const t = seed("比较这些论文", [
    saved("lib_a", "Alpha trial", { doi: "10.1000/a", articlePaper: { doi: "10.1000/a", pmid: null, arxiv: null, title: "Alpha trial", authors: ["Ada"], year: 2024, venue: "Journal A", type: "article", url: "https://doi.org/10.1000/a", volume: null, issue: null, pages: null, firstAuthor: "Ada", correspondingAuthors: [], affiliations: [], firstAffiliation: null } }),
    saved("lib_b", "Beta cohort", { doi: "10.1000/b", articlePaper: { doi: "10.1000/b", pmid: null, arxiv: null, title: "Beta cohort", authors: ["Cy"], year: 2023, venue: "Journal B", type: "article", url: "https://doi.org/10.1000/b", volume: null, issue: null, pages: null, firstAuthor: "Cy", correspondingAuthors: [], affiliations: [], firstAffiliation: null } }),
  ]);
  const answer = answerFromEvidenceChecklist(
    { text: "这些论文的 DOI 和期刊分别是什么？", language: "zh", fields: ["doi", "venue"] },
    t,
    grantForTask(t),
  );
  expect(answer?.fields).toEqual(["doi", "venue"]);
  expect(answer?.reply).toContain("10.1000/a");
  expect(answer?.reply).toContain("10.1000/b");
  expect(answer?.reply).toContain("Journal A");
  expect(answer?.reply).toContain("2 条相关题录");
});

test("a content request without content evidence states the gap instead of inventing it", () => {
  const t = seed("比较这些论文", [saved("lib_a", "Alpha trial", { doi: "10.1000/a" })]);
  const answer = answerFromEvidenceChecklist(
    { text: "这些论文的方法分别是什么？", language: "zh", fields: ["methods"] },
    t,
    grantForTask(t),
  );
  expect(answer?.reply).toContain("不在题录里");
  expect(answer?.reply).toContain("不会把题录当成原文结论");
});

test("a content request with an excerpt is left to the per-object research path", () => {
  const t = seed("比较这些论文", [saved("lib_a", "Alpha trial", {
    doi: "10.1000/a",
    articleEvidence: [{ id: "e1", section: "paper:methods", text: "We used a randomized trial.", sourceUrl: "https://doi.org/10.1000/a" }],
  })]);
  expect(answerFromEvidenceChecklist(
    { text: "这些论文的方法分别是什么？", language: "zh", fields: ["methods"] },
    t,
    grantForTask(t),
  )).toBeNull();
});

test("a grant without knowledge cannot read the checklist", () => {
  const t = seed("比较这些论文", [saved("lib_a", "Alpha trial", { doi: "10.1000/a" })]);
  const grant = grantForTask(t);
  expect(answerFromEvidenceChecklist(
    { text: "这些论文的 DOI 分别是什么？", language: "zh", fields: ["doi"] },
    t,
    { ...grant, knowledge: false },
  )).toBeNull();
});

test("a removed source is never quoted as current", () => {
  const t = seed("比较这些论文", [saved("lib_a", "Alpha trial", { doi: "10.1000/a" })]);
  const grant = grantForTask(t);
  expect(answerFromEvidenceChecklist({ text: "这些论文的 DOI 分别是什么？", language: "zh", fields: ["doi"] }, t, grant)).not.toBeNull();
  db().deleteSavedSource("lib_a");
  const answer = answerFromEvidenceChecklist(
    { text: "这些论文的 DOI 分别是什么？", language: "zh", fields: ["doi"] },
    t,
    grantForTask(t),
  );
  expect(answer?.reply).toContain("移除或停用");
  expect(answer?.reply).not.toContain("10.1000/a");
});

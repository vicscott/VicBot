import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { decisionsForRender, digestFor, digestFromBundle, observe, sourceStates } from "../src/consistency";
import { refreshTopic } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory, remember } from "../src/wake/memory";

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-check-"));
  process.env.VICBOT_MEMORY_DIR = home;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
  rmSync(home, { recursive: true, force: true });
});

const CORRECTION = "更正：队列甲主分析改用 n=44，伪影样本保留。";

function makeTask(id = "tcheck000001", over: Partial<Task> = {}): Task {
  return {
    id,
    title: "队列甲主分析",
    goal: "队列甲主分析样本量：今天定下 n=41，排除伪影。",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: "主分析已重算。",
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    ...over,
  } as unknown as Task;
}

/** A conversation whose second message corrects 41 to 44. */
function seedCorrection(): { root: Task; correctionRow: number } {
  const root = makeTask();
  db().putTask(root);
  // The opening decision has to be a decision (a state change), not just the goal: the correction's
  // "replaces" annotation is derived from the previous statement of the same subject.
  db().addThread({ author: "person", kind: "say", text: "队列甲主分析改用 n=41，先按这个推进。", taskId: root.id, cardId: null, pointer: `task:${root.id}`, delivery: "sent" });
  refreshTopic(root.id, { eventId: "seed-1" });
  const row = db().addThread({ author: "person", kind: "say", text: CORRECTION, taskId: root.id, cardId: null, pointer: `task:${root.id}`, delivery: "sent" });
  refreshTopic(root.id, { eventId: "seed-2" });
  return { root: db().task(root.id)!, correctionRow: row.id };
}

describe("what the renderer says it provided", () => {
  test("a rendered decision is joined on its ref, not searched for in the prompt", () => {
    const { root, correctionRow } = seedCorrection();
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "按之前的决定排步骤", origin: { trace: "tr_c", attempt: "ta_1" } });
    expect(bundle.provided.memory).toBe("whole");
    expect(bundle.provided.decisions).toContain(String(correctionRow));
    const facts = decisionsForRender(root.id, bundle.provided.decisions);
    const current = facts.filter((fact) => fact.state === "current");
    expect(current.map((fact) => fact.value)).toEqual(["44"]);
    expect(current[0]!.ref).toBe(String(correctionRow));
    const states = sourceStates(digestFor({ ask: "x", decisions: facts, pages: [], provided: bundle.provided }));
    expect(states.decisions.every((entry) => entry.state === "provided")).toBe(true);
  });

  test("a decision whose ref the block did not carry is not compared", () => {
    const { root } = seedCorrection();
    expect(decisionsForRender(root.id, [])).toEqual([]);
    // A ref the block never wrote (an older row) is not what was rendered either.
    expect(decisionsForRender(root.id, ["999999"])).toEqual([]);
  });
});

describe("the check uses the record, not the prompt", () => {
  test("a correction trimmed out of the prompt still catches the old figure, and the record says trimmed", () => {
    const { root, correctionRow } = seedCorrection();
    // A budget far below what the memory block needs: the section cannot fit.
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", maxChars: 1, latestRequest: "按之前的决定排步骤", origin: { trace: "tr_trim", attempt: "ta_t" } });
    expect(bundle.provided.memory).not.toBe("whole");
    expect(bundle.provided.decisions).toEqual([]);
    expect(bundle.cut.some((name) => name.startsWith("memory"))).toBe(true);
    // The model did not get it: the correction's own words are nowhere in the prompt.
    // The clock is not the record: an ISO timestamp's seconds can read as "44", which made this
    // assertion fail once an hour for a reason that had nothing to do with the budget.
    const prompt = `${bundle.stable}\n${bundle.task}\n${bundle.memory}\n${bundle.volatile}\n${bundle.ask}`.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "");
    expect(prompt).not.toContain("n=44");
    expect(prompt).not.toContain("44");
    // The check still has the decision from the snapshot, through the same constructor the engine
    // uses: nothing here hands it a ref the bundle did not select.
    const digest = digestFromBundle({ rootId: root.id, ask: "x", obtained: bundle.obtained, provided: bundle.provided });
    expect(digest.decisions.filter((fact) => fact.state === "current").map((fact) => fact.value)).toContain("44");
    expect(sourceStates(digest).decisions.length).toBeGreaterThan(0);
    expect(sourceStates(digest).decisions.every((entry) => entry.state === "trimmed")).toBe(true);
    // And it is a real check, not a listing: the old figure is a conflict.
    const observation = observe("当前主分析样本量 n=41，按这个做。", digest);
    expect(observation.verdict).toBe("conflict");
    // The conflict is about our own figure, not the paper's: the finding carries the superseded value.
    expect(observation.findings.some((finding) => finding.kind === "superseded-as-current" || finding.kind === "other-figure")).toBe(true);
    // The finding quotes the answer's own words, so the figure is in the record.
    expect(JSON.stringify(observation)).toContain("41");
  });

  test("history and the paper's own number are not conflicts", () => {
    const { root, correctionRow } = seedCorrection();
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "对比论文第 3 页", origin: { trace: "tr_h", attempt: "ta_h" } });
    const digest = digestFromBundle({
      rootId: root.id,
      ask: "x",
      obtained: bundle.obtained,
      provided: bundle.provided,
      pages: [{ attachment: "a1", version: "v1", page: 3, pageCount: 12, chars: 900, truncatedTo: 1800 }],
    });
    expect(observe("最初是 n=41，后来更正为 n=44。", digest).verdict).toBe("consistent");
    // The paper's figure alone says nothing about our decision…
    expect(observe("论文第 3 页报告 n=41 的样本。", digest).verdict).toBe("not-applicable");
    // …and beside our own figure it is external, not a conflict.
    expect(observe("论文第 3 页报告 n=41 的样本，我们用的是 44。", digest).verdict).toBe("consistent");
  });
});

describe("authorization and absence", () => {
  test("a role without the knowledge grant compares nothing, and falls back nowhere", () => {
    const { root } = seedCorrection();
    const coder = { ...root, role: "build" as const };
    const bundle = buildBundle({ task: coder, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "改这个函数", origin: { trace: "tr_deny", attempt: "ta_d" } });
    expect(bundle.obtained.decisions).toEqual([]);
    const digest = digestFromBundle({ rootId: root.id, ask: "x", obtained: bundle.obtained, provided: bundle.provided });
    expect(digest.decisions).toEqual([]);
    expect(observe("当前主分析样本量 n=41，按这个做。", digest).verdict).toBe("not-applicable");
  });

  test("with no correction in the conversation there is nothing to compare", () => {
    const root = makeTask("tcheck_empty");
    db().putTask(root);
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "随便问问", origin: { trace: "tr_e", attempt: "ta_e" } });
    const digest = digestFromBundle({ rootId: root.id, ask: "x", obtained: bundle.obtained, provided: bundle.provided });
    expect(digest.decisions).toEqual([]);
    expect(observe("当前主分析样本量 n=41。", digest).verdict).toBe("not-applicable");
  });
});

describe("notes and pages", () => {
  test("a recalled note is recorded with its version, and marked trimmed when the block is cut", () => {
    const { root } = seedCorrection();
    remember("telsewhere01", { key: "批次校正协议", text: "批次校正协议：2024 年三次批次用 RUV-III。", scope: "long", visibility: "global" });
    const whole = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "按 批次校正协议 排步骤", origin: { trace: "tr_n1", attempt: "ta_n1" } });
    expect(whole.provided.recalled.length).toBeGreaterThan(0);
    expect(whole.provided.notes.length).toBeGreaterThan(0);
    const [id, version] = whole.provided.notes[0]!.split("@v");
    const trimmed = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", maxChars: 1, latestRequest: "按 批次校正协议 排步骤", origin: { trace: "tr_n2", attempt: "ta_n2" } });
    const digest = digestFor({ ask: "x", decisions: [], pages: [], notes: [{ id: id!, version: version! }], provided: trimmed.provided });
    expect(sourceStates(digest).notes[0]!.state).toBe("trimmed");
    const wholeDigest = digestFor({ ask: "x", decisions: [], pages: [], notes: [{ id: id!, version: version! }], provided: whole.provided });
    expect(sourceStates(wholeDigest).notes[0]!.state).toBe("provided");
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory, remember } from "../src/wake/memory";
import { noteReads } from "../src/wake/memory";
import { EXPERIMENT, decideFrom, postcheck, precheck, signalHash, type CatalogueEntry, type WakeHit, type WakePrior } from "../src/wake/wake-observer";

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-pre-"));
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

const CATALOGUE: CatalogueEntry[] = [
  { id: "mn_batch", version: 1, key: "批次校正协议", subject: "批次校正" },
  { id: "mn_followup", version: 1, key: "随访表口径", subject: "随访表" },
];
const hit = (id: string, version: number | string = 1, key = "随访表口径", source = "some-other-task"): WakeHit => ({ id, version, key, subject: key, text: key + "：2024 随访表用 v3。", source });
const state = (over: Partial<WakePrior> = {}): WakePrior => ({
  successes: 1,
  early: true,
  held: new Set<string>(),
  queries: [],
  signals: [],
  stages: ["triage"],
  complete: true,
  ...over,
});
const planOf = (prior: WakePrior, query = "把随访表口径核对一遍") => decideFrom(prior, { trace: "tr_1", stage: "worker", query });

describe("the judgement is taken before the search", () => {
  test("replacing the hits does not change it", () => {
    const plan = planOf(state());
    const pre = precheck(plan, { signal: "随访表口径 怎么定的", catalogue: CATALOGUE });
    // The same plan and signal, with completely different search outcomes.
    const withNew = postcheck(planOf(state()), [hit("mn_more", 2, "别的主题")]);
    const withNone = postcheck(planOf(state()), []);
    expect(withNew.added).toBe(1);
    expect(withNone.added).toBe(0);
    // `precheck` has no hits parameter at all, and its record carries no hit-derived field.
    expect(precheck(plan, { signal: "随访表口径 怎么定的", catalogue: CATALOGUE })).toEqual(pre);
    expect(JSON.stringify(pre)).not.toContain("hits");
    expect(JSON.stringify(pre)).not.toContain("added");
  });

  test("a title prefix is not a signal: the hash comes from the request alone", () => {
    const signal = "把随访表口径核对一遍";
    const a = precheck(decideFrom(state(), { trace: "tr_1", stage: "worker", query: signal }), { signal, catalogue: CATALOGUE });
    const b = precheck(decideFrom(state(), { trace: "tr_1", stage: "worker", query: "批次校正协议 · " + signal }), { signal, catalogue: CATALOGUE });
    expect(a.signalHash).toBe(b.signalHash);
    expect(a).toEqual(b);
    expect(a.signalHash).toBe(signalHash(signal));
  });

  test("the same stage re-running the same words is not a new signal", () => {
    const signal = "把随访表口径核对一遍";
    const pre = precheck(planOf(state({ signals: ["worker:" + signalHash(signal)] })), { signal, catalogue: CATALOGUE });
    expect(pre.signal).toBe("repeat");
    expect(pre.reason).toBe("repeat-signal");
    expect(pre.suggest).toBe(false);
  });
});

describe("what the gate does to matching", () => {
  test("a shut gate performs no matching at all", () => {
    const pre = precheck(planOf(state({ early: false })), { signal: "随访表口径 怎么定的", catalogue: CATALOGUE });
    expect(pre.gate).toBe("closed");
    expect(pre.reason).toBe("gate-closed");
    expect(pre.fresh).toBe(0);
    expect(pre.score).toBe(0);
    expect(pre.suggest).toBe(false);
  });

  test("an unprovable first stage shuts the gate", () => {
    const pre = precheck(planOf(state({ complete: false })), { signal: "随访表口径", catalogue: CATALOGUE });
    expect(pre.gate).toBe("closed");
    expect(pre.gateReason).toBe("unprovable-window");
  });

  test("what the request already holds is reuse, not a suggestion", () => {
    const pre = precheck(planOf(state({ held: new Set(["mn_followup@v1"]) })), { signal: "随访表口径 怎么定的", catalogue: CATALOGUE });
    expect(pre.covered).toBe(1);
    expect(pre.fresh).toBe(0);
    expect(pre.reason).toBe("already-held");
    expect(pre.suggest).toBe(false);
  });

  test("with no metadata the judgement records that, and reads nothing", () => {
    const before = { ...noteReads };
    const pre = precheck(planOf(state()), { signal: "随访表口径 怎么定的", catalogue: null });
    expect(pre.reason).toBe("metadata-unavailable");
    expect(pre.metadata).toBe("not-read");
    expect(pre.fresh).toBe(0);
    expect(pre.suggest).toBe(false);
    expect(noteReads.passes).toBe(before.passes);
    expect(noteReads.files).toBe(before.files);
  });

  test("a genuinely new, relevant signal is suggested", () => {
    const pre = precheck(planOf(state()), { signal: "随访表口径 v3 的缺失怎么处理", catalogue: CATALOGUE });
    expect(pre.gate).toBe("open");
    expect(pre.fresh).toBe(1);
    expect(pre.base).toBe(EXPERIMENT.alias);
    expect(pre.score).toBe(1);
    expect(pre.reason).toBe("suggest");
    expect(pre.suggest).toBe(true);
  });
});

describe("what counts as new evidence", () => {
  test("the request's own note coming back is not a success", () => {
    const plan = planOf(state());
    const post = postcheck(plan, [hit("mn_self", 1, "随访表口径", "twrite")], false, "twrite");
    expect(post.added).toBe(0);
    expect(post.self).toBe(1);
    expect(post.verdict).toBe("reuse");
    expect(post.newIds).toEqual([]);
  });

  test("a note whose provenance is not recorded counts as unproven, not as new", () => {
    const plan = planOf(state());
    const post = postcheck(plan, [hit("mn_anon", 1, "随访表口径", "")], false, "twrite");
    expect(post.added).toBe(0);
    expect(post.unproven).toBe(1);
    expect(post.verdict).toBe("reuse");
  });

  test("a note written by another task is new evidence", () => {
    const plan = planOf(state());
    const post = postcheck(plan, [hit("mn_other", 1, "随访表口径", "elsewhere")], false, "twrite");
    expect(post.added).toBe(1);
    expect(post.self).toBe(0);
    expect(post.verdict).toBe("new-evidence");
  });
});

describe("the coefficient in the score", () => {
  const candidates = [
    { label: "alias", signal: "随访表口径 怎么定的" },
    { label: "term", signal: "随访表 缺失值怎么处理" },
  ];
  function run(prior: WakePrior, decay: boolean): { suggested: string[]; score: Record<string, number> } {
    const suggested: string[] = [];
    const score: Record<string, number> = {};
    for (const candidate of candidates) {
      const pre = precheck(planOf(prior), { signal: candidate.signal, catalogue: CATALOGUE, options: { ...EXPERIMENT, decay } });
      score[candidate.label] = pre.score;
      if (pre.suggest) suggested.push(candidate.label);
    }
    return { suggested, score };
  }

  test("with decay, later successes reduce how often a check is suggested", () => {
    const at1 = run(state({ successes: 1 }), true);
    const at2 = run(state({ successes: 2 }), true);
    const at3 = run(state({ successes: 3 }), true);
    expect(at1.suggested).toEqual(["alias", "term"]);
    expect(at2.suggested).toEqual(["alias"]);
    expect(at3.suggested).toEqual([]);
    expect([at1.score.term, at2.score.term, at3.score.term]).toEqual([0.6, 0.3, 0.2]);
    // The alias candidate is the key one; losing it at n=3 is the cost of the decay.
    expect(at3.suggested).not.toContain("alias");
  });

  test("without decay the same candidates keep being suggested", () => {
    for (const successes of [1, 2, 3]) {
      const run1 = run(state({ successes }), false);
      expect(run1.suggested).toEqual(["alias", "term"]);
    }
  });
});

function makeTask(id: string): Task {
  return {
    id,
    title: "批次校正",
    goal: "按 批次校正协议 把分析步骤排一下。",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "triage",
    status: "working",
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
    result: null,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
  } as unknown as Task;
}

function wakes(taskId: string) {
  return db()
    .events(taskId, 0)
    .map((row) => row.event as { kind: string; wake?: { pre: Record<string, unknown>; post: Record<string, unknown> } })
    .filter((event) => event.kind === "memory" && event.wake)
    .map((event) => event.wake!);
}

describe("on the prompt builder", () => {
  test("the second stage of a request judges from what the first one recorded", () => {
    const root = makeTask("tpre00000001");
    db().putTask(root);
    // Written by another conversation: history this request did not author, so it can be a success.
    remember("telsewhere0001", { key: "批次校正协议", text: "批次校正协议：2024 年三次批次用 RUV-III。", scope: "long", visibility: "global" });
    // The signal is the person's latest request (`latestRequest`), never the task title or the ask.
    buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "按 批次校正协议 排步骤", origin: { trace: "tr_pre", attempt: "ta_1" } });
    const again = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "批次校正协议 再看一次", origin: { trace: "tr_pre", attempt: "ta_2" } });
    const rows = wakes(root.id);
    expect(rows.length).toBe(2);
    const [first, second] = rows as unknown as { pre: { gate: string; reason: string; fresh: number; suggest: boolean }; post: { added: number } }[];
    expect(first!.pre.gate).toBe("closed");
    expect(first!.pre.reason).toBe("gate-closed");
    expect(first!.post.added).toBe(1);
    // The note is already in this request's evidence list, so the second stage must not suggest it.
    expect(second!.pre.gate).toBe("open");
    expect(second!.pre.fresh).toBe(0);
    expect(second!.pre.reason).toBe("already-held");
    expect(second!.pre.suggest).toBe(false);
    expect(again.memory).toContain("Long-term notes");
  });

  test("a request whose words name a note this request has not seen is suggested before it searches", () => {
    const root = makeTask("tpre00000002");
    db().putTask(root);
    remember("telsewhere0002", { key: "批次校正协议", text: "批次校正协议：2024 年三次批次用 RUV-III。", scope: "long", visibility: "global" });
    remember("telsewhere0002", { key: "随访表口径", text: "随访表口径：2024 随访表用 v3。", scope: "long", visibility: "global" });
    // First stage: an unrelated request that still recalls one note, which opens the gate.
    buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "按 批次校正协议 排步骤", origin: { trace: "tr_new", attempt: "ta_1" } });
    // Second stage: a new signal that names a note this request does not hold yet.
    buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "随访表口径 v3 的缺失怎么处理", origin: { trace: "tr_new", attempt: "ta_2" } });
    const rows = wakes(root.id) as unknown as { pre: { gate: string; fresh: number; score: number; suggest: boolean; reason: string } }[];
    const second = rows[1]!;
    expect(second.pre.gate).toBe("open");
    expect(second.pre.fresh).toBeGreaterThan(0);
    expect(second.pre.suggest).toBe(true);
    expect(second.pre.reason).toBe("suggest");
  });
});

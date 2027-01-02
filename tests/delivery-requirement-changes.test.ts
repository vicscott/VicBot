import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {goalReminder, repairProgress, verifiedGaps} from '../src/engine/task-progress';
import {reworkBlock} from '../src/engine/loop';
import { classifyHostReport } from "../src/engine/report-basis";
import { createTask } from "../src/engine/create";
import {
  PLAN_REQUIREMENT_MAP_META,
  readRequirementState,
  requirementStateDigest,
  resolveRequirementState,
  saveRequirementState,
  type RequirementResolution,
} from "../src/engine/delivery-coverage";
import { SemanticProviderError } from '../src/semantics/types';
import { SemanticService, setSemanticServiceForTest } from "../src/semantics";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { semanticTestService } from "./semantic-stub";
import type { Task } from "../src/types";

/**
 * Requirement changes are a second, explicit contract on top of extraction. These tests pin the four
 * decisions the engine may take from a latest request, the durable provenance of each, and the two
 * failure modes the design forbids: a model deletion by omission and a message deleting a contract
 * constraint.
 */

let cwd = "";
const lines = ["R2 comment 1: draft the report", "R2 comment 2: use Chinese", "R2 comment 3: cite the data"];
const changeFields = ["changeActions", "changeTargets", "changeQuotes", "changeTests"] as const;

interface Script {
  extract(text: string): Record<string, unknown>;
  resolve?(text: string): { id: string | null; alternatives?: string[] };
}

function scripted(script: Script) {
  return {
    id: "requirement-change-test",
    async run({ request }: { request: { operation: string; text: string } }) {
      if (request.operation === "extract") return { output: { values: script.extract(request.text) }, model: "scripted" };
      if (request.operation === "resolve") {
        const answer = script.resolve?.(request.text) ?? { id: null, alternatives: [] };
        return { output: { id: answer.id, alternatives: answer.alternatives ?? [], confidence: answer.id ? 0.9 : 0.2 }, model: "scripted" };
      }
      throw new Error(`unexpected ${request.operation}`);
    },
  };
}

function initial(quotes = lines, tests = ["drafts the report", "uses Chinese", "cites the data"]): Record<string, unknown> {
  return { product: "completed", quotes, tests };
}

function changed(input: { action: string; target: string; quote?: string; test?: string; quotes?: string[]; tests?: string[] }): Record<string, unknown> {
  return {
    product: "completed",
    quotes: input.quotes ?? lines,
    tests: input.tests ?? ["drafts the report", "uses Chinese", "cites the data"],
    changeActions: [input.action],
    changeTargets: [input.target],
    changeQuotes: [input.quote ?? ""],
    changeTests: [input.test ?? ""],
  };
}

function strictParent(goal = lines.join("\n"), constraints: string[] = []) {
  return createTask({
    goal,
    route: "build",
    effort: "standard",
    shape: "orchestrated",
    cwd,
    meta: { deliveryCoverage: "1" },
    contract: {
      acceptance: [{ id: "review", kind: "judge", rubric: "Every requirement is addressed." }],
      constraints,
      artifacts: [],
    },
    contractTier: "edited",
  });
}

function stateOf(task: Task) {
  const state = readRequirementState(db().task(task.id)!);
  if (!state) throw new Error("missing requirement state");
  return state;
}

async function established(task: Task) {
  const result = await resolveRequirementState(task, task.goal, "attempt-extract");
  if ("error" in result) throw new Error(result.error);
  return result.state;
}

function assertState(result: RequirementResolution) {
  if ("error" in result) throw new Error(result.error);
  return result.state;
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vicbot-requirement-changes-"));
  useStore(new Store(":memory:"));
  seedTemplates();
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
  rmSync(cwd, { recursive: true, force: true });
});

test('only a smaller set of verified omissions under the same brief extends repair',async()=>{
  const root=strictParent();
  setSemanticServiceForTest(new SemanticService({provider:scripted({extract:()=>initial()})}));
  const state=await established(root);
  const live=db().task(root.id)!;
  expect(goalReminder(live,live.goal)).toContain('cite the data');
  expect(goalReminder(live,'new request')).not.toContain('cite the data');
  const coverage={form:'completed',missing:[],items:[[1,'met','report text','the output develops the requested report'],[2,'missing','absent','language incorrect'],[3,'missing','absent','missing citations']]};
  expect(verifiedGaps(coverage,state,'report text','')).toEqual([2,3]);
  expect(verifiedGaps(coverage,state,'other text','')).toBeUndefined();
  expect(verifiedGaps({...coverage,items:coverage.items.slice(1)},state,'report text','')).toBeUndefined();
  const first=repairProgress(live,live.goal,'review',[2,3],undefined,10)!;
  expect(first.reduced).toBe(false);
  const next=db().patchTask(root.id,{meta:{...live.meta,repairProgress:first.checkpoint}})!;
  expect(repairProgress(next,next.goal,'review',[3],10,11)?.reduced).toBe(true);
  for(const ids of [[1],[1,3],[2,3],[1,2,3]])expect(repairProgress(next,next.goal,'review',ids,10,11)?.reduced).toBe(false);
  expect(repairProgress(next,next.goal,'other',[3],10,11)?.reduced).toBe(false);
  expect(repairProgress(next,next.goal,'review',[3],11,12)?.reduced).toBe(false);
  expect(repairProgress(next,'changed','review',[3],10,11)).toBeNull();
  const block=reworkBlock(next,[{id:'artifact',detail:'missing'}],'prior');
  expect(block).toContain('none recorded');
  expect(block).not.toContain('What passed: review');
});

test("a semantic replacement retires the old wording, records its source, and clears plan ownership", async () => {
  const task = strictParent();
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract(text) {
      const request = JSON.parse(text) as { latestUserRequest: string };
      if (request.latestUserRequest === task.goal) return initial();
      if (request.latestUserRequest === 'Drop the citation requirement') {
        return changed({ action: 'revoke', target: '2', quotes: [lines[0]!, 'use English'], tests: ['drafts the report', 'uses English'] });
      }
      return changed({ action: "replace", target: "2", quote: "use English", test: "uses English" });
    },
  }), cacheTtlMs: 0 }));
  const first = await established(task);
  db().patchTask(task.id, {
    meta: {
      ...db().task(task.id)!.meta,
      [PLAN_REQUIREMENT_MAP_META]: JSON.stringify({ version: 1, renewal: 0, explicit: true, parts: [] }),
    },
  });
  const before = requirementStateDigest(first);

  const result = await resolveRequirementState(db().task(task.id)!, "Replace “use Chinese” with “use English”", "attempt-change");
  const state = assertState(result);
  const active = state.items.map((item) => item.requirement);
  expect(active).toEqual(["R2 comment 1: draft the report", "R2 comment 3: cite the data", "use English"]);
  expect(active).not.toContain("R2 comment 2: use Chinese");
  expect(state.superseded).toContain("R2 comment 2: use Chinese");
  expect(state.retired).toBeUndefined();
  expect(state.retiredItems).toHaveLength(1);
  expect(state.retiredItems![0]).toMatchObject({ archiveId: "r1", reason: "replaced", requirement: "R2 comment 2: use Chinese" });
  const replacement = state.items.find((item) => item.requirement === "use English")!;
  expect(replacement.source).toMatchObject({ kind: "request", index: 1 });
  expect(replacement.source.digest).toBe((await import("node:crypto")).createHash("sha256").update("Replace “use Chinese” with “use English”").digest("hex"));
  expect(state.changes?.at(-1)).toMatchObject({
    action: "replace",
    by: "semantic",
    targetId: 2,
    from: { requirement: "R2 comment 2: use Chinese", test: "uses Chinese" },
    to: { requirement: "use English", test: "uses English" },
  });
  expect(state.items.map((item) => item.id)).toEqual([1, 2, 3]);
  expect(db().task(task.id)!.meta[PLAN_REQUIREMENT_MAP_META]).toBeUndefined();
  expect(requirementStateDigest(state)).not.toBe(before);
  expect(stateOf(task).revision).toBe(first.revision + 1);
  const next = assertState(await resolveRequirementState(db().task(task.id)!, 'Drop the citation requirement', 'attempt-third'));
  expect(next.items.map(item => item.requirement)).toEqual([lines[0]!, 'use English']);
  expect(next.items[1]!.source).toEqual(replacement.source);
});

test("a model omission never retires an earlier obligation and a contract constraint cannot be revoked by a message", async () => {
  const constraint = "cite the original data";
  const task = strictParent(`${lines.join("\n")}\n${constraint}`, [constraint]);
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract(text) {
      const request = JSON.parse(text) as { latestUserRequest: string };
      if (request.latestUserRequest === task.goal) {
        return initial([...lines, constraint], ["drafts the report", "uses Chinese", "cites the data", "cites the original data"]);
      }
      // The model omits every earlier quote and asks to revoke the contract constraint by id.
      return {
        product: "completed",
        quotes: [],
        tests: [],
        changeActions: ["revoke"],
        changeTargets: ["4"],
        changeQuotes: [""],
        changeTests: [""],
      };
    },
  }), cacheTtlMs: 0 }));
  const first = await established(task);
  expect(first.items).toHaveLength(4);

  const result = await resolveRequirementState(db().task(task.id)!, "remove the citation constraint", "attempt-change");
  expect("error" in result).toBe(true);
  if (!("error" in result)) return;
  expect(result.error).toContain("contract constraint");
  const unchanged = stateOf(task);
  expect(unchanged.items.map((item) => item.requirement)).toContain(constraint);
  expect(unchanged.revision).toBe(first.revision);
});

test("a revoke keeps a source-bound archive and restore brings back exactly that obligation", async () => {
  const task = strictParent();
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract(text) {
      const request = JSON.parse(text) as { latestUserRequest: string };
      if (request.latestUserRequest === task.goal) return initial();
      if (request.latestUserRequest.includes("restore")) {
        return changed({ action: "restore", target: "r1", quote: "R2 comment 2: use Chinese", quotes: lines });
      }
      return changed({ action: "revoke", target: "2", quotes: lines });
    },
  }), cacheTtlMs: 0 }));
  await established(task);

  const revoked = assertState(await resolveRequirementState(db().task(task.id)!, "Revoke requirement 2", "attempt-revoke"));
  expect(revoked.items.map((item) => item.requirement)).not.toContain("R2 comment 2: use Chinese");
  expect(revoked.retired).toContain("R2 comment 2: use Chinese");
  expect(revoked.retiredItems).toHaveLength(1);
  expect(revoked.changes?.at(-1)).toMatchObject({ action: "revoke", targetId: 2 });

  const restored = assertState(await resolveRequirementState(db().task(task.id)!, "restore requirement 2", "attempt-restore"));
  expect(restored.items.map((item) => item.requirement)).toContain("R2 comment 2: use Chinese");
  expect(restored.retired).toBeUndefined();
  expect(restored.retiredItems).toBeUndefined();
  expect(restored.changes?.at(-1)).toMatchObject({
    action: "restore",
    archiveId: "r1",
    to: { requirement: "R2 comment 2: use Chinese", test: "uses Chinese" },
  });
});

test('an added presentation constraint can apply to multiple existing obligations without replacing any', async () => {
  const root = strictParent();
  const format = 'Put both replies in a table';
  let reads = 0;
  setSemanticServiceForTest(new SemanticService({provider:scripted({
    extract:() => ++reads === 1 ? initial() : changed({action:'replace',target:'',quote:format,test:'Two table rows'}),
    resolve:() => ({id:'keep-active'}),
  })}));
  await established(root);
  const state = assertState(await resolveRequirementState(db().task(root.id)!,format,'format-change'));
  expect(state.items.map(i=>i.requirement)).toEqual([...lines,format]);
  expect(state.changes?.at(-1)).toMatchObject({action:'add',source:{kind:'request'}});
  expect(state.retiredItems).toBeUndefined();
});

test('an ambiguous reference to a compatible addition must still stop for clarification', async () => {
  const root = strictParent();
  const update = 'Change that section to a table';
  let reads = 0;
  setSemanticServiceForTest(new SemanticService({provider:scripted({
    extract:() => ++reads === 1 ? initial() : changed({action:'replace',target:'',quote:update,test:'A table'}),
    resolve:() => ({id:'keep-active', alternatives:['2']}),
  })}));
  await established(root);
  const result = await resolveRequirementState(db().task(root.id)!,update,'ambiguous-change');
  expect('clarification' in result && result.clarification?.candidates.map(i=>i.id)).toEqual(['1','2','3']);
  expect(stateOf(root).items.map(i=>i.requirement)).toEqual(lines);
});

test("an ambiguous reference persists a question and the next turn applies the original change to the named obligation", async () => {
  const task = strictParent();
  let reply: { id: string | null; alternatives?: string[] } = { id: null, alternatives: ["1", "2", "3"] };
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract(text) {
      const request = JSON.parse(text) as { latestUserRequest: string };
      if (request.latestUserRequest === task.goal) return initial();
      return changed({ action: "replace", target: "", quote: "use English", test: "uses English" });
    },
    resolve(text) {
      if (text === "the second one") reply = { id: "2", alternatives: [] };
      return reply;
    },
  }), cacheTtlMs: 0 }));
  await established(task);

  const first = await resolveRequirementState(db().task(task.id)!, "change that one to use English", "attempt-change");
  expect("error" in first).toBe(true);
  if (!("clarification" in first) || !first.clarification) throw new Error("expected a clarification");
  expect(classifyHostReport({ ...db().task(task.id)!, status: "blocked", statusReason: first.clarification.question }))
    .toMatchObject({ outcome: "missing_input", missingInputs: [first.clarification.question] });
  expect(first.clarification.candidates.map((candidate) => candidate.id)).toEqual(["1", "2", "3"]);
  expect(first.clarification.pending[0]).toMatchObject({ action: "replace", quote: "use English" });
  const pending = stateOf(task);
  expect(pending.clarification?.pending).toHaveLength(1);
  expect(pending.items.map((item) => item.requirement)).toContain("R2 comment 2: use Chinese");

  const second = await resolveRequirementState(db().task(task.id)!, "the second one", "attempt-change");
  const resolved = assertState(second);
  expect(resolved.clarification).toBeUndefined();
  expect(resolved.items.map((item) => item.requirement)).toContain("use English");
  expect(resolved.items.map((item) => item.requirement)).not.toContain("R2 comment 2: use Chinese");
  const change = resolved.changes!.at(-1)!;
  expect(change).toMatchObject({ action: "replace", targetId: 2, from: { requirement: "R2 comment 2: use Chinese" } });
  expect(change.source.digest).toBe((await import("node:crypto")).createHash("sha256").update("change that one to use English").digest("hex"));
  expect(change.resolvedBy?.digest).toBe((await import("node:crypto")).createHash("sha256").update("the second one").digest("hex"));
});

test("a correction can update only the acceptance test while keeping the source-bound wording", async () => {
  const task = strictParent();
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract(text) {
      const request = JSON.parse(text) as { latestUserRequest: string };
      if (request.latestUserRequest === task.goal) return initial();
      return changed({ action: "replace", target: "2", quote: "", test: "confirms the report is in English" });
    },
  }), cacheTtlMs: 0 }));
  await established(task);
  const state = assertState(await resolveRequirementState(db().task(task.id)!, "make the second check stricter", "attempt-change"));
  expect(state.items).toHaveLength(3);
  expect(state.items.find((item) => item.requirement === "R2 comment 2: use Chinese")).toMatchObject({
    test: "confirms the report is in English",
    source: { kind: "goal", index: 0 },
  });
  expect(state.changes?.at(-1)).toMatchObject({
    action: "replace",
    targetId: 2,
    from: { requirement: "R2 comment 2: use Chinese", test: "uses Chinese" },
    to: { requirement: "R2 comment 2: use Chinese", test: "confirms the report is in English" },
  });
});

test("an older retired-quote state can still be restored from the current source", async () => {
  const task = strictParent();
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract() { return initial(); },
  }), cacheTtlMs: 0 }));
  const first = await established(task);
  const legacy = {
    ...first,
    revision: first.revision + 1,
    items: first.items.filter((item) => item.requirement !== "R2 comment 2: use Chinese").map((item, index) => ({ ...item, id: index + 1 })),
    retired: ["R2 comment 2: use Chinese"],
    retiredItems: undefined,
    changes: undefined,
    nextRetiredId: undefined,
  };
  expect(saveRequirementState(task.id, legacy)).toBeTruthy();
  const result = await resolveRequirementState(db().task(task.id)!, "恢复“R2 comment 2: use Chinese”", "attempt-restore-legacy");
  const restored = assertState(result);
  expect(restored.items.map((item) => item.requirement)).toContain("R2 comment 2: use Chinese");
  expect(restored.retired).toBeUndefined();
  expect(restored.changes?.at(-1)).toMatchObject({ action: "restore", by: "explicit", archiveId: null });
});

for (const scenario of ['recover','changed','cancelled','budget','persistent','nonretryable'] as const) {
  test(`read-only requirement timeout recovery: ${scenario}`, async () => {
    const task = strictParent();
    let calls = 0;
    setSemanticServiceForTest(new SemanticService({provider:{id:'temporary-read',async run() {
      calls++;
      if (calls === 1 || scenario === 'persistent') throw new SemanticProviderError(
        scenario === 'cancelled' || scenario === 'budget' ? scenario : 'timeout','synthetic failure',scenario !== 'nonretryable');
      return {output:{values:initial()}};
    }},cacheTtlMs:0}));
    const result = await resolveRequirementState(task,task.goal,'current-attempt',()=>scenario !== 'changed');
    expect(calls).toBe(scenario === 'recover' || scenario === 'persistent' ? 2 : 1);
    expect('state' in result).toBe(scenario === 'recover');
    expect(db().children(task.id)).toHaveLength(0);
    expect(db().ledgerRows(task.id).filter(row=>row.action==='requirements.retry')).toHaveLength(calls-1);
  });
}

test('a factual correction inside the confirmed opening cannot edit a nonexistent requirement', async () => {
  const task = strictParent('回收数更正为96。只给出有效份数和百分比。');
  let calls = 0;
  const quotes = ['有效份数','百分比'];
  const tests = ['给出份数','给出占比'];
  setSemanticServiceForTest(new SemanticService({provider:scripted({extract() {
    calls++;
    return calls === 1 ? changed({action:'replace',target:'',quote:'回收数更正为96',test:'使用96',quotes,tests}) : initial(quotes,tests);
  }}),cacheTtlMs:0}));
  const state = await established(task);
  expect(calls).toBe(2);
  expect(state.items.map(item=>item.requirement)).toEqual(quotes);
  expect(state.clarification).toBeUndefined();
});

test("null optional change arrays mean no change, not a malformed extraction", async () => {
  const task = strictParent();
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract() {
      return { ...initial(), changeActions: null, changeTargets: null, changeQuotes: null, changeTests: null };
    },
  }), cacheTtlMs: 0 }));
  const state = await established(task);
  expect(state.items.map((item) => item.requirement)).toEqual(lines);
  expect(state.changes).toBeUndefined();
});

test("a replacement quote that is not present in the request is refused instead of invented", async () => {
  const task = strictParent();
  setSemanticServiceForTest(new SemanticService({ provider: scripted({
    extract(text) {
      const request = JSON.parse(text) as { latestUserRequest: string };
      if (request.latestUserRequest === task.goal) return initial();
      return changed({ action: "replace", target: "2", quote: "a sentence the person never wrote", test: "has it" });
    },
  }), cacheTtlMs: 0 }));
  await established(task);
  const result = await resolveRequirementState(db().task(task.id)!, "change requirement 2", "attempt-change");
  expect("error" in result).toBe(true);
  if (!("error" in result)) return;
  expect(result.error).toContain("not bound");
  expect(stateOf(task).items.map((item) => item.requirement)).toContain("R2 comment 2: use Chinese");
});

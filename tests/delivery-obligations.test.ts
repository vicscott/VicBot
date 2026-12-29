import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorise } from "./authorisation";
import { outlineResultProblem } from "../src/engine/acceptance";
import { createTask } from "../src/engine/create";
import {
  COVERAGE_GROUP_SIZE,
  readRequirementState,
  requirementsFromState,
  resolveRequirementState,
  type ActiveRequirementState,
} from "../src/engine/delivery-coverage";
import { bindEdit } from '../src/context/chair-edits';
import { effectiveConversation } from '../src/context/talk-frame';
import { executionMessage } from '../src/answer/execution-message';
import { formatFailure } from '../src/engine/host-interpretation';
import { taskStatus } from "../src/engine/host";
import { classifyHostReport } from "../src/engine/report-basis";
import { answerCard, intake } from '../src/engine/tasks';
import { finish, review, wake } from "../src/engine/loop";
import { createChildren, validatePlan } from "../src/engine/plan";
import { planCoverageProblem, readPlanRequirementMap, selectTargetedRework, targetedReworkInstruction } from "../src/engine/plan-obligations";
import { settle } from "../src/engine/settle";
import { resetAdmissionState } from "../src/engine/spend";
import { verify } from "../src/engine/verify";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { SemanticProviderError, SemanticService, setSemanticServiceForTest } from "../src/semantics";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { PlanItem, Task, VEvent } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { makeRun, notice } from './workspace-comm-support';
import { readInboxForRun, submitCommunication } from '../src/workspace/comm';
import { checkoutState } from '../src/engine/host-state';
import { workspaceForRun } from '../src/workspace/projection';
import { communicationReceipts } from '../src/workspace/runtime';
import { dependencyState } from '../src/workspace/dependencies';
import { parallelEvidence } from '../src/workspace/parallel-evidence';
import { semanticTestService } from "./semantic-stub";

const lines = Array.from({ length: 30 }, (_, index) => `R2 comment ${index + 1}: revise section ${index + 1}`);
const goal = lines.join("\n");
let cwd = "";

function extraction() {
  return {
    id: "obligation-extract",
    async run({ request }: { request: { operation: string; text: string } }) {
      expect(request.operation).toBe("extract");
      const text = JSON.parse(request.text) as { openingGoal: string };
      const quotes = text.openingGoal.split("\n").map((line) => line.trim()).filter(Boolean);
      return { output: { values: { product: "completed", quotes, tests: quotes.map((_, index) => `observable test ${index + 1}`) } } };
    },
  };
}

function strictParent() {
  return createTask({
    goal,
    route: "build",
    effort: "standard",
    shape: "orchestrated",
    cwd,
    meta: { deliveryCoverage: "1" },
    contract: { acceptance: [{ id: "review", kind: "judge", rubric: "Every R2 comment is addressed." }], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
}

function scriptedReviewer(failRequirement: number | number[] | null = null) {
  const manifest = parseManifest({
    id: "independent-reviewer",
    name: "independent reviewer",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["build", "explore"],
    roles: ["verify"],
    serves: [],
  });
  const prompts: string[] = [];
  const installed: Installed = {
    manifest,
    available: true,
    version: "t",
    problem: null,
    adapter: {
      manifest,
      spawn: (spec) => {
        const full = `${spec.prompt}\n${spec.system ?? ""}`;
        prompts.push(full);
        const ids = [...full.matchAll(/"id":(\d+)/g)].map((match) => Number(match[1]));
        const unmet = Array.isArray(failRequirement) ? failRequirement : failRequirement===null ? [] : [failRequirement];
        const failing = unmet.some(id=>ids.includes(id));
        const coverage = {
          form: "completed",
          items: [...new Set(ids)].map((id) => ({ id, status: unmet.includes(id) ? "missing" : "met", evidence: "addressed", finding: `checked comment ${id}` })),
          missing: [],
        };
        const events = async function* (): AsyncGenerator<VEvent> {
          yield { kind: "text", text: `<verdict>${JSON.stringify({ decision: failing ? "fail" : "pass", reason: failing ? "one comment is missing" : "group checked", coverage })}</verdict>` };
          yield { kind: "usage", input: 1, output: 1, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
  };
  return { installed, prompts };
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vicbot-obligations-"));
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  setSemanticServiceForTest(new SemanticService({ provider: extraction(), cacheTtlMs: 0 }));
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
  setHarnesses([]);
  resetAdmissionState();
  rmSync(cwd, { recursive: true, force: true });
});

test('a malformed output cannot pass by existence or a positive reviewer verdict',async()=>{
  const task=strictParent();
  const artifact='observations.json';
  const submitted={...task,result:'Delivered observations.',meta:{...task.meta,fileDelivery:'1'},contract:{...task.contract,artifacts:[artifact]}};
  let calls=0;
  const judge=async()=>{calls++;return {ok:true,detail:'approved'};};
  await Bun.write(join(cwd,artifact),'{"broken":');
  expect((await verify(submitted,judge)).outcomes[0]).toMatchObject({ok:false});
  expect(calls).toBe(0);
  await Bun.write(join(cwd,artifact),'{"valid":true}');
  expect((await verify(submitted,judge)).outcomes.every(o=>o.ok)).toBeTrue();
  expect(calls).toBe(1);
  await Bun.write(join(cwd,'broken.pdf'),'%PDF-1.7\nnot a document');
  expect((await verify({...submitted,contract:{...submitted.contract,artifacts:['broken.pdf']}},judge)).outcomes[0]).toMatchObject({ok:false});
  expect(calls).toBe(1);
});

for(const corrected of [true,false])test(`re-extract the whole brief after an invented arithmetic answer key (repaired ${corrected})`,async()=>{
  const task=strictParent();let calls=0;
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'formula',async run(){
    ++calls;
    return {output:{values:{product:'completed',quotes:[lines[0]],tests:[calls===2 && corrected ? 'Check the requested comparison' : 'The count must equal 761−29+12']}}};
  }}}));
  const resolved=await resolveRequirementState(task,task.goal,'attempt-calculation');
  expect(calls).toBe(2);
  const saved=db().task(task.id)!;
  if(corrected) {
    expect('state' in resolved && resolved.state.items.map(item=>item.test)).toEqual(['Check the requested comparison']);
    const state=readRequirementState(saved);
    expect(state?.items.map(({requirement,test})=>({requirement,test}))).toEqual([
      {requirement:lines[0]!,test:'Check the requested comparison'},
    ]);
    // A revision digest or timestamp can contain the digits 761 by chance.
    expect(saved.meta.deliveryRequirements).not.toContain('761−29+12');
  } else {
    expect(resolved).toHaveProperty('error');
    expect(saved.meta.deliveryRequirements).toBeUndefined();
  }
});

async function established(task: Task): Promise<ActiveRequirementState> {
  const resolved = await resolveRequirementState(task, task.goal, "attempt-extract");
  if ("error" in resolved) throw new Error(resolved.error);
  expect(resolved.state.items).toHaveLength(30);
  expect(resolved.state.revisions.goal).toHaveLength(64);
  return resolved.state;
}

test("planning requirements are source-bound, reused, and survive a later request that omits the originals", async () => {
  const task = strictParent();
  const state = await established(task);
  expect(state.items[0]).toMatchObject({ id: 1, requirement: lines[0]!, source: { index: 0, kind: "goal" } });
  expect(state.briefRevision).toBeGreaterThanOrEqual(1);
  const again = await resolveRequirementState(db().task(task.id)!, task.goal, "attempt-extract");
  expect("state" in again && again.reused).toBe(true);

  const later = "R2 comment 31: add the missing limitation";
  setSemanticServiceForTest(new SemanticService({ provider: {
    id: "new-only",
    async run() { return { output: { values: { product: "completed", quotes: [later], tests: ["names the limitation"] } } }; },
  }, cacheTtlMs: 0 }));
  const changed = await resolveRequirementState(db().task(task.id)!, later, "attempt-extract");
  expect("state" in changed).toBe(true);
  if (!("state" in changed)) return;
  expect(changed.state.items).toHaveLength(31);
  expect(changed.state.items[0]!.requirement).toBe(lines[0]!);
  expect(changed.state.items.at(-1)!.requirement).toBe(later);
});

test('an absent product with otherwise complete quotes gets one bounded retry', async () => {
  const task=strictParent();
  let calls=0;
  setSemanticServiceForTest(new SemanticService({provider:{id:'null-form',async run(){
    return {output:{values:{product:++calls===1?null:'completed',quotes:lines,tests:lines.map((_,i)=>`test ${i}`)}}};
  }},cacheTtlMs:0}));
  await established(task);
  expect(calls).toBe(2);
});

test('an explicit cancellation persists across re-extraction until restored', async () => {
  const task=strictParent();
  await established(task);
  for (const [i, text] of [`取消“${lines[2]}”`, '另加一份概览', `恢复“${lines[2]}”`].entries()) {
    const result=await resolveRequirementState(db().task(task.id)!,text,`revision-${i}`);
    if ('error' in result) throw Error(result.error);
    expect(result.state.items.some(item=>item.requirement===lines[2])).toBe(i===2);
    expect(result.state.items.at(-1)?.id).toBe(i===2?30:29);
    expect(readRequirementState(db().task(task.id)!)).toBeTruthy();
  }
});

test("an explicit plan mapping that omits an obligation is rejected before any child exists", async () => {
  const task = strictParent();
  const state = await established(task);
  const part = (key: string, covers: number[]): PlanItem => ({ key, goal: `part ${key}`, route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers });
  expect(planCoverageProblem([part('unmapped',[])],state)).toContain('does not map');
  const incomplete = [part("a", state.items.slice(0, 24).map((item) => item.id)), part("b", state.items.slice(24, 29).map((item) => item.id))];
  expect(validatePlan(incomplete, db().task(task.id)!)).toContain("does not cover active requirement");
  expect(createChildren(db().task(task.id)!, incomplete)).toContain("does not cover active requirement");
  expect(db().children(task.id)).toHaveLength(0);

  const complete = [part("a", state.items.slice(0, 15).map((item) => item.id)), part("b", state.items.slice(15).map((item) => item.id))];
  expect(createChildren(db().task(task.id)!, complete)).toBeNull();
  expect(db().children(task.id)).toHaveLength(2);
  const mapping = readPlanRequirementMap(db().task(task.id)!);
  expect(mapping?.explicit).toBe(true);
  expect(mapping?.parts.flatMap((row) => row.requirementIds)).toHaveLength(30);
  expect(db().children(task.id).every((child) => JSON.parse(child.meta.requirementIds ?? "[]").length > 0)).toBe(true);
});

test('a later data message cannot silently drop source-bound parallel and one-line requirements',async()=>{
  const source='Run two branches together', line='Use one line';
  const parent=createTask({goal:`${source}. ${line}.`,route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the work.'}],constraints:[],artifacts:[]}});
  let first=true;
  setSemanticServiceForTest(new SemanticService({provider:{id:'inherit',async run(){
    const fields=first ? {parallelBranches:2,parallelSource:source,answerLines:1,lineSource:line} : {parallelBranches:0,answerLines:0};
    first=false;
    return {output:{values:{product:'completed',quotes:[source,line],tests:['Overlap','Line count'],...fields}}};
  }},cacheTtlMs:0}));
  const live=()=>db().task(parent.id)!;
  expect(await resolveRequirementState(parent,parent.goal,'first')).toHaveProperty('state');
  expect(await resolveRequirementState(live(),'The new input is ready.','later')).toHaveProperty('state');
  expect(readRequirementState(live())?.host).toMatchObject({parallel:{count:2,source},lines:1,lineSource:line});
  expect(await resolveRequirementState(live(),`取消“${source}”`,'revoke')).toHaveProperty('state');
  expect(readRequirementState(live())?.host?.parallel).toBeUndefined();
  expect(readRequirementState(live())?.host?.lines).toBe(1);
});

test('a request cannot override Host counts bound to contract constraints',async()=>{
  const original=['Two parallel branches','One line'];
  const parent=createTask({goal:'Compare samples',route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the work.'}],constraints:original,artifacts:[]}});
  let edited=false;
  setSemanticServiceForTest(new SemanticService({provider:{id:'contract-counts',async run(){
    const quotes=edited ? ['Three branches','Two lines'] : original;
    return {output:{values:{product:'completed',quotes,tests:['Overlap','Line count'],parallelBranches:edited?3:2,
      parallelSource:quotes[0],answerLines:edited?2:1,lineSource:quotes[1]}}};
  }},cacheTtlMs:0}));
  const live=()=>db().task(parent.id)!;
  expect(await resolveRequirementState(parent,parent.goal,'first')).toHaveProperty('state');
  edited=true;
  expect(await resolveRequirementState(live(),'Three branches. Two lines.','second')).toHaveProperty('state');
  expect(readRequirementState(live())?.host).toMatchObject({parallel:{count:2,source:original[0]},lines:1,lineSource:original[1]});
});

test('a later explicit branch count and line count take precedence over the opening goal', async () => {
  const opening = {parallelBranches:2, parallelSource:'Two parallel branches', answerLines:1, lineSource:'One line'};
  const updated = {parallelBranches:3, parallelSource:'Use three parallel branches', answerLines:2, lineSource:'Return two lines'};
  const parent = createTask({goal:`${opening.parallelSource}. ${opening.lineSource}.`, route:'explore', effort:'quick', cwd,
    shape:'orchestrated', meta:{deliveryCoverage:'1'}, contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the work.'}], constraints:[], artifacts:[]}});
  let fields = opening;
  setSemanticServiceForTest(new SemanticService({provider:{id:'revise-counts', async run() {
    return {output:{values:{product:'completed', quotes:[fields.parallelSource, fields.lineSource],
      tests:['Overlap', 'Line count'], ...fields}}};
  }},cacheTtlMs:0}));
  const live = () => db().task(parent.id)!;
  expect(await resolveRequirementState(parent, parent.goal, 'first')).toHaveProperty('state');
  fields = updated;
  const latest = `${updated.parallelSource}. ${updated.lineSource}.`;
  expect(await resolveRequirementState(live(), latest, 'revised')).toHaveProperty('state');
  const expected = {parallel:{count:3, source:updated.parallelSource}, lines:2, lineSource:updated.lineSource};
  const state = readRequirementState(live())!;
  expect(state.host).toMatchObject(expected);
  expect(formatFailure('one', state.host)).toContain('exactly 2');
  expect(formatFailure('one\ntwo', state.host)).toBeNull();
  const parts:PlanItem[] = ['a','b','c'].map(key => ({key, goal:key, route:'explore', effort:'quick',
    dependsOn:[], artifacts:[], covers:state.items.map(item => item.id)}));
  expect(validatePlan(parts.slice(0,2),live())).toContain('parallel execution');
  expect(validatePlan(parts,live())).toBeNull();
  // A data-only turn can repeat the original goal during extraction. It cannot undo the revision.
  fields = opening;
  expect(await resolveRequirementState(live(), 'Input data arrived.', 'data')).toHaveProperty('state');
  expect(readRequirementState(live())?.host).toMatchObject(expected);
});

test('a parallel obligation rejects completion dependencies and needs current overlapping work, even after review',async()=>{
  const source='Start two parallel branches';
  const parent=createTask({goal:source,route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the work.'}],constraints:[],artifacts:[]}});
  const extract=(parallelSource:string)=>setSemanticServiceForTest(new SemanticService({provider:{id:'parallel',async run(){
    return {output:{values:{product:'completed',quotes:[source],tests:['Branches overlap'],parallelBranches:2,parallelSource}}};
  }},cacheTtlMs:0}));
  const live=()=>db().task(parent.id)!;
  extract('invented condition');
  expect(await resolveRequirementState(parent,source,'bad-source')).toHaveProperty('error');
  extract(source);
  expect(await resolveRequirementState(parent,source,'valid-source')).toHaveProperty('state');
  expect(readRequirementState(live())?.host?.parallel).toEqual({count:2,source});
  const parts:PlanItem[]=['left','right'].map(key=>({key,goal:key,route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:[1]}));
  const serial=[parts[0]!,{...parts[1]!,dependsOn:['left']}];
  expect(validatePlan(serial,parent)).toBeNull(); // Serial work is valid without an explicit parallel requirement.
  expect(createChildren(parent,serial)).toContain('changed before dispatch');
  expect(createChildren(live(),serial)).toContain('parallel execution');
  expect(createChildren(live(),parts.slice(0,1))).toContain('parallel execution');
  expect(db().children(parent.id)).toHaveLength(0);
  expect(createChildren(live(),parts)).toBeNull();
  const [left,right]=db().children(parent.id) as [Task,Task];
  function work(task:Task,start:number,end:number,extra:Partial<ReturnType<typeof makeRun>>={}) {
    const run=makeRun(task.id,{hostState:checkoutState(task,'explore')!.lease,startedAt:start,endedAt:end,outcome:'pass',...extra});
    db().putRun(run);
    expect(workspaceForRun(task,run.id).problem).toBeUndefined();
    return run;
  }
  const sender=work(left,10,30);work(right,30,40);
  work(right,11,13,{outcome:'semantics-read'});work(right,11,13,{purpose:'verify'});
  expect(parallelEvidence(live())).toMatchObject({met:false,overlapMs:0});
  expect(dependencyState(live()).problem).toContain('parallel execution');
  const active=work(right,20,40);
  const receipt=dependencyState(live());
  expect(receipt.problem).toBeNull();
  expect(communicationReceipts(live())).toContain('"overlapMs":10');
  expect(parallelEvidence({...live(),renewals:1})?.met).toBeFalse();
  db().patchTask(right.id,{dependsOn:[left.planKey!]});
  expect(dependencyState(live()).problem).toContain('parallel execution');
  db().patchTask(right.id,{dependsOn:[]});
  db().putRun({...active,startedAt:21});
  expect(dependencyState(live()).hash).not.toEqual(receipt.hash);
  work(right,50,60);
  expect(parallelEvidence(live())?.met).toBeTrue();
  const exchange={from:'left',to:'right',kind:'notice',require:'read'};
  db().patchTask(parent.id,{meta:{...live().meta,teamExchanges:JSON.stringify([exchange])}});
  expect(submitCommunication(left,sender.id,notice({to:[right.id],content:'Shared observation'})).problem).toBeFalsy();
  const resume=work(right,40,50,{purpose:'continue'});
  expect(readInboxForRun(right,resume.id)).toContain('Shared observation');
  expect(parallelEvidence(live())).toMatchObject({met:false,reads:[{overlapMs:0}]});
  db().putRun({...resume,startedAt:28});
  expect(parallelEvidence(live())).toMatchObject({met:true,reads:[{overlapMs:2}]});
  db().addThread({taskId:right.id,author:'person',kind:'say',text:'new input',cardId:null,pointer:null,delivery:'sent'});
  expect(parallelEvidence(live())?.met).toBeFalse();
});

test("a review larger than one group covers all 30 obligations with bounded prompts", async () => {
  const task = strictParent();
  const state = await established(task);
  const reviewer = scriptedReviewer();
  setHarnesses([reviewer.installed]);
  const result = "All comments addressed.";
  const verifying = db().patchTask(task.id, {
    status: "verifying",
    result,
    meta: { ...db().task(task.id)!.meta, pendingResult: result, pendingAttempt: "attempt-review" },
  })!;
  const attempt = authorise(verifying);
  const outcome = await review(verifying, { id: "review", kind: "judge", rubric: "Every R2 comment is addressed." }, result, attempt);
  expect(outcome.ok).toBe(true);
  expect(reviewer.prompts).toHaveLength(Math.ceil(state.items.length / COVERAGE_GROUP_SIZE));
  const idsPerPrompt = reviewer.prompts.map((prompt) => new Set([...prompt.matchAll(/"id":(\d+)/g)].map((match) => Number(match[1]))).size);
  expect(Math.max(...idsPerPrompt)).toBeLessThanOrEqual(COVERAGE_GROUP_SIZE);
  const receipt = db().ledgerRows(task.id, 200).find((row) => row.action === "verify.coverage")!;
  expect(receipt.detail).toMatchObject({ version: 2, items: 30, groups: 2, form: "completed" });
  expect((receipt.detail.requirements as unknown[]).length).toBe(30);
  expect(requirementsFromState(state).items).toHaveLength(30);
});

test("an outline is not accepted as developed work", async () => {
  const outline = [
    "# Thesis title",
    "## 1 Introduction",
    "- background",
    "- research question",
    "## 2 Methods",
    "- sample",
    "- analysis",
  ].join("\n");
  expect(outlineResultProblem(outline)).toContain("outline");
  expect(outlineResultProblem("## Result\nThe measured difference was 20.")).toBeNull();
  const task = strictParent();
  let reviews = 0;
  const reviewed = await verify({ ...db().task(task.id)!, result: outline }, async () => { reviews += 1; return { ok: true, detail: "blind pass" }; });
  expect(reviewed.outcomes[0]).toMatchObject({ check: { id: "deliverable" }, ok: false });
  expect(reviews).toBe(0);
  settle(task.id, "done", "worker says done", { result: outline });
  expect(db().task(task.id)?.status).toBe("blocked");
});

test("targeted rework selection exists through the persisted plan map", async () => {
  const task = strictParent();
  const state = await established(task);
  const complete: PlanItem[] = [
    { key: "a", goal: "part a", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: state.items.slice(0, 15).map((item) => item.id) },
    { key: "b", goal: "part b", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: state.items.slice(15).map((item) => item.id) },
  ];
  expect(createChildren(db().task(task.id)!, complete)).toBeNull();
  const children = db().children(task.id);
  for (const child of children) db().transition(child.id, ["queued"], "done", {}, "part complete");
  const mapping = readPlanRequirementMap(db().task(task.id)!)!;
  expect(mapping.parts.flatMap((row) => row.requirementIds)).toHaveLength(30);
  expect(planCoverageProblem(complete, readRequirementState(db().task(task.id)!))).toBeNull();
  // A run through the real wake path is covered by the orchestration suite; this asserts the stored
  // map and requirement ids are the same ones a narrowed rework will read.
  const targets = mapping.parts.filter((row) => row.requirementIds.includes(30));
  expect(targets).toHaveLength(1);
  expect(targets[0]!.taskId).toBe(children[1]!.id);
  const selected = selectTargetedRework(db().task(task.id)!, [{ id: "review", failedRequirements: [30] }]);
  expect(selected?.requirementIds).toEqual([30]);
  expect(selected?.parts.map((part) => part.task.id)).toEqual([children[1]!.id]);
  expect(targetedReworkInstruction(selected!.state, [30])).toContain(lines[29]!);
});


function planner(plans: PlanItem[][], exchanges:unknown[] = [], unclosedTurns = 0) {
  const manifest = parseManifest({
    id: "planner", name: "planner", protocol: "1.0", entry: { kind: "stdio", cmd: ["true"] }, probe: [],
    routes: ["explore", "build", "operate"], roles: ["worker", "verify", "chair"], serves: [],
  });
  const prompts: string[] = [];
  const installed: Installed = {
    manifest, available: true, version: "t", problem: null,
    adapter: {
      manifest,
      spawn: (spec) => {
        const full = `${spec.prompt}\n${spec.system ?? ""}`;
        prompts.push(full);
        const plan = plans[Math.min(prompts.length - 1, plans.length - 1)]!;
        const events = async function* (): AsyncGenerator<VEvent> {
          const close = prompts.length <= unclosedTurns ? '' : '</verdict>';
          yield { kind: "text", text: `<verdict>${JSON.stringify({ decision: "pass", reason: "planned", plan, exchanges:exchanges[prompts.length-1] })}${close}` };
          yield { kind: "usage", input: 1, output: 1, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
  };
  return { installed, prompts };
}

async function drain(id: string) {
  const events = db().claimInbox(id);
  if (!events.length) return;
  await wake(id, events);
  db().finishInbox(events.map((event) => event.id));
}

for (const language of ["zh", "en"] as const) {
  test(`a planning timeout keeps the request and offers a retry before any dispatch (${language})`, async () => {
    const goal = language === "zh" ? "甲报名120人，到场84人。计算到场率。" : "84 of 120 attended. Calculate the attendance rate.";
    const root = createTask({
      goal, route: "build", shape: "orchestrated", effort: "standard", cwd,
      meta: { deliveryCoverage: "1", semanticLanguage: language },
      contract: { artifacts: [], constraints: [], acceptance: [{ id: "review", kind: "judge", rubric: "Check the rate" }] },
      contractTier: "edited",
    });
    setSemanticServiceForTest(new SemanticService({ provider: {
      id: "timeout",
      async run() { throw new SemanticProviderError("timeout", "private diagnostic", false); },
    } }));
    db().enqueue(root.id, "start", {}, `start:${root.id}`);
    await drain(root.id);
    const blocked = db().task(root.id)!;
    expect(blocked).toMatchObject({ status: "blocked", statusReason: "Requirement extraction unavailable (timeout).", goal });
    expect(db().runs(root.id)).toHaveLength(0);
    expect(db().children(root.id)).toHaveLength(0);
    expect(db().claimInbox(root.id)).toHaveLength(0);
    expect(classifyHostReport(blocked)).toMatchObject({ outcome: "execution_failed", missingInputs: [] });
    const row = db().threadFor([root.id], 10).at(-1)!;
    for (const text of [row.text, taskStatus(blocked)]) {
      expect(text).toContain(language === "zh" ? "超时" : "timed out");
      expect(text).toContain(language === "zh" ? "重试" : "retry");
      expect(text).not.toMatch(/缺少输入|Missing input|Requirement extraction unavailable|private diagnostic/);
    }
    expect(row.text.split(language === "zh" ? "超时" : "timed out")).toHaveLength(2);
  });
}

for(const retry of ['card','message'] as const) test(`a plan missing both closing tags is never dispatched and resumes through the planner by ${retry}`,async()=>{
  const task = strictParent();
  const parts:PlanItem[]=['a','b'].map(key=>({key,goal:key,route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:lines.map((_,i)=>i+1)}));
  const harness=planner([parts],[],2);
  setHarnesses([harness.installed]);
  db().enqueue(task.id,'start',{},`start:${task.id}`);
  await drain(task.id);
  expect(harness.prompts).toHaveLength(2);
  expect(db().children(task.id)).toHaveLength(0);
  expect(db().task(task.id)?.status).toBe('blocked');
  const [card] = db().cards({taskId:task.id,open:true});
  expect(card?.data?.retryChair).toBe('1');
  const actor={device:'local',scope:'full'} as const;
  if (retry==='card') answerCard(card!.id,'retry',null,actor);
  else intake('Please retry planning with the original requirements.',{taskId:task.id,followup:true},actor);
  await drain(task.id);
  expect(harness.prompts).toHaveLength(3);
  expect(db().task(task.id)?.status).toBe('waiting_child');
  expect(db().children(task.id)).toHaveLength(2);
  expect(db().notes(task.id,'queued')).toHaveLength(0);
  expect(()=>answerCard(card!.id,'retry',null,actor)).toThrow();
});

test('a corrected percentage cannot omit the exclusion and the bounded repair separates retired sources',async()=>{
  const request='Report net yield to one decimal place';
  const task=createTask({goal:request,route:'explore',shape:'single',effort:'standard',cwd,meta:{deliveryCoverage:'1'},
    contract:{constraints:[],artifacts:[],acceptance:[{id:'review',kind:'judge',rubric:'Net yield'}]}});
  const row={taskId:task.id,kind:'say' as const,author:'person' as const,cardId:null,pointer:null,delivery:'sent' as const};
  db().addThread({...row,text:'Sent 130, returned 94, invalid 7'});
  const text='Returned 96';
  const chairEdit=bindEdit(effectiveConversation(task)!.inputs,text,{operation:'replace',previous:'returned 94',replacement:text})!;
  const note=db().putNote({id:'change',taskId:task.id,text,chairEdit,correctionScope:'conversation',mode:'push',status:'read',device:'local',createdAt:Date.now(),readAt:Date.now()});
  db().addThread({...row,text,frame:{decision:'continue',taskId:task.id,reason:'explicit',confidence:1,alt:null,noteId:note.id}});
  const inputs:string[]=[];
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'dependency-check',async run({request:input}){
    inputs.push(input.text);
    return {output:{values:{product:'completed',quotes:[request],tests:['Gives net yield'],activeFacts:['Sent 130','invalid 7',text],
      activeSourceIds:['s1','s3','s4'],supersededSourceIds:['s2'],percentSource:request,percentPlaces:1,percentNumerator:['s4'],percentDenominator:['s1']}}};
  }}}));
  const result=await resolveRequirementState(task,request,'attempt');
  expect(result).toMatchObject({error:'Host input quotes or calculation dependencies do not match the current source.'});
  expect(inputs).toHaveLength(2);
  expect(JSON.parse(inputs[1]!).operandCheck).toMatchObject({currentCandidates:['s1','s3','s4'],retired:['s2']});
  expect(executionMessage(('error' in result && result.error)||'',true)).toContain('重新核对');
  expect(readRequirementState(db().task(task.id)!)).toBeNull();
});

for (const repair of [true,false]) test(`exchange with extra fields gets one bounded repair before dispatch (repaired=${repair})`, async()=>{
  const task=strictParent();
  const parts:PlanItem[]=['a','b'].map(key=>({key,goal:key,route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:lines.map((_,i)=>i+1)}));
  const valid={from:'a',to:'b',kind:'notice',require:'read'};
  const invalid={...valid,requirement:'extra instruction',dependsOn:[]};
  const harness=planner([parts,parts],[[invalid],[repair?valid:invalid]]);
  setHarnesses([harness.installed]);
  db().enqueue(task.id,'start',{},`start:${task.id}`);
  await drain(task.id);
  expect(db().task(task.id)?.status).toBe('queued');
  expect(db().children(task.id)).toHaveLength(0);
  await drain(task.id);
  expect(harness.prompts[1]).toContain('exactly four fields');
  expect(db().task(task.id)?.status).toBe(repair?'waiting_child':'blocked');
  expect(db().children(task.id)).toHaveLength(repair?2:0);
  if (repair) expect(JSON.parse(db().task(task.id)!.meta.teamExchanges!)).toEqual([valid]);
  else expect(db().claimInbox(task.id)).toHaveLength(0);
});

test("an orchestrated root establishes requirements before planning and re-plans an omission before dispatch", async () => {
  const task = strictParent();
  const first: PlanItem[] = [
    { key: "a", goal: "part a", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: Array.from({ length: 20 }, (_, index) => index + 1) },
    { key: "b", goal: "part b", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: Array.from({ length: 9 }, (_, index) => index + 21) },
  ];
  const second: PlanItem[] = [
    { key: "a", goal: "part a", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: Array.from({ length: 15 }, (_, index) => index + 1) },
    { key: "b", goal: "part b", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: Array.from({ length: 15 }, (_, index) => index + 16) },
  ];
  const plannerHarness = planner([first, second]);
  setHarnesses([plannerHarness.installed]);
  db().enqueue(task.id, "start", {}, `start:${task.id}`);
  await drain(task.id);
  expect(db().task(task.id)?.status).toBe("queued");
  expect(db().children(task.id)).toHaveLength(0);
  expect(plannerHarness.prompts[0]).toContain("## Active requirements");
  expect(plannerHarness.prompts[0]).toContain("R2 comment 30");
  expect(readRequirementState(db().task(task.id)!)).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: 30 })]) });
  await drain(task.id);
  expect(db().task(task.id)?.status).toBe("waiting_child");
  expect(db().children(task.id)).toHaveLength(2);
  expect(plannerHarness.prompts[1]).toContain("previous plan was rejected");
  expect(readPlanRequirementMap(db().task(task.id)!)?.parts.flatMap((part) => part.requirementIds)).toHaveLength(30);
});

for (const size of [3,30]) test(`a shrinking gap set across SQLite reopen earns another repair for ${size} obligations, then a full pass is required`, async()=>{
  const file=join(cwd,'progress.sqlite');
  db().close();useStore(new Store(file));seedTemplates();
  const task=createTask({goal:lines.slice(0,size).join('\n'),route:'explore',shape:'single',effort:'standard',meta:{deliveryCoverage:'1'},cwd,
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check every comment'}],artifacts:[],constraints:[]}});
  for(const [round,gaps] of [[2,size],[size],[]].entries()){
    const reviewer=scriptedReviewer(gaps);
    setHarnesses([reviewer.installed]);
    const result=`Revision ${round+1} addressed ${round+1} comments.`;
    const current=db().patchTask(task.id,{result,status:'working'})!;
    await finish(current,null,result,false,authorise(current));
    const live=db().task(task.id)!;
    expect(live.status).toBe(gaps.length?'queued':'done');
    if(gaps.length) expect(live.statusReason).toContain('rework: review');
    if(gaps.length){
      const queued=db().claimInbox(task.id);
      expect(queued.find(e=>e.kind==='rework')?.payload.block).toContain(`unmet requirement IDs: ${gaps.join(', ')}`);
      db().finishInbox(queued.map(e=>e.id));
      db().close();useStore(new Store(file));
    }
  }
  expect(db().checks(task.id).map(c=>c.ok)).toEqual([false,false,true]);
  expect(db().ledgerRows(task.id).filter(r=>r.action==='rework.progress').map(r=>r.detail.reduced).sort()).toEqual([false,true]);
  expect(db().cards({taskId:task.id,open:true})).toHaveLength(0);
});

test('a discretionary format question continues to a verified objective without a person event',async()=>{
  const { changeObjective,objectives }=await import('../src/objectives');
  const { pumpObjectives }=await import('../src/wake/objectives');
  const { semanticService }=await import('../src/semantics');
  const service=semanticService();
  service.classify=async input=>{
    const label=input.labels?.includes('optional_presentation')?'optional_presentation':'aligned';
    return {ok:true,value:{label,labels:[label],confidence:1},meta:{provider:'fixture',model:'fixture',cached:false,elapsedMs:1}};
  };
  const manifest=parseManifest({id:'pi',name:'pi',protocol:'1.0',entry:{kind:'stdio',cmd:['true']},probe:[],routes:['explore'],roles:['worker'],serves:[]});
  let calls=0;
  const worker:Installed={manifest,available:true,version:'t',problem:null,adapter:{manifest,spawn:()=>{
    const events=async function*():AsyncGenerator<VEvent>{
      const answer=++calls===1?'<verdict>{"decision":"human","reason":"layout","ask":"Table or bullets?"}</verdict>':'The change is 28 fewer visitors. Both values addressed. <verdict>{"decision":"pass","reason":"computed"}</verdict>';
      yield {kind:'text',text:answer};yield {kind:'usage',input:1,output:1,cacheRead:0,cost:0,costReported:true};yield {kind:'exit',code:0};
    };return {events:events(),sessionId:()=>null,kill:()=>{}};
  }}};
  setHarnesses([worker,scriptedReviewer().installed]);
  changeObjective({op:'create',project:'Example',stages:[{key:'root',goal:'Compare 80 and 52.',criteria:['Give the difference.']}]});
  expect(pumpObjectives()).toBe(1);
  const id=objectives()[0]!.stages[0]!.task!;
  await wake(id,db().claimInbox(id));
  expect(calls).toBe(2);
  expect(db().ledgerRows(id).filter(r=>r.action==='task.presentation-retry')).toHaveLength(1);
  expect(db().cards({taskId:id,open:true})).toHaveLength(0);
  expect(objectives()[0]!.complete).toBe(true);
});

test("a failed final review reruns only the plan part that owns the unmet obligation", async () => {
  const task = strictParent();
  const state = await established(task);
  const plan: PlanItem[] = [
    { key: "a", goal: "part a", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: state.items.slice(0, 15).map((item) => item.id) },
    { key: "b", goal: "part b", route: "explore", effort: "quick", dependsOn: [], artifacts: [], covers: state.items.slice(15).map((item) => item.id) },
  ];
  expect(createChildren(db().task(task.id)!, plan)).toBeNull();
  const children = db().children(task.id);
  for (const child of children) db().transition(child.id, ["queued"], "done", { result: "complete" }, "part complete");
  const reviewer = scriptedReviewer(30);
  setHarnesses([reviewer.installed]);
  const result = "All comments addressed.";
  const queued = db().patchTask(task.id, { result, meta: { ...db().task(task.id)!.meta, synthesized: "1" } })!;
  const attempt = authorise(queued);
  await finish(queued, null, result, true, attempt);
  const root = db().task(task.id)!;
  expect(root.status).toBe("waiting_child");
  expect(root.statusReason).toContain("targeted rework");
  expect(root.meta.synthesized).toBeUndefined();
  expect(db().task(children[0]!.id)?.status).toBe("done");
  expect(db().task(children[1]!.id)?.status).toBe("queued");
  expect(db().inbox(children[1]!.id).some((event) => event.kind === "rework")).toBe(true);
  expect(db().inbox(children[0]!.id).some((event) => event.kind === "rework")).toBe(false);
  expect(db().ledgerRows(task.id, 200).some((row) => row.action === "plan.targeted-rework")).toBe(true);
});

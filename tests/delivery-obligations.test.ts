import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorise } from "./authorisation";
import { outlineResultProblem } from "../src/engine/acceptance";
import { createTask } from "../src/engine/create";
import {
  COVERAGE_GROUP_SIZE,
  PLAN_REQUIREMENT_MAP_META,
  readRequirementState,
  requirementsFromState,
  resolveRequirementState,
  type ActiveRequirementState,
} from "../src/engine/delivery-coverage";
import { bindEdit } from '../src/context/chair-edits';
import { effectiveConversation } from '../src/context/talk-frame';
import { executionMessage } from '../src/answer/execution-message';
import { captureBrief } from '../src/engine/brief';
import { executionEvidence, producerProof } from '../src/engine/tool-receipts';
import { formatFailure } from '../src/engine/host-interpretation';
import { taskStatus } from "../src/engine/host";
import { classifyHostReport } from "../src/engine/report-basis";
import { answerCard, intake, message } from '../src/engine/tasks';
import { finish, review, wake } from "../src/engine/loop";
import { coordinate, createChildren, quotationInput, validatePlan } from "../src/engine/plan";
import { planCoverageProblem, readPlanRequirementMap, selectTargetedRework, targetedReworkInstruction } from "../src/engine/plan-obligations";
import { childBot, childGate } from '../src/bots/child';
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

test('an exhausted requirement read cannot start a second 115 second wait', async () => {
  const task = strictParent();
  const now = Date.now;
  let elapsed = 0, calls = 0;
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0, provider:{
    id:'exhausted-read', async run() {
      calls++;
      elapsed += 115_000;
      throw new SemanticProviderError('timeout','no content',true);
    },
  }}));
  try {
    Date.now = () => now() + elapsed;
    const result = await resolveRequirementState(task, task.goal, 'attempt-read-exhausted', () => true);
    expect(result).toMatchObject({error:'Requirement extraction unavailable (timeout).'});
    expect(calls).toBe(1);
    expect(db().ledgerRows(task.id).filter(row => row.action==='requirements.retry')).toHaveLength(0);
  } finally { Date.now = now; }
});

test("a retryable upstream failure gets one bounded requirements retry and stays distinct from refusal", async () => {
  const task = strictParent();
  let calls = 0;
  setSemanticServiceForTest(new SemanticService({ cacheTtlMs: 0, provider: {
    id: "retryable-upstream",
    async run() {
      calls += 1;
      if (calls === 1) throw new SemanticProviderError("provider-failed", "HTTP 503 service unavailable", true);
      return { output: { values: { product: "completed", quotes: lines, tests: lines.map((_, index) => `checks requirement ${index + 1}`) } } };
    },
  } }));
  const result = await resolveRequirementState(task, task.goal, "attempt-upstream-retry", () => true);
  expect(result).toHaveProperty("state");
  expect(calls).toBe(2);
  const retry = db().db.query("SELECT detail FROM ledger WHERE task_id=? AND action='requirements.retry'").get(task.id) as { detail: string } | null;
  expect(retry).not.toBeNull();
  expect(retry!.detail).toContain("provider-failed");
  expect(executionMessage("Requirement extraction unavailable (timeout).", true)).toContain("下载和任务执行都尚未开始");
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

test('a second read can bind one exact amendment to multiple tests without rewriting the original checks', async () => {
  const task = strictParent();
  const earlier = await established(task);
  const latest = 'Update the counts and conclusions. Keep the original table.';
  const inputs: string[] = [];
  setSemanticServiceForTest(new SemanticService({ cacheTtlMs: 0, provider: { id: 'revision', async run({ request }) {
    inputs.push(request.text);
    return { output: { values: { product: 'completed', quotes: inputs.length === 1 ? ['Update conclusions', 'original table'] : [latest],
      tests: ['Applies the correction', 'Preserves the table'] } } };
  } } }));
  const revised = await resolveRequirementState(db().task(task.id)!, latest, 'changed');
  expect(inputs).toHaveLength(2);
  expect(JSON.parse(inputs[1]!).repair).toContain('latestUserRequest');
  if ('error' in revised) throw Error(revised.error);
  expect(revised.state.items.slice(0, 30)).toEqual(earlier.items);
  expect(revised.state.items.slice(30).map(item => [item.requirement, item.source.kind])).toEqual([[latest, 'request'], [latest, 'request']]);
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

test('an internal quotation must match a separate passage of this draft across format-only changes', async()=>{
  const source='Quote the heading and the final sentence verbatim in the reply';
  const goal=`Write the draft. ${source}`;
  const root=createTask({goal,route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Review the draft.'}],constraints:[],artifacts:[]}});
  let bind='unprovided instruction';
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'internal-copy',async run(){
    return {output:{values:{product:'completed',quotes:['Write the draft',source],tests:['Provide the draft','Quote both passages'],
      ...(bind ? {internalQuoteSource:bind,internalQuoteCount:2} : {})}}};
  }}}));
  const live=()=>db().task(root.id)!;
  expect(await resolveRequirementState(root,goal,'invented')).toHaveProperty('error');
  bind=source;
  expect(await resolveRequirementState(live(),goal,'first')).toHaveProperty('state');
  const draft='## Counts\nSales increased by 15.\n';
  const answer=draft+'| 1 | “Counts” and “Sales increased by 15.” |';
  const altered=draft+'| 1 | “Counts” and “Sales increased by 16.” |';
  const host=()=>readRequirementState(live())!.host;
  expect(formatFailure(answer,host())).toBeNull();
  expect(formatFailure(altered,host())).toContain('verbatim');
  expect(formatFailure(draft+'"Counts" and "Total sales increased by 15."',host())).toContain('verbatim');
  expect(formatFailure(draft+'「Counts」及「Sales increased by 15.」',host())).toBeNull();
  expect(formatFailure(altered)).toBeNull();
  bind='';
  expect(await resolveRequirementState(live(),'Format the reply as a table','format')).toHaveProperty('state');
  expect(formatFailure(altered,host())).toContain('verbatim');
  expect(await resolveRequirementState(live(),`取消“${source}”`,'revoke')).toHaveProperty('state');
  expect(formatFailure(altered,host())).toBeNull();
});

test('a revised handoff can bind both duties to one distinct complete clause of this message',async()=>{
  const goal='保留活动地点';
  const parent=createTask({goal,route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check both duties'}],constraints:[],artifacts:[]}});
  let values:Record<string,unknown>={quotes:[goal],tests:['注明地点']};
  let calls=0;
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'clause',async run(){
    calls++;
    return {output:{values:{product:'completed',...values}}};
  }}}));
  const live=()=>db().task(parent.id)!;
  expect(await resolveRequirementState(parent,goal,'opening')).toHaveProperty('state');
  const clause='请重新交付座位表和引用其编号的通知';
  const latest=`现在改在小厅。${clause}，其余不变。`;
  const pair={quotes:[clause],tests:['更新编号座位表','通知引用新表号'],handoffPairs:['1>2']};
  for(const bad of [{quotes:['座位表']},{quotes:['请另行交付']},{handoffPairs:[]},{handoffPairs:['1>1']},{tests:['相同','相同']}]){
    values={...pair,...bad};
    expect(await resolveRequirementState(live(),latest,'bad')).toHaveProperty('error');
  }
  values=pair;
  expect(await resolveRequirementState(live(),`${latest}${latest}`,'repeated')).toHaveProperty('error');
  calls=0;
  expect(await resolveRequirementState(live(),latest,'revision')).toHaveProperty('state');
  expect(calls).toBe(1);
  const state=readRequirementState(live())!;
  expect(state.items.map(i=>i.requirement)).toEqual([goal,clause,clause]);
  const parts:PlanItem[]=['table','notice'].map((key,i)=>({key,goal:key,route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:[1,i+2]}));
  expect(planCoverageProblem(parts,state)).toContain('handoff');
  parts[1]!.dependsOn=['table'];
  expect(planCoverageProblem(parts,state)).toBeNull();
});

for (const separate of [false,true]) test(`a consumer must quote the delivered upstream text even if its own draft repeats an altered passage (separate duty=${separate})`,async()=>{
  const quotes=['Write a heading and result',...(separate?['Use the delivered report']:[]),'Quote the heading and result verbatim in the response'];
  const goal=quotes.join('. ');
  const parent=createTask({goal,route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the reply'}],constraints:[],artifacts:[]}});
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'quote-consumer',async run(){
    return {output:{values:{product:'completed',quotes,tests:['Supply report',...(separate?['Receive report']:[]),'Quote both passages'],handoffPairs:['1>2'],internalQuoteCount:2,internalQuoteSource:quotes.at(-1)}}};
  }}}));
  const live=()=>db().task(parent.id)!;
  expect(await resolveRequirementState(parent,goal,'opening')).toHaveProperty('state');
  const parts:PlanItem[]=['report','reply'].map((key,i)=>({key,goal:quotes[i]!,route:'explore',effort:'quick',dependsOn:i?['report']:[],artifacts:[],covers:i && separate?[2,3]:[i+1]}));
  expect(createChildren(live(),parts)).toBeNull();
  const part=(key:string)=>db().children(parent.id).find(c=>c.planKey===`0:${key}`)!;
  const submit=async(key:string,text:string)=>{
    const task=part(key);db().finishInboxFor(task.id);
    await finish(task,null,text,false,authorise(task));
    coordinate(live());
  };
  const original='## Tickets\nFour more tickets were issued.';
  await submit('report',original);
  const packet=db().inbox(part('reply').id)[0]!.payload.context;
  const state=readRequirementState(live())!;
  const upstream=()=>quotationInput(live(),part('reply'),state);
  expect(upstream()).toBeNull();
  db().finishInboxFor(part('reply').id);
  expect(upstream()?.text).toBe(original);
  expect(quotationInput({...live(),renewals:1},part('reply'),state)).toBeNull();
  expect(quotationInput(live(),{...part('reply'),dependsOn:['0:other']},state)).toBeNull();
  expect(quotationInput(live(),part('reply'),{...state,host:{...state.host!,internalQuotes:{source:'another source',count:2}}})).toBeNull();
  expect(quotationInput(live(),part('reply'),{...state,host:{...state.host!,internalQuotes:{source:quotes[0]!,count:2}}})).toBeNull();
  if(separate){
    const other=readPlanRequirementMap(live())!;
    other.parts[0]!.requirementIds.push(3);
    const shared={...live(),meta:{...live().meta,[PLAN_REQUIREMENT_MAP_META]:JSON.stringify(other)}};
    expect(quotationInput(shared,part('reply'),state)).toBeNull();
  }
  db().patchTask(part('report').id,{result:'unseen edit'});
  expect(upstream()).toBeNull();
  db().patchTask(part('report').id,{result:original});
  expect(upstream()?.text).toBe(original);
  await submit('reply','Tickets\nWe issued four more.\n“Tickets” and “We issued four more.”');
  expect(part('reply')).toMatchObject({status:'queued',reworks:1});
  const pending=db().inbox(part('reply').id).filter(e=>e.status==='pending');
  expect(pending.map(e=>e.kind)).toEqual(['rework']);
  expect(pending[0]!.payload.context).toEqual(packet);
  expect(part('report')).toMatchObject({status:'done',reworks:0,result:original});
  await submit('reply','“Tickets” and “Four more tickets were issued.”');
  expect(part('reply').status).toBe('done');
});

test('a contradicted subtotal is returned to the producer before the dependent part starts',async()=>{
  const quotes=['Calculate total units','use that total to schedule delivery','retain the note'];
  const source='4 boxes, each has 7 units, 3 crates, each has 11 units, 5 loose units. '+quotes.join(', ');
  const parent=createTask({goal:source,route:'explore',effort:'standard',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the work.'}],constraints:[],artifacts:[]}});
  db().addThread({taskId:parent.id,author:'person',kind:'say',text:source,cardId:null,pointer:null,delivery:'sent'});
  setSemanticServiceForTest(new SemanticService({provider:{id:'subtotal',async run(){
    return {output:{values:{product:'completed',quotes,tests:['Supply inventory','Use inventory','Keep note'],handoffPairs:['1>2'],
      equationSource:quotes[0],activeSourceIds:['s1','s2','s3','s4','s5']}}};
  }},cacheTtlMs:0}));
  const live=()=>db().task(parent.id)!;
  expect(await resolveRequirementState(parent,source,'handoff-total')).toHaveProperty('state');
  const parts:PlanItem[]=['sum','schedule','note'].map((key,i)=>({key,goal:quotes[i]!,route:'explore',effort:'quick',dependsOn:i===1?['sum']:[],artifacts:[],covers:[i+1]}));
  expect(createChildren(live(),parts)).toBeNull();
  const part=(key:string)=>db().children(parent.id).find(c=>c.planKey===`0:${key}`)!;
  const submit=async (key:string,result:string)=>{
    const child=part(key);db().finishInboxFor(child.id);
    await finish(child,null,result,false,authorise(child));
    coordinate(live());
  };
  const pending=(key:string)=>db().inbox(part(key).id).filter(e=>e.status==='pending');
  const prefix='4 × 7 = 28\n3 × 11 = 33\nTotal: 28 + 33 + 5 = ';
  await submit('note','Separate note.');
  await submit('sum',prefix+'**67 units**');
  expect(part('sum')).toMatchObject({status:'queued',reworks:1});
  expect(pending('sum').map(e=>e.kind)).toEqual(['rework']);
  expect(pending('schedule')).toHaveLength(0);
  await submit('sum',prefix+'**66 units**');
  expect(part('sum').status).toBe('done');
  expect(pending('schedule')).toHaveLength(1);
  expect(JSON.stringify(pending('schedule')[0]?.payload)).toContain('66 units');
  expect(JSON.stringify(pending('schedule')[0]?.payload)).not.toContain('67 units');
  expect(part('note')).toMatchObject({status:'done',result:'Separate note.',reworks:0});
});

test('a shared instruction does not delegate the downstream decision to its producer',async()=>{
  const goal='Count available seats then let the booking team compare that count to requests. Report both findings. No external calls.';
  const parent=createTask({goal,route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check both findings'}],constraints:[],artifacts:[]}});
  setSemanticServiceForTest(new SemanticService({provider:{id:'shared-checks',async run(){
    return {output:{values:{product:'completed',quotes:[goal],tests:['Count seats','Compare demand','Report both findings','No external calls'],handoffPairs:['1>2']}}};
  }},cacheTtlMs:0}));
  expect(await resolveRequirementState(parent,goal,'shared')).toHaveProperty('state');
  expect(createChildren(db().task(parent.id)!,[
    {key:'count',goal:'Count available seats',route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:[1,3,4]},
    {key:'booking',goal:'Compare with 79 waiting customers',route:'explore',effort:'quick',dependsOn:['count'],artifacts:[],covers:[2,3,4]},
  ])).toBeNull();
  const state=(key:string)=>checkoutState(db().children(parent.id).find(t=>t.planKey===`0:${key}`)!,'explore')!.text;
  const first=state('count'),second=state('booking');
  expect(first).toContain('"produces":["Count seats"]');
  expect(second).toContain('"consumes":["Compare demand"]');
  expect(first).not.toContain('79 waiting');expect(first).not.toContain('Compare demand');
  for(const text of [first,second]) {
    expect(text).toContain('Report both findings');expect(text).toContain('No external calls');
    expect(text).toContain('only for your own assignment');
  }
  expect(checkoutState(db().task(parent.id)!,'plan')!.text).not.toContain('only for your own assignment');
});

test('an explicit handoff needs the actual producer to precede its consumer before dispatch',async()=>{
  const quotes=['Have the analyst issue a table','have the speaker cite its codes','check the setting separately'];
  const source=quotes.join(', ');
  const parent=createTask({goal:source,route:'explore',effort:'quick',cwd,shape:'orchestrated',meta:{deliveryCoverage:'1'},
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the work.'}],constraints:[],artifacts:[]}});
  const live=()=>db().task(parent.id)!;
  const extract=(handoffPairs:string[],excerpts=quotes)=>setSemanticServiceForTest(new SemanticService({provider:{id:'handoff',async run(){
    return {output:{values:{product:'completed',quotes:excerpts,tests:['Supply table','Cite its codes','Check setting'],handoffPairs}}};
  }},cacheTtlMs:0}));
  for(const bad of [['1>4'],['1'],['1>1'],['0>2'],['1>2>3']]) {
    extract(bad);
    expect(await resolveRequirementState(parent,source,'bad-handoff')).toHaveProperty('error');
  }
  extract(['1>2'],[quotes[0]!, 'invented handoff',quotes[2]!]);
  expect(await resolveRequirementState(parent,source,'bad-quote')).toHaveProperty('error');
  // One common source can contain both duties, with distinct checks.
  extract(['1>2'],[source]);
  expect(await resolveRequirementState(parent,source,'real-handoff')).toHaveProperty('state');
  const parts:PlanItem[]=['table','speech','setting'].map((key,i)=>({key,goal:key,route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:[i+1]}));
  expect(validatePlan(parts,parent)).toBeNull();
  for(const [index,from] of [[1,null],[0,'speech'],[1,'setting'],[2,'table']] as const){
    const plan=parts.map((p,i)=>i===index&&from?{...p,dependsOn:[from]}:p);
    expect(createChildren(live(),plan)).toContain('handoff');
    expect(db().children(parent.id)).toHaveLength(0);
  }
  const duties=readRequirementState(live())!;
  const renumbered={...duties,items:[duties.items[2]!,duties.items[0]!,duties.items[1]!].map((item,i)=>({...item,id:i+1}))};
  const moved=parts.map((p,i)=>({...p,covers:[(i+1)%3+1],dependsOn:i===1?['table']:[]}));
  expect(planCoverageProblem(moved,renumbered)).toBeNull();
  expect(planCoverageProblem(moved,duties)).toContain('handoff');
  const overlap=[parts[0]!,{...parts[1]!,dependsOn:['table'],covers:[1,2]},parts[2]!];
  expect(createChildren(live(),overlap)).toContain('handoff');
  expect(planCoverageProblem(overlap,duties)).toContain('1 in [table, speech]');
  expect(planCoverageProblem([{...parts[0]!,covers:[1,2]},...overlap.slice(1)],duties)).toContain('2 in [table, speech]');
  expect(db().children(parent.id)).toHaveLength(0);
  expect(createChildren(live(),[parts[0]!,{...parts[1]!,dependsOn:['table']},parts[2]!])).toBeNull();
  const children=db().children(parent.id);
  expect(children.filter(k=>db().inbox(k.id).some(e=>e.kind==='start')).map(k=>k.planKey).sort()).toEqual(['0:setting','0:table']);
  const more='Only shorten the speech, the table stays unchanged.';
  setSemanticServiceForTest(new SemanticService({provider:{id:'consumer-only',async run(){
    return {output:{values:{product:'completed',quotes:[more],tests:['Shorten speech'],handoffPairs:[]}}};
  }},cacheTtlMs:0}));
  expect(await resolveRequirementState(live(),more,'consumer-only')).toHaveProperty('state');
  expect(readRequirementState(live())?.host?.handoffs).toBeUndefined();
  expect(validatePlan([{...parts[1]!,covers:[1,2,3,4]}],live())).toBeNull();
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

test('a written update after a rejected plan returns to the planner without losing the note or repeating the old work',async()=>{
  const task=createTask({goal,shape:'orchestrated',route:'explore',effort:'standard',cwd,meta:{deliveryCoverage:'1'},
    contract:{artifacts:[],constraints:[],acceptance:[{id:'review',kind:'judge',rubric:'All comments'}]}});
  const state=await established(task);
  const part:PlanItem={key:'a',goal:'Review',route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:state.items.map(i=>i.id)};
  const live=()=>db().task(task.id)!;
  expect(createChildren(live(),[part])).toBeNull();
  const old=db().children(task.id)[0]!;
  db().finishInboxFor(old.id);
  db().transition(old.id,['queued'],'done',{result:'previous draft'});
  coordinate(live());
  const invalid=[{...part,covers:[1]}];
  const worker=planner([invalid,invalid,[part]]);
  setHarnesses([worker.installed]);
  const actor={device:'local',scope:'full'} as const;
  const amendment='Revise the comparison using the updated material.';
  const active=drain(task.id);
  message(task.id,amendment,'push',actor);
  await active;
  await drain(task.id);
  await drain(task.id);
  expect(live()).toMatchObject({status:'blocked',renewals:1});
  const card=db().cards({taskId:task.id,open:true})[0]!;
  expect(card.data?.retryChair).toBe('1');
  const update='Include the corrected period in the comparison.';
  intake(update,{taskId:task.id,followup:true},actor);
  await drain(task.id);
  expect(live().status).toBe('waiting_child');
  expect(worker.prompts[2]).toContain(update);
  expect(worker.prompts[2]).toContain(amendment);
  expect(db().notes(task.id,'queued')).toHaveLength(0);
  expect(db().children(task.id).map(c=>c.planKey).sort()).toEqual(['0:a','1:a']);
  expect(db().task(old.id)).toMatchObject({status:'done',result:'previous draft'});
  expect(()=>answerCard(card.id,'retry',null,actor)).toThrow();
});

test('a failed requirements read retries once from its own card and refuses a superseded card', async () => {
  const task = strictParent();
  const actor = {device:'local', scope:'full'} as const;
  const parts: PlanItem[] = [{key:'a',goal:'Process every comment',route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:lines.map((_,i)=>i+1)}];
  const harness = planner([parts]);
  setHarnesses([harness.installed]);
  setSemanticServiceForTest(new SemanticService({provider:{id:'read-failure',async run(){throw new SemanticProviderError('invalid-output','invalid',false);}}}));
  db().enqueue(task.id,'start',{},`start:${task.id}`);
  await drain(task.id);
  const card = db().cards({taskId:task.id,open:true})[0]!;
  expect(card.data?.retryRequirements).toBeTruthy();
  expect(db().children(task.id)).toHaveLength(0);
  expect(harness.prompts).toHaveLength(0);
  expect(() => answerCard(card.id,'retry','changed',actor)).toThrow();
  setSemanticServiceForTest(new SemanticService({provider:extraction(),cacheTtlMs:0}));
  answerCard(card.id,'retry',null,actor);
  await drain(task.id);
  expect(harness.prompts).toHaveLength(1);
  expect(db().task(task.id)?.status).toBe('waiting_child');
  expect(() => answerCard(card.id,'retry',null,actor)).toThrow();
  expect(db().children(task.id)).toHaveLength(1);
});

test('a correction during synthesis preparation returns to the planning boundary before executing the stale draft', async () => {
  const task = createTask({goal, shape:'orchestrated', route:'explore', effort:'standard', cwd, meta:{deliveryCoverage:'1'},
    contract: {artifacts:[], constraints:[], acceptance:[{id:'review',kind:'judge',rubric:'All comments'}]}});
  const state = await established(task);
  const root = db().task(task.id)!;
  expect(createChildren(root,[{key:'first',goal:'Review',route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:state.items.map(i=>i.id)}])).toBeNull();
  const child = db().children(task.id)[0]!;
  db().finishInboxFor(child.id);
  db().transition(child.id,['queued'],'done',{result:'previous version'});
  coordinate(db().task(task.id)!);
  const worker = planner([[]]);
  setHarnesses([worker.installed]);
  const active = drain(task.id);
  const change = 'Recheck the revised denominator.';
  message(task.id,change,'push',{device:'local',scope:'full'});
  await active;
  expect(db().task(task.id)).toMatchObject({status:'queued',renewals:1});
  expect(worker.prompts).toHaveLength(0);
  expect(db().inbox(task.id).filter(event=>event.kind==='start' && event.status==='pending').map(event=>event.payload.evidence)).toEqual([expect.stringContaining(change)]);
});

test('a follow-up after a completed plan refreshes the brief before continuing and leaves the dispatched work intact', async () => {
  const task = strictParent();
  const state = await established(task);
  expect(createChildren(db().task(task.id)!, [{key:'first', goal:'Review the draft', route:'explore', effort:'quick', dependsOn:[], artifacts:[], covers:state.items.map(i=>i.id)}])).toBeNull();
  const child = db().children(task.id)[0]!;
  db().finishInboxFor(child.id);
  db().transition(child.id, ['queued'], 'done', {result:'original part'});
  coordinate(db().task(task.id)!);
  db().finishInboxFor(task.id);
  setHarnesses([scriptedReviewer().installed]);
  const root = db().task(task.id)!;
  await finish(root,null,'All comments addressed.',true,authorise(root));
  expect(db().task(root.id)?.status).toBe('done');
  const latest = 'Update the limitation in the final answer.';
  const worker = planner([[]]);
  setHarnesses([worker.installed]);
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'continuation',async run(){
    return {output:{values:{product:'completed',quotes:[latest],tests:['Updated limitation']}}};
  }}}));
  intake(latest, {taskId:task.id, followup:true}, {device:'local',scope:'full'});
  await drain(task.id);
  const revised = db().task(task.id)!;
  expect(readRequirementState(revised)?.items.at(-1)?.requirement).toBe(latest);
  expect(revised.statusReason).not.toBe('talk-source-invalid');
  expect(worker.prompts[0]).toContain(latest);
  expect(db().children(task.id).filter(k=>k.planKey).map(k=>k.result)).toEqual(['original part']);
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

test('a complete scenario input in the secondary index stays conditional on an initial Task',async()=>{
  const request='Simulate a replay, use round 2, report the key';
  const task=createTask({goal:request,route:'explore',shape:'orchestrated',effort:'standard',cwd,meta:{deliveryCoverage:'1'}});
  db().addThread({taskId:task.id,kind:'say',author:'person',cardId:null,pointer:null,delivery:'sent',text:request});
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'conditional-index',async run(){
    return {output:{values:{product:'completed',quotes:[request],tests:['Report the replay key'],activeSourceIds:['s1'],activeFacts:[],assumptions:['use round 2']}}};
  }}}));
  const result=await resolveRequirementState(task,request,'attempt');
  expect('state' in result && result.state.host?.facts).toEqual([]);
  expect('state' in result && result.state.host?.assumptions).toHaveLength(1);
});

test('the existing repair rejects retired and incoming operands as historical outcomes',async()=>{
  const request='Update the two counts';
  for (const [invalid,reply,ok] of [['s2',[],true],['s3',[],true],['s2',['sold 6'],false],['s2',['made up'],false]] as const) {
    const task=createTask({goal:request,route:'explore',shape:'orchestrated',effort:'standard',cwd,meta:{deliveryCoverage:'1'}});
    const row={taskId:task.id,kind:'say' as const,author:'person' as const,cardId:null,pointer:null,delivery:'sent' as const};
    db().addThread({...row,text:'Received 15, sold 6'});
    const text='Actually sold 8, update both counts';
    const chairEdit=bindEdit(effectiveConversation(task)!.inputs,text,{operation:'replace',previous:'sold 6',replacement:'Actually sold 8'})!;
    const note=db().putNote({id:'note-'+task.id,taskId:task.id,text,chairEdit,correctionScope:'conversation',mode:'push',status:'read',device:'local',createdAt:Date.now(),readAt:Date.now()});
    db().addThread({...row,text,frame:{decision:'continue',taskId:task.id,reason:'explicit',confidence:1,alt:null,noteId:note.id}});
    const prompts:string[]=[];
    setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'old-input',async run({request:input}) {
      prompts.push(input.text);
      const repair=JSON.parse(input.text).sourceRoleConflict;
      return {output:{values:{product:'completed',quotes:[request],tests:['Show both counts'],activeFacts:['Received 15','Actually sold 8'],
        ...(repair ? {priorResultQuotes:reply} : {priorResultIds:[invalid]})}}};
    }}}));
    const result=await resolveRequirementState(task,request,'attempt');
    expect(prompts).toHaveLength(2);
    expect(JSON.parse(prompts[1]!).sourceRoleConflict).toMatchObject({ids:[invalid],eligibleHistory:['s1']});
    if (ok) {
      expect('state' in result && result.state.host?.facts).toHaveLength(2);
      expect('state' in result && result.state.host?.priorResults).toBeUndefined();
    } else expect(result).toHaveProperty('error');
  }
});

for (const repaired of [true, false, 'quoted','unbound','duplicate','partial','active'] as const) test(`a correction retry identifies inputs also used as historical output (repaired=${repaired})`, async () => {
  const request = 'Report the remaining inventory';
  const task = createTask({goal:request,route:'explore',shape:'orchestrated',effort:'standard',cwd,meta:{deliveryCoverage:'1'}});
  const row = {taskId:task.id,kind:'say' as const,author:'person' as const,cardId:null,pointer:null,delivery:'sent' as const};
  db().addThread({...row,text:'Received 15, sold 6, remaining 9'});
  const text = 'Actually sold 8, recalculate the rest';
  const chairEdit = bindEdit(effectiveConversation(task)!.inputs,text,{operation:'replace',previous:'sold 6',replacement:'Actually sold 8'})!;
  const note = db().putNote({id:'correct',taskId:task.id,text,chairEdit,correctionScope:'conversation',mode:'push',status:'read',device:'local',createdAt:Date.now(),readAt:Date.now()});
  db().addThread({...row,text,frame:{decision:'continue',taskId:task.id,reason:'explicit',confidence:1,alt:null,noteId:note.id}});
  const prompts:string[] = [];
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'conflicting-roles',async run({request:input}) {
    prompts.push(input.text);
    const fixed = repaired && !!JSON.parse(input.text).sourceRoleConflict;
    const quoted = typeof repaired==='string' && fixed;
    return {output:{values:{product:'completed',quotes:[request],tests:['Compute the remaining inventory'],supersededSourceIds:['s2'],
      ...(quoted ? {priorResultQuotes:[repaired==='unbound'?'remaining 10':'remaining 9'],...(repaired==='active'?{activeSourceIds:['s3']}:{})} : {activeSourceIds:fixed ? ['s1','s4'] : ['s1','s3','s4'],priorResultIds:fixed ? ['s3'] : ['s1']}),
      activeFacts:fixed ? ['Received 15','Actually sold 8',...(repaired==='duplicate'?['remaining 9']:repaired==='partial'?['ning 9']:[])] : ['Received 15','remaining 9','Actually sold 8']}}};
  }}}));
  const result = await resolveRequirementState(task,text,'attempt');
  expect(prompts).toHaveLength(2);
  expect(JSON.parse(prompts[0]!)).not.toHaveProperty('sourceRoleConflict');
  expect(JSON.parse(prompts[1]!).sourceRoleConflict).toMatchObject({ids:['s1'], originalSequence:[
    {quote:'Received 15',position:'before'}, {quote:'sold 6',position:'replaced'}, {quote:'remaining 9',position:'after'},
  ],replacement:'Actually sold 8'});
  if (repaired===true || repaired==='quoted' || repaired==='duplicate') {
    expect('state' in result && result.state.host?.priorResults).toHaveLength(1);
    expect('state' in result && result.state.host?.facts).toHaveLength(2);
  } else {
    expect(result).toMatchObject({error:'Host input quotes or calculation dependencies do not match the current source.'});
    expect(readRequirementState(db().task(task.id)!)).toBeNull();
  }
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

test('a consumed synthesis is replaced exactly once after repair, including after restart', async () => {
  const file = join(cwd, 'queue.sqlite');
  useStore(new Store(file));
  seedTemplates();
  const task = strictParent();
  const state = await established(task);
  const part: PlanItem = { key: 'count', goal: 'Count', route: 'explore', effort: 'quick', dependsOn: [], artifacts: [], covers: state.items.map(x => x.id) };
  expect(createChildren(db().task(task.id)!, [part], undefined, 'original-request')).toBeNull();
  const [child] = db().children(task.id);
  db().finishInboxFor(child!.id);
  db().transition(child!.id, ['queued'], 'done', {result: 'old count'});
  coordinate(db().task(task.id)!);
  const first = db().claimInbox(task.id);
  expect(first.filter(e => e.payload.synthesis)).toHaveLength(1);
  expect(db().db.query('SELECT dedupe FROM inbox WHERE task_id=? AND kind=?').get(task.id, 'start')).toEqual({dedupe:`synthesize:${task.id}:0`});
  db().finishInbox(first.map(e => e.id));
  setHarnesses([scriptedReviewer(30).installed]);
  const firstResult = db().task(task.id)!;
  await finish(firstResult, null, 'All comments addressed.', true, authorise(firstResult));
  expect(db().task(child!.id)?.status).toBe('queued');
  db().finishInboxFor(child!.id);
  db().transition(child!.id, ['queued'], 'done', {result: 'corrected count'});
  db().close(); useStore(new Store(file));
  const waiting = db().task(task.id)!;
  coordinate(waiting);
  coordinate(waiting);
  const next = db().claimInbox(task.id).filter(e => e.payload.synthesis);
  expect(next).toHaveLength(1);
  expect(next[0]?.traceId).toBe('original-request');
  expect(JSON.stringify(next[0]?.payload)).toContain('corrected count');
  expect(JSON.stringify(next[0]?.payload)).not.toContain('old count');
  setHarnesses([scriptedReviewer().installed]);
  const repaired = db().task(task.id)!;
  await finish(repaired, null, 'All comments addressed.', true, authorise(repaired));
  expect(db().task(task.id)?.status).toBe('done');
  expect(db().checks(task.id).map(check => check.ok)).toEqual([false,true]);
});

test('a read-only execution receipt is attempt-bound and checks tool counts even on superseded parts', () => {
  const task = createTask({goal, shape:'orchestrated',route:'explore',effort:'standard',cwd,
    meta:{deliveryCoverage:'1',pendingAttempt:'current',pendingResult:'revised answer'}});
  const prior = createTask({goal:'initial',route:'explore',effort:'quick',parent:task,planKey:'0:a',cwd});
  db().putRun(makeRun(task.id,{attemptId:'current',harness:'pi',outcome:'pass'}));
  const part = makeRun(prior.id,{attemptId:'earlier',harness:'pi',outcome:'pass',toolCalls:1});
  db().putRun(part);
  const proof = () => executionEvidence({...task,renewals:1},'current');
  expect(proof()).not.toContain('[plan-');
  db().event(prior.id,part.id,{kind:'tool',phase:'start',name:'team_inbox',id:'read',input:'private task argument'});
  expect(proof()).toContain('[plan-');
  expect(proof()).not.toContain('private task argument');
  expect(executionEvidence(task,'other')).not.toContain('[plan-');
  db().putRun({...part,toolCalls:2});
  db().event(prior.id,part.id,{kind:'tool',phase:'start',name:'write',id:'write',input:'file'});
  expect(proof()).not.toContain('[plan-');
});

test('rechecking a saved plan keeps the original read-only receipt only for that authorized draft', () => {
  const task = createTask({goal,shape:'orchestrated',route:'explore',effort:'standard',cwd,
    meta:{deliveryCoverage:'1',pendingResult:'revised answer',pendingAttempt:'initial'}});
  const child = createTask({goal:'prepare figures',route:'explore',effort:'quick',parent:task,planKey:'0:a',cwd});
  const producer = db().putRun(makeRun(task.id,{attemptId:'initial',harness:'pi',outcome:'pass',brief:captureBrief(task)}));
  const part = db().putRun(makeRun(child.id,{attemptId:'earlier',harness:'pi',outcome:'pass'}));
  const proof = producerProof(task,producer,'revised answer')!;
  expect(proof.text).toContain('[plan-');
  const retry = {...task,meta:{...task.meta,pendingAttempt:'retry',pendingProducerRun:producer.id,pendingProducerProof:proof.fingerprint}};
  db().putRun(makeRun(task.id,{attemptId:'retry',purpose:'verify',harness:'pi',outcome:'no-verdict'}));
  expect(executionEvidence(retry,'retry')).toBe(proof.text);
  expect(executionEvidence(retry,'initial')).not.toContain('[plan-');
  const changes: Record<string,string>[] = [{pendingResult:'other'},{pendingProducerProof:'stale'},{actorDevice:'new'},{deliveryRequirements:'changed'}];
  for (const change of changes) {
    expect(executionEvidence({...retry,meta:{...retry.meta,...change}},'retry')).not.toContain('[plan-');
  }
  expect(executionEvidence({...retry,renewals:1},'retry')).not.toContain('[plan-');
  expect(executionEvidence({...retry,goal:'new goal'},'retry')).not.toContain('[plan-');
  db().putRun({...part,toolCalls:1});
  db().event(child.id,part.id,{kind:'tool',phase:'start',name:'write',id:'write',input:'untrusted'});
  expect(executionEvidence(retry,'retry')).not.toContain('[plan-');
});

test('a real settled part repairs under a fresh authorized child while its old instance stays closed', async () => {
  const task = strictParent();
  const state = await established(task);
  expect(createChildren(db().task(task.id)!,[{key:'a',goal:'Review all comments',route:'explore',effort:'quick',dependsOn:[],artifacts:[],covers:state.items.map(i=>i.id)}],undefined,'repair-trace')).toBeNull();
  const first = db().children(task.id)[0]!;
  db().finishInboxFor(first.id);
  settle(first.id,'done','delivered',{result:'The initial report about the comments.'});
  expect(childBot(first.id)?.status).toBe('done');
  coordinate(db().task(task.id)!);
  db().finishInboxFor(task.id);
  setHarnesses([scriptedReviewer(30).installed]);
  const root = db().task(task.id)!;
  await finish(root,null,'All comments addressed.',true,authorise(root));
  const next = db().children(task.id).filter(k=>k.planKey==='0:a');
  expect(next).toHaveLength(1);
  const repair = next[0]!;
  expect(childGate(repair).ok).toBe(true);
  expect(repair.id).not.toBe(first.id);
  expect(childBot(first.id)?.status).toBe('done');
  expect(db().task(first.id)).toMatchObject({status:'done',result:'The initial report about the comments.'});
  expect(readPlanRequirementMap(db().task(task.id)!)?.parts[0]?.taskId).toBe(repair.id);
  expect(db().inbox(repair.id).filter(e=>e.status==='pending').map(e=>[e.kind,e.traceId])).toEqual([['rework','repair-trace']]);
  db().finishInboxFor(repair.id);
  settle(repair.id,'done','repaired',{result:'The corrected report for all comments.'});
  coordinate(db().task(task.id)!);
  const synthesis = db().claimInbox(task.id).filter(e=>e.payload.synthesis);
  expect(synthesis).toHaveLength(1);
  expect(JSON.stringify(synthesis)).toContain('The corrected report');
  expect(JSON.stringify(synthesis)).not.toContain('The initial report');
});

test('upstream rework waits for fresh dependencies and preserves an independent branch', async () => {
  const task = strictParent();
  await established(task);
  const part = (key: string, dependsOn: string[], covers: number[]): PlanItem => ({key, goal: key, route:'explore',effort:'quick',dependsOn,artifacts:[],covers});
  const plan = [part('report',['analysis'],[28]),part('analysis',['data'],[29]),part('data',[],[30]),part('background',[],Array.from({length:27},(_,i)=>i+1))];
  expect(createChildren(db().task(task.id)!,plan)).toBeNull();
  const kids = db().children(task.id);
  const kid = (key: string) => db().task(kids.find(c => c.planKey === `0:${key}`)!.id)!;
  const complete = (key: string, result: string) => {
    const child = kid(key);
    db().finishInboxFor(child.id);
    db().transition(child.id, ['queued'], 'done', {result});
    coordinate(db().task(task.id)!);
  };
  for (const key of ['data','background','analysis','report']) complete(key, `old ${key}`);
  db().finishInboxFor(task.id);
  setHarnesses([scriptedReviewer(30).installed]);
  const root = db().task(task.id)!;
  await finish(root,null,'All comments addressed.',true,authorise(root));
  const pending = (key: string) => db().inbox(kid(key).id).filter(e => e.status === 'pending');
  expect(kid('background')).toMatchObject({status:'done',result:'old background'});
  expect(kid('analysis')).toMatchObject({status:'queued',result:null});
  expect(kid('report')).toMatchObject({status:'queued',result:null});
  expect(pending('data').map(e=>e.kind)).toEqual(['rework']);
  expect([...pending('analysis'),...pending('report')]).toHaveLength(0);
  complete('data','fresh data');
  coordinate(db().task(task.id)!);
  expect(pending('analysis')).toHaveLength(1);
  expect(JSON.stringify(pending('analysis'))).toContain('fresh data');
  expect(pending('report')).toHaveLength(0);
  complete('analysis','fresh analysis');
  expect(JSON.stringify(pending('report'))).toContain('fresh analysis');
  complete('report','fresh report');
  const final = db().claimInbox(task.id).filter(e=>e.payload.synthesis);
  expect(final).toHaveLength(1);
  expect(JSON.stringify(final[0]!.payload)).toContain('old background');
  expect(JSON.stringify(final[0]!.payload)).not.toMatch(/old (analysis|report|data)/);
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

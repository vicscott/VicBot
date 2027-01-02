import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedKnowledge } from "../evals/knowledge/gold";
import { digestFromBundle, sourceStates } from "../src/consistency";
import { buildBundle, type Bundle } from "../src/context/bundle";
import { forgetTopic, refreshTopic, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";

let root: string;
let home: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vic-turn-context-"));
  process.env.VICBOT_MEMORY_DIR = home;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  root = seedKnowledge(42).conversations[0]!.root;
  db().patchTask(root, { role: "explore", meta: { project: "study" } });
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
  rmSync(home, { recursive: true, force: true });
});

function decide(text: string) {
  const row = db().addThread({ taskId: root, author: "person", kind: "say", delivery: "sent", pointer: null, cardId: null, text });
  refreshTopic(root, { eventId: `decision-${row.id}` });
  return String(row.id);
}

import { prepareContext, contextOperation, contextCurrent } from '../src/context/manager';
import { contextTools, validateReader, hostReaders, readStatus } from '../src/harness/pi-contract';
import { captureCallReads } from '../src/governance/read-ledger';
import { policyFor } from '../src/engine/policy';

test('context receipts bind only the rows exposed by the script and never store their text',async()=>{
  const first=decide('登记 61 份');
  const last=decide('复核 47 份');
  const snapshot=prepareContext(db().task(root)!,'request','attempt','policy')!;
  for(const [name,args,ids] of [
    ['context_handoff',{},[]],['context_search',{query:'复核'},[last]],
    ['context_expand',{row:Number(first)},[first]],['context_search',{query:'不存在'},[]],
  ] as const){
    const reads:unknown[]=[];
    await captureCallReads(()=>contextOperation(snapshot,name,args),items=>reads.push(...items));
    expect(reads).toEqual(ids.map(id=>({kind:'message',id,version:String(db().threadRow(Number(id))!.ts)})));
  }
});

test('Code Mode reads are scoped, proposals are inert, and edits or project changes invalidate the base',()=>{
  const row=Number(decide('本组复核完剩51份'));
  const snapshot=prepareContext(db().task(root)!,'request','attempt','policy')!;
  const version=snapshot.version;
  const policy=policyFor('quick','read',{cost:0,minutes:1,toolCalls:10},false,'read');
  for(const name of Object.keys(contextTools)) {
    expect(hostReaders([name],policy)).toContain(name);
    expect(()=>validateReader(name,{},false)).toThrow();
    const args=name==='context_propose'?{row,version,quote:'51份'}:name==='context_expand'?{row}:['context_search','context_resolve'].includes(name)?{query:'51份'}:{};
    validateReader(name,args,true);
    const result=contextOperation(snapshot,name,args);
    expect(readStatus(name,JSON.stringify({ok:true,tool:name,result}))).toBe('ok');
    if(name==='context_propose') expect(result).toMatchObject({committed:false});
  }
  expect(contextCurrent(snapshot)).toBe(true);
  expect(()=>contextOperation(snapshot,'context_expand',{row:row+1000})).toThrow();
  expect(()=>contextOperation(snapshot,'context_propose',{row,version,quote:'49份'})).toThrow();
  decide('改成49份');
  expect(contextCurrent(snapshot)).toBe(false);
  const updated=prepareContext(db().task(root)!,'request','attempt','policy')!;
  db().patchTask(root,{meta:{project:'other'}});
  expect(()=>contextOperation(updated,'context_history',{})).toThrow();
});

function render(role: "triage" | "explore") {
  return buildBundle({ task: { ...db().task(root)!, role }, template: pick(role), kind: "bundle", ask: "按之前的决定继续" });
}
function digest(bundle: Bundle, rootId = root) {
  return digestFromBundle({ rootId, ask: bundle.ask, obtained: bundle.obtained, provided: bundle.provided });
}

for (const role of ["triage", "explore"] as const) {
  test(`${role} checks the revision it selected even after the topic is rebuilt`, () => {
    const first = decide("决定：主分析样本量改用 n=41。");
    const before = render(role);
    const old = topicForRoot(root)!;
    expect(before.obtained.decisionSnapshot?.revision).toBe(old.revision);
    expect(before.obtained.decisions).toEqual([first]);
    expect(forgetTopic(old.topicId)).toBe(true);
    expect(topicForRoot(root)).toBeNull();
    expect(digest(before).decisions).toMatchObject([{ ref: first, state: "current", value: "41" }]);
    const second = decide("决定：主分析样本量更正为 n=58。");
    const after = render(role);
    expect(after.obtained.decisions).toEqual([second]);
    expect(digest(after).decisions.filter(f => f.state === "current").map(f => f.value)).toEqual(["58"]);
    expect(digest(before).decisions.map(f => f.value)).toEqual(["41"]);
    expect(sourceStates(digest(before)).decisions[0]?.state).toBe("provided");
    expect(digest(before, "unrelated-root").decisions).toEqual([]);
    expect(digest({ ...before, obtained: { ...before.obtained, decisions: [] } }).decisions).toEqual([]);
  });
}

test("a project move invalidates the previous scope for new turn decisions", () => {
  decide("决定：主分析样本量改用 n=41。");
  expect(render("explore").obtained.decisions).toHaveLength(1);
  db().patchTask(root, { meta: { project: "different-study" } });
  for (const role of ["triage", "explore"] as const) {
    const next = render(role);
    expect(next.obtained.decisions).toEqual([]);
    expect(next.obtained.decisionSnapshot).toBeUndefined();
    expect(digest(next).decisions).toEqual([]);
  }
});

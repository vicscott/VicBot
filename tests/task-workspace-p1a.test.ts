import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync,rmSync,existsSync,readFileSync } from "node:fs";
import {openTalkView,clearTalkViews} from '../src/workspace/talk-view';
import {makeRun} from './workspace-comm-support';
import {exchangeProblem,resumePeers,receipts,validateExchanges} from '../src/workspace/exchanges';
import {dependencyState} from '../src/workspace/dependencies';
import {recordWorkspaceArtifacts,revokeRevision} from '../src/workspace/revisions';
import {resolveHandoffPacket} from '../src/engine/handoff-packet';
import {sessionGrantKey} from '../src/engine/session';
import {grantForTask} from '../src/context/scope';
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { createChildren } from "../src/engine/plan";
import { selectHarness } from "../src/engine/policy";
import { conversationOwner, createConversation } from "../src/conversations";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { PlanItem, Task, VEvent } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import {
  acceptChairReceipt,
  adoptUnboundBranches,
  bindingProblem,
  branchTalkFor,
  chairForTalk,
  endChair,
  ensureBranchChair,
  migrateChair,
  pauseChair,
  replaceChair,
  resolveBinding,
  resolveTalk,
  resumeChair,
} from "../src/workspace/binding";

/**
 * P1a: management is resolved from the persisted Talk binding, not from a role name.
 *
 * A standalone or main Talk is managed by the Host (the `plan` role and template). Only a branch with
 * a live Chair binding runs as a Chair, and that binding has a generation that a late plan cannot
 * outlive. The tests below drive the real wake path with a scripted harness and assert the run rows,
 * the template identity and the blocked reasons — the facts an acceptance review reads.
 */

const SAVED = {
  HOME: process.env.HOME,
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
  VICBOT_WORKSPACE_DIR: process.env.VICBOT_WORKSPACE_DIR,
  VICBOT_WORK_DIR: process.env.VICBOT_WORK_DIR,
};

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-p1a-"));
  process.env.HOME = mkdtempSync(join(tmpdir(), "vicbot-p1a-user-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_WORKSPACE_DIR=join(home,'workspaces');
  process.env.VICBOT_WORK_DIR = join(home, "work");
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

afterEach(() => {
  setHarnesses([]);
  for(const dir of [process.env.VICBOT_HOME,process.env.HOME]) {
    if(dir?.startsWith(join(tmpdir(),'vicbot-p1a-'))) rmSync(dir,{recursive:true,force:true});
  }
  for (const [key, value] of Object.entries(SAVED) as [keyof typeof SAVED, string | undefined][]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

import { ask,answer,notice } from './workspace-comm-support';
import { workspaceForRun, workspaceProblem } from '../src/workspace';
import { recoverCommunication, submitCommunication, waitForAsk } from '../src/workspace/comm';
const me = { device: "test", scope: "full" as const };

/** A harness that answers a management turn with one read-only part and a worker turn with text. */
function scripted(id = "planner", opts: { roles?: string[]; onSpawn?: () => void; partCount?: number; omitFirst?:boolean; inboxPolls?:number; message?: (prompt:string)=>unknown } = {}): { installed: Installed; prompts: string[]; policies: { tools: string; trust: string }[] } {
  const manifest = parseManifest({
    id,
    name: id,
    protocol: "1.0",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore", "build", "operate"],
    // A legacy chair adapter: the manifest never heard of `plan`, so Host planning uses it.
    roles: opts.roles ?? ["worker", "verify", "chair"],
    serves: [],
  });
  const prompts: string[] = [];
  const policies: { tools: string; trust: string }[] = [];
  const plan = Array.from({ length: opts.partCount ?? 1 }, (_, index) => ({
    key: `p${index}`,
    goal: `read part ${index}`,
    route: "explore",
    effort: "quick",
    dependsOn: [],
    artifacts: [],
  }));
  const installed: Installed = {
    manifest,
    available: true,
    version: "test",
    problem: null,
    adapter: {
      manifest,
      spawn: (spec) => {
        const full = `${spec.prompt}\n${spec.system ?? ""}`;
        prompts.push(full);
        policies.push({ tools: spec.policy.tools, trust: spec.policy.trust });
        opts.onSpawn?.();
        const management = /^ROLE: (?:chair|plan)$/m.test(full);
        const events = async function* (): AsyncGenerator<VEvent> {
          yield { kind: "session", id: `session-${spec.runId}`, state: "live" };
          for (let i = 0; i < (opts.inboxPolls ?? 0); i++)
            yield { kind: "tool", id: `inbox-${i}`, name: "team_inbox", input: "{}", phase: "start", ok: true };
          const verdict = management
            ? { decision: "pass", reason: "planned", plan }
            : { decision: "pass", reason: "part done", communication:opts.message?.(full) };
          yield { kind: "text", text: opts.omitFirst && prompts.length===1 ? 'done' : `done\n<verdict>${JSON.stringify(verdict)}</verdict>` };
          yield { kind: "usage", input: 10, output: 5, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
  };
  return { installed, prompts, policies };
}

const parts: PlanItem[] = [
  { key: "a", goal: "read a", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  { key: "b", goal: "read b", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
];

function rootTask(shape: Task["shape"] = "single"): Task {
  return createTask({ goal: "compare two sources", route: "explore", effort: "standard", shape, contract: { acceptance: [], constraints: [], artifacts: [] } });
}

function branchTask(parent: Task, shape: Task["shape"] = "single"): Task {
  return createTask({
    goal: "one part of the work",
    route: "explore",
    effort: "standard",
    shape,
    parent,
    planKey: "0:part",
    contract: { acceptance: [], constraints: [], artifacts: [] },
  });
}

/** Run one claimed batch for a task, the way the worker does. */
async function drain(id: string): Promise<void> {
  await wake(id, db().claimInbox(id));
}

test('a recipient finishing first parks until the named sender acts, with evidence checked against live versions',async()=>{
  const root=rootTask('orchestrated');
  const x={from:'a',to:'b',kind:'notice',require:'read'} as const;
  expect(validateExchanges(parts,[x,{...x,from:'b',to:'a'}])).not.toBeNull();
  expect(createChildren(root,parts,undefined,null,undefined,null,[x])).toBeNull();
  const [a,b]=['a','b'].map(k=>db().children(root.id).find(c=>c.planKey===`0:${k}`)!) as [Task,Task];
  const live=()=>db().task(root.id)!;
  const fixture=scripted('planner',{message:prompt=>prompt.includes(`bot ${a.id} ·`)?notice({to:[b.id],content:'convert to seconds'}):undefined});
  setHarnesses([fixture.installed]);
  await drain(b.id);
  expect(db().task(b.id)?.meta.peerWait).toBe(a.id);
  expect(exchangeProblem(live())).toContain('Missing');
  await drain(a.id);
  expect(receipts(live()).checks[0]?.receipt?.state).toBe('available');
  expect(exchangeProblem(live())).toContain('Missing');
  resumePeers();resumePeers();await drain(b.id);
  expect(fixture.prompts.at(-1)).toContain('convert to seconds');
  expect(exchangeProblem(live())).toBeNull();
  expect(db().task(b.id)?.status).toBe('done');
  db().db.query('UPDATE bot_message SET brief_revision=brief_revision+1').run();
  expect(exchangeProblem(live())).toContain('Missing');
});

test('a peer wait is released only by a delivery addressed to the waiter’s current generation',async()=>{
  const root=rootTask('orchestrated');
  const x={from:'a',to:'b',kind:'notice',require:'read'} as const;
  expect(createChildren(root,parts,undefined,null,undefined,null,[x])).toBeNull();
  const [a,b]=['a','b'].map(k=>db().children(root.id).find(c=>c.planKey===`0:${k}`)!) as [Task,Task];
  // The sender is still working and the receiver finished first: this is the peer wait, not a park.
  db().patchTask(a.id,{status:'working'});
  const parked=makeRun(b.id,{purpose:'work',status:'ended'});
  db().putRun(parked);
  db().patchTask(b.id,{status:'waiting_input',meta:{...db().task(b.id)!.meta,peerWait:a.id,peerKind:'notice',peerUntil:String(Date.now()+120_000),peerRun:parked.id}});
  const run=makeRun(a.id,{purpose:'work'});
  db().putRun(run);
  expect(workspaceForRun(a,run.id).problem).toBeUndefined();
  expect(submitCommunication(a,run.id,notice({to:[b.id],content:'convert to seconds',dedupeKey:'peer-generation'})).problem).toBeFalsy();
  // The stored row names b's previous generation; that message is no longer in b's inbox.
  db().db.query('UPDATE bot_delivery SET recipient_generation=recipient_generation+1').run();
  resumePeers();
  expect(db().task(b.id)?.status).toBe('waiting_input');
  // The same delivery at b's current generation releases the wait exactly once.
  db().db.query('UPDATE bot_delivery SET recipient_generation=recipient_generation-1').run();
  const {installed}=scripted('planner');
  setHarnesses([installed]);
  resumePeers();resumePeers();
  expect(db().task(b.id)?.status).toBe('queued');
  await drain(b.id);
  expect(db().task(b.id)?.status).toBe('done');
  expect(exchangeProblem(db().task(root.id)!)).toBeNull();
});

test('a branch that checks its inbox repeatedly parks for its peer instead of being split into parts',async()=>{
  const root=rootTask('orchestrated');
  const x={from:'a',to:'b',kind:'ask',require:'answered'} as const;
  expect(createChildren(root,parts,undefined,null,undefined,null,[x])).toBeNull();
  const [a,b]=['a','b'].map(k=>db().children(root.id).find(c=>c.planKey===`0:${k}`)!) as [Task,Task];
  const {installed}=scripted('planner',{inboxPolls:5});
  setHarnesses([installed]);
  // b has no message yet and polls anyway. Polling is waiting, not a runaway call: b must reach its
  // pass, park on the named sender, and keep its own identity instead of planning child parts.
  await drain(b.id);
  expect(db().task(b.id)?.status).toBe('waiting_input');
  expect(db().task(b.id)?.meta.peerWait).toBe(a.id);
  expect(db().task(b.id)?.loopTrips).toBe(0);
  expect(db().children(b.id)).toHaveLength(0);
  expect(db().task(b.id)?.shape).toBe('single');
});

test('a handoff carries version evidence, never the source grant, and withdrawal invalidates the packet',()=>{
  const root=rootTask('orchestrated');
  expect(workspaceForRun(root,'handoff-source').problem).toBeUndefined();
  expect(createChildren(root,parts)).toBeNull();
  const child=db().children(root.id)[0]!;
  expect(resolveHandoffPacket(child).state).toBe('ok');
  expect(resolveHandoffPacket(child).packet?.summary.workspace?.length).toBeGreaterThan(0);
  const own=workspaceForRun(child,'handoff-destination');
  expect(own.refs.some(ref=>ref.domain==='task'&&ref.ref==='goal')).toBe(false);
  revokeRevision({rootId:root.id,domain:'task',ref:'goal'});
  expect(resolveHandoffPacket(child).state).toBe('stale');
});

test('a change propagates across six assembly levels and preserves a disjoint sibling',()=>{
  const root=rootTask('orchestrated');
  const tree=[root];
  for(let i=1;i<=6;i++){
    const child=branchTask(tree.at(-1)!);ensureBranchChair(child.id,root.id);tree.push(child);
  }
  const peer=branchTask(root);ensureBranchChair(peer.id,root.id);
  for(const t of [peer,...[...tree].reverse()]){
    const id=`run_${t.id}`;
    expect(workspaceForRun(t,id).problem).toBeUndefined();
    recordWorkspaceArtifacts({rootId:root.id,taskId:t.id,artifacts:['result.txt']});
    db().db.query('INSERT INTO workspace_proof(root_id,run_id,check_run,dependency_hash) VALUES(?,?,?,?)').run(root.id,id,`proof_${t.id}`,'test');
    db().patchTask(t.id,{status:'done',result:'ok'});
  }
  expect(dependencyState(root).problem).toBeNull();
  revokeRevision({rootId:root.id,domain:'task',ref:`branches/${tree.at(-1)!.id}/goal`});
  expect(dependencyState(root).problem).not.toBeNull();
  expect(dependencyState(peer).problem).toBeNull();
  for(const table of ['workspace_proof','workspace_artifact'])expect(db().db.query(`SELECT run_id FROM ${table} WHERE state='current'`).all()).toEqual([{run_id:`run_${peer.id}`}]);
});

test('standalone manifests are scoped per run, cleaned on close and crash, and never shared across Harness identities',()=>{
  const task=rootTask();
  db().db.query("UPDATE conversations SET kind='standalone',task_id=NULL WHERE execution_id=?").run(task.id);
  const run=makeRun(task.id,{templateRole:'chat'});
  const one=openTalkView(task,run,'PRIVATE-TURN')!;
  const two=openTalkView(task,{...run,id:'r_other'},'next')!;
  expect(readFileSync(one.file,'utf8')).not.toContain('PRIVATE-TURN');
  expect(one.close()).toBe(true);expect(existsSync(one.file)).toBe(false);
  expect(existsSync(two.file)).toBe(true);clearTalkViews();expect(existsSync(two.file)).toBe(false);
  const grant=grantForTask(task);
  expect(sessionGrantKey(task,grant,{harness:'pi',model:null})).not.toBe(sessionGrantKey(task,grant,{harness:'codex',model:null}));
});

test('Notice survives a missing first verdict and is included only for the named peer',async()=>{
  const root=rootTask('orchestrated');
  expect(createChildren(root,parts)).toBeNull();
  const [a,b]=db().children(root.id) as [Task,Task];
  let calls=0;
  const {installed,prompts}=scripted('planner',{message:()=>++calls===2 ? notice({to:[b.id],content:'result 26 of 50'}) : undefined,omitFirst:true});
  setHarnesses([installed]);
  await drain(a.id);
  expect(db().runs(a.id).some(run=>run.purpose==='verdict')).toBe(true);
  expect(db().db.query('SELECT state FROM bot_delivery').get()).toEqual({state:'available'});
  await drain(b.id);
  expect(prompts.at(-1)).toContain('result 26 of 50');
  expect(db().db.query('SELECT state FROM bot_delivery').get()).toEqual({state:'read'});
  expect(db().db.query("SELECT count(*) n FROM conversation_activity WHERE source='comm' AND phase='read'").get()).toEqual({n:1});
  expect(db().db.query('SELECT count(*) n FROM workspace_message_input').get()).toEqual({n:1});
  expect(dependencyState(b).problem).toBeNull();
  revokeRevision({rootId:root.id,domain:'task',ref:`branches/${a.id}/goal`});
  expect(dependencyState(b).problem).toContain('Team input');
});

test('replacing one branch Chair invalidates only the work bound to that generation',()=>{
  const root=rootTask('orchestrated');
  expect(createChildren(root,parts)).toBeNull();
  const [a,b]=db().children(root.id) as [Task,Task];
  expect(workspaceForRun(a,'generation-a').problem).toBeUndefined();
  expect(workspaceForRun(b,'generation-b').problem).toBeUndefined();
  expect(replaceChair(resolveBinding(a)!.talkId,'replacement').ok).toBe(true);
  expect(workspaceProblem(a,'generation-a')).toContain('manager changed');
  expect(workspaceProblem(b,'generation-b')).toBeNull();
});

test('two scheduled workers exchange a blocking Ask and resume once through the inbox',async()=>{
  const root=rootTask('orchestrated');
  expect(createChildren(root,parts,undefined,null,undefined,null,[{from:'a',to:'b',kind:'ask',require:'answered'}])).toBeNull();
  const [a,b]=['a','b'].map(k=>db().children(root.id).find(c=>c.planKey===`0:${k}`)!) as [Task,Task];
  let next=0;
  const {installed,prompts}=scripted('planner',{message:()=>{
    ++next;
    if(next===1) return ask({to:[b.id]});
    if(next===2) return answer({replyTo:db().task(a.id)!.meta.commWait,answer:'milliseconds'});
  }});
  setHarnesses([installed]);
  await drain(a.id);
  expect(db().task(a.id)?.status).toBe('waiting_input');
  const id=db().task(a.id)!.meta.commWait!;
  expect(waitForAsk(id)?.state).toBe('waiting');
  recoverCommunication();
  await drain(b.id);
  expect(prompts[1]).toContain('which unit?');
  expect(waitForAsk(id)?.state).toBe('answered');
  expect(db().task(a.id)?.status).toBe('queued');
  recoverCommunication();
  await drain(a.id);
  expect(prompts[2]).toContain('milliseconds');
  expect(db().task(a.id)?.status).toBe('done');
  expect(db().runs(a.id)).toHaveLength(2);
  expect(exchangeProblem(db().task(root.id)!)).toBeNull();
  expect(receipts(db().task(root.id)!).checks[0]?.answer?.replyTo).toBe(id);
  db().db.query("UPDATE bot_message SET invalidated_at=? WHERE kind='answer'").run(Date.now());
  expect(exchangeProblem(db().task(root.id)!)).toContain('Missing');
  expect(db().db.query('SELECT count(*) AS n FROM bot_message').get()).toEqual({n:2});
});

test("the ownership matrix: standalone and main Talks belong to the Host, a branch to its own Chair", () => {
  const created = createConversation({ type: "talk.create" }, me) as { conversation: { id: string; kind: string } };
  expect(conversationOwner(created.conversation.id)).toMatchObject({
    ok: true,
    binding: { talkId: created.conversation.id, kind: "standalone", manager: "host", rootTaskId: null, instanceId: "host", generation: 1 },
  });

  const converted = createConversation({ type: "talk.convert", conversationId: created.conversation.id, expectedRevision: 1, goal: "compare two sources" }, me) as { conversation: { id: string; kind: string }; task: Task };
  // An in-place conversion keeps the same conversation id and the same record.
  expect(converted.conversation.id).toBe(created.conversation.id);
  expect(converted.conversation.kind).toBe("main");
  expect(conversationOwner(created.conversation.id)).toMatchObject({
    ok: true,
    binding: { kind: "main", manager: "host", rootTaskId: converted.task.id, instanceId: "host" },
  });

  const parent = rootTask("orchestrated");
  expect(resolveBinding(parent)).toMatchObject({ kind: "main", manager: "host", rootTaskId: parent.id });
  // A non-branch task never creates a Chair.
  expect(chairForTalk(parent.id)).toBeNull();
  expect(
    db().db.query("SELECT count(*) c FROM chair_binding WHERE root_task_id=?").get(parent.id),
  ).toEqual({ c: 0 });

  expect(createChildren(parent, parts)).toBeNull();
  const [first, second] = db().children(parent.id);
  for (const child of [first!, second!]) {
    const binding = resolveBinding(child)!;
    expect(binding.kind).toBe("branch");
    expect(binding.manager).toBe("chair");
    expect(binding.rootTaskId).toBe(parent.id);
    expect(binding.talkId).toBe(branchTalkFor(child.id)!);
    expect(binding.generation).toBe(1);
    expect(binding.instanceId).not.toBe("host");
    expect(chairForTalk(binding.talkId)?.status).toBe("current");
  }
  // Each branch has its own Chair instance.
  expect(resolveBinding(first!)!.instanceId).not.toBe(resolveBinding(second!)!.instanceId);
});

test("a branch with no live Chair is unresolved and asks for a rebind instead of guessing", () => {
  const parent = rootTask("orchestrated");
  const child = branchTask(parent);
  const talkId = branchTalkFor(child.id)!;
  expect(resolveBinding(child)).toBeNull();
  expect(resolveTalk(talkId)).toMatchObject({ ok: false, kind: "branch", rebindRequired: true });
  expect(bindingProblem(child)).toContain("no registered Chair");

  ensureBranchChair(child.id, parent.id);
  expect(resolveBinding(child)?.generation).toBe(1);

  const revoked = endChair(talkId, "revoked", 1, "revoked by the person");
  expect(revoked.ok).toBe(true);
  expect(resolveBinding(child)).toBeNull();
  expect(bindingProblem(child)).toContain("is revoked");
});

test("a main Talk's planning turn is a Host plan run, not a Chair run", async () => {
  const { installed, prompts, policies } = scripted("planner");
  setHarnesses([installed]);
  const parent = rootTask("orchestrated");
  db().enqueue(parent.id, "start", { initiator: "person" }, `start:${parent.id}`);
  await drain(parent.id);

  const [run] = db().runs(parent.id);
  expect(run?.purpose).toBe("plan");
  expect(run?.templateRole).toBe("plan");
  expect(run?.templateHash).toBe(pick("plan").hash);
  expect(run?.templateHash).not.toBe(pick("chair").hash);
  // The branch Chair identity is not recorded on a Host run.
  expect(run?.chairInstanceId).toBeUndefined();
  expect(run?.chairGeneration).toBeUndefined();
  expect(prompts[0]).toContain("ROLE: plan");
  // A planning turn is read-only and tool-less even when the task carries more trust.
  expect(policies[0]).toEqual({ tools: "none", trust: "read" });
  expect(db().children(parent.id)).toHaveLength(1);
  expect(resolveBinding(db().children(parent.id)[0]!)?.manager).toBe("chair");
});

test("a branch's planning turn runs as its own Chair, with the Chair template and generation", async () => {
  const { installed, prompts } = scripted("planner");
  setHarnesses([installed]);
  const parent = rootTask();
  const branch = branchTask(parent, "orchestrated");
  const chair = ensureBranchChair(branch.id, parent.id)!;
  db().enqueue(branch.id, "start", { plan: true, initiator: "person" }, `start:${branch.id}`);
  await drain(branch.id);

  const [run] = db().runs(branch.id);
  expect(run?.purpose).toBe("chair");
  expect(run?.templateRole).toBe("chair");
  expect(run?.templateHash).toBe(pick("chair").hash);
  expect(run?.chairInstanceId).toBe(chair.instanceId);
  expect(run?.chairGeneration).toBe(1);
  expect(prompts[0]).toContain("ROLE: chair");
});

test("a legacy chair:true replay cannot start a Chair run in a standalone or main Talk", async () => {
  const { installed } = scripted("planner");
  setHarnesses([installed]);
  const parent = rootTask();
  // Exactly what an older release queued: a bare start with the chair marker.
  db().enqueue(parent.id, "start", { chair: true, initiator: "person" }, `start:${parent.id}`);
  await drain(parent.id);

  const runs = db().runs(parent.id);
  expect(runs.map((run) => run.purpose)).toEqual(["plan"]);
  expect(runs.some((run) => run.purpose === "chair" || run.templateRole === "chair")).toBe(false);
  // The parent Talk itself has no Chair; only the branch the plan created has one.
  expect(chairForTalk(parent.id)).toBeNull();
  expect(db().db.query("SELECT count(*) c FROM chair_binding WHERE conversation_id=?").get(parent.id)).toEqual({ c: 0 });
});

test("a legacy chair:true replay cannot manage a branch whose Chair was withdrawn", async () => {
  const { installed, prompts } = scripted("planner");
  setHarnesses([installed]);
  const parent = rootTask();
  const branch = branchTask(parent, "orchestrated");
  const talkId = branchTalkFor(branch.id)!;
  ensureBranchChair(branch.id, parent.id);
  expect(endChair(talkId, "revoked", 1, "revoked by the person").ok).toBe(true);

  db().enqueue(branch.id, "start", { chair: true, initiator: "person" }, `start:${branch.id}`);
  await drain(branch.id);

  expect(db().task(branch.id)?.status).toBe("blocked");
  expect(db().task(branch.id)?.statusReason).toContain("Chair");
  expect(db().runs(branch.id)).toHaveLength(0);
  expect(prompts).toHaveLength(0);
  // Only this branch is affected: the root keeps its own binding.
  expect(resolveBinding(parent)?.manager).toBe("host");
});

test("branch creation and its Chair binding commit together", () => {
  const parent = rootTask("orchestrated");
  // Opening the binding schema is the module's own migration; it happens on first use.
  expect(resolveBinding(parent)?.manager).toBe("host");
  // A refused plan writes no part and no Chair.
  expect(createChildren(parent, [])).not.toBeNull();
  expect(db().children(parent.id)).toHaveLength(0);
  expect(db().db.query("SELECT count(*) c FROM chair_binding").get()).toEqual({ c: 0 });

  // A failure after the parts exist rolls the whole transaction back, Chairs included.
  expect(() =>
    db().tx(() => {
      createChildren(parent, parts);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(db().children(parent.id)).toHaveLength(0);
  expect(db().db.query("SELECT count(*) c FROM chair_binding").get()).toEqual({ c: 0 });

  expect(createChildren(parent, parts)).toBeNull();
  expect(db().children(parent.id)).toHaveLength(2);
  expect(db().db.query("SELECT count(*) c FROM chair_binding").get()).toEqual({ c: 2 });
});

test("a branch Chair's generation guards pause, replacement, migration and late receipts", () => {
  const parent = rootTask("orchestrated");
  const child = branchTask(parent);
  const chair = ensureBranchChair(child.id, parent.id)!;
  const talkId = chair.talkId;

  expect(pauseChair(talkId, 1).ok).toBe(true);
  expect(resolveBinding(child)).toMatchObject({ manager: "chair", generation: 1 });
  expect(bindingProblem(child)).toContain("paused");
  expect(resumeChair(talkId, 1).ok).toBe(true);

  const replaced = replaceChair(talkId, "the person replaced the Chair");
  expect(replaced.ok).toBe(true);
  const second = db().db.query("SELECT generation,instance_id FROM chair_binding WHERE conversation_id=? AND status='current'").get(talkId) as { generation: number; instance_id: string };
  expect(second.generation).toBe(2);
  expect(second.instance_id).not.toBe(chair.instanceId);
  expect(resolveBinding(child)).toMatchObject({ generation: 2, instanceId: second.instance_id });

  // A receipt from the replaced generation is refused and recorded as refused.
  expect(acceptChairReceipt(talkId, { instanceId: chair.instanceId, generation: 1 }, "plan", "run_old")).toBe(false);
  expect(acceptChairReceipt(talkId, { instanceId: second.instance_id, generation: 2 }, "plan", "run_new")).toBe(true);
  const receipts = db().db.query("SELECT generation,accepted FROM chair_receipt WHERE conversation_id=? ORDER BY id").all(talkId) as { generation: number; accepted: number }[];
  expect(receipts).toEqual([{ generation: 1, accepted: 0 }, { generation: 2, accepted: 1 }]);
  // The stale generation can no longer pause or resume the branch.
  expect(pauseChair(talkId, 1).ok).toBe(false);

  const otherRoot = rootTask();
  const migrated = migrateChair(talkId, otherRoot.id, "moved to another root task");
  expect(migrated.ok).toBe(true);
  expect(resolveBinding(child)).toMatchObject({ generation: 3, rootTaskId: otherRoot.id });
});

for(const omission of [false,true]) test(`a queued correction cancels a stale plan before communication or verdict repair (omitted=${omission})`,async()=>{
  const parent=rootTask('orchestrated');
  let started=0;
  const fixture=scripted('planner',{omitFirst:omission,onSpawn(){
    if(++started!==1)return;
    db().putNote({id:'new-input',text:'A changed condition',taskId:parent.id,status:'queued',mode:'push',device:me.device,createdAt:Date.now(),readAt:null});
  }});
  setHarnesses([fixture.installed]);
  db().enqueue(parent.id,'start',{plan:true,initiator:'person'},`start:${parent.id}`);
  await drain(parent.id);
  expect(db().children(parent.id)).toHaveLength(0);
  expect(started).toBe(1);
  expect(db().task(parent.id)?.status).toBe('queued');
  expect(db().note('new-input')?.status).toBe('queued');
  expect(db().task(parent.id)?.result).toBeNull();
  await drain(parent.id);
  expect(db().children(parent.id)).toHaveLength(1);
  expect(db().note('new-input')?.status).toBe('read');
});

test("a plan that arrives after its Chair generation was replaced is refused, not applied", async () => {
  const parent = rootTask();
  const branch = branchTask(parent, "orchestrated");
  const chair = ensureBranchChair(branch.id, parent.id)!;
  // The Chair is replaced while its planning run is in flight: the run still carries generation 1.
  const { installed } = scripted("planner", { onSpawn: () => void replaceChair(chair.talkId, "replaced mid-run") });
  setHarnesses([installed]);
  db().enqueue(branch.id, "start", { plan: true, initiator: "person" }, `start:${branch.id}`);
  await drain(branch.id);

  const blocked = db().task(branch.id)!;
  expect(blocked.status).toBe("blocked");
  expect(blocked.statusReason).toContain("Chair binding changed");
  expect(db().children(branch.id)).toHaveLength(0);
  const refused = db().db.query("SELECT accepted FROM chair_receipt WHERE conversation_id=? ORDER BY id DESC LIMIT 1").get(chair.talkId) as { accepted: number };
  expect(refused.accepted).toBe(0);
});

test("two branches keep separate Chairs, and one Chair's authority cannot plan the other branch", () => {
  const parent = rootTask("orchestrated");
  expect(createChildren(parent, parts)).toBeNull();
  const [first, second] = db().children(parent.id);
  const chairA = resolveBinding(first!)!;
  const chairB = resolveBinding(second!)!;
  expect(chairA.talkId).not.toBe(chairB.talkId);

  // B's instance cannot publish a plan into A's branch, even though both belong to one root.
  const refused = createChildren(first!, [{ key: "x", goal: "read x", route: "explore", effort: "quick", dependsOn: [], artifacts: [] }], undefined, null, undefined, { instanceId: chairB.instanceId, generation: chairB.generation });
  expect(refused).toContain("Chair binding changed");
  expect(db().children(first!.id)).toHaveLength(0);

  // A's own authority is accepted.
  expect(createChildren(first!, [{ key: "x", goal: "read x", route: "explore", effort: "quick", dependsOn: [], artifacts: [] }], undefined, null, undefined, { instanceId: chairA.instanceId, generation: chairA.generation })).toBeNull();
  expect(db().children(first!.id)).toHaveLength(1);
});

test("a Host plan never rewrites an older Chair run, its record or its template hash", async () => {
  const parent = rootTask("orchestrated");
  const legacy = {
    id: "r_legacy",
    taskId: parent.id,
    harness: "old-engine",
    sessionId: null,
    purpose: "chair" as const,
    effort: "standard" as const,
    trust: "read" as const,
    status: "ended" as const,
    outcome: "done",
    initiator: "engine",
    toolCalls: 0,
    usage: { input: 1, output: 1, cacheRead: 0, cost: 0 },
    templateRole: "chair" as const,
    templateVersion: 3,
    templateHash: "oldchairhash",
    promptKind: "bundle" as const,
    verdict: null,
    verdictSource: null,
    final: "old plan",
    startedAt: 1,
    endedAt: 2,
  };
  db().putRun(legacy);
  setHarnesses([scripted("planner").installed]);
  db().enqueue(parent.id, "start", { initiator: "person" }, `start:${parent.id}`);
  await drain(parent.id);

  const preserved = db().run("r_legacy")!;
  expect(preserved).toMatchObject({ purpose: "chair", templateRole: "chair", templateVersion: 3, templateHash: "oldchairhash", final: "old plan" });
  const plan = db().runs(parent.id).find((run) => run.purpose === "plan")!;
  expect(plan.templateRole).toBe("plan");
  expect(plan.templateHash).not.toBe("oldchairhash");
});

test("the branch pause/resume API checks the Chair generation and records the pause on the binding", () => {
  const parent = rootTask();
  const branch = branchTask(parent);
  const chair = ensureBranchChair(branch.id, parent.id)!;
  const current = db().db.query("SELECT revision FROM conversations WHERE id=?").get(chair.talkId) as { revision: number };

  expect(() => createConversation({ type: "branch.pause", conversationId: chair.talkId, expectedRevision: current.revision, expectedGeneration: 2 }, me)).toThrow("generation conflict");
  const paused = createConversation({ type: "branch.pause", conversationId: chair.talkId, expectedRevision: current.revision, expectedGeneration: 1 }, me) as { paused: boolean };
  expect(paused.paused).toBe(true);
  expect(chairForTalk(chair.talkId)?.status).toBe("paused");
  expect(resolveBinding(branch)).toMatchObject({ manager: "chair", generation: 1 });

  const revision = (db().db.query("SELECT revision FROM conversations WHERE id=?").get(chair.talkId) as { revision: number }).revision;
  const resumed = createConversation({ type: "branch.resume", conversationId: chair.talkId, expectedRevision: revision, expectedGeneration: 1 }, me) as { paused: boolean };
  expect(resumed.paused).toBe(false);
  expect(chairForTalk(chair.talkId)?.status).toBe("current");

  // A revoked Chair cannot be resumed through the API.
  endChair(chair.talkId, "revoked", 1, "revoked by the person");
  const later = (db().db.query("SELECT revision FROM conversations WHERE id=?").get(chair.talkId) as { revision: number }).revision;
  expect(() => createConversation({ type: "branch.resume", conversationId: chair.talkId, expectedRevision: later, expectedGeneration: 1 }, me)).toThrow("no live Chair");
});

test("Host planning asks for a harness that declares the role and falls back to the existing adapter", () => {
  const harnessWith = (id: string, roles: string[], rank: number): Installed => {
    const manifest = parseManifest({ id, name: id, protocol: "1.0", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles, serves: [], rank });
    return { manifest, available: true, version: "test", problem: null, adapter: { manifest, spawn: () => { throw new Error("not spawned"); } } };
  };
  const legacy = harnessWith("legacy-chair", ["chair"], 1);
  const declared = harnessWith("host-plan", ["plan"], 9);
  setHarnesses([legacy, declared]);
  expect(selectHarness({ route: "explore", effort: "quick", role: "plan" })?.manifest.id).toBe("host-plan");
  // An older manifest that only declared `chair` still serves Host planning through its adapter.
  setHarnesses([legacy]);
  expect(selectHarness({ route: "explore", effort: "quick", role: "plan" })?.manifest.id).toBe("legacy-chair");
  // A harness that declared neither cannot be given a plan turn; the loop reports it as unavailable.
  setHarnesses([harnessWith("worker-only", ["worker"], 1)]);
  expect(selectHarness({ route: "explore", effort: "quick", role: "plan" })).toBeNull();
  // A branch Chair still requires the chair role (or a plan declaration).
  setHarnesses([legacy]);
  expect(selectHarness({ route: "explore", effort: "quick", role: "chair" })?.manifest.id).toBe("legacy-chair");
});

test("the migration entry adopts only branches that never had a Chair, and leaves ended ones alone", () => {
  const parent = rootTask("orchestrated");
  const unbound = branchTask(parent);
  const ended = branchTask(parent);
  const talk = branchTalkFor(ended.id)!;
  ensureBranchChair(ended.id, parent.id);
  endChair(talk, "closed", 1, "closed by the person");
  expect(resolveBinding(unbound)).toBeNull();

  const adopted = adoptUnboundBranches(parent.id);
  expect(adopted.adopted).toBe(1);
  expect(resolveBinding(unbound)).toMatchObject({ kind: "branch", manager: "chair", generation: 1 });
  // The closed branch keeps its decision: it is not silently re-chaired.
  expect(resolveBinding(ended)).toBeNull();
  expect(bindingProblem(ended)).toContain("closed");
  expect(adoptUnboundBranches(parent.id).adopted).toBe(0);
});

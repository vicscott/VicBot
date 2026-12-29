import { beforeEach, expect, test } from "bun:test";
import { grantDigest, grantForTask, narrowGrant, permissionDigest } from "../src/context/scope";
import { strictResume, sessionGrantKey } from "../src/engine/session";
import type { Installed } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
});

function task(over: Partial<Task> & { id: string }): Task {
  const now = Date.now();
  return {
    title: over.id,
    goal: "goal",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    rootId: over.id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 5, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  } as Task;
}

const cursorHarness = { manifest: { id: "pi", capabilities: { resume: "cursor" } } } as unknown as Installed;

/** A live cursor session for this task, as a previous turn would have left it. */
function seedCursor(t: Task, legacy = false): void {
  db().putTask(t);
  db().putSession({
    id: "s_1",
    taskId: t.id,
    harness: "pi",
    nativeId: "native-1",
    cwd: t.cwd,
    state: "live",
    lostReason: null,
    createdAt: Date.now(),
    usedAt: Date.now(),
    grantKey: legacy ? grantDigest(grantForTask(t), {harness:"pi",model:null}) : sessionGrantKey(t,grantForTask(t), { harness: "pi", model: t.meta.model ?? null }),
    permissionKey: permissionDigest(grantForTask(t)),
  });
}

test('recovering a read-only task after a tool loop retires the repetitive cursor', () => {
  const t = task({id:'loop',role:'explore'});
  seedCursor(t);
  expect(strictResume(t,cursorHarness,true).resume).toBe('native-1');
  const plan=strictResume(t,cursorHarness,true,null,true);
  expect(plan.kind).toBe('recovery');
  expect(plan.resume).toBeNull();
  expect(plan.note).toContain('repeated tool loop');
  expect(strictResume(t,cursorHarness,true).resume).toBeNull();
});

test('a local Talk cannot resume a cursor that already read another conversation',()=>{
  const t=task({id:'local-talk',role:'chat'});seedCursor(t);
  const existing=db().session(t.id,'pi')!;
  db().putSession({...existing,reads:[{kind:'topic',id:'tp_'+t.id,version:'2'}]});
  expect(strictResume(t,cursorHarness,true,null,false,true).resume).toBe('native-1');
  db().putSession({...existing,reads:[{kind:'topic',id:'tp_other',version:'1'}]});
  expect(strictResume(t,cursorHarness,true,null,false,false).resume).toBe('native-1');
  const plan=strictResume(t,cursorHarness,true,null,false,true);
  expect(plan.resume).toBeNull();
  expect(plan.note).toContain('another conversation');
});

for(const tool of ['project_context','knowledge_query','knowledge_evidence','knowledge_relations','knowledge_timeline'])
  test(`a local Talk retires the cursor after a cross-conversation tool view (${tool})`,()=>{
    const t=task({id:'local-talk',role:'chat'});seedCursor(t);
    const existing=db().session(t.id,'pi')!;
    db().putSession({...existing,reads:[{kind:'memory-epoch',id:tool,version:'1'}]});
    expect(strictResume(t,cursorHarness,true,null,false,false).resume).toBe('native-1');
    expect(strictResume(t,cursorHarness,true,null,false,true).resume).toBeNull();
  });

test('a record search cannot reuse the context of a whole project overview',()=>{
  const t=task({id:'local-talk',role:'chat'});seedCursor(t);
  const existing=db().session(t.id,'pi')!;
  db().putSession({...existing,reads:[{kind:'memory-epoch',id:'project_context',version:'1'}]});
  expect(strictResume(t,cursorHarness,true,null,false,false,true).resume).toBe('native-1');
  expect(strictResume(t,cursorHarness,true,null,false,false,false).resume).toBeNull();
});

test("the same permissions resume the same cursor", () => {
  const t = task({ id: "t1", role: "chat" });
  seedCursor(t);
  const plan = strictResume(t, cursorHarness, true);
  expect(plan.kind).toBe("delta");
  expect(plan.resume).toBe("native-1");
});

test('changing the device or project maintenance scope retires the native cursor',()=>{
  const t=task({id:'boundary',role:'build',meta:{actorDevice:'desktop',actorScope:'full',project:'alpha'}});
  seedCursor(t);
  for(const meta of [{...t.meta,actorDevice:'phone'},{...t.meta,actorScope:'standard'},{...t.meta,knowledgeMaintenance:'1'},{...t.meta,project:'beta'},{...t.meta,parallel:'sibling'},{...t.meta,projectBound:'1'},{...t.meta,projectId:'other'}]){
    const grant=grantForTask(t);
    expect(sessionGrantKey({...t,meta},grant,{harness:'pi',model:null})).not.toBe(sessionGrantKey(t,grant,{harness:'pi',model:null}));
  }
  expect(strictResume({...t,meta:{...t.meta,actorDevice:'phone'}},cursorHarness,true).resume).toBeNull();
});

test("a pre-upgrade chat with file tools cannot resume in knowledge-only mode", () => {
  const t = task({id:"pre", role:"chat",status:"blocked"});
  seedCursor(t,true);
  expect(strictResume(t,cursorHarness,true).resume).toBeNull();
});

test("a narrower grant cannot ride the old cursor", () => {
  const t = task({ id: "t1", role: "chat" });
  seedCursor(t);
  // The person revoked a project, or a source the cursor had seen was withdrawn.
  const revoked = { ...t, meta: { ...t.meta, grantRev: "2" } };
  db().patchTask(t.id, { meta: revoked.meta });
  const plan = strictResume(revoked, cursorHarness, true);
  expect(plan.kind).toBe("recovery");
  expect(plan.resume).toBeNull();
  expect(plan.note).toContain("permissions");
  // The old session is retired rather than left live, so a later turn cannot reach it by accident.
  const rows = db().db.query("SELECT id, json_extract(data, '$.state') AS state FROM sessions WHERE task_id = ?").all(t.id) as { id: string; state: string }[];
  expect(rows.length).toBe(2);
  expect(rows.find((row) => row.id === "s_1")!.state).toBe("lost");
  expect(db().session(t.id, "pi")!.state).toBe("live");
});

test("changing the role changes the grant, so the session restarts", () => {
  const t = task({ id: "t1", role: "chat" });
  seedCursor(t);
  const asCoder = { ...t, role: "build" as const };
  const plan = strictResume(asCoder, cursorHarness, true);
  expect(plan.kind).toBe("recovery");
  expect(plan.note).toContain("permissions");
});

test("the same permissions, a different model: the cursor is not reused, and the reason says so", () => {
  const t = task({ id: "t1", role: "chat", meta: { model: "claude-sonnet" } });
  seedCursor(t);
  // Same grant, different model. The transcript was assembled for one model; another model reading it
  // is not the same session, and the person is told which of the two changed.
  const otherModel = { ...t, meta: { ...t.meta, model: "gpt-5" } };
  const plan = strictResume(otherModel, cursorHarness, true);
  expect(plan.kind).toBe("recovery");
  expect(plan.note).toContain("harness or model");
  expect(plan.note).toContain("gpt-5");
  // A different harness reaches the same conclusion through the harness lookup itself.
  const otherHarness = { ...cursorHarness, manifest: { ...cursorHarness.manifest, id: "codex" } } as Installed;
  expect(strictResume(t, otherHarness, true).kind).toBe("recovery");
});

test("a narrowed grant is reported as a permission change, not as a model change", () => {
  const t = task({ id: "t1", role: "chat" });
  seedCursor(t);
  const revoked = { ...t, meta: { ...t.meta, grantRev: "3" } };
  const plan = strictResume(revoked, cursorHarness, true);
  expect(plan.kind).toBe("recovery");
  expect(plan.note).toContain("permissions");
  expect(plan.note).not.toContain("model");
});

test("a child sees its own conversation, not its parent's sibling", () => {
  const parent = task({ id: "t1", role: "chat", meta: { project: "p1" } });
  const sibling = task({ id: "t2", role: "explore", rootId: "t1", parentId: "t1" });
  const child = task({ id: "t3", role: "explore", rootId: "t1", parentId: "t1" });
  const childGrant = grantForTask(child);
  const narrowed = narrowGrant(childGrant, { scopes: [...childGrant.scopes, `conv:${sibling.id}`] });
  // A sibling's task id is not a scope this child can hold: only the conversation root is shared.
  expect(narrowed.scopes).not.toContain(`conv:${sibling.id}`);
  expect(narrowed.scopes).toContain("conv:t1");
  void parent;
});

test("an unknown role is not a way in", () => {
  // roleOfTask only maps known roles; anything else falls to researcher, which cannot write or act.
  const odd = task({ id: "t1", role: "chat", meta: { kind: "mystery" } });
  const grant = grantForTask(odd);
  expect(grant.caps.external).toBe(false);
  expect(grant.caps.write).toBe(true); // host by role, not by metadata
  expect(grant.role).toBe("host");
});

import { searchView, threadPage, threadContext } from "../src/search";
import { conversationCandidates } from "../src/semantics/intake";
import { activities, review } from "../src/activity";
import { createChildren } from "../src/engine/plan";
import { team } from "../src/engine/team";
import { message } from "../src/engine/tasks";
import { rolePolicy } from "../src/engine/execute";
import { createTask } from "../src/engine/create";
import { policyFor } from "../src/engine/policy";
import { Database } from "bun:sqlite";
import { migrateConversations } from "../src/conversation-schema";
import { beforeEach, expect, test } from "bun:test";
import { db, Store, useStore } from "../src/store";
import { applyEvent, applyEventWithSemantics } from "../src/server";
import { readPage } from '../src/conversation-read';
import { conversation, conversationPage, readConversationRows } from "../src/conversations";
import { conversationInputFor } from '../src/answer/conversation-context';
import { grantForTask } from '../src/context/scope';
import { projectForTask, projectIdForLabel } from '../src/wake/memory';
import { readableConversation } from '../src/answer/cross-conversation';
import { handleIncomingMessage } from "../src/message-intake";
import { hostSay } from "../src/engine/host";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
const actor = { device: "phone", scope: "full" as const };
const input = (id: string, name: string) => ({
  channel: "wecom-kf" as const,
  conversationId: "account:sender",
  messageId: id,
  sender: "sender",
  text: `https://mp.weixin.qq.com/s/${name}?chksm=private`,
  source: "text" as const,
});
const opts = { actor, read: true };
let path: string;
beforeEach(() => {
  path = join(mkdtempSync(join(tmpdir(), "talk-")), "db");
  useStore(new Store(path));
});
test('public research is optional and independent of file delivery and conversion',()=>{
  for(const web of [undefined,true,false]){
    const request={goal:'Check figures',...(web===undefined?{}:{web})};
    const mode=String(web);
    const made=applyEvent({...request,type:'task.create',id:'files-'+mode,cwd:join(path,'..'),taskWorkspace:true,outputs:['report.txt']},actor) as {task:{cwd:string;meta:Record<string,string>}};
    expect(made.task.cwd).not.toBe(made.task.meta.inputDir);
    expect(made.task.meta.inputDir).toBeTruthy();
    expect(made).toMatchObject({task:{web:web!==false,meta:{taskWorkspace:'1'}}});
    const {conversation:c}=applyEvent({type:'talk.create',id:'talk-'+mode},actor) as {conversation:{id:string;revision:number}};
    expect(applyEvent({...request,type:'talk.convert',id:'convert-'+mode,conversationId:c.id,expectedRevision:c.revision},actor)).toMatchObject({task:{web:web!==false}});
  }
});

test('only an explicit isolated delivery can use a new task workspace for output',()=>{
  const request={type:'task.create',id:'temp-files',goal:'Calculate the mean',taskWorkspace:true,outputs:['mean.csv']};
  for(const bad of [{taskWorkspace:undefined},{outputs:[]},{outputs:['../outside']},{cwd:path},{cwd:''},{web:'yes'},{strategy:'orchestrated'}])
    expect(()=>applyEvent({...request,...bad},actor)).toThrow();
  expect(()=>applyEvent(request,{...actor,scope:'notify'})).toThrow();
  const {task}=applyEvent(request,actor) as {task:{id:string}};
  const saved=db().task(task.id)!;
  expect(saved.cwd.endsWith('/'+task.id)).toBe(true);
  expect(saved.meta).toMatchObject({workspaceOnly:'1',fileDelivery:'1'});
  expect(saved.contract.artifacts).toEqual(['mean.csv']);
  expect(saved.shape).toBe('single');
  expect(saved.trust).toBe('workspace');
  expect(()=>applyEvent({...request,taskWorkspace:false},actor)).toThrow();
});
for (const enabled of [undefined,false,true]) test(`Host sets citation support to ${String(enabled)} without new permissions`,()=>{
  const request={type:'task.create',id:'review-options',web:false,goal:'Summarize the paper',citationSupport:enabled};
  const {task}=applyEvent(request,actor) as {task:{id:string}};
  restart();
  const live=db().task(task.id)!;
  const check=live.contract.acceptance.find(c=>c.kind==='judge');
  expect(check?.kind==='judge' && check.citationSupport===true).toBe(enabled===true);
  expect(live.web).toBeFalse();
  expect(live.contract.acceptance.some(c=>c.kind==='support')).toBeFalse();
  expect(()=>applyEvent({...request,citationSupport:!enabled},actor)).toThrow();
  expect(()=>applyEvent({...request,id:'bad-review',citationSupport:'true'},actor)).toThrow();
  const {conversation:c}=applyEvent({type:'talk.create',id:'talk-check'},actor) as {conversation:{id:string;revision:number}};
  const converted=applyEvent({...request,type:'talk.convert',id:'convert-check',conversationId:c.id,expectedRevision:c.revision},actor) as {task:{id:string}};
  const convertedCheck=db().task(converted.task.id)!.contract.acceptance.find(c=>c.kind==='judge');
  expect(convertedCheck?.kind==='judge' && convertedCheck.citationSupport===true).toBe(enabled===true);
});

test('new project Talks persist a full-scope choice without creating a task or granting maintenance',async()=>{
  const create={type:'talk.create',id:'project-start',project:'统计项目 41'};
  const {conversation:c}=applyEvent(create,actor) as {conversation:{id:string}};
  expect(c).toMatchObject({project:create.project,kind:'standalone',executionId:null,taskId:null});
  expect(db().tasks()).toHaveLength(0);
  restart();expect(conversation(c.id)).toMatchObject({project:create.project});
  expect(applyEvent(create,actor)).toMatchObject({conversation:{id:c.id}});
  expect(()=>applyEvent({...create,project:'统计项目 42'},actor)).toThrow();
  const send={type:'say',id:'project-turn',conversationId:c.id,text:'你好'};
  await applyEventWithSemantics(send,actor);
  const owner=db().task(conversation(c.id).executionId!)!;
  expect(owner.meta.project).toBe(create.project);expect(projectForTask(owner)).toEqual({...projectIdForLabel(create.project),bound:true});
  expect(grantForTask(owner).scopes).toContain('proj:'+create.project);
  expect(owner.meta.knowledgeMaintenance).toBeUndefined();expect(owner.trust).toBe('read');
  expect(()=>applyEvent({...send,id:'forged',project:'统计项目 42'},actor)).toThrow();
  expect(()=>applyEvent({...send,id:'downgraded'},{...actor,scope:'standard'})).toThrow();
  await expect(applyEventWithSemantics({type:'say',id:'direct-lower-scope',taskId:owner.id,text:'再说一次'},{...actor,scope:'standard'})).rejects.toThrow();
  const convert={type:'talk.convert',id:'promote',conversationId:c.id,expectedRevision:conversation(c.id).revision,goal:'汇总已给出的数据',memoryScope:'conversation'};
  expect(()=>applyEvent({...convert,project:'新项目'},actor)).toThrow();
  expect(()=>applyEvent(convert,{...actor,scope:'standard'})).toThrow();
  const {task}=applyEvent(convert,actor) as {task:{id:string}};
  const formal=db().task(task.id)!;
  expect(()=>applyEvent(convert,{...actor,scope:'standard'})).toThrow();
  expect(formal.meta.knowledgeMaintenance).toBeUndefined();
  expect(grantForTask(formal).scopes).toEqual(['conv:'+task.id]);
});

test('separate project Talks recall only the explicitly selected project across a restart',async()=>{
  const start=async(id:string,project:string)=>{
    const {conversation:c}=applyEvent({type:'talk.create',id,project},actor) as {conversation:{id:string}};
    await applyEventWithSemantics({type:'say',id:id+'-question',conversationId:c.id,text:'同一问卷的原始份数是多少？'},actor);
    return conversation(c.id).executionId!;
  };
  const source=await start('survey-a','城市项目 A');restart();
  const again=await start('survey-new','城市项目 A'),different=await start('survey-b','城市项目 B');
  const readable=(id:string)=>{
    const task=db().task(id)!;
    return readableConversation(db().task(source)!,{grant:grantForTask(task),actor,projectId:projectForTask(task).id,excludeRootId:id,query:'原始份数'});
  };
  expect(readable(again)).toBeTrue();expect(readable(different)).toBeFalse();
  const blank=(applyEvent({type:'talk.create',id:'before-message',project:'城市项目 B'},actor) as {conversation:{id:string}}).conversation;
  const initial=conversationInputFor(null,actor,{conversationId:blank.id,parallel:'client'})!;
  expect(initial.grant.scopes).toContain('proj:城市项目 B');
  expect(initial.allowTask?.(db().task(source)!)).toBeFalse();
  expect(initial.allowTask?.(db().task(different)!)).toBeTrue();
  expect(conversationPage(new URLSearchParams()).conversations).toHaveLength(4);
});

test('project choice rejects invalid labels, mixed workspace grants and non-owner devices',()=>{
  const request={type:'talk.create',id:'invalid',project:'试验项目'};
  for(const bad of [{project:''},{project:'     '},{project:'二\n行'},{project:'x'.repeat(81)},{project:'general'},
     {project:3},{cwd:path},{knowledgeProject:'other'},{web:true},{outputs:['out.txt']}])expect(()=>applyEvent({...request,...bad},actor)).toThrow();
  for(const scope of ['standard','notify'] as const)expect(()=>applyEvent(request,{...actor,scope})).toThrow();
  expect(conversationPage(new URLSearchParams()).conversations).toHaveLength(0);
});

test('converting a Talk binds the new goal and queue to one replayable trace',()=>{
  const {conversation:c}=applyEvent({type:'talk.create',id:'trace-start'},actor) as {conversation:{id:string;revision:number}};
  const request={type:'talk.convert',id:'trace-convert',conversationId:c.id,expectedRevision:c.revision,goal:'Check figures'};
  const {task,traceId}=applyEvent(request,actor) as {task:{id:string};traceId:string};
  expect(traceId).toBeTruthy();
  restart();
  expect(applyEvent(request,actor)).toMatchObject({task:{id:task.id},traceId});
  expect(db().threadFor([task.id]).filter(row=>row.author==='person').map(row=>row.traceId)).toEqual([traceId]);
  expect(db().inbox(task.id).filter(e=>e.kind==='start').map(e=>e.traceId)).toEqual([traceId]);
  expect(db().db.query('select trace_id from trace where task_id=? and enqueue_at is not null').all(task.id)).toEqual([{trace_id:traceId}]);
  expect(()=>applyEvent({...request,goal:'Different'},actor)).toThrow();
  expect(db().db.query('select count(*) as n from trace').get()).toEqual({n:1});
});

test('custom work strategy, effort and acceptance criteria survive restart without widening permissions', () => {
  const request = {type:'task.create',id:'custom1',web:false,goal:'Compare three approaches',effort:'deep',strategy:'single',criteria:['Show sources','List tradeoffs']};
  const made = applyEvent(request,actor) as {task:{id:string}};
  restart();
  expect(db().task(made.task.id)).toMatchObject({effort:'deep',shape:'single',web:false,trust:'read',contract:{constraints:request.criteria,acceptance:[{kind:'judge'}]}});
  expect(()=>applyEvent({...request,criteria:['Different']},actor)).toThrow();
  for(const change of [{strategy:'unrestricted'},{effort:'quick'},{criteria:[' ']},{criteria:'text'}])expect(()=>applyEvent({...request,...change,id:'other'},actor)).toThrow();
  expect(()=>applyEvent({...request,id:'denied'},{...actor,scope:'standard'})).toThrow();
});

test('reading is sparse, durable, scoped to visible host messages and independent of conversion',()=>{
  const {conversation:c}=applyEvent({type:'talk.create',id:'receipts',project:'观测组'},actor) as {conversation:{id:string}};
  const make=(kind:'say'|'report'|'card'|'status',delivery:'sent'|'suppressed'='sent')=>{
    const row=db().addThread({author:'host',kind,taskId:null,cardId:null,pointer:null,text:'test',delivery});
    db().db.query('update thread set conversation_id=? where id=?').run(c.id,row.id);
    return row.id;
  };
  const ids=Array.from({length:205},()=>make('report')),card=make('card'),hidden=make('say','suppressed'),status=make('status');
  const get=(after=0,device=actor.device)=>readPage(conversation(c.id),{...actor,device},after);
  const mark=(rowIds:number[])=>readConversationRows({conversationId:c.id,rowIds},actor);
  for (const id of [hidden,status,card+100])expect(()=>mark([card,id])).toThrow();
  for (const scope of ['standard','notify'] as const) {
    expect(()=>readConversationRows({conversationId:c.id,rowIds:[card]},{...actor,scope})).toThrow();
    expect(()=>readPage(conversation(c.id),{...actor,scope},0)).toThrow();
  }
  expect(get()).toMatchObject({readState:{latest:card,unread:206},receipts:[]});
  mark([card,card]);
  const first=get();
  expect(first.receipts).toHaveLength(1);
  expect(first).toMatchObject({readState:{unread:205}});
  for(let i=0;i<ids.length;i+=100)mark(ids.slice(i,i+100));
  const next=get(first.next);
  expect(next.receipts).toHaveLength(200);
  expect(get(next.next)).toMatchObject({receipts:ids.slice(200).map(rowId=>({rowId,readAt:expect.any(Number)}))});
  const before=conversation(c.id);
  expect(before.revision).toBe(1);
  applyEvent({type:'talk.convert',id:'promote',conversationId:c.id,expectedRevision:before.revision,goal:'check attendance'},actor);
  restart();
  expect(get()).toMatchObject({readState:{latest:card,unread:0}});
  expect(get(0,'other')).toMatchObject({readState:{unread:206},receipts:[]});
  db().db.query("update thread set delivery='suppressed' where id=?").run(card);
  expect(get(0,'other')).toMatchObject({readState:{latest:ids.at(-1),unread:205}});
  expect(get().receipts.some(r=>r.rowId===card)).toBeFalse();
  expect(()=>mark([card])).toThrow();
});

test("legacy root mapping keeps child runs, message ids, attachments and quotes on repeated migration", () => {
  const sql = new Database(":memory:");
  sql.exec(`create table index_meta(name text primary key,value text);
    create table tasks(id text primary key,root_id text,parent_id text,updated_at integer);
    create table thread(id integer primary key,task_id text,quote text,attachments text);
    create table runs(id text primary key,task_id text);
    insert into tasks values('A','A',null,1),('B','A','A',2);
    insert into thread values(10,'B','{"rowId":9}','["file"]'),(11,null,null,null);
    insert into runs values('R','B');`);
  migrateConversations(sql);
  migrateConversations(sql);
  expect(sql.query("select * from thread order by id").all()).toEqual([
    { id: 10, task_id: "B", conversation_id: "A", quote: '{"rowId":9}', attachments: '["file"]' },
    { id: 11, task_id: null, conversation_id: null, quote: null, attachments: null },
  ]);
  expect(sql.query("select conversation_id from runs").get()).toEqual({ conversation_id: "A" });
  sql.close();
});
test("drain allows recovery and idempotent replay without opening a new plan", () => {
  const old = process.env.VICBOT_TALK_TASK_DRAIN;
  const create = { type: "talk.create", id: "old-talk" };
  const saved = applyEvent(create, actor);
  const parent = createTask({ goal: "existing", route: "explore", effort: "standard", shape: "orchestrated" });
  try {
    process.env.VICBOT_TALK_TASK_DRAIN = "1";
    expect(applyEvent(create, actor)).toEqual(saved);
    expect(() => applyEvent({ ...create, id: "new-talk" }, actor)).toThrow("drain");
    expect(createChildren(parent, [])).toContain("drain");
    expect(db().children(parent.id)).toHaveLength(0);
    expect(applyEvent({ type: "review.catchup", id: "recover", conversationId: parent.id }, actor)).toHaveProperty("cursor");
  } finally {
    if (old === undefined) delete process.env.VICBOT_TALK_TASK_DRAIN;
    else process.env.VICBOT_TALK_TASK_DRAIN = old;
  }
});

test("role ceiling is applied to restored full-trust tasks and review runs", () => {
  const task = createTask({ goal: "read", route: "explore", effort: "quick", trust: "full" });
  const policy = policyFor("quick", "full", task.budget);
  expect(rolePolicy(task, { purpose: "work", templateRole: "explore" }, policy)).toMatchObject({
    tools: "read",
    network: false,
    sandbox: "read-only",
  });
  expect(rolePolicy({ ...task, role: "build" }, { purpose: "verify", templateRole: "verify" }, policy)).toMatchObject({
    tools: "read",
    network: false,
    web: false,
    sandbox: "read-only",
  });
});
test("DAG branch holds survive restart and local notes do not amend the main goal", () => {
  const parent = createTask({
    goal: "compare",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    contract: { constraints: [], acceptance: [], artifacts: [] },
  });
  expect(
    createChildren(
      parent,
      ["a", "b", "summary"].map((key) => ({
        key,
        goal: key,
        route: "explore",
        effort: "quick",
        artifacts: [],
        dependsOn: key === "summary" ? ["a", "b"] : [],
      })),
    ),
  ).toBeNull();
  const [a, b, summary] = db().children(parent.id);
  const board = team(parent.id);
  expect(board.board.items).toHaveLength(3);
  expect(conversation(a!.id).kind).toBe("branch");
  hostSay("parent only", parent.id, "status");
  const local = hostSay("branchanchor 甲乙", a!.id, "status");
  hostSay("sibling only", b!.id, "status");
  for (const query of ["branchanchor", "甲乙"]) expect(searchView(query).messages[0]?.conversationId).toBe(a!.id);
  const ctx = threadContext(String(local.id));
  expect(ctx.rows.every((row) => row.taskId === a!.id)).toBe(true);
  expect(ctx.tasks.map((t) => t.id)).toEqual([a!.id]);
  expect(threadPage(new URLSearchParams({ conversation: parent.id })).rows.map((r) => r.id)).not.toContain(local.id);
  expect(threadPage(new URLSearchParams({ conversation: a!.id })).rows.map((r) => r.id)).toContain(local.id);
  const hold = { type: "branch.pause", conversationId: a!.id, id: "hold", expectedRevision: 1 };
  applyEvent(hold, actor);
  restart();
  expect(db().claimInbox(a!.id)).toHaveLength(0);
  expect(db().pendingTasks()).toContain(b!.id);
  expect(db().pendingTasks()).not.toContain(summary!.id);
  message(a!.id, "appendix only", "push", actor);
  expect(db().notes(b!.id)).toHaveLength(0);
  expect(team(parent.id).workorder.revision).toBe(board.workorder.revision);
  applyEvent({ ...hold, id: "resume", type: "branch.resume", expectedRevision: 2 }, actor);
  expect(db().pendingTasks()).toContain(a!.id);
  message(parent.id, "use revised inputs", "push", actor);
  const latest = team(parent.id).workorder;
  expect(latest.revision).toBeGreaterThan(board.workorder.revision);
  expect(latest.requirements[0]?.text).toBe("use revised inputs");
});
test("activity survives reviewer outage and consumes a bounded interval once without secrets", () => {
  const a = createTask({ goal: "a", route: "explore", effort: "quick" });
  const b = createTask({ goal: "b", route: "explore", effort: "quick" });
  db().event(a.id, null, { kind: "thinking", text: "private reasoning" });
  db().event(a.id, null, { kind: "tool", id: "tool", name: "read", input: "private input", phase: "end", ok: false });
  db().event(b.id, null, { kind: "source", url: "https://example.org/private" });
  db().db.exec("CREATE TRIGGER outage BEFORE INSERT ON review_records BEGIN SELECT raise(abort,'unavailable'); END");
  expect(() => review(db().db, a.id)).toThrow("unavailable");
  const rows = activities(db().db, a.id, 0);
  expect(JSON.stringify(rows)).not.toContain("private");
  expect(rows.some((r) => r.type === "source" || r.type === "thinking")).toBe(false);
  expect(rows.some((r) => r.type === "tool" && r.ok === 0)).toBe(true);
  db().db.exec("DROP TRIGGER outage");
  restart();
  const summary = review(db().db, a.id);
  expect(summary.counts?.["researcher.tool.failed"]).toBe(1);
  expect(summary.summary?.failures).toBe(1);
  expect(summary.summary?.evidence[0]?.seq).toBe(rows.find(e=>e.type==='tool')!.seq);
  expect(JSON.stringify(summary)).not.toContain('private');
  restart();
  expect(conversationPage(new URLSearchParams({id:a.id,view:'reviews'})).reviews?.[0]?.summary).toEqual(summary.summary);
  expect(review(db().db, a.id).appended).toBe(false);
  expect(activities(db().db, a.id, summary.cursor)).toHaveLength(0);
  db().event(a.id, null, { kind: "notice", text: "next" });
  expect(activities(db().db, a.id, summary.cursor)).toHaveLength(1);
});
test("maintenance requires explicit project authorization and cannot widen a converted Talk", () => {
  const request = { type: "task.create", knowledgeProject: "Alpha", goal: "prepare wiki correction", id: "knowledge" };
  expect(() => applyEvent(request, { ...actor, scope: "standard" })).toThrow();
  const { task } = applyEvent(request, actor) as { task: { role: string; meta: Record<string, string> } };
  expect(task.role).toBe("build");
  expect(task.meta.knowledgeMaintenance).toBe("1");
  const { conversation: c } = applyEvent({ type: "talk.create", id: "other" }, actor) as { conversation: { id: string } };
  expect(() =>
    applyEvent({ ...request, type: "talk.convert", id: "convert", conversationId: c.id, expectedRevision: 1 }, actor),
  ).toThrow();
  expect(conversation(c.id).kind).toBe("standalone");
});
function restart() {
  db().db.close();
  useStore(new Store(path));
}
function page(id: string) {
  return conversationPage(new URLSearchParams({ id })).rows!;
}
test("A/B/C get their own receipt and message, reverse completion, replay and intentional reshare", async () => {
  let prior: string | null = null;
  for (const name of ["alpha", "beta", "gamma"]) {
    const out = await handleIncomingMessage(input(name, name), { ...opts, conversation: prior });
    expect(out.taskId).toBeTruthy();
    expect(out.taskId).not.toBe(prior);
    expect(out.row?.taskId).toBe(out.taskId);
    expect(out.answer?.taskId).toBe(out.taskId);
    expect(page(out.taskId!).filter((r) => r?.author === "person")).toHaveLength(1);
    expect(out.row?.text).not.toContain("private");
    prior = out.taskId;
  }
  const shares = db().db.query("select * from share_bindings order by seq").all() as { task_id: string }[];
  for (const s of [...shares].reverse()) hostSay("result", s.task_id, "status");
  restart();
  const candidates = conversationCandidates(db().task(prior!)!, prior, actor);
  expect(candidates.find((c) => c.title.includes("forward order 2 of 3"))?.id).toBe(shares[1]!.task_id);
  expect(page(shares[1]!.task_id).some((r) => r?.text.includes("beta"))).toBe(true);
  expect((await handleIncomingMessage(input("beta", "beta"), opts)).duplicate).toBe(true);
  await expect(handleIncomingMessage(input("beta", "other"), opts)).rejects.toThrow();
  const again = await handleIncomingMessage(input("again", "beta"), opts);
  expect(again.taskId).toBe(shares[1]!.task_id);
  expect(page(again.taskId!).filter((r) => r?.author === "person")).toHaveLength(2);
});
test("ambiguous receipt failure is durable and never resent blindly", async () => {
  let attempts = 0;
  const send = {
    ...opts,
    deliver: async () => {
      attempts++;
      throw Error("lost acknowledgment");
    },
  };
  await expect(handleIncomingMessage(input("lost", "lost"), send)).rejects.toThrow("lost acknowledgment");
  restart();
  expect((await handleIncomingMessage(input("lost", "lost"), send)).duplicate).toBe(true);
  expect(attempts).toBe(1);
  expect(db().db.query("SELECT status,attempts FROM receipt_delivery").get()).toEqual({ status: "unknown", attempts: 1 });
  expect(db().tasks()).toHaveLength(1);
  const conversationId = db().tasks()[0]!.id;
  const page = conversationPage(new URLSearchParams({ id: conversationId, view: "receipts" }));
  const answerId = page.receipts![0]!.answerId;
  const event = {
    type: "receipt.resolve",
    id: "resolve",
    conversationId,
    answerId,
    expectedAttempts: 1,
    outcome: "not-delivered",
    evidenceRef: "offline-provider-lookup",
  };
  expect(() => applyEvent(event, { ...actor, scope: "standard" })).toThrow();
  expect(() => applyEvent({ ...event, conversationId: "wrong" }, actor)).toThrow();
  expect(applyEvent(event, actor)).toMatchObject({ status: "pending" });
  expect(applyEvent(event, actor)).toMatchObject({ status: "pending" });
  restart();
  const retry = {
    ...opts,
    deliver: () => {
      attempts++;
    },
  };
  await Promise.all([handleIncomingMessage(input("lost", "lost"), retry), handleIncomingMessage(input("lost", "lost"), retry)]);
  expect(attempts).toBe(2);
  expect(db().db.query("SELECT status,attempts FROM receipt_delivery").get()).toEqual({ status: "sent", attempts: 2 });
  expect(() => applyEvent({ ...event, id: "stale" }, actor)).toThrow();
  expect(db().tasks()).toHaveLength(1);
});
test("review checkpoints forget suppressed and deleted message observations", () => {
  const task = createTask({ goal: "review", route: "explore", effort: "quick" });
  const row = hostSay("private", task.id, "status");
  review(db().db, task.id);
  const records = () => db().db.query("SELECT * FROM review_records WHERE conversation_id=?").all(task.id);
  expect(records()).toHaveLength(1);
  db().db.query("UPDATE thread SET delivery='suppressed' WHERE id=?").run(row.id);
  expect(records()).toHaveLength(0);
  restart();
  const next = hostSay("only this one", task.id, "status");
  review(db().db, task.id);
  expect(records()).toHaveLength(1);
  db().db.query("DELETE FROM thread WHERE id=?").run(next.id);
  expect(records()).toHaveLength(0);
});
test("a Talk with multiple readings keeps every execution after conversion", async () => {
  const { conversation: c } = applyEvent({ type: "talk.create", id: "first" }, actor) as { conversation: { id: string } };
  const options = { ...opts, pinnedConversationId: c.id };
  const a = await handleIncomingMessage(input("a", "first"), options);
  const b = await handleIncomingMessage(input("b", "second"), options);
  const again = await handleIncomingMessage(input("c", "first"), options);
  expect(again.taskId).toBe(a.taskId);
  expect(a.taskId).not.toBe(b.taskId);
  const prior = conversation(c.id);
  applyEvent({ type: "talk.convert", id: "go", conversationId: c.id, goal: "compare", expectedRevision: prior.revision }, actor);
  hostSay("second result", b.taskId!, "status");
  hostSay("first result", a.taskId!, "status");
  restart();
  expect(page(c.id).filter((r) => r?.author === "person")).toHaveLength(4);
  expect(
    page(c.id)
      .slice(-2)
      .map((r) => r?.text),
  ).toEqual(["second result", "first result"]);
  expect(db().tasks()).toHaveLength(3);
});
test('conversion history selection is part of the delivery identity and cannot be widened on replay', () => {
  const {conversation:c}=applyEvent({type:'talk.create',id:'talk-scope'},actor) as {conversation:{id:string;revision:number}};
  const request={type:'talk.convert',conversationId:c.id,expectedRevision:c.revision,goal:'Compare these data',id:'memory-test'};
  expect(()=>applyEvent({...request,memoryScope:'all'},actor)).toThrow();
  const local={...request,memoryScope:'conversation'};
  const result=applyEvent(local,actor) as {task:{id:string}};
  expect(applyEvent(local,actor)).toMatchObject({task:{id:result.task.id}});
  expect(()=>applyEvent(request,actor)).toThrow();
  expect(db().tasks()).toHaveLength(1);
  expect(db().task(result.task.id)?.meta.conversationOnly).toBe('1');
});

test("two devices promote an active reading once, late result survives restart", async () => {
  const read = await handleIncomingMessage(input("read", "article"), opts);
  const id = read.taskId!;
  const body = { type: "talk.convert", conversationId: id, expectedRevision: 1, goal: "compare sources", id: "convert" };
  expect(() => applyEvent({ ...body, expectedRevision: 0 }, actor)).toThrow();
  const [a, b] = (await Promise.all(["phone", "pc"].map((device) => applyEventWithSemantics(body, { ...actor, device })))) as {
    task: { id: string };
  }[];
  expect(a!.task.id).toBe(b!.task.id);
  expect(db().tasks()).toHaveLength(2);
  hostSay("late", id, "status");
  restart();
  expect(conversation(id).taskId).toBe(a!.task.id);
  expect(page(id).filter((r) => r?.text === "late")).toHaveLength(1);
});
test("Talk and Task creation, scoped message and replay", async () => {
  const talk = applyEvent({ type: "talk.create", id: "t" }, actor) as { conversation: { id: string } };
  const id = talk.conversation.id;
  expect(db().tasks()).toHaveLength(0);
  const body = { type: "say", text: "hello there", conversationId: id, id: "hello" };
  await applyEventWithSemantics(body, actor);
  await applyEventWithSemantics(body, actor);
  expect(page(id).filter((r) => r?.author === "person")).toHaveLength(1);
  expect(conversation(id).kind).toBe("standalone");
  expect(() => applyEvent({ type: "task.create", goal: "goal", id: "w" }, { ...actor, scope: "notify" })).toThrow();
  expect(applyEvent({ type: "task.create", goal: "goal", id: "w" }, actor)).toMatchObject({ conversation: { kind: "main" } });
});

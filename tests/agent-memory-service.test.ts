import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create as createStdio } from "../src/harness/stdio";
import { parseManifest } from "../src/harness/manifest";
import { parseStart, piToolNames, wireSpec } from "../src/harness/pi-protocol";
import { personalScope, projectScope, refreshTopic } from "../src/recent-topic";
import { Store, db, useStore } from "../src/store";
import { grantForTask, type Grant } from "../src/context/scope";
import { ensureMemory, longNotes, projectForTask, remember } from "../src/wake/memory";
import { endAttemptById, openAttempt } from "../src/engine/attempt";
import { memoryGateway } from "../src/knowledge/gateway";
import { addKnowledgeEvidence, memoryEpoch, putKnowledgeEdge, putKnowledgeNode, touchKnowledgeEpoch } from "../src/knowledge/graph";
import { listProposals, pendingProposalDetail, reviewProposal } from "../src/knowledge/proposals";
import { listPages, wikiDir, writePage, type WikiSource } from "../src/wiki";
import { sessionGrantKey, strictResume } from '../src/engine/session';
import type { Installed } from '../src/harness/registry';
import { reviewMemoryCandidate } from "../src/memory-commit";
import type { HarnessPolicy } from "../src/harness/types";
import { withSessionReadCapture } from '../src/governance/read-ledger';
import { retrieve } from '../src/knowledge/retrieve';
import type { Session, Task } from "../src/types";

let home = "";
const ORIGINAL = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR, VICBOT_OWNER: process.env.VICBOT_OWNER };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-agent-memory-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  delete process.env.VICBOT_OWNER;
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function task(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "t_alpha",
    title: "Alpha project work",
    goal: "Check the Alpha project decisions",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "working",
    statusReason: null,
    rootId: "t_alpha",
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
    meta: { project: "Alpha", projectLabel: "Alpha" },
    budget: { toolCalls: 20, minutes: 10, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

const policy = (maxToolCalls = 20): HarnessPolicy => ({
  trust: "read", sandbox: "read-only", tools: "read", approvals: "never", thinking: "low",
  network: false, web: false, maxToolCalls, maxMinutes: 10, maxCost: 1,
});

function parse(value: string): Record<string, any> {
  return JSON.parse(value) as Record<string, any>;
}

function bridge(t: Task, attemptId: string, recipient: "pi" | "stdio" = "pi", p = policy()) {
  const made = memoryGateway(t, attemptId, p, () => false, { recipient, harnessId: recipient === "pi" ? "pi" : "codex" });
  if (!made) throw new Error("bridge not available");
  return made;
}

for(const mode of ['local','recall','overview','unrequested','parallel','withdrawn','pending','convert','other','personal','restricted','downgraded','collision'] as const)
  test(`Talk memory tools stay within the current recall decision (${mode})`,()=>{
    const meta={project:'Alpha',projectLabel:'Alpha',actorScope:'full',actorDevice:'local',projectBound:'1'};
    const current=task({meta});db().putTask(current);
    const old=task({id:'t_old',rootId:'t_old',title:'Older meeting 728',status:'done',result:'Report ready',
      meta:mode==='personal'?{}:{...meta,...(mode==='parallel'?{parallel:'side'}:{}),...(mode==='restricted'?{conversationOnly:'1'}:{}),
        ...(mode==='other'||mode==='collision'?{project:'Beta',projectLabel:'Beta'}:{}),...(mode==='collision'?{projectId:projectForTask(current).id}:{})}});
    db().putTask(old);
    const say=(t:Task,text:string,pending=false)=>db().addThread({author:'person',kind:'say',taskId:t.id,text,cardId:null,pointer:null,delivery:'sent',
      ...(pending?{frame:{decision:'ack',reason:'stopped',taskId:t.id,confidence:1,noteId:null,alt:null,unappliedChange:mode==='convert'?'convert':'clarify'}}:{})});
    say(old,'Attendance sheet Ravenbridge lists 728 people.',mode==='pending'||mode==='convert');
    say(current,'Attendance sheet Ravenbridge lists 156 people.');
    expect(refreshTopic(old.id,{eventId:'old'}).topic?.scopeId).toBe(mode==='personal'?personalScope('local'):projectScope(old.meta.project!));
    if(mode==='withdrawn')db().putTask({...old,status:'cancelled'});
    const attempt=openAttempt(current);
    const recall=!['local','unrequested'].includes(mode);
    const overview=['overview','unrequested','other','parallel','withdrawn','personal','restricted','collision'].includes(mode);
    const node=putKnowledgeNode({label:'Ravenbridge private team',kind:'entity',access:{scope:projectScope('Alpha'),ownerId:'local'},verification:'confirmed'});
    addKnowledgeEvidence({nodeId:node.id,sourceKind:'task',sourceId:old.id,sourceVersion:String(old.updatedAt)});
    const tools=memoryGateway(current,attempt.attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true,
      talk:{recall,overview}})!;
    if(mode==='downgraded'){
      db().putTask({...current,meta:{...current.meta,actorScope:'standard'}});
      expect(()=>tools.call('memory_search',{query:'Ravenbridge'})).toThrow();
      return;
    }
    for(const intent of ['history','topic','verbatim','current','decision']){
      const hits=parse(tools.call('memory_search',{query:'Ravenbridge',intent})).result.hits;
      expect(hits.some((h:{snippet:string})=>h.snippet.includes('156'))).toBeTrue();
      expect(hits.some((h:{snippet:string})=>h.snippet.includes('728'))).toBe(mode==='recall'||mode==='overview');
    }
    if(!overview||!recall){
      expect(tools.names).not.toContain('project_context');
      expect(()=>tools.call('project_context',{})).toThrow(/not available/);
    }else expect(tools.call('project_context',{}).includes('728')).toBe(mode==='overview');
    expect(tools.names.includes('knowledge_query')).toBe(recall);
    if(recall)expect(tools.call('knowledge_query',{query:'Ravenbridge'}).includes(node.id)).toBe(['recall','overview','pending','convert'].includes(mode));
    expect(tools.names).toContain('memory_recall');
  });

for(const mode of ['local','recall','parallel'] as const) test(`Talk Wiki search honors task provenance (${mode})`,()=>{
  const meta={project:'Atlas',projectLabel:'Atlas',actorDevice:'local',actorScope:'full',projectBound:'1'};
  const current=task({meta});db().putTask(current);
  const old=task({id:'t_atlas',rootId:'t_atlas',status:'done',result:'Record delivered',meta:{...meta,...(mode==='parallel'?{parallel:'side'}:{})}});
  db().putTask(old);
  const page=writePage({kind:'topics',title:'Heron migration',scope:projectScope('Atlas'),project:'Atlas',body:'Heron count 935',
    sources:[{kind:'task',id:old.id,version:'1'}],origin:'task-done'});
  expect(page.problem).toBeNull();
  const bridge=memoryGateway(current,openAttempt(current).attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true,
    talk:{recall:mode!=='local',overview:false}})!;
  expect(bridge.call('wiki_search',{query:'Heron'}).includes('935')).toBe(mode==='recall');
  if(mode!=='recall')expect(()=>bridge.call('wiki_read',{id:page.page!.id})).toThrow();
});

for (const mode of ['local','same','parallel','outside','stale','cycle','missing','suspended','pending'] as const)
  test(`Talk checks the provenance of a nested Wiki page before tools, graph retrieval and resume (${mode})`,()=>{
    const meta={project:'Atlas',projectLabel:'Atlas',actorDevice:'local',actorScope:'full',projectBound:'1'};
    const current=task({meta});db().putTask(current);
    const old=task({id:'t_orig',rootId:'t_orig',status:'done',result:'Report ready',meta:{...meta,
      ...(mode==='parallel'?{parallel:'elsewhere'}:{}),...(mode==='outside'?{project:'Beta',projectLabel:'Beta'}:{})}});
    db().putTask(old);
    const row=db().addThread({author:'person',kind:'say',taskId:old.id,text:'Nested field 938',delivery:'sent',cardId:null,pointer:null,
      ...(mode==='pending'?{frame:{decision:'ack',taskId:old.id,reason:'stopped',confidence:1,noteId:null,alt:null,unappliedChange:'clarify'}}:{})});
    const page=(title:string,sources:WikiSource[])=>writePage({kind:'ideas',title,scope:projectScope('Atlas'),project:'Atlas',body:`${title} count 938`,sources,origin:'task-done'}).page!;
    const original=page('Original',[{kind:'message',id:String(row.id),version:'1'}]);
    const middle=page('Intermediate',[{kind:'wiki',id:mode==='missing'?'wiki:missing':original.id,version:mode==='stale'?'99':String(original.version)}]);
    const last=page('Grebe',[{kind:'wiki',id:middle.id,version:String(middle.version)}]);
    if(mode==='cycle'){
      const file=join(wikiDir(),original.kind,original.slug+'.md');
      writeFileSync(file,readFileSync(file,'utf8').replace(/^sources: .*$/m,`sources: wiki:${last.id}@${last.version}`));
    }
    if(mode==='suspended')db().patchTask(old.id,{status:'cancelled'});
    const node=putKnowledgeNode({label:'Grebe found 938',kind:'entity',access:{scope:projectScope('Atlas'),ownerId:'local'},verification:'confirmed'});
    addKnowledgeEvidence({nodeId:node.id,sourceKind:'wiki',sourceId:last.id,sourceVersion:String(last.version)});
    const recall=mode!=='local',allowed=mode==='same';
    const tools=memoryGateway(current,openAttempt(current).attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true,talk:{recall,overview:false}})!;
    const now=Date.now();
    db().putSession({id:'s_1',taskId:current.id,harness:'pi',nativeId:'previous',cwd:current.cwd,state:'live',lostReason:null,
      createdAt:now,usedAt:now,grantKey:sessionGrantKey(current,grantForTask(current),{harness:'pi',model:null}),memoryEpoch:memoryEpoch(),
      readsTracked:true,reads:[{kind:'wiki',id:last.id,version:String(last.version)}]});
    const pi={manifest:{id:'pi',capabilities:{resume:'cursor'}}} as unknown as Installed;
    const resume=strictResume(current,pi,true,null,false,!recall,false).resume;
    expect({search:tools.call('wiki_search',{query:'Grebe'}).includes('938'),
      graph:recall && tools.call('knowledge_query',{query:'Grebe'}).includes(node.id),resume:!!resume})
      .toEqual({search:allowed,graph:allowed,resume:allowed});
    if(!allowed)expect(()=>tools.call('wiki_read',{id:last.id})).toThrow();
  });

test('an exact note title does not displace fields from a bounded search excerpt',()=>{
  const t=task();db().putTask(t);
  const title='april-inventory-for-north-station';
  const body='a'.repeat(224)+' 42 kg '+'b'.repeat(250);
  remember(t.id,{key:title,subject:title,area:'research',text:`Title: ${title}\n${body}`,scope:'long',visibility:'project',origin:'person'});
  const tools=memoryGateway(t,openAttempt(t).attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true})!;
  const hit=parse(tools.call('memory_search',{query:title})).result.hits[0];
  expect(hit.title).toBe(title);
  expect(hit.snippet).toBe(body.slice(0,240));
  const scoped=memoryGateway(t,openAttempt(t).attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true,
    talk:{recall:true,overview:false,recordSearch:true,noteLayout:`${hit.id}@v2`}})!;
  expect(()=>scoped.call('memory_search',{query:title})).toThrow('expected note layout');
});

test('a selected project label matching another note id grants no access to the note',()=>{
  const first=task();db().putTask(first);
  remember(first.id,{key:'ferry',subject:'Ferry schedule',area:'research',text:'The Ferry docks at pier 729.',scope:'long',visibility:'project',origin:'person'});
  const note=longNotes().find(n=>n.key==='ferry')!;
  expect(note.project).toBe(projectForTask(first).id);
  const selected=task({id:'t_label',rootId:'t_label',meta:{actorScope:'full',actorDevice:'local',projectBound:'1',
    project:note.project,projectLabel:note.project}});db().putTask(selected);
  const tools=memoryGateway(selected,openAttempt(selected).attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true,talk:{recall:true,overview:false}})!;
  expect(tools.call('memory_search',{query:'Ferry'})).not.toContain('729');
  expect(()=>tools.call('memory_recall',{id:note.id})).toThrow();
});

for(const mode of ['local','recall','search'] as const) test(`memory search only reads the surfaces it can return (${mode})`,async()=>{
  const current=task({meta:{project:'Atlas',projectLabel:'Atlas',actorDevice:'local',actorScope:'full',projectBound:'1'}});
  db().putTask(current);
  const row=db().addThread({taskId:current.id,author:'person',kind:'say',cardId:null,pointer:null,delivery:'sent',text:'Field trip to Caravel basin'});
  const page=writePage({kind:'topics',title:'Caravel basin',scope:projectScope('Atlas'),project:'Atlas',body:'Caravel basin archive',
    sources:[{kind:'task',id:current.id,version:String(current.updatedAt)}],origin:'task-done'}).page!;
  const tools=memoryGateway(current,openAttempt(current).attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true,
    talk:{recall:mode!=='local',overview:false,...(mode==='search'?{recordSearch:true as const}:{})}})!;
  const grant={...grantForTask(current),talkRecall:mode!=='local'};
  expect(retrieve('Caravel','current',grant).hits.some(h=>h.kind==='wiki' && h.id===page.id)).toBeTrue();
  const now=Date.now();
  const session:Session={id:'search_session',taskId:current.id,harness:'pi',nativeId:null,cwd:current.cwd,state:'live',lostReason:null,createdAt:now,usedAt:now};
  const result=await withSessionReadCapture(session,async()=>parse(tools.call('memory_search',{query:'Caravel'})));
  expect(result.result.hits.map((h:{id:string})=>h.id)).toEqual([`thread:${row.id}`]);
  expect(session.reads?.map(r=>[r.kind,r.id])).toEqual([['message',String(row.id)]]);
  const wiki=tools.call('wiki_search',{query:'Caravel'});
  expect(wiki).toContain(page.id);
});

test('a selected project record search cannot turn into a detail read by mutating the tool list',()=>{
  const current=task({meta:{actorScope:'full',actorDevice:'local',projectBound:'1',project:'Atlas',semanticKnowledgeOnly:'1'}});
  db().putTask(current);
  const tools=memoryGateway(current,openAttempt(current).attemptId,policy(),()=>false,{recipient:'pi',harnessId:'pi',readOnly:true,
    talk:{recall:true,overview:false,recordSearch:true}})!;
  expect(tools.names.sort()).toEqual(['knowledge_query','memory_search','source_search','wiki_search']);
  tools.names.push('project_context','knowledge_evidence');
  expect(()=>tools.call('project_context',{})).toThrow(/not available/);
  expect(()=>tools.call('knowledge_evidence',{})).toThrow(/not available/);
});

test("memory tools read only the task's project, and the attempt, budget and epoch are rechecked", () => {
  const alpha = task();
  db().putTask(alpha);
  const attempt = openAttempt(alpha);
  const note = remember(alpha.id, { key: "alpha-detail", subject: "Alpha detail", text: "The Alpha cohort included 153 participants.", scope: "long", visibility: "project", area: "research", origin: "person" });
  expect(note).toBeTruthy();
  const id = longNotes().find((entry) => entry.key === "alpha-detail")!.id;
  const tools = bridge(alpha, attempt.attemptId);
  expect(tools.names).toContain("memory_search");
  expect(tools.names).toContain("knowledge_timeline");
  expect(tools.names).not.toContain('wiki_propose');
  const search = parse(tools.call("memory_search", { query: "Alpha cohort" }));
  expect(search.ok).toBe(true);
  expect(search.result.hits.some((hit: any) => hit.id === id)).toBe(true);
  const recall = parse(tools.call("memory_recall", { id }));
  expect(recall.result.text).toContain("153 participants");
  expect(recall.egress).toMatchObject({ recipient: "pi", purpose: "question" });

  const beta = task({ id: "t_beta", rootId: "t_beta", title: "Beta project", goal: "Check Beta", meta: { project: "Beta", projectLabel: "Beta" } });
  db().putTask(beta);
  const betaAttempt = openAttempt(beta);
  const betaTools = bridge(beta, betaAttempt.attemptId);
  const betaSearch = parse(betaTools.call("memory_search", { query: "Alpha cohort" }));
  expect(betaSearch.result.hits).toEqual([]);

  // The epoch is global and conservative: a change after the bridge was issued refuses the next call.
  touchKnowledgeEpoch("test-change");
  expect(() => tools.call("memory_search", { query: "Alpha cohort" })).toThrow(/memory changed/);

  // A revoked attempt is refused even while its callback still exists.
  const gamma = task({ id: "t_gamma", rootId: "t_gamma", meta: { project: "Gamma", projectLabel: "Gamma" } });
  db().putTask(gamma);
  const gammaAttempt = openAttempt(gamma);
  const revoked = bridge(gamma, gammaAttempt.attemptId);
  endAttemptById(gammaAttempt.attemptId, "revoked", "test revocation");
  expect(() => revoked.call("memory_search", { query: "anything" })).toThrow(/revoked/);

  const delta = task({ id: "t_delta", rootId: "t_delta", meta: { project: "Delta", projectLabel: "Delta" } });
  db().putTask(delta);
  const deltaAttempt = openAttempt(delta);
  const tight = bridge(delta, deltaAttempt.attemptId, "pi", policy(1));
  tight.call("memory_search", { query: "Delta" });
  expect(() => tight.call("memory_search", { query: "Delta" })).toThrow(/tool calls/);
});

test("an external recipient gets project excerpts, but not raw memory, conversation rows or full recall", () => {
  const researcher = task({ id: "t_researcher", rootId: "t_researcher", role: "explore", title: "Alpha research", goal: "Research Alpha" });
  db().putTask(researcher);
  const attempt = openAttempt(researcher);
  remember(researcher.id, { key: "alpha-method", subject: "Alpha method", text: "The Alpha method used matched sampling across 153 records.", scope: "long", visibility: "project", area: "research", origin: "person" });
  const id = longNotes().find((entry) => entry.key === "alpha-method")!.id;
  const tools = bridge(researcher, attempt.attemptId, "stdio");
  expect(tools.names).not.toContain('memory_propose');
  expect(()=>tools.call('wiki_propose',{})).toThrow();
  expect(parse(tools.call('project_context', {limit:5})).result.scope).toBe(projectScope('Alpha'));
  const search = parse(tools.call("memory_search", { query: "Alpha method" }));
  expect(search.egress.recipient).toBe("stdio");
  expect(search.result.hits.find((hit: any) => hit.id === id)?.snippet.length).toBeLessThanOrEqual(240);
  expect(() => tools.call("memory_recall", { id })).toThrow(/not available|raw memory/);
  expect(() => tools.call("memory_history", { id })).not.toThrow();
  const history = parse(tools.call("memory_history", { id }));
  expect(history.result.activityOmitted).toBe(true);
  expect(history.result.activity).toEqual([]);

  const personal = task({ id: "t_personal", rootId: "t_personal", meta: { kind: "librarian" } });
  db().putTask(personal);
  const personalAttempt = openAttempt(personal);
  remember(personal.id, { key: "private-preference", subject: "A personal preference", text: "I prefer tea in the morning.", scope: "long", visibility: "global", area: "life", origin: "person" });
  const privateId = longNotes().find((entry) => entry.key === "private-preference")!.id;
  const personalTools = bridge(personal, personalAttempt.attemptId, "stdio");
  expect(() => personalTools.call('project_context', {})).toThrow(/project|not available/);
  const privateSearch = parse(personalTools.call("memory_search", { query: "tea morning" }));
  expect(privateSearch.result.hits.some((hit: any) => hit.id === privateId)).toBe(false);
  expect(() => personalTools.call("memory_history", { id: privateId })).toThrow(/no such memory note in this grant/);
});

test("memory proposals enter the review inbox and an agent cannot approve them, including its own", () => {
  const proposer = task({ id: "t_proposer", rootId: "t_proposer", role:'build',meta: { knowledgeMaintenance:'1',actorScope:'full', project: "Alpha", projectLabel: "Alpha" } });
  db().putTask(proposer);
  const attempt = openAttempt(proposer);
  const tools = bridge(proposer, attempt.attemptId);
  const proposed = parse(tools.call("memory_propose", { text: "The Alpha protocol uses matched sampling.", key: "alpha-protocol", area: "research" }));
  expect(proposed.result.status).toBe("pending_review");
  const candidate = db().memoryCandidates(10).find((entry) => entry.write.key === "alpha-protocol")!;
  expect(candidate).toBeTruthy();
  expect(() => tools.call("memory_review_candidate", { id: candidate.id, recommendation: "accept", note: "looks right" })).toThrow(/own candidate/);

  const reviewer = task({ id: "t_reviewer", rootId: "t_reviewer", role:'build',meta: { knowledgeMaintenance:'1',actorScope:'full', project: "Alpha", projectLabel: "Alpha" } });
  db().putTask(reviewer);
  const reviewAttempt = openAttempt(reviewer);
  const reviewerTools = bridge(reviewer, reviewAttempt.attemptId);
  const listed = parse(reviewerTools.call("memory_candidates", {}));
  expect(listed.result.candidates.some((entry: any) => entry.id === candidate.id && entry.proposal === false)).toBe(true);
  const recommended = parse(reviewerTools.call("memory_review_candidate", { id: candidate.id, recommendation: "accept", note: "Matches the source row." }));
  expect(recommended.result.status).toBe("pending");
  expect(db().memoryCandidateDecision(candidate.id)).toBeNull();
  reviewMemoryCandidate(candidate.id, { action: "accept" }, { device: "test", scope: "full" });
  expect(longNotes().some((entry) => entry.key === "alpha-protocol" && entry.text.includes("matched sampling"))).toBe(true);
});

test("forgetting a note includes pending corrections in the confirmation scope", async () => {
  const { previewForget, permanentForget } = await import("../src/governance/forget");
  const t = task({ id: "t_forget", rootId: "t_forget", role:'build',meta: { knowledgeMaintenance:'1',actorScope:'full', project: "Alpha" } });
  db().putTask(t);
  const attempt = openAttempt(t);
  remember(t.id, { key: "alpha-size", subject: "Alpha size", text: "Alpha had 120 participants.", scope: "long", visibility: "project", area: "research", origin: "person" });
  const note = longNotes().find(entry => entry.key === "alpha-size")!;
  const target = { kind: "note" as const, id: note.id };
  const before = previewForget(target);
  const tools = bridge(t, attempt.attemptId);
  const proposed = parse(tools.call("memory_propose_correction", { id: note.id, expectedVersion: note.version, text: "Alpha had 153 participants." }));
  const after = previewForget(target);
  expect(after.proposalIds).toContain(proposed.result.id);
  expect(after.digest).not.toBe(before.digest);
  permanentForget({ target, digest: after.digest, confirm: true }, { device: "test", scope: "full" });
  expect(listProposals({ status: "pending" })).toHaveLength(0);
});

test("a correction and a wiki page are proposals until the person accepts them", () => {
  const t = task({ id: "t_librarian", rootId: "t_librarian", role:'build',meta: { knowledgeMaintenance:'1',actorScope:'full', project: "Alpha", projectLabel: "Alpha" } });
  db().putTask(t);
  const attempt = openAttempt(t);
  const noteId = longNotes().length;
  remember(t.id, { key: "alpha-size", subject: "Alpha size", text: "The Alpha cohort included 120 participants.", scope: "long", visibility: "project", area: "research", origin: "person" });
  const note = longNotes().find((entry) => entry.key === "alpha-size")!;
  expect(noteId).toBe(0);
  const tools = bridge(t, attempt.attemptId);
  const proposed = parse(tools.call("memory_propose_correction", { id: note.id, expectedVersion: note.version, text: "The Alpha cohort included 153 participants.", sourceRef: "thread:1" }));
  expect(proposed.result.status).toBe("pending");
  expect(longNotes().find((entry) => entry.id === note.id)!.text).toContain("120");
  const pending = listProposals({ status: "pending" });
  expect(pending.length).toBe(1);
  expect(() => tools.call("memory_review_candidate", { id: pending[0]!.id, recommendation: "accept", note: "self review" })).toThrow(/own proposal/);
  reviewProposal(pending[0]!.id, "accept", { device: "test", scope: "full" });
  expect(longNotes().find((entry) => entry.id === note.id)!.text).toContain("153");
  expect(longNotes().find((entry) => entry.id === note.id)!.version).toBe(note.version + 1);

  const afterReview = bridge(t, attempt.attemptId);
  const pageProposal = parse(afterReview.call("wiki_propose", {
    kind: "topics",
    title: "Alpha protocol",
    body: "The Alpha protocol uses matched sampling and was reviewed against the source note.",
    sources: [{ kind: "task", id: t.id, version: String(t.updatedAt) }],
  }));
  expect(pageProposal.result.status).toBe("pending");
  expect(listPages().some((page) => page.title === "Alpha protocol")).toBe(false);
  const detail = pendingProposalDetail(pageProposal.result.id)!;
  expect(detail.text).toContain('matched sampling');
  expect(detail.sources.length).toBeGreaterThan(0);
  reviewProposal(pageProposal.result.id, "accept", { device: "test", scope: "full" });
  expect(pendingProposalDetail(pageProposal.result.id)).toBeNull();
  const page = listPages().find((entry) => entry.title === "Alpha protocol")!;
  expect(page).toBeTruthy();
  expect(() => afterReview.call("wiki_search", { query: "matched sampling" })).toThrow(/memory changed/);
  const afterWiki = bridge(t, attempt.attemptId);
  const wikiSearch = parse(afterWiki.call("wiki_search", { query: "matched sampling" }));
  expect(wikiSearch.result.pages.some((entry: any) => entry.id === page.id)).toBe(true);
  const wikiRead = parse(afterWiki.call("wiki_read", { id: page.id }));
  expect(wikiRead.result.body).toContain("matched sampling");
});

test("knowledge, wiki and project tools return only objects the grant can read", () => {
  const t = task();
  db().putTask(t);
  const attempt = openAttempt(t);
  const project = projectForTask(t);
  const scope = projectScope("Alpha");
  const node = putKnowledgeNode({ label: "Alpha cohort", kind: "entity", access: { scope, ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ nodeId: node.id, sourceKind: "task", sourceId: t.id, sourceVersion: String(t.updatedAt) });
  const target = putKnowledgeNode({ label: "Matched sampling", kind: "method", access: { scope, ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ nodeId: target.id, sourceKind: "task", sourceId: t.id, sourceVersion: String(t.updatedAt) });
  const edge = putKnowledgeEdge({ fromId: node.id, toId: target.id, relation: "uses", access: { scope, ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ edgeId: edge.id, sourceKind: "task", sourceId: t.id, sourceVersion: String(t.updatedAt) });
  const tools = bridge(t, attempt.attemptId);
  const query = parse(tools.call("knowledge_query", { query: "Alpha cohort", limit: 10 }));
  expect(query.result.starts.some((entry: any) => entry.id === node.id)).toBe(true);
  const relations = parse(tools.call("knowledge_relations", { id: node.id }));
  expect(relations.result.relations.some((entry: any) => entry.node.id === target.id && entry.relation === "uses")).toBe(true);
  const evidence = parse(tools.call("knowledge_evidence", { kind: "node", id: node.id }));
  expect(evidence.result.evidence.length).toBe(1);
  expect(evidence.result.evidence[0].verified).toBe(true);
  const timeline = parse(tools.call("knowledge_timeline", { id: node.id, history: true }));
  expect(timeline.result.entries.some((entry: any) => entry.id === node.id && entry.kind === "object")).toBe(true);

  const context = parse(tools.call("project_context", {}));
  expect(context.result.label).toBe(project.label);
  expect(context.result.tasks.total).toBe(1);

  const beta = task({ id: "t_beta2", rootId: "t_beta2", meta: { project: "Beta", projectLabel: "Beta" } });
  db().putTask(beta);
  const betaTools = bridge(beta, openAttempt(beta).attemptId);
  expect(() => betaTools.call("knowledge_relations", { id: node.id })).toThrow(/no such knowledge object/);
});

test("the memory epoch is part of the result freshness check", () => {
  const t = task();
  db().putTask(t);
  const attempt = openAttempt(t);
  const before = memoryEpoch();
  const tools = bridge(t, attempt.attemptId);
  expect(parse(tools.call("project_context", {})).result.id).toBe(projectForTask(t).id);
  touchKnowledgeEpoch("new decision");
  expect(memoryEpoch()).toBeGreaterThan(before);
  expect(() => tools.call("project_context", {})).toThrow(/memory changed/);
});

test("the grant the bridge was issued for is re-derived, not copied", () => {
  const t = task();
  db().putTask(t);
  const attempt = openAttempt(t);
  const tools = bridge(t, attempt.attemptId);
  const grant = grantForTask(t) as Grant;
  expect(grant.knowledge).toBe(true);
  db().patchTask(t.id, { meta: { ...t.meta, grantRev: "2" } });
  expect(() => tools.call("project_context", {})).toThrow(/permission changed/);
});


test("the Pi wire carries the host tool names and never widens a no-tools policy", () => {
  const run = { runId: "r", cwd: "/tmp", system: null, prompt: "q", policy: policy(), resume: null, sessionDir: "/tmp/s" };
  const wire = wireSpec(run, ["memory_search", "knowledge_query"]);
  expect(wire).toMatchObject({ knowledge: true, tools: ["memory_search", "knowledge_query"] });
  const parsed = parseStart({ t: "start", spec: wire })!;
  expect(parsed.tools).toEqual(["memory_search", "knowledge_query"]);
  expect(piToolNames("knowledge", parsed.tools!)).toEqual(["memory_search", "knowledge_query"]);
  expect(piToolNames("read", ["memory_search"])).toEqual(["read", "ls", "grep", "find", "memory_search"]);
  expect(parseStart({t:'start',spec:{...wire,policy:{...policy(),tools:'none'}}})).toBeNull();
  const noTools = parseStart({ t: 'start', spec: wireSpec({...run,policy:{...policy(),tools:'none'}},['memory_search']) })!;
  expect(noTools.knowledge).toBe(false);
  expect(piToolNames(noTools.policy.tools, noTools.tools ?? [])).toEqual([]);
});

test("a stdio agent sees only the host tool names and its request reaches the same bridge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-stdio-memory-"));
  writeFileSync(join(dir, "main.ts"), `import { createInterface } from "node:readline";
const write = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const m = JSON.parse(line);
  if (m.t === "hello") write({ t: "ready", session: "stdio-memory-1" });
  if (m.t === "turn") {
    write({ t: "text", d: "tools:" + m.tools.join(",") });
    write({ t:'tool_request', id:'direct', name:'knowledge_query', input:{query:'forbidden'} });
    write({ t:'tool_request', id:'q1', name:'codemode', input:{code:'return await tools.knowledge_query({query:"Alpha"})'} });
  }
  if (m.t === "tool_result") {
    if(m.id==='direct'){write({t:'text',d:'direct:'+m.ok});continue;}
    write({ t: "text", d: "result:" + (m.ok ? m.result : m.error) });
    write({ t: "done", text: "" });
  }
}
`);
  const manifest = parseManifest({
    id: "stdio-memory",
    name: "stdio memory fixture",
    protocol: "1.4",
    entry: { kind: "stdio", cmd: [process.execPath, "run", join(dir, "main.ts")] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
  const calls: string[] = [];
  const run = createStdio(manifest).spawn({
    runId: "r_stdio",
    cwd: dir,
    system: null,
    prompt: "ask",
    policy: policy(),
    resume: null,
    sessionDir: dir,
    hostTools: {
      names: ["knowledge_query"],
      call(name, input) {
        calls.push(`${name}:${(input as { query?: string }).query}`);
        return JSON.stringify({ ok: true, result: "alpha evidence" });
      },
    },
  });
  const texts: string[] = [];
  for await (const event of run.events) if (event.kind === "text") texts.push(event.text);
  expect(texts).toContain('tools:codemode');
  expect(texts).toContain('direct:false');
  expect(texts).toContain("result:" + JSON.stringify({ ok: true, result: "alpha evidence" }));
  expect(calls).toEqual(["knowledge_query:Alpha"]);
});

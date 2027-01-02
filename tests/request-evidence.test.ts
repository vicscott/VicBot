import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {issueDevice,revokeDevice} from '../src/auth';
import {readTurnFile,turnFiles} from '../src/engine/turn-file';
import {claimForTask,resolveForMessage,uploadAttachment} from '../src/attachments';
import {captureCallReads} from '../src/governance/read-ledger';
import { createTask } from "../src/engine/create";
import { delegate, PERSON, revokeDelegation } from '../src/context/delegation';
import { bindApprovedWrite } from '../src/continuity/request-evidence';
import { openAttempt } from "../src/engine/attempt";
import { settle } from "../src/engine/settle";
import { resetAdmissionState } from "../src/engine/spend";
import {
  beginRequestEvidence,
  forgetRequestEvidenceTasks,
  latestRequestEvidenceForTask,
  readRequestEvidence,
  recordRequestFailure,
  recordRequestNeeds,
  recordRequestReads,
  requestEvidenceKey,
  requestEvidenceProblem,
} from "../src/continuity/request-evidence";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { claimTrace, linkTrace, withTrace } from "../src/trace";
import type { SavedSource, Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-request-evidence-unit-"));
  process.env.VICBOT_HOME = dir;
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  resetAdmissionState();
  db().close();
  useStore(new Store(":memory:"));
  rmSync(dir, { recursive: true, force: true });
});

function saved(updatedAt = 100): SavedSource {
  return {
    id: "lib_r51", url: "https://example.org/r51", title: "R51 feedback", note: "", tags: [],
    origin: "manual", originDetail: null, taskId: null, rootId: null,
    createdAt: 100, updatedAt, status: "unchecked", checkedAt: null, httpStatus: null,
    contentType: null, bytes: null, checkError: null, doi: "10.1000/r51",
    articlePaper: {
      doi: "10.1000/r51", pmid: null, arxiv: null, title: "R51 feedback", authors: ["Ada"], year: 2026,
      venue: "Reading Group", type: "article", url: "https://example.org/r51", volume: null, issue: null,
      pages: null, firstAuthor: "Ada", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    },
    articleEvidence: [{ id: "e1", section: "paper:results", text: "发放 220，回收 141，无效 9。", sourceUrl: "https://example.org/r51" }],
  };
}

function workingTask(role:'chat'|'explore'='chat', upload?:string,device='test'): { task: Task; trace: string; attemptId: string; key: string } {
  const task = createTask({
    goal: "继续读书会反馈 R51。原始发放 220，回收 136，无效 9。",
    role, route: "explore", effort: "quick", shape: "single", trust: "read",
    meta: { actorDevice: device, actorScope: "full", readChoices: "[]", packs: "[]" },
  });
  const moved = db().transition(task.id, ["queued"], "working", {}, "test work");
  expect(moved).not.toBeNull();
  const live = db().task(task.id)!;
  const { traceId } = claimTrace({ clientMsgId: `request-evidence-${task.id}` });
  linkTrace(traceId, task.id);
  const attempt = openAttempt(live, Date.now(), "work", "work", traceId);
  const key = requestEvidenceKey(live, { traceId });
  const actor={device,scope:'full' as const};
  const row=upload && withTrace(traceId,()=>db().addThread({taskId:task.id,author:'person',kind:'say',text:live.goal,cardId:null,pointer:null,delivery:'sent',attachments:claimForTask(resolveForMessage([upload],actor),task.id,actor)}));
  beginRequestEvidence(live, {
    key,
    identity: { traceId, personRowId: row ? row.id : null },
    attemptId: attempt.attemptId,
    purpose: "work",
    requestText: live.goal,
  });
  return { task: live, trace: traceId, attemptId: attempt.attemptId, key };
}

test('script upload reads bind current person row, device, attempt and version',async()=>{
  const {device}=issueDevice('test','full');
  const file=await uploadAttachment(new Request('http://test.local/',{method:'POST',headers:{'content-type':'text/plain','x-vicbot-name':'inventory.txt'},body:'corrected to 29'}),{device:device.id});
  const {task,attemptId,key}=workingTask('chat',file.id,device.id);
  const bound=turnFiles(task.id,attemptId);
  expect(bound).toHaveLength(1);
  const read=()=>readTurnFile(task.id,attemptId,bound,{index:1});
  const data=await captureCallReads(read,refs=>expect(refs).toEqual([{kind:'attachment',id:file.id,version:bound[0]!.version}]));
  expect(JSON.parse(data).result.text).toBe('corrected to 29');
  expect(()=>readTurnFile(task.id,attemptId,bound,{index:2})).toThrow();
  expect(()=>readTurnFile(task.id,workingTask().attemptId,bound,{index:1})).toThrow();
  db().patchTask(task.id,{meta:{...task.meta,actorDevice:'elsewhere'}});
  expect(read).toThrow();
  db().patchTask(task.id,{meta:task.meta});
  db().updateDevice({...device,scope:'standard'});
  expect(read).toThrow();
  db().updateDevice(device);
  expect(read).not.toThrow();
  db().db.query('UPDATE attachments SET updated_at=updated_at+1 WHERE id=?').run(file.id);
  expect(read).toThrow();
  const refreshed=turnFiles(task.id,attemptId);
  expect(refreshed).toHaveLength(1);
  expect(requestEvidenceProblem(task,key,{attemptId}).ok).toBeTrue();
  revokeDevice(device.id,{device:'local',scope:'full'});
  expect(()=>readTurnFile(task.id,attemptId,refreshed,{index:1})).toThrow();
  expect(requestEvidenceProblem(task,key,{attemptId}).reasons).toContain('device authorization changed');
});

test('an approved folder write applies only to the new attempt and cannot survive revocation and regrant',()=>{
  const {task,key,trace,attemptId}=workingTask('explore');
  const lend=()=>delegate({from:PERSON,to:task,caps:['write'],workspace:task.cwd,minutes:60,by:'person',reason:'approved handoff'});
  const loan=lend();
  if(!loan.ok)throw Error(loan.reason);
  bindApprovedWrite(task,key,loan.delegation.id);
  const next=openAttempt(task,Date.now(),'rework','rework',trace);
  const record=beginRequestEvidence(task,{key,attemptId:next.attemptId,purpose:'rework',requestText:task.goal});
  expect(record.authorization.caps.write).toBeFalse();
  expect(record.attempts.at(-1)?.caps.write).toBeTrue();
  expect(requestEvidenceProblem(task,key,{attemptId}).ok).toBeFalse();
  const check=()=>requestEvidenceProblem(task,key,{attemptId:next.attemptId});
  expect(check().reasons).toEqual([]);
  revokeDelegation(loan.delegation.id,'no longer approved');
  expect(check().ok).toBeFalse();
  expect(lend().ok).toBeTrue();
  expect(check().ok).toBeFalse();
});

test("a rework reuses the frozen reading and authority but records another attempt", () => {
  db().putSavedSource(saved());
  const { task, trace, attemptId, key } = workingTask();
  const first = { needsMaterial: false, refersToFile: false, wantsImage: false, conferenceSchedule: false, recallEarlierConversation: false };
  recordRequestNeeds(task, key, { request: first, output: null, projectRead: "record" });
  recordRequestReads(task, key, [{ kind: "source", id: "lib_r51", version: "100" }], {
    attemptId, runId: "r_first", complete: true,
  });
  const secondAttempt = openAttempt(task, Date.now(), "rework", "rework", trace);
  const reopened = beginRequestEvidence(task, {
    key,
    identity: { traceId: trace, personRowId: null },
    attemptId: secondAttempt.attemptId,
    purpose: "rework",
    requestText: "卡片补充：使用最新更正。",
  });
  expect(reopened.needs.request).toEqual(first);
  expect(reopened.needs.output).toBeNull();
  expect(reopened.needs.projectRead).toBe("record");
  expect(reopened.attempts.map((entry) => entry.purpose)).toEqual(["work", "rework"]);
  expect(reopened.delivery.status).toBe("pending");
  expect(requestEvidenceProblem(task, key, { attemptId: secondAttempt.attemptId }).ok).toBeTrue();
});

test('inline-only tool context and a card unit keep only request-scoped evidence',()=>{
  const {task,key}=workingTask();
  const request={needsMaterial:false,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false,
    calculatedCount:true as const,countUnitSpan:{start:4,end:5}};
  const snapshot=recordRequestNeeds(task,key,{request,inlineTool:true})!;
  expect(snapshot.needs.request?.countUnitSpan).toEqual({start:4,end:5});
  expect(recordRequestNeeds(task,key,{inlineTool:false})?.needs.inlineTool).toBeTrue();
  const {traceId}=claimTrace({clientMsgId:'new-tool-scope'});linkTrace(traceId,task.id);
  const fresh=beginRequestEvidence(task,{key:requestEvidenceKey(task,{traceId}),identity:{traceId,personRowId:null},attemptId:null,purpose:'continue',requestText:'继续'});
  expect(fresh.needs.inlineTool).toBeUndefined();
  expect(fresh.needs.request?.countUnitSpan).toBeUndefined();
});

test('a request keeps its note method through rework but never creates a grant or affects a different message',()=>{
  const {task,key,trace}=workingTask();
  const opening={needsMaterial:true,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:true,noteMethod:'singleScript' as const};
  const before=readRequestEvidence(task,key)!;
  recordRequestNeeds(task,key,{request:opening,projectRead:'record'});
  const attempt=openAttempt(task,Date.now(),'rework','rework',trace);
  const reopened=beginRequestEvidence(task,{key,identity:{traceId:trace,personRowId:null},attemptId:attempt.attemptId,purpose:'rework',requestText:task.goal});
  expect(reopened.needs.request?.noteMethod).toBe('singleScript');
  expect(reopened.authorization).toEqual(before.authorization);
  expect(recordRequestNeeds(task,key,{request:{...opening,noteMethod:'direct'}})?.needs.request?.noteMethod).toBe('singleScript');
  const {traceId}=claimTrace({clientMsgId:'followup-without-method'});
  linkTrace(traceId,task.id);
  const next=requestEvidenceKey(task,{traceId});
  expect(next).not.toBe(key);
  const fresh=beginRequestEvidence(task,{key:next,identity:{traceId,personRowId:null},attemptId:null,purpose:'continue',requestText:'只显示旧口径'});
  expect(fresh.needs.request?.noteMethod).toBeUndefined();
});

test("a changed source version blocks the old result through settle and is not reported", () => {
  db().putSavedSource(saved());
  const { task, attemptId, key } = workingTask();
  recordRequestReads(task, key, [{ kind: "source", id: "lib_r51", version: "100" }], {
    attemptId, runId: "r_delivery", complete: true,
  });
  db().putSavedSource(saved(101));

  const check = requestEvidenceProblem(task, key, { attemptId });
  expect(check.ok).toBeFalse();
  expect(check.reasons.join(" ")).toContain("saved source lib_r51 changed");

  const settled = settle(task.id, "done", undefined, { result: "有效 132 份，占发放总数的 60.0%。" }, { attemptId, actor: "executor" });
  expect(settled?.status).toBe("blocked");
  expect(db().task(task.id)?.result).toBeNull();
  expect(db().threadFor([task.id], 10).some((row) => row.kind === "report" && row.text.includes("132"))).toBeFalse();
  expect(latestRequestEvidenceForTask(task.id)?.delivery.status).toBe("blocked");
});

test("a permission revision change blocks the old result", () => {
  db().putSavedSource(saved());
  const { task, attemptId, key } = workingTask();
  recordRequestReads(task, key, [{ kind: "source", id: "lib_r51", version: "100" }], {
    attemptId, runId: "r_permission", complete: true,
  });
  db().patchTask(task.id, { meta: { ...task.meta, grantRev: "2" } });
  const current = db().task(task.id)!;
  const check = requestEvidenceProblem(current, key, { attemptId });
  expect(check.ok).toBeFalse();
  expect(check.reasons.join(" ")).toContain("permission");
  const settled = settle(current.id, "done", undefined, { result: "有效 132 份，占发放总数的 60.0%。" }, { attemptId, actor: "executor" });
  expect(settled?.status).toBe("blocked");
  expect(db().task(task.id)?.status).toBe("blocked");
});

test("a newer attempt supersedes the old candidate, and an incomplete read blocks delivery", () => {
  db().putSavedSource(saved());
  const { task, attemptId, key } = workingTask();
  recordRequestReads(task, key, [{ kind: "source", id: "lib_r51", version: "100" }], {
    attemptId, runId: "r_old", complete: true,
  });
  const newer = openAttempt(task, Date.now(), "retry", "retry");
  beginRequestEvidence(task, {
    key,
    identity: { traceId: null, personRowId: null },
    attemptId: newer.attemptId,
    purpose: "retry",
    requestText: db().task(task.id)!.goal,
  });
  const oldCheck = requestEvidenceProblem(task, key, { attemptId });
  expect(oldCheck.ok).toBeFalse();
  expect(oldCheck.reasons.join(" ")).toContain("newer attempt");

  const incomplete = requestEvidenceProblem(task, key, { attemptId: newer.attemptId });
  expect(incomplete.ok).toBeTrue();
  recordRequestReads(task, key, [], { attemptId: newer.attemptId, runId: "r_new", complete: false, reason: "timeout" });
  const blocked = requestEvidenceProblem(task, key, { attemptId: newer.attemptId });
  expect(blocked.ok).toBeFalse();
  expect(blocked.reasons.join(" ")).toContain("did not finish (timeout)");
  const settled=settle(task.id,'done',undefined,{result:'stale'},{attemptId:newer.attemptId,actor:'engine'});
  expect(settled?.status).toBe('blocked');
  expect(db().task(task.id)?.result).toBeNull();
});

test("rejections, technical failures and timeouts are durable as codes without copying text", () => {
  const { task, key } = workingTask();
  const requestText = db().task(task.id)!.goal;
  recordRequestFailure(task, key, { kind: "timeout", code: "time", check: "run-limit", runId: "r_timeout" });
  recordRequestFailure(task, key, { kind: "technical", code: "stream-broken", check: "run-stream" });
  recordRequestFailure(task, key, { kind: "rejected", code: "rework:restatement", check: "restatement" });
  const record = readRequestEvidence(task, key)!;
  expect(record.failures.map((failure) => failure.kind)).toEqual(["timeout", "technical", "rejected"]);
  expect(record.failures.map((failure) => failure.code)).toEqual(["time", "stream-broken", "rework:restatement"]);
  const raw = (db().db.query("SELECT data FROM request_evidence WHERE request_key = ?").get(key) as { data: string }).data;
  expect(raw).not.toContain(requestText);
  expect(raw).not.toContain('"132"');
  const selection='原用户输入不应写入诊断';
  recordRequestNeeds(task,key,{request:{needsMaterial:false,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:true,projectOverview:selection},output:{percentRequest:selection}});
  expect(JSON.stringify(readRequestEvidence(task,key))).not.toContain(selection);
});

test('a missing record for a known producer blocks publication, even with a newer unrelated row',()=>{
  const {task,key,attemptId}=workingTask();
  beginRequestEvidence(task,{identity:{personRowId:1234},purpose:'work',requestText:'unrelated'});
  db().db.query('DELETE FROM request_evidence WHERE request_key=?').run(key);
  expect(requestEvidenceProblem(task,key,{attemptId}).ok).toBeFalse();
  expect(settle(task.id,'done',undefined,{result:'stale'},{attemptId,actor:'executor'})?.status).toBe('blocked');
  expect(db().task(task.id)?.result).toBeNull();
});

test('a newly issued narrower grant cannot inherit earlier reads on repair',()=>{
  const {task,key,trace,attemptId}=workingTask();
  db().putSavedSource(saved());
  recordRequestReads(task,key,[{kind:'source',id:'lib_r51',version:'100'}],{attemptId});
  db().patchTask(task.id,{meta:{...task.meta,workspaceOnly:'1'}});
  const current=db().task(task.id)!;
  const retry=openAttempt(current,Date.now(),'repair','rework',trace);
  beginRequestEvidence(current,{key,attemptId:retry.attemptId,purpose:'rework',requestText:task.goal});
  expect(requestEvidenceProblem(current,key,{attemptId:retry.attemptId,stage:'resume'}).ok).toBeFalse();
  expect(requestEvidenceProblem(current,key,{attemptId}).ok).toBeFalse();
});

test("permanent deletion removes a task's request records", () => {
  const { task, key } = workingTask();
  expect(readRequestEvidence(task, key)).not.toBeNull();
  expect(forgetRequestEvidenceTasks([task.id])).toBe(1);
  expect(readRequestEvidence(task, key)).toBeNull();
});

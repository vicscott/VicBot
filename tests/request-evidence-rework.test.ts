import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { resetAdmissionState } from "../src/engine/spend";
import { latestRequestEvidenceForTask } from "../src/continuity/request-evidence";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { SemanticService, setSemanticServiceForTest } from "../src/semantics";
import { closeDb, db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { claimTrace, linkTrace } from "../src/trace";
import type { SavedSource, VEvent } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { semanticTestProvider } from "./semantic-stub";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-request-evidence-"));
  process.env.VICBOT_HOME = dir;
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  setSemanticServiceForTest(null);
  setHarnesses([]);
  resetAdmissionState();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

function source(): SavedSource {
  const now = 100;
  return {
    id: "lib_r51",
    url: "https://example.org/r51",
    title: "R51 reading-group feedback",
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: now,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    doi: "10.1000/r51",
    articlePaper: {
      doi: "10.1000/r51", pmid: null, arxiv: null, title: "R51 reading-group feedback", authors: ["Ada"],
      year: 2026, venue: "Reading Group", type: "article", url: "https://example.org/r51", volume: null,
      issue: null, pages: null, firstAuthor: "Ada", correspondingAuthors: [], affiliations: [],
      firstAffiliation: null,
    },
    articleEvidence: [{
      id: "e1",
      section: "paper:results",
      text: "发放 220 份，回收 136 份，无效 9 份；生效更正后回收为 141 份。",
      sourceUrl: "https://example.org/r51",
    }],
  };
}

function scriptedHarness(answer: (prompt: string, call: number) => string) {
  const manifest = parseManifest({
    id: "chat-worker",
    name: "chat-worker",
    protocol: "1.0",
    entry: { kind: "in-process", module: "noop.ts", cmd: ["true"] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
    serves: [],
  });
  const prompts: string[] = [];
  let calls = 0;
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
        calls += 1;
        const events = async function* (): AsyncGenerator<VEvent> {
          yield { kind: "text", text: answer(full, calls) };
          yield { kind: "usage", input: 1, output: 1, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
  };
  return { installed, prompts };
}

async function runInbox(taskId: string): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    const events = db().claimInbox(taskId);
    if (!events.length) return;
    await wake(taskId, events);
    db().finishInbox(events.map((event) => event.id));
  }
}

test("a forced restatement rework keeps the request's frozen scope and read versions", async () => {
  db().putSavedSource(source());
  const goal = "继续读书会反馈 R51。一行列出最新有效份数和占发放总数比例，一位小数。原始发放 220，回收 136，无效 9，生效更正 136→141。";
  const task = createTask({
    goal,
    role: "chat",
    route: "explore",
    effort: "quick",
    shape: "single",
    trust: "read",
    web: false,
    meta: { actorDevice: "test", actorScope: "full", articleSourceId: "lib_r51", readChoices: "[]", packs: "[]" },
  });
  const { traceId } = claimTrace({ clientMsgId: "r51-rework" });
  linkTrace(traceId, task.id);
  let requestReads = 0;
  let replyReads = 0;
  setSemanticServiceForTest(new SemanticService({ cacheTtlMs: 0, provider: {
    id: "r51-semantic",
    async run(call) {
      if (call.request.operation === "extract" && call.request.requestId.endsWith(":talk-request")) {
        requestReads += 1;
        return { output: { values: {
          needsMaterial: false, refersToFile: false, wantsImage: false,
          conferenceSchedule: false, recallEarlierConversation: false,
        } } };
      }
      if (call.request.operation === "extract" && call.request.requestId.endsWith(":talk-reply")) {
        replyReads += 1;
        return { output: { values: {
          ...(replyReads === 1 ? { conflictingFieldSource: "回收 136", conflictingFieldClaim: "报名为 136" } : {}),
          describesImage: false, claimsOriginal: false, attributionClaims: [], hypothesisAsFact: [],
          acknowledgesMissingMaterial: false, asksForMaterial: false, reportsGap: false,
        } } };
      }
      return semanticTestProvider.run(call);
    },
  } }));
  const worker = scriptedHarness((_prompt, call) => call === 1
    ? '报名为 136，无效 9；有效 132 份，占发放总数 60.0%。\n<verdict>{"decision":"pass","reason":"reported"}</verdict>'
    : '有效 132 份，占发放总数 60.0%。\n<verdict>{"decision":"pass","reason":"reported"}</verdict>');
  setHarnesses([worker.installed]);
  db().enqueue(task.id, "start", { initiator: "person" }, undefined, traceId);
  await runInbox(task.id);

  expect(worker.prompts).toHaveLength(2);
  expect(requestReads).toBe(1);
  expect(replyReads).toBe(2);
  expect(db().checks(task.id).filter((check) => check.checkId === "restatement").map((check) => check.ok)).toEqual([false, true]);

  const record = latestRequestEvidenceForTask(task.id)!;
  const second = record.attempts[1]!;
  const batch = record.batches.find((entry) => entry.attemptId === second.attemptId);
  expect(batch?.complete).toBeTrue();
  expect(batch?.reads.some((read) => read.kind === "source" && read.id === "lib_r51" && read.version === "100")).toBeTrue();
  expect(worker.prompts[1]).toContain("Durable task evidence checklist");
  expect(worker.prompts[1]).toContain("lib_r51");

  const delivered = db().threadFor([task.id], 10).filter((row) => row.kind === "report").at(-1);
  expect(delivered?.text).toContain("132");
  expect(delivered?.text).toContain("60.0%");
  expect(db().task(task.id)?.status).toBe("done");
});

for(const revoke of [false,true]) test(`R51 project record survives one forced format repair, withdrawn=${revoke}`, async()=>{
  const make=(goal:string,project='one')=>createTask({goal,role:'chat',route:'explore',shape:'single',effort:'quick',trust:'read',web:false,
    meta:{actorScope:'full',actorDevice:'test',project,projectBound:'1',semanticKnowledgeOnly:'1',readChoices:'[]',packs:'[]',openingOutput:JSON.stringify({lines:1})}});
  const prior=make('读书会反馈 R51');
  const other=make('读书会反馈 R51','two');
  const say=(taskId:string,text:string)=>db().addThread({taskId,text,author:'person',kind:'say',pointer:null,cardId:null,delivery:'sent',attachments:null});
  say(other.id,'另一项目未获准 9706');
  const original=say(prior.id,'读书会反馈 R51，发放 220 份，收回 136 份，其中无效 9 份。');
  const correction=say(prior.id,'读书会反馈 R51 收回数改为 141，其他保持。');
  const goal='继续读书会反馈 R51。一行列出最新有效份数和占发放总数比例，一位小数。';
  const task=make(goal);
  const {traceId}=claimTrace({clientMsgId:'project-repair'});
  linkTrace(traceId,task.id);
  let readings=0, searches=0;
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'frozen-retrieval',async run(call){
    const r=call.request;
    if(r.requestId.endsWith(':talk-request')){
      readings++;
      return {output:{values:{needsMaterial:false,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:true}}};
    }
    if(r.requestId.endsWith(':prior-recall')){
      searches++;
      return {output:{items:(r.candidates??[]).map(c=>({id:c.id,relevant:c.sourceId===prior.id,reason:null}))}};
    }
    return semanticTestProvider.run(call);
  }}}));
  const worker=scriptedHarness((prompt,n)=>{
    if(revoke && n===1) db().db.query("UPDATE thread SET delivery='suppressed' WHERE id=?").run(correction.id);
    return (n===1?'有效 132 份\n占发放总数 60.0%':'有效 132 份，占发放总数 60.0%')+'\n<verdict>{"decision":"pass","reason":"reported"}</verdict>';
  });
  setHarnesses([worker.installed]);
  db().enqueue(task.id,'start',{initiator:'person'},undefined,traceId);
  await runInbox(task.id);
  const record=latestRequestEvidenceForTask(task.id)!;
  expect(record.needs.projectRead).toBe('record');
  expect(readings).toBe(1);
  expect(searches).toBe(1);
  expect(worker.prompts).toHaveLength(revoke?1:2);
  for(const prompt of worker.prompts){
    expect(prompt).toContain('141');
    expect(prompt).toContain('220');
    expect(prompt).not.toContain('9706');
  }
  expect(record.batches.filter(b=>b.source==='retrieval').map(b=>b.reads.map(r=>r.id))).toEqual(Array(revoke?1:2).fill([String(correction.id),String(original.id)]));
  expect(record.delivery.status).toBe(revoke?'blocked':'delivered');
  const answers=db().threadFor([task.id],20).filter(r=>r.kind==='report'&&r.text.includes('132'));
  expect(answers).toHaveLength(revoke?0:1);
  if(!revoke){
    expect(answers[0]!.text).toContain('60.0%');
    expect(db().checks(task.id).filter(c=>c.checkId==='output-format').map(c=>c.ok)).toEqual([false,true]);
  }
});

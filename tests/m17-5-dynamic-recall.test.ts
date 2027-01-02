import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import { buildBundle } from "../src/context/bundle";
import { execute } from "../src/engine/execute";
import { personSaid } from "../src/engine/host";
import { wake } from "../src/engine/loop";
import { resetAdmissionState } from "../src/engine/spend";
import { policyFor } from "../src/engine/policy";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { authorise } from "./authorisation";
import { recordSessionReads } from "../src/governance/read-ledger";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Run, Task, VEvent } from "../src/types";
import { ensureMemory, longNotes, remember } from "../src/wake/memory";
import {
  startDynamicRecall,
  type DynamicEvidence,
  type DynamicRecallSession,
} from "../src/wake/dynamic-recall";

/**
 * M17.5 dynamic recall: the gate is the prompt's early success, later stages may recall only what
 * the request does not hold, and every result is checked for the version and grant it was read at.
 *
 * The engine is supplied by each test. That is deliberate: a timer or a mocked clock cannot prove
 * that two callers shared one in-flight search, while a deferred engine can.
 */

let home = "";
let seq = 0;

beforeEach(() => {
  resetAdmissionState();
  setHarnesses([]);
  home = mkdtempSync(join(tmpdir(), `vic-dyn-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  setHarnesses([]);
  rmSync(home, { recursive: true, force: true });
});

function task(id = "tdyn00000001", over: Partial<Task> = {}): Task {
  const now = Date.now();
  const made = {
    id,
    title: "队列甲主分析",
    goal: "按队列甲主分析核对样本量和伪影处理。",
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
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 20, minutes: 10, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    ...over,
  } as Task;
  db().putTask(made);
  return made;
}

/** A note written by another task: this request did not author it, so it can be a success. */
function seedNote(text = "队列甲主分析按 n=46 执行，伪影样本保留。", key = "队列甲口径") {
  const path = remember("tother000001", {
    key,
    subject: "队列甲主分析",
    text,
    scope: "long",
    visibility: "global",
    origin: "person",
    area: "research",
  });
  expect(path).not.toBe("");
  return longNotes().find((note) => note.key === key)!;
}

function noteEvidence(note: ReturnType<typeof seedNote>): DynamicEvidence {
  return {
    id: note.id,
    version: note.version,
    key: note.key,
    subject: note.subject,
    text: note.text,
    source: note.source,
    origin: note.origin,
    area: note.area,
  };
}

/** A prior memory row, exactly the shape `readPrior` reads: one search with one new note. */
function priorSearch(taskId: string, trace: string, note: { id: string; version: number }): void {
  db().event(taskId, null, {
    kind: "memory",
    action: "search",
    scope: "long-term-notes",
    stage: "worker",
    hits: 1,
    notes: [note.id],
    queryHash: "prior",
    trace,
    wake: {
      pre: {} as never,
      post: {
        hits: 1, added: 1, repeated: 0, self: 0, unproven: 0,
        match: "alias", verdict: "new-evidence", newIds: [`${note.id}@v${note.version}`],
      },
    },
  } as never);
}

function sessionFor(made: Task, trace: string, engine: Parameters<typeof startDynamicRecall>[0]["engine"], over: Partial<Parameters<typeof startDynamicRecall>[0]> = {}): DynamicRecallSession {
  return startDynamicRecall({
    task: made,
    trace,
    grant: grantForTask(made),
    engine,
    stillAuthorized: () => db().task(made.id)?.status !== "cancelled",
    now: () => Date.now(),
    ...over,
  });
}

test("前期未成功：完全匹配的新内容也不自动检索，门保持关闭", async () => {
  const made = task();
  seedNote();
  let calls = 0;
  const session = sessionFor(made, "tr_closed", () => {
    calls += 1;
    return [];
  });
  const outcome = await session.search({ signal: "队列甲口径 v3 的缺失怎么处理" });
  expect(outcome.status).toBe("gate-closed");
  expect(outcome.pre.gate).toBe("closed");
  expect(outcome.pre.gateReason).toBe("first-stage");
  expect(calls).toBe(0);
  expect(session.autoWakeOpen).toBe(false);
  const rows = db().events(made.id, 0).filter((row) => row.event.kind === "memory");
  expect(rows.some((row) => (row.event as { action?: string }).action === "search")).toBe(false);
  expect(rows.some((row) => (row.event as { action?: string }).action === "search.skip")).toBe(true);
});

test("前期成功之后：新内容命中未持有的记录，接受为一次新增依据", async () => {
  const made = task();
  const note = seedNote();
  priorSearch(made.id, "tr_open", { id: "mn_prior", version: 1 });
  let calls = 0;
  const session = sessionFor(made, "tr_open", (request) => {
    calls += 1;
    expect(request.limit).toBeGreaterThan(0);
    return [noteEvidence(note)];
  });
  const outcome = await session.search({ signal: "队列甲口径 v3 的缺失怎么处理" });
  expect(outcome.status).toBe("accepted");
  expect(outcome.newEvidence.map((hit) => hit.id)).toEqual([note.id]);
  expect(calls).toBe(1);
  expect(session.autoWakeOpen).toBe(true);
  expect(session.successCount).toBe(2);
  expect(session.weight).toBe(0.5);
  const search = db().events(made.id, 0)
    .map((row) => row.event as { kind: string; action?: string; stage?: string; wake?: { pre: { gate: string }; post: { added: number } } })
    .find((event) => event.kind === "memory" && event.action === "search" && event.stage === "execution");
  expect(search?.wake?.post.added).toBe(1);
  expect(search?.wake?.pre.gate).toBe("open");
});

test("递减：同样的别名匹配在 n=1、2、3 时权重严格下降，n=3 低于实验阈值", async () => {
  const made = task("tdyn00000002");
  const note = seedNote();
  const scores: { successes: number; suggest: boolean; score: number; weight: number | null }[] = [];
  for (const successes of [1, 2, 3]) {
    const id = `tdyn0000001${successes}`;
    const one = task(id);
    for (let index = 0; index < successes; index += 1) priorSearch(one.id, `tr_${successes}`, { id: `mn_${successes}_${index}`, version: 1 });
    const session = sessionFor(one, `tr_${successes}`, () => []);
    const outcome = await session.search({ signal: "队列甲口径 v3 的缺失怎么处理" });
    scores.push({ successes, suggest: outcome.pre.suggest, score: outcome.pre.score, weight: session.weight });
  }
  expect(scores.map((entry) => entry.score)).toEqual([1, 0.5, 0.333]);
  expect(scores.map((entry) => entry.suggest)).toEqual([true, true, false]);
  expect(scores.map((entry) => entry.weight)).toEqual([1, 0.5, 0.333]);
  void made;
});

test("异步合并：同一查询的两个等待者只触发一次检索，且只计一次成功", async () => {
  const made = task();
  const note = seedNote();
  priorSearch(made.id, "tr_merge", { id: "mn_prior", version: 1 });
  let calls = 0;
  let release!: (hits: readonly DynamicEvidence[]) => void;
  const pending = new Promise<readonly DynamicEvidence[]>((resolve) => { release = resolve; });
  const session = sessionFor(made, "tr_merge", () => { calls += 1; return pending; });
  const first = session.search({ signal: "队列甲口径 分析进展", query: "队列甲口径" });
  const second = session.search({ signal: "队列甲口径 再核对", query: "队列甲口径" });
  expect(calls).toBe(1);
  release([noteEvidence(note)]);
  const [a, b] = await Promise.all([first, second]);
  expect(a.status).toBe("accepted");
  expect(b.status).toBe("accepted");
  expect(b.shared).toBe(true);
  expect(session.successCount).toBe(2);
  const searches = db().events(made.id, 0)
    .map((row) => row.event as { kind: string; action?: string; stage?: string })
    .filter((event) => event.kind === "memory" && event.action === "search" && event.stage === "execution");
  expect(searches.length).toBe(1);
});

test("预算：调用次数用尽后后续阶段不再检索，也记录零调用", async () => {
  const made = task();
  const note = seedNote();
  const followup = seedNote("随访表口径：2024 随访表用 v3。", "随访表口径");
  priorSearch(made.id, "tr_budget", { id: "mn_prior", version: 1 });
  let calls = 0;
  const session = sessionFor(made, "tr_budget", (request) => {
    calls += 1;
    return request.query.includes("随访表") ? [noteEvidence(followup)] : [noteEvidence(note)];
  }, { limits: { maxCalls: 1 } });
  expect((await session.search({ signal: "队列甲口径 v3", query: "队列甲口径 v3" })).status).toBe("accepted");
  const second = await session.search({ signal: "随访表口径 v3 怎么处理", query: "随访表口径 v3" });
  expect(second.status).toBe("budget");
  expect(calls).toBe(1);
  expect(session.successCount).toBe(2);
});

test("预算：累计字符、并发和累计耗时都在调用引擎之前拒绝，并记录为 skip", async () => {
  const made = task("tdyn00000004");
  const note = seedNote("队列甲主分析按 n=46 执行，伪影样本保留，并复核了全部协变量。", "队列甲口径");
  const followup = seedNote("随访表口径：2024 随访表用 v3，缺失值按预先登记的方案处理。", "随访表口径");
  priorSearch(made.id, "tr_chars", { id: "mn_prior", version: 1 });
  let calls = 0;
  const chars = sessionFor(made, "tr_chars", (request) => {
    calls += 1;
    return request.query.includes("随访表") ? [noteEvidence(followup)] : [noteEvidence(note)];
  }, { limits: { maxChars: 20 } });
  let sent = '';
  chars.attachInjector(packet => { sent = packet.text; return true; });
  const limitedText = await chars.search({ signal: "队列甲口径 v3", query: "队列甲口径 v3" });
  expect(limitedText.status).toBe('accepted');
  expect(limitedText.newEvidence[0]!.text).toHaveLength(20);
  expect(sent).toContain(note.text.slice(0,20));
  expect(sent).not.toContain(note.text.slice(0,21));
  expect((await chars.search({ signal: "随访表口径 v3", query: "随访表口径 v3" })).status).toBe("budget");
  expect(calls).toBe(1);

  const concurrent = task("tdyn00000005");
  priorSearch(concurrent.id, "tr_concurrent", { id: "mn_prior", version: 1 });
  let release!: (hits: readonly DynamicEvidence[]) => void;
  const pending = new Promise<readonly DynamicEvidence[]>((resolve) => { release = resolve; });
  let started = 0;
  const limited = sessionFor(concurrent, "tr_concurrent", () => { started += 1; return pending; }, { limits: { maxConcurrent: 1 } });
  const first = limited.search({ signal: "队列甲口径 v3", query: "队列甲口径 v3" });
  const second = await limited.search({ signal: "随访表口径 v3", query: "随访表口径 v3" });
  expect(second.status).toBe("budget");
  expect(started).toBe(1);
  release([noteEvidence(note)]);
  await first;

  const elapsed = task("tdyn00000006");
  priorSearch(elapsed.id, "tr_elapsed", { id: "mn_prior", version: 1 });
  let clock = 1_000;
  let slowCalls = 0;
  const slow = sessionFor(elapsed, "tr_elapsed", () => { slowCalls += 1; clock += 101; return [noteEvidence(note)]; }, {
    now: () => clock,
    limits: { maxElapsedMs: 100 },
  });
  clock += 101;
  const late = await slow.search({ signal: "队列甲口径 v3", query: "队列甲口径 v3" });
  expect(late.status).toBe("budget");
  expect(slowCalls).toBe(1); // Idle model time did not consume retrieval time.
  expect(late.newEvidence).toHaveLength(0);
  expect((await slow.search({ signal: '随访表口径 v3' })).status).toBe('budget');
  expect(slowCalls).toBe(1);
});

test("取消：运行中取消后迟到结果被丢弃，不进入依据清单", async () => {
  const made = task();
  const note = seedNote();
  priorSearch(made.id, "tr_cancel", { id: "mn_prior", version: 1 });
  let release!: (hits: readonly DynamicEvidence[]) => void;
  const pending = new Promise<readonly DynamicEvidence[]>((resolve) => { release = resolve; });
  const session = sessionFor(made, "tr_cancel", () => pending);
  const running = session.search({ signal: "队列甲口径 v3 的缺失怎么处理" });
  session.cancel("task cancelled while recall was running");
  release([noteEvidence(note)]);
  const outcome = await running;
  expect(outcome.status).toBe("cancelled");
  expect(outcome.newEvidence).toEqual([]);
  expect(session.successCount).toBe(1);
  const search = db().events(made.id, 0)
    .map((row) => row.event as { kind: string; action?: string; stage?: string })
    .filter((event) => event.kind === "memory" && event.action === "search" && event.stage === "execution");
  expect(search).toEqual([]);
});

test("版本授权：检索期间被更正的记录不作为新增依据，拒绝旧版本", async () => {
  const made = task();
  const note = seedNote();
  priorSearch(made.id, "tr_stale", { id: "mn_prior", version: 1 });
  let release!: (hits: readonly DynamicEvidence[]) => void;
  const pending = new Promise<readonly DynamicEvidence[]>((resolve) => { release = resolve; });
  const session = sessionFor(made, "tr_stale", () => pending);
  const running = session.search({ signal: "队列甲口径 v3 的缺失怎么处理" });
  // The person's correction lands while the automatic search is in flight.
  remember("tother000001", {
    key: "队列甲口径",
    subject: "队列甲主分析",
    text: "队列甲主分析按 n=48 执行，伪影样本保留。",
    scope: "long",
    visibility: "global",
    origin: "person",
    area: "research",
  });
  release([noteEvidence(note)]);
  const outcome = await running;
  expect(outcome.status).toBe("stale");
  expect(outcome.newEvidence).toEqual([]);
  expect(session.successCount).toBe(1);
});

test("交付前核对：当前依据记录为有效；版本变化后标记 stale 并留痕，不改写回答", () => {
  const made = task();
  const note = seedNote();
  priorSearch(made.id, "tr_delivery", note);
  const session = sessionFor(made, "tr_delivery", () => [], { limits: { maxCalls: 0 } });
  const before = session.verifyDelivery("队列甲口径：n=46，伪影保留。", { runId: "r_delivery" });
  expect(before.ok).toBe(true);
  expect(before.current).toBe(1);
  expect(before.cited).toBe(1);
  expect(before.citedStale).toBe(0);

  remember("tother000001", {
    key: "队列甲口径",
    subject: "队列甲主分析",
    text: "队列甲主分析按 n=48 执行，伪影样本保留。",
    scope: "long",
    visibility: "global",
    origin: "person",
    area: "research",
  });
  const after = session.verifyDelivery("队列甲口径：n=46，伪影保留。", { runId: "r_delivery" });
  expect(after.ok).toBe(false);
  expect(after.stale).toBe(1);
  expect(after.citedStale).toBe(1);
  expect(session.successCount).toBe(1);
  const ledger = db().db.query("SELECT detail FROM ledger WHERE action = 'answer.evidence-check'").all() as { detail: string }[];
  expect(ledger.length).toBe(2);
  expect(JSON.parse(ledger.at(-1)!.detail)).toMatchObject({ stale: 1, citedStale: 1, checked: 1 });
});


test("执行阶段接线：工具事件触发自动召回，经 Pi 的 steer 回注并关联读取清单", async () => {
  const made = task("tdyn00000003", { status: "working" });
  const note = seedNote();
  priorSearch(made.id, "tr_exec", { id: "mn_prior", version: 1 });
  const session = sessionFor(made, "tr_exec", undefined, { runId: "r_dyn" });
  const seen: VEvent[] = [];
  const pending: Promise<unknown>[] = [];
  const steered: string[] = [];
  const sessionRow = db().putSession({
    id: "s_dyn", taskId: made.id, harness: "dyn-stage", nativeId: null, cwd: "/tmp", state: "live",
    lostReason: null, createdAt: Date.now(), usedAt: Date.now(),
  });
  const observer = (event: VEvent, control: { steer(text: string): boolean }) => {
    seen.push(event);
    session.attachInjector((packet) => {
      if (!control.steer(packet.text)) return false;
      recordSessionReads(sessionRow, packet.reads);
      return true;
    });
    const work = session.observe(event);
    if (work) pending.push(work);
  };

  const manifest = parseManifest({
    id: "dyn-stage", name: "dynamic stage", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [],
    routes: ["explore"], roles: ["worker", "verify"],
  });
  const installed: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          yield { kind: "tool" as const, id: "t1", name: "read", input: "队列甲口径 v3 的缺失怎么处理", phase: "start" as const };
          yield { kind: "tool" as const, id: "t1", name: "read", input: "", phase: "end" as const, ok: true };
          yield { kind: "text" as const, text: "按已召回的口径回答。" };
          yield { kind: "exit" as const, code: 0 };
        })(),
        sessionId: () => null,
        steer: (text: string) => { steered.push(text); },
        kill: () => {},
      }),
    },
    available: true,
    version: "test",
    problem: null,
  };
  const policy = policyFor("quick", "read", { toolCalls: 10, minutes: 5, cost: 0.1 });
  const run = {
    id: "r_dyn", taskId: made.id, harness: "dyn-stage", sessionId: null, purpose: "work" as const, effort: "quick" as const,
    trust: "read" as const, status: "running" as const, outcome: null, initiator: "engine", toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 }, usageReported: false, usageEvents: 0, usageIssues: [],
    usageCostReported: false, reservedCostUsd: 0, harnessStarted: false, templateRole: "explore" as const,
    templateVersion: 1, templateHash: "x", promptKind: "bundle" as const, verdict: null, verdictSource: null,
    final: null, startedAt: Date.now(), endedAt: null, attemptId: authorise(made),
  } as Run;
  await execute(made, installed, run,
    { runId: run.id, cwd: "/tmp", system: null, prompt: "go", policy, resume: null, sessionDir: join(home, "sessions") },
    policy, sessionRow, undefined, observer);
  await Promise.all(pending);
  expect(seen.some((event) => event.kind === "tool" && event.phase === "end")).toBe(true);
  expect(session.successCount).toBe(2);
  expect(steered.length).toBe(1);
  expect(steered[0]).toContain("Mid-run authorized memory recall");
  expect(steered[0]).toContain("队列甲口径");
  expect(steered[0]).toContain(`v${note.version}`);
  expect(steered[0]).toContain('<external source="memory-note"');
  expect(sessionRow.reads).toContainEqual({kind:'note',id:note.id,version:String(note.version),noteDigest:expect.stringMatching(/^[a-f0-9]{64}$/)});
  const search = db().events(made.id, 0)
    .map((row) => row.event as { kind: string; action?: string; stage?: string })
    .filter((event) => event.kind === "memory" && event.action === "search" && event.stage === "execution");
  expect(search.length).toBe(1);
  const inject = db().db.query("SELECT detail FROM ledger WHERE action = 'dynamic-recall.inject'").all() as { detail: string }[];
  expect(JSON.parse(inject.at(-1)!.detail)).toMatchObject({ ok: true, reason: "steer", ids: [note.id] });
});

test("注入时复核：搜索后、注入前版本变化或权限撤回，都不回注并留失败凭据", async () => {
  const made = task("tdyn00000007");
  const note = seedNote();
  priorSearch(made.id, "tr_inject_guard", { id: "mn_prior", version: 1 });
  const session = sessionFor(made, "tr_inject_guard", () => [noteEvidence(note)], { runId: "r_guard" });
  expect((await session.search({ signal: "队列甲口径 v3 的缺失怎么处理" })).status).toBe("accepted");
  remember("tother000001", {
    key: "队列甲口径",
    subject: "队列甲主分析",
    text: "队列甲主分析按 n=48 执行，伪影样本保留。",
    scope: "long",
    visibility: "global",
    origin: "person",
    area: "research",
  });
  let injected = 0;
  session.attachInjector(() => { injected += 1; return true; });
  expect(injected).toBe(0);
  const stale = db().db.query("SELECT detail FROM ledger WHERE action = 'dynamic-recall.inject' ORDER BY id DESC LIMIT 1").get() as { detail: string };
  expect(JSON.parse(stale.detail)).toMatchObject({ ok: false });

  const revokedTask = task("tdyn00000008");
  const revokedNote = seedNote("队列甲主分析按 n=46 执行，伪影样本保留。", "队列甲口径");
  priorSearch(revokedTask.id, "tr_inject_perm", { id: "mn_prior", version: 1 });
  const revoked = sessionFor(revokedTask, "tr_inject_perm", () => [noteEvidence(revokedNote)], { runId: "r_perm" });
  expect((await revoked.search({ signal: "队列甲口径 v3 的缺失怎么处理" })).status).toBe("accepted");
  db().patchTask(revokedTask.id, { status: "cancelled" });
  let revokedInjected = 0;
  revoked.attachInjector(() => { revokedInjected += 1; return true; });
  expect(revokedInjected).toBe(0);
});


test("turnBody 生产接线：bundle 前期成功后，执行期召回通过 steer 回注并写入会话读取清单", async () => {
  const made = task("tdyn00000009", {
    title: "批次校正",
    goal: "按 批次校正协议 排步骤。",
    status: "queued",
    route: "explore",
    effort: "quick",
    role: "chat",
    meta: { semanticKnowledgeOnly: "0" },
  });
  remember("tother000010", {
    key: "批次校正协议",
    subject: "批次校正",
    text: "批次校正协议：2024 年三次批次用 RUV-III。",
    scope: "long",
    visibility: "global",
    origin: "person",
    area: "research",
  });
  const followup = remember("tother000011", {
    key: "队列甲口径",
    subject: "队列甲主分析",
    text: "队列甲主分析按 n=46 执行，伪影样本保留。",
    scope: "long",
    visibility: "global",
    origin: "person",
    area: "research",
  });
  expect(followup).not.toBe("");

  const manifest = parseManifest({
    id: "dyn-loop", name: "dynamic loop", protocol: "1.3", entry: { kind: "in-process", module: "test", cmd: ["true"] }, probe: [],
    capabilities: { steering: true },
    routes: ["explore"], roles: ["worker", "verify"], serves: [],
  });
  const steered: string[] = [];
  const fake: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          yield { kind: "tool" as const, id: "t1", name: "read", input: "队列甲口径 v3 的缺失怎么处理", phase: "start" as const };
          yield { kind: "tool" as const, id: "t1", name: "read", input: "", phase: "end" as const, ok: true };
          yield { kind: "text" as const, text: "按已召回的口径回答。" };
          yield { kind: "exit" as const, code: 0 };
        })(),
        sessionId: () => null,
        steer: (text: string) => { steered.push(text); },
        kill: () => {},
      }),
    },
    available: true,
    version: "test",
    problem: null,
  };
  setHarnesses([fake]);
  personSaid("按 批次校正协议 排步骤", made.id);
  db().enqueue(made.id, "start", {}, `dyn-loop-start:${made.id}`);
  const batch = db().claimInbox(made.id);
  await wake(made.id, batch);

  expect(steered.length).toBeGreaterThan(0);
  expect(steered.join("\n")).toContain("Mid-run authorized memory recall");
  expect(steered.join("\n")).toContain("队列甲口径");
  const session = db().sessions(made.id).find((row) => row.harness === "dyn-loop");
  const note = longNotes().find((entry) => entry.key === "队列甲口径")!;
  expect(session?.reads).toContainEqual({kind:'note',id:note.id,version:String(note.version),noteDigest:expect.stringMatching(/^[a-f0-9]{64}$/)});
  const injection = db().db.query("SELECT detail FROM ledger WHERE action = 'dynamic-recall.inject'").all() as { detail: string }[];
  expect(JSON.parse(injection.at(-1)!.detail)).toMatchObject({ ok: true, reason: "steer" });
});

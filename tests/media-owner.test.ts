import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attempts, markRunning, openAttempt } from "../src/engine/attempt";
import { createTask } from "../src/engine/create";
import { intakeMessage, planMessage } from "../src/engine/intake";
import { runToolFreeModel } from "../src/engine/model-call";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import type { RunSpec } from "../src/harness/types";
import { PiSemanticProvider } from "../src/semantics/pi-provider";
import { SemanticService } from "../src/semantics/service";
import { planFromUnderstanding } from "../src/semantics/intake";
import { setSemanticServiceForTest } from "../src/semantics";
import type {
  SemanticProvider,
  SemanticProviderCall,
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import { handleWecomKfMessage, newWecomKfState } from "../src/wecom-kf";
import type { WecomKfConfig } from "../src/wecom-kf-config";
import type { Actor, IntakeOptions } from "../src/engine/tasks";
import { ensureMemory } from "../src/wake/memory";
import { semanticTestService } from "./semantic-stub";

/**
 * The decision envelope is the execution subject; the conversation is only evidence and a reply
 * target. These tests exercise the real host authorization gate (`runToolFreeModel`), not only a
 * scripted provider result: a finished conversation truthfully refuses an attempt, while the same
 * message is still understood under its own envelope and leaves the finished conversation untouched.
 */

const WECHAT: Actor = { device: "wecom-kf:owner-wechat", scope: "standard" };
const DEVICE: Actor = { device: "media-owner-device", scope: "full" };
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-media-owner-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  setSemanticServiceForTest(null);
  setHarnesses([]);
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
  setHarnesses([]);
  rmSync(home, { recursive: true, force: true });
});

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "smalltalk", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "继续对话",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

function scripted(decision: Partial<SemanticUnderstanding>): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "media-owner-scripted",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (call.request.operation !== "understand") throw new Error(`unexpected operation ${call.request.operation}`);
      return { output: understanding(decision), model: "scripted-model" };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

/** The real Pi harness shape used by the tool-free model call; the model body is a fixed fixture. */
function installPi(text: string, seen: RunSpec[] = []): void {
  const manifest = parseManifest({
    id: "pi", name: "pi (media-owner fixture)", protocol: "1.0",
    entry: { kind: "in-process", module: "pi", cmd: ["pi"] },
    probe: [], routes: ["explore"], serves: [{}], roles: ["worker"],
    capabilities: { usage: "per-request", images: true },
  });
  const adapter = {
    manifest,
    spawn(spec: RunSpec) {
      seen.push(spec);
      const events = async function* () {
        yield { kind: "session" as const, id: "media-owner-session", state: "live" as const };
        yield { kind: "usage" as const, input: 12, output: 4, cacheRead: 0, cost: 0.0001, costReported: true };
        yield { kind: "text" as const, text };
        yield { kind: "exit" as const, code: 0 };
      };
      return { sessionId: () => "media-owner-session", kill() {}, events: events() };
    },
  };
  setHarnesses([{ manifest, adapter, available: true, version: "test", problem: null } satisfies Installed]);
}

function conversation(status: "queued" | "done" | "failed" | "cancelled" | "waiting_input" | "working", actor = DEVICE): ReturnType<typeof createTask> {
  const task = createTask({
    goal: "合成会话", title: "合成会话", route: "explore", effort: "quick",
    meta: { actorDevice: actor.device, actorScope: actor.scope },
  });
  db().patchTask(task.id, { status });
  return task;
}

function noteCount(taskId: string): number {
  return db().notes(taskId).length;
}

describe("a single message is authorized independently of the conversation it belongs to", () => {
  test("the real model gate refuses the done conversation and accepts the decision envelope", async () => {
    installPi("{}");
    const done = conversation("done", WECHAT);

    // The gate is real: a call that names the finished conversation cannot open an attempt.
    const refused = await runToolFreeModel({
      taskId: done.id, requestId: null, kinds: ["answer"], purpose: "semantics",
      system: "synthetic", prompt: "synthetic", scope: WECHAT.scope, timeoutMs: 5_000,
    });
    expect(refused.ok).toBeFalse();
    expect(refused.reason).toBe("authorization");
    expect(refused.detail).toContain("the task is done");
    const refusedAttempts = attempts(done.id);
    expect(refusedAttempts).toHaveLength(1);
    expect(refusedAttempts[0]!.state).toBe("failed");

    // The production provider goes through that same gate. The message is still understood because
    // the entry gives it an envelope of its own; the done conversation is only evidence.
    installPi(JSON.stringify(understanding({ relation: "followup", informationNeed: "再继续问一句" })));
    setSemanticServiceForTest(new SemanticService({ provider: new PiSemanticProvider(), cacheTtlMs: 0 }));
    const result = await intakeMessage("再问一个问题", { context: done.id }, WECHAT);

    // The follow-up belongs to the finished conversation. The entry never reopened it to ask a
    // model: the decision ran on an envelope and the note is the message's own continuation.
    expect(result.task).toBeUndefined();
    expect(result.note?.taskId).toBe(done.id);
    expect(db().task(done.id)?.status).toBe("done");
    expect(noteCount(done.id)).toBe(1);
    // No attempt on the finished conversation ever succeeded, and the decision run is not its own.
    expect(attempts(done.id).every((attempt) => attempt.state === "failed")).toBeTrue();
    expect(db().runs(done.id)).toHaveLength(0);
  });

  test("done, failed and cancelled conversations receive a new conversation without being reopened", async () => {
    for (const status of ["done", "failed", "cancelled"] as const) {
      const context = conversation(status, DEVICE);
      const provider = scripted({ relation: "new", informationNeed: "an independent question" });
      install(provider);
      const rowsBefore = db().threadFor([context.id], 50).length;
      const result = await intakeMessage("这是一个新问题", { context: context.id }, DEVICE);

      expect(provider.calls).toHaveLength(1);
      expect(result.task?.id).toBeTruthy();
      expect(result.task?.id).not.toBe(context.id);
      expect(db().task(context.id)?.status, status).toBe(status);
      expect(noteCount(context.id), status).toBe(0);
      expect(db().threadFor([context.id], 50), status).toHaveLength(rowsBefore);
      expect(attempts(context.id), status).toHaveLength(0);
    }
  });

  test("a genuine follow-up to finished work is the message's own continuation, never a reopened run", async () => {
    for (const status of ["done", "failed"] as const) {
      const context = conversation(status, DEVICE);
      install(scripted({ relation: "followup", informationNeed: "continue that work" }));
      const rowsBefore = db().threadFor([context.id], 50).length;
      const result = await intakeMessage("接着说这一点", { context: context.id }, DEVICE);

      expect(result.note?.taskId, status).toBe(context.id);
      expect(db().task(context.id)?.status, status).toBe(status);
      expect(noteCount(context.id), status).toBe(1);
      // A note is a message row; the task itself was not opened or rewritten by the decision.
      expect(db().threadFor([context.id], 50).length, status).toBe(rowsBefore + 1);
      expect(attempts(context.id), status).toHaveLength(0);
    }
  });

  test("waiting_input receives the follow-up and running work keeps its own attempt", async () => {
    const waiting = conversation("waiting_input");
    install(scripted({ relation: "followup", informationNeed: "answer the waiting question" }));
    const waitingResult = await intakeMessage("补充这一点", { context: waiting.id }, DEVICE);
    expect(waitingResult.note?.taskId).toBe(waiting.id);
    expect(noteCount(waiting.id)).toBe(1);
    expect(db().task(waiting.id)?.status).toBe("waiting_input");

    // A real in-flight attempt is the permission of the work already running. The decision must not
    // borrow it, so the running task keeps exactly its one attempt and gains no semantic run.
    const running = conversation("working");
    const live = openAttempt(db().task(running.id)!, Date.now(), "turn started", "turn");
    markRunning(live.attemptId, "run_media_owner");
    installPi(JSON.stringify(understanding({ relation: "followup", informationNeed: "continue" })));
    setSemanticServiceForTest(new SemanticService({ provider: new PiSemanticProvider(), cacheTtlMs: 0 }));

    const runningResult = await intakeMessage("还有一点补充", { context: running.id }, DEVICE);

    expect(runningResult.note?.taskId).toBe(running.id);
    expect(noteCount(running.id)).toBe(1);
    expect(db().task(running.id)?.status).toBe("working");
    const held = attempts(running.id);
    expect(held).toHaveLength(1);
    expect(held[0]!.state).toBe("running");
    expect(db().runs(running.id).some((run) => run.initiator.startsWith("model-call:"))).toBeFalse();
  });

  test("an envelope keeps the conversation's access scope instead of the host's wider grant", async () => {
    const active = createTask({
      goal: "合成构建会话", title: "合成构建会话", route: "build", effort: "quick", role: "build",
      meta: { project: "media-owner-project", actorDevice: DEVICE.device, actorScope: DEVICE.scope },
    });
    db().patchTask(active.id, { status: "working" });
    const provider = scripted({ relation: "new", informationNeed: "an independent question" });
    install(provider);

    await intakeMessage("帮我看看已保存的资料", { context: active.id }, DEVICE);

    const offered = (provider.calls[0]?.candidates ?? [])
      .filter((candidate) => candidate.kind === "capability")
      .map((candidate) => candidate.id);
    // The build conversation's coder grant has no library:read. The envelope can pay for the call,
    // but it must not replace the evidence scope with the host envelope's wider personal grant.
    expect(offered.some((id) => id.startsWith("knowledge."))).toBeFalse();
    expect(attempts(active.id)).toHaveLength(0);
    expect(db().task(active.id)?.status).toBe("working");
  });

  test("an explicit cancelled target receives the message without becoming a destination", async () => {
    const cancelled = conversation("cancelled");
    install(scripted({ relation: "followup", informationNeed: "continue" }));
    const result = await intakeMessage("继续这个", { taskId: cancelled.id }, DEVICE);
    expect(result.task?.id).toBeTruthy();
    expect(result.task?.id).not.toBe(cancelled.id);
    expect(db().task(cancelled.id)?.status).toBe("cancelled");
    expect(noteCount(cancelled.id)).toBe(0);
    expect(attempts(cancelled.id)).toHaveLength(0);
  });

  test("a WeCom customer's message after a done conversation is understood and answered", async () => {
    const done = conversation("done", WECHAT);
    const cfg: WecomKfConfig = {
      corpId: "ww_synthetic", corpSecret: "", token: "", aesKey: "",
      publicHost: "localhost", callbackHost: "127.0.0.1", callbackPort: 0, path: "/wecom",
      api: "http://wecom.test", users: new Set(["owner-wechat"]), openKfIds: new Set(),
      open: false, welcome: null, allowPublicBind: false, readArticles: false, readXhs: false, chat: true,
    };
    const state = newWecomKfState();
    state.current.set("wk_synthetic:owner-wechat", done.id);
    install(scripted({
      intents: [{ kind: "status", confidence: 0.95 }],
      freshness: "live",
      capabilityIds: ["system.status"],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }));
    const sent: string[] = [];
    const reply = await handleWecomKfMessage(
      { origin: 3, msgid: "after-done-1", open_kfid: "wk_synthetic", external_userid: "owner-wechat", msgtype: "text", text: { content: "现在都有什么任务？" } },
      cfg,
      state,
      { send: async (_target, text) => { sent.push(text); return true; } },
    );

    const answered = reply ?? "";
    expect(answered).not.toBe("");
    expect(sent).toEqual([answered]);
    expect(db().task(done.id)?.status).toBe("done");
    expect(noteCount(done.id)).toBe(0);
  });

  test("an external device cannot use another chat's conversation as evidence", async () => {
    const foreign = conversation("done", { device: "wecom-kf:other", scope: "standard" });
    const provider = scripted({});
    install(provider);
    await expect(intakeMessage("帮我看看", { context: foreign.id }, WECHAT)).rejects.toThrow("not bound to this channel");
    expect(provider.calls).toHaveLength(0);
    expect(noteCount(foreign.id)).toBe(0);
    expect(db().task(foreign.id)?.status).toBe("done");
  });

  test("a done conversation still obeys the entry deadline before any envelope or write exists", async () => {
    const done = conversation("done");
    const provider = scripted({});
    install(provider);
    const before = db().tasks().length;

    await expect(intakeMessage("超时的消息", { context: done.id, budgetMs: 0 }, DEVICE))
      .rejects.toMatchObject({ reason: "budget" });

    expect(provider.calls).toHaveLength(0);
    expect(db().tasks()).toHaveLength(before);
    expect(noteCount(done.id)).toBe(0);
    expect(db().task(done.id)?.status).toBe("done");
  });

  test("the HTTP plan entry keeps its conversation subject so planning writes no task", async () => {
    const done = conversation("done");
    const provider = scripted({});
    install(provider);
    const before = db().tasks().length;

    const plan = await planMessage("继续说说", { context: done.id }, DEVICE);

    expect(plan.action).toBe("chat");
    expect(plan.answerTaskId).toBe(done.id);
    expect(db().tasks()).toHaveLength(before);
    expect(noteCount(done.id)).toBe(0);
  });
});

describe("the plan keeps the conversation as evidence and reply target", () => {
  test("an independent question in a finished conversation becomes a new turn", () => {
    const done = conversation("done");
    const plan = planFromUnderstanding(
      understanding({ relation: "new", execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false } }),
      { context: done.id } satisfies IntakeOptions,
      DEVICE,
    );
    expect(plan.action).toBe("task");
    expect(plan.targetTaskId).toBeNull();
    expect(plan.answerTaskId).toBe(done.id);
  });

  test("a genuine follow-up stays in the conversation it belongs to", () => {
    const done = conversation("done");
    const plan = planFromUnderstanding(
      understanding({ relation: "followup", execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false } }),
      { context: done.id } satisfies IntakeOptions,
      DEVICE,
    );
    expect(plan.action).toBe("followup");
    expect(plan.targetTaskId).toBe(done.id);
    expect(plan.answerTaskId).toBe(done.id);
  });

  test("a waiting conversation remains a follow-up destination", () => {
    const waiting = conversation("waiting_input");
    const plan = planFromUnderstanding(
      understanding({ relation: "followup" }),
      { context: waiting.id } satisfies IntakeOptions,
      DEVICE,
    );
    expect(plan.action).toBe("followup");
    expect(plan.targetTaskId).toBe(waiting.id);
    expect(plan.answerTaskId).toBe(waiting.id);
  });
});

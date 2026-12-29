import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attempts, markRunning, openAttempt } from "../src/engine/attempt";
import { createTask } from "../src/engine/create";
import { intakeMessage } from "../src/engine/intake";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import type { RunSpec } from "../src/harness/types";
import { PiSemanticProvider } from "../src/semantics/pi-provider";
import { SemanticService } from "../src/semantics/service";
import { setSemanticServiceForTest } from "../src/semantics";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { Actor } from "../src/engine/tasks";
import { ensureMemory } from "../src/wake/memory";
import { semanticTestService } from "./semantic-stub";

/**
 * The life of one semantically decided message, from the conversation that hosts its permission to
 * the record written afterwards.
 *
 * The message needs an execution subject while its conversation is busy or already over. That
 * subject is a hidden envelope, and when the decision becomes a note or an answer it must never
 * survive as a second root conversation. These tests use only synthetic tasks in an in-memory
 * store, a temporary VICBOT_HOME/VICBOT_MEMORY_DIR and the deterministic in-process harness.
 */

const DEVICE: Actor = { device: "owner-lifecycle-device", scope: "full" };
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-owner-lifecycle-"));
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
    id: "owner-lifecycle-scripted",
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

/** The real Pi harness shape; the model body is a fixed fixture and never leaves this process. */
function installPi(text: string): void {
  const manifest = parseManifest({
    id: "pi", name: "pi (owner-lifecycle fixture)", protocol: "1.0",
    entry: { kind: "in-process", module: "pi", cmd: ["pi"] },
    probe: [], routes: ["explore"], serves: [{}], roles: ["worker"],
    capabilities: { usage: "per-request", images: true },
  });
  const adapter = {
    manifest,
    spawn(_spec: RunSpec) {
      const events = async function* () {
        yield { kind: "session" as const, id: "owner-lifecycle-session", state: "live" as const };
        yield { kind: "usage" as const, input: 12, output: 4, cacheRead: 0, cost: 0.0001, costReported: true };
        yield { kind: "text" as const, text };
        yield { kind: "exit" as const, code: 0 };
      };
      return { sessionId: () => "owner-lifecycle-session", kill() {}, events: events() };
    },
  };
  setHarnesses([{ manifest, adapter, available: true, version: "test", problem: null } satisfies Installed]);
}

function conversation(status: "done" | "failed" | "cancelled" | "working"): ReturnType<typeof createTask> {
  const task = createTask({
    goal: "合成会话",
    title: "合成会话",
    route: "explore",
    effort: "quick",
    meta: { actorDevice: DEVICE.device, actorScope: DEVICE.scope },
  });
  db().patchTask(task.id, { status });
  return db().task(task.id)!;
}

function envelopeRows(): { id: string; parentId: string | null; rootId: string; status: string }[] {
  return db().tasks().filter((task) => task.meta.kind === "semantic-intake")
    .map((task) => ({ id: task.id, parentId: task.parentId, rootId: task.rootId, status: task.status }));
}

describe("a decision envelope belongs to the conversation that justified it", () => {
  test("a follow-up in a running conversation leaves no second root or hidden task", async () => {
    const running = conversation("working");
    const live = openAttempt(running, Date.now(), "turn started", "turn");
    markRunning(live.attemptId, "run_owner_lifecycle");
    install(scripted({ relation: "followup", informationNeed: "continue that work" }));

    const result = await intakeMessage("接着说这一点", { context: running.id }, DEVICE);

    expect(result.task).toBeUndefined();
    expect(result.note?.taskId).toBe(running.id);
    expect(db().notes(running.id)).toHaveLength(1);
    expect(db().task(running.id)?.status).toBe("working");
    expect(attempts(running.id)).toHaveLength(1);
    expect(attempts(running.id)[0]!.state).toBe("running");

    // The envelope never ran a model, so it is removed rather than left as a hidden task.
    expect(db().rootTasks().map((task) => task.id)).toEqual([running.id]);
    expect(envelopeRows()).toHaveLength(0);
    expect((db().db.query("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL").get() as { n: number }).n).toBe(1);
  });

  test("done and failed conversations are decided without opening an attempt on finished work", async () => {
    installPi(JSON.stringify(understanding({ relation: "followup", informationNeed: "continue that work" })));
    setSemanticServiceForTest(new SemanticService({ provider: new PiSemanticProvider(), cacheTtlMs: 0 }));

    const contexts = [conversation("done"), conversation("failed")];
    for (const context of contexts) {
      const result = await intakeMessage("接着说这一点", { context: context.id }, DEVICE);
      expect(result.task, context.status).toBeUndefined();
      expect(result.note?.taskId, context.status).toBe(context.id);
      expect(db().task(context.id)?.status, context.status).toBe(context.status);
      expect(attempts(context.id), context.status).toHaveLength(0);
      expect(db().runs(context.id), context.status).toHaveLength(0);
    }

    expect(db().rootTasks().map((task) => task.id).sort()).toEqual(contexts.map((task) => task.id).sort());
    // A model-run envelope keeps its run, so it is reparented instead of being deleted.
    expect(envelopeRows()).toHaveLength(2);
    expect(envelopeRows().every((row) => row.parentId !== null && row.status === "cancelled")).toBeTrue();
  });

  test("a cancelled conversation still accepts a message but refuses an explicit snapshot change", async () => {
    const cancelled = conversation("cancelled");
    install(scripted({ relation: "followup", informationNeed: "continue" }));

    const result = await intakeMessage("继续这个", { taskId: cancelled.id }, DEVICE);
    expect(result.task?.id).toBeTruthy();
    expect(result.task?.id).not.toBe(cancelled.id);
    expect(db().task(cancelled.id)?.status).toBe("cancelled");
    expect(attempts(cancelled.id)).toHaveLength(0);

    const provider = scripted({});
    install(provider);
    await expect(intakeMessage("打开快照", { taskId: cancelled.id, snapshot: true }, DEVICE)).rejects.toThrow("cancelled");
    expect(provider.calls).toHaveLength(0);
    expect(db().task(cancelled.id)?.snapshot).not.toBe(true);
    expect(db().notes(cancelled.id)).toHaveLength(0);
  });
});

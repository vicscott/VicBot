import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTask } from "../src/engine/create";
import { runToolFreeModel } from "../src/engine/model-call";
import { parseManifest } from "../src/harness/manifest";
import * as nullHarness from "../src/harness/null";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { db, useStore, Store } from "../src/store";
import type { HarnessRun, Manifest, RunSpec } from "../src/harness/types";

const base = {
  requestId: null,
  kinds: ["answer"],
  purpose: "semantics" as const,
  system: "test",
  prompt: "return {}",
  scope: "standard" as const,
  timeoutMs: 5_000,
  maxMinutes: 1,
};

describe("tool-free model call", () => {
  beforeEach(() => useStore(new Store(":memory:")));
  afterEach(() => setHarnesses([]));

  test("refuses a missing task before any admission", async () => {
    const result = await runToolFreeModel({ ...base, taskId: "t_missing" });
    expect(result.ok).toBeFalse();
    expect(result.reason).toBe("unavailable");
    expect(result.runId).toBeNull();
  });

  test("refuses notify scope even when the task exists", async () => {
    const task = createTask({ goal: "通知", route: "explore", effort: "quick", meta: { actorScope: "notify" } });
    const result = await runToolFreeModel({ ...base, taskId: task.id });
    expect(result.ok).toBeFalse();
    expect(result.reason).toBe("authorization");
    expect(result.retryable).toBeFalse();
  });

  test("refuses a task whose capability request was replaced", async () => {
    const task = createTask({ goal: "问题", route: "explore", effort: "quick", meta: { capabilityRequestId: "wanted" } });
    const result = await runToolFreeModel({ ...base, taskId: task.id, requestId: "stale" });
    expect(result.ok).toBeFalse();
    expect(result.reason).toBe("authorization");
  });

  test("refuses a fake harness even when it is the only one installed", async () => {
    const manifest = parseManifest({
      id: "null", name: "null (test)", protocol: "1.0",
      entry: { kind: "in-process", module: "null", cmd: ["null"] },
      probe: [], routes: ["explore"], serves: [{}], roles: ["worker"], test: true,
    });
    setHarnesses([{ manifest, adapter: nullHarness.create(manifest), available: true, version: "test", problem: null }]);
    const task = createTask({ goal: "问题", route: "explore", effort: "quick" });
    const result = await runToolFreeModel({ ...base, taskId: task.id });
    expect(result.ok).toBeFalse();
    expect(result.reason).toBe("unavailable");
    expect(result.detail).toContain("tool-free Pi");
  });

  test("runs through the real executor with a tool-free policy and charges the root", async () => {
    let seen: RunSpec | null = null;
    const manifest = parseManifest({
      id: "pi", name: "pi (test fixture)", protocol: "1.0",
      entry: { kind: "in-process", module: "pi", cmd: ["pi"] },
      probe: [], routes: ["explore"], serves: [{}], roles: ["worker"],
      capabilities: { usage: "per-request", images: true },
    });
    const adapter = {
      manifest,
      spawn(spec: RunSpec): HarnessRun {
        seen = spec;
        const events = async function* () {
          yield { kind: "session" as const, id: "native-1", state: "live" as const };
          yield { kind: "usage" as const, input: 12, output: 4, cacheRead: 0, cost: 0.0002, costReported: true };
          yield { kind: "text" as const, text: "{\"language\":\"zh\"}" };
          yield { kind: "exit" as const, code: 0 };
        };
        return { sessionId: () => "native-1", kill() {}, events: events() };
      },
    };
    setHarnesses([{ manifest, adapter, available: true, version: "test", problem: null } satisfies Installed]);
    const task = createTask({ goal: "问题", route: "explore", effort: "quick" });
    const result = await runToolFreeModel({ ...base, taskId: task.id, system: "system", prompt: "return {}" });
    expect(result.ok).toBeTrue();
    if (!result.ok) return;
    expect(result.text).toContain("language");
    expect(result.usage?.cost).toBeCloseTo(0.0002);
    expect(seen).not.toBeNull();
    expect(seen!.policy.tools).toBe("none");
    expect(seen!.policy.maxToolCalls).toBe(0);
    expect(seen!.system).toBe("system");
    expect(seen!.prompt).toBe("return {}");
    const root = db().task(task.id)!;
    expect(root.used.cost).toBeCloseTo(0.0002);
    expect(db().run(result.runId!)?.status).toBe("ended");
  });

  test("reports an already-aborted caller as cancelled without opening a run", async () => {
    const task = createTask({ goal: "问题", route: "explore", effort: "quick" });
    const controller = new AbortController();
    controller.abort();
    const result = await runToolFreeModel({ ...base, taskId: task.id, signal: controller.signal });
    expect(result.ok).toBeFalse();
    expect(result.reason).toBe("cancelled");
    expect(result.runId).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTask } from "../src/engine/create";
import { intakeMessage, previewMessageSemantic } from "../src/engine/intake";
import { installPack } from "../src/market";
import { selectPacksSemantic } from "../src/market-semantic";
import { probePluginContext } from "../src/plugin-capabilities";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import { SemanticProviderError, type SemanticProvider, type SemanticProviderCall, type SemanticRequest } from "../src/semantics/types";
import { setTelegramInstalled } from "../src/telegram-plugin";
import { Store, db, useStore } from "../src/store";
import type { Actor } from "../src/engine/tasks";
import { semanticTestService } from "./semantic-stub";

const ACTOR: Actor = { device: "test-device", scope: "full" };

function scripted(overrides: { resolve?: string | null; fail?: boolean }): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "scheduler",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (overrides.fail) throw new SemanticProviderError("provider-failed", "offline", true);
      if (call.request.operation === "resolve") return { output: { id: overrides.resolve === undefined ? (call.request.candidates?.[0]?.id ?? null) : overrides.resolve, alternatives: [], confidence: 0.9 }, model: "test" };
      if (call.request.operation === "rank") return { output: { order: (call.request.candidates ?? []).map((candidate) => candidate.id).slice(0, call.request.maxItems ?? 2) }, model: "test" };
      throw new Error(`unexpected ${call.request.operation}`);
    },
  };
}

function understanding() {
  return {
    language: "zh",
    intents: [{ kind: "request" as const, confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new" as const,
    informationNeed: "single-cell analysis",
    freshness: "none" as const,
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore" as const, effort: "standard" as const, shape: "single" as const, web: false, research: false, chat: false, knowledgeOnly: false },
  };
}

function install(p: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider: p, cacheTtlMs: 0 }));
}

describe("semantic scheduling", () => {
  beforeEach(() => {
    useStore(new Store(":memory:"));
    process.env.VICBOT_TELEGRAM_TOKEN = "123456:TEST_TOKEN";
    process.env.VICBOT_TELEGRAM_CHATS = "42";
    setTelegramInstalled(true);
    setSemanticServiceForTest(null);
  });
  afterEach(() => {
    setSemanticServiceForTest(semanticTestService());
  });

  test("an installed pack and its skills are chosen by the semantic service", async () => {
    expect(installPack("scrna-seq").pack.skills.length).toBeGreaterThan(0);
    const p = scripted({});
    install(p);
    const task = createTask({ goal: "分析单细胞数据", route: "explore", effort: "standard", meta: { actorScope: "full" } });
    const selected = await selectPacksSemantic("做一个单细胞 RNA 分析并按既定流程检查", task, ACTOR);
    expect(selected[0]?.id).toBe("scrna-seq");
    expect(selected[0]?.skills.length).toBeGreaterThan(0);
    expect(p.calls.map((call) => call.operation)).toEqual(["resolve", "rank"]);
  });

  test("the semantic task creation path writes the selected packs instead of keyword pinning", async () => {
    installPack("scrna-seq");
    const p: SemanticProvider & { calls: SemanticRequest[] } = {
      id: "scheduler-intake",
      calls: [],
      async run(call: SemanticProviderCall) {
        this.calls.push(call.request);
        const candidates = call.request.candidates ?? [];
        if (call.request.operation === "understand") return { output: understanding(), model: "test" };
        if (call.request.operation === "resolve") return { output: { id: candidates[0]?.id ?? null, alternatives: [], confidence: 0.9 }, model: "test" };
        if (call.request.operation === "rank") return { output: { order: candidates.map((candidate) => candidate.id).slice(0, call.request.maxItems ?? 2) }, model: "test" };
        throw new Error(`unexpected ${call.request.operation}`);
      },
    };
    install(p);
    const result = await intakeMessage("做一个单细胞 RNA 分析", {}, ACTOR);
    expect(result.task?.meta.packs).toContain("scrna-seq");
    expect(result.task?.role).not.toBe("triage");
  });

  test("a semantic preview is cached, writes no message, and spends no second model call", async () => {
    const p: SemanticProvider & { calls: SemanticRequest[] } = {
      id: "preview",
      calls: [],
      async run(call: SemanticProviderCall) {
        this.calls.push(call.request);
        if (call.request.operation !== "understand") throw new Error(`unexpected ${call.request.operation}`);
        return { output: understanding(), model: "test" };
      },
    };
    install(p);
    const before = db().thread().length;
    const first = await previewMessageSemantic("做一个单细胞分析", {}, ACTOR);
    const second = await previewMessageSemantic("做一个单细胞分析", {}, ACTOR);
    expect(first?.plan.action).toBeTruthy();
    expect(second?.plan.action).toBe(first?.plan.action);
    expect(p.calls).toHaveLength(1);
    expect(db().thread().length).toBe(before);
    expect(db().notes(db().tasks().at(-1)!.id)).toHaveLength(0);
  });

  test("a market failure returns no packs and never falls back to keyword matching", async () => {
    expect(installPack("scrna-seq").pack).toBeTruthy();
    install(scripted({ fail: true }));
    const task = createTask({ goal: "分析单细胞数据", route: "explore", effort: "standard", meta: { actorScope: "full" } });
    expect(await selectPacksSemantic("做一个单细胞 RNA 分析", task, ACTOR)).toEqual([]);
    expect(db().ledgerRows(task.id).some((row) => row.action === "pack.semantic.fail")).toBeTrue();
  });

  test("a plugin chosen by semantics must match the detailed lexical resolution; no fallback", async () => {
    const task = createTask({ goal: "查 telegram 商品", route: "explore", effort: "quick", meta: { actorScope: "full", actorDevice: "test-device" } });
    install(scripted({ resolve: "x" }));
    const probe = await probePluginContext("现在telegram频道里有哪些商品", { scope: "full", includePersonal: true, taskId: task.id, runId: null, device: "test-device", taskRole: "explore", runRole: "worker", initiator: "engine" });
    expect(probe).toBeNull();
  });

  test("a plugin model failure is explicit in the ledger and does not use the lexical resolver", async () => {
    const task = createTask({ goal: "查 telegram 商品", route: "explore", effort: "quick", meta: { actorScope: "full", actorDevice: "test-device" } });
    install(scripted({ fail: true }));
    const probe = await probePluginContext("现在telegram频道里有哪些商品", { scope: "full", includePersonal: true, taskId: task.id, runId: null, device: "test-device", taskRole: "explore", runRole: "worker", initiator: "engine" });
    expect(probe).toBeNull();
    expect(db().ledgerRows(task.id).some((row) => row.action === "plugin.semantic.fail")).toBeTrue();
  });
});

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor, IntakeResult } from "../src/engine/tasks";
import type { HostActionAnswerPlan } from "../src/answer/personal-plan";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { SemanticProvider, SemanticProviderCall, SemanticUnderstanding } from "../src/semantics/types";

// The HTTP path is exercised on a fresh synthetic home, an in-memory store and a scripted provider.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-confirm-server-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-confirm-server-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const { Store, db, useStore } = await import("../src/store");
const { createTask } = await import("../src/engine/create");
const { hostSay } = await import("../src/engine/host");
const { applyEventWithSemantics } = await import("../src/server");
const { planMessage } = await import("../src/engine/intake");
const {
  confirmHostAction,
  hostAction,
  previewHostAction,
  registerHostActionPreview,
} = await import("../src/answer/host-actions");
const { seedTemplates } = await import("../src/templates");
const { ensureMemory } = await import("../src/wake/memory");
const { SemanticService } = await import("../src/semantics/service");
const { setSemanticServiceForTest } = await import("../src/semantics");
const { semanticTestService } = await import("./semantic-stub");

const ACTOR = { scope: "full" as const, device: "confirm-server-test" };
const EXTERNAL = { scope: "standard" as const, device: "wecom-kf:alice" };
const NOTIFY = { scope: "notify" as const, device: "confirm-server-watch" };
const batchBody = "- [文章一](https://doi.org/10.5555/one)\n- [文章二](https://doi.org/10.5555/two)";

afterAll(() => {
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
});

function query(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "list",
    scope: "all",
    combine: "any",
    include: [],
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

function understanding(personalQuery: PersonalQuery): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "act on the visible result",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    personalQuery,
  };
}

function scripted(personalQuery: PersonalQuery): SemanticProvider & { calls: SemanticProviderCall[] } {
  const calls: SemanticProviderCall[] = [];
  return {
    id: "confirm-server-scripted",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call);
      return { output: understanding(personalQuery), model: "scripted" };
    },
  };
}

function reportTask(title: string, meta: Record<string, string> = {}) {
  const task = createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel: "client", ...meta } });
  hostSay(batchBody, task.id, "report");
  db().patchTask(task.id, { status: "done", result: batchBody });
  return task;
}

function tokenOf(text: string): string {
  const match = /\/confirm\s+([a-f0-9]{32})\b/i.exec(text);
  expect(match?.[1]).toBeTruthy();
  return match![1]!.toLowerCase();
}

async function httpPreview(context: string, id: string, personalQuery = query({ hostAction: { kind: "collect" } })): Promise<{ token: string; calls: SemanticProviderCall[] }> {
  const provider = scripted(personalQuery);
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
  const result = await applyEventWithSemantics({ type: "say", text: "collect the links from the previous report", context, id }, ACTOR) as IntakeResult;
  expect(result.answer).toBeDefined();
  expect(result.answer!.text).toContain("Pending confirmation");
  expect(db().savedSources()).toHaveLength(0);
  return { token: tokenOf(result.answer!.text), calls: provider.calls };
}

async function httpConfirm(token: string, context: string, id: string, actor: Actor = ACTOR): Promise<IntakeResult> {
  return await applyEventWithSemantics({ type: "say", text: `/confirm ${token}`, context, id }, actor) as IntakeResult;
}

describe("the HTTP confirmation entry", () => {
  test("a delivered preview is confirmed through the say transaction once, with no model and no replay write", async () => {
    const task = reportTask("previous report");
    const preview = await httpPreview(task.id, "preview-1");
    expect(preview.calls).toHaveLength(1);

    const body = { type: "say", text: `/confirm ${preview.token}`, context: task.id, id: "confirm-1", clientMsgId: "confirm-message-1" };
    const confirmed = await applyEventWithSemantics(body, ACTOR) as IntakeResult;
    expect(confirmed.answer!.text).toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
    expect(preview.calls).toHaveLength(1);
    expect(JSON.stringify(db().ledgerRows())).not.toContain(preview.token);

    // A replay of the same delivery id returns the stored response and never runs the token again.
    const replayed = await applyEventWithSemantics(body, ACTOR) as IntakeResult;
    expect(replayed.answer!.text).toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
    expect(preview.calls).toHaveLength(1);

    // The same id with a different confirmation is a conflict, not a second execution.
    await expect(applyEventWithSemantics({ ...body, text: `/confirm ${"0".repeat(32)}` }, ACTOR))
      .rejects.toThrow("different message");
    expect(db().savedSources()).toHaveLength(2);

    // A retry under a fresh delivery id reuses an already-consumed token but cannot write again.
    const freshRetry = await httpConfirm(preview.token, task.id, "confirm-2");
    expect(freshRetry.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(2);
    expect(preview.calls).toHaveLength(1);
  });

  test("planning alone does not register or execute a confirmation", async () => {
    const task = reportTask("previous report");
    const provider = scripted(query({ hostAction: { kind: "collect" } }));
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
    const tasksBefore = db().tasks().length;
    const prepared = await planMessage("collect the links from the previous report", { context: task.id, parallel: "client" }, ACTOR) as HostActionAnswerPlan;
    const preview = prepared.hostActionPreview!;
    expect(preview).toBeDefined();
    expect(db().savedSources()).toHaveLength(0);
    expect(db().tasks()).toHaveLength(tasksBefore);

    const denied = await httpConfirm(tokenOf(preview.text), task.id, "plan-confirm");
    expect(denied.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);
    expect(provider.calls).toHaveLength(1);
  });

  test("stale permissions, cross-device, scope and parallel confirmations are refused", async () => {
    const staleTask = reportTask("stale permission report");
    const staleToken = (await httpPreview(staleTask.id, "stale-preview")).token;
    const current = db().task(staleTask.id)!;
    db().patchTask(staleTask.id, { meta: { ...current.meta, grantRev: "2" } });
    const stale = await httpConfirm(staleToken, staleTask.id, "stale-confirm");
    expect(stale.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);
    db().patchTask(staleTask.id, { meta: { ...current.meta, grantRev: "1" } });
    const restored = await httpConfirm(staleToken, staleTask.id, "stale-confirm-restored");
    expect(restored.answer!.text).toContain("2 条");
    for (const source of db().savedSources()) db().deleteSavedSource(source.id);
    db().db.exec("DELETE FROM answer_action");

    const deviceTask = reportTask("cross-device report");
    const deviceToken = (await httpPreview(deviceTask.id, "device-preview")).token;
    const wrongDevice = await httpConfirm(deviceToken, deviceTask.id, "device-confirm", { ...ACTOR, device: "another-device" });
    expect(wrongDevice.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);
    const deviceAccepted = await httpConfirm(deviceToken, deviceTask.id, "device-confirm-original");
    expect(deviceAccepted.answer!.text).toContain("2 条");
    for (const source of db().savedSources()) db().deleteSavedSource(source.id);
    db().db.exec("DELETE FROM answer_action");

    const scopeTask = reportTask("cross-scope report");
    const scopeToken = (await httpPreview(scopeTask.id, "scope-preview")).token;
    const wrongScope = await httpConfirm(scopeToken, scopeTask.id, "scope-confirm", { ...ACTOR, scope: "standard" });
    expect(wrongScope.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);
    const scopeAccepted = await httpConfirm(scopeToken, scopeTask.id, "scope-confirm-original");
    expect(scopeAccepted.answer!.text).toContain("2 条");
    for (const source of db().savedSources()) db().deleteSavedSource(source.id);
    db().db.exec("DELETE FROM answer_action");

    const parallelTask = reportTask("parallel report");
    const parallelToken = (await httpPreview(parallelTask.id, "parallel-preview")).token;
    const wrongParallel = confirmHostAction(parallelToken, { context: parallelTask.id, parallel: "other-parallel" }, ACTOR);
    expect(wrongParallel.confirmed).toBeFalse();
    expect(db().savedSources()).toHaveLength(0);
    const parallelAccepted = await httpConfirm(parallelToken, parallelTask.id, "parallel-confirm-original");
    expect(parallelAccepted.answer!.text).toContain("2 条");
  });

  test("external and notify actors cannot receive or consume a preview; direct hostAction remains trusted", async () => {
    const externalTask = reportTask("external report", { actorDevice: EXTERNAL.device });
    const provider = scripted(query({ hostAction: { kind: "collect" } }));
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
    const external = await applyEventWithSemantics({ type: "say", text: "collect the links from the previous report", context: externalTask.id, id: "external-preview" }, EXTERNAL) as IntakeResult;
    expect(external.answer!.text).not.toContain("/confirm");
    expect(db().savedSources()).toHaveLength(0);
    const externalPreview = previewHostAction(
      query({ hostAction: { kind: "collect" } }),
      { answerTaskId: externalTask.id, language: "en" },
      { context: externalTask.id, parallel: "client" },
      EXTERNAL,
    );
    expect(externalPreview).toBeNull();

    // Trusted code can still execute an explicit host-resolved row; only token preview/confirm is removed.
    const direct = hostAction({ kind: "collect", confirmedRow: db().threadFor([externalTask.id], 20).find((row) => row.kind === "report")!.id }, { parallel: "client" }, EXTERNAL);
    expect(direct.text).toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
    for (const source of db().savedSources()) db().deleteSavedSource(source.id);
    db().db.exec("DELETE FROM answer_action");

    const localTask = reportTask("local report");
    const localToken = (await httpPreview(localTask.id, "local-preview")).token;
    const localPreview = previewHostAction(
      query({ hostAction: { kind: "collect" } }),
      { answerTaskId: localTask.id, language: "en" },
      { context: localTask.id, parallel: "client" },
      ACTOR,
    )!;
    expect(registerHostActionPreview(localPreview, { context: localTask.id, parallel: "client" }, EXTERNAL)).toBeFalse();
    expect(registerHostActionPreview(localPreview, { context: localTask.id, parallel: "client" }, NOTIFY)).toBeFalse();
    expect(confirmHostAction(localToken, { context: localTask.id, parallel: "client" }, EXTERNAL).confirmed).toBeFalse();
    expect(confirmHostAction(localToken, { context: localTask.id, parallel: "client" }, NOTIFY).confirmed).toBeFalse();
    expect(db().savedSources()).toHaveLength(0);
    await expect(applyEventWithSemantics({ type: "say", text: "hello", id: "notify-say" }, NOTIFY)).rejects.toThrow("notify");
    await expect(applyEventWithSemantics({ type: "say", text: `/confirm ${localToken}`, context: localTask.id, id: "notify-confirm" }, NOTIFY)).rejects.toThrow("notify");
  });

  test("unknown and malformed commands stay deterministic and never spend a model request", async () => {
    const provider = scripted(query());
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
    await expect(applyEventWithSemantics({ type: "say", text: "/not-a-known-command", id: "unknown-1" }, ACTOR)).rejects.toThrow("unknown command");
    await expect(applyEventWithSemantics({ type: "say", text: "/confirm-bogus", id: "unknown-2" }, ACTOR)).rejects.toThrow("unknown command");
    const usage = await applyEventWithSemantics({ type: "say", text: "/confirm", id: "usage-1" }, ACTOR) as IntakeResult;
    expect(usage.answer!.text).toContain("/confirm <");
    expect(provider.calls).toHaveLength(0);
  });
});

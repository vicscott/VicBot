import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairCode, redeemPairCode } from "../src/auth";
import {
  applyModelToHarness,
  modelCatalog,
  modelForRun,
  modelSettingsView,
  ModelStateError,
  parseModelReference,
  piModelDefaults,
  readModelState,
  resolveModelSelection,
  setModelPreference,
} from "../src/bots/models";
import { grantForTask, permissionDigest } from "../src/context/scope";
import { execute } from "../src/engine/execute";
import { policyFor } from "../src/engine/policy";
import { sessionGrantKey, strictResume } from "../src/engine/session";
import { parseManifest } from "../src/harness/manifest";
import { piThinking } from "../src/harness/pi-thinking";
import { piArgv } from "../src/harness/pi";
import { resolveConfiguredModel } from "../src/harness/pi-worker";
import { parseStart, parseWorkerLine, wireSpec } from "../src/harness/pi-protocol";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { openApiDocument } from "../src/openapi";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import type { HarnessPolicy, RunSpec } from "../src/harness/types";
import type { Run, Session, Task, VEvent } from "../src/types";
import { authorise } from "./authorisation";

const roots: string[] = [];
let previous: Record<string, string | undefined> = {};

const piManifest = parseManifest(JSON.parse(readFileSync(join(import.meta.dir, "..", "harness", "pi.json"), "utf8")));
const codexManifest = parseManifest(JSON.parse(readFileSync(join(import.meta.dir, "..", "plugins", "agents", "codex", "harness.json"), "utf8")));

beforeEach(() => {
  previous = {
    VICBOT_HOME: process.env.VICBOT_HOME,
    VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
    VICBOT_MODEL_STATE: process.env.VICBOT_MODEL_STATE,
    VICBOT_PI_AGENT_DIR: process.env.VICBOT_PI_AGENT_DIR,
  };
  const root = mkdtempSync(join(tmpdir(), "vicbot-models-"));
  roots.push(root);
  process.env.VICBOT_HOME = root;
  process.env.VICBOT_MEMORY_DIR = join(root, "memory");
  process.env.VICBOT_MODEL_STATE = join(root, "model-state.json");
  process.env.VICBOT_PI_AGENT_DIR = join(root, "pi");
  useStore(new Store(":memory:"));
  setHarnesses([]);
});

afterEach(() => {
  setHarnesses([]);
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function installed(manifest = piManifest, spawn?: Installed["adapter"]["spawn"]): Installed {
  return {
    manifest,
    adapter: { manifest, spawn: spawn ?? (() => { throw new Error("unused"); }) },
    available: true,
    version: "test",
    problem: null,
  };
}

function task(over: Partial<Task> & { id: string }): Task {
  const now = Date.now();
  return {
    title: over.id,
    goal: "model selection fixture",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "standard",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    rootId: over.id,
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
    meta: {},
    budget: { toolCalls: 20, minutes: 10, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now - 1000,
    updatedAt: now - 1000,
    ...over,
  } as Task;
}

function writeCatalog(models: unknown, settings: unknown = null): void {
  const dir = process.env.VICBOT_PI_AGENT_DIR!;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models.json"), JSON.stringify(models));
  if (settings) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
}

import { checkFixedEffort, observedEffort } from '../src/harness/pi-thinking';
import { managedModel, modelPolicyView, runOperation } from '../src/bots/model-manager';
import { withRequestBudget } from '../src/semantics/request-budget';

describe('operation policy',()=>{
  test('wire evidence distinguishes omitted and conflicting effort fields and never echoes arbitrary provider values',()=>{
    expect(observedEffort(undefined,{})).toBe('unobserved');
    expect(observedEffort(undefined,{reasoning_effort:'private-canary'})).toBe('unobserved');
    expect(observedEffort(undefined,{reasoning:{effort:'low'},reasoning_effort:'high'})).toBe('conflicting');
    expect(observedEffort(undefined,{reasoning:{effort:'minimal'}})).toBe('minimal');
    expect(observedEffort(undefined,{reasoning_effort:'none'})).toBe('none');
  });
  test('maintenance and tune use background policy while planning and verification retain their own policy',()=>{
    expect(runOperation('explore','worker',true)).toBe('background.organize');
    expect(runOperation('tune','tune',false)).toBe('background.organize');
    expect(runOperation('explore','worker',false)).toBe('research.analyse');
    expect(runOperation('chat','worker',false)).toBe('talk.answer');
    expect(runOperation('explore','verify',true)).toBe('review.verify');
    expect(runOperation('explore','chair',true)).toBe('task.plan');
    expect(runOperation('operate','plan',false)).toBe('task.plan');
    expect(runOperation('operate','worker',false)).toBe('task.execute');
  });
  test('only explicit, matching wire levels may be fixed and the preview discloses an unavailable default',()=>{
    const map={off:null,minimal:null,low:null,medium:null,high:'high',xhigh:null,max:null};
    writeCatalog({providers:{local:{models:[{id:'only',thinkingLevelMap:map},{id:'ambiguous',thinkingLevelMap:{low:'high',medium:'custom',off:'none'}}]}}},
      {defaultProvider:'local',defaultModel:'only',defaultThinkingLevel:'minimal'});
    const view=modelPolicyView(true);
    expect(view.models.find(m=>m.ref==='local/ambiguous')?.levels).toEqual(['off']);
    const op=view.operations.find(o=>o.id==='talk.answer')!;
    expect(op.limitation).toContain('minimal');
    expect(op.thinking).toBe('high');
    expect(op.expectedEffort).toBe('high');
    for(const [model,thinking] of [['local/only','minimal'],['local/ambiguous','low'],['local/ambiguous','medium']]){
      expect(()=>modelPolicyView(true,{version:view.version,policy:{global:{model,thinking}}})).toThrow();
    }
    expect(modelPolicyView(true).policy).toEqual({});
  });
  test('preview, preview-only limitations, stable in-flight decisions and restoration',async()=>{
    writeCatalog({providers:{local:{models:[{id:'a',thinkingLevelMap:{low:'low',high:'high'}},{id:'b'}]}}},
      {defaultProvider:'local',defaultModel:'a',defaultThinkingLevel:'high'});
    const opts={taskRole:'chat',serveRole:'worker' as const,harness:piManifest};
    const view=modelPolicyView(true);
    const policy={global:{model:'local/b'},task:{model:'local/a'},talk:{model:'local/a'},'talk.answer':{thinking:'low'}};
    const preview=modelPolicyView(true,{version:view.version,policy,preview:true});
    expect(preview.operations.find(o=>o.id==='talk.answer')).toMatchObject({model:'local/a',thinking:'low',fixed:true,modelSource:'talk'});
    expect(modelPolicyView(false).policy).toEqual({});
    expect(()=>modelPolicyView(false,{version:view.version,policy})).toThrow();
    expect(()=>modelPolicyView(true,{version:view.version,policy:{global:{model:'local/b',thinking:'low'}}})).toThrow();
    await withRequestBudget({ms:5000},()=>{
      expect(managedModel(opts,'talk.answer').decision.thinking).toBe('high');
      modelPolicyView(true,{version:view.version,policy});
      expect(managedModel(opts,'talk.answer').decision.version).toBe(view.version);
    });
    expect(managedModel({...opts,explicit:'local/b'},'task.execute').decision.model).toBe('local/b');
    const fixed=managedModel(opts,'talk.answer').decision;
    expect(fixed.thinking).toBe('low');
    expect(()=>checkFixedEffort(fixed,'low')).not.toThrow();
    expect(()=>checkFixedEffort(fixed,'high')).toThrow('fixed reasoning');
    expect(()=>observedEffort(fixed,{reasoning:{effort:'low'},reasoning_effort:'high'})).toThrow('fixed reasoning');
    expect(observedEffort(fixed,{})).toBe('unobserved');
    expect(()=>checkFixedEffort(fixed,undefined)).not.toThrow();
    expect(()=>checkFixedEffort({...fixed,fixed:false},'high')).not.toThrow();
    expect(managedModel({...opts,explicit:'local/b'},'talk.answer').decision.model).toBe('local/b');
    expect(()=>modelPolicyView(true,{version:view.version,policy:{}})).toThrow('Stale');
    setModelPreference('bot','host','local/b');
    expect(managedModel(opts,'talk.answer').decision.model).toBe('local/b');
    modelPolicyView(true,{version:modelPolicyView(true).version,policy:{}});
    expect(managedModel(opts,'talk.answer').decision.modelSource).toBe('bot');
  });
});

describe("model selection precedence and persistence", () => {
  test("task > bot > profile > engine default, and clearing returns to the inherited value", () => {
    setModelPreference("profile", "verification", "provider/profile");
    expect(resolveModelSelection({ bot: "reviewer" })).toMatchObject({ source: "profile", selected: { ref: "provider/profile" } });

    setModelPreference("bot", "reviewer", "provider/bot");
    expect(resolveModelSelection({ bot: "reviewer" })).toMatchObject({ source: "bot", selected: { ref: "provider/bot" } });

    expect(resolveModelSelection({ bot: "reviewer", explicit: "provider/task" })).toMatchObject({
      source: "task",
      requested: { ref: "provider/task" },
      selected: { ref: "provider/task" },
    });

    setModelPreference("bot", "reviewer", null);
    expect(resolveModelSelection({ bot: "reviewer" })).toMatchObject({ source: "profile", selected: { ref: "provider/profile" } });
    setModelPreference("profile", "verification", null);
    expect(resolveModelSelection({ bot: "reviewer" })).toMatchObject({ source: "default", selected: null });
  });

  test("the choice is written atomically, survives a re-read, and stores no temporary file", () => {
    setModelPreference("bot", "coder", "lmstudio/qwen2.5-coder");
    const path = process.env.VICBOT_MODEL_STATE!;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ bots: { coder: "lmstudio/qwen2.5-coder" }, profiles: {} });
    expect(readdirSync(join(path, "..")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    // Every read is a fresh file read; this is the restart path.
    expect(readModelState().bots.coder).toBe("lmstudio/qwen2.5-coder");
    expect(modelSettingsView().bots.find((bot) => bot.id === "coder")?.configured).toBe("lmstudio/qwen2.5-coder");
  });

  test("malformed state, unknown ids and invalid references fail closed", () => {
    expect(() => setModelPreference("bot", "nope", "provider/model")).toThrow("unknown bot");
    expect(() => setModelPreference("profile", "nope", "provider/model")).toThrow("unknown model profile");
    expect(() => setModelPreference("bot", "coder", "bad model")).toThrow("whitespace");
    writeFileSync(process.env.VICBOT_MODEL_STATE!, "{not json");
    expect(() => readModelState()).toThrow(ModelStateError);
    expect(() => readModelState()).toThrow("not valid JSON");
    writeFileSync(process.env.VICBOT_MODEL_STATE!, JSON.stringify({ bots: { wrong: "a/b" } }));
    expect(() => readModelState()).toThrow("unknown bot");
    writeFileSync(process.env.VICBOT_MODEL_STATE!, JSON.stringify({ other: {} }));
    expect(() => readModelState()).toThrow("unknown field");
  });

  test("a bare model id is accepted, and an empty value clears an override", () => {
    expect(parseModelReference(" qwen2.5-coder ")).toMatchObject({ ok: true, reference: { provider: null, id: "qwen2.5-coder", ref: "qwen2.5-coder" } });
    expect(parseModelReference("lmstudio/qwen2.5-coder")).toMatchObject({ ok: true, reference: { provider: "lmstudio", ref: "lmstudio/qwen2.5-coder" } });
    expect(parseModelReference("openrouter/moonshotai/kimi")).toMatchObject({ ok: true, reference: { provider: "openrouter", id: "moonshotai/kimi", ref: "openrouter/moonshotai/kimi" } });
    expect(parseModelReference("provider/")).toMatchObject({ ok: false });
    setModelPreference("bot", "host", "qwen2.5-coder");
    expect(readModelState().bots.host).toBe("qwen2.5-coder");
    setModelPreference("bot", "host", "  ");
    expect(readModelState().bots.host).toBeUndefined();
  });
});

describe("per-bot dispatch and harness limitations", () => {
  test("explicit Researcher model takes precedence over legacy Librarian for extraction", () => {
    const expected: Record<string, string> = {
      host: "p/host",
      researcher: "p/researcher",
      coder: "p/coder",
      operator: "p/operator",
      librarian: "p/librarian",
      reviewer: "p/reviewer",
    };
    for (const [id, model] of Object.entries(expected)) setModelPreference("bot", id as never, model);
    const roles: [string, "worker" | "verify" | "chair" | "tune"][] = [
      ["chat", "worker"],
      ["explore", "chair"],
      ["explore", "worker"],
      ["build", "worker"],
      ["operate", "worker"],
      ["tune", "worker"],
      ["explore", "verify"],
    ];
    const resolved = roles.map(([taskRole, serveRole]) => modelForRun({ taskRole, serveRole, harness: piManifest }).effective?.ref);
    expect(resolved).toEqual([expected.host, expected.host, expected.researcher, expected.coder, expected.operator, expected.researcher, expected.reviewer]);
  });

  test("a harness without model support gets no model and states the limitation", () => {
    setModelPreference("profile", "coding", "p/coder");
    const choice = modelForRun({ taskRole: "build", serveRole: "worker", harness: codexManifest });
    expect(choice.supported).toBe(false);
    expect(choice.effective).toBeNull();
    expect(choice.limitation).toContain("does not accept a model selection");
    const supported = modelForRun({ taskRole: "build", serveRole: "worker", harness: piManifest });
    expect(supported.effective?.ref).toBe("p/coder");
    expect(supported.limitation).toBeNull();
  });

  test("no configuration leaves the engine default and adds no limitation", () => {
    const choice = applyModelToHarness(resolveModelSelection({ bot: "coder" }), piManifest);
    expect(choice.effective).toBeNull();
    expect(choice.limitation).toBeNull();
  });

  test("a corrupt state file falls back with a reported problem instead of blocking every run", () => {
    writeFileSync(process.env.VICBOT_MODEL_STATE!, "{broken");
    const choice = modelForRun({ taskRole: "build", serveRole: "worker", harness: piManifest });
    expect(choice.effective).toBeNull();
    expect(choice.limitation).toContain("model settings could not be read");
  });
});

describe("the deployment model catalog", () => {
  test("reads provider and model ids without exposing keys or endpoint headers", () => {
    writeCatalog({
      providers: {
        lmstudio: {
          name: "LM Studio",
          baseUrl: "http://127.0.0.1:1234/v1",
          apiKey: "SECRET-VALUE",
          headers: { Authorization: "Bearer SECRET-VALUE" },
          models: [{ id: "qwen2.5-coder", name: "Qwen Coder" }],
        },
      },
    });
    const catalog = modelCatalog();
    expect(catalog.problem).toBeNull();
    expect(catalog.providers).toEqual([
      { id: "lmstudio", name: "LM Studio", models: [{ id: "qwen2.5-coder", name: "Qwen Coder" }] },
    ]);
    const text = JSON.stringify(catalog);
    expect(text).not.toContain("SECRET-VALUE");
    expect(text).not.toContain("127.0.0.1");
  });

  test("a missing file is empty, and a broken file is reported rather than guessed", () => {
    expect(modelCatalog()).toEqual({ source: null, problem: null, providers: [] });
    mkdirSync(process.env.VICBOT_PI_AGENT_DIR!, { recursive: true });
    writeFileSync(join(process.env.VICBOT_PI_AGENT_DIR!, "models.json"), "{oops");
    expect(modelCatalog().problem).toContain("not valid JSON");
    expect(modelCatalog().providers).toEqual([]);
  });

  test("Pi receives the displayed default after clearing overrides, without faking a task choice", () => {
    const ref = "local/group/luna";
    writeCatalog({ providers: { local: { models: [{ id: "group/luna" }] } } }, { defaultProvider: "local", defaultModel: "group/luna" });
    const run = (explicit?: string) => modelForRun({ taskRole: "chat", serveRole: "worker", harness: piManifest, explicit });
    setModelPreference("bot", "host", "p/chat");
    expect(run().effective?.ref).toBe("p/chat");
    setModelPreference("all", "all", null);
    expect(run().source).toBe("default");
    expect(run().selected).toBeNull();
    expect(run().effective).toEqual({ provider: "local", id: "group/luna", ref });
    expect(run().effective?.ref).toBe(modelSettingsView().bots[0]!.effective.model!);
    expect(run("p/explicit").effective?.ref).toBe("p/explicit");
    expect(modelForRun({ taskRole: "chat", serveRole: "worker", harness: { ...piManifest, id: "unrelated" } }).effective).toBeNull();
    expect(modelForRun({ taskRole: "chat", serveRole: "worker", harness: codexManifest }).effective).toBeNull();
  });

  test("the picker only offers usable provider and model references", () => {
    writeCatalog({ providers: {
      "bad/id": { models: [{ id: "q" }] },
      local: { models: [{ id: "invalid name" }, { id: "group/model" }, { id: "x".repeat(161) }] },
    } });
    expect(modelCatalog().providers).toEqual([{ id: "local", name: "local", models: [{ id: "group/model", name: null }] }]);
  });

  test("Pi's startup settings are shown as the inherited default without credentials", () => {
    writeCatalog({ providers: {} }, { defaultProvider: "lmstudio", defaultModel: "qwen2.5-coder" });
    expect(piModelDefaults()).toEqual({ provider: "lmstudio", model: "qwen2.5-coder", ref: "lmstudio/qwen2.5-coder" });
    expect(modelSettingsView().bots.find((bot) => bot.id === "host")?.effective).toEqual({
      model: "lmstudio/qwen2.5-coder",
      source: "default",
      inheritedFrom: null,
    });
  });
});

describe("production Pi paths", () => {
  test("Pi default model honors max even without tools and preserves other model policies", () => {
    const model = { provider: "magpie", id: "group/deepseek-v4.1-flash" };
    writeCatalog({ providers: {} }, { defaultProvider: model.provider, defaultModel: model.id, defaultThinkingLevel: "max" });
    const dir = process.env.VICBOT_PI_AGENT_DIR!;
    expect(piThinking(dir, model, "off")).toBe("max");
    expect(piThinking(dir, { ...model, id: "other" }, "medium")).toBe("medium");
    for (const tools of ["none", "knowledge", "read", "all"] as const) {
      const args = piArgv(["pi"], { model, runId: "r", cwd: dir, prompt: "q", system: null, resume: null,
        policy: policyFor("quick", "full", { toolCalls: 5, minutes: 1, cost: 1 }, false, tools), sessionDir: dir }, null);
      expect(args[args.indexOf("--thinking") + 1]).toBe("max");
    }
  });
  test("the CLI receives --provider and --model, and no selection keeps the old argv", () => {
    const base: RunSpec = {
      runId: "r1",
      cwd: "/tmp",
      system: null,
      prompt: "q",
      policy: policyFor("quick", "read", { toolCalls: 5, minutes: 1, cost: 1 }),
      resume: null,
      sessionDir: "/tmp/s",
    };
    expect(piArgv(["pi"], base, null)).not.toContain("--model");
    const withModel = piArgv(["pi"], { ...base, model: { provider: "lmstudio", id: "qwen2.5-coder" } }, null);
    expect(withModel).toContain("--provider");
    expect(withModel).toContain("lmstudio");
    expect(withModel).toContain("--model");
    expect(withModel).toContain("qwen2.5-coder");
    const bare = piArgv(["pi"], { ...base, model: { provider: null, id: "qwen2.5-coder" } }, null);
    expect(bare).toContain("--model");
    expect(bare).not.toContain("--provider");
  });

  test("the wire carries the model, and an invalid start message is refused", () => {
    const policy: HarnessPolicy = policyFor("quick", "read", { toolCalls: 5, minutes: 1, cost: 1 });
    const spec: RunSpec = {
      runId: "r1",
      cwd: "/tmp",
      system: null,
      prompt: "q",
      policy,
      resume: null,
      sessionDir: "/tmp/s",
      model: { provider: "lmstudio", id: "qwen2.5-coder" },
    };
    const wire = wireSpec(spec, false);
    expect(wire.model).toEqual({ provider: "lmstudio", id: "qwen2.5-coder" });
    expect(parseStart({ t: "start", spec: wire })).toMatchObject({ model: { provider: "lmstudio", id: "qwen2.5-coder" } });
    expect(parseStart({ t: "start", spec: { ...wire, model: { provider: "bad provider", id: "x" } } })).toBeNull();
    expect(parseStart({ t: "start", spec: { ...wire, model: { provider: "p", id: "" } } })).toBeNull();
    expect(parseWorkerLine({ t: "ready", session: "s", resumed: false, model: "lmstudio/qwen2.5-coder" })).toMatchObject({
      model: "lmstudio/qwen2.5-coder",
    });
  });

  test("the SDK worker resolves an exact reference, refuses ambiguity, and refuses a missing model", () => {
    const one = { provider: "lmstudio", id: "qwen2.5-coder" };
    const two = { provider: "other", id: "qwen2.5-coder" };
    const runtime = {
      getModel: (provider: string, id: string) => (provider === one.provider && id === one.id ? one : undefined),
      getModels: () => [one, two],
      getError: () => undefined,
    } as never;
    expect(resolveConfiguredModel(runtime, { provider: "lmstudio", id: "qwen2.5-coder" })).toMatchObject({ model: one });
    expect(resolveConfiguredModel(runtime, { provider: "lmstudio", id: "missing" }).problem).toContain("not in Pi's model catalog");
    const ambiguous = resolveConfiguredModel(runtime, { provider: null, id: "qwen2.5-coder" });
    expect(ambiguous.model).toBeUndefined();
    expect(ambiguous.problem).toContain("more than one provider");
    expect(resolveConfiguredModel(runtime, { provider: null, id: "missing" }).problem).toContain("not in Pi's model catalog");
  });

  test("execute forwards the effective model and records request, effective and actual separately", async () => {
    let seen: RunSpec | null = null;
    const manifest = parseManifest({
      id: "pi",
      name: "pi fixture",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: ["true"] },
      probe: [],
      routes: ["explore"],
      roles: ["worker"],
      capabilities: { model: true },
    });
    const harness = installed(manifest, (spawned) => {
      seen = spawned;
      return {
        events: (async function* () {
          yield { kind: "session", id: "native-1", state: "live", model: "lmstudio/qwen2.5-coder" } as VEvent;
          yield { kind: "usage", input: 1, output: 1, cacheRead: 0, cost: 0, costReported: true, model: "lmstudio/qwen2.5-coder" } as VEvent;
          yield { kind: "text", text: "answer" } as VEvent;
          yield { kind: "exit", code: 0 } as VEvent;
        })(),
        sessionId: () => "native-1",
        kill: () => {},
      };
    });
    setHarnesses([harness]);
    const t = task({ id: "t_model", meta: { modelRequest: "lmstudio/requested" } });
    db().putTask(t);
    const policy = policyFor("quick", "read", { toolCalls: 5, minutes: 1, cost: 1 });
    const session: Session = db().putSession({
      id: "s_model",
      taskId: t.id,
      harness: "pi",
      nativeId: null,
      cwd: t.cwd,
      state: "live",
      lostReason: null,
      createdAt: Date.now(),
      usedAt: Date.now(),
      grantKey: sessionGrantKey(t, grantForTask(t), { harness: "pi", model: "lmstudio/effective" }),
    });
    const run: Run = {
      id: "r_model",
      taskId: t.id,
      harness: "pi",
      sessionId: session.id,
      purpose: "work",
      effort: "quick",
      trust: "read",
      status: "running",
      outcome: null,
      initiator: "test",
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      usageReported: false,
      usageEvents: 0,
      usageIssues: [],
      usageCostReported: false,
      reservedCostUsd: 1,
      harnessStarted: true,
      templateRole: "explore",
      templateVersion: 1,
      templateHash: "hash",
      promptKind: "bundle",
      verdict: null,
      verdictSource: null,
      final: null,
      startedAt: Date.now(),
      endedAt: null,
      requestedModel: "lmstudio/requested",
      effectiveModel: "lmstudio/effective",
      attemptId: authorise(t),
    };
    const ex = await execute(
      t,
      harness,
      run,
      { runId: run.id, cwd: t.cwd, system: null, prompt: "q", policy, resume: null, sessionDir: "/tmp/s", model: { provider: "lmstudio", id: "effective" } },
      policy,
      session,
    );
    expect(ex.final).toBe("answer");
    expect((seen as RunSpec | null)?.model).toEqual({ provider: "lmstudio", id: "effective" });
    expect(run.effectiveModel).toBe("lmstudio/effective");
    expect(run.model).toBe("lmstudio/qwen2.5-coder");
    expect(db().task(t.id)?.meta.model).toBe("lmstudio/qwen2.5-coder");
  });

  test("a review's actual model is recorded on the run, not as the task's worker model", async () => {
    const manifest = parseManifest({
      id: "pi",
      name: "pi fixture",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: ["true"] },
      probe: [],
      routes: ["explore"],
      roles: ["verify"],
    });
    const harness = installed(manifest, () => ({
      events: (async function* () {
        yield { kind: "session", id: "review-1", state: "live", model: "reviewer/model" } as VEvent;
        yield { kind: "text", text: "pass" } as VEvent;
        yield { kind: "exit", code: 0 } as VEvent;
      })(),
      sessionId: () => "review-1",
      kill: () => {},
    }));
    const t = task({ id: "t_review", meta: { model: "worker/model" }, status: "verifying" });
    db().putTask(t);
    const policy = policyFor("standard", "read", { toolCalls: 5, minutes: 1, cost: 1 });
    const session: Session = db().putSession({
      id: "s_review",
      taskId: t.id,
      harness: "pi",
      nativeId: null,
      cwd: t.cwd,
      state: "live",
      lostReason: null,
      createdAt: Date.now(),
      usedAt: Date.now(),
    });
    const run: Run = {
      id: "r_review",
      taskId: t.id,
      harness: "pi",
      sessionId: session.id,
      purpose: "verify",
      effort: "standard",
      trust: "read",
      status: "running",
      outcome: null,
      initiator: "test",
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      usageReported: false,
      usageEvents: 0,
      usageIssues: [],
      usageCostReported: false,
      reservedCostUsd: 1,
      harnessStarted: true,
      templateRole: "verify",
      templateVersion: 1,
      templateHash: "hash",
      promptKind: "bundle",
      verdict: null,
      verdictSource: null,
      final: null,
      startedAt: Date.now(),
      endedAt: null,
      attemptId: authorise(t),
    };
    await execute(
      t,
      harness,
      run,
      { runId: run.id, cwd: t.cwd, system: null, prompt: "review", policy, resume: null, sessionDir: "/tmp/review" },
      policy,
      session,
    );
    expect(run.model).toBe("reviewer/model");
    expect(db().task(t.id)?.meta.model).toBe("worker/model");
  });

  for(const mode of ['first','same','provider','usage','semantics'] as const) test(`Pi cursor keeps provider identity across usage and isolated decisions (${mode})`,async()=>{
    const reported=mode==='provider'?'second/acme/model':'first/acme/model';
    const usage=mode==='usage'?'other/model':'acme/model';
    const h=installed(piManifest,()=>({
      events:(async function*(){
        yield {kind:'session',id:'native',state:'live',model:reported} as VEvent;
        yield {kind:'text',text:'answer'} as VEvent;
        yield {kind:'usage',input:100,output:2,cacheRead:0,cost:0,costReported:true,model:usage} as VEvent;
        yield {kind:'exit',code:0} as VEvent;
      })(),sessionId:()=> 'native',kill:()=>{},
    }));
    const t=task({id:'t_pi',role:'chat',meta:mode==='first'?{}:{model:mode==='semantics'?'worker/model':'first/acme/model'}});
    db().putTask(t);
    const plan=strictResume(t,h,false);
    const side=mode==='semantics';
    const session=db().putSession({...plan.session,...(side?{taskId:t.id+':semantics',id:'s_side',grantKey:undefined}:{}),nativeId:mode==='first'||side?null:'native'});
    const policy=policyFor('quick','read',{toolCalls:5,minutes:1,cost:1});
    const run:Run={id:'r_pi',taskId:t.id,harness:'pi',sessionId:session.id,purpose:'work',effort:'quick',trust:'read',status:'running',
      outcome:null,initiator:side?'model-call:semantics':'person',toolCalls:0,usage:{input:0,output:0,cacheRead:0,cost:0},usageReported:false,
      usageEvents:0,usageIssues:[],usageCostReported:false,reservedCostUsd:1,harnessStarted:true,templateRole:'chat',templateVersion:1,
      templateHash:'hash',promptKind:session.nativeId?'delta':'bundle',verdict:null,verdictSource:null,final:null,startedAt:Date.now(),endedAt:null,attemptId:authorise(t)};
    const ex=await execute(t,h,run,{runId:run.id,cwd:t.cwd,system:null,prompt:'q',policy,resume:session.nativeId,sessionDir:'/tmp/model-fixture'},policy,session);
    expect(ex.final).toBe('answer');
    expect(run.model).toBe(usage);
    const live=db().task(t.id)!;
    expect(live.meta.model).toBe(side?'worker/model':mode==='usage'?usage:reported);
    if(!side){
      const next=strictResume(live,h,true);
      expect(next.resume).toBe(mode==='provider'||mode==='usage'?null:'native');
    }
  });

  test("changing the selected model starts a fresh native session and names the reason", () => {
    const t = task({ id: "t_resume", meta: { model: "lmstudio/old" } });
    db().putTask(t);
    const cursor = { manifest: { ...piManifest, capabilities: { ...piManifest.capabilities, resume: "cursor" } } } as Installed;
    db().putSession({
      id: "s_resume",
      taskId: t.id,
      harness: "pi",
      nativeId: "native-old",
      cwd: t.cwd,
      state: "live",
      lostReason: null,
      createdAt: Date.now(),
      usedAt: Date.now(),
      grantKey: sessionGrantKey(t, grantForTask(t), { harness: "pi", model: "lmstudio/old" }),
      permissionKey: permissionDigest(grantForTask(t)),
    });
    expect(strictResume(t, cursor, true, "lmstudio/old").resume).toBe("native-old");
    const changed = strictResume(t, cursor, true, "lmstudio/new");
    expect(changed.kind).toBe("recovery");
    expect(changed.resume).toBeNull();
    expect(changed.note).toContain("model");
  });
});

describe("model settings API and contract", () => {
  type Handler = (req: Request & { params: Record<string, string> }, server: never) => Promise<Response>;
  const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;

  function handlers(): { GET: Handler; PUT: Handler } {
    return (routes() as unknown as Record<string, { GET: Handler; PUT: Handler }>)["/v1/models"]!;
  }

  function request(method: "GET" | "PUT", token: string, body?: Record<string, unknown>): Request & { params: Record<string, string> } {
    return Object.assign(
      new Request("http://127.0.0.1:7420/v1/models", {
        method,
        headers: {
          host: "127.0.0.1:7420",
          authorization: `Bearer ${token}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      { params: {} },
    );
  }

  test("one catalog choice applies to all roles atomically and can be reset", async () => {
    const ref = "local/group/luna";
    writeCatalog({ providers: { local: { models: [{ id: "group/luna" }] } } });
    setModelPreference("bot", "host", "p/chat");
    setModelPreference("bot", "librarian", "p/legacy");
    setModelPreference("profile", "coding", "p/old");
    const original = readModelState();
    const full = redeemPairCode(createPairCode("full").code, "laptop").token;
    const standard = redeemPairCode(createPairCode("standard").code, "phone").token;
    const api = handlers();
    const put = (token: string, model: string | null, id = "all") => api.PUT(request("PUT", token, { scope: "all", id, model }), remote);
    expect((await put(standard, ref)).status).toBe(403);
    expect((await put(full, ref, "host")).status).toBe(400);
    expect((await put(full, "local/gone")).status).toBe(400);
    expect(readModelState()).toEqual(original);
    const result = await put(full, ref);
    expect(result.status).toBe(200);
    const view = await result.json() as ReturnType<typeof modelSettingsView>;
    expect(view.selection.bots).toEqual({});
    expect(view.bots.every(b => b.effective.model === ref)).toBe(true);
    expect(view.profiles.every(p => p.configured === ref)).toBe(true);
    expect(modelForRun({ taskRole: "tune", serveRole: "worker", harness: piManifest }).effective?.ref).toBe(ref);
    expect(resolveModelSelection({ bot: "host", explicit: "p/task" }).selected?.ref).toBe("p/task");
    setModelPreference("bot", "researcher", "p/custom");
    expect(resolveModelSelection({ bot: "researcher" }).selected?.ref).toBe("p/custom");
    expect((await put(full, null)).status).toBe(200);
    expect(readModelState()).toEqual({ bots: {}, profiles: {} });
  });

  test("paired devices read, full scope writes, and invalid input is a 400", async () => {
    setHarnesses([installed(piManifest), installed(codexManifest)]);
    const full = redeemPairCode(createPairCode("full").code, "laptop").token;
    const standard = redeemPairCode(createPairCode("standard").code, "phone").token;
    const notify = redeemPairCode(createPairCode("notify").code, "watch").token;
    const api = handlers();

    setModelPreference("profile", "verification", "p/profile");
    const read = await api.GET(request("GET", notify), remote);
    expect(read.status).toBe(200);
    const view = (await read.json()) as ReturnType<typeof modelSettingsView>;
    expect(view.bots.map((bot) => bot.id)).toEqual(["host", "researcher", "coder", "operator", "reviewer"]);
    expect(view.harnesses.acceptsModel).toEqual(["pi"]);
    expect(view.bots.find((bot) => bot.id === "reviewer")?.effective).toEqual({ model: "p/profile", source: "profile", inheritedFrom: "verification" });

    expect((await api.PUT(request("PUT", standard, { scope: "bot", id: "reviewer", model: "p/r" }), remote)).status).toBe(403);
    expect((await api.PUT(request("PUT", full, { scope: "nope", id: "reviewer", model: "p/r" }), remote)).status).toBe(400);
    expect((await api.PUT(request("PUT", full, { scope: "bot", id: "nope", model: "p/r" }), remote)).status).toBe(400);
    expect((await api.PUT(request("PUT", full, { scope: "bot", id: "reviewer", model: 3 }), remote)).status).toBe(400);
    expect((await api.PUT(request("PUT", full, { scope: "bot", id: "reviewer", model: "bad model" }), remote)).status).toBe(400);

    const saved = await api.PUT(request("PUT", full, { scope: "bot", id: "reviewer", model: "p/r" }), remote);
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as ReturnType<typeof modelSettingsView>).selection.bots.reviewer).toBe("p/r");
    const reverted = await api.PUT(request("PUT", full, { scope: "bot", id: "reviewer", model: null }), remote);
    expect(reverted.status).toBe(200);
    expect(((await reverted.json()) as ReturnType<typeof modelSettingsView>).selection.bots.reviewer).toBeUndefined();
  });

  test("a broken state file is a server error, not a silent empty choice", async () => {
    const full = redeemPairCode(createPairCode("full").code, "laptop").token;
    writeFileSync(process.env.VICBOT_MODEL_STATE!, "{broken");
    const read = await handlers().GET(request("GET", full), remote);
    expect(read.status).toBe(500);
    expect(((await read.json()) as { error: string }).error).toContain("could not read model settings");
    const write = await handlers().PUT(request("PUT", full, { scope: "bot", id: "coder", model: "p/c" }), remote);
    expect(write.status).toBe(500);
    expect(((await write.json()) as { error: string }).error).toContain("could not update model settings");
  });

  test("OpenAPI documents paired reads, full writes and the model schemas", () => {
    const doc = openApiDocument(routes() as unknown as Record<string, unknown>);
    const paths = doc.paths as Record<string, Record<string, Record<string, unknown>>>;
    expect(paths["/v1/models"]!.get!["x-vicbot-scope"]).toBe("paired");
    expect(paths["/v1/models"]!.put!["x-vicbot-scope"]).toBe("full");
    const schemas = (doc.components as Record<string, Record<string, unknown>>).schemas as Record<string, Record<string, unknown>>;
    expect(schemas.ModelSelectionInput!.required).toEqual(["scope", "id", "model"]);
    expect((schemas.ModelBotChoice!.properties as Record<string, Record<string, unknown>>).id!.enum).toEqual(["host", "researcher", "coder", "operator", "reviewer"]);
    expect((schemas.ModelProfileChoice!.properties as Record<string, Record<string, unknown>>).profile!.enum).toEqual(["fast", "reasoning", "coding", "extraction", "verification"]);
  });
});

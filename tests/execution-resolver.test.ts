import { expect, test } from "bun:test";
import { bot, botForRole, modelProfiles, RESIDENT_BOTS, resolveExecution, type ExecutionRequest } from "../src/bots/spec";
import { grantForTask } from "../src/context/scope";
import type { Installed } from "../src/harness/registry";
import type { Task } from "../src/types";

function installed(over: Partial<Installed["manifest"]> & { id: string; rank?: number }, state: Partial<Installed> = {}): Installed {
  return {
    manifest: {
      name: over.id,
      protocol: "test",
      entry: { kind: "in-process", module: "null", cmd: [] },
      probe: [],
      capabilities: { approvals: false, steering: false, resume: "none", effort: ["quick", "standard", "deep"], sandbox: [], images: false, system: "append", web: false },
      routes: ["explore", "build", "operate"],
      serves: [],
      roles: ["worker"],
      rank: 5,
      cost: "subscription",
      ...over,
    },
    adapter: {} as Installed["adapter"],
    available: true,
    version: "1.0.0",
    problem: null,
    ...state,
  } as Installed;
}

const pool = [
  installed({ id: "pi", rank: 2 }),
  installed({ id: "codex", rank: 1, routes: ["explore", "build"], capabilities: { approvals: true, steering: true, resume: "cursor", effort: ["quick", "standard", "deep"], sandbox: ["workspace"], images: false, system: "append", web: true } }),
  installed({ id: "deepseek", rank: 9, routes: ["explore"] }),
];

const grant = grantForTask({ id: "t1", title: "t", goal: "g", role: "chat", rootId: "t1", meta: {} } as unknown as Task);

function request(over: Partial<ExecutionRequest> = {}): ExecutionRequest {
  return {
    bot: "researcher",
    route: "explore",
    skills: [],
    modelProfile: "reasoning",
    effort: "quick",
    shape: "single",
    designated: null,
    grant,
    requiredCapabilities: [],
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    ...over,
  };
}

test("the five resident bots exist, with routes and model profiles of their own", () => {
  expect(RESIDENT_BOTS.map((spec: { id: string }) => spec.id)).toEqual(["host", "researcher", "coder", "operator", "reviewer"]);
  expect(bot("coder").routes).toEqual(["build"]);
  expect(bot("reviewer").profile).toBe("verification");
  expect(modelProfiles().map((row: { profile: string }) => row.profile)).toEqual(["fast", "reasoning", "coding", "extraction", "verification"]);
});

test("the same bot cannot take a route it does not own", () => {
  const ok = resolveExecution(request({ bot: "researcher", route: "explore" }), pool);
  expect(ok.harness).not.toBeNull();
  const refused = resolveExecution(request({ bot: "researcher", route: "build" }), pool);
  expect(refused.harness).toBeNull();
  expect(refused.unmet.join(" ")).toContain("may not take route build");
});

test("the same route resolves differently for different bots", () => {
  const coder = resolveExecution(request({ bot: "coder", route: "build", modelProfile: "coding", requiredCapabilities: ["write"] }), pool);
  expect(coder.harness).toBe("codex");
  const researcher = resolveExecution(request({ bot: "researcher", route: "build" }), pool);
  expect(researcher.harness).toBeNull();
});

test("a person's designation is honoured or refused, never replaced silently", () => {
  const named = resolveExecution(request({ designated: "pi", strict: true }), pool);
  expect(named.harness).toBe("pi");
  expect(named.reasons.join(" ")).toContain("named by the person");

  const missing = resolveExecution(request({ designated: "omp", strict: true }), pool);
  expect(missing.harness).toBeNull();
  expect(missing.unmet.join(" ")).toContain("not installed");
  expect(missing.fallbackFrom).toBeNull();
});

test("a designated harness that cannot do the work falls back only when it may", () => {
  const webAsk = request({ designated: "deepseek", requiredCapabilities: ["network"], strict: true });
  const refused = resolveExecution(webAsk, pool);
  expect(refused.harness).toBeNull();
  expect(refused.unmet.join(" ")).toContain("capability network");

  const allowed = resolveExecution({ ...webAsk, strict: false }, pool);
  expect(allowed.harness).toBe("codex");
  expect(allowed.fallbackFrom).toBe("deepseek");
  expect(allowed.reasons.join(" ")).toContain("cannot serve");
});

test("a real manifest's effort vocabulary is not a reason to refuse it", () => {
  // The engine says quick/standard/deep; codex.json says low/medium/high. Comparing the words refused
  // every installed harness for a spelling difference, which the smoke test against the real registry
  // caught before it could ship.
  const real = [installed({ id: "codex", rank: 1, capabilities: { approvals: false, steering: false, resume: "cursor", effort: ["low", "medium", "high"], sandbox: ["read-only"], images: true, system: "preamble", web: false } })];
  const result = resolveExecution(request({ effort: "quick" }), real);
  expect(result.harness).toBe("codex");
  expect(result.reasons.join(" ")).toContain("effort levels low/medium/high");
  // A manifest that declares no levels at all is a plugin that never answered the question, not one
  // refusing to work: it resolves, and the reason says which levels it declared (none).
  const silent = [installed({ id: "quiet", rank: 1, capabilities: { approvals: false, steering: false, resume: "none", effort: [], sandbox: [], images: false, system: "append", web: false } })];
  const accepted = resolveExecution(request(), silent);
  expect(accepted.harness).toBe("quiet");
  expect(accepted.reasons.join(" ")).toContain("effort levels");
  expect(accepted.unmet).toEqual([]);
});

test("an unavailable harness is blocked with a reason, not skipped quietly", () => {
  const paused = [installed({ id: "pi", rank: 2 }, { available: false, problem: "missing API key" })];
  const result = resolveExecution(request({ designated: "pi", strict: true }), paused);
  expect(result.harness).toBeNull();
  expect(result.unmet.join(" ")).toContain("missing API key");
});

test("a spent budget stops resolution before a harness is chosen", () => {
  const result = resolveExecution(request({ budget: { toolCalls: 0, minutes: 0, cost: 0 } }), pool);
  expect(result.harness).toBeNull();
  expect(result.unmet).toContain("the budget for this run is spent");
});

test("no compatible harness is a stated gap, not a different authorisation", () => {
  const result = resolveExecution(request({ route: "operate", bot: "operator", requiredCapabilities: ["network"] }), [installed({ id: "pi", routes: ["explore"] })]);
  expect(result.harness).toBeNull();
  expect(result.unmet.join(" ")).toContain("no available harness");
});

test("a model is reported as the CLI's default unless it can be pinned", () => {
  const result = resolveExecution(request(), pool);
  expect(result.model).toContain("unknown");
  expect(result.profile).toBe("reasoning");
});

test("old roles convert into bots, so past rows keep running", () => {
  expect(botForRole("chat").id).toBe("host");
  expect(botForRole("triage").id).toBe("host");
  expect(botForRole("chair").id).toBe("host");
  expect(botForRole("verify").id).toBe("reviewer");
  expect(botForRole("build").id).toBe("coder");
  expect(botForRole("operate").id).toBe("operator");
  expect(botForRole('tune')).toMatchObject({id:'researcher',profile:'extraction'});
  expect(()=>botForRole('unregistered')).toThrow();
  expect(botForRole("explore").id).toBe("researcher");
});

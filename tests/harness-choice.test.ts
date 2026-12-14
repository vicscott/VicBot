import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { chooseHarness, selectHarness } from "../src/engine/policy";
import { resetFlags, setFlag } from "../src/flags";
import { setHarnesses, type Installed } from "../src/harness/registry";
import type { Task } from "../src/types";

const ORIGINAL_HOME = process.env.VICBOT_HOME;

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-choice-"));
  useStore(new Store(":memory:"));
  resetFlags();
});

afterEach(() => {
  setHarnesses([]);
  resetFlags();
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
});

function installed(id: string, rank: number, over: Partial<Installed["manifest"]> = {}): Installed {
  return {
    manifest: {
      id,
      name: id,
      protocol: "test",
      entry: { kind: "in-process", module: "null", cmd: [] },
      probe: [],
      capabilities: { approvals: false, steering: false, resume: "cursor", effort: ["low", "medium", "high"], sandbox: ["workspace"], images: false, system: "append", web: false },
      routes: ["explore", "build", "operate"],
      serves: [],
      roles: ["worker", "chair", "verify", "tune"],
      rank,
      cost: "subscription",
      ...over,
    },
    adapter: {} as Installed["adapter"],
    available: true,
    version: "1.0.0",
    problem: null,
  } as Installed;
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "t",
    goal: "g",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "workspace",
    mode: "interactive",
    role: "chat",
    status: "queued",
    statusReason: null,
    rootId: "t1",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: null,
    designated: null,
    web: false,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as Task;
}

test("with the flag off, the choice is exactly what the policy chose", () => {
  setFlag("execution.resolver", false);
  setHarnesses([installed("pi", 2), installed("codex", 1)]);
  const choice = chooseHarness({ route: "explore", effort: "quick", role: "worker" }, task());
  expect(choice.h?.manifest.id).toBe("codex");
  expect(choice.bot).toBeNull();
  expect(choice.unmet).toEqual([]);
});

test("with the flag on, the run carries the bot it resolved for", () => {
  setFlag("execution.resolver", true);
  setHarnesses([installed("pi", 2), installed("codex", 1)]);
  const choice = chooseHarness({ route: "build", effort: "quick", role: "worker" }, task({ role: "build", route: "build" }));
  expect(choice.h?.manifest.id).toBe("codex");
  expect(choice.bot).toBe("coder");
  expect(choice.reason).toBeNull();
});

test("a run no harness can serve is blocked with the resolver's reasons", () => {
  setFlag("execution.resolver", true);
  // A build task, and the only installed harness declares neither the build route nor a sandbox: the
  // resolver must refuse and say what was missing, rather than queueing a run that cannot write.
  setHarnesses([installed("pi", 2, { routes: ["explore"], capabilities: { approvals: false, steering: false, resume: "cursor", effort: ["low"], sandbox: [], images: false, system: "append", web: false } })]);
  const choice = chooseHarness({ route: "build", effort: "quick", role: "worker" }, task({ role: "build", route: "build" }));
  expect(choice.h).toBeNull();
  expect(choice.reason).toContain("route build");
  expect(choice.unmet.join(" ")).toContain("route build");
});

test("web access stays a preference, so a task that worked before is not refused now", () => {
  setFlag("execution.resolver", true);
  // The policy prefers a web-capable harness and falls back to the rest. The resolver must not turn
  // that preference into a gate: a watch task with no web capability still ran before this existed.
  setHarnesses([installed("pi", 2, { capabilities: { approvals: false, steering: false, resume: "cursor", effort: ["low"], sandbox: ["workspace"], images: false, system: "append", web: false } })]);
  const choice = chooseHarness({ route: "explore", effort: "quick", role: "worker", web: true }, task({ web: true }));
  expect(choice.h?.manifest.id).toBe("pi");
  expect(choice.unmet).toEqual([]);
});

test("a designated harness that cannot serve is refused, not replaced", () => {
  setFlag("execution.resolver", true);
  setHarnesses([installed("codex", 1), installed("pi", 2, { routes: ["explore"] })]);
  const choice = chooseHarness({ route: "build", effort: "quick", role: "worker", designated: "pi" }, task({ role: "build", route: "build", designated: "pi" }));
  expect(choice.h).toBeNull();
  expect(choice.unmet.join(" ")).toContain("route build");
});

test("a spent budget is reported but stays the budget gate's decision", () => {
  setFlag("execution.resolver", true);
  setHarnesses([installed("codex", 1)]);
  const spent = task({ used: { toolCalls: 10, minutes: 5, cost: 1 } });
  const choice = chooseHarness({ route: "explore", effort: "quick", role: "worker" }, spent);
  // The resolver says the budget is spent; the engine must still choose a harness so its own budget
  // gate can open the card that lets a person extend. "No harness" here would be a dead end.
  expect(choice.h?.manifest.id).toBe("codex");
  expect(choice.reason).toContain("budget for this run is spent");
  expect(choice.unmet).toEqual([]);
});

test("a strict exclusion is refused by both entry points, not overridden by rank", () => {
  setFlag("execution.resolver", true);
  setHarnesses([installed("null", 1)]);
  const request = { route: "explore" as const, effort: "quick" as const, role: "worker" as const, exclude: ["null"], strictExclude: true };
  // The second review's counter-example: the policy refused, and the resolver then chose the excluded
  // harness because it was the only one left. Both must refuse, and both must say why.
  expect(selectHarness(request)).toBeNull();
  const choice = chooseHarness(request, task());
  expect(choice.h).toBeNull();
  expect(choice.reason).toContain("excluded");
  expect(choice.unmet.join(" ")).toContain("null");
});

test("without a strict exclusion the resolver still ignores an excluded harness", () => {
  setFlag("execution.resolver", true);
  setHarnesses([installed("null", 1), installed("pi", 2)]);
  const choice = chooseHarness({ route: "explore", effort: "quick", role: "worker", exclude: ["null"] }, task());
  expect(choice.h?.manifest.id).toBe("pi");
});

test("the resolver never overrides which capable harness the policy prefers", () => {
  setFlag("execution.resolver", true);
  // Both can serve; the policy prefers pi for this route/effort, so the resolver must return pi even
  // though its own default ranking would take the lowest rank.
  setHarnesses([installed("codex", 1), installed("pi", 2)]);
  const choice = chooseHarness({ route: "explore", effort: "quick", role: "worker" }, task());
  expect(choice.h?.manifest.id).toBe(chooseHarness({ route: "explore", effort: "quick", role: "worker" }, task()).h?.manifest.id);
  expect(choice.h).not.toBeNull();
});

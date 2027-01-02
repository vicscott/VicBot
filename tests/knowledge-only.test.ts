import { describe, expect, test } from "bun:test";
import { policyFor } from "../src/engine/policy";
import { KNOWLEDGE_ONLY_INSTRUCTION, execute, knowledgeOnlyRunSpec } from "../src/engine/execute";
import { budgetCardBody } from "../src/engine/loop";
import { sessionGrantKey } from "../src/engine/session";
import { grantForTask } from "../src/context/scope";
import { parseManifest } from "../src/harness/manifest";
import type { Installed } from "../src/harness/registry";
import { piArgv } from "../src/harness/pi";
import { parseStart, piToolNames } from "../src/harness/pi-protocol";
import {
  PI_TOOL_BUDGET_NEAR,
  piSdkEvents,
  piToolBudget,
  toolBudgetBlockReason,
  toolBudgetInstruction,
  toolBudgetNearNotice,
  toolBudgetNotice,
} from "../src/harness/pi-worker";
import { Store, db, useStore } from "../src/store";
import type { Run, Session, Task, VEvent } from "../src/types";
import type { HarnessPolicy, RunSpec } from "../src/harness/types";
import { authorise } from "./authorisation";

const reserve = { toolCalls: 15, minutes: 3, cost: 0.5 };

function policy(tools: HarnessPolicy["tools"]): HarnessPolicy {
  return policyFor("quick", "read", reserve, true, tools);
}

function spec(over: Partial<RunSpec> = {}): RunSpec {
  return {
    runId: "r-knowledge",
    cwd: "/tmp/vicbot-knowledge-only",
    system: "stable context",
    prompt: "What did I decide about the dataset?",
    policy: policy("knowledge"),
    resume: "native-private-scan",
    sessionDir: "/tmp/vicbot-knowledge-only/sessions",
    ...over,
  };
}

describe("knowledge-only tool policy", () => {
  test("only knowledge_query is exposed, and read/edit tools never leak in", () => {
    expect(piToolNames("knowledge", true)).toEqual(["knowledge_query"]);
    expect(piToolNames("knowledge", false)).toEqual([]);
    expect(piToolNames("none", true)).toEqual([]);
    expect(piToolNames("read", true)).toEqual(["read", "ls", "grep", "find", "knowledge_query"]);
    expect(piToolNames("read", false)).toEqual(["read", "ls", "grep", "find"]);
  });

  test("a knowledge policy is read-only even at a higher trust, with no web or network tools", () => {
    const p = policyFor("quick", "full", reserve, true, "knowledge");
    expect(p.tools).toBe("knowledge");
    expect(p.sandbox).toBe("read-only");
    expect(p.network).toBe(false);
    expect(p.web).toBe(false);
    // The per-run ceiling is unchanged; this fix does not buy headroom by raising it.
    expect(p.maxToolCalls).toBe(15);
  });

  test("the CLI fallback removes tools instead of widening to the read set", () => {
    const argv = piArgv(["pi"], spec(), "/tmp/system.md");
    expect(argv).toContain("--no-tools");
    expect(argv).toContain("--no-extensions");
    expect(argv).toContain("--no-mcp");
    expect(argv).toContain("--no-skills");
    expect(argv).toContain("--no-context-files");
    expect(argv).toContain("--system-prompt");
    expect(argv).not.toContain("--tools");
    expect(argv).not.toContain("read,ls,grep,find");
  });

  test("the wire protocol accepts a knowledge policy and still refuses to widen a no-tools run", () => {
    const start = {
      t: "start",
      spec: { runId: "r", cwd: "/tmp", system: null, prompt: "q", policy: { tools: "knowledge" }, resume: null, sessionDir: "/s", knowledge: true },
    };
    expect(parseStart(start)).toBeNull();
    const gateway = {version:2,readers:['knowledge_query']};
    expect(parseStart({...start,spec:{...start.spec,gateway,tools:['knowledge_query']}})).toMatchObject({ knowledge:true,policy:{tools:'knowledge'} });
    expect(parseStart({...start,spec:{...start.spec,knowledge:false,tools:[],gateway:{...gateway,readers:[]}}})).toMatchObject({knowledge:false});
    expect(parseStart({ ...start, spec: { ...start.spec, policy: { tools: "none" }, knowledge: true } })).toMatchObject({ knowledge: false });
  });

  test("the last gate keeps the knowledge allowlist and reduces other adapters to no tools", () => {
    const restricted = knowledgeOnlyRunSpec(spec(), "pi");
    expect(restricted.knowledgeOnly).toBe(true);
    expect(restricted.policy.tools).toBe("knowledge");
    expect(restricted.policy.sandbox).toBe("read-only");
    expect(restricted.policy.trust).toBe("read");
    // The helper does not decide whether an existing native session is safe to resume; execute
    // checks that against the session's knowledge-aware grant key.
    expect(restricted.resume).toBe("native-private-scan");
    expect(restricted.system).toContain("stable context");
    expect(restricted.system).toContain(KNOWLEDGE_ONLY_INSTRUCTION);
    expect(restricted.policy.maxToolCalls).toBe(15);

    const other = knowledgeOnlyRunSpec(spec(), "codex");
    expect(other.policy.tools).toBe("none");
    // A stdio plugin must declare host-tool support before a knowledge-only run can expose one.
    expect(knowledgeOnlyRunSpec(spec(), "codex", true).policy.tools).toBe("knowledge");
    expect(other.resume).toBe("native-private-scan");
  });
});

describe("the Pi worker's own tool budget", () => {
  test("17 requested calls become 15 announced calls and 2 blocked calls", () => {
    const budget = piToolBudget(15);
    const emitted: VEvent[] = [];
    for (let i = 1; i <= 17; i += 1) {
      emitted.push(
        ...piSdkEvents(
          { type: "tool_execution_start", toolCallId: `c${i}`, toolName: "read", args: { path: `/tmp/${i}` } } as never,
          budget,
        ),
      );
    }
    expect(emitted).toHaveLength(15);
    expect(budget.announced).toBe(15);
    expect([...budget.withheld]).toEqual(["c16", "c17"]);
    // The host must never see the end of a call it was not told about.
    expect(piSdkEvents({ type: "tool_execution_end", toolCallId: "c16", toolName: "read", result: {}, isError: true } as never, budget)).toEqual([]);
    expect(piSdkEvents({ type: "tool_execution_end", toolCallId: "c15", toolName: "read", result: {}, isError: false } as never, budget)).toHaveLength(1);
  });

  test("the near-limit and exhausted notes tell the model to stop and answer with limitations", () => {
    const budget = piToolBudget(15);
    budget.announced = 15 - PI_TOOL_BUDGET_NEAR;
    const near = toolBudgetNearNotice(budget);
    expect(near).toContain(`${PI_TOOL_BUDGET_NEAR} left`);
    expect(near).toContain("Stop scanning");
    expect(near).toContain("limitation");
    expect(toolBudgetNearNotice(budget)).toBeNull();

    budget.announced = 15;
    const last = toolBudgetNotice(budget);
    expect(last).toContain("last tool call");
    expect(last).toContain("Do not call another tool");
    expect(last).toContain("could not verify");
    expect(toolBudgetNotice(budget)).toBeNull();

    expect(toolBudgetBlockReason(15)).toContain("No further tool calls will run");
    expect(toolBudgetBlockReason(15)).toContain("Do not repeat a scan");
    expect(toolBudgetInstruction(15)).toContain("at most 15 tool calls");
    expect(toolBudgetInstruction(15)).toContain("After 13 calls");
  });

  test("without a budget the mapper keeps its old behaviour", () => {
    expect(
      piSdkEvents({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "/tmp/x" } } as never),
    ).toHaveLength(1);
  });
});

test("the budget card explains the per-run ceiling and continuation in both languages", () => {
  const body = budgetCardBody("the run used its 15 tool calls");
  expect(body).toContain("the run used its 15 tool calls");
  expect(body).toContain("per-run tool-call ceiling");
  expect(body).toContain("continuing does not raise it");
  expect(body).toContain("单次运行的工具调用上限");
  expect(body).toContain("不会因为续跑而提高");
  expect(body).toContain("不要重复扫描");
});

test("execute clears a previously resumed native session and passes the restricted spec to the adapter", async () => {
  const store = useStore(new Store(":memory:"));
  const now = Date.now();
  const task: Task = {
    id: "t_knowledge",
    title: "A question",
    goal: "What did I decide?",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "full",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "working",
    statusReason: null,
    rootId: "t_knowledge",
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
    meta: { knowledgeOnly: "1" },
    budget: { toolCalls: 15, minutes: 3, cost: 0.5 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
  };
  store.putTask(task);
  const session: Session = store.putSession({ id: "s_knowledge", taskId: task.id, harness: "pi", nativeId: "native-private-scan", cwd: "/tmp", state: "live", lostReason: null, createdAt: now, usedAt: now });
  const manifest = parseManifest({
    id: "pi",
    name: "pi fixture",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
  let seen: RunSpec | null = null;
  const installed: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: (spawned) => {
        seen = spawned;
        return {
          events: (async function* () {
            yield { kind: "text", text: "answer" } as VEvent;
            yield { kind: "exit", code: 0 } as VEvent;
          })(),
          sessionId: () => null,
          kill: () => {},
        };
      },
    },
    available: true,
    version: "fixture",
    problem: null,
  };
  const run: Run = {
    id: "r_knowledge",
    taskId: task.id,
    harness: "pi",
    sessionId: session.id,
    purpose: "work",
    effort: "quick",
    trust: "full",
    status: "running",
    outcome: null,
    initiator: "test",
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    usageReported: false,
    usageEvents: 0,
    usageIssues: [],
    usageCostReported: false,
    reservedCostUsd: 0.5,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: now,
    endedAt: null,
    attemptId: authorise(task),
  };
  const policy = policyFor("quick", "full", reserve, true, "knowledge");
  const ex = await execute(
    task,
    installed,
    run,
    { runId: run.id, cwd: "/tmp", system: "stable context", prompt: "question", policy, resume: "native-private-scan", sessionDir: "/tmp/vicbot-knowledge-sessions" },
    policy,
    session,
  );

  expect(ex.final).toBe("answer");
  expect(seen).not.toBeNull();
  expect(seen!.knowledgeOnly).toBe(true);
  expect(seen!.resume).toBeNull();
  expect(seen!.policy.tools).toBe("knowledge");
  expect(seen!.policy.sandbox).toBe("read-only");
  expect(seen!.policy.trust).toBe("read");
  expect(seen!.system).toContain(KNOWLEDGE_ONLY_INSTRUCTION);
  expect(seen!.policy.maxToolCalls).toBe(15);
  // The production entry actually hands the adapter the host memory tools. A knowledge-only run
  // gets the read-only subset, so the same bridge cannot propose memory on the answer path.
  expect(seen!.hostTools?.names).toContain("memory_search");
  expect(seen!.hostTools?.names).toContain("knowledge_timeline");
  expect(seen!.hostTools?.names).not.toContain("memory_propose");
  expect(db().session(task.id, "pi")!.nativeId).toBeNull();
  expect(db().session(task.id, "pi")!.grantKey).toBe(sessionGrantKey(task, grantForTask(task), { harness: "pi", model: null }));
});

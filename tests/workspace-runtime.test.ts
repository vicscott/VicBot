import { readWorkspaceFile } from '../src/workspace/projection';
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { openAttempt } from "../src/engine/attempt";
import { execute } from "../src/engine/execute";
import { buildWorkSummary, recordWorkSummary, workSummaryFor } from "../src/engine/work-summary";
import { parseManifest } from "../src/harness/manifest";
import type { Installed } from "../src/harness/registry";
import type { HarnessPolicy, RunSpec } from "../src/harness/types";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Run, Session, Task } from "../src/types";
import {
  activeGrant,
  publishGrant,
  publishRevision,
  readRevision,
  reclaimWorkspace,
  taskBriefHash,
  recordWorkspaceArtifacts,
  revokeGrant,
  revokeRevision,
  workspaceArtifactsFor,
  workspaceForRun,
  workspaceProblem,
  workspaceReadsForRun,
  workspaceSessionProblem,
  workspaceTaskProblem,
  workspaceUsage,
} from "../src/workspace";

let home: string;
let memory: string;
let work: string;
const saved = {
  home: process.env.VICBOT_HOME,
  memory: process.env.VICBOT_MEMORY_DIR,
  work: process.env.VICBOT_WORK_DIR,
  osHome: process.env.HOME,
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-workspace-home-"));
  memory = mkdtempSync(join(tmpdir(), "vicbot-workspace-memory-"));
  work = mkdtempSync(join(tmpdir(), "vicbot-workspace-work-"));
  process.env.HOME = home;
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = memory;
  process.env.VICBOT_WORK_DIR = work;
  useStore(new Store(":memory:"));
  seedTemplates();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  if (saved.home === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = saved.home;
  if (saved.memory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = saved.memory;
  if (saved.work === undefined) delete process.env.VICBOT_WORK_DIR;
  else process.env.VICBOT_WORK_DIR = saved.work;
  if (saved.osHome === undefined) delete process.env.HOME;
  else process.env.HOME = saved.osHome;
});

function task(goal = "Produce the audit with the approved sample."): Task {
  const id = `t${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const now = Date.now();
  return {
    id,
    title: "Workspace fixture",
    goal,
    contract: {
      acceptance: [{ id: "audit", kind: "artifact", path: "output/audit.md" }],
      constraints: ["Do not use personal memory"],
      artifacts: ["output/audit.md"],
    },
    contractTier: "edited",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "workspace",
    mode: "interactive",
    role: "explore",
    status: "queued",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: work,
    harness: null,
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 40, minutes: 10, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
  };
}

describe("workspace revisions and grants", () => {
  test("a version is immutable, compare-and-set, grant-scoped and purgeable", () => {
    const root = `t${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const v1 = publishRevision({ rootId: root, domain: "task", ref: "goal", body: "first goal", creator: "test" });
    expect(v1.version).toBe(1);
    expect(readRevision({ rootId: root, domain: "task", ref: "goal", version: 1 }).text).toBe("first goal");
    const v2 = publishRevision({ rootId: root, domain: "task", ref: "goal", body: "second goal", baseVersion: 1 });
    expect(v2.version).toBe(2);
    expect(() => publishRevision({ rootId: root, domain: "task", ref: "goal", body: "racing goal", baseVersion: 1 })).toThrow(/moved from v1 to v2/);
    expect(() => publishRevision({ rootId: root, domain: "task", ref: "../escape", body: "secret" })).toThrow(/invalid workspace ref/);
    expect(() => publishRevision({ rootId: root, domain: "task", ref: "goal", body: "x".repeat(70 * 1024), baseVersion: 2 })).toThrow(/ceiling/);
    expect(readRevision({ rootId: root, domain: "task", ref: "goal" }).revision.version).toBe(2);

    const grant = publishGrant({ rootId: root, subject: "researcher-1", action: "read", domain: "task", ref: "goal", version: 1, purpose: "assignment", recipient: "researcher-1" });
    expect(activeGrant({ rootId: root, subject: "researcher-1", action: "read", domain: "task", ref: "goal", version: 1, purpose: "assignment", recipient: "researcher-1" })?.id).toBe(grant);
    expect(readRevision({ rootId: root, domain: "task", ref: "goal", version: 1, subject: "researcher-1", action: "read", purpose: "assignment", recipient: "researcher-1" }).text).toBe("first goal");
    expect(() => readRevision({ rootId: root, domain: "task", ref: "goal", version: 1, subject: "researcher-1", action: "read", purpose: "assignment", recipient: "someone-else" })).toThrow(/no active read grant/);
    const deviceGrant = publishGrant({ rootId: root, subject: "researcher-1", action: "read", domain: "task", ref: "goal", version: 2, purpose: "assignment", recipient: "researcher-1", device: "laptop-a" });
    expect(deviceGrant).toBeTruthy();
    expect(readRevision({ rootId: root, domain: "task", ref: "goal", version: 2, subject: "researcher-1", action: "read", purpose: "assignment", recipient: "researcher-1", device: "laptop-a" }).text).toBe("second goal");
    expect(() => readRevision({ rootId: root, domain: "task", ref: "goal", version: 2, subject: "researcher-1", action: "read", purpose: "assignment", recipient: "researcher-1", device: "phone-b" })).toThrow(/no active read grant/);
    publishGrant({ rootId: root, subject: "expired-bot", action: "read", domain: "task", ref: "goal", version: 2, purpose: "assignment", recipient: "expired-bot", expiresAt: Date.now() - 1 });
    expect(() => readRevision({ rootId: root, domain: "task", ref: "goal", version: 2, subject: "expired-bot", action: "read", purpose: "assignment", recipient: "expired-bot" })).toThrow(/no active read grant/);
    revokeGrant(grant, "the person withdrew it");
    expect(() => readRevision({ rootId: root, domain: "task", ref: "goal", version: 1, subject: "researcher-1", action: "read", purpose: "assignment", recipient: "researcher-1" })).toThrow(/no active read grant/);

    revokeRevision({ rootId: root, domain: "task", ref: "goal", reason: "source withdrawn" });
    expect(() => readRevision({ rootId: root, domain: "task", ref: "goal", version: 1 })).toThrow(/withdrawn/);
    expect(workspaceUsage(root).logicalBytes).toBe(0);
    expect(reclaimWorkspace().objects).toBe(0);
  });
});

describe("workspace assignment view", () => {
  test('parallel branches have independent goals, version heads and run ownership', () => {
    const root = task('Shared task');
    const branch = (goal:string) => ({...task(goal), rootId:root.id, parentId:root.id});
    const a = branch('Branch A only'), b = branch('Branch B only');
    for (const item of [root,a,b]) db().putTask(item);
    const viewA=workspaceForRun(a,'run-a');
    expect(viewA.text).toContain(a.goal);
    const target={ref:`task:branches/${a.id}/goal`,version:1};
    expect(viewA.text).toContain(readWorkspaceFile(a,'run-a',target));
    expect(()=>readWorkspaceFile(a,'run-a',{...target,version:2})).toThrow();
    expect(()=>readWorkspaceFile(a,'run-a',{...target,ref:'task:../goal'})).toThrow();
    expect(()=>readWorkspaceFile(b,'run-a',target)).toThrow();
    const second = workspaceForRun(b,'run-b');
    expect(second.text).toContain(b.goal);
    expect(second.text).not.toContain(a.goal);
    expect(workspaceSessionProblem(a.id)).toBeNull();
    expect(workspaceForRun(b,'run-a').problem).toContain('another task');
    expect(workspaceProblem(a,'run-a')).toBeNull();
    publishRevision({rootId:root.id,domain:'task',ref:`branches/${a.id}/goal`,body:'Amended',baseVersion:1});
    expect(workspaceProblem(a,'run-a')).toContain('changed');
    expect(()=>readWorkspaceFile(a,'run-a',target)).toThrow();
    expect(workspaceProblem(b,'run-b')).toBeNull();
  });

  test("the inline view carries exact versions only and a revoked or superseded source blocks it", () => {
    const t = task();
    db().putTask(t);
    const view = workspaceForRun(t, "r1");
    expect(view.problem).toBeUndefined();
    expect(view.text).toContain("## Workspace assignment (validated)");
    expect(view.text).toContain(t.goal);
    expect(view.text).not.toContain(t.cwd);
    expect(view.refs.some((ref) => ref.domain === "task" && ref.ref === "goal" && ref.version === 1)).toBe(true);
    expect(workspaceReadsForRun("r1").length).toBeGreaterThanOrEqual(2);
    expect(workspaceProblem(t, "r1")).toBeNull();

    const originalBrief = taskBriefHash(t);
    t.goal = "Produce the corrected audit with sample n=46.";
    db().putTask(t);
    expect(taskBriefHash(t)).not.toBe(originalBrief);
    const next = workspaceForRun(t, "r2");
    expect(next.text).toContain("sample n=46");
    expect(workspaceProblem(t, "r1")).toContain("superseded");
    expect(workspaceSessionProblem(t.id)).toBeNull();

    revokeRevision({ rootId: t.rootId, domain: "task", ref: "goal", reason: "the request was withdrawn" });
    const blocked = workspaceForRun(t, "r3");
    expect(blocked.problem).toContain("withdrawn");
    expect(blocked.text).toBe("");
    expect(workspaceTaskProblem(t)).toContain("withdrawn");
    expect(workspaceProblem(t, "r2")).toContain("withdrawn");
    expect(workspaceSessionProblem(t.id)).toContain("withdrawn");
  });
});

describe("workspace prompt and dependency integration", () => {
  test("bundle receives the inline view and a later revocation marks the declared artifact stale", () => {
    const t = task("Audit the frozen sample and cite the design version.");
    db().putTask(t);
    const bundle = buildBundle({
      task: t,
      template: pick("explore"),
      kind: "bundle",
      ask: "Do the work.",
      workspace: { runId: "r-bundle" },
    });
    expect(bundle.volatile).toContain("Workspace assignment");
    expect(bundle.volatile).toContain(t.goal);
    expect(bundle.volatile).not.toContain(t.cwd);
    expect(bundle.obtained.workspace).toContain("task:goal@v1");
    expect(bundle.provided.workspace).toContain("task:goal@v1");

    recordWorkspaceArtifacts({ rootId: t.rootId, taskId: t.id, artifacts: t.contract.artifacts });
    const summary = buildWorkSummary(t);
    expect(summary.workspace?.some((item) => item.domain === "task" && item.ref === "goal" && item.version === 1)).toBe(true);
    recordWorkSummary(t.id);
    expect(workspaceArtifactsFor(t.rootId).some((item) => item.ref === "output/audit.md" && item.state === "current")).toBe(true);
    revokeRevision({ rootId: t.rootId, domain: "task", ref: "goal", reason: "the design was revoked" });
    const stale = workspaceArtifactsFor(t.rootId).find((item) => item.ref === "output/audit.md");
    expect(stale?.state).toBe("stale");
    expect(stale?.reason).toContain("withdrawn");
    expect(buildWorkSummary(t).unresolved.some((item) => item.text.includes("is stale"))).toBe(true);
    expect(workSummaryFor(t).workspace?.find((item) => item.ref === "goal")?.state).toBe("revoked");
  });

  test("execute injects the inline view before the harness and refuses after revocation", async () => {
    const t = task("Execute with the assigned workspace, never the folder.");
    db().putTask(t);
    const manifest = parseManifest({
      id: "workspace-test",
      name: "workspace-test",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: ["true"] },
      probe: [],
      routes: ["explore"],
      roles: ["worker"],
      serves: [],
    });
    let captured = "";
    const installed: Installed = {
      manifest,
      available: true,
      version: "t",
      problem: null,
      adapter: {
        manifest,
        spawn: (spec: RunSpec) => {
          captured = `${spec.prompt}\n${spec.system ?? ""}`;
          return {
            events: (async function* () {
              yield { kind: "text" as const, text: "done" };
              yield { kind: "exit" as const, code: 0 };
            })(),
            sessionId: () => null,
            kill: () => {},
          };
        },
      },
    };
    const policy: HarnessPolicy = {
      trust: "read",
      sandbox: "read-only",
      tools: "read",
      approvals: "never",
      thinking: "low",
      network: false,
      web: false,
      maxToolCalls: 10,
      maxMinutes: 3,
      maxCost: 1,
    };
    const session: Session = {
      id: "s-workspace",
      taskId: t.id,
      harness: manifest.id,
      nativeId: null,
      cwd: t.cwd,
      state: "live",
      lostReason: null,
      createdAt: Date.now(),
      usedAt: Date.now(),
      reads: [],
      readsTracked: true,
    };
    const honest = openAttempt(t, Date.now(), "workspace test");
    const first: Run = {
      id: "r-exec-1", taskId: t.id, harness: manifest.id, sessionId: session.id, purpose: "work", effort: "quick", trust: "read",
      status: "running", outcome: null, initiator: "test", toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      templateRole: "explore", templateVersion: 1, templateHash: "x", promptKind: "bundle", verdict: null, verdictSource: null,
      final: null, startedAt: Date.now(), endedAt: null, attemptId: honest.attemptId,
    };
    db().putRun(first);
    const out = await execute(
      t,
      installed,
      first,
      { runId: first.id, cwd: t.cwd, system: "system", prompt: "USER PROMPT", policy, resume: null, sessionDir: join(home, "sessions") },
      policy,
      session,
    );
    expect(out.refused).toBeNull();
    expect(captured).toContain("## Workspace assignment (validated)");
    expect(captured).toContain(t.goal);
    expect(captured).not.toContain(t.cwd);
    expect(captured).not.toContain(home);

    const alternateManifest={...manifest,id:'alternate-harness'};
    let switched=false;
    const alternate:Installed={...installed,manifest:alternateManifest,adapter:{...installed.adapter,manifest:alternateManifest,spawn(spec){
      switched=true;
      expect(spec.resume).toBeNull();
      expect(spec.hostTools?.names??[]).not.toContain('workspace_read');
      expect(spec.prompt).toContain(t.goal);
      return installed.adapter.spawn(spec);
    }}};
    const switchedAttempt=openAttempt(t,Date.now()+1,'switch harness');
    const swapped={...first,id:'r-swapped',harness:alternateManifest.id,attemptId:switchedAttempt.attemptId,sessionId:'alternate-session'};
    db().putRun(swapped);
    const alternateSession={...session,id:'alternate-session',harness:alternateManifest.id,nativeId:null};
    const afterSwitch=await execute(t,alternate,swapped,{runId:swapped.id,cwd:t.cwd,system:'system',prompt:'USER PROMPT',policy,resume:null,sessionDir:join(home,'alternate')},policy,alternateSession);
    expect(afterSwitch.refused).toBeNull();
    expect(switched).toBe(true);
    expect(workspaceReadsForRun(swapped.id).map(r=>r.digest)).toEqual(workspaceReadsForRun(first.id).map(r=>r.digest));
    revokeRevision({ rootId: t.rootId, domain: "task", ref: "goal", reason: "withdrawn during the run queue" });
    expect(workspaceProblem(t,swapped.id)).toBeTruthy();
    const nextAttempt = openAttempt(t, Date.now() + 1, "workspace test retry");
    const second: Run = { ...first, id: "r-exec-2", attemptId: nextAttempt.attemptId, startedAt: Date.now() };
    db().putRun(second);
    const refused = await execute(
      t,
      installed,
      second,
      { runId: second.id, cwd: t.cwd, system: "system", prompt: "USER PROMPT", policy, resume: null, sessionDir: join(home, "sessions") },
      policy,
      session,
    );
    expect(refused.refused).toContain("workspace unavailable");
    expect(refused.refusedStatus).toBe("blocked");
  });
});

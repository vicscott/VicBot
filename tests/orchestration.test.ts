import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorise } from "./authorisation";
import { createTask } from "../src/engine/create";
import { DISCUSSION_META, loadDiscussion } from "../src/engine/discussion";
import { review, wake } from "../src/engine/loop";
import { createChildren, validatePlan } from "../src/engine/plan";
import { reservedBudget, resetAdmissionState } from "../src/engine/spend";
import { settle } from "../src/engine/settle";
import { answerCard } from "../src/engine/tasks";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { PlanItem, Task, VEvent } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

function scriptedHarness(id = "orchestrator"): { installed: Installed; prompts: string[] } {
  const manifest = parseManifest({
    id,
    name: id,
    protocol: "1.0",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore", "build", "operate"],
    roles: ["worker", "verify"],
    serves: [],
  });
  const prompts: string[] = [];
  const installed: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: (spec) => {
        const full = `${spec.prompt}\n${spec.system ?? ""}`;
        prompts.push(full);
        const verify = /^ROLE: verify$/m.test(full);
        const synthesis = full.includes("## Final synthesis");
        const childPart = full.includes("This is one part of a larger task");
        const write = childPart && !verify && !synthesis && (spec.policy.tools === "edit" || spec.policy.tools === "all");
        const events = async function* (): AsyncGenerator<VEvent> {
          if (write) {
            yield { kind: "tool", id: "write-final", name: "write", input: "final.md", phase: "start" };
            writeFileSync(join(spec.cwd, "final.md"), "FINAL DELIVERABLE\n");
            yield { kind: "tool", id: "write-final", name: "write", input: "final.md", phase: "end", ok: true };
          }
          yield { kind: "session", id: `session-${spec.runId}`, state: "live" };
          const answer = verify
            ? "The integrated answer covers the plan and its required file."
            : synthesis
              ? "**Conclusion:** The two parts were reconciled into one complete deliverable."
              : "Part output recorded.";
          const verdict = { decision: "pass", reason: verify ? "plan completion verified" : synthesis ? "integrated deliverable" : "part complete" };
          yield { kind: "text", text: `${answer}\n<verdict>${JSON.stringify(verdict)}</verdict>` };
          yield { kind: "usage", input: 10, output: 5, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
    available: true,
    version: "t",
    problem: null,
  };
  return { installed, prompts };
}

function discussionHarness(id: string, roles: string[], answer: (prompt: string) => string): Installed {
  const manifest = parseManifest({
    id, name: id, protocol: "1.0", entry: { kind: "stdio", cmd: ["true"] }, probe: [],
    routes: ["explore"], roles, serves: [],
  });
  return {
    manifest,
    available: true,
    version: "t",
    problem: null,
    adapter: {
      manifest,
      spawn: (spec) => {
        const events = async function* (): AsyncGenerator<VEvent> {
          yield { kind: "text", text: answer(`${spec.system ?? ""}\n${spec.prompt}`) };
          yield { kind: "usage", input: 1, output: 1, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
  };
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

afterEach(() => {
  setHarnesses([]);
  resetAdmissionState();
});

function planParent(cwd: string): Task {
  return createTask({
    goal: "Produce final.md from the two research parts",
    route: "build",
    effort: "standard",
    shape: "orchestrated",
    cwd,
    contract: {
      acceptance: [{ id: "review", kind: "judge", rubric: "The final deliverable integrates both parts and final.md is present." }],
      constraints: [],
      artifacts: ["final.md"],
    },
    contractTier: "edited",
  });
}

const plannedParts: PlanItem[] = [
  {
    key: "research",
    goal: "Research the question and record concise findings in the answer.",
    route: "explore",
    effort: "quick",
    dependsOn: [],
    artifacts: [],
  },
  {
    key: "write",
    goal: "Write the integrated answer to final.md.",
    route: "build",
    effort: "quick",
    dependsOn: ["research"],
    artifacts: ["final.md"],
  },
];

test("a chair plan must assign every required root deliverable to a writable part", () => {
  const parent = planParent(mkdtempSync(join(tmpdir(), "vicbot-plan-coverage-")));
  expect(validatePlan(plannedParts, parent)).toBeNull();

  const noArtifact = plannedParts.map((part) => ({ ...part, artifacts: [] }));
  expect(validatePlan(noArtifact, parent)).toContain("final.md");

  const readOnly = plannedParts.map((part) =>
    part.key === "write" ? { ...part, route: "explore" as const } : part,
  );
  expect(validatePlan(readOnly, parent)).toContain("final.md");

  expect(createChildren(parent, noArtifact)).toContain("required deliverable");
  expect(db().children(parent.id)).toHaveLength(0);
});

test("an orchestrated task synthesizes completed parts once before review instead of accepting raw part text", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-orchestrate-"));
  const parent = planParent(cwd);
  const { installed, prompts } = scriptedHarness();
  setHarnesses([installed]);
  expect(createChildren(parent, plannedParts)).toBeNull();
  const child = db().children(parent.id).find((part) => part.planKey === "0:research")!;
  const writer = db().children(parent.id).find((part) => part.planKey === "0:write")!;

  await wake(child.id, db().claimInbox(child.id));
  expect(db().task(child.id)!.status).toBe("done");
  await wake(parent.id, db().claimInbox(parent.id));
  expect(db().task(parent.id)!.status).toBe("waiting_child");

  await wake(writer.id, db().claimInbox(writer.id));
  expect(db().task(writer.id)!.status).toBe("done");
  expect(existsSync(join(cwd, "final.md"))).toBe(true);
  await wake(parent.id, db().claimInbox(parent.id));
  expect(db().task(parent.id)!.status).toBe("queued");
  expect(db().task(parent.id)!.statusReason).toContain("synthesizing");
  expect(db().inbox(parent.id).filter((event) => event.kind === "start")).toHaveLength(1);

  await wake(parent.id, db().claimInbox(parent.id));
  const done = db().task(parent.id)!;
  expect(done.status).toBe("done");
  expect(done.result).toContain("reconciled into one complete deliverable");
  expect(done.result).not.toContain("Part output recorded.");
  const synthesisPrompt = prompts.find((prompt) => prompt.includes("## Final synthesis"))!;
  expect(synthesisPrompt).toContain("Research the question");
  expect(synthesisPrompt).toContain("Part output recorded.");
  const reviewPrompt = prompts.find((prompt) => /^ROLE: verify$/m.test(prompt))!;
  expect(reviewPrompt).toContain("## Planned-part completion");
  expect(reviewPrompt).toContain("Required files: final.md");
  expect(db().runs(parent.id).map((run) => run.purpose)).toEqual(["work", "verify"]);
});

test('a team synthesis unwraps its delivery even if the request had no output constraint at planning time',async()=>{
  const {beginRequestEvidence,recordRequestNeeds}=await import('../src/continuity/request-evidence');
  const parent=createTask({goal:'Summarize the count.',route:'explore',effort:'standard',shape:'orchestrated',
    cwd:mkdtempSync(join(tmpdir(),'vicbot-synthesis-envelope-')),
    contract:{acceptance:[{id:'review',kind:'judge',rubric:'Check the count.'}],constraints:[],artifacts:[]},contractTier:'edited'});
  const evidence=beginRequestEvidence(parent,{purpose:'plan',requestText:parent.goal});
  recordRequestNeeds(parent,evidence.key,{output:null});
  const pass='<verdict>{"decision":"pass","reason":"checked"}</verdict>';
  setHarnesses([discussionHarness('synthesizer',['worker','verify'],prompt=>/^ROLE: verify$/m.test(prompt)?pass:
    `<delivery>There are seventeen records in total.</delivery>\n${pass}`)]);
  expect(createChildren(parent,[plannedParts[0]!])).toBeNull();
  const child=db().children(parent.id)[0]!;
  settle(child.id,'done','recorded',{result:'Seventeen records.'});
  await wake(parent.id,db().claimInbox(parent.id));
  const root=db().task(parent.id)!;
  db().patchTask(parent.id,{meta:{...root.meta,teamExchanges:'[]'}});
  await wake(parent.id,db().claimInbox(parent.id));
  expect(db().task(parent.id)?.result).toBe('There are seventeen records in total.');
});

for (const response of ['attest', 'missing', 'reject'] as const) {
  test(`a synthesis verdict retry checks the original draft once without writing a replacement (${response})`, async () => {
    const parent = createTask({
      goal: 'Summarize the result after correction.', route: 'explore', effort: 'standard', shape: 'orchestrated',
      cwd: mkdtempSync(join(tmpdir(), 'vicbot-synthesis-verdict-')),
      contract: {acceptance: [{id:'review',kind:'judge',rubric:'Check the corrected result.'}],constraints:[],artifacts:[]},
      contractTier: 'edited',
    });
    const draft = `${'Recorded observation for reconciliation. '.repeat(36)}The corrected result is 17, after removing three duplicate records.`;
    const prompts: string[] = [];
    const reviews: string[] = [];
    const pass = '<verdict>{"decision":"pass","reason":"checked"}</verdict>';
    setHarnesses([discussionHarness('synthesizer', ['worker','verify'], prompt => {
      if (/^ROLE: verify$/m.test(prompt)) {
        reviews.push(prompt);
        return pass;
      }
      prompts.push(prompt);
      if (prompts.length === 1) return draft;
      if (response === 'reject') return '<verdict>{"decision":"fail","reason":"draft rejected"}</verdict>';
      return response === 'attest'
        ? '<verdict>{"decision":"pass","reason":"checked","communication":{"to":["missing-recipient"],"kind":"notice","body":"unexpected"}}</verdict>'
        : 'Another unverified draft.';
    })]);
    expect(createChildren(parent,[plannedParts[0]!])).toBeNull();
    const child = db().children(parent.id)[0]!;
    settle(child.id,'done','recorded',{result:'20 gross, 3 duplicates.'});
    await wake(parent.id,db().claimInbox(parent.id));
    await wake(parent.id,db().claimInbox(parent.id));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('## Final synthesis');
    expect(prompts[1]).not.toContain('Produce the final integrated deliverable');
    expect(prompts[1]).not.toContain('Merge the completed parts');
    expect(prompts[1]).toContain('Do not redo the work');
    expect(prompts[1]).toContain(draft);
    const final = db().task(parent.id)!;
    if (response === 'attest') {
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toContain(draft);
      expect(final.status).toBe('done');
      expect(final.result).toContain(draft);
    } else {
      expect(final.status).not.toBe('done');
      expect(reviews).toHaveLength(0);
    }
  });
}

test("a structured plan's reviewer must be outside the entire cast", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-plan-review-"));
  const parent = planParent(cwd);
  const synthesis = scriptedHarness("synthesis");
  const participant = scriptedHarness("participant");
  const reviewer = scriptedHarness("independent");
  setHarnesses([participant.installed]);
  expect(createChildren(parent, plannedParts)).toBeNull();
  const part = db().children(parent.id).find((child) => child.planKey === "0:research")!;
  await wake(part.id, db().claimInbox(part.id));
  const current = db().patchTask(parent.id, { harness: "synthesis", status: "verifying", meta: { ...parent.meta, strictPlanReview: "1" } })!;
  const check = { id: "review", kind: "judge" as const, rubric: "Review the integrated result." };
  setHarnesses([synthesis.installed, participant.installed]);
  // A review runs under an authorisation, as it does in the turn that asked for it.
  const attempt = authorise(current);
  expect(await review(current, check, "Integrated result.", attempt)).toMatchObject({ ok: false, blocked: true });
  expect(db().runs(parent.id)).toHaveLength(0);
  setHarnesses([synthesis.installed, participant.installed, reviewer.installed]);
  expect(await review(current, check, "Integrated result.", attempt)).toMatchObject({ ok: true });
  expect(db().runs(parent.id).at(-1)?.harness).toBe("independent");
});

test("a real chair plan runs addressed rounds, restores reservations, synthesizes claims and sends an outside reviewer", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-discussion-e2e-"));
  const users = (key: string, harness: string, covers: string[]) => ({ key, role: key, brief: `${key} the evidence`, covers, harness });
  const verdict = (fields: object, text = "") => `${text}\n<verdict>${JSON.stringify({ decision: "pass", reason: "checked", ...fields })}</verdict>`;
  const worker = discussionHarness("analyst", ["worker"], (prompt) => {
    if (prompt.includes("## Final synthesis")) return verdict({}, "The baseline is supported by two measurements [c1].");
    if (prompt.includes("File exactly one discussionMessage")) return verdict({ discussionMessage: { act: "question", to: "challenge", text: "Which checks support the baseline?" } });
    return verdict({}, "Two measurements support the baseline.");
  });
  const chair = discussionHarness("chair-engine", ["chair", "worker"], (prompt) => {
    if (prompt.includes("## Final synthesis")) return verdict({}, "The baseline is supported by two measurements [c1].");
    if (prompt.includes('File exactly one discussionMessage')) return verdict({ discussionMessage: { act: "claim", text: "Two measurements independently support the baseline." } });
    if (prompt.includes("Judge the completed discussion round")) return verdict({ roundSummary: { summary: "Both measurements were checked." } });
    return verdict({
      plan: [{ key: "evidence", goal: "Gather baseline evidence", route: "explore", effort: "quick" }],
      cast: { participants: [users("challenge", "chair-engine", ["review"]), users("analyse", "analyst", [])] },
    });
  });
  let reviewed = false;
  const outside = discussionHarness("outside", ["verify"], (prompt) => {
    reviewed = prompt.includes("## Numbered claims") && prompt.includes("[c1]") && prompt.includes("The baseline is supported");
    return verdict({});
  });
  setHarnesses([worker, chair, outside]);
  const parent = createTask({ goal: "Verify the baseline", route: "explore", effort: "standard", shape: "orchestrated", cwd });
  db().enqueue(parent.id, "start", {});
  const drain = async (id: string) => {
    const events = db().claimInbox(id);
    if (!events.length) return;
    await wake(id, events);
    db().finishInbox(events.map((event) => event.id));
  };
  await drain(parent.id);
  await drain(db().children(parent.id)[0]!.id);
  await drain(parent.id);
  const first = db().children(parent.id).filter((child) => child.meta.discussionRound === "1");
  expect(first).toHaveLength(2);
  resetAdmissionState();
  for (const child of first) await drain(child.id);
  await drain(parent.id);
  await drain(parent.id);
  await drain(parent.id);
  const second = db().children(parent.id).filter((child) => child.meta.discussionRound === "2");
  expect(second).toHaveLength(2);
  for (const child of second) await drain(child.id);
  await drain(parent.id);
  await drain(parent.id);
  await drain(parent.id);
  await drain(parent.id);
  expect(loadDiscussion(parent.id)?.status).toBe("settled");
  expect(loadDiscussion(parent.id)?.claims).toHaveLength(4);
  expect(loadDiscussion(parent.id)?.claims.some((claim) => claim.to === "challenge")).toBe(true);
  expect(db().task(parent.id)).toMatchObject({ status: "done", result: "The baseline is supported by two measurements [c1]." });
  expect(db().runs(parent.id).at(-1)?.harness).toBe("outside");
  expect(reviewed).toBe(true);
  // The main Talk's plan, round reviews and synthesis are Host-managed: the chair-role harness is
  // used as the planning adapter, but no run under this Talk carries the Chair identity or template.
  expect(db().runs(parent.id).some((run) => run.purpose === "chair")).toBe(false);
  expect(db().runs(parent.id).filter((run) => run.templateRole === "plan").length).toBeGreaterThanOrEqual(2);
});

test("a discussion round reserves the entire batch or waits, and a blocking objection stops synthesis", async () => {
  const objection = discussionHarness("critic", ["worker"], () =>
    '<verdict>{"decision":"pass","reason":"checked","discussionMessage":{"act":"objection","text":"The route conflicts with the agreed constraint.","blocking":true}}</verdict>');
  const evidence = discussionHarness("evidence", ["worker"], () => { throw new Error("cancelled participant started"); });
  setHarnesses([objection, evidence]);
  const parent = createTask({
    goal: "Plan the choice with a structured discussion",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    meta: { [DISCUSSION_META.required]: "1" },
  });
  const plan: PlanItem[] = [{ key: "facts", goal: "Collect the facts", route: "explore", effort: "quick", dependsOn: [], artifacts: [] }];
  expect(createChildren(parent, plan)).toContain("requires a structured discussion cast");
  const participant = (key: string, role: string) => ({
    key,
    role,
    harness: key,
    brief: { goal: role, done_when: "recorded", constraints: [], artifacts: [], tried: [], open_questions: [] },
    covers: [],
  });
  const cast = { participants: [participant("critic", "Test the constraint"), participant("evidence", "Check the facts")] };
  expect(createChildren(parent, plan, cast)).toBeNull();
  settle(db().children(parent.id)[0]!.id, "done", "facts recorded", { result: "The constraints and two options." });
  db().patchTask(parent.id, { budget: { toolCalls: 40, minutes: 15, cost: 3 } });
  const checked = db().claimInbox(parent.id);
  await wake(parent.id, checked);
  db().finishInbox(checked.map(({ id }) => id));
  expect(db().task(parent.id)?.status).toBe("blocked");
  expect(db().children(parent.id)).toHaveLength(1);
  expect(reservedBudget(parent.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });

  const card = db().cards({ taskId: parent.id, open: true }).find(({ kind }) => kind === "budget")!;
  answerCard(card.id, "extend", null, { device: "test", scope: "full" });
  await wake(parent.id, db().claimInbox(parent.id));
  const participants = db().children(parent.id).filter((child) => child.meta.discussionParticipant);
  expect(participants).toHaveLength(2);
  const critic = participants.find((child) => child.designated === "critic")!;
  await wake(critic.id, db().claimInbox(critic.id));
  expect(loadDiscussion(parent.id)?.status).toBe("blocking");
  expect(db().task(parent.id)).toMatchObject({ status: "blocked", result: expect.stringContaining("conflicts with the agreed constraint") });
  expect(db().task(participants.find((child) => child.id !== critic.id)!.id)?.status).toBe("cancelled");
  expect(reservedBudget(parent.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
});

test("a completed plan with a missing promised file blocks before synthesis", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-plan-missing-"));
  const parent = planParent(cwd);
  const parts: PlanItem[] = [
    { key: "write", goal: "Write the final deliverable to final.md.", route: "build", effort: "quick", dependsOn: [], artifacts: ["final.md"] },
  ];
  expect(createChildren(parent, parts)).toBeNull();
  const writer = db().children(parent.id).find((part) => part.planKey === "0:write")!;

  settle(writer.id, "done", "part finished without its file", { result: "I forgot to write it." });
  await wake(parent.id, db().claimInbox(parent.id));

  const blocked = db().task(parent.id)!;
  expect(blocked.status).toBe("blocked");
  expect(blocked.statusReason).toContain("final.md");
  expect(blocked.statusReason).toContain("missing or empty");
  expect(db().runs(parent.id)).toHaveLength(0);
  expect(db().checks(parent.id).at(-1)).toMatchObject({ checkId: "plan-deliverables", ok: false });
  expect(db().cards({ taskId: parent.id, open: true }).some((card) => card.kind === "blocked")).toBe(true);
});

test("a blocked part exposes partial results while unrelated ready parts keep going", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-plan-partial-"));
  const parent = createTask({
    goal: "Compare two options",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
  const parts: PlanItem[] = [
    { key: "a", goal: "Gather option A", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "b", goal: "Gather option B", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "check-a", goal: "Check option A", route: "explore", effort: "quick", dependsOn: ["a"], artifacts: [] },
    { key: "check-b", goal: "Check option B", route: "explore", effort: "quick", dependsOn: ["b"], artifacts: [] },
  ];
  expect(createChildren(parent, parts)).toBeNull();
  const children = new Map(db().children(parent.id).map((part) => [part.planKey, part]));
  const a = children.get("0:a");
  const b = children.get("0:b");
  settle(a!.id, "done", "A complete", { result: "Option A findings." });
  settle(b!.id, "blocked", "needs a password", { result: null });

  await wake(parent.id, db().claimInbox(parent.id));

  const waiting = db().task(parent.id)!;
  expect(waiting.status).toBe("waiting_child");
  expect(waiting.statusReason).toContain("1/4 part(s) done");
  expect(waiting.statusReason).toContain("part b blocked");
  expect(waiting.result).toContain("Partial result");
  expect(waiting.result).toContain("Option A findings.");
  expect(waiting.result).toContain("needs a password");
  const independent = db().inbox(children.get("0:check-a")!.id);
  expect(independent).toHaveLength(1);
  expect(JSON.stringify(independent[0]?.payload)).toContain("Option A findings.");
  expect(db().inbox(children.get("0:check-b")!.id)).toHaveLength(0);
  expect(db().runs(parent.id)).toHaveLength(0);
});

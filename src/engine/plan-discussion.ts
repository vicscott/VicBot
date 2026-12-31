import { claimsForAnswer } from "../citations";
import { BOUNDS } from "../config";
import { available } from "../harness/registry";
import { db } from "../store";
import { FINAL, type Budget, type DiscussionCast, type DiscussionState, type Run, type Task, type Verdict } from "../types";
import { kick } from "../wake/kick";
import { createTask } from "./create";
import { ensureBranchChair } from "../workspace/binding";
import {
  DISCUSSION_META,
  appendDiscussionClaim,
  closeDiscussionRound,
  createDiscussion,
  endDiscussion,
  loadDiscussion,
  recordDiscussionTransition,
  renderDiscussionRecord,
  renderParticipantContext,
  renewDiscussion,
  validateDiscussionCast,
} from "./discussion";
import { briefText } from "./handoff";
import { openCard } from "./host";
import { killRun } from "./live";
import { settle } from "./settle";
import { admitRound, cancelReservedAdmission, claimReservedAdmission, hasReservedAdmission, type Admission, type RoundAdmission } from "./spend";

export const DISCUSSION_ROUND_REVIEW = "discussionRoundReview";
export const REVIEW_HEADROOM: Budget = { toolCalls: 5, minutes: 1, cost: BOUNDS.quick.cost };
export function planReviewHeadroom(task: Task): Budget {
  const checks = task.contract.acceptance;
  const runs = Math.max(1, checks.filter((check) => check.kind === "judge").length) +
    checks.filter((check) => check.kind === "support").length;
  return { toolCalls: runs * REVIEW_HEADROOM.toolCalls, minutes: runs * REVIEW_HEADROOM.minutes, cost: runs * REVIEW_HEADROOM.cost };
}

export function discussionClosingHeadroom(task: Task): Budget {
  const review = planReviewHeadroom(task);
  return {
    toolCalls: BOUNDS.quick.toolCalls + review.toolCalls,
    minutes: BOUNDS.quick.minutes + review.minutes,
    cost: BOUNDS.quick.cost + review.cost,
  };
}

function castOptions(parent: Task) {
  const catalog = available().filter(({ manifest }) => manifest.roles.includes("worker") && manifest.routes.includes("explore"));
  const previousWorker = db().runs(parent.id).filter((run) => ["work", "continue", "rework"].includes(run.purpose)).at(-1);
  return {
    requiredCovers: parent.contract.acceptance.map((check) => check.id),
    harnesses: catalog.map(({ manifest }) => manifest.id),
    workerHarness: previousWorker?.harness ?? null,
  };
}

export function discussionHarnessContext(): string {
  const catalog = available();
  const participants = catalog.filter(({ manifest }) => manifest.roles.includes("worker") && manifest.routes.includes("explore")).map(({ manifest }) => manifest.id);
  const reviewers = catalog.filter(({ manifest }) => manifest.roles.includes("verify")).map(({ manifest }) => `${manifest.id} (${manifest.routes.join(", ")})`);
  return [
    `Available read-only discussion harnesses: ${participants.join(", ") || "none"}.`,
    `Available final review harnesses by route: ${reviewers.join(", ") || "none"}.`,
    "Where possible leave an eligible verify harness outside the cast, planning and execution.",
  ].join("\n");
}

export function planDiscussion(task: Task): DiscussionState | null {
  const id = task.meta[DISCUSSION_META.id];
  return id ? loadDiscussion(task.id, id) : null;
}

export function preparePlanDiscussion(parent: Task, cast: DiscussionCast | undefined): { state: DiscussionState | null; error?: string } {
  const previous = planDiscussion(parent);
  if (!cast && !previous && parent.meta[DISCUSSION_META.required] !== "1") return { state: null };
  if (!cast) return { state: null, error: "this plan requires a structured discussion cast" };
  const opts = castOptions(parent);
  const validation = validateDiscussionCast(cast, opts);
  if (!validation.ok) return { state: null, error: validation.errors.join("; ") };
  return {
    state: createDiscussion(parent.id, validation.cast, {
      id: `${parent.id}-plan-${parent.renewals}`,
      question: validation.cast.question ?? parent.goal,
    }),
  };
}

export function startPlanDiscussion(parent: Task, state: DiscussionState): void {
  const store = db();
  const previous = planDiscussion(parent);
  if (previous?.id === state.id) return;
  if (previous?.status === "running") {
    recordDiscussionTransition(parent.id, null, previous, endDiscussion(previous, "blocking", "the plan was replaced before this discussion finished"));
  }
  recordDiscussionTransition(parent.id, null, null, state);
  store.patchTask(parent.id, { meta: { ...parent.meta, [DISCUSSION_META.id]: state.id, strictPlanReview: "1" } });
}

function participantsForRound(parent: Task, state: DiscussionState): Task[] {
  return db().children(parent.id).filter((child) =>
    child.meta[DISCUSSION_META.id] === state.id && child.meta[DISCUSSION_META.round] === String(state.round),
  );
}

function roundBatch(state: DiscussionState): string {
  return `discussion:${state.id}:${state.round}`;
}

export function takeDiscussionAdmission(task: Task): Admission | null {
  const store = db();
  const parent = task.meta[DISCUSSION_META.participant] && task.parentId ? store.task(task.parentId) : task;
  const state = parent && planDiscussion(parent);
  if (!parent || state?.status !== "running") return null;
  const batchId = roundBatch(state);
  const existing = claimReservedAdmission(task.id, batchId);
  if (existing) return existing;
  const pending = participantsForRound(parent, state).filter((child) => child.status === "queued");
  const restored = reserveDiscussionRound(parent, state, pending);
  return restored.ok ? claimReservedAdmission(task.id, batchId) : null;
}

function reserveDiscussionRound(parent: Task, state: DiscussionState, children: Task[]): RoundAdmission {
  const batchId = roundBatch(state);
  const owners = [...children.map(({ id }) => id), parent.id].filter((owner) => !hasReservedAdmission(owner, batchId));
  return admitRound(db().task(parent.rootId) ?? parent, owners.map((owner) => ({ owner, effort: "quick" })), {
    holdBack: discussionClosingHeadroom(parent),
    batchId,
  });
}

export function planWorkHeadroom(task: Task): Budget | undefined {
  if (!task.planKey || !task.parentId || task.meta[DISCUSSION_META.participant]) return;
  const parent = db().task(task.parentId);
  const state = parent && planDiscussion(parent);
  if (state && state.status === "running") {
    const runs = state.cast.length + 1;
    const closing = discussionClosingHeadroom(parent);
    return {
      toolCalls: closing.toolCalls + runs * BOUNDS.quick.toolCalls,
      minutes: closing.minutes + runs * BOUNDS.quick.minutes,
      cost: closing.cost + runs * BOUNDS.quick.cost,
    };
  }
  // Each ordinary plan worker admits against the same root pool. Hold one quick run for the final
  // synthesis plus the existing per-check review allowance before any worker can claim that pool.
  const review = planReviewHeadroom(parent ?? task);
  return {
    toolCalls: BOUNDS.quick.toolCalls + review.toolCalls,
    minutes: BOUNDS.quick.minutes + review.minutes,
    cost: BOUNDS.quick.cost + review.cost,
  };
}

function discussionPartial(state: DiscussionState, parts: Task[]): string {
  const results = parts.filter((part) => part.result?.trim()).map((part) => `## ${part.title}\n${part.result!.slice(0, 1800)}`);
  return [...results, renderDiscussionRecord(state)].join("\n\n");
}

function blockDiscussion(parent: Task, state: DiscussionState, parts: Task[]): void {
  const store = db();
  for (const child of participantsForRound(parent, state)) {
    if (FINAL.includes(child.status)) continue;
    killRun(child.id);
    settle(child.id, "cancelled", "the discussion stopped");
  }
  cancelReservedAdmission(parent.id, roundBatch(state));
  const why = state.ending?.reason ?? "the discussion could not be completed";
  const result = discussionPartial(state, parts);
  const meta = { ...parent.meta };
  delete meta[DISCUSSION_ROUND_REVIEW];
  settle(parent.id, "blocked", `${state.status}: ${why}`, { result, meta });
  if (store.notes(parent.id, "queued").length) store.event(parent.id, null, { kind: "notice", text: "Pending requirements remain in the conversation." });
  openCard({
    taskId: parent.id,
    kind: "blocked",
    title: "Discussion needs a decision",
    body: why,
    options: [{ id: "close", label: "Close it" }],
    allowText: false,
  });
}

function stopDiscussion(parent: Task, state: DiscussionState, parts: Task[], reason: string, ending: "budget" | "blocking"): void {
  const stopped = endDiscussion(state, ending, reason);
  recordDiscussionTransition(parent.id, null, state, stopped);
  blockDiscussion(parent, stopped, parts);
}

export function advancePlanDiscussion(parent: Task, state: DiscussionState, parts: Task[]): boolean {
  const store = db();
  if (state.status === "settled") return false;
  if (state.status !== "running") {
    blockDiscussion(parent, state, parts);
    return true;
  }
  const children = participantsForRound(parent, state);
  if (children.length) {
    const unsuccessful = children.find((child) => child.status !== "done" && FINAL.includes(child.status));
    if (unsuccessful) {
      stopDiscussion(parent, state, parts, `${unsuccessful.title}: ${unsuccessful.statusReason ?? unsuccessful.status}`, "blocking");
    } else if (children.every((child) => child.status === "done")) {
      const meta = { ...parent.meta, [DISCUSSION_ROUND_REVIEW]: String(state.round) };
      store.tx(() => {
        store.transition(parent.id, ["waiting_child"], "queued", { meta }, `chair reviewing discussion round ${state.round}`);
        // A management request, not a Chair: the binding decides whether the Host or a branch Chair
        // reads the round. The dedupe key is kept for rows queued by an older release.
        store.enqueue(parent.id, "start", { plan: true }, `discussion-chair:${state.id}:${state.round}`);
      });
      kick();
    }
    return true;
  }

  const fullRound = {
    minutes: (state.cast.length + 1) * BOUNDS.quick.minutes,
    cost: (state.cast.length + 1) * BOUNDS.quick.cost,
  };
  if ((state.budget.minutes !== undefined && state.used.minutes + fullRound.minutes > state.budget.minutes) ||
      (state.budget.cost !== undefined && state.used.cost + fullRound.cost > state.budget.cost)) {
    stopDiscussion(parent, state, parts, `the discussion cannot fund round ${state.round}`, "budget");
    return true;
  }
  let reservation: RoundAdmission | undefined;
  try {
    store.tx(() => {
      const created = state.cast.map((participant) => createTask({
        parent,
        goal: `${participant.role}\n${briefText(participant.brief)}`,
        title: `Discussion ${state.round} · ${participant.key}`,
        route: "explore",
        trust: "read",
        ceiling: "read",
        effort: "quick",
        cwd: parent.cwd,
        snapshot: false,
        designated: participant.harness,
        web: parent.web,
        planKey: `discussion:${parent.renewals}:${state.round}:${participant.key}`,
        contract: { acceptance: [], constraints: parent.contract.constraints, artifacts: [] },
        meta: {
          browser: "0",
          [DISCUSSION_META.id]: state.id,
          [DISCUSSION_META.round]: String(state.round),
          [DISCUSSION_META.participant]: participant.key,
        },
      }));
      for (const child of created) ensureBranchChair(child.id, parent.rootId || parent.id);
      reservation = reserveDiscussionRound(parent, state, created);
      if (!reservation.ok) throw new Error(reservation.detail);
      for (const child of created) store.enqueue(child.id, "start", {}, `discussion-part:${child.id}`);
      store.patchTask(parent.id, { statusReason: `discussion round ${state.round} of ${state.maxRounds}` });
    });
  } catch (error) {
    reservation?.release();
    if (reservation?.ok === false) {
      const rootBudget = reservation.reason === "task-budget";
      const why = reservation.detail;
      settle(parent.id, "blocked", why, { result: discussionPartial(state, parts) });
      openCard({
        taskId: parent.id,
        kind: rootBudget ? "budget" : "blocked",
        title: `Discussion round ${state.round} needs budget`,
        body: why,
        options: rootBudget
          ? [{ id: "extend", label: "Extend and continue" }, { id: "stop", label: "Leave it" }]
          : [{ id: "retry", label: "Try again" }, { id: "close", label: "Close it" }],
        allowText: false,
        data: { retryDiscussionRound: "1" },
      });
      return true;
    }
    throw error;
  }
  kick();
  return true;
}

export function discussionParticipantContext(task: Task): string | undefined {
  const participant = task.meta[DISCUSSION_META.participant];
  if (!task.parentId || !participant) return;
  const store = db();
  const parent = store.task(task.parentId);
  const state = parent && loadDiscussion(parent.id, task.meta[DISCUSSION_META.id]);
  if (!state) return;
  const original = store.children(parent.id).filter((part) => part.planKey?.startsWith(`${parent.renewals}:`));
  return [
    renderParticipantContext(state, participant),
    `Available addresses: ${state.cast.filter((member) => member.key !== participant).map((member) => member.key).join(", ")}. Omit to to address the chair.`,
    `Checks assigned to you: ${state.cast.find((member) => member.key === participant)?.covers.join(", ") || "none"}.`,
    "File exactly one discussionMessage in a pass verdict. Use act claim, question, answer, objection or position. For answers, give replyTo with the question or objection ID. For a safety or constraint stop, use an objection with blocking: true. If there is no new evidence, repeat your prior message verbatim so the chair can detect convergence.",
    'Example: <verdict>{"decision":"pass","reason":"reviewed","discussionMessage":{"act":"question","to":"analyst","text":"What evidence supports this?"}}</verdict>',
    ...original.map((part) => `## Work part ${part.title}\n${(part.result ?? "").slice(0, 900)}`),
  ].join("\n\n");
}

export function acceptDiscussionMessage(task: Task, run: Run, verdict: Verdict): void {
  const store = db();
  const participant = task.meta[DISCUSSION_META.participant]!;
  const parent = task.parentId && store.task(task.parentId);
  const state = parent && planDiscussion(parent);
  const round = Number(task.meta[DISCUSSION_META.round]);
  if (!state || parent.status !== "waiting_child" || state.id !== task.meta[DISCUSSION_META.id] || state.status !== "running") {
    settle(task.id, "cancelled", "the discussion is no longer active");
    return;
  }
  if (verdict.decision !== "pass" || !verdict.discussionMessage) {
    settle(task.id, "failed", `the participant did not submit a discussion message: ${verdict.reason}`);
    return;
  }
  const existing = state.claims.find((claim) => claim.round === round && claim.from === participant);
  if (existing) {
    settle(task.id, "done", `recorded [${existing.id}]`, { result: existing.text });
    return;
  }
  const next = appendDiscussionClaim(state, verdict.discussionMessage, { from: participant, round });
  if (!next.ok || !next.claim) {
    settle(task.id, "failed", next.ok ? "no claim was produced" : next.error);
    return;
  }
  store.tx(() => {
    recordDiscussionTransition(parent.id, run.id, state, next.state);
    settle(task.id, "done", `recorded [${next.claim!.id}]`, { result: next.claim!.text });
    if (next.state.status === "blocking") {
      const parts = store.children(parent.id).filter((part) => part.planKey?.startsWith(`${parent.renewals}:`));
      blockDiscussion(parent, next.state, parts);
    }
  });
}

export function concludeDiscussionRound(parent: Task, run: Run, verdict: Verdict): void {
  const store = db();
  const state = planDiscussion(parent);
  if (!state || state.status !== "running") return;
  const parts = store.children(parent.id).filter((part) => part.planKey?.startsWith(`${parent.renewals}:`));
  if (verdict.decision !== "pass" || !verdict.roundSummary) {
    stopDiscussion(parent, state, parts, `the chair did not produce a valid round summary: ${verdict.reason}`, "blocking");
    return;
  }
  const runs = [run, ...participantsForRound(parent, state).flatMap((child) => store.runs(child.id))];
  const minutes = runs.reduce((sum, item) => sum + Math.max(0, (item.endedAt ?? item.startedAt) - item.startedAt) / 60000, 0);
  const cost = runs.reduce((sum, item) => sum + item.usage.cost, 0);
  const closed = closeDiscussionRound(state, { ...verdict.roundSummary, minutes, cost });
  if (!closed.ok) {
    stopDiscussion(parent, state, parts, `invalid round summary: ${closed.error}`, "blocking");
    return;
  }
  let next = closed.state;
  store.tx(() => {
    recordDiscussionTransition(parent.id, run.id, state, next);
    if (next.status === "deadlock" && verdict.cast && next.round < next.maxRounds) {
      const renewal = renewDiscussion(next, verdict.cast.participants, verdict.reason, castOptions(parent));
      if (renewal.ok) {
        recordDiscussionTransition(parent.id, run.id, next, renewal.state);
        next = renewal.state;
      } else store.event(parent.id, run.id, { kind: "notice", text: `The cast renewal was refused: ${renewal.error}` });
    }
    const meta = { ...parent.meta };
    delete meta[DISCUSSION_ROUND_REVIEW];
    store.transition(parent.id, ["working"], "waiting_child", { meta }, `discussion round ${state.round} recorded`);
    store.enqueue(parent.id, "child", {}, `discussion-boundary:${state.id}:${state.round}`);
  });
  kick();
}

export function stopPlanDiscussion(parent: Task, reason: string): void {
  const state = planDiscussion(parent);
  if (state?.status !== "running") return;
  const parts = db().children(parent.id).filter((part) => part.planKey?.startsWith(`${parent.renewals}:`));
  stopDiscussion(parent, state, parts, reason, "blocking");
}

export function discussionTraceError(task: Task, answer: string): string | null {
  const state = planDiscussion(task);
  if (!state) return null;
  if (state.status !== "settled") return "the discussion has no settled round record";
  const ids = new Set(state.claims.filter((claim) => claim.act !== "question").map((claim) => claim.id));
  const matches = [...answer.matchAll(/\[(c\d+)\]/g)].map((match) => match[1]!);
  const unknown = matches.find((id) => !ids.has(id));
  if (unknown) return `discussion reference [${unknown}] is not a recorded finding or objection`;
  if (!matches.length) return "the synthesis needs numbered discussion references such as [c1]";
  const prose = claimsForAnswer(answer, task.id);
  const unsupported = prose.claims.find((claim) => !/\[c\d+\]/.test(claim.text));
  if (unsupported) return `a synthesis statement is missing its discussion reference: ${unsupported.text.slice(0, 200)}`;
  const omitted = state.ending?.unresolvedObjections.find((id) => !matches.includes(id));
  return omitted ? `the synthesis must address the unresolved objection [${omitted}]` : null;
}

import { db } from "../store";
import {
  DISCUSSION_ACTS,
  type Brief,
  type DiscussionAct,
  type DiscussionBudget,
  type DiscussionCast,
  type DiscussionClaim,
  type DiscussionEndingRecord,
  type DiscussionMessageInput,
  type DiscussionParticipant,
  type DiscussionRoundRecord,
  type DiscussionRoundSummaryInput,
  type DiscussionState,
  type DiscussionSwap,
  type Route,
  type StoredEvent,
  type VEvent,
} from "../types";

export const DISCUSSION_LIMITS = {
  minParticipants: 2,
  maxParticipants: 4,
  maxParsedParticipants: 12,
  defaultRounds: 3,
  maxRounds: 3,
  maxRenewals: 2,
  maxClaimChars: 800,
  maxCites: 20,
  maxQuestionsPerRound: 12,
  pairMessagesPerRound: 2,
  maxBriefChars: 1500,
  maxQuestionChars: 1_000,
  maxSummaryChars: 1_600,
  maxRoleChars: 120,
  maxKeyChars: 24,
  maxHarnessChars: 64,
  maxReasonChars: 600,
} as const;

/** Task metadata names used by the scheduler that runs a cast member. */
export const DISCUSSION_META = {
  id: "discussionId",
  round: "discussionRound",
  participant: "discussionParticipant",
  /** A trusted request that the chair must supply an explicit cast before planning. */
  required: "discussionRequired",
} as const;

const trim = (v: unknown, max: number): string => (typeof v === "string" ? v.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, max) : "");

const strings = (v: unknown, maxItems: number, each: number): string[] => {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => trim(x, each)).filter(Boolean))].slice(0, maxItems);
};

function normalizeBrief(raw: unknown): Brief {
  if (typeof raw === "string") {
    return { goal: trim(raw, 600), done_when: "", constraints: [], artifacts: [], tried: [], open_questions: [] };
  }
  const b = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const brief: Brief = {
    goal: trim(b.goal, 600),
    done_when: trim(b.done_when, 400),
    constraints: strings(b.constraints, 10, 200),
    artifacts: strings(b.artifacts, 10, 200),
    tried: strings(b.tried, 10, 200),
    open_questions: strings(b.open_questions, 10, 200),
  };
  if (b.browser === true) brief.browser = true;
  while (JSON.stringify(brief).length > DISCUSSION_LIMITS.maxBriefChars) {
    const longest = (["tried", "open_questions", "constraints", "artifacts"] as const).find((key) => brief[key].length);
    if (!longest) {
      brief.goal = brief.goal.slice(0, Math.max(100, brief.goal.length - 200));
      brief.done_when = brief.done_when.slice(0, 200);
      break;
    }
    brief[longest].pop();
  }
  return brief;
}

function normalizeBudget(raw: unknown): DiscussionBudget | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const b = raw as Record<string, unknown>;
  const minutes = typeof b.minutes === "number" && Number.isFinite(b.minutes) && b.minutes > 0 ? Math.min(Math.floor(b.minutes), 24 * 60) : undefined;
  const cost = typeof b.cost === "number" && Number.isFinite(b.cost) && b.cost > 0 ? Math.min(b.cost, 1_000) : undefined;
  return minutes === undefined && cost === undefined ? undefined : { ...(minutes === undefined ? {} : { minutes }), ...(cost === undefined ? {} : { cost }) };
}

/** Parse the chair's opt-in cast without validating it against the parent contract. */
export function normalizeDiscussionCast(raw: unknown): DiscussionCast | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const c = raw as Record<string, unknown>;
  const participants: DiscussionParticipant[] = Array.isArray(c.participants)
    ? c.participants.slice(0, DISCUSSION_LIMITS.maxParsedParticipants).flatMap((item): DiscussionParticipant[] => {
        if (!item || typeof item !== "object") return [];
        const p = item as Record<string, unknown>;
        const key = trim(p.key ?? p.id, DISCUSSION_LIMITS.maxKeyChars);
        if (!key) return [];
        return [
          {
            key,
            role: trim(p.role, DISCUSSION_LIMITS.maxRoleChars),
            brief: normalizeBrief(p.brief),
            covers: strings(p.covers, 24, 80),
            harness: trim(p.harness ?? p.preferredHarness, DISCUSSION_LIMITS.maxHarnessChars),
          },
        ];
      })
    : [];
  const rounds = typeof c.maxRounds === "number" && Number.isFinite(c.maxRounds)
    ? Math.max(1, Math.min(DISCUSSION_LIMITS.maxRounds, Math.floor(c.maxRounds)))
    : undefined;
  const budget = normalizeBudget(c.budget);
  const question = trim(c.question, DISCUSSION_LIMITS.maxQuestionChars);
  return {
    ...(question ? { question } : {}),
    participants,
    ...(rounds === undefined ? {} : { maxRounds: rounds }),
    ...(budget ? { budget } : {}),
  };
}

/**
 * Parse one participant message. Host-owned fields are deliberately absent: a participant cannot
 * choose its own sender, round, discussion id or claim id.
 */
export function normalizeDiscussionMessage(raw: unknown): DiscussionMessageInput | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const m = raw as Record<string, unknown>;
  if (!DISCUSSION_ACTS.includes(m.act as never)) return undefined;
  if (m.to !== undefined && m.to !== null && typeof m.to !== "string") return undefined;
  const act = m.act as DiscussionAct;
  const text = trim(m.text, DISCUSSION_LIMITS.maxClaimChars);
  if (!text) return undefined;
  const to =
    m.to === null || m.to === undefined || (typeof m.to === "string" && m.to.trim().toLowerCase() === "chair")
      ? null
      : trim(m.to, DISCUSSION_LIMITS.maxKeyChars) || undefined;
  const cites = strings(m.cites, DISCUSSION_LIMITS.maxCites, 80);
  const replyTo = trim(m.replyTo, 64);
  const blocking = act === "objection" && m.blocking === true;
  return {
    ...(to === undefined ? {} : { to }),
    act,
    text,
    ...(cites.length ? { cites } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(blocking ? { blocking: true } : {}),
  };
}

/** Parse a chair's post-round summary. Participant/objection ids are checked when a round closes. */
export function normalizeDiscussionRoundSummary(raw: unknown): DiscussionRoundSummaryInput | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const summary = trim(r.summary, DISCUSSION_LIMITS.maxSummaryChars);
  if (!summary) return undefined;
  const positions: Record<string, string> = {};
  if (r.positions && typeof r.positions === "object" && !Array.isArray(r.positions)) {
    for (const [key, value] of Object.entries(r.positions).slice(0, DISCUSSION_LIMITS.maxParsedParticipants)) {
      const participant = trim(key, DISCUSSION_LIMITS.maxKeyChars);
      const position = trim(value, 80);
      if (participant && position) positions[participant] = position;
    }
  }
  const unresolvedObjections = strings(r.unresolvedObjections, 30, 64);
  return {
    summary,
    ...(Object.keys(positions).length ? { positions } : {}),
    ...(unresolvedObjections.length ? { unresolvedObjections } : {}),
  };
}

export interface DiscussionHarness {
  id: string;
  available?: boolean;
  /** Routes the harness can serve. When present, a cast member must be able to serve explore. */
  routes?: readonly Route[];
  /** A discussion participant is read-only; false means this harness cannot serve one. */
  readOnly?: boolean;
}

export interface DiscussionCastOptions {
  /** Acceptance-check ids from the parent contract. */
  requiredCovers?: readonly string[];
  /** Installed harnesses, or their ids when the caller has already checked availability. */
  harnesses?: readonly (string | DiscussionHarness)[];
  /** Optional live catalog check; combined with `harnesses` when both are supplied. */
  isHarnessEligible?: (harness: string, participant: DiscussionParticipant) => boolean;
  /** The harness that produced the work the discussion is reviewing. */
  workerHarness?: string | null;
  /** Present when this cast is a renewal. */
  previous?: DiscussionCast | readonly DiscussionParticipant[] | null;
  renewals?: number;
}

export interface DiscussionCastValidation {
  ok: boolean;
  errors: string[];
  cast: DiscussionCast;
}

const plain = (s: string): string =>
  s
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

function briefSignature(brief: Brief): string {
  return [
    brief.goal,
    brief.done_when,
    ...brief.constraints,
    ...brief.artifacts,
    ...brief.tried,
    ...brief.open_questions,
  ].map(plain).join("\u0000");
}

function previousParticipants(previous: DiscussionCastOptions["previous"]): DiscussionParticipant[] {
  if (!previous) return [];
  return Array.isArray(previous) ? [...(previous as readonly DiscussionParticipant[])] : [...(previous as DiscussionCast).participants];
}

function sameCastIdentity(a: readonly DiscussionParticipant[], b: readonly DiscussionParticipant[]): boolean {
  if (a.length !== b.length) return false;
  const byKey = new Map(a.map((p) => [p.key, p]));
  return b.every((p) => {
    const old = byKey.get(p.key);
    return !!old && old.harness === p.harness && plain(old.role) === plain(p.role);
  });
}

/**
 * Validate a cast before any round starts. Coverage is fail-closed: unknown covers are refused and
 * every required acceptance check must name at least one participant. Harness eligibility is checked
 * only when the caller supplies a catalog or callback, so the engine stays independent of scheduling.
 */
export function validateDiscussionCast(cast: DiscussionCast, options: DiscussionCastOptions = {}): DiscussionCastValidation {
  const errors: string[] = [];
  const participants = cast.participants.map((p) => ({
    ...p,
    key: trim(p.key, DISCUSSION_LIMITS.maxKeyChars),
    role: trim(p.role, DISCUSSION_LIMITS.maxRoleChars),
    brief: normalizeBrief(p.brief),
    covers: strings(p.covers, 24, 80),
    harness: trim(p.harness, DISCUSSION_LIMITS.maxHarnessChars),
  }));

  if (participants.length < DISCUSSION_LIMITS.minParticipants) {
    errors.push(`a discussion needs at least ${DISCUSSION_LIMITS.minParticipants} participants`);
  }
  if (participants.length > DISCUSSION_LIMITS.maxParticipants) {
    errors.push(`a discussion may have at most ${DISCUSSION_LIMITS.maxParticipants} participants`);
  }
  if (cast.maxRounds !== undefined && (!Number.isInteger(cast.maxRounds) || cast.maxRounds < 1 || cast.maxRounds > DISCUSSION_LIMITS.maxRounds)) {
    errors.push(`maxRounds must be an integer from 1 to ${DISCUSSION_LIMITS.maxRounds}`);
  }
  if (cast.budget?.minutes !== undefined && (!Number.isFinite(cast.budget.minutes) || cast.budget.minutes <= 0)) {
    errors.push("the discussion minute budget must be a positive number");
  }
  if (cast.budget?.cost !== undefined && (!Number.isFinite(cast.budget.cost) || cast.budget.cost <= 0)) {
    errors.push("the discussion cost budget must be a positive number");
  }

  const keys = new Set<string>();
  const distinct = new Map<string, string>();
  const required = new Set(strings(options.requiredCovers, 100, 100));
  const knownCovers = options.requiredCovers !== undefined;
  const covered = new Set<string>();
  const catalog = new Map<string, DiscussionHarness>();
  for (const h of options.harnesses ?? []) {
    if (typeof h === "string") catalog.set(trim(h, DISCUSSION_LIMITS.maxHarnessChars), { id: trim(h, DISCUSSION_LIMITS.maxHarnessChars) });
    else catalog.set(trim(h.id, DISCUSSION_LIMITS.maxHarnessChars), h);
  }

  participants.forEach((p, index) => {
    const at = `participant ${p.key || `#${index + 1}`}`;
    if (!p.key) errors.push(`${at} has no stable key`);
    else if (!/^[A-Za-z][A-Za-z0-9._:-]{0,23}$/.test(p.key)) errors.push(`${at} has an invalid key; use 1-24 letters, digits, dot, dash, underscore or colon`);
    else if (keys.has(p.key)) errors.push(`participant key ${p.key} is duplicated`);
    else keys.add(p.key);
    if (!p.role) errors.push(`${at} has no role`);
    if (!p.brief.goal) errors.push(`${at} has no brief goal`);
    if (!p.harness) errors.push(`${at} has no explicit harness`);

    const signature = `${plain(p.role)}\u0000${briefSignature(p.brief)}`;
    const duplicate = distinct.get(signature);
    if (duplicate) errors.push(`${at} duplicates ${duplicate}'s role and brief`);
    else if (p.role && p.brief.goal) distinct.set(signature, p.key || `#${index + 1}`);

    for (const cover of p.covers) {
      covered.add(cover);
      if (knownCovers && !required.has(cover)) errors.push(`${at} covers unknown acceptance check ${cover}`);
    }

    if (p.harness) {
      const eligible = catalog.get(p.harness);
      if (options.harnesses !== undefined && !eligible) errors.push(`${at} names harness ${p.harness}, which is not eligible`);
      if (eligible?.available === false) errors.push(`${at} names unavailable harness ${p.harness}`);
      if (eligible?.readOnly === false) errors.push(`${at} names harness ${p.harness}, which is not read-only capable`);
      if (eligible?.routes && !eligible.routes.includes("explore")) errors.push(`${at} names harness ${p.harness}, which cannot serve read-only explore work`);
      if (options.isHarnessEligible && !options.isHarnessEligible(p.harness, p)) errors.push(`${at} names ineligible harness ${p.harness}`);
    }
  });

  if (knownCovers) {
    const missing = [...required].filter((id) => !covered.has(id));
    if (missing.length) errors.push(`the cast does not cover acceptance check(s): ${missing.join(", ")}`);
  }
  if (options.workerHarness && participants.length && !participants.some((p) => p.harness !== options.workerHarness)) {
    errors.push(`every participant is on ${options.workerHarness}; at least one must be independent of the worker`);
  }

  const previous = previousParticipants(options.previous);
  if (previous.length) {
    const renewals = options.renewals ?? 0;
    if (renewals >= DISCUSSION_LIMITS.maxRenewals) errors.push(`a discussion may be renewed at most ${DISCUSSION_LIMITS.maxRenewals} times`);
    if (sameCastIdentity(previous, participants)) errors.push("a renewal must explicitly change the cast or participant roles");
  }

  return {
    ok: errors.length === 0,
    errors,
    cast: {
      ...(trim(cast.question, DISCUSSION_LIMITS.maxQuestionChars) ? { question: trim(cast.question, DISCUSSION_LIMITS.maxQuestionChars) } : {}),
      participants,
      ...(cast.maxRounds === undefined ? {} : { maxRounds: cast.maxRounds }),
      ...(cast.budget ? { budget: { ...cast.budget } } : {}),
    },
  };
}

/** Small compatibility alias for call sites that already know this is a discussion cast. */
export const validateCast = validateDiscussionCast;

export interface CreateDiscussionOptions {
  id?: string;
  question?: string;
  now?: number;
  validation?: DiscussionCastOptions;
}

/** Build replayable state from a validated cast. This does not create tasks or start a round. */
export function createDiscussion(taskId: string, cast: DiscussionCast, options: CreateDiscussionOptions = {}): DiscussionState {
  const validation = validateDiscussionCast(cast, options.validation);
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  const now = options.now ?? Date.now();
  const canonical = validation.cast;
  return {
    version: 1,
    id: trim(options.id, 64) || `d_${taskId}`,
    taskId,
    question: trim(options.question, DISCUSSION_LIMITS.maxQuestionChars) || trim(canonical.question, DISCUSSION_LIMITS.maxQuestionChars),
    cast: canonical.participants,
    maxRounds: canonical.maxRounds ?? DISCUSSION_LIMITS.defaultRounds,
    budget: { ...(canonical.budget ?? {}) },
    round: 1,
    status: "running",
    claims: [],
    rounds: [],
    swaps: [],
    renewals: 0,
    used: { minutes: 0, cost: 0 },
    ending: null,
    createdAt: now,
    updatedAt: now,
  };
}

export interface DiscussionMessageContext {
  from: string;
  round?: number;
  at?: number;
}

export type DiscussionResult =
  | { ok: true; state: DiscussionState; claim?: DiscussionClaim }
  | { ok: false; error: string };

/** Stable duplicate key for convergence: repeated wording is not new information. */
export function discussionClaimFingerprint(claim: Pick<DiscussionClaim, "act" | "to" | "text">): string {
  return `${claim.act}\u0000${claim.to ?? "chair"}\u0000${plain(claim.text)}`;
}

function roundClaimCap(state: DiscussionState): number {
  return Math.min(DISCUSSION_LIMITS.maxQuestionsPerRound, state.cast.length * 3);
}

function pairOf(claim: Pick<DiscussionClaim, "from" | "to">): string {
  return [claim.from, claim.to ?? "chair"].sort().join("\u0000");
}

/**
 * Append one participant-addressed entry. The per-pair cap counts both directions in the current
 * round; the round cap is a second, independent ceiling. A blocking objection ends the discussion
 * immediately after the claim is durably appended by the caller.
 */
export function appendDiscussionClaim(state: DiscussionState, raw: DiscussionMessageInput, context: DiscussionMessageContext): DiscussionResult {
  if (state.status !== "running") return { ok: false, error: `the discussion is already ${state.status}` };
  const from = state.cast.find((p) => p.key === context.from);
  if (!from) return { ok: false, error: `${context.from} is not a participant in this discussion` };
  const round = context.round ?? state.round;
  if (!Number.isInteger(round) || round !== state.round) return { ok: false, error: `this turn is for round ${state.round}, not ${round}` };
  const input = normalizeDiscussionMessage(raw);
  if (!input) return { ok: false, error: "the message has no valid act and text" };
  const to = input.to ?? null;
  if (to && !state.cast.some((p) => p.key === to)) return { ok: false, error: `${to} is not a participant in this discussion` };
  if (to === from.key) return { ok: false, error: "a participant cannot address itself" };
  if (input.blocking && input.act !== "objection") return { ok: false, error: "only an objection may block" };

  const inRound = state.claims.filter((claim) => claim.round === round);
  if (inRound.length >= roundClaimCap(state)) return { ok: false, error: `round ${round} already has its maximum of ${roundClaimCap(state)} messages` };
  const pair = [from.key, to ?? "chair"].sort().join("\u0000");
  const pairCount = inRound.filter((claim) => pairOf(claim) === pair).length;
  if (pairCount >= DISCUSSION_LIMITS.pairMessagesPerRound) {
    return { ok: false, error: `${from.key} and ${to ?? "the chair"} already have ${DISCUSSION_LIMITS.pairMessagesPerRound} messages in round ${round}` };
  }

  const byId = new Map(state.claims.map((claim) => [claim.id, claim]));
  for (const cite of input.cites ?? []) {
    if (/^c\d+$/.test(cite) && !byId.has(cite)) return { ok: false, error: `cited claim ${cite} does not exist yet` };
  }
  if (input.replyTo) {
    const target = byId.get(input.replyTo);
    if (!target) return { ok: false, error: `reply target ${input.replyTo} does not exist` };
    if (input.act === "answer" && target.act !== "question" && target.act !== "objection") {
      return { ok: false, error: "an answer must reply to a question or objection" };
    }
  }
  if (input.act === "answer" && !input.replyTo) return { ok: false, error: "an answer must name the question or objection it replies to" };

  const claim: DiscussionClaim = {
    id: `c${state.claims.length + 1}`,
    discussionId: state.id,
    round,
    from: from.key,
    to,
    act: input.act,
    text: input.text,
    cites: input.cites ?? [],
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    ...(input.blocking ? { blocking: true } : {}),
    at: context.at ?? Date.now(),
  };
  const next: DiscussionState = {
    ...state,
    claims: [...state.claims, claim],
    updatedAt: claim.at,
  };
  if (input.blocking) {
    const ending: DiscussionEndingRecord = {
      ending: "blocking",
      reason: `${from.key} raised a blocking objection: ${claim.text.slice(0, 300)}`,
      unresolvedObjections: [claim.id],
      at: claim.at,
    };
    next.status = "blocking";
    next.ending = ending;
  }
  return { ok: true, state: next, claim };
}

export interface CloseDiscussionRoundInput extends DiscussionRoundSummaryInput {
  round?: number;
  minutes?: number;
  cost?: number;
  at?: number;
}

export interface EvaluateDiscussionOptions {
  /** The remaining cost of starting another round; a discussion only starts a round it can afford. */
  nextRoundCost?: DiscussionBudget;
}

export interface DiscussionEvaluation {
  changed: boolean;
  unresolvedObjections: string[];
  ending: DiscussionEndingRecord | null;
}

function positionSplit(round: DiscussionRoundRecord | undefined): { key: string; split: Array<{ participant: string; position: string }> } | null {
  if (!round) return null;
  const groups = new Map<string, string[]>();
  const split: Array<{ participant: string; position: string }> = [];
  for (const [participant, position] of Object.entries(round.positions)) {
    const normalized = plain(position);
    if (!normalized) continue;
    split.push({ participant, position });
    const group = groups.get(normalized);
    if (group) group.push(participant);
    else groups.set(normalized, [participant]);
  }
  if (groups.size < 2) return null;
  const key = [...groups.values()].map((group) => group.sort().join(",")).sort().join("|");
  return { key, split };
}

function unresolvedAndObjections(state: DiscussionState): { unresolved: string[]; settled: boolean } {
  const objections = state.claims.filter((claim) => claim.act === "objection");
  const answers = new Map<string, number>();
  for (const claim of state.claims) {
    if (claim.act === "answer" && claim.replyTo) answers.set(claim.replyTo, claim.round);
  }
  const explicit = new Map<string, number>();
  for (const round of state.rounds) {
    for (const id of round.unresolvedObjections) explicit.set(id, round.round);
  }
  const unresolved: string[] = [];
  let allSettled = true;
  for (const objection of objections) {
    const answeredIn = answers.get(objection.id);
    const unresolvedIn = explicit.get(objection.id);
    if (unresolvedIn !== undefined && unresolvedIn >= (answeredIn ?? 0)) unresolved.push(objection.id);
    else if (answeredIn === undefined) {
      unresolved.push(objection.id);
      allSettled = false;
    }
  }
  return { unresolved, settled: allSettled };
}

/**
 * Deterministic guard the chair can read after a round. Settled means no new claim and every
 * objection answered or explicitly left unresolved; consensus is not required. Rounds and budgets
 * are checked before deadlock because exhaustion is the more literal stopping condition.
 */
export function evaluateDiscussion(state: DiscussionState, options: EvaluateDiscussionOptions = {}): DiscussionEvaluation {
  if (state.ending) return { changed: state.rounds.at(-1)?.changed ?? false, unresolvedObjections: state.ending.unresolvedObjections, ending: state.ending };

  const blocking = state.claims.find((claim) => claim.act === "objection" && claim.blocking);
  if (blocking) {
    return {
      changed: state.rounds.at(-1)?.changed ?? false,
      unresolvedObjections: [blocking.id],
      ending: {
        ending: "blocking",
        reason: `${blocking.from} raised a blocking objection: ${blocking.text.slice(0, 300)}`,
        unresolvedObjections: [blocking.id],
        at: blocking.at,
      },
    };
  }

  const last = state.rounds.at(-1);
  const { unresolved, settled } = unresolvedAndObjections(state);
  const now = last?.at ?? state.updatedAt;
  if (last && !last.changed && settled) {
    return {
      changed: false,
      unresolvedObjections: unresolved,
      ending: {
        ending: "settled",
        reason: unresolved.length ? `no new claim; ${unresolved.length} objection(s) explicitly left unresolved` : "no new claim and every objection was answered",
        unresolvedObjections: unresolved,
        at: now,
      },
    };
  }

  const projectedMinutes = state.used.minutes + (options.nextRoundCost?.minutes ?? 0);
  const projectedCost = state.used.cost + (options.nextRoundCost?.cost ?? 0);
  const roundsFull = state.rounds.length >= state.maxRounds;
  const minutesFull = state.budget.minutes !== undefined && projectedMinutes >= state.budget.minutes;
  const costFull = state.budget.cost !== undefined && projectedCost >= state.budget.cost;
  if (roundsFull || minutesFull || costFull) {
    const why = roundsFull
      ? `${state.rounds.length}/${state.maxRounds} rounds used`
      : minutesFull
        ? `${projectedMinutes.toFixed(1)}/${state.budget.minutes} minutes used`
        : `$${projectedCost.toFixed(2)}/$${state.budget.cost} used`;
    return {
      changed: last?.changed ?? false,
      unresolvedObjections: unresolved,
      ending: {
        ending: "budget",
        reason: `${why}; the discussion stopped without settling`,
        unresolvedObjections: unresolved,
        at: now,
      },
    };
  }

  const previous = positionSplit(state.rounds.at(-2));
  const current = positionSplit(last);
  if (previous && current && previous.key === current.key) {
    return {
      changed: last?.changed ?? false,
      unresolvedObjections: unresolved,
      ending: {
        ending: "deadlock",
        reason: "the same positional split repeated in two consecutive rounds",
        unresolvedObjections: unresolved,
        split: current.split,
        at: now,
      },
    };
  }

  return { changed: last?.changed ?? false, unresolvedObjections: unresolved, ending: null };
}

/** Close the current round, account its use, and record the first deterministic ending that fires. */
export function closeDiscussionRound(
  state: DiscussionState,
  raw: CloseDiscussionRoundInput,
  options: EvaluateDiscussionOptions = {},
): DiscussionResult {
  if (state.status !== "running") return { ok: false, error: `the discussion is already ${state.status}` };
  const round = raw.round ?? state.round;
  if (round !== state.round) return { ok: false, error: `cannot close round ${round}; round ${state.round} is open` };
  const summary = trim(raw.summary, DISCUSSION_LIMITS.maxSummaryChars);
  if (!summary) return { ok: false, error: "the chair must provide a round summary" };
  const minutes = raw.minutes ?? 0;
  const cost = raw.cost ?? 0;
  if (!Number.isFinite(minutes) || minutes < 0) return { ok: false, error: "round minutes must be a non-negative number" };
  if (!Number.isFinite(cost) || cost < 0) return { ok: false, error: "round cost must be a non-negative number" };

  const positions: Record<string, string> = {};
  for (const [participant, position] of Object.entries(raw.positions ?? {})) {
    if (!state.cast.some((p) => p.key === participant)) return { ok: false, error: `${participant} is not a participant in this discussion` };
    const normalized = trim(position, 80);
    if (normalized) positions[participant] = normalized;
  }
  const objectionIds = new Set(state.claims.filter((claim) => claim.act === "objection").map((claim) => claim.id));
  const unresolved = strings(raw.unresolvedObjections, 30, 64);
  for (const id of unresolved) {
    if (!objectionIds.has(id)) return { ok: false, error: `${id} is not an objection in this discussion` };
  }

  const current = state.claims.filter((claim) => claim.round === round);
  const prior = new Set(state.claims.filter((claim) => claim.round < round).map(discussionClaimFingerprint));
  const changed = current.some((claim) => !prior.has(discussionClaimFingerprint(claim)));
  const record: DiscussionRoundRecord = {
    round,
    summary,
    changed,
    positions,
    unresolvedObjections: [...new Set(unresolved)],
    minutes: Math.max(0, Math.round(minutes * 10) / 10),
    cost: Math.max(0, Math.round(cost * 100) / 100),
    at: raw.at ?? Date.now(),
  };
  let next: DiscussionState = {
    ...state,
    rounds: [...state.rounds, record],
    used: { minutes: state.used.minutes + record.minutes, cost: state.used.cost + record.cost },
    updatedAt: record.at,
  };
  const evaluation = evaluateDiscussion(next, options);
  if (evaluation.ending) {
    next = { ...next, status: evaluation.ending.ending, ending: evaluation.ending };
  } else {
    next = { ...next, round: Math.min(round + 1, state.maxRounds) };
  }
  return { ok: true, state: next };
}

function castDiff(previous: readonly DiscussionParticipant[], next: readonly DiscussionParticipant[], round: number, reason: string, at: number): DiscussionSwap[] {
  const oldByKey = new Map(previous.map((p) => [p.key, p]));
  const newByKey = new Map(next.map((p) => [p.key, p]));
  const swaps: DiscussionSwap[] = [];
  for (const old of previous) {
    const replacement = newByKey.get(old.key);
    if (!replacement) {
      swaps.push({ round, from: old.key, to: null, fromHarness: old.harness, toHarness: null, fromRole: old.role, toRole: null, reason, at });
    } else if (replacement.harness !== old.harness || plain(replacement.role) !== plain(old.role)) {
      swaps.push({
        round,
        from: old.key,
        to: replacement.key,
        fromHarness: old.harness,
        toHarness: replacement.harness,
        fromRole: old.role,
        toRole: replacement.role,
        reason,
        at,
      });
    }
  }
  for (const participant of next) {
    if (oldByKey.has(participant.key)) continue;
    swaps.push({
      round,
      from: null,
      to: participant.key,
      fromHarness: null,
      toHarness: participant.harness,
      fromRole: null,
      toRole: participant.role,
      reason,
      at,
    });
  }
  return swaps;
}

/**
 * Replace the cast explicitly during a renewal. The full next cast is supplied, so no harness is
 * ever chosen by fallback; every added, removed or changed participant gets a swap record.
 */
export function renewDiscussion(
  state: DiscussionState,
  participants: readonly DiscussionParticipant[],
  reason: string,
  options: DiscussionCastOptions & { at?: number } = {},
): DiscussionResult {
  if (state.status !== "deadlock") return { ok: false, error: "a cast may only be renewed after the deterministic guard reports deadlock" };
  if (state.renewals >= DISCUSSION_LIMITS.maxRenewals) return { ok: false, error: `a discussion may be renewed at most ${DISCUSSION_LIMITS.maxRenewals} times` };
  const why = trim(reason, DISCUSSION_LIMITS.maxReasonChars);
  if (!why) return { ok: false, error: "a renewal must explain what changed" };
  const round = state.round + 1;
  if (round > state.maxRounds) return { ok: false, error: "no rounds remain for another cast" };
  const changed = participants.length !== state.cast.length || participants.some((p) => {
    const old = state.cast.find((x) => x.key === p.key);
    return !old || old.harness !== p.harness || plain(old.role) !== plain(p.role);
  });
  if (!changed) return { ok: false, error: "a renewal must change the cast or participant roles" };

  const validation = validateDiscussionCast(
    { participants: [...participants], maxRounds: state.maxRounds, ...(Object.keys(state.budget).length ? { budget: state.budget } : {}) },
    { ...options, previous: state.cast, renewals: state.renewals },
  );
  if (!validation.ok) return { ok: false, error: validation.errors.join("; ") };
  const at = options.at ?? Date.now();
  const swaps = castDiff(state.cast, validation.cast.participants, round, why, at);
  if (!swaps.length) return { ok: false, error: "a renewal must record at least one explicit participant swap" };
  return {
    ok: true,
    state: {
      ...state,
      cast: validation.cast.participants,
      round,
      status: "running",
      ending: null,
      renewals: state.renewals + 1,
      swaps: [...state.swaps, ...swaps],
      updatedAt: at,
    },
  };
}

/** One explicit participant replacement. This consumes one of the two renewals. */
export function swapDiscussionParticipant(
  state: DiscussionState,
  key: string,
  replacement: DiscussionParticipant,
  reason: string,
  options: DiscussionCastOptions & { at?: number } = {},
): DiscussionResult {
  const index = state.cast.findIndex((participant) => participant.key === key);
  if (index < 0) return { ok: false, error: `${key} is not a participant in this discussion` };
  if (replacement.key !== key && state.cast.some((participant) => participant.key === replacement.key)) {
    return { ok: false, error: `${replacement.key} is already a participant in this discussion` };
  }
  const participants = [...state.cast];
  participants[index] = replacement;
  return renewDiscussion(state, participants, reason, options);
}

/** Record a chair-selected ending, e.g. a blocking safety stop before another round. */
export function endDiscussion(state: DiscussionState, ending: DiscussionState["status"], reason: string, at = Date.now()): DiscussionState {
  if (ending === "running") return state;
  const evaluation = evaluateDiscussion(state);
  return {
    ...state,
    status: ending,
    ending: {
      ending,
      reason: trim(reason, DISCUSSION_LIMITS.maxReasonChars) || `the discussion ended: ${ending}`,
      unresolvedObjections: evaluation.unresolvedObjections,
      ...(evaluation.ending?.split ? { split: evaluation.ending.split } : {}),
      at,
    },
    updatedAt: at,
  };
}

/** Claims directly addressed to one participant. The chair has the full log instead. */
export function claimsAddressedTo(state: DiscussionState, participant: string): DiscussionClaim[] {
  return state.claims.filter((claim) => claim.to === participant);
}

export interface DiscussionRenderOptions {
  includeSummaries?: boolean;
}

/** A numbered claim record for synthesis and independent review. */
export function renderDiscussionRecord(state: DiscussionState, options: DiscussionRenderOptions = {}): string {
  const roles = new Map(state.cast.map((participant) => [participant.key, participant.role]));
  const lines = [
    `# Discussion ${state.id}`,
    `Question: ${state.question || "(not supplied)"}`,
    `Status: ${state.status}${state.ending ? ` — ${state.ending.reason}` : ""}`,
  ];
  if (options.includeSummaries !== false && state.rounds.length) {
    lines.push("", "## Round summaries");
    for (const round of state.rounds) {
      lines.push(`- Round ${round.round}: ${round.summary}`);
      if (round.unresolvedObjections.length) lines.push(`  Explicitly unresolved: ${round.unresolvedObjections.join(", ")}`);
    }
  }
  lines.push("", "## Numbered claims");
  if (!state.claims.length) lines.push("- none");
  for (const claim of state.claims) {
    const role = roles.get(claim.from);
    const target = claim.to ? `${claim.to}${roles.has(claim.to) ? ` (${roles.get(claim.to)})` : ""}` : "chair";
    lines.push(`- [${claim.id}] round ${claim.round}, ${claim.from}${role ? ` (${role})` : ""} -> ${target}, ${claim.act}${claim.blocking ? ", blocking" : ""}: ${claim.text}`);
    if (claim.cites.length) lines.push(`  Cites: ${claim.cites.join(", ")}`);
    if (claim.replyTo) lines.push(`  Reply to: ${claim.replyTo}`);
  }
  if (state.ending?.split?.length) {
    lines.push("", "## Repeated split");
    for (const position of state.ending.split) lines.push(`- ${position.participant}: ${position.position}`);
  }
  return lines.join("\n");
}

/** Context for one participant: the last chair summary plus only claims addressed to or cited by it. */
export function renderParticipantContext(state: DiscussionState, participant: string): string {
  const addressed = claimsAddressedTo(state, participant);
  const citedIds = new Set(addressed.flatMap((claim) => claim.cites.filter((cite) => /^c\d+$/.test(cite))));
  const cited = state.claims.filter((claim) => citedIds.has(claim.id));
  const selected = [...new Map([...addressed, ...cited].map((claim) => [claim.id, claim])).values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const roles = new Map(state.cast.map((p) => [p.key, p.role]));
  const lines = [
    `# Discussion ${state.id}, round ${state.round}`,
    `Question: ${state.question || "(not supplied)"}`,
    state.rounds.at(-1) ? `Chair summary: ${state.rounds.at(-1)!.summary}` : "Chair summary: (no round has closed yet)",
  ];
  if (!selected.length) lines.push("", "No claims are addressed to you yet.");
  else {
    lines.push("", "## Claims for you");
    for (const claim of selected) {
      const target = claim.to ? `${claim.to}${roles.has(claim.to) ? ` (${roles.get(claim.to)})` : ""}` : "chair";
      lines.push(`- [${claim.id}] ${claim.from}${roles.has(claim.from) ? ` (${roles.get(claim.from)})` : ""} -> ${target}, ${claim.act}: ${claim.text}`);
      if (claim.cites.length) lines.push(`  Cites: ${claim.cites.join(", ")}`);
    }
  }
  return lines.join("\n");
}

/** Deterministic plan key for a scheduled cast member; the caller may add its own round prefix. */
export function discussionPlanKey(round: number, participant: string): string {
  return `d${round}:${participant}`;
}

/** Convert one transition to the append-only events the Store persists. */
export function discussionTransitionEvents(before: DiscussionState | null, after: DiscussionState): VEvent[] {
  if (before && before.id !== after.id) throw new Error(`cannot journal ${before.id} as ${after.id}`);
  const events: VEvent[] = [];
  if (!before) {
    events.push({
      kind: "discussion",
      phase: "opened",
      discussionId: after.id,
      taskId: after.taskId,
      question: after.question,
      cast: after.cast,
      maxRounds: after.maxRounds,
      budget: after.budget,
      at: after.createdAt,
    });
  }
  const knownSwaps = before?.swaps.length ?? 0;
  if (after.swaps.length > knownSwaps) {
    events.push({
      kind: "discussion",
      phase: "renewed",
      discussionId: after.id,
      cast: after.cast,
      renewals: after.renewals,
      swaps: after.swaps.slice(knownSwaps),
      at: after.swaps.at(-1)?.at ?? after.updatedAt,
    });
  }
  const knownClaims = new Set(before?.claims.map((claim) => claim.id) ?? []);
  for (const claim of after.claims) {
    if (knownClaims.has(claim.id)) continue;
    events.push({
      kind: "claim",
      discussionId: claim.discussionId,
      id: claim.id,
      round: claim.round,
      from: claim.from,
      to: claim.to,
      act: claim.act,
      text: claim.text,
      cites: claim.cites,
      ...(claim.replyTo ? { replyTo: claim.replyTo } : {}),
      ...(claim.blocking ? { blocking: true } : {}),
      at: claim.at,
    });
  }
  const knownRounds = new Set(before?.rounds.map((round) => round.round) ?? []);
  for (const record of after.rounds) {
    if (knownRounds.has(record.round)) continue;
    events.push({ kind: "discussion", phase: "round", discussionId: after.id, record });
  }
  if (after.ending && (!before?.ending || before.ending.at !== after.ending.at || before.ending.ending !== after.ending.ending)) {
    events.push({ kind: "discussion", phase: "ended", discussionId: after.id, ending: after.ending });
  }
  return events;
}

/** Persist only the new events of a transition. Store remains the single durable journal. */
export function recordDiscussionTransition(
  taskId: string,
  runId: string | null,
  before: DiscussionState | null,
  after: DiscussionState,
): StoredEvent[] {
  if (after.taskId !== taskId) throw new Error(`discussion ${after.id} belongs to task ${after.taskId}, not ${taskId}`);
  return discussionTransitionEvents(before, after).map((event) => db().event(taskId, runId, event));
}

/**
 * Rebuild state from Store events. Claim and round duplicates are idempotent; a crash between a
 * claim append and its ending event still recovers a blocking stop from the claim itself.
 */
export function replayDiscussion(events: readonly (VEvent | StoredEvent)[], discussionId?: string): DiscussionState | null {
  const list = events.map((entry) => ("event" in entry ? entry.event : entry));
  const opened = list.findLast(
    (event): event is Extract<VEvent, { kind: "discussion"; phase: "opened" }> =>
      event.kind === "discussion" && event.phase === "opened" && (!discussionId || event.discussionId === discussionId),
  );
  if (!opened) return null;
  const id = opened.discussionId;
  const state: DiscussionState = {
    version: 1,
    id,
    taskId: opened.taskId,
    question: opened.question,
    cast: opened.cast.map((participant) => ({ ...participant, brief: { ...participant.brief, constraints: [...participant.brief.constraints], artifacts: [...participant.brief.artifacts], tried: [...participant.brief.tried], open_questions: [...participant.brief.open_questions] }, covers: [...participant.covers] })),
    maxRounds: opened.maxRounds,
    budget: { ...opened.budget },
    round: 1,
    status: "running",
    claims: [],
    rounds: [],
    swaps: [],
    renewals: 0,
    used: { minutes: 0, cost: 0 },
    ending: null,
    createdAt: opened.at,
    updatedAt: opened.at,
  };
  const seenClaims = new Set<string>();
  const seenRounds = new Set<number>();
  for (const event of list) {
    if (event.kind === "claim" && event.discussionId === id && !seenClaims.has(event.id)) {
      seenClaims.add(event.id);
      state.claims.push({
        id: event.id,
        discussionId: event.discussionId,
        round: event.round,
        from: event.from,
        to: event.to,
        act: event.act,
        text: event.text,
        cites: [...event.cites],
        ...(event.replyTo ? { replyTo: event.replyTo } : {}),
        ...(event.blocking ? { blocking: true } : {}),
        at: event.at,
      });
      state.updatedAt = Math.max(state.updatedAt, event.at);
    } else if (event.kind === "discussion" && event.discussionId === id && event.phase === "round" && !seenRounds.has(event.record.round)) {
      seenRounds.add(event.record.round);
      state.rounds.push({
        ...event.record,
        positions: { ...event.record.positions },
        unresolvedObjections: [...event.record.unresolvedObjections],
      });
      state.used.minutes += event.record.minutes;
      state.used.cost += event.record.cost;
      state.updatedAt = Math.max(state.updatedAt, event.record.at);
    } else if (event.kind === "discussion" && event.discussionId === id && event.phase === "renewed") {
      state.cast = event.cast;
      state.renewals = event.renewals;
      state.swaps.push(...event.swaps);
      state.status = "running";
      state.ending = null;
      state.updatedAt = Math.max(state.updatedAt, event.at);
    } else if (event.kind === "discussion" && event.discussionId === id && event.phase === "ended") {
      state.status = event.ending.ending;
      state.ending = { ...event.ending, unresolvedObjections: [...event.ending.unresolvedObjections], ...(event.ending.split ? { split: event.ending.split.map((p) => ({ ...p })) } : {}) };
      state.updatedAt = Math.max(state.updatedAt, event.ending.at);
    }
  }
  const blocking = state.claims.find((claim) => claim.act === "objection" && claim.blocking);
  if (!state.ending && blocking) {
    state.status = "blocking";
    state.ending = {
      ending: "blocking",
      reason: `${blocking.from} raised a blocking objection: ${blocking.text.slice(0, 300)}`,
      unresolvedObjections: [blocking.id],
      at: blocking.at,
    };
  }
  const lastRound = state.rounds.at(-1);
  state.round = state.ending ? lastRound?.round ?? 1 : Math.min((lastRound?.round ?? 0) + 1, state.maxRounds);
  return state;
}

/** Load and replay the latest discussion for a task, or a named one. */
export function loadDiscussion(taskId: string, discussionId?: string): DiscussionState | null {
  return replayDiscussion(db().events(taskId), discussionId);
}

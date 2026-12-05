import { beforeEach, expect, test } from "bun:test";
import {
  appendDiscussionClaim,
  claimsAddressedTo,
  closeDiscussionRound,
  createDiscussion,
  discussionPlanKey,
  loadDiscussion,
  normalizeDiscussionCast,
  recordDiscussionTransition,
  renderDiscussionRecord,
  renewDiscussion,
  replayDiscussion,
  swapDiscussionParticipant,
  validateDiscussionCast,
} from "../src/engine/discussion";
import { normalize, readVerdict } from "../src/engine/verdict";
import { db, Store, useStore } from "../src/store";
import type { DiscussionParticipant, DiscussionState } from "../src/types";

function participant(
  key: string,
  harness: string,
  role: string,
  covers: string[],
  goal = `${role} the evidence`,
): DiscussionParticipant {
  return {
    key,
    harness,
    role,
    covers,
    brief: {
      goal,
      done_when: `${role} has reported`,
      constraints: [],
      artifacts: [],
      tried: [],
      open_questions: [],
    },
  };
}

const cast = {
  question: "Which proposal should be recommended?",
  participants: [
    participant("evidence", "codex", "evidence reviewer", ["review"]),
    participant("critic", "omp", "adversarial critic", ["safety"]),
  ],
  maxRounds: 2,
  budget: { minutes: 20, cost: 2 },
};

function discussion(custom = cast): DiscussionState {
  return createDiscussion("t_root", custom, { now: 1_000 });
}

function deadlocked(): DiscussionState {
  let state = discussion({ ...cast, maxRounds: 3 });
  const a = appendDiscussionClaim(state, { to: "critic", act: "claim", text: "Position A" }, { from: "evidence", at: 5_001 });
  if (!a.ok) throw new Error(a.error);
  state = a.state;
  const b = appendDiscussionClaim(state, { to: "evidence", act: "claim", text: "Position B" }, { from: "critic", at: 5_002 });
  if (!b.ok) throw new Error(b.error);
  state = b.state;
  const first = closeDiscussionRound(state, { summary: "Split.", positions: { evidence: "A", critic: "B" }, minutes: 1, cost: 0.1, at: 5_100 });
  if (!first.ok) throw new Error(first.error);
  state = first.state;
  const a2 = appendDiscussionClaim(state, { to: "critic", act: "claim", text: "Position A with more evidence" }, { from: "evidence", at: 5_201 });
  if (!a2.ok) throw new Error(a2.error);
  state = a2.state;
  const b2 = appendDiscussionClaim(state, { to: "evidence", act: "claim", text: "Position B remains" }, { from: "critic", at: 5_202 });
  if (!b2.ok) throw new Error(b2.error);
  state = b2.state;
  const second = closeDiscussionRound(state, { summary: "The split remains.", positions: { evidence: "A", critic: "B" }, minutes: 1, cost: 0.1, at: 5_300 });
  if (!second.ok) throw new Error(second.error);
  if (second.state.status !== "deadlock") throw new Error(`expected deadlock, got ${second.state.status}`);
  return second.state;
}

beforeEach(() => {
  useStore(new Store(":memory:"));
});

test("a discussion cast is opt-in, backward compatible and strips host-owned participant fields", () => {
  const old = normalize({ decision: "pass", reason: "ordinary DAG", plan: [{ key: "a", goal: "do work" }] })!;
  expect(old.plan?.[0]).toEqual({ key: "a", goal: "do work", route: "explore", effort: "standard", dependsOn: [], artifacts: [] });
  expect(old.cast).toBeUndefined();

  const v = normalize({
    decision: "pass",
    reason: "cast",
    cast: {
      question: "  What changed? ",
      participants: [
        {
          key: "evidence",
          role: "Evidence reviewer",
          brief: "check every source",
          covers: ["review", "review"],
          harness: "codex",
          round: 99,
          from: "spoofed",
        },
        {
          id: "critic",
          role: "Adversarial critic",
          brief: { goal: "try to falsify the conclusion" },
          covers: ["safety"],
          preferredHarness: "omp",
        },
      ],
      maxRounds: 99,
      budget: { minutes: 5_000, cost: 10_000 },
    },
    discussionMessage: {
      id: "c999",
      from: "spoofed",
      round: 9,
      discussionId: "spoofed",
      to: "critic",
      act: "answer",
      text: "x".repeat(900),
      replyTo: "c1",
      cites: ["c1"],
    },
    roundSummary: {
      summary: "s".repeat(2_000),
      positions: { evidence: "A", critic: "B", unknown: "C" },
      unresolvedObjections: ["c2", "c2"],
    },
  })!;

  expect(v.cast).toMatchObject({ question: "What changed?", maxRounds: 3, budget: { minutes: 1440, cost: 1000 } });
  expect(v.cast!.participants.map((p) => [p.key, p.harness, p.covers])).toEqual([
    ["evidence", "codex", ["review"]],
    ["critic", "omp", ["safety"]],
  ]);
  expect(v.cast!.participants[0]!.brief.goal).toBe("check every source");
  expect(v.cast!.participants[1]!.brief.goal).toBe("try to falsify the conclusion");
  expect(v.discussionMessage).toMatchObject({ to: "critic", act: "answer", replyTo: "c1", cites: ["c1"] });
  expect(v.discussionMessage!.text).toHaveLength(800);
  expect(v.discussionMessage).not.toHaveProperty("id");
  expect(v.discussionMessage).not.toHaveProperty("from");
  expect(v.discussionMessage).not.toHaveProperty("round");
  expect(v.discussionMessage).not.toHaveProperty("discussionId");
  expect(v.roundSummary).toEqual({
    summary: "s".repeat(1_600),
    positions: { evidence: "A", critic: "B", unknown: "C" },
    unresolvedObjections: ["c2"],
  });
});

test("normalization keeps an empty cast so a chair cannot silently fall back to the ordinary plan", () => {
  const cast = normalizeDiscussionCast({ participants: [{ role: "no key" }], maxRounds: 4 });
  expect(cast).toEqual({ participants: [], maxRounds: 3 });
  const v = normalize({ decision: "pass", reason: "empty cast", cast: { participants: [] } })!;
  expect(v.cast).toEqual({ participants: [] });
  expect(validateDiscussionCast(v.cast!).errors).toContain("a discussion needs at least 2 participants");
});

test("a null cwd never consults a filesystem verdict and accepts only the tagged fallback", () => {
  const text = 'The answer.\n<verdict>{"decision":"pass","reason":"tagged"}</verdict>';
  expect(readVerdict(null, Date.now(), text)).toMatchObject({
    source: "tag",
    note: "read-only shared workspace requires a verdict tag; used the <verdict> tag",
    verdict: { decision: "pass", reason: "tagged" },
  });
  expect(readVerdict(null, Date.now(), "plain answer without a tag")).toEqual({
    verdict: null,
    source: "missing",
    note: "read-only shared workspace requires a verdict tag",
  });
});

test("cast validation is fail-closed on coverage, duplicates, size, harness eligibility and independence", () => {
  const valid = validateDiscussionCast(cast, {
    requiredCovers: ["review", "safety"],
    harnesses: [
      { id: "codex", routes: ["explore"], readOnly: true },
      { id: "omp", routes: ["explore"], readOnly: true },
    ],
    workerHarness: "codex",
  });
  expect(valid.ok).toBe(true);

  const duplicate = validateDiscussionCast(
    {
      participants: [
        participant("a", "codex", "Evidence  Reviewer", ["review"], "Check the evidence"),
        participant("b", "omp", "evidence reviewer", ["safety"], "check   the EVIDENCE"),
      ],
    },
    { requiredCovers: ["review", "safety"], harnesses: ["codex", "omp"] },
  );
  expect(duplicate.ok).toBe(false);
  expect(duplicate.errors.join(" ")).toContain("duplicates");

  const uncovered = validateDiscussionCast(
    { participants: [participant("a", "codex", "a", ["review"]), participant("b", "omp", "b", ["invented"])] },
    { requiredCovers: ["review", "safety"], harnesses: ["codex", "omp"] },
  );
  expect(uncovered.errors.join(" ")).toContain("does not cover acceptance check(s): safety");
  expect(uncovered.errors.join(" ")).toContain("covers unknown acceptance check invented");

  const tooMany = validateDiscussionCast(
    {
      participants: ["a", "b", "c", "d", "e"].map((key) => participant(key, "codex", `role ${key}`, ["review"])),
    },
    { requiredCovers: ["review"], harnesses: ["codex"] },
  );
  expect(tooMany.errors.join(" ")).toContain("at most 4 participants");

  const ineligible = validateDiscussionCast(
    { participants: [participant("a", "codex", "a", ["review"]), participant("b", "paused", "b", ["safety"])] },
    {
      requiredCovers: ["review", "safety"],
      harnesses: [
        { id: "codex", routes: ["explore"], readOnly: true },
        { id: "paused", available: false, routes: ["build"], readOnly: false },
      ],
    },
  );
  expect(ineligible.errors.join(" ")).toContain("unavailable harness paused");
  expect(ineligible.errors.join(" ")).toContain("cannot serve read-only explore work");
  expect(ineligible.errors.join(" ")).toContain("not read-only capable");

  const dependent = validateDiscussionCast(
    {
      participants: [
        participant("a", "codex", "a", ["review"]),
        participant("b", "codex", "b", ["safety"]),
      ],
    },
    { requiredCovers: ["review", "safety"], harnesses: ["codex"], workerHarness: "codex" },
  );
  expect(dependent.errors.join(" ")).toContain("at least one must be independent");

  const noHarness = validateDiscussionCast(
    { participants: [participant("a", "", "a", []), participant("b", "omp", "b", [])] },
    { requiredCovers: [] },
  );
  expect(noHarness.errors.join(" ")).toContain("has no explicit harness");
});

test("renewals must explicitly change the cast or roles and stop after two", () => {
  const beforeDeadlock = renewDiscussion(
    discussion(),
    [participant("evidence", "pi", "different role", ["review"]), cast.participants[1]!],
    "too early",
  );
  expect(beforeDeadlock.ok).toBe(false);
  if (!beforeDeadlock.ok) expect(beforeDeadlock.error).toContain("reports deadlock");

  const unchanged = validateDiscussionCast(cast, { previous: cast, renewals: 0 });
  expect(unchanged.ok).toBe(false);
  expect(unchanged.errors.join(" ")).toContain("must explicitly change");

  const exhausted = validateDiscussionCast(
    {
      participants: [
        participant("evidence", "codex", "different role", ["review"]),
        participant("critic", "omp", "adversarial critic", ["safety"]),
      ],
    },
    { previous: cast, renewals: 2 },
  );
  expect(exhausted.errors.join(" ")).toContain("at most 2 times");
});

test("claims are participant-addressed, numbered and bounded per direction and round", () => {
  const initial = discussion({
    ...cast,
    participants: [...cast.participants, participant("independent", "pi", "independent verifier", ["review"])],
  });
  let state = initial;

  const first = appendDiscussionClaim(state, { to: "critic", act: "claim", text: "  The first claim.  " }, { from: "evidence", round: 1, at: 1_001 });
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error(first.error);
  state = first.state;
  expect(first.claim).toMatchObject({ id: "c1", discussionId: state.id, round: 1, from: "evidence", to: "critic", text: "The first claim." });

  const second = appendDiscussionClaim(state, { to: "critic", act: "question", text: "What supports it?" }, { from: "evidence", at: 1_002 });
  expect(second.ok).toBe(true);
  if (!second.ok) throw new Error(second.error);
  state = second.state;

  const reverse = appendDiscussionClaim(state, { to: "evidence", act: "question", text: "One more?" }, { from: "critic", at: 1_003 });
  expect(reverse.ok).toBe(false);
  if (!reverse.ok) expect(reverse.error).toContain("2 messages in round 1");

  const answer = appendDiscussionClaim(state, { to: "independent", act: "answer", text: "Yes.", replyTo: "c1" }, { from: "critic", at: 1_004 });
  expect(answer.ok).toBe(false);
  if (!answer.ok) expect(answer.error).toContain("must reply to a question");

  const validAnswer = appendDiscussionClaim(
    state,
    { to: "evidence", act: "answer", text: "A source supports it.", replyTo: "c2", cites: ["c1", "notes.md"] },
    { from: "independent", at: 1_005 },
  );
  expect(validAnswer.ok).toBe(true);
  if (!validAnswer.ok) throw new Error(validAnswer.error);
  state = validAnswer.state;

  const unknownCite = appendDiscussionClaim(state, { to: "evidence", act: "claim", text: "bad cite", cites: ["c99"] }, { from: "independent", at: 1_006 });
  expect(unknownCite.ok).toBe(false);
  if (!unknownCite.ok) expect(unknownCite.error).toContain("c99");

  const self = appendDiscussionClaim(state, { to: "independent", act: "claim", text: "me" }, { from: "independent", at: 1_007 });
  expect(self.ok).toBe(false);
  if (!self.ok) expect(self.error).toContain("cannot address itself");

  const long = appendDiscussionClaim(state, { to: "evidence", act: "claim", text: "y".repeat(900) }, { from: "independent", at: 1_008 });
  expect(long.ok).toBe(true);
  if (long.ok) expect(long.claim!.text).toHaveLength(800);
});

test("a blocking objection ends immediately and stays visible in numbered output", () => {
  const first = appendDiscussionClaim(
    discussion(),
    { to: "critic", act: "objection", text: "This would violate the retention constraint.", blocking: true, replyTo: "c0" },
    { from: "evidence", at: 1_001 },
  );
  expect(first.ok).toBe(false);
  if (!first.ok) expect(first.error).toContain("c0");

  const base = appendDiscussionClaim(discussion(), { to: "critic", act: "claim", text: "Retain every record." }, { from: "evidence", at: 1_001 });
  expect(base.ok).toBe(true);
  if (!base.ok) throw new Error(base.error);
  const blocked = appendDiscussionClaim(
    base.state,
    { to: "evidence", act: "objection", text: "That violates the deletion constraint.", blocking: true, replyTo: "c1" },
    { from: "critic", at: 1_002 },
  );
  expect(blocked.ok).toBe(true);
  if (!blocked.ok) throw new Error(blocked.error);
  expect(blocked.state.status).toBe("blocking");
  expect(blocked.state.ending).toMatchObject({ ending: "blocking", unresolvedObjections: ["c2"] });
  expect(renderDiscussionRecord(blocked.state)).toContain("[c2]");
  expect(claimsAddressedTo(blocked.state, "evidence").map((claim) => claim.id)).toEqual(["c2"]);
});

test("round outcomes distinguish settled, deadlock and budget without using consensus", () => {
  let state = discussion({ ...cast, maxRounds: 3 });

  const a = appendDiscussionClaim(state, { to: "critic", act: "claim", text: "Position A" }, { from: "evidence", at: 1_001 });
  if (!a.ok) throw new Error(a.error);
  state = a.state;
  const b = appendDiscussionClaim(state, { to: "evidence", act: "claim", text: "Position B" }, { from: "critic", at: 1_002 });
  if (!b.ok) throw new Error(b.error);
  state = b.state;
  const roundVerdict = normalize({
    decision: "pass",
    reason: "round complete",
    roundSummary: { summary: "The cast split over A and B.", positions: { evidence: "A", critic: "B" } },
  })!;
  const one = closeDiscussionRound(state, { ...roundVerdict.roundSummary!, minutes: 2, cost: 0.2, at: 1_100 });
  expect(one.ok).toBe(true);
  if (!one.ok) throw new Error(one.error);
  state = one.state;
  expect(state.round).toBe(2);
  expect(state.status).toBe("running");

  const a2 = appendDiscussionClaim(state, { to: "critic", act: "claim", text: "Position A, refined with new evidence" }, { from: "evidence", at: 1_201 });
  if (!a2.ok) throw new Error(a2.error);
  state = a2.state;
  const b2 = appendDiscussionClaim(state, { to: "evidence", act: "claim", text: "Position B, unchanged" }, { from: "critic", at: 1_202 });
  if (!b2.ok) throw new Error(b2.error);
  state = b2.state;
  const two = closeDiscussionRound(
    state,
    { summary: "The same split remains.", positions: { evidence: "A", critic: "B" }, minutes: 2, cost: 0.2, at: 1_300 },
  );
  expect(two.ok).toBe(true);
  if (!two.ok) throw new Error(two.error);
  expect(two.state.status).toBe("deadlock");
  expect(two.state.ending?.split).toEqual([
    { participant: "evidence", position: "A" },
    { participant: "critic", position: "B" },
  ]);

  let settled = discussion({ ...cast, maxRounds: 2 });
  const claim = appendDiscussionClaim(settled, { to: "critic", act: "claim", text: "One stable conclusion" }, { from: "evidence", at: 2_001 });
  if (!claim.ok) throw new Error(claim.error);
  settled = claim.state;
  const closeOne = closeDiscussionRound(settled, { summary: "First pass.", minutes: 1, cost: 0.1, at: 2_100 });
  if (!closeOne.ok) throw new Error(closeOne.error);
  settled = closeOne.state;
  const closeTwo = closeDiscussionRound(settled, { summary: "No new claim.", minutes: 1, cost: 0.1, at: 2_200 });
  expect(closeTwo.ok).toBe(true);
  if (!closeTwo.ok) throw new Error(closeTwo.error);
  expect(closeTwo.state.status).toBe("settled");
  expect(closeTwo.state.ending?.reason).toContain("no new claim");

  let budget = discussion({ ...cast, maxRounds: 1 });
  const budgetClaim = appendDiscussionClaim(budget, { to: "critic", act: "claim", text: "Still moving" }, { from: "evidence", at: 3_001 });
  if (!budgetClaim.ok) throw new Error(budgetClaim.error);
  budget = budgetClaim.state;
  const closed = closeDiscussionRound(budget, { summary: "Not settled.", minutes: 2, cost: 0.2, at: 3_100 });
  expect(closed.ok).toBe(true);
  if (!closed.ok) throw new Error(closed.error);
  expect(closed.state.status).toBe("budget");
  expect(closed.state.ending?.reason).toContain("1/1 rounds used");
});

test("an explicitly unresolved objection permits settlement; an unrecorded one does not", () => {
  let state = discussion({ ...cast, maxRounds: 2 });
  const objection = appendDiscussionClaim(
    state,
    { to: "critic", act: "objection", text: "The source may be stale.", replyTo: "c0" },
    { from: "evidence", at: 4_001 },
  );
  expect(objection.ok).toBe(false);

  const claim = appendDiscussionClaim(state, { to: "critic", act: "claim", text: "The source is current." }, { from: "evidence", at: 4_001 });
  expect(claim.ok).toBe(true);
  if (!claim.ok) throw new Error(claim.error);
  state = claim.state;
  const object = appendDiscussionClaim(state, { to: "evidence", act: "objection", text: "The source may be stale.", replyTo: "c1" }, { from: "critic", at: 4_002 });
  expect(object.ok).toBe(true);
  if (!object.ok) throw new Error(object.error);
  state = object.state;
  const first = closeDiscussionRound(state, { summary: "The objection is open.", minutes: 1, cost: 0.1, at: 4_100 });
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error(first.error);
  expect(first.state.status).toBe("running");

  const second = closeDiscussionRound(first.state, {
    summary: "The chair records the objection as unresolved.",
    unresolvedObjections: ["c2"],
    minutes: 1,
    cost: 0.1,
    at: 4_200,
  });
  expect(second.ok).toBe(true);
  if (!second.ok) throw new Error(second.error);
  expect(second.state.status).toBe("settled");
  expect(second.state.ending?.unresolvedObjections).toEqual(["c2"]);
});

test("participant swaps are explicit, auditable and reject an ineligible replacement", () => {
  const closed = { ok: true as const, state: deadlocked() };

  const replacement = participant("critic", "codex", "fresh critic", ["safety"]);
  const swapped = swapDiscussionParticipant(closed.state, "critic", replacement, "the previous critic is unavailable", {
    harnesses: ["codex", "omp"],
  });
  expect(swapped.ok).toBe(true);
  if (!swapped.ok) throw new Error(swapped.error);
  expect(swapped.state.renewals).toBe(1);
  expect(swapped.state.cast.find((p) => p.key === "critic")).toMatchObject({ harness: "codex", role: "fresh critic" });
  expect(swapped.state.swaps.at(-1)).toMatchObject({
    from: "critic",
    to: "critic",
    fromHarness: "omp",
    toHarness: "codex",
    reason: "the previous critic is unavailable",
  });

  const ineligible = swapDiscussionParticipant(
    closed.state,
    "critic",
    participant("critic", "paused", "fresh critic", ["safety"]),
    "swap to an unavailable harness",
    { harnesses: [{ id: "codex", routes: ["explore"], readOnly: true }, { id: "paused", available: false }] },
  );
  expect(ineligible.ok).toBe(false);
  if (!ineligible.ok) expect(ineligible.error).toContain("unavailable");

  const noCastChange = renewDiscussion(closed.state, closed.state.cast, "nothing changed");
  expect(noCastChange.ok).toBe(false);
  if (!noCastChange.ok) expect(noCastChange.error).toContain("must change");

  expect(discussionPlanKey(2, "critic")).toBe("d2:critic");
});

test("discussion journal events replay to the same durable state and ignore duplicate ids", () => {
  let state = discussion();
  const events = recordDiscussionTransition("t_root", null, null, state);
  expect(events.map((event) => event.event.kind)).toEqual(["discussion"]);

  const claim = appendDiscussionClaim(state, { to: "critic", act: "claim", text: "A durable claim." }, { from: "evidence", at: 6_001 });
  if (!claim.ok) throw new Error(claim.error);
  const before = state;
  state = claim.state;
  recordDiscussionTransition("t_root", null, before, state);

  const closed = closeDiscussionRound(state, { summary: "First round.", minutes: 1, cost: 0.1, at: 6_100 });
  if (!closed.ok) throw new Error(closed.error);
  const beforeClose = state;
  state = closed.state;
  recordDiscussionTransition("t_root", null, beforeClose, state);

  const stored = db().events("t_root");
  const replayed = replayDiscussion(stored)!;
  expect(replayed).toMatchObject({
    id: state.id,
    question: state.question,
    round: 2,
    status: "running",
    cast: state.cast,
    used: { minutes: 1, cost: 0.1 },
  });
  expect(replayed.claims).toEqual(state.claims);
  expect(replayed.rounds).toEqual(state.rounds);
  expect(loadDiscussion("t_root")).toEqual(replayed);

  const claimEvents = stored.filter((row) => row.event.kind === "claim");
  db().event("t_root", null, claimEvents[0]!.event);
  expect(replayDiscussion(db().events("t_root"))!.claims).toEqual(state.claims);

  const rendered = renderDiscussionRecord(replayed);
  expect(rendered).toContain("## Numbered claims");
  expect(rendered).toContain("[c1]");
  expect(rendered).toContain("A durable claim.");

  const replanned = createDiscussion("t_root", cast, { id: "d_replanned", question: "What changed?" });
  recordDiscussionTransition("t_root", null, null, replanned);
  expect(loadDiscussion("t_root")?.id).toBe("d_replanned");
  expect(loadDiscussion("t_root", state.id)?.claims).toEqual(state.claims);
});

test("a later answer clears an objection previously recorded unresolved", () => {
  const state = discussion({ ...cast, maxRounds: 3 });
  const objection = appendDiscussionClaim(state, { to: "evidence", act: "objection", text: "The sample could be biased." }, { from: "critic" });
  if (!objection.ok) throw new Error(objection.error);
  const first = closeDiscussionRound(objection.state, { summary: "Open objection", unresolvedObjections: ["c1"] });
  if (!first.ok) throw new Error(first.error);
  const response = { to: "critic", act: "answer" as const, text: "The sample was randomized.", replyTo: "c1" };
  const answer = appendDiscussionClaim(first.state, response, { from: "evidence" });
  if (!answer.ok) throw new Error(answer.error);
  const second = closeDiscussionRound(answer.state, { summary: "Response recorded" });
  if (!second.ok) throw new Error(second.error);
  const repeated = appendDiscussionClaim(second.state, response, { from: "evidence" });
  if (!repeated.ok) throw new Error(repeated.error);
  const final = closeDiscussionRound(repeated.state, { summary: "No new evidence" });
  if (!final.ok) throw new Error(final.error);
  expect(final.state.ending).toMatchObject({ ending: "settled", unresolvedObjections: [] });
});

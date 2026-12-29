import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { openCard } from "../src/engine/host";
import { answerCard, message } from "../src/engine/tasks";
import { attemptById, markRunning, openAttempt, revokeAttempt, sweepAttempts } from "../src/engine/attempt";
import { candidateDigest, candidateOf, candidateToken, parseCandidateToken, sameCandidate } from "../src/engine/candidate";
import { outputs } from "../src/bots/ephemeral";
import { loadHarnesses } from "../src/harness/registry";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * M9.5: a decision about one candidate is not a decision about the next one.
 *
 * The seventh recheck accepted the batch isolation and the multi-source delegation, and found the same
 * mistake one level down: a person answered a review card about candidate A, a newer attempt staged
 * candidate B before the answer was processed, and A's decision approved B — because the event carried
 * "a person asked for the check" and nothing about *which* check.
 *
 * The candidate's identity is now the pair (producer attempt, content digest): pinned on the card, kept
 * on the answer, compared once at the door. Nothing here re-derives it from what the task happens to hold
 * when the turn runs.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };

let home = "";
const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m95-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "5";
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
});

afterEach(() => resetFlags());

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

const empty = () => ({ acceptance: [] as [], constraints: [] as [], artifacts: [] as [] });
const notices = (parentId: string | null) => (parentId ? db().inbox(parentId).filter((entry) => entry.kind === "child").length : 0);
const findings = (taskId: string) => outputs(taskId).length;

/** A root task with no parent: the reviewer's own shape, and the simplest place to stage a candidate. */
function task(name: string): { id: string } {
  const created = createTask({ goal: `inspect ${name}`, route: "explore", effort: "quick", cwd: home, contract: empty() });
  return { id: created.id };
}

/** Stages a candidate produced by a fresh attempt, and withdraws that attempt. */
function stage(id: string, label: "A" | "B"): string {
  const attempt = openAttempt(db().task(id)!, Date.now(), `the attempt that produced candidate ${label}`);
  markRunning(attempt.attemptId, `synthetic-${label}`);
  db().patchTask(id, {
    meta: { ...db().task(id)!.meta, pendingResult: `Candidate ${label} for the local review`, pendingAttempt: attempt.attemptId, pendingSince: String(Date.now()) },
  });
  revokeAttempt(id, `withdraw ${label}`);
  return attempt.attemptId;
}

/** The review card as the engine draws it: its data carries the candidate it is about. */
function reviewCard(id: string, ordinary = false): string {
  db().transition(id, ["queued"], "blocked", {}, "review unavailable");
  const card = openCard({
    taskId: id,
    kind: "blocked",
    title: "Review unavailable",
    body: "Retry review of candidate A",
    options: [{ id: "retry", label: "Try again" }],
    allowText: false,
    data: { ...(ordinary ? {retryCheckpoint:'verify'} : {retryPlanReview:'1'}), ...(candidateToken(candidateOf(db().task(id)!.meta)) ? { retryCandidate: candidateToken(candidateOf(db().task(id)!.meta))! } : {}) },
  });
  return card.id;
}

const drain = async (id: string): Promise<void> => {
  const batch = db().claimInbox(id);
  await wake(id, batch);
  db().finishInbox(batch.map((event) => event.id));
};

test('ordinary review retry keeps the person and candidate binding even when a plan review was not requested', async () => {
  const {id} = task('ordinary');
  const attemptId = stage(id,'A');
  const cardId = reviewCard(id,true);
  answerCard(cardId,'retry',null,me);
  const event = db().inbox(id).find(e=>e.kind==='verify')!;
  expect(event.payload.initiator).toBe('person');
  expect(parseCandidateToken(event.payload.candidate)?.attemptId).toBe(attemptId);
  await drain(id);
  expect(db().task(id)?.result).toBe('Candidate A for the local review');
});

test("a decision about candidate A, processed while A is still the candidate, publishes A", async () => {
  const { id } = task("same");
  const a = stage(id, "A");
  const cardId = reviewCard(id);
  expect(parseCandidateToken(db().card(cardId)!.data?.retryCandidate)).toEqual({ attemptId: a, digest: candidateDigest("Candidate A for the local review") });
  answerCard(cardId, "retry", null, me);
  await drain(id);
  const after = db().task(id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("Candidate A for the local review");
  expect(attemptById(a)!.state).toBe("revoked");
  expect(after.meta.pendingResult).toBeUndefined();
});

test("A's decision cannot publish candidate B, clear B's candidate or close B's attempt", async () => {
  const { id } = task("changed");
  const a = stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  // Before the event is processed, a newer attempt stages its own candidate and is withdrawn.
  const b = stage(id, "B");
  const bCandidate = candidateOf(db().task(id)!.meta)!;
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).toBeNull();
  expect(after.status).toBe("blocked");
  // B keeps its candidate and its attempt; only A's decision was refused.
  expect(candidateOf(after.meta)).toEqual(bCandidate);
  expect(attemptById(b)!.state).toBe("revoked");
  expect(attemptById(a)!.state).toBe("revoked");
  expect(db().events(id).some((entry) => entry.event.kind === "permit" && (entry.event as { reason?: string }).reason?.includes("was about"))).toBe(true);
  expect(findings(id)).toBe(0);
});

test("A's decision meeting B does not swallow a message that arrived with it", async () => {
  const { id } = task("changed-with-note");
  stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  stage(id, "B");
  message(id, "Use a larger font for the next table.", "push", me);
  await drain(id);
  const after = db().task(id)!;
  // B is not published; the note was handled as its own turn and answered by the harness.
  expect(after.result).not.toBe("Candidate B for the local review");
  expect(after.result).toBe("null harness reply.");
  expect(db().notes(id, "queued")).toHaveLength(0);
  expect(findings(id)).toBe(0);
});

test("the same mismatch is refused when the newer candidate's attempt is still live", async () => {
  const { id } = task("changed-live");
  stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  const live = openAttempt(db().task(id)!, Date.now(), "a newer attempt that is still running");
  markRunning(live.attemptId, "synthetic-live");
  db().patchTask(id, { meta: { ...db().task(id)!.meta, pendingResult: "Candidate B for the local review", pendingAttempt: live.attemptId, pendingSince: String(Date.now()) } });
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).toBeNull();
  // A live attempt owns the task: it is not parked under it, and it is not closed.
  expect(after.status).toBe("queued");
  expect(attemptById(live.attemptId)!.state).toBe("running");
  expect(candidateOf(after.meta)).toEqual({ attemptId: live.attemptId, digest: candidateDigest("Candidate B for the local review") });
});

test("a person asking again about candidate B explicitly still publishes B", async () => {
  const { id } = task("explicit-b");
  stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  const b = stage(id, "B");
  // A second, later decision — this one made while B is the candidate, with no binding of its own.
  db().enqueue(id, "verify", { initiator: "person" }, `retry-b:${b}`);
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).toBe("Candidate B for the local review");
  expect(after.status).toBe("done");
  expect(attemptById(b)!.state).toBe("revoked");
});

test("a restart still publishes the candidate its swept attempt produced", async () => {
  const { id } = task("restart");
  const a = stage(id, "A");
  // The producer is swept rather than withdrawn: the process died, nothing was decided.
  db().db.query("UPDATE task_attempt SET state = 'issued', closed_at = NULL, reason = 'issued' WHERE attempt_id = ?").run(a);
  expect(sweepAttempts()).toBeGreaterThan(0);
  db().transition(id, ["blocked"], "queued", {}, "recovering after a restart");
  db().enqueue(id, "verify", {});
  await drain(id);
  const after = db().task(id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("Candidate A for the local review");
});

test("the mixed-batch isolation from M9.4 still holds: an engine verify with a person's note publishes neither", async () => {
  const { id } = task("mixed");
  stage(id, "A");
  db().enqueue(id, "verify", {});
  message(id, "Please use a larger font for the next table.", "push", me);
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).not.toBe("Candidate A for the local review");
  // The note's own turn answered it; the stale candidate contributed nothing.
  expect(after.result).toBe("null harness reply.");
});

test("a task with a parent is told exactly once when the decision is about a different candidate", async () => {
  const parent = createTask({ goal: "inspect the summaries", route: "explore", effort: "quick", cwd: home });
  mkdirSync(join(home, "child", "work"), { recursive: true });
  const child = createTask({ goal: "review me", route: "explore", effort: "quick", cwd: join(home, "child", "work"), parent: db().task(parent.id)!, contract: empty() });
  const id = child.id;
  stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  stage(id, "B");
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).toBeNull();
  expect(notices(parent.id)).toBe(1);
  expect(findings(id)).toBe(0);
});

test("candidate identity is the producer plus the text, not the producer alone", () => {
  const first = { attemptId: "ta_1", digest: candidateDigest("one version") };
  const second = { attemptId: "ta_1", digest: candidateDigest("another version") };
  expect(first.digest).not.toBe(second.digest);
  expect(sameCandidate(first, second)).toBe(false);
  expect(sameCandidate(first, { ...first })).toBe(true);
  expect(sameCandidate(first, null)).toBe(false);
  // The token round-trips, and a malformed one is nothing rather than a wildcard.
  expect(parseCandidateToken(candidateToken(first))).toEqual(first);
  expect(parseCandidateToken("ta_1")).toBeNull();
  expect(parseCandidateToken("ta_1:short")).toBeNull();
  expect(parseCandidateToken(undefined)).toBeNull();
});

// ── the combination the seventh recheck's follow-up probe reproduced ──────────────────

test("the same producer with edited content is a different candidate, and is not approved", async () => {
  const { id } = task("same-attempt-edit");
  const a = stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  // Same attempt, different text: the digest is what makes this a different candidate.
  db().patchTask(id, { meta: { ...db().task(id)!.meta, pendingResult: "Candidate A edited" } });
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).toBeNull();
  expect(after.meta.pendingResult).toBe("Candidate A edited");
  expect(attemptById(a)!.state).toBe("revoked");
});

test("a live replacement attempt is not borrowed by the stale decision, and the message beside it is answered", async () => {
  const { id } = task("live-note");
  stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  // B is staged and **still running**: the stale decision must not publish it, and must not close it either.
  const live = openAttempt(db().task(id)!, Date.now(), "a newer attempt that is still running");
  markRunning(live.attemptId, "synthetic-live");
  db().patchTask(id, { meta: { ...db().task(id)!.meta, pendingResult: "Candidate B for the local review", pendingAttempt: live.attemptId, pendingSince: String(Date.now()) } });
  message(id, "Use a larger font for the next table.", "push", me);
  await drain(id);
  const after = db().task(id)!;
  // The stale decision published nothing: the answer belongs to the message's own turn.
  expect(after.result).not.toBe("Candidate B for the local review");
  expect(after.result).toBe("null harness reply.");
  expect(db().notes(id, "queued")).toHaveLength(0);
  expect(db().events(id).some((entry) => entry.event.kind === "permit" && (entry.event as { reason?: string }).reason?.includes("was about"))).toBe(true);
});

test("a revoked replacement attempt is not published either, and the message beside it is answered", async () => {
  const { id } = task("revoked-note");
  stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  const b = stage(id, "B");
  message(id, "Use a larger font for the next table.", "push", me);
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).not.toBe("Candidate B for the local review");
  expect(after.result).toBe("null harness reply.");
  expect(attemptById(b)!.state).toBe("revoked");
  expect(db().notes(id, "queued")).toHaveLength(0);
});

test("a stale decision with nothing beside it leaves a live attempt alone and does not park the task under it", async () => {
  const { id } = task("live-alone");
  stage(id, "A");
  const cardId = reviewCard(id);
  answerCard(cardId, "retry", null, me);
  const live = openAttempt(db().task(id)!, Date.now(), "a newer attempt that is still running");
  markRunning(live.attemptId, "synthetic-live-alone");
  db().patchTask(id, { meta: { ...db().task(id)!.meta, pendingResult: "Candidate B for the local review", pendingAttempt: live.attemptId, pendingSince: String(Date.now()) } });
  await drain(id);
  const after = db().task(id)!;
  expect(after.result).toBeNull();
  expect(after.status).not.toBe("blocked");
  expect(attemptById(live.attemptId)!.state).toBe("running");
  expect(candidateOf(after.meta)).toEqual({ attemptId: live.attemptId, digest: candidateDigest("Candidate B for the local review") });
});

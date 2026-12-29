import { describe, expect, test } from "bun:test";
import { parsePersonArchive } from "../scripts/replay-person";
import { evaluateHistory } from "../evals/embedding/history";

/**
 * Synthetic archives only. No personal snapshot is read, and the assertions inspect aggregate
 * counts, never message text or identifiers.
 */

type Seed = {
  id: number;
  ts: number;
  text: string;
  conversation: string | null;
  decision?: "new" | "continue";
};

function row(seed: Seed) {
  const frame = seed.conversation
    ? JSON.stringify({
      decision: seed.decision ?? "new",
      taskId: seed.conversation,
      reason: seed.decision === "continue" ? "followup" : "new",
      confidence: 0.95,
    })
    : null;
  return {
    id: seed.id,
    ts: seed.ts,
    author: "person",
    kind: "say",
    task_id: seed.conversation,
    card_id: null,
    pointer: seed.conversation ? `task:${seed.conversation}` : null,
    delivery: "sent",
    frame,
    trace_id: null,
    conversation_id: seed.conversation,
    quote: null,
    text: seed.text,
    attachments: null,
  };
}

function evaluate(seeds: readonly Seed[]) {
  return evaluateHistory(parsePersonArchive(seeds.map((seed) => JSON.stringify(row(seed))).join("\n") + "\n"));
}

describe("embedding history recall", () => {
  test("ranks earlier same-conversation messages above recency and excludes standalone rows and commands", () => {
    const report = evaluate([
      { id: 1, ts: 100, text: "alpha planning notes", conversation: "a" },
      { id: 2, ts: 200, text: "standalone aside", conversation: null },
      { id: 3, ts: 300, text: "beta garden planting", conversation: "b" },
      { id: 4, ts: 400, text: "alpha planning followup", conversation: "a", decision: "continue" },
      { id: 5, ts: 500, text: "/alpha command", conversation: "a", decision: "continue" },
      { id: 6, ts: 600, text: "beta garden followup", conversation: "b", decision: "continue" },
    ]);

    expect(report.rows).toBe(6);
    expect(report.followups).toBe(2);
    expect(report.scored).toBe(2);
    expect(report.skippedNoCandidates).toBe(0);
    expect(report.excluded).toEqual({ standaloneRows: 1, commandRows: 1, commandFollowups: 1 });
    expect(report.candidates).toMatchObject({ queries: 2, total: 5, min: 2, p50: 2, max: 3, mean: 2.5 });
    expect(report.local).toEqual({ queries: 2, hitsAt1: 2, hitsAt5: 2, recallAt1: 1, recallAt5: 1 });
    expect(report.recency).toEqual({ queries: 2, hitsAt1: 0, hitsAt5: 2, recallAt1: 0, recallAt5: 1 });
    expect(report.leakage).toEqual({ candidatesFromFuture: 0 });
    expect(report.method).toContain("earlier");
    expect(report.caveat).toContain("does not measure answer quality");

    const aggregate = JSON.stringify(report);
    for (const text of ["alpha", "beta", "garden", "planning", "standalone aside"]) {
      expect(aggregate).not.toContain(text);
    }
  });

  test("boundary: at most two later rounds never enter an earlier candidate pool", () => {
    const base: Seed[] = [
      { id: 1, ts: 100, text: "alpha first", conversation: "a" },
      { id: 2, ts: 200, text: "alpha follow", conversation: "a", decision: "continue" },
    ];
    const first = evaluate(base);
    expect(first.followups).toBe(1);
    expect(first.scored).toBe(1);
    expect(first.candidates).toMatchObject({ total: 1, min: 1, max: 1 });
    expect(first.local.hitsAt1).toBe(1);
    expect(first.recency.hitsAt1).toBe(1);

    // Round one appends an identical message to another conversation. If future rows leaked into
    // the pool, it would outrank the only prior turn and the first follow-up would be missed.
    const roundOne = evaluate([
      ...base,
      { id: 3, ts: 300, text: "alpha follow", conversation: "b" },
    ]);
    expect(roundOne.followups).toBe(1);
    expect(roundOne.scored).toBe(1);
    expect(roundOne.candidates).toMatchObject({ total: 1, min: 1, max: 1 });
    expect(roundOne.local.hitsAt1).toBe(1);
    expect(roundOne.leakage.candidatesFromFuture).toBe(0);

    // Round two adds one more follow-up; its pool contains exactly the three earlier messages.
    const roundTwo = evaluate([
      ...base,
      { id: 3, ts: 300, text: "alpha follow", conversation: "b" },
      { id: 4, ts: 400, text: "alpha first follow two", conversation: "a", decision: "continue" },
    ]);
    expect(roundTwo.followups).toBe(2);
    expect(roundTwo.scored).toBe(2);
    expect(roundTwo.candidates).toMatchObject({ queries: 2, total: 4, min: 1, max: 3 });
    expect(roundTwo.local.hitsAt5).toBe(2);
    expect(roundTwo.recency.hitsAt5).toBe(2);
    expect(roundTwo.leakage.candidatesFromFuture).toBe(0);
  });
});

import { expect, test } from "bun:test";
import type { Effort, Role } from "../src/types";
import { canStartLane, laneOf, type LaneCounts } from "../src/wake/worker";

const task = (effort: Effort, role: Role, meta: Record<string, string> = {}) => ({ effort, role, meta });
const counts = (quick: number, heavy: number): LaneCounts => ({ quick, heavy });

test("laneOf keeps quick work separate from engine and heavier work", () => {
  expect(laneOf(task("quick", "explore"))).toBe("quick");
  expect(laneOf(task("quick", "build", { watch: "7" }))).toBe("quick");
  expect(laneOf(task("quick", "chat"))).toBe("quick");
  expect(laneOf(task("quick", "verify"))).toBe("heavy");
  expect(laneOf(task("quick", "chair"))).toBe("heavy");
  expect(laneOf(task("quick", "tune"))).toBe("heavy");
  expect(laneOf(task("quick", "explore", { kind: "self-review" }))).toBe("heavy");
  expect(laneOf(task("standard", "explore"))).toBe("heavy");
  expect(laneOf(task("deep", "explore", { watch: "7" }))).toBe("heavy");
});

test("a saturated heavy lane leaves a quick slot available", () => {
  expect(canStartLane(counts(0, 1), "heavy", 3)).toBe(true);
  expect(canStartLane(counts(0, 2), "heavy", 3)).toBe(false);
  expect(canStartLane(counts(0, 2), "quick", 3)).toBe(true);
  expect(canStartLane(counts(1, 2), "quick", 3)).toBe(false);
  expect(canStartLane(counts(1, 2), "heavy", 3)).toBe(false);
});

test("a fifth conversation can answer while four heavy tasks run, a sixth waits", () => {
  expect(canStartLane(counts(0, 4), "quick", 5)).toBe(true);
  expect(canStartLane(counts(0, 4), "heavy", 5, true)).toBe(true);
  expect(canStartLane(counts(0, 5), "heavy", 5, true)).toBe(false);
  expect(canStartLane(counts(1, 4), "quick", 5)).toBe(false);
  expect(canStartLane(counts(5, 0), "heavy", 5)).toBe(false);
});

test("the quick reservation and total cap adapt to concurrency", () => {
  expect(canStartLane(counts(0, 0), "heavy", 1)).toBe(true);
  expect(canStartLane(counts(1, 0), "quick", 1)).toBe(false);
  expect(canStartLane(counts(0, 2), "heavy", 4)).toBe(true);
  expect(canStartLane(counts(0, 3), "heavy", 4)).toBe(false);
  expect(canStartLane(counts(1, 3), "quick", 4)).toBe(false);
});

import { beforeEach, describe, expect, test } from "bun:test";
import { BOUNDS } from "../src/config";
import { createTask } from "../src/engine/create";
import { planWorkHeadroom } from "../src/engine/plan-discussion";
import { Store, useStore } from "../src/store";

describe("planned worker headroom", () => {
  beforeEach(() => useStore(new Store(":memory:")));

  test("ordinary plan workers leave one synthesis run and all declared reviews in the root pool", () => {
    const parent = createTask({
      goal: "Complete a planned task",
      route: "explore",
      effort: "deep",
      contract: {
        acceptance: [
          { id: "overall", kind: "judge", rubric: "The full plan is complete" },
          { id: "support", kind: "support", minSupport: 0.8 },
        ],
        artifacts: [],
        constraints: [],
      },
    });
    const child = createTask({
      goal: "Read one source",
      route: "explore",
      effort: "standard",
      parent,
      planKey: "0:source",
    });

    expect(planWorkHeadroom(child)).toEqual({
      toolCalls: BOUNDS.quick.toolCalls + 2 * 5,
      minutes: BOUNDS.quick.minutes + 2,
      cost: BOUNDS.quick.cost + 2 * BOUNDS.quick.cost,
    });
  });

  test("an ordinary child without a plan key does not reserve plan-closing budget", () => {
    const parent = createTask({ goal: "Parent", route: "explore", effort: "deep" });
    const child = createTask({ goal: "Child", route: "explore", effort: "standard", parent });
    expect(planWorkHeadroom(child)).toBeUndefined();
  });
});

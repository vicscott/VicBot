import { expect, test } from "bun:test";
import { needIntent } from "../ui/features/task/needs";

const need = (over: { cardId?: string | null; source?: "card" | "status"; label?: string } = {}) => ({
  cardId: null,
  source: "status" as const,
  label: "waiting_input",
  ...over,
});

test("a card is the only Waiting row that opens a card", () => {
  expect(needIntent(need({ cardId: "c1", source: "card", label: "approval" }))).toBe("card");
  expect(needIntent(need({ cardId: "c1", source: "status", label: "waiting_input" }))).toBe("card");
  expect(needIntent(need({ source: "card", label: "route" }))).toBe("card");
});

test("a waiting status replies in the conversation, while a final status is read-only", () => {
  for (const label of ["needs_route", "waiting_approval", "waiting_input"]) expect(needIntent(need({ label }))).toBe("reply");
  for (const label of ["blocked", "failed"]) expect(needIntent(need({ label }))).toBe("record");
});

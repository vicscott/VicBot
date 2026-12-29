import type { DecisionItem } from "../../../src/types";

/** The host orders starred and unstarred items separately. */
export function moveDirections(items: Pick<DecisionItem, "important">[], index: number) {
  return (["up", "down"] as const).filter((dir) => items[index] && items[index + (dir === "up" ? -1 : 1)]?.important === items[index]?.important);
}

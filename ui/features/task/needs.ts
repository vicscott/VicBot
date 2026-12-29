import type { Need } from "../../../src/engine/team";

/** What a row in the Waiting strip can actually do. */
export type NeedIntent = "card" | "reply" | "record";

/**
 * A card has a real answer form. A status that waits on the person is answered in the conversation.
 * A final status has nothing to answer, so it stays read-only and only points at the record.
 */
export function needIntent(need: Pick<Need, "cardId" | "source" | "label">): NeedIntent {
  if (need.cardId || need.source === "card") return "card";
  return need.label === "blocked" || need.label === "failed" ? "record" : "reply";
}

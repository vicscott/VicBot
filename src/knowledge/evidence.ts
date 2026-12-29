import type { MemoryOrigin } from "../types";
import type { RetrievalHit } from "./retrieve";

/** Locators identify a fragment within an already authorized source. They never grant access. */
export interface EvidenceLocator {
  sourceId: string;
  version: string;
  capturedAt?: number;
  group?: { activityId: string; sessionId?: string };
  fragment?: { kind: "page"; page: number }
    | { kind: "time"; startMs: number; endMs: number }
    | { kind: "region"; x: number; y: number; width: number; height: number };
}

/** Authorship is independent of whether a record is current, true or adopted as a decision. */
export type Evidence = (
  | { layer: "memory"; origin: "person" | "host"; record: "message"; sampleStatement?: "initial" | "correction" }
  | { layer: "memory"; origin: MemoryOrigin; record: "note"; version: number }
  | { layer: "knowledge"; origin: "synthesis"; record: "wiki"; version: number }
  | { layer: "knowledge"; origin: "confirmed-term" | "inferred-term"; record: "concept"; version?: number }
  | { layer: "source"; origin: "external"; record: "source"; version?: number }
) & { locator?: EvidenceLocator };

export interface EvidenceLink {
  relation: "cites" | "recorded-from" | "corrects";
  targetId: string;
}

/** Only materialize edges within the final, authorized, budgeted result. Never expand a grant
 * by following a reference or return a hidden identifier when the target was not retrieved. */
export function linkEvidence(hits: RetrievalHit[], references: Map<RetrievalHit, EvidenceLink[]>): void {
  const visible = new Set(hits.map(hit => hit.id));
  for (const hit of hits) {
    const links = references.get(hit)?.filter(link => link.targetId !== hit.id && visible.has(link.targetId));
    if (links?.length) hit.links = links;
  }
}

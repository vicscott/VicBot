/**
 * Optional source health supplied by an integration.
 *
 * The answer path can read messages and saved sources without the knowledge graph. When the graph or
 * a semantic index is disabled, that is a gap in what was searched, not proof that the record has
 * nothing. An integration that can observe those sources registers a provider here; until it does,
 * the local full-text paths report only what they actually read.
 */
import { flag } from "../flags";
import { knowledgeGraphAvailable } from "../knowledge/graph";
import type { AnswerSourceStatus } from "./types";

export type AnswerSourceStatusSource = () => readonly AnswerSourceStatus[];

let provider: AnswerSourceStatusSource | null = null;

export function setAnswerSourceStatusSource(next: AnswerSourceStatusSource | null): void {
  provider = next;
}

export function configuredSourceStatus(): AnswerSourceStatus[] {
  if (!provider) {
    if (!flag("knowledge.graph")) return [{ source: "graph", status: "not-attempted", detail: "knowledge.graph is off" }];
    return knowledgeGraphAvailable() ? [] : [{ source: "graph", status: "unavailable", detail: "the knowledge graph could not be read" }];
  }
  try {
    return [...provider()];
  } catch {
    // A status probe that fails is not evidence the source was read. Report the uncertainty.
    return [{ source: "graph", status: "unavailable", detail: "the graph status could not be checked" }];
  }
}

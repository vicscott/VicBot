/**
 * Which delivered answer a short-term finding came from, and what the check said about it.
 *
 * The binding is recorded once, at delivery, and keyed by the reply row: the row that was written is
 * the only thing a reader can point at, and the run that wrote it is the only thing the check compared.
 * Nothing here reads `task.result` — a task keeps one result, and a conversation keeps every answer it
 * delivered, so "the task's result" marks the newest row and misses the older ones (or the reverse).
 */
import { createHash } from "node:crypto";
import { db } from "./store";

/** A bounded digest of an answer: enough to identify it, not a copy of it. */
export function hashAnswer(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);
}

export interface DeliveryObservation {
  answerHash: string;
  runId: string | null;
  verdict: "consistent" | "conflict" | "not-applicable" | "unknown";
  /** The figure the record held as current, and the one the answer asserted instead. */
  current: string | null;
  stated: string | null;
}

/** Kinds that mean "the answer asserted a figure the record does not support for this decision". */
const ASSERTED = new Set(["superseded-as-current", "other-figure", "negated"]);

/** The first figure in `quote` that is not the current value; a page number is unlikely here. */
function figureIn(quote: string, current: string | null): string | null {
  for (const match of quote.matchAll(/\d+(?:\.\d+)?/g)) {
    if (match[0] !== current) return match[0];
  }
  return null;
}

interface LedgerRow {
  run_id: string | null;
  detail: string;
}

function parseDetail(row: LedgerRow): Record<string, unknown> | null {
  try {
    return JSON.parse(row.detail) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Record that this reply row delivered this answer.
 *
 * Called where the row is written, because only there are the row and the text known together. The run
 * is resolved from the check's own rows over this task and its children: one run means it can be
 * named, several runs that produced identical words cannot be told apart and are recorded as unknown
 * rather than guessed.
 */
export function linkDeliveredAnswer(input: {
  threadId: number; taskId: string; answer: string; children?: readonly string[];
  producer?: { runId: string; attemptId: string };
}): void {
  try {
    const hash = hashAnswer(input.answer);
    // An executor knows which attempt produced the answer. Do not guess from matching prose
    // or fall back to another run if the named execution cannot be verified.
    const producer = input.producer;
    const run = producer ? db().run(producer.runId) : null;
    const scope = [input.taskId, ...(input.children ?? [])];
    const marks = scope.map(() => "?").join(", ");
    const candidates = (producer
      ? db().db.query("SELECT run_id, detail FROM ledger WHERE action = 'answer.consistency' AND task_id = ? AND run_id = ? ORDER BY id DESC LIMIT 4")
          .all(input.taskId, producer.runId)
      : db().db.query(`SELECT run_id, detail FROM ledger WHERE action = 'answer.consistency' AND task_id IN (${marks}) ORDER BY id DESC LIMIT 60`)
          .all(...scope)) as LedgerRow[];
    const runs = new Set<string>();
    for (const row of candidates) {
      const detail = parseDetail(row);
      if (detail?.answerHash !== hash) continue;
      if (producer && (run?.id !== producer.runId || run.taskId !== input.taskId || run.status !== "ended" ||
          run.attemptId !== producer.attemptId || detail.attribution !== "this-run")) continue;
      if (row.run_id) runs.add(row.run_id);
    }
    // Zero runs: the check never saw this text (an old record, or a run that skipped the check). One
    // run: the binding is exact. More than one: the same words were compared against different inputs,
    // and no record says which of them this row repeated.
    const runId = runs.size === 1 ? [...runs][0]! : null;
    db().ledger({
      taskId: input.taskId,
      runId,
      action: "answer.delivered",
      initiator: "engine",
      device: null,
      detail: { threadId: input.threadId, answerHash: hash, ambiguous: runs.size > 1, runs: [...runs].slice(0, 4) },
    });
  } catch {
    // A binding failure must not change what was delivered.
  }
}

/**
 * The observation recorded for exactly this reply row, or null.
 *
 * Three bounded reads, each of them by an identifier the record already holds: the delivery row, the
 * run it names, and that run's check row whose digest must still equal the delivered answer's.
 */
export function observationForReport(taskId: string, threadId: number): DeliveryObservation | null {
  if (!taskId || !threadId) return null;
  try {
    const deliveries = db()
      .db.query("SELECT run_id, detail FROM ledger WHERE task_id = ? AND action = 'answer.delivered' ORDER BY id DESC LIMIT 20")
      .all(taskId) as LedgerRow[];
    const match = deliveries.map((row) => ({ row, detail: parseDetail(row) })).find((entry) => Number(entry.detail?.threadId) === threadId);
    if (!match) return null;
    const runId = match.row.run_id;
    const hash = String(match.detail?.answerHash ?? "");
    if (!runId || !hash) return null;
    const observations = db()
      .db.query("SELECT run_id, detail FROM ledger WHERE action = 'answer.consistency' AND run_id = ? ORDER BY id DESC LIMIT 4")
      .all(runId) as LedgerRow[];
    for (const row of observations) {
      const detail = parseDetail(row);
      if (detail?.answerHash !== hash) continue;
      const decisions = Array.isArray(detail.decisions) ? (detail.decisions as { state?: string; value?: string }[]) : [];
      const findings = Array.isArray(detail.findings) ? (detail.findings as { kind?: string; quote?: string }[]) : [];
      const current = decisions.find((decision) => decision.state === "current")?.value ?? null;
      const asserted = findings.find((finding) => ASSERTED.has(String(finding.kind)));
      return {
        runId,
        answerHash: hash,
        verdict: (detail.verdict as DeliveryObservation["verdict"]) ?? "unknown",
        current,
        stated: asserted ? figureIn(String(asserted.quote ?? ""), current) : null,
      };
    }
  } catch {
    // A lookup failure must not change what a topic says; it only means "no observation found".
  }
  return null;
}

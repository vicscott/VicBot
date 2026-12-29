/**
 * The background pass that keeps the record and the screen in step.
 *
 * It does two things and nothing else. When a subject gains a newer version while a step waits on an
 * older one, the waiting question is moved to the new version and the earlier card is retired — a
 * correction is discovered from the record, not from the person asking again. When a question has been
 * open long enough, one reminder is sent, with a one-line summary of the rest of the work. Every action
 * claims a durable key first, so a second pass, a second device or a restart does not repeat it, and a
 * rejection stops the subject from being asked about again.
 */
import { hostSay } from "../engine/host";
import { db } from "../store";
import type { Task } from "../types";
import { confirmationCard, ensureConfirmation, refreshConfirmation } from "./approvals";
import { claimOnce } from "./once";
import { activeWaits, markReminded, suppressWait, type StepWait } from "./waits";
import { currentVersion, partLabel, versionLine, type ResultVersion } from "./versions";

/** A question that has waited this long without an answer is worth one reminder. */
export const REMIND_AFTER_MS = 6 * 60 * 60_000;
/** The scheduler calls this every second; the record does not change that often. */
const SWEEP_INTERVAL_MS = 30_000;

let lastSweepAt = 0;

export interface SweepOptions {
  now?: number;
  remindAfterMs?: number;
  /** Internal: a test or a boot pass that must not be throttled. */
  force?: boolean;
}

export interface SweepReport {
  examined: number;
  /** Waits whose question was moved to a newer version. */
  stale: number;
  cards: number;
  reminders: number;
  suppressed: number;
}

function countParts(root: Task): string {
  const parts = db().children(root.id).filter((child) => !!child.planKey);
  if (!parts.length) return "";
  const done = parts.filter((part) => part.status === "done").length;
  return `${done}/${parts.length} part(s) done.`;
}

function reminderText(root: Task, current: ResultVersion, wait: StepWait): string {
  const progress = countParts(root);
  return [
    `Still waiting on you: ${versionLine(wait.subject, current)}.`,
    progress ? `${progress} The other parts continue.` : "Nothing else is blocked.",
    "Open the card to use it or to keep the earlier version.",
  ].join(" ");
}

function staleText(root: Task, current: ResultVersion, wait: StepWait): string {
  return [
    `${partLabel(wait.subject)} moved on before you answered: ${versionLine(wait.subject, current)}.`,
    `The step that waited for v${wait.version} now waits for v${current.version}; the earlier question was retired and approved nothing.`,
    countParts(root),
  ]
    .filter(Boolean)
    .join(" ");
}

/** Resets the throttle. Only a test or an explicit recovery pass calls this. */
export function resetSweepClock(): void {
  lastSweepAt = 0;
}

/**
 * One pass over the parked steps. Bounded by the number of tasks that are actually waiting, and
 * throttled, so the production scheduler can call it on every tick.
 */
export function sweep(opts: SweepOptions = {}): SweepReport {
  const now = opts.now ?? Date.now();
  const report: SweepReport = { examined: 0, stale: 0, cards: 0, reminders: 0, suppressed: 0 };
  if (!opts.force && now - lastSweepAt < SWEEP_INTERVAL_MS) return report;
  lastSweepAt = now;
  const remindAfter = opts.remindAfterMs ?? REMIND_AFTER_MS;
  const store = db();
  const entries = activeWaits();
  report.examined = entries.length;
  for (const { wait } of entries) {
    const root = store.task(wait.rootId);
    if (!root) continue;
    const current = currentVersion(root, wait.subject);
    if (!current) continue;
    if (current.version !== wait.version) {
      const refresh = refreshConfirmation(root, wait, now);
      if (!refresh.retargeted || !refresh.wait) continue;
      report.stale += 1;
      if (refresh.card) report.cards += 1;
      // One notice per conflict, not per step: two steps blocked by the same correction share the
      // question, so they share the sentence that says it moved on.
      if (claimOnce(`autonomy:stale:${root.id}:${wait.subject}:${current.version}`, { rootId: root.id, subject: wait.subject }, now)) {
        hostSay(staleText(root, current, refresh.wait), root.id, "status");
      }
      continue;
    }
    if (current.decision === "rejected") {
      // The conflict is decided. Keep the step parked and stop asking: the suppression is the answer
      // to "do not raise this again", and it survives a restart.
      if (wait.decision !== "rejected" && suppressWait(wait, `result v${wait.version} was rejected; this step will not ask again`, now)) {
        report.suppressed += 1;
      }
      continue;
    }
    if (current.decision !== "unconfirmed") continue;
    if (!confirmationCard(root.id, wait.subject, wait.version)) {
      const opened = ensureConfirmation({ root, subject: wait.subject, version: current, reason: wait.reason, waits: [wait], now });
      if (opened) report.cards += 1;
    }
    if (wait.remindedAt) continue;
    if (now - wait.requestedAt < remindAfter) continue;
    if (!claimOnce(`autonomy:remind:${root.id}:${wait.subject}:${wait.version}`, { rootId: root.id, subject: wait.subject }, now)) continue;
    markReminded(wait, now);
    hostSay(reminderText(root, current, wait), root.id, "status");
    report.reminders += 1;
  }
  return report;
}

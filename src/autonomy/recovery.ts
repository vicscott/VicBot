/**
 * What a restart does with a blocked step.
 *
 * The record survives the process; the process's promises do not. After a restart a parked step is
 * either (a) still waiting on an unchanged version, in which case the existing card is reused and the
 * step is marked resumed once — not re-asked on every boot — or (b) waiting on a version that has since
 * been replaced, in which case the question is moved once and the old answer is retired, or (c) already
 * confirmed but never released, because the crash landed between the two writes, in which case the
 * release is finished exactly once.
 *
 * Nothing is created twice, and a boot that finds nothing new says nothing.
 */
import { hostSay } from "../engine/host";
import { db } from "../store";
import { confirmationCard, ensureConfirmation, refreshConfirmation } from "./approvals";
import { claimOnce } from "./once";
import { releaseWait } from "./release";
import { activeWaits, markResumed, type StepWait } from "./waits";
import { currentVersion, partLabel, versionLine } from "./versions";

export interface RecoveryOptions {
  now?: number;
}

export interface RecoveryReport {
  examined: number;
  /** Steps whose pending question was reused and marked resumed once. */
  resumed: number;
  /** Confirmations that were recorded before the restart and released now. */
  released: number;
  cards: number;
  stale: number;
}

function bootText(wait: StepWait, version: number): string {
  return `After a restart: ${partLabel(wait.subject)} v${version} is still waiting for your confirmation. Nothing was run on it.`;
}

/**
 * One boot-time pass. Idempotent by construction: every branch acts at most once per wait and version,
 * and the marks it leaves are durable, so a second call — a second restart — is silent.
 */
export function afterRestart(opts: RecoveryOptions = {}): RecoveryReport {
  const now = opts.now ?? Date.now();
  const store = db();
  const entries = activeWaits();
  const report: RecoveryReport = { examined: entries.length, resumed: 0, released: 0, cards: 0, stale: 0 };
  for (const { wait } of entries) {
    const root = store.task(wait.rootId);
    if (!root) continue;
    const current = currentVersion(root, wait.subject);
    if (!current) continue;
    if (current.version !== wait.version) {
      if (!claimOnce(`autonomy:boot:stale:${root.id}:${wait.subject}:${current.version}`, { rootId: root.id, subject: wait.subject }, now)) continue;
      const refresh = refreshConfirmation(root, wait, now);
      if (!refresh.retargeted) continue;
      report.stale += 1;
      if (refresh.card) report.cards += 1;
      hostSay(
        `After a restart: ${partLabel(wait.subject)} moved on to ${versionLine(wait.subject, current)}. The step now waits for v${current.version}; nothing was released by the earlier question.`,
        root.id,
        "status",
      );
      continue;
    }
    if (current.decision === "confirmed") {
      // The person's answer is on the record but the step never left the queue. Finish that one release.
      if (releaseWait({ wait, decision: "approved", version: current.version, reason: "finishing a confirmation recorded before the restart", now })) {
        report.released += 1;
      }
      continue;
    }
    if (current.decision !== "unconfirmed") continue;
    // The blocked step is resumed once. A second boot has nothing new to add and stays quiet.
    if (wait.resumeCount > 0) continue;
    if (!confirmationCard(root.id, wait.subject, wait.version)) {
      if (!claimOnce(`autonomy:boot:card:${wait.id}:${wait.version}`, { rootId: root.id }, now)) continue;
      const opened = ensureConfirmation({ root, subject: wait.subject, version: current, reason: wait.reason, waits: [wait], now });
      if (!opened) continue;
      report.cards += 1;
      hostSay(bootText(wait, wait.version), root.id, "status");
    }
    if (markResumed(wait, now)) report.resumed += 1;
  }
  return report;
}

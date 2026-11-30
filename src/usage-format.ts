import type { DailyCapView } from "./types";

export interface CapSummary {
  /** The main sentence, without a trailing period. */
  text: string;
  /** Anything that explains holds, truncation or the guard's limits. */
  note: string | null;
  /** True when the guard is misconfigured or has stopped admitting runs. */
  bad: boolean;
}

/** The Spend view's data logic, kept pure so a newer shell can be tested against an older daemon. */
export function capSummary(cap: DailyCapView | undefined, usd: (n: number) => string): CapSummary | null {
  if (!cap) return null;
  if (cap.problem) return { text: `Daily cap is misconfigured: ${cap.problem}`, note: null, bad: true };
  if (cap.limitUsd === null) return null;
  const state = cap.truncated
    ? `run scan incomplete; new runs wait for ${new Date(cap.resetsAt).toLocaleString()}`
    : cap.reached
      ? `reached; new runs wait for ${new Date(cap.resetsAt).toLocaleString()}`
      : `${usd(cap.remainingUsd ?? 0)} left today`;
  const notes: string[] = [];
  if (cap.truncated) notes.push("The day scan hit its row cap, so the guard cannot prove today's total and admits no new runs.");
  if (cap.heldUsd || cap.reservedUsd) {
    notes.push(`${usd(cap.heldUsd)} is held for ${cap.costUnknownRuns} run(s) with unknown or incomplete dollars; ${usd(cap.reservedUsd)} is reserved by runs in flight. Holds are budget ceilings, not bills.`);
  }
  return { text: `Daily cap: ${usd(cap.spentUsd)} of ${usd(cap.limitUsd)} · ${state}`, note: notes.length ? notes.join(" ") : null, bad: cap.reached };
}

/**
 * The `vic usage` lines for the host-wide daily guard. Pure so a client can be tested against an
 * older daemon: `undefined` means the field was absent, not that the guard is off.
 */
export function dailyCapLines(cap: DailyCapView | undefined, money: (n: number) => string): string[] {
  if (!cap) return ["  Daily cap: not reported by this daemon"];
  if (cap.problem) return [`  Daily cap: misconfigured — ${cap.problem}`];
  if (cap.limitUsd === null) return ["  Daily cap: off (set VICBOT_DAILY_CAP to stop new runs at a recorded dollar limit)"];
  const state = cap.truncated
    ? `run scan incomplete; new runs wait for ${new Date(cap.resetsAt).toLocaleString()}`
    : cap.reached
      ? `reached; new runs wait for ${new Date(cap.resetsAt).toLocaleString()}`
      : `${money(cap.remainingUsd ?? 0)} left`;
  const lines = [`  Daily cap: ${money(cap.spentUsd)} of ${money(cap.limitUsd)} · ${state}`];
  if (cap.truncated) lines.push("  The day scan hit its row cap, so the guard cannot prove today's total and admits no new runs");
  if (cap.heldUsd || cap.reservedUsd) {
    lines.push(`  Holds: ${money(cap.heldUsd)} for ${cap.costUnknownRuns} run(s) with unknown or incomplete dollars · ${money(cap.reservedUsd)} reserved by runs in flight`);
  }
  return lines;
}

/**
 * One way to end a run, for both kinds of run this engine starts.
 *
 * A worker turn and a verify turn end the same way in every respect that matters to the record: the
 * usage the executor observed, whether that report is complete, the final text (dropped when the stream
 * never reported an exit), one atomic write that charges the root and marks the row billed, the release
 * of the admission that was held for it, and the token counters on the task. What differs is their
 * business outcome and when they announce it — a verify run decides its `outcome` after the row exists
 * and writes the terminal event later.
 *
 * So this module owns the shared part and nothing else. It does not decide a verdict, emit a `run` end
 * event, write the usage notice, or touch the ledger: those stay with the caller, in the order it
 * already used. Budget policy (what a run may reserve and when it is refused) is untouched — the caller
 * still owns the admission it is releasing.
 */
import { charge } from "./budget";
import type { Store } from "../store";
import type { Run, Task, Verdict } from "../types";
import type { Executed } from "./execute";

export interface SettlementInput {
  store: Store;
  /** The row this run is recorded on; it is mutated to its terminal state. */
  run: Run;
  /** The root task the money is charged to. */
  root: Task;
  /** The task whose token counters are updated. For a root run this is the same task. */
  task: Task;
  ex: Executed;
  /**
   * The business outcome. `null` writes no outcome yet (a verify row that has not decided), which is
   * exactly what the verify path did before.
   */
  outcome: string | null;
  /** Present for a worker turn; absent leaves whatever the row already carries (a verify row). */
  verdict?: Verdict | null;
  verdictSource?: Run["verdictSource"];
  /** Releases the run's admission after the write commits. Called once, after the transaction. */
  release?: () => void;
  now?: number;
}

/**
 * The row fields both paths share, with no side effects.
 *
 * `usageReported` means "the harness sent at least one usage message", not "the harness reported
 * dollars": a token-only report is still a report. `final` is dropped when the stream never reported an
 * exit, and `costUnconfirmed` records that same fact for the day's buckets — never inferred from the
 * text or the price.
 */
export function endedFields(input: Pick<SettlementInput, "run" | "ex" | "outcome" | "verdict" | "verdictSource" | "now">): Run {
  const { run, ex, outcome, verdict, verdictSource } = input;
  const now = input.now ?? Date.now();
  return {
    ...run,
    status: "ended",
    outcome,
    toolCalls: ex.toolCalls,
    usage: ex.usage,
    usageReported: ex.usageEvents > 0,
    usageEvents: ex.usageEvents,
    usageIssues: ex.usageIssues,
    usageCostReported: ex.usageCostReported,
    final: ex.streamBroken ? null : ex.final,
    costUnconfirmed: ex.streamBroken,
    endedAt: now,
    ...(verdict !== undefined ? { verdict } : {}),
    ...(verdictSource !== undefined ? { verdictSource } : {}),
  };
}

export interface Settled {
  /** The row as it now stands in the database (the persisted one on a duplicate). */
  row: Run;
  /** True when this call wrote the terminal row and charged the root. */
  settled: boolean;
  /** True when the run was already ended or billed; nothing was written. */
  duplicate: boolean;
}

/**
 * Ends the run: builds the row, charges the root and writes the billed row in one transaction, then
 * releases the admission and updates the task's token counters.
 *
 * Two properties this function is responsible for:
 *
 * - **Idempotent by the row, not by the caller.** The check and the write are in the same transaction.
 *   A second call for a run that is already `ended` or already carries `billedAt` writes nothing: no
 *   second charge, no counter change, and no overwrite of the outcome it was given. A retry after a
 *   crash, a replay from a caller that lost track, or a settle racing the boot reconciliation therefore
 *   cannot charge twice or move an outcome that a later step already decided.
 * - **Fresh reads inside the transaction.** `charge` is computed from the root as it is *now*, and the
 *   counters from the task as it is *now*, both read inside the transaction that writes them. Passing a
 *   stale root (two child runs of one root share the object they loaded earlier) therefore adds up
 *   instead of overwriting: the second settlement sees the first one's charge.
 *
 * `release` runs after the commit, and always — on a duplicate too, because the in-memory admission
 * belongs to this process and releasing it is idempotent. A crash after the commit leaves a billed row;
 * a crash before it leaves a `running` row for boot reconciliation.
 */
export function settleExecutionDetailed(input: SettlementInput): Settled {
  const { store, run, root, task, ex } = input;
  const now = input.now ?? Date.now();
  const written = store.tx((): Settled => {
    const persisted = store.run(run.id);
    if (persisted && (persisted.status === "ended" || persisted.billedAt != null)) {
      return { row: persisted, settled: false, duplicate: true };
    }
    const rootNow = store.task(root.id) ?? root;
    const taskNow = store.task(task.id) ?? task;
    const ended = endedFields({ run, ex, outcome: input.outcome, verdict: input.verdict, verdictSource: input.verdictSource, now });
    const billed: Run = { ...ended, billedAt: now };
    const spent = charge(rootNow, { toolCalls: ex.toolCalls, minutes: ex.minutes, cost: ex.usage.cost });
    const tokens = {
      tokens: taskNow.tokens + ex.usage.input + ex.usage.output,
      inputTokens: taskNow.inputTokens + ex.usage.input,
      cacheRead: taskNow.cacheRead + ex.usage.cacheRead,
      cost: taskNow.cost + ex.usage.cost,
    };
    if (taskNow.id === rootNow.id) {
      // One row: the charge and the counters land in the same patch, so neither can overwrite the other.
      store.patchTask(rootNow.id, { used: spent, ...tokens });
    } else {
      store.patchTask(rootNow.id, { used: spent });
      store.patchTask(taskNow.id, tokens);
    }
    store.putRun(billed);
    return { row: billed, settled: true, duplicate: false };
  });
  if (written.settled) Object.assign(run, written.row);
  input.release?.();
  return written;
}

/** Ends the run and returns the row; the detailed form also says whether this call wrote it. */
export function settleExecution(input: SettlementInput): Run {
  return settleExecutionDetailed(input).row;
}

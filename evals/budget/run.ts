/**
 * The budget path, end to end, offline and replayable.
 *
 *     bun evals/budget/run.ts [--out=DIR]
 *
 * One command walks the whole chain and fails loudly if any link is not connected:
 *
 *   experiment admission → per-request reservation → the last of the total → execution settlement →
 *   duplicate settlement → unresolved cost across a restart → late bill and overage → reconciliation
 *
 * Only the model is simulated. Everything that decides or records money is the real code: the admission
 * gate in `evals/budget/preflight.ts`, the experiment total in `evals/budget/ledger.ts`, the engine's own
 * per-run charge (`src/engine/spend.ts` + `src/engine/settlement.ts`) and the reconciler in
 * `evals/budget/reconcile.ts`. No network, no credential, no paid model, no daemon, no personal data
 * directory: the ledger is a file in a fresh temporary directory and the engine store is in memory.
 *
 * What a PASS means, and what it does not: it means this repository refuses the next request once the
 * experiment's recorded total is reached, survives a restart in mid-flight, and notices a bill above
 * what it charged. It does **not** mean a provider will honour a limit. That is why the paid entrance
 * stays refused by the admission gate while no verifiable hard-limit executor exists, and why this
 * runner asserts, at the end, that it is still refused.
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitRequestThroughGate, experimentRoom } from "./gate";
import { describeReconciliation, reconcileBills } from "./reconcile";
import { openExperimentLedger } from "./ledger";
import { hardLimitExecutors, preflightExperiment, type ExperimentRequest } from "./preflight";
import { Store, useStore } from "../../src/store";
import { admitRun, resetAdmissionState } from "../../src/engine/spend";
import { settleExecutionDetailed } from "../../src/engine/settlement";
import type { Executed } from "../../src/engine/execute";
import type { Run, Task } from "../../src/types";

const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;
const money = (value: number): string => `$${value.toFixed(4)}`;

const argv = process.argv.slice(2);
const outArg = argv.find((arg) => arg.startsWith("--out="));
const out = outArg ? outArg.slice("--out=".length) : mkdtempSync(join(tmpdir(), "m19-budget-e2e-"));
mkdirSync(out, { recursive: true });
// A reused directory is a different experiment: it holds a ledger this run did not write, and an old
// total would make every check below mean something else.
for (const name of ["experiment.sqlite", "contention.sqlite"]) {
  if (existsSync(join(out, name))) {
    console.error(`${join(out, name)} already exists: this runner needs a fresh directory so a reused one cannot add to an older ledger`);
    process.exit(2);
  }
}

const checks: { id: string; ok: boolean; detail: string }[] = [];
function check(id: string, ok: boolean, detail: string): void {
  checks.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id.padEnd(4)} ${detail}`);
}

// The two request shapes this path has to tell apart: a frozen offline plan, and a paid experiment that
// nothing in this repository can limit yet.
function offlineRequest(): ExperimentRequest {
  return {
    name: "m19-e2e-offline",
    scope: { corpus: "evals/bioinfo", split: "dev", cases: 3 },
    model: null,
    budgetUsd: null,
    hardLimit: null,
    authorization: null,
    offlinePlan: "bioinfo-fixture",
    harness: { id: "eval-worker", entry: "stdio", cost: "free" },
  };
}
function paidRequest(): ExperimentRequest {
  return {
    name: "m19-e2e-paid",
    scope: { corpus: "m20", split: "dev", cases: 3 },
    model: { harnessId: "pi", provider: "anthropic", model: "a-model" },
    budgetUsd: 1,
    hardLimit: null,
    authorization: { by: "a person", at: "2026-12-15T00:00:00Z" },
    harness: { id: "pi", entry: "in-process", cost: "subscription" },
  };
}

// ---- 1. Experiment admission ----------------------------------------------------------------------
const offline = preflightExperiment(offlineRequest());
const paid = preflightExperiment(paidRequest());
check("A1", offline.allowed && offline.mode === "offline", `an offline plan is admitted (${offline.mode}): ${offline.reasons.join("; ")}`);
check(
  "A2",
  !paid.allowed && paid.mode === "refused" && hardLimitExecutors.size === 0,
  `a paid experiment is refused while no hard-limit executor is registered (${hardLimitExecutors.size} registered): ${paid.reasons.join("; ")}`,
);

// ---- 2. Per-request reservation, through the gate -------------------------------------------------
const totalUsd = 1;
const ledgerPath = join(out, "experiment.sqlite");
const ledger = openExperimentLedger(ledgerPath, { totalUsd });
const offlineIds: string[] = [];
for (let i = 1; i <= 3; i++) {
  const gate = admitRequestThroughGate({ ledger, verdict: offline, requestId: `offline-${i}`, maxUsd: 0.25 });
  if (gate.allowed) offlineIds.push(`offline-${i}`);
}
const afterOffline = ledger.state();
check(
  "R1",
  offlineIds.length === 3 && afterOffline.heldUsd === 0 && afterOffline.spentUsd === 0 && afterOffline.requests === 3,
  `three offline requests are admitted at a $0 ceiling (${offlineIds.join(", ")}); a plan that cannot spend cannot exhaust the total: held ${money(afterOffline.heldUsd)}, spent ${money(afterOffline.spentUsd)}`,
);

// A refused admission must not reserve anything: the ledger is untouched even when room exists.
const paidGate = admitRequestThroughGate({ ledger, verdict: paid, requestId: "paid-1", maxUsd: 0.05 });
check(
  "R2",
  !paidGate.allowed && paidGate.reason === "admission" && paidGate.effects.length === 0 && ledger.state().requests === 3,
  `a refused experiment takes no reservation and permits no effect (requests on file ${ledger.state().requests}, effects ${paidGate.effects.length})`,
);

// A repeat is not a new authorisation. The same request id is asked three times: the first call
// creates the hold; the next two find it and may only read the result it will produce.
{
  const first = admitRequestThroughGate({ ledger, verdict: offline, requestId: "repeat-1", maxUsd: 0.25 });
  const again = admitRequestThroughGate({ ledger, verdict: offline, requestId: "repeat-1", maxUsd: 0.25 });
  const third = admitRequestThroughGate({ ledger, verdict: offline, requestId: "repeat-1", maxUsd: 0.25 });
  check(
    "R4",
    first.allowed && !again.allowed && !third.allowed && again.mayReadResult && third.reason === "in-flight" && again.effects.length === 0,
    `a repeated request id is never a new authorisation: first ${first.allowed ? "authorised" : "refused"}, second "${again.reason}" (replay ${again.replay}, effects ${again.effects.length}), third "${third.reason}"`,
  );
  ledger.settle({ requestId: "repeat-1", reportedUsd: 0, complete: true });
  const settledAgain = admitRequestThroughGate({ ledger, verdict: offline, requestId: "repeat-1", maxUsd: 0.25 });
  check(
    "R5",
    !settledAgain.allowed && settledAgain.reason === "settled" && settledAgain.mayReadResult && settledAgain.effects.length === 0,
    `after settlement the same id may only be read: "${settledAgain.reason}", effects ${settledAgain.effects.length}`,
  );
}

// A paid-shaped ceiling still has to fit. This is the ledger doing the refusal the gate never reached.
const half = ledger.reserve({ requestId: "money-1", maxUsd: 0.5 });
const rest = ledger.reserve({ requestId: "money-2", maxUsd: 0.5 });
const oneCent = ledger.reserve({ requestId: "money-3", maxUsd: 0.01 });
check(
  "R3",
  half.ok && rest.ok && !oneCent.ok && oneCent.reason === "total" && oneCent.state.remainingUsd === 0,
  `two $0.50 requests fill a $1.00 total exactly; one cent more is refused ("${oneCent.reason}"): ${oneCent.detail}`,
);
// Give the quota back: a request that was cancelled before it ran holds nothing.
ledger.release({ requestId: "money-1" });
ledger.release({ requestId: "money-2" });
ledger.release({ requestId: "money-3" });

// ---- 3. The last of the total, asked for twice from two handles on one file ------------------------
{
  const path = join(out, "contention.sqlite");
  const a = openExperimentLedger(path, { totalUsd: 0.2 });
  const b = openExperimentLedger(path, { totalUsd: 0.2 });
  const staleRead = b.state();
  const first = a.reserve({ requestId: "last-a", maxUsd: 0.15 });
  const second = b.reserve({ requestId: "last-b", maxUsd: 0.1 });
  check(
    "C1",
    first.ok && !second.ok && second.reason === "total",
    `the last share goes to exactly one caller: the first held $0.1500, the second refused "${second.reason}" although this handle had read ${money(staleRead.remainingUsd)} remaining before the first took its share`,
  );
  const retry = b.reserve({ requestId: "last-a", maxUsd: 0.15 });
  const raised = b.reserve({ requestId: "last-a", maxUsd: 0.2 });
  check(
    "C2",
    retry.duplicate && raised.duplicate && raised.reserveUsd === 0.15,
    `a retry of the winner cannot take more: duplicate ${retry.duplicate}, the ceiling stays ${money(raised.reserveUsd ?? -1)} when the retry asks for $0.2000`,
  );
  a.dispose();
  b.dispose();
}

// ---- 4. Execution and settlement ------------------------------------------------------------------
// The product's own charge, not a re-derivation: a run admitted by the engine is settled by the engine,
// and the dollars the experiment ledger settles with are the dollars the engine charged the root.
process.env.VICBOT_DAILY_CAP = "5";
const store = useStore(new Store(":memory:"));
resetAdmissionState();
const now = Date.now();
const root: Task = {
  id: "t_root",
  rootId: "t_root",
  title: "e2e",
  goal: "prove the chain",
  contract: { acceptance: [], constraints: [], artifacts: [] },
  contractTier: "auto",
  shape: "single",
  route: "explore",
  effort: "quick",
  trust: "read",
  ceiling: "read",
  mode: "interactive",
  role: "explore",
  status: "working",
  statusReason: null,
  parentId: null,
  depth: 0,
  planKey: null,
  dependsOn: [],
  cwd: "/tmp",
  harness: "null",
  designated: null,
  visited: ["explore"],
  escalated: false,
  renewals: 0,
  reworks: 0,
  loopTrips: 0,
  meta: {},
  budget: { toolCalls: 500, minutes: 200, cost: 100 },
  used: { toolCalls: 0, minutes: 0, cost: 0 },
  result: null,
  tokens: 0,
  cacheRead: 0,
  inputTokens: 0,
  cost: 0,
  createdAt: now,
  updatedAt: now,
};
store.putTask(root);
function executed(cost: number, opts: { broken?: boolean } = {}): Executed {
  return {
    final: "done",
    toolCalls: 1,
    usage: { input: 100, output: 20, cacheRead: 0, cost },
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    minutes: 0.2,
    limit: null,
    trip: null,
    exitCode: 0,
    spawnError: null,
    refused: null,
    refusedStatus: null,
    streamBroken: opts.broken === true,
    minutesReported: true,
  } as unknown as Executed;
}

const admission = admitRun(root, "quick", { now });
const run: Run = {
  id: "r_e2e",
  taskId: root.id,
  harness: "null",
  sessionId: null,
  purpose: "work",
  effort: "quick",
  trust: "read",
  status: "running",
  outcome: null,
  initiator: "engine",
  toolCalls: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
  usageReported: false,
  usageEvents: 0,
  usageIssues: [],
  usageCostReported: false,
  reservedCostUsd: admission.reserve?.cost ?? 0,
  harnessStarted: true,
  templateRole: "explore",
  templateVersion: 1,
  templateHash: "h",
  promptKind: "bundle",
  verdict: null,
  verdictSource: null,
  final: null,
  startedAt: now,
  endedAt: null,
};
store.putRun(run);
admission.retain(run.id);
const productCharge = 0.25;
const settled = settleExecutionDetailed({
  store,
  run,
  root: store.task(root.id)!,
  task: store.task(root.id)!,
  ex: executed(productCharge),
  outcome: "pass",
  release: () => admission.settle(),
});
const engineCharged = store.task(root.id)!.used.cost;
check(
  "E1",
  settled.settled && engineCharged === productCharge,
  `the engine settled one run at ${money(engineCharged)} (admitted ceiling ${money(admission.reserve?.cost ?? 0)}) and closed its admission`,
);

// The experiment ledger now takes that same reported figure for its own request: one number, not two.
const workReserve = ledger.reserve({ requestId: "work-1", maxUsd: 0.1 });
const workSettled = ledger.settle({ requestId: "work-1", reportedUsd: engineCharged, complete: true });
check(
  "E2",
  workReserve.ok && workSettled.ok && workSettled.chargedUsd === engineCharged && workSettled.state.overageUsd === 0,
  `the ledger charges the engine's own figure: held ${money(workReserve.reserveUsd ?? 0)}, charged ${money(workSettled.chargedUsd)} — the report went ${money(workSettled.chargedUsd - (workReserve.reserveUsd ?? 0))} past its own ceiling and that excess is charged, not capped`,
);

// A duplicate settlement charges nothing twice, whatever it claims.
const duplicateSettle = ledger.settle({ requestId: "work-1", reportedUsd: 9, complete: true });
check(
  "E3",
  duplicateSettle.duplicate && duplicateSettle.chargedUsd === engineCharged && ledger.state().chargedUsd === engineCharged,
  `a second settlement claiming $9.0000 changed nothing: still ${money(ledger.state().chargedUsd)} charged`,
);

// A report that is missing or partial is charged at its ceiling: silent is not free.
const heldReserve = ledger.reserve({ requestId: "work-2", maxUsd: 0.4 });
const silent = ledger.settle({ requestId: "work-2", reportedUsd: 0, complete: false });
check(
  "E4",
  heldReserve.ok && silent.ok && silent.unconfirmed && silent.chargedUsd === (heldReserve.reserveUsd ?? 0),
  `a cost-silent request is charged its ${money(silent.chargedUsd)} ceiling and marked unconfirmed, not charged zero`,
);

// A request still in flight keeps its ceiling out of reach of the next one.
const inFlight = ledger.reserve({ requestId: "work-3", maxUsd: 0.3 });
const tooMuch = ledger.reserve({ requestId: "work-4", maxUsd: 0.1 });
check(
  "E5",
  inFlight.ok && !tooMuch.ok && tooMuch.reason === "total",
  `a held ceiling blocks the next request: $0.3000 held, $0.1000 refused with ${money(tooMuch.state.remainingUsd)} left — "${tooMuch.detail}"`,
);

// ---- 5. Unresolved cost across a restart ----------------------------------------------------------
const beforeRestart = ledger.state();
ledger.dispose();
const reopened = openExperimentLedger(ledgerPath, { totalUsd });
const afterRestart = reopened.state();
check(
  "S1",
  afterRestart.heldUsd === beforeRestart.heldUsd &&
    afterRestart.spentUsd === beforeRestart.spentUsd &&
    afterRestart.unresolved.includes("work-3"),
  `a restart keeps the unresolved ceiling: held ${money(afterRestart.heldUsd)}, spent ${money(afterRestart.spentUsd)}, unresolved ${afterRestart.unresolved.join(", ")}`,
);
// The total on disk wins: a second process cannot raise its own ceiling by passing a larger one.
const raised = openExperimentLedger(ledgerPath, { totalUsd: 50 });
const raisedTotal = raised.state().totalUsd === totalUsd ? `a second open asking for $50.0000 still reports $${raised.state().totalUsd.toFixed(4)}` : "the second open changed the total";
raised.dispose();
const reopenedState = reopened.state();
const room = experimentRoom(reopened, 0.1);
check(
  "S2",
  !room.ok && reopenedState.totalUsd === totalUsd,
  `after the restart ${money(0.1)} does not fit in the ${money(room.remainingUsd)} left because the crashed request still holds its ceiling (${raisedTotal})`,
);
const orphan = reopened.settle({ requestId: "work-3", reportedUsd: 0, complete: false });
check(
  "S3",
  orphan.ok && orphan.unconfirmed && orphan.chargedUsd === (inFlight.reserveUsd ?? 0) && orphan.state.heldUsd === 0,
  `an unresolved request settled without a usable report is charged its ceiling ${money(orphan.chargedUsd)}, not zero; nothing stays held`,
);

// ---- 6. Late bill and overage ---------------------------------------------------------------------
const late = Date.now() + 3_600_000;
const bill = reopened.bill({ reference: "work-1", usd: 0.31, at: late, note: "provider invoice, period closed" });
const repeat = reopened.bill({ reference: "work-1", usd: 0.31, at: late });
const billedState = reopened.state();
check(
  "B1",
  bill.ok && repeat.duplicate && billedState.billedUsd === 0.31 && billedState.breached && billedState.overageUsd > 0,
  `a late bill above the charge is recorded once (${money(billedState.billedUsd)}); a repeated line changes nothing; the experiment is now ${money(billedState.overageUsd)} past its total`,
);
const unmatched = reopened.bill({ reference: "invoice-2026-12-extra", usd: 0.02, at: late, note: "unattributed" });
const final = reopened.state();
check(
  "B2",
  unmatched.ok && final.spentUsd === round6(billedState.spentUsd + 0.02) && final.overageUsd === round6(final.spentUsd - totalUsd),
  `an unattributable bill line is counted whole: spent ${money(final.spentUsd)}, overage ${money(final.overageUsd)}`,
);
const refusedAfterBreach = reopened.reserve({ requestId: "work-5", maxUsd: 0.01 });
check(
  "B3",
  !refusedAfterBreach.ok && refusedAfterBreach.reason === "total",
  `every later request is refused once the total is passed: "${refusedAfterBreach.detail}"`,
);

// ---- 7. Reconciliation ----------------------------------------------------------------------------
// A provider export repeats lines and can carry a line for a run that reported no dollars. The
// reconciler judges the export, not the ledger's already-deduplicated view.
void reopened.bill({ reference: "work-2", usd: (heldReserve.reserveUsd ?? 0), at: late, note: "provider invoice, matches the silent run" });
const exportLines = [...reopened.bills(), { reference: "work-1", usd: 0.31, at: late }, { reference: "work-2", usd: (heldReserve.reserveUsd ?? 0), at: late }];
const report = reconcileBills({ totalUsd, requests: reopened.requests(), bills: exportLines });
const kinds = new Set(report.lines.map((line) => line.kind));
const described = describeReconciliation(report);
check(
  "B4",
  !report.withinTotal &&
    report.overageUsd > 0 &&
    kinds.has("overage") &&
    kinds.has("exact") &&
    kinds.has("unmatched") &&
    kinds.has("duplicate") &&
    kinds.has("unbilled"),
  `the reconciler classifies every line (${[...kinds].sort().join(", ")}): overage ${money(report.overageUsd)}, unbilled ${money(report.unbilledUsd)}, unmatched ${money(report.unmatchedUsd)}, reconciled ${money(report.expectedUsd)}`,
);

// ---- 8. The paid entrance is still closed ---------------------------------------------------------
const paidStill = preflightExperiment(paidRequest());
check(
  "P1",
  !paidStill.allowed && hardLimitExecutors.size === 0,
  "no paid request is admitted by anything in this path: the simulation above opened no entrance",
);

reopened.dispose();
const failed = checks.filter((entry) => !entry.ok);
writeFileSync(join(out, "checks.txt"), checks.map((entry) => `${entry.ok ? "PASS" : "FAIL"} ${entry.id} ${entry.detail}`).join("\n") + "\n");
writeFileSync(
  join(out, "results.json"),
  JSON.stringify({ at: new Date().toISOString(), totalUsd, passed: checks.length - failed.length, failed: failed.length, checks, reconciliation: report, described }, null, 2),
);
console.log(`\n${checks.length - failed.length} pass, ${failed.length} fail — ${out}`);
if (failed.length) process.exit(1);

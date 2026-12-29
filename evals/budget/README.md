# evals/budget — the experiment's total

Three pieces, one purpose: refuse the next request when an experiment has spent what it was allowed,
and notice when the provider's bill says it spent more.

| file | role |
|---|---|
| `preflight.ts` | *May this experiment exist at all?* A frozen offline plan, or a paid experiment with a verifiable hard-limit executor. **No executor is registered, so every paid request is refused.** |
| `ledger.ts` | *Does this request still fit in the total?* A SQLite ledger: per-request ceiling, settlement, release, bills. Atomic, restart-safe, idempotent. |
| `gate.ts` | The two controls in order, so a refused experiment never touches the ledger and an admitted one still has to fit. `allowed` is true **only for a fresh reservation**: a repeat is refused and may only read the result the first attempt recorded. |
| `reconcile.ts` | *What does the bill say, compared with what was charged?* Pure; overage, under-bill, duplicate, unmatched, unbilled, held. |
| `run.ts` | The whole chain, replayable: `bun evals/budget/run.ts --out=DIR`. |

```bash
bun evals/budget/run.ts                  # fresh temporary directory
bun evals/budget/run.ts --out=/tmp/m19   # refuses a directory that already holds a ledger
```

The runner prints one `PASS`/`FAIL` line per check, writes `checks.txt` and `results.json`, and exits
non-zero on any failure. It uses no network, no credential, no model, no daemon and no personal data
directory: the ledger is a file in a fresh temporary directory and the engine store is in memory.

## What is guaranteed, and what is not

**Guaranteed offline, by the code in this directory:**

- A request is refused *before it is sent* when `spent + its ceiling` would cross the experiment total.
- A repeat is never a new authorisation: the same request id in flight, settled, closed or over the
  total returns `allowed: false` with `replay`/`mayReadResult`, and its recorded result may be read.
- Concurrent callers cannot both take the last of the total: the decision and the insert share one
  `BEGIN IMMEDIATE` transaction, so a room figure read earlier cannot become a stale decision.
- A retry cannot take a second share or enlarge the first: the request id decides, and the first
  admission wins.
- A duplicate settlement charges once, whatever the second call claims.
- A restart keeps an unresolved request's ceiling held, and settling it without a usable report charges
  that ceiling — not zero.
- A report above the ceiling is charged as reported; the excess is recorded and the total rises.
- A missing, partial or cost-silent report is charged at the ceiling and marked unconfirmed.
- A late bill above the charge is an overage that breaches the total; a bill below the charge is
  reported and never refunded; a repeated bill line is counted once; an unattributable line is counted
  whole; a request with no bill is unbilled, never free.
- Once the total is passed, **every** further request is refused.
- Room in the ledger is not permission: the paid entrance stays refused while no verified hard-limit
  executor exists.

**Not guaranteed — and the reason the paid entrance stays closed:**

- A provider can bill more than the harness reported, or after the experiment is over. The reconciler
  records it and stops later requests; it cannot reverse the money already spent.
- A single harness usage event has no upper bound of its own. The engine stops the run when the event
  arrives and charges what was reported — the event itself is not a bounded quantity.
- Nothing here makes a provider honour a limit. `hardLimitExecutors` stays empty until this repository
  can point at a mechanism that refuses the provider's *next* request once a total is reached.

## Replay record (this branch)

| before | after |
|---|---|
| a run row whose `effort` this build does not know made the day's scan throw (`TypeError: undefined is not an object (evaluating 'BOUNDS[run.effort].cost')`), stopping every admission in the process | the row holds the largest ceiling this build knows, counts as cost-unknown, and admission continues |
| `admitRun(root, "legacy-effort")` threw in `reserveFrom` | admitted against the largest bound, never against zero |
| no experiment-level total existed; a daily cap re-admits after midnight and a per-run reservation bounds one run | `evals/budget/ledger.ts` refuses the next request at the total, across retries, restarts and bills |
| no bill reconciliation existed | `evals/budget/reconcile.ts` classifies overage, under-bill, duplicate, unmatched, unbilled and held |

The runner enforces the same gate in `evals/bioinfo/run.ts` — every case is a request, checked before
it creates a directory, and settled after it finishes. `--resume` reads what was already settled and
refuses what was left in flight; see `evals/bioinfo/README.md`.

Commands used: `bun test` (all files), `bun run typecheck` (clean), `bun evals/budget/run.ts`
(22 pass, 0 fail, including the repeated-request cases).

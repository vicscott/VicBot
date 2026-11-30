# Spend and usage honesty

VicBot shows recorded usage, not a provider's bill. Every completed run contributes the values its
harness reported; a harness that reports nothing is marked **unreported**, never shown as free. There
is no estimate and no price guess. An optional host-wide daily guard can stop new runs at a recorded
dollar amount; it is a budget stop, not a billing control (see [Daily cap](#daily-cap)).

```text
Board → Spend section for the conversation
Spend button → every conversation and the newest runs
vic usage [--json]
GET /v1/usage
GET /v1/tasks/:id/usage
```

All views are read-only and open to a **notify** device.

## What a run records

A harness reports `usage` events; each message is a **delta**, and the run sums them. A missing token
field counts as zero, as the stdio protocol specifies; a missing cost, or `costReported: false`, means
the dollar amount is unknown. Every message is counted in `usageEvents`, and each accepted message is
written to the run record as it arrives, so a daemon crash cannot turn a charged run into "no usage".

| Field | Rule |
|---|---|
| `input`, `output`, `cacheRead` | finite, non-negative, at most 50,000,000 per message |
| `cost` | finite, non-negative US dollars, at most $10,000 per message, or explicitly unknown |

A value that breaks a rule — including a dollar cost sent as a string instead of a number — is named
in the run's issue list. It never reaches the transcript, run totals, root budget or cost ceiling;
valid fields in the same message are kept. **The run is stopped and the task blocks with a card**,
because a rejected dollar amount could otherwise slip past the ceiling. The task does not silently
continue as if the invalid amount were zero spend or as if cost were merely unreported. A person must
fix or replace the harness before retrying.

Each run stores:

- `usageReported: true` — at least one usage message arrived; zero is a valid report.
- `usageReported: false` — no usage message arrived. Cost and tokens are unknown, not zero, and the
  cost ceiling could not be checked against reported usage. The transcript says so.
- `usageReported` absent — a run recorded before this flag existed. Its recorded numbers are included
  in totals, but the view counts it as **legacy unknown** rather than complete.
- `usageCostReported: false` — tokens were reported but dollars were not (codex does this). Tokens
  count; cost is excluded and the view says **cost unknown**, never free.
- `usageCostReported` absent — a legacy run with no cost-reporting flag. Its recorded dollars are
  included, but completeness is unknown.

Review, verification, chair and tune runs are ordinary runs and are included. `usageIssues` lists
anything rejected.

## How the view is built

The roll-up reads the `runs` table only. It does not add `task.cost` and `root.used.cost`: those
overlap, because a root budget is charged for every run under it while a task's cost is only its own.
Each run is counted exactly once, attributed to the root conversation of its task.

- **Basis:** completed runs by their **end time**; "today" starts at the host's local midnight in the
  host's time zone. A run's start time does not decide its day.
- **Running runs** are excluded until they end and are counted separately. Parked or queued runs are
  not spend.
- **Roots:** each root appears once, including runs from its child tasks.
- **Scan limit:** the newest 20,000 run rows per view. The conversation query filters by root
  **before** the limit, so unrelated runs cannot push an older conversation out of its own view. If
  there are more runs than the limit, the view says so; older spend is not included. The conversation
  list shows the top 10 roots by recorded cost, and the recent list the newest 20 runs.
- **Removed tasks:** a run whose task no longer exists is attributed to its task id and titled
  "(removed conversation)"; it is not dropped. A scoped conversation view joins through its tasks, so
  rows whose task is gone cannot be attributed to it.
- **Cost lower bound:** token totals include cost-unknown runs; the dollar total excludes their
  dollars and is labeled a lower bound. Legacy dollars are included with a completeness warning.

The conversation view uses the same function with a root filter, so the Board and the global dialog
cannot disagree about arithmetic.

## Daily cap

Set `VICBOT_DAILY_CAP` to a positive dollar amount to stop new runs for the rest of the host-local
day. Unset or blank turns the guard off. A value that is not a plain decimal amount (for example
`lots`, `-1`, `1e3` or more than `$100000`) is refused: the daemon does not start, rather than running
without the limit the operator asked for. Changing the value requires a restart; already-running
runs keep the ceiling they were admitted with.

The guard is host-wide and separate from every task budget. The same admission point covers worker,
reviewer, chair and tune runs. It computes:

- **Recorded dollars** from runs that ended today. The day is the host's local calendar day, by run
  **end time**, matching the spend views. A run that started yesterday and ends today counts today.
- **Holds** for ended runs that reported no usage, no dollar cost, partly rejected usage, or were
  orphaned by a restart. A legacy row without reporting flags is treated the same way. The hold is
  the greater of the run's admitted dollar ceiling (`reservedCostUsd`) and any dollars it did report —
  a budget ceiling, not an estimate of the provider's bill. Without this, a cost-silent harness such
  as codex would never consume the guard, and a crash could erase the day's spend. A run stopped
  before its harness started (cancelled during capture, or a failed capture) is marked
  `harnessStarted: false` and holds nothing; any reported dollars are still counted.
- **Reservations** for runs in flight. An admitted run holds the greater of its ceiling and the
  dollars it has already reported until it ends; its final reported dollars then replace the hold.
  Admissions that happen while a snapshot is being captured are held synchronously too, so two runs
  cannot both take the same remaining allowance.

When the guard is reached or cannot verify the day (a truncated scan), the worker leaves queued work
queued and records one notice per task per local day saying why. Work that is already part-way and
needs another run — a review, for example — blocks with a **Try again / Close it** card; it is not
failed, and the card is not the task-budget card. The budget card's **Extend** action cannot raise
the host guard. Queued work starts again after the next local midnight when the whole day can be
scanned; where the guard is merely reached, raising `VICBOT_DAILY_CAP` and restarting the daemon
allows more sooner.

Each admitted run's dollar ceiling is clamped to the remaining daily allowance. The existing per-run
ceiling then stops that run when its reported cost reaches the clamp, so active work stops too, not
just new starts.

The guard is shown in `GET /v1/usage` (`cap`), the Spend dialog and `vic usage` with recorded, held
and reserved amounts. It is only as complete as the record: see the limits below.

## Limits

- A provider can bill more than a harness reports. Enforcement sees usage only when a message arrives,
  so the last unreported increment can exceed a ceiling.
- A subscription or free harness may legitimately report `cost: 0`; that is recorded as a zero-cost
  run, not as missing cost. A harness that reports no dollar field at all is **cost unknown**, and
  cost totals become a lower bound. Subscription harness can therefore show real tokens with $0
  recorded; that is what they reported, not an estimate.
- Legacy runs cannot be made complete retroactively; they stay labeled unknown.
- The daily guard cannot see unreported spend. If a harness sends no final usage message, or a
  provider charges more than it reports, recorded spend can pass the cap before the next message
  arrives. Holds are budget ceilings, not bills, and the guard is not invoice reconciliation or a
  provider-side hard limit.
- A run admitted just under the cap may finish slightly above it; the clamp limits that run's own
  ceiling but not the provider's final increment.
- The day scan is bounded. If more runs exist than the scan cap, the view marks the guard truncated
  and **refuses new runs** for the rest of the day: it cannot prove headroom against an incomplete
  total, so it fails closed rather than admitting against spend it cannot see. New runs wait for the
  next local day, but the scan can stay truncated after midnight if enough runs remain in flight;
  raising the cap does not help while the scan is truncated, and the scan bound itself is not
  configurable.
- There is no per-model breakdown, currency conversion, invoice reconciliation or team billing. VicBot
  is single-host and single-person by design.

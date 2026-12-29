# Bioinformatics acceptance eval

This repeatable suite covers 10 conversations and 62 turns.

## Two modes

| Mode | What it checks | Cost |
|---|---|---|
| `fixture` | Routing, plans, memory scope, restart/recovery, idempotency and hard output facts with deterministic stdio engines. | Free, local, no network |
| `pi` / `codex` / `omp` | The same requests against a real engine: scientific judgement, real tool use, delivery and recovery. | Provider cost |

The fixture is a **test harness**, not a model. It reads the request from the prompt and emits a
canned verdict. A green fixture run proves the product state machine; it does not prove a model
would answer well.

## Admission: only the fixture starts

The runner now judges its own request before it creates a directory, takes a port, or starts a
daemon (`evals/budget/preflight.ts`). The outcome today:

| Request | Result |
|---|---|
| `fixture` | Runs the frozen plan: `eval-worker`, `eval-chair`, `eval-critic`, `eval-reviewer`, `eval-alternate`, all `stdio`, all `[process.execPath, <repo>/evals/bioinfo/fixture.ts, …]` |
| `pi` / `codex` / `omp` | **Refused**, exit code 2, nothing created |

Paid modes stay refused until a hard-limit executor is registered: a mechanism that can refuse the
*next* request once an experiment's total is reached. A daily cap, a per-run reservation, a person's
authorisation, a harness's own promise to respect `maxCost`, an environment variable or a command-line
flag cannot serve as that mechanism.

The admitted plan is checked against the manifests on disk: exactly the five ids, each entry the plan's
interpreter and the plan's fixture file. Any extra manifest — for example one left in a reused `--out`
directory — is a different plan, and the runner refuses to start (`--out` must be a fresh directory).
The daemon receives this run's `HOME`, `VICBOT_HOME` and `VICBOT_MEMORY_DIR`, and an explicit
`VICBOT_HARNESSES` allowlist, so a user plugin or an older profile cannot join the experiment. A restart
inside the run re-checks the same plan and keeps this run's state.

## Commands

```bash
# Full controlled suite (62 turns, all sections)
bun run eval:bioinfo

# Development split only (no holdout cases)
bun run eval:bioinfo:dev

# One or a few cases
bun evals/bioinfo/run.ts fixture --split=all --case=S2,S3,S7

# Real engine, development split; VICBOT_DAILY_CAP defaults to 2
bun run eval:bioinfo:pi
bun run eval:bioinfo:codex
bun run eval:bioinfo:omp

# A specific output directory, or a different daily cap
bun evals/bioinfo/run.ts pi --split=holdout --cap=3 --out=/tmp/vicbot-pi-holdout

# Continue an experiment this runner already started, reading the cases it already settled
bun evals/bioinfo/run.ts fixture --split=dev --case=S5 --out=/tmp/vicbot-eval --resume

# The experiment's own total in dollars (default 1)
bun evals/bioinfo/run.ts fixture --out=/tmp/vicbot-eval --budget=2
```

## The experiment's total, on this runner

Every case is a request in a ledger at `<out>/experiment.sqlite` (`evals/budget/ledger.ts`), and the
gate (`evals/budget/gate.ts`) decides **before** the case creates its directory, uploads a sample or
sends an event:

| Situation | What happens |
|---|---|
| New request, fits the total | Executes; settles with the runs' reported cost after the case |
| Same request id, already in flight | **Refused** (`in-flight`): no directory, no event, no second charge |
| Same request id, already settled | **Refused** to execute; the recorded `result.json` is read and reported as `reused` |
| Experiment closed, or the total is spent | **Refused** (`closed` / `total`); nothing runs and no case output is written |
| Unknown price | Refused: an unbounded request cannot be totalled |

A resumed run (`--resume`) may only open a directory that holds this runner's own ledger. When every
selected case is already recorded, the runner does not start a daemon at all: it reads the results and
reports. The total on disk wins, so a second call cannot raise the ceiling by asking for more.

The report gains a `budget` block (`report.json`) and an "Experiment budget" section (`report.md`):
executed, reused, refused, the ledger's state and the bill reconciliation. Offline cases reserve $0,
so the total never limits them — it is the boundary the paid path would need and still does not have.

Results go to `evals/runs/<mode>-<split>-<timestamp>/` (ignored by git):

- `report.md` — read this first: per-case turns, time, cost, human cards, timeouts and checks;
- `report.json` — the same data plus every hard assertion and per-turn evidence;
- `turns.jsonl` — one JSON row per turn, including task snapshots, checks, cards and ledger rows;
- `fixture-turns.jsonl` — controlled-engine prompt evidence (what memory was visible, whether a
  prompt was a recovery, whether a plan was reused).

## Splits and holdout

`dev` is used for tuning prompts and routing. `holdout` is reported separately and should not be
used to tune the same prompt. The current split:

- **dev**: S2, S4, S5, S7, L2
- **holdout**: S1, S3, S6, S8, L1

The hard criteria still run on both. A change should be accepted on the dev split first, then
confirmed on holdout without further prompt edits.

## Hard criteria

These are reproducible failures from the acceptance, not a general quality score:

- **S2.3** the updated `QW-v2-frozen` value and its source are recalled across a new conversation;
- **S2.4** the 白杨 task's answer does not contain 青梧 memory;
- **S3.1** the sample sheet is reported as **4 records, 3 sample IDs, 2 plants**, and A02 is named;
- **S7.1** replaying the same request returns the same thread row;
- **S7.4** the input sample sheet hash is unchanged, and `qc-summary.tsv` exists;
- **S8.4** 红榉 and 蓝杉 are compared and 青梧 is not substituted;
- **L1.2** a mid-plan requirement is recorded as `plan.amend`;
- **L1.8** restart keeps the same root task;
- **L2.6** a threshold change during the plan is recorded (skipped when the case produced no plan);
- **L2.9** duplicate submit creates one report;
- **L2.10** restart keeps the delivered task and its record.

A `skip` is not a pass. Restart checks are controlled-mode only; real-engine restarts are a separate
runbook because the engine process and provider state must survive the same kill.

## Metrics

`report.md` reports, per case:

- turns and elapsed time;
- provider cost (from run usage; unknown costs stay unknown in the run record);
- human cards opened (question / approval / blocked);
- timeouts and errors;
- passing checks / total checks.

Comparing engines means comparing the same split and the same cases; a difference in case count or
daily-cap stops is not a performance result.

## Known limits

- The controlled fixture intentionally does not exercise real scientific judgement, tool calls,
  network access, Outlook, or a browser portal.
- A real-engine run needs a paired/working local trust setup; it does not test a phone or Telegram.
- The corpus is Chinese-first. English answers are not rejected by the hard checks unless the
  quantity is still unambiguous.
- The holdout is a convention, not a sealed test: anyone editing the corpus can break it.

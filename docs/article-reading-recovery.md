# Recovering a historical article reading

`src/article-reading-recovery.ts` and `scripts/recover-article-reading.ts` provide an explicit, local
path for a failed article reading or article-understanding task whose completed `work` or `verdict`
run already contains a usable reading. The tool does not run a model, fetch the network, dispatch a task, or send a message.

The recovery is deliberately two-step:

1. **Preflight (default, read-only).** It opens the SQLite file with `readonly` and `query_only`, runs
   no `CREATE`, `ALTER`, migration, import, backfill, or artifact write, and prints a JSON plan.
2. **Apply (explicit write).** It needs the preflight token, the exact source version, the exact
   evidence digest, and a full-scope local actor. External channel identities (WeCom KF, WeChat,
   Telegram, Feishu, mail, X) are rejected as apply actors even if they claim full scope. It re-runs
   every check after opening the writable store and refuses if anything changed.

```sh
export VICBOT_HOME=/path/to/vicbot-home

# Read-only. Exit 0 when recoverable, 1 when refused.
bun scripts/recover-article-reading.ts <task-id>

# After reviewing the plan. Stop the daemon first.
bun scripts/recover-article-reading.ts <task-id> --apply \
  --confirm <confirmationToken> \
  --source-version <expected.sourceVersion> \
  --evidence-digest <expected.evidenceDigest> \
  [--run <candidate.runId>]
```

The script refuses `--apply` while `daemon.lock.db` exists beside the database, so a live daemon
cannot race the write. This exclusion is derived from the database path and cannot be turned off by
a caller. It reads `$VICBOT_HOME/vicbot-v1.db` and writes artifacts under `$VICBOT_HOME/articles`. Point
`VICBOT_HOME` at the home you intend to repair; there is no separate database-path override.

## What is parsed

Only completed runs of the specified task are considered:

- `run.taskId` is the specified task.
- `run.purpose` is `work` or `verdict`.
- `run.status` is `ended` and `run.final` is non-empty.
- The run's pinned brief has the same goal/contract hash as the task.
- When the task has `meta.articleRequestId`, the run's brief must name that same article request or
  capability request. A task without a request id qualifies only as a dedicated understanding task
  (`meta.articleUnderstanding`) whose run names no request at all.

Each eligible text is passed to the existing `parseArticleUnderstanding` with the source's current
`articleEvidence`. The tool does not extract, patch, merge, or "fix" fields itself. If more than one
distinct text parses, the preflight refuses as ambiguous until `--run <run-id>` selects one.

## Safety checks

The preflight and the apply re-check all of the following:

| Check | Refusal condition |
| --- | --- |
| `database-schema` | `tasks`, `runs`, or `library` is missing |
| `task-exists`, `task-failed` | The task is absent or is not `failed` (cancelled/done/blocked tasks are not recovered) |
| `task-not-merged` | The task was merged into another conversation |
| `task-request` | No article request id and no dedicated understanding source |
| `task-permission` | The original request was not full-scope and was not a validated standard-scope WeCom KF article: `actorDevice` starts `wecom-kf:`, `articleReading=1`, `capability=article-reading`, a non-empty `articleRequestId`, an http(s) article URL, and either `readingChannel=wecom-kf` with matching `readingOwner` or a `parallel` value starting `kf:` |
| `source-id`, `source-exists` | The task names no source or the source row is gone |
| `source-ownership` | `source.understandingTaskId` and `source.taskId` both point elsewhere |
| `source-evidence` | No evidence, duplicate ids, or empty excerpt text |
| `existing-result` | A complete/partial reading, a brief, or a generated reading is already stored |
| `existing-artifact` | `<articles>/<source-id>/understanding.json` already exists |
| `recovery-ledger` | An `article.reading.recovery` ledger row already exists for this task |
| `evidence-version` | The source row was changed after the task's failed status event |
| `run-evidence-version` | The source row was changed after the reading's model context was captured, so the text cannot be tied to the current evidence |
| `run-selection` | No completed work/verdict run is recorded |
| `candidate-parse` | No completed text passes `parseArticleUnderstanding` |
| `candidate-unambiguous` | More than one distinct text parses and no run was named |
| `candidate-selected` | No bound candidate/token was produced |

Apply also requires the confirmation token, source version, and evidence digest to match exactly and
requires a full-scope **local** actor. The failed task row is never edited: its status, status reason,
result and `updatedAt` stay as they were. The recovery succeeds only after the durable brief exists.

### Historical scope versus apply authority

The preflight reports `historicalScope` as `full`, `standard-wecom-kf`, or `null`. A standard-scope
WeCom KF article is historical evidence only: it may make a plan recoverable, but it can never apply
recovery itself. The apply actor is a separate authority and must always be a full-scope local device.
Notify-only, unrecorded/unknown scopes, plain standard tasks, direct WeChat/Telegram/Feishu standard
actors, replaced requests and sources owned by another task remain refused.

## Evidence version limitation

VicBot does not store a per-run hash of the evidence text. The tool therefore cannot prove
cryptographically that today's `articleEvidence` is byte-for-byte what the model read. It uses the
strictest available proxy:

- The source row's `updatedAt` must be at or before the task's failed status event.
- The source's `updatedAt` must also be at or before the model-context anchor: preparation time for a
  reading task (capped at the selected run's start), otherwise the task's creation time capped at the
  run's start. A source changed while that context was live cannot be tied to the reading.
- The source version, run start, anchor, historical scope, and a SHA-256 digest of the evidence
  (id, section, text, source URL, in order) are bound into the preflight token.
- Apply re-computes all of them; any change since preflight refuses.

If the source row was touched after the failure, even adding a note bumps `updatedAt` and the
preflight refuses with `evidence-version`. If the original evidence cannot be confirmed in this way,
recovery is refused; it is never applied automatically. The intended alternative is a fresh reading,
not a hand-edited JSON object.

A historical standard-scope WeCom KF article is accepted only when the task itself proves the channel,
device and article request. This exception does not extend to arbitrary standard tasks, notify devices,
unknown scopes, direct WeChat/Telegram/Feishu standard actors, replaced article requests or a source
owned by another task.

## The real JSON fault

The reported failure is a top-level `evidenceIds` list missing one entry while nested claims still
cite that evidence. The existing parser correctly rejects the document because it did not inspect
every saved excerpt. This tool deliberately does **not** add the missing id, rewrite the JSON, relax
the parser, or fall back to a second parser. Until the parser change lands in the main code, the
preflight reports the parser error and refuses. After that change, re-running the same preflight can
accept the same historical text without a bypass in this path.

## What apply writes

Only after all checks pass:

- the parsed understanding on the source row, with a rendered brief (`persistArticleUnderstanding`);
- `<articles>/<source-id>/understanding.json`;
- the source's `understandingTaskId` is restored to the failed task after `persistArticleUnderstanding`
  clears it;
- one `article.reading.recovery` ledger row with the task, run, source version before/after, evidence
  digest, text digest, prior status, new status and artifact path.

It does not edit the failed task, write a result, deliver a message, create a memory note, dispatch
work, or call a model. Memory status may move to `pending` as part of the normal
`persistArticleUnderstanding` write; a separate delivery/verification path still owns memory.

If the durable brief is saved but restoring the source's retry link or writing the audit ledger fails,
the apply still reports `recovered` and lists the failure under `warnings`; the brief is never rolled
back over a bookkeeping failure.

## Tests

`tests/article-reading-recovery.test.ts` uses only a temporary `VICBOT_HOME` (the test preload already
creates one), `VICBOT_MEMORY_DIR`, and synthetic SQLite rows. It covers:

- read-only legacy-schema preflight with byte-for-byte database and schema equality afterwards;
- successful explicit apply, task audit preservation, artifact creation and duplicate refusal;
- an invariant invalid evidence id, proving `parseArticleUnderstanding` remains the authority and no
  top-level omission is silently repaired by recovery;
- a source changed after failure, which must refuse;
- source changes around the model-context anchor, including a change after the run started and before the failure;
- a validated standard-scope WeCom KF article, including both the `parallel` and
  `readingChannel`/`readingOwner` provenance forms, plus refusal of a WeCom channel actor as the
  apply actor;
- standard scope without WeCom KF provenance, notify-only scope and unknown scope;
- a standard-scope WeCom KF task with a foreign source or a replaced article request;
- work runs with no verdict and verdict runs whose final text is usable but whose verdict failed;
- cancelled tasks, foreign source ownership, different-request runs and plain standard requests;
- apply refusal while the database's `daemon.lock.db` exists;
- ambiguous multiple readings requiring an explicit `--run` selection.

Run it with:

```sh
VICBOT_HOME="$(mktemp -d)" VICBOT_MEMORY_DIR="$(mktemp -d)" bun test tests/article-reading-recovery.test.ts
```

No real VicBot database is read. The test file does not use OCR, language heuristics, word lists,
network access, subagents, commits, pushes or deployments.

## Integration

The preflight function is the only thing an automatic caller may invoke. Any future admin command,
CLI route, or maintenance job should call `preflightArticleReadingRecovery` and show the result; it
must not call `applyArticleReadingRecovery` without the preflight token, source version, evidence
digest and human confirmation. The script is intentionally not registered as a capability, timer or
message handler.

# Acceptance follow-up — implemented changes

This note records what changed after the [Chinese bioinformatics acceptance](bioinformatics-acceptance-2026-12-05.md).
The acceptance report remains the record of what was observed; this is the implementation and
verification record that follows it.

## P0

### Memory isolation and recall

- A conversation that names a project (`青梧课题组`, `红榉项目`, `白杨预实验`, `Project Atlas`) is
  scoped to that name before the working-folder fallback. Two projects in one folder no longer
  share project-scoped notes by default.
- A request that names another project, or one of its notes, can still compare it explicitly.
  Everything else stays out of the prompt. Notes keep their stable id, key, project, visibility,
  version, source and history.
- Mixed-script runs are split at the script boundary before tokenization. `scRNA测序` now indexes as
  `scrna` and `测序`, so `单细胞测序` can reach it.
- Recall and triage use the latest person request, not the opening goal. Delta prompts carry the
  bounded facts written after the first turn.
- Legacy notes with the same key in one project are reported in `manifest.json` and the memory view
  as conflicts with their ids. They are not merged automatically.
- Model-authored memory was already deferred until a pass is accepted; triage-proposed memory still
  waits for the same confirmation as the action it describes.

### Cost, pause and recovery

- Queued work stopped by the daily guard gets a machine-readable `pause` with source, checkpoint,
  resume event, reset time and next check. The scheduler clears it automatically when the guard
  recovers; no new message is needed.
- A boot finds running runs left by the previous process, ends them as `orphaned`, charges their
  reported usage (or admitted ceiling when cost was not reported) to the root **once**, and writes
  `run.reconcile` with the run id. The charge and the `billedAt` marker commit together.
- `seen start` events on a final task are no longer replayed by the scheduler. A new `note` still
  reopens a finished conversation; only `start`/`recover` are suppressed.

### Executable verification

- New `artifact` check: path, existence, bytes, optional `minBytes` and pinned SHA-256.
- New `table` check: CSV header, required columns, data-row count and distinct-value counts
  (`unique`). This is how a sample sheet can assert 4 records, 3 sample ids and 2 plants without
  trusting prose.
- `cmd`/`test` checks accept `expectExit`, and the receipt records the command, expected and observed
  exit code, timeout and duration.
- `file` checks accept a pinned SHA-256.
- `cmd`/`test` checks marked `readonly: true` fail if they change a declared artifact. A preview can
  say a write is needed; it cannot perform it.
- Every verification pass records receipts for `contract.artifacts` (including missing ones) in the
  task event stream. The checks tab shows the receipt next to the result.

## P1

- A new message to a conversation stuck in `needs_route` reopens the front-desk routing decision
  instead of remaining in the old waiting chain. A later, independent request (a draft or a status
  question) gets its own triage turn; it no longer has to fit the plan that could not be routed.
- The execution-engines settings panel now lists coverage for worker, chair/discussion and
  independent-review roles, with the reason an engine is unavailable.
- The detail header shows a pause line with source, checkpoint and next check time, including queued
  tasks waiting on the daily guard.

## Remaining gaps

- A note that changes the action of an **already running** plan still needs a first-class foreground
  router turn. The new `needs_route` path covers a stuck conversation, not a live plan; those changes
  continue through the plan-amendment path.
- The plan-wide budget pre-estimate and the "lock synthesis/review budget before the first branch"
  rule are still only partial; per-run reservations and hold-backs exist.
- `Retry`/`Extend` mostly re-enter through the recorded pause checkpoint, but not every legacy card
  path has been converted.
- The UI still has English section labels in the Board, discussion and technical panes. The default
  Chinese view hides model thinking, but not every technical label is translated.
- A true per-role availability matrix for every route/effort pair is not shown; the settings panel
  shows the three engine roles.
- Real Outlook, website registration/MFA, cross-day unattended runs and real-model 15-turn work
  still need end-to-end acceptance. The changes above were verified with deterministic tests and
  simulated harnesses.

## Verification

`bun run typecheck` passes. The full `bun test` suite passes, including new tests for:

- named-project isolation in one folder, explicit cross-project comparison, mixed-script recall,
  legacy key conflicts and delta facts;
- expected exit codes, file/artifact hashes, table counts, read-only preview rejection and artifact
  receipts;
- one-time orphan charging on boot, unknown-cost holds and no replay of a final task's start event.

# Workspace snapshots

A workspace snapshot is a bounded, content-addressed capture of a task's working folder, taken
**before** a worker run edits it. After the run, the daemon rescans the folder and records what
changed. It answers "what did this run touch?" and gives a durable capture to build restore on.

It is not a filesystem snapshot, a git worktree or a backup of the machine. **A read-only restore
preview is implemented; applying a restore is not.** You can see how the folder now differs from a
capture: what a restore would write, delete, create or leave alone, and whether the capture's bytes are still intact, without any
file being touched.

## Turning it on

Per task, when starting a conversation:

```bash
vic run "fix the failing test" --cwd ~/code/project --snapshot
vic say "change the parser" --new --snapshot
vic run "leave this folder alone" --cwd ~/code/project --no-snapshot
```

The web composer has a **Snapshot** checkbox next to **Browser** for a new conversation. It starts
from the daemon default, and its state is sent as an explicit choice, so unchecking it opts out even
when `VICBOT_SNAPSHOT=1`. The API equivalent is `{"type":"say", …, "snapshot":true}`; `false` is an
explicit opt-out. A say with `taskId` or one the daemon frames into an existing conversation toggles
that task for its next run. Children, handoffs and plan parts inherit their parent's choice. Splitting a message into a new conversation carries the source task's choice; merging one into another conversation leaves that task's own choice alone.

For one task:

```bash
vic snapshot t4b951f2f78 on
vic snapshot t4b951f2f78 off
```

Daemon-wide default for newly created tasks:

```bash
VICBOT_SNAPSHOT=1 vic serve
```

The flag is snapshotted on the task, so changing the environment later does not change an existing
task. Turning it on or off applies to the **next** worker run; a run already in flight keeps the
protection it started with. A tool that starts work directly through `createTask` gets the daemon
default.

## What is captured

The task's `cwd` — not the repository root and not every folder a harness might reach. The worker's
existing cwd lease is held for the whole run, so another VicBot task cannot be editing that directory
at the same time. A person or another program still can; the capture detects a file changing while it
is read and fails instead of publishing a mixed tree.

- Regular files: path, size, permission bits, mtime (for stability checks) and a SHA-256 content hash.
  Contents go into a blob store; only the hash enters the manifest, and the API strips it.
- Symlinks: path and target, never followed. A link to `/etc` or outside the folder does not read or
  copy its target.
- Empty directories are recorded.
- Directories whose names are in the exclusion list below are pruned at any depth and named in the
  manifest. Socket, FIFO and device files are named as skipped and never opened; their presence marks
  the capture incomplete because their content was never compared.
- `.git`, `.hg`, `.svn`, `.vicbot` (VicBot's own verdict folder), `node_modules`, `.venv`, `venv`,
  `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.cache`, `.next` and `.nuxt` are
  excluded by name.
- The snapshot store itself is never captured: a `cwd` that contains or is inside
  `$VICBOT_HOME/snapshots` is refused. The filesystem root, the person's home folder and its
  ancestors are refused too.

### Bounds

Defaults, overridable for the daemon:

| Limit | Default | Environment |
|---|---:|---|
| Files and symlinks | 4,000 | `VICBOT_SNAPSHOT_MAX_FILES` |
| Total file bytes | 64 MiB | `VICBOT_SNAPSHOT_MAX_BYTES` |
| One file | 16 MiB | `VICBOT_SNAPSHOT_MAX_FILE_BYTES` |
| Directory depth | 24 | `VICBOT_SNAPSHOT_MAX_DEPTH` |
| Capture and rescan time | 8 s | `VICBOT_SNAPSHOT_TIMEOUT_MS` |
| Change paths listed | 200 | `VICBOT_SNAPSHOT_MAX_CHANGES` |

Directories are capped at 10,000 and a manifest at 8 MiB. A path that is too large, unreadable,
changing, or outside the captured folder fails the whole capture. A failed capture is never
published as a partial manifest. The initial walk and its stability re-walk share one deadline; a
folder that needs two full passes may need a larger `VICBOT_SNAPSHOT_TIMEOUT_MS`.

The walk itself uses synchronous filesystem calls, but it runs in a dedicated `node:worker_threads`
worker. HTTP/SSE, health checks, timers, cancellation and other tasks keep running while a folder is
read. Cancelling a run or shutting down the daemon aborts the scan and ends that run before a harness
starts. Once shutdown begins no new capture or rescan may start, including the gap just before a
post-run rescan registers. The daemon closes that gate before it waits for outbound services, so a
slow Telegram, WeChat or browser stop cannot open a new-scan window.

When a scan is abandoned, the wrapper asks the worker to terminate and waits for the observed
`exit` event (or the equivalent termination promise) before it removes the exact staging directory
or lets the caller release the cwd lease. An unexpected worker exit also settles the pending job and
runs that cleanup; it cannot leave a promise or lease hanging. Staging removal itself is
asynchronous, so a large abandoned tree does not block the daemon thread. After a normal reply the
abort listener and a short exit watchdog remain armed until exit, so a teardown that hangs can still
be asked to terminate without releasing staging or the lease early. A worker stuck inside an
uninterruptible filesystem call can therefore hold its task longer than the deadline; that is
deliberate, because letting another task edit a folder that is still being read would be worse. The
daemon's HTTP and SSE loop remain responsive throughout. A shutdown that cannot drain still exits
after its grace period; a claimed start is left for the next boot only when no run had reached a
harness. If shutdown arrives after a run but before or during its rescan, the task remains
`working`, so boot emits a recover event instead of letting it reach a terminal verdict with an
incomplete change record. The original inbox batch is finished when a run already exists; boot
recovers from the run state rather than choosing the original start's work intent. It does not
complete the interrupted rescan itself. Recovery is a continuation, not exactly-once execution: a
harness can repeat side effects unless it checks the working folder for work already done.

### Failure blocks the run

If a task opted in and the capture cannot be completed, the run does **not** start. The task moves to
`blocked` with the reason, and an open card offers:

- **Try again** after freeing space or reducing the folder.
- **Retry without snapshots** — turns the task's flag off and resumes; this is explicit, not silent.
- **Close it.**

The capture happens before the task leaves its resting state and before the verdict file is cleared,
so no cwd mutation precedes it. A crash during capture can leave a staging directory under
`$VICBOT_HOME/snapshots/.tmp` and unreferenced blobs, but never a published manifest; a manifest is
renamed into place only after every referenced blob is durable, so no published manifest points at
missing content.

## Restore preview

```bash
vic restore t4b951f2f78 --run r7c2a91d0e33 --preview
vic restore t4b951f2f78 --run r7c2a91d0e33 --preview --json
```

The preview compares the capture with the folder as it is now and returns a plan:

- `write` — a captured file or symlink is missing, changed or replaced by another kind;
- `delete` — a file or symlink exists now but was not in the capture;
- `mkdir` — a captured directory is missing;
- `rmdir` — a directory appeared after the capture and can be removed without touching excluded
  content;
- `keep` — a directory appeared after the capture but contains an excluded folder, so it is left
  alone;
- `unchanged` — a captured file or directory already matches.

`GET /v1/tasks/:id/snapshots/:runId/restore` is the same read-only report. The path list is capped
at the configured change limit; the counts always cover the whole plan. Contents and hashes are
never returned. The actions are differences **observed now versus the capture**, not an attribution:
the preview cannot tell which differences the harness made and which came from a person, editor or
another process after the run.

Before producing a plan, the preview verifies every content blob that a write would need: the file
must be a regular file inside the private blob store, its size must match, and its SHA-256 must
equal the manifest hash. A missing, corrupt, oversized or symlinked blob is a blocker. So are an
incomplete capture, a special file in the current folder, a working folder that moved or vanished,
and a captured file that would have to replace a directory holding excluded content. A working task
is refused by the HTTP route, because its folder is moving.

The preview writes nothing: it does not create the safety capture an apply path would need, does not
take the cwd lease and does not modify the folder. Two previews may run at once; more are refused
with 429. A client disconnect stops its scan, and so does daemon shutdown; once shutdown has begun
the route answers 503 instead of starting a new preview. The route refuses a task that is working in
the same physical folder, but nested folders and aliases that are not the exact same real path are
still outside that check. It is an observation at one moment, not a
promise that nothing will change before an apply. A folder edited by a person, editor, build or
another task between the preview and an apply can invalidate the plan.

## The change list

After the run — including a cancelled, blocked or failed one — the daemon rescans and records:

- **added** files, symlinks and directories,
- **deleted** files, symlinks and directories,
- **modified** files and symlinks with `content`, `mode`, `type` or `target` (symlink target),
- counts that always cover the whole scan, and a path list capped at 200 with `truncated: true`.

Directory modes and timestamps are not compared; a directory appears only when it is added or
removed, and a file↔directory replacement is one `type` modification. A special file present at
either scan makes the list incomplete, even when adding or removing it is still reported. It is
labeled **observed since capture**, not attributed to the harness. The person, an editor, a
build or another process may have made the same changes. Excluded directories are outside the
comparison. If the rescan cannot finish, `complete` is false and `reason` says why; a partial list is
never presented as the whole truth.

An opted-in task may produce several captures — one before each `work`, `continue`, `rework` or
`verdict` run. Each is tied to its run; a later capture never replaces an earlier one. Unchanged
content is stored once (content addressing), so repeated captures of a large unchanged tree cost
mostly the walk and hashes.

## Storage and privacy

```
$VICBOT_HOME/snapshots/
  blobs/<first two hash chars>/<sha256>   file contents, mode 0600
  <task id>/<run id>/manifest.json        paths, kinds, sizes, modes, hashes
  .tmp/                                   in-progress captures; never a published snapshot
```

Snapshot directories are created `0700`. Contents never appear in an API response, CLI output,
event, ledger row or prompt; the detail view returns paths and sizes only. The manifest is validated
on read: ids, kinds, hashes and every path must be relative, non-empty, and free of `..`, absolute
paths, NULs and (on Windows) backslashes.

Snapshots are not pruned automatically. Delete `$VICBOT_HOME/snapshots` after stopping the daemon if
you need the space; this removes the review record, not the working folders.

## CLI, HTTP and UI

```bash
vic snapshots t4b951f2f78                 # captures for this task, with change counts
vic snapshots t4b951f2f78 --run r7c2a91d0e33  # captured paths and change list for one run
vic snapshots t4b951f2f78 --json
vic restore t4b951f2f78 --run r7c2a91d0e33 --preview  # read-only plan; writes nothing
vic snapshot t4b951f2f78 on|off
vic show t4b951f2f78                      # run lines include snapshot counts
```

`GET /v1/tasks/:id` returns each run's `snapshot` ref (counts and change summary) and
`snapshotError` for a capture that stopped the run. `GET /v1/tasks/:id/snapshots/:runId` returns the
bounded file/directory/skipped/excluded lists and the same change summary.
`GET /v1/tasks/:id/snapshots/:runId/restore` returns the read-only restore preview and never writes.
All three are paired-scope reads; no write route was added — turning capture on or off is the
`snapshot` variant of `POST /v1/events`, and `say` accepts `snapshot: false` as an explicit opt-out.

The task drawer's **Runs** tab shows a snapshot column and a capture section with changed paths. Each
capture has a **Preview restore** button that fetches the read-only plan and renders its counts,
paths or blockers in place; it never offers an apply action. The composer checkbox and this button
are the web client's snapshot controls.

## Limits in this version

- **No restore apply.** The preview and blob verification are delivered and tested. Applying a plan
  still needs explicit approval, a safety capture of the current tree, an overlap-aware cwd lease
  that recognises nested and symlinked paths, recoverable partial-failure handling and a post-apply
  verification. Until then the command refuses to write and says so.
- **The preview does not prove safety.** The saved post-run change list is partial and has no
  post-run fingerprints, so the preview cannot tell which current differences came from the harness
  and which came later. It labels the comparison "observed now versus capture" and never attributes
  changes to the run.
- **The preview scans twice.** Like a capture, it re-walks and re-hashes the folder to detect a file
  changing between passes. A folder that needs two passes cannot produce a plan within the scan
  timeout, even if one pass would have fit.
- Excluded dependency and VCS metadata is not protected or compared. A task that edits
  `node_modules` directly is outside the capture.
- Hard links are recorded as separate files; restoring would flatten them. Ownership, ACLs, xattrs,
  timestamps and sparse layout are not preserved.
- A concurrent edit can make a capture fail, but the scan cannot lock out every external writer. It
  detects per-file changes and path-set changes during the walk; a write that completes between two
  separate entries can still be observed as part of the captured state. Each directory, symlink
  parent and file inode is re-resolved before use, but a path-based walk cannot make a directory
  swap atomic; a writer that wins that narrow race can still affect what is seen.
- A worker stuck in an uninterruptible filesystem call keeps its task's cwd lease until the worker
  exits or the daemon restarts. Cancellation does not pretend the scan stopped safely; HTTP, SSE and
  other tasks stay responsive while that task waits.
- Directory-entry durability uses `fsync` where the platform permits it. On filesystems that do not
  support directory `fsync`, the "no published manifest points at missing content" guarantee is
  best-effort rather than a power-loss proof.
- Snapshots are per task `cwd`. Two task paths that are symlink aliases of one directory can still
  run concurrently; use the canonical path if that matters.
- Contents of `.env`-style files are stored on the daemon host like any other captured file. There is
  no secret filtering; the API never returns contents, but the blob store is only as private as the
  daemon's data directory.

## Files and tests

- `src/engine/snapshot.ts` — capture, hardened manifest validation, content-addressed blobs, bounded
  walk, stability verification, change scan, blob verification, a read-only folder scan and the API
  detail view.
- `src/engine/snapshot-async.ts` — `node:worker_threads` lifecycle, observed-exit timeout/abort,
  asynchronous exact-staging cleanup and the promise the loop awaits.
- `src/engine/snapshot-worker.ts` — worker entry point; the synchronous scanner and blob hashing run
  there.
- `src/engine/restore.ts` — the read-only restore preview: plan, blockers, blob preconditions and
  bounded path output.
- `src/engine/loop.ts` — capture before `clearVerdict()`, block-and-card on failure, rescan after the
  run, and the cancelled-before-harness path.
- `src/engine/live.ts`, `src/wake/worker.ts` — scan abort registration, shutdown inbox preservation
  and whole-job lease renewal.
- `src/engine/create.ts`, `src/engine/tasks.ts` — the per-task flag, inheritance and toggle.
- `src/server.ts`, `src/openapi.ts`, `src/cli.ts` — snapshot inspection and restore.
- `ui/features/thread/options.ts` — snapshot preference for a message.
- `tests/snapshot.test.ts` — capture, exclusions, symlinks, modes, caps, special files, unreadable
  files, path validation, dedupe, change kinds, incomplete scans and truncation.
- `tests/snapshot-flow.test.ts` — a real daemon and the null harness: opt-in, per-task and
  daemon-wide defaults, explicit opt-out, an impossible capture blocking before writing with a
  retry without snapshots, a say toggling an existing task, a framed say, a cancelled task refusing
  the toggle, a split keeping the source choice, cancellation while a barrier-held capture is being
  prepared, cancellation withdrawing only the note reserved by that turn and leaving an earlier
  delivered note read, the cwd lease excluding a second task during capture, shutdown/restart
  preserving a claimed start event during capture or rescan, and a shutdown in the narrow gap
  before rescan registration leaving the task working for boot recovery rather than terminating it.
- `tests/restore.test.ts` — preview plans for writes, deletes, directories, type replacements, mode
  changes and symlink retargets; excluded directories kept; incomplete captures, moved folders,
  special files, missing/corrupt/symlinked blobs and bounded path lists; two concurrent previews
  plus a 429 refusal and an aborted scan; a preview leaves every file and directory untouched.
- `tests/restore-shutdown.test.ts` — a real Bun process begins shutdown while a barrier-held preview
  is scanning: the shutdown signal is aborted before slow service cleanup, the preview loses its
  worker and rejects, its concurrency slot is released, and the HTTP route answers 503.
- `tests/snapshot-async.test.ts` — the worker path: a barrier-held capture leaves the event loop
  free, an abort waits for observed worker exit, removes the exact staging directory and publishes
  no snapshot; an unexpected worker exit settles the caller and cleans staging; a worker-reported
  limit reaches the caller; an exit/cleanup trace proves cleanup follows the worker's exit; a
  post-reply hang is terminated by abort and by the exit watchdog without early cleanup; and a
  rescan returns or aborts its scan.
- `tests/snapshot-child.test.ts` — the compiled transport: a barrier-held child scan is aborted
  after the child exits and a fresh child job then succeeds; a held child job times out, is killed,
  and is replaced by a fresh one.
- `tests/compiled.test.ts` — one real `bun build --compile` executable run outside the checkout:
  health, hashed UI assets, manifest and icons, embedded templates, first-party harness discovery,
  bundled packs, a null-harness snapshot run, the restore preview, PDF extraction and the browser
  helper's usage output. macOS/Bun only; Linux and Windows builds are not exercised.

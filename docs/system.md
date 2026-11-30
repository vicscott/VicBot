# System health

VicBot is meant to be left running, so its operator needs one honest place to ask: is the daemon
healthy, how much is stored, what is queued, and what did it log? The System health view answers that
read-only, without SSH and without sending anything to a harness.

## Routes

- `GET /v1/system` — available to every paired device. A `SystemView` with runtime identity and
  uptime, memory, storage sizes, live record counts, harness probe and breaker state, and today's
  host-wide spend guard.
- `GET /v1/system/logs?limit=` — **full scope only**. The newest records from the active JSONL event
  log, newest first.

Both are also in `GET /v1/openapi.json`. `/healthz` remains the unauthenticated liveness probe and
keeps its small shape; the health view is for someone who is already paired.

## What the view contains, and what it never does

The view is an allowlist, not a redaction pass over arbitrary state:

- Runtime: `version`, `bun`, `platform`, `arch`, `pid`, `mode` (`development` when `VICBOT_DEV=1`),
  `startedAt`, `uptimeSec`, `time`.
- Memory: `rss`, `heapUsed`, `heapTotal` in bytes. These are a point-in-time runtime reading, not a
  leak diagnosis and not comparable across runtimes.
- Storage: database and WAL sizes, active-log size and the number of existing log files. Sizes are
  null when the store is in memory or the path is not a regular file. **No absolute paths are
  returned.**
- Counts: tasks and open tasks, conversations (root tasks, merged conversations excluded), runs and
  running runs, visible messages (suppressed deliveries excluded), open cards, armed and due watches,
  pending watch deliveries, attachments and their bytes, and saved sources. Each is a live
  `COUNT(*)`/`SUM` read of what is stored. It says how much there is, never whether the content is
  good.
- Harness: one row per installed harness with its probe availability and in-memory start-failure
  breaker state, retry time and clipped problem. This is the same state `GET /v1/meta` reports.
- Spend: the same host-wide `DailyCapView` that `/v1/usage` returns, including a refused
  configuration problem and the truncation flag.

The view carries no environment values, prompts, message text, report text, attachment contents,
tokens, device rows, or absolute paths.

## The event log tail

The daemon's structured log (`$VICBOT_HOME/logs/vicbot.jsonl`) is written through an allowlisted
detail schema and redacted at write time ([daemon.md](daemon.md)). The health route reads **at most
the newest 256 KiB of the active file**, parses complete lines, and redacts each record again on
read, so a hand-edited or older file cannot bypass the allowlist. Malformed lines are counted and
never returned.

- Default 50 records, maximum 200; `limit` clamps to that range and a non-number is a 400.
- `exists: false` when the active file is missing or is not a regular file (including a symlink).
- `truncated: true` when older bytes were skipped, a partial first line was dropped, or the limit cut
  the result.
- Rotated files (`.1`, `.2`, …) remain on disk for the operator but are not served. There is no
  download endpoint.

Log details can still name task and run ids and an error string; that is why the route needs a
full-scope device. It is not a crash-dump collector and does not include OS core dumps, service
manager output, process trees or CPU sampling.

## Clients

- **Web shell.** **Status** in the sidebar opens the dialog: runtime and uptime, storage, counts,
  harness state, today's spend guard, and — on a full-scope device — the recent sanitized events.
  **Refresh** re-reads everything. A standard or notify device sees the same view without the log
  section. If the page is newer than the daemon, the dialog says so instead of showing an empty
  panel.
- **CLI.** `vic status [--json]` prints the same view in a compact form, including `Daily cap` lines
  from the shared usage formatter.

## Limits, stated plainly

- Counts are live queries. On a very large personal store they are cheap but not free; the endpoint
  is for an operator opening a dialog or a script polling occasionally, not a high-frequency probe.
- Memory numbers are the runtime's own report. They are not a promise about the OS view.
- "Due" means an armed watch whose `next_at` has passed; it does not promise that the firing has
  started.
- The view is local to the daemon's SQLite file and event log. Nothing in a health request goes to a
  harness or the network.
- Validation is macOS/Bun 1.4.2 plus system Chrome. Linux and Windows were not exercised.

## Verification

`tests/system.test.ts` covers the view's identity fields, exact counts, merged-conversation and
suppressed-message exclusion, the absence of paths in the serialized view, newest-first and bounded
log reading, malformed-line counting, re-redaction of a credential shape, missing and symlinked log
files, the 256 KiB tail path with a partial first line, limit parsing, and route scopes through the
real handlers (paired reads health, notify is refused the log, full reads it). The sidebar dialog was
opened in system Chrome against a temporary daemon, including the full-scope recent-events section;
the temporary daemon and its data were removed.

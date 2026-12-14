# Running VicBot as a daemon

VicBot is designed to be always ready: the daemon owns one data directory, keeps the worker and timers
running, and serves the web UI and `/v1` API on loopback. Clients (browser, phone, CLI) connect to it.
The web client is installable over HTTPS or localhost; see [pwa.md](pwa.md) for the shell cache,
offline behaviour and the private-network TLS path.

This version makes the process safe to supervise. It can also write and, with explicit confirmation,
register a per-user service definition on the host. It does not create a system-scoped service or
elevate privileges.

## What the daemon guarantees

| Behaviour | How |
|---|---|
| One daemon per data directory | An exclusive SQLite transaction on `$VICBOT_HOME/daemon.lock.db`, acquired before any recovery or DB mutation. A second daemon prints `another VicBot daemon already owns …` and exits **2**. |
| No recovery before ownership | `serve()` takes the lock, then seeds templates, loads harness, settles orphans, then binds. |
| Graceful stop | `SIGTERM`/`SIGINT`: stop timers and the worker, wait `VICBOT_SHUTDOWN_GRACE_MS` (default 10 s) for running tasks, kill live harness, checkpoint the WAL, close the DB, release the lock, exit 0. |
| Crash recovery | On the next boot: stale jobs cleared, runs marked `orphaned`, interrupted tasks requeued with a restart note (`recover` work item). A `SIGKILL` leaves no stale lock — the OS releases the SQLite lock. |
| No new work during a stop | The listener stops accepting, then mutations return 503 while running tasks drain. |
| Probes are owned | Harness probes are tracked and killed with the daemon; a hanging third-party probe cannot outlive a stop. |
| Outbound clients stop first | A shutdown aborts the Telegram long poll before draining; its update offset is kept in `telegram-offset.json`. |
| Health | `GET /healthz` → `{ ok, version, pid, uptimeSec, busy }`. Host-guarded but needs no token. |
| Logs | stdout/stderr; journald on Linux, files on macOS, a redirected log file on Windows. A separate structured JSONL event log is rotated and redacted. |
| Child cleanup | Harness, probe, command-check, conformance-check and PDF-extraction children run in their own process group on POSIX. Cancellation, timeout and shutdown signal the group, not just the direct child, while that direct child is running. Once it exits, no group signal is sent, including a delayed escalation, because the process-group id may be reused. |

The lock is per `VICBOT_HOME`, not per port. Two daemons with different ports but the same data directory
still refuse to run together.

## Single-file build

`bun run build` produces one executable at `dist/vicbot` (Bun adds `.exe` on Windows). Build on the
target platform; Bun does not cross-compile here. The binary embeds the web shell, templates,
first-party harness manifests and bundled domain packs, so it does not need the checkout. User
plugins are still read from `$VICBOT_HOME/harness`, and all data, captures and logs stay under
`$VICBOT_HOME`.

Put the executable on your `PATH` to use these commands from any terminal.

```sh
vicbot start
vicbot status
vicbot stop
vicbot help
```

`start` waits for the daemon to become healthy and sends its console output to
`$VICBOT_HOME/logs/daemon-console.log`. `stop` drains the daemon that owns the selected
data directory. Use `vicbot serve` to keep it in the foreground. Package installs also
provide the `vic` alias.
To give `start` persistent settings, put `VICBOT_*` assignments in
`$VICBOT_HOME/daemon.env`. Environment variables set in your shell take precedence.

A compiled binary runs snapshot capture, rescan, folder scan and blob verification in a child process
instead of a worker thread, because Bun does not embed a worker's relative imports. PDF extraction and
the harness-facing browser helper are internal subcommands of the same executable. The source checkout
keeps the worker-thread path, and both call the same snapshot job code.

`tests/compiled.test.ts` builds a binary, runs it from a fresh directory with `PATH` stripped of harness
commands, and checks health, the hashed UI assets, manifest and icons, template seeding, bundled
harness discovery, bundled packs, a null-harness task with a snapshot, the restore preview, PDF text
extraction and the browser helper's usage output. It has run on macOS with Bun 1.4.2 only; Linux and
Windows builds have not been exercised, and a full browser session through a compiled binary was not
run. The binary is not signed or notarized.

## Generate, install and inspect a service definition

`vic service print` fills in the current executable, data directory, host and port. It writes nothing
except the file you ask for and registers nothing:

```sh
vic service print --platform linux   --out vicbot.service
vic service print --platform macos   --out com.vicbot.agent.plist
vic service print --platform windows --out vicbot-task.xml
```

The install/uninstall commands and platform notes are printed to stderr, so stdout stays clean for
redirection. The generated file bakes in `PATH` (harness probing uses it), `VICBOT_ALLOWED_HOSTS`, and
the configured Telegram, WeChat, speech and Outlook settings, so regenerate it after moving Bun, a
harness CLI or a credential. A generated file with a bridge/provider key is written mode `0600`.

### Diagnose a host or client

`vic doctor` is a read-only preflight: Bun version, `/healthz`, the authenticated actor and scope,
harness availability and route mapping, data-directory writability and permissions, lock and event-log
presence, the generated service file, and whether this shell listens beyond loopback. `--json` prints
one report for a script; `--out` names a custom service definition. It does not open the lock, probe
plugin code, query the service manager or print a token. With a remote `VICBOT_URL` it skips this
machine's data, lock, log, service and listener checks. See [doctor.md](doctor.md).

A missing service definition is a warning while a daemon is reachable: it may be a manual start or a
registration under a custom path. A present definition is informational, not proof that the manager
loaded or supervises it. Use `vic service status` for the manager's own state; doctor checks only the
generated file.

### Install, status and uninstall

`install` and `uninstall` show a plan first — platform, generated path, data directory, and every
service-manager argv — and change nothing unless `--yes` is present:

```sh
vic service install --yes
vic service status
vic service uninstall --yes
```

`install` writes the definition with mode `0600` (it may contain bridge credentials) and then calls the
host manager: `systemctl --user` on Linux, `launchctl` on macOS, or `schtasks` on Windows. A manager
failure is reported; the definition is left in place so it can be inspected and the command retried.
`uninstall` stops/disables through the same manager and removes **only** the generated definition. It
never deletes `$VICBOT_HOME` or any other data, refuses a path inside the data directory, and refuses
to overwrite or remove a file that does not look like the VicBot definition it generated. If the
manager fails for an ambiguous reason, or cannot be run at all, the definition is retained and the
command exits nonzero. It is removed only when the manager succeeds or explicitly reports the
unit/task absent, so a retry is safe and a registered service is not left pointing at a deleted file.

`status` is read-only: it asks the manager for state and prints `installed`, `running`, `stopped` or
`unknown`; it does not print the manager's raw output. A missing manager is `unknown (service manager
unavailable)`, not a claim that a generated file is running. Installation and removal are per-user and
need no root. If `--platform` names a different platform than the host, the command refuses unless
`--force-platform` is supplied; the override is only for hosts where that manager is actually present.
The CLI never echoes a known bridge credential from a manager error.

The generated file and the registered service are separate things. `print` and `--out` only generate;
`install --yes` registers; deleting a file does not unregister a service. `uninstall --yes` removes the
registration and generated file when the manager confirms the service is stopped or absent; otherwise
it retains the file and exits nonzero.

### Linux (systemd user unit)

```sh
vic service print --platform linux --out ~/.config/systemd/user/vicbot.service
systemctl --user daemon-reload
systemctl --user enable --now vicbot
journalctl --user -u vicbot -f
```

For a headless machine, enable lingering once so the unit runs without an active login:
`loginctl enable-linger $USER`. `Restart=on-failure` restarts crashes, not clean stops.

### macOS (launchd LaunchAgent)

```sh
mkdir -p ~/.vicbot/logs
vic service print --platform macos --out ~/Library/LaunchAgents/com.vicbot.agent.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.vicbot.agent.plist
```

Logs: `~/.vicbot/logs/vicbot.out.log` and `vicbot.err.log`. `KeepAlive` restarts after a crash.
Remove with `launchctl bootout gui/$(id -u)/com.vicbot.agent`.

### Windows (Task Scheduler)

```powershell
vic service print --platform windows --out "$env:APPDATA\VicBot\vicbot-task.xml"
schtasks /Create /TN VicBot /XML "$env:APPDATA\VicBot\vicbot-task.xml" /F
schtasks /Run /TN VicBot
```

Treat this definition as experimental until it has actually been run on Windows.
This is a per-user task that starts at logon and restarts on failure — not a true Windows service.
Because Task Scheduler XML has no environment block, the action runs through `cmd` to set the same
generated environment and redirects output to `$VICBOT_HOME\logs\vicbot.log`.
For a true service, wrap the same command with WinSW or NSSM.

## Outbound proxy

Everything the daemon fetches — Telegram, Graph, Feishu, X, paper metadata, the update feed — goes
through Bun's `fetch`, and Bun honours `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. On a host where a
local proxy (Clash, Surge, Proxyman, a corporate MITM) is doing the egress, Bun's own connections can
fail while `curl` succeeds, with the unhelpful message

```
unknown certificate verification error
```

That is not a certificate problem: the same request through the proxy's HTTP listener works every
time. Point the daemon at the proxy in one of two ways:

- `~/.vicbot/proxy` containing one line, for example `http://127.0.0.1:7897`. This is read at startup,
  so it also works for a daemon started by hand or by a service manager that never sees a shell
  profile. `VICBOT_HOME/proxy` follows `VICBOT_HOME`.
- `HTTPS_PROXY` in the environment, or in `$VICBOT_HOME/daemon.env` for `vic start`. The environment
  wins over the file.

`127.0.0.1`, `localhost` and `::1` are always added to `NO_PROXY`: the Proton Mail Bridge, the WeChat
callback listener and the daemon's own API are all loopback, and a proxy in front of them is a failure
mode with no upside. When a proxy is in use the daemon says so at startup:

```
Outbound HTTPS goes through http://127.0.0.1:7897.
```

A malformed value is refused with a message rather than applied silently, and a failure to read the
file never stops the daemon.

## Structured event log

After taking the data-directory lock, the daemon appends one JSON object per line to
`$VICBOT_HOME/logs/vicbot.jsonl`. Each record carries `ts`, `level`, `event`, `version`, `pid` and an
allowlisted `details` object (task/run/watch IDs, route, status, counts, duration, port, and bounded
sanitized error text). It does not intentionally record prompts, message bodies, model output, request
headers or the environment. An error detail can still contain caller-supplied free text; redaction is
best-effort and cannot guarantee that arbitrary text contains no secret.

The events currently written are `daemon.starting`, `daemon.started`, `daemon.start_failed`,
`daemon.stopping`, `daemon.stopped`, `task.engine_error`, `keeper.error` and `watch.start_failed`.
This is an operational event log, not an audit trail of every request or model action.

Rotation is size-based and bounded: when the next line would exceed `VICBOT_LOG_MAX_BYTES` (default
5 MiB), the current file becomes `.1`, older backups shift up, and at most `VICBOT_LOG_MAX_FILES`
(default 5) backups are retained. That is a rotation trigger, not a strict size ceiling: a single
record larger than the threshold can exceed it. A restart continues the same file family; unrelated
files in the logs directory are never touched. Set `VICBOT_LOG_FILE` to move the base file.

Redaction is best-effort. It covers credential values from environment variables whose names look like
tokens, secrets, passwords or API/AES/private keys; URL query credentials; `Bearer` values;
Telegram-shaped bot tokens; `sk-` API keys; and PEM private keys. When an object is walked, recognizable
keys are redacted even when their values are unknown — including camelCase names such as `accessToken`
and header-style names such as `x-api-key`. Details are redacted **before** they are truncated, so
truncation cannot leave a partial secret. The sink refuses a symlinked immediate logs directory,
symlinked base file, or symlinked rotated file, and opens the final path with `O_NOFOLLOW` where the
platform supports it. It does not check every ancestor directory or claim to close every path-swap
race. On POSIX the file is made `0600`; Windows mode bits are not an ACL guarantee, so protect the data
directory with Windows permissions. A logging failure emits one sanitized warning to stderr and never
stops the daemon.

stdout/stderr remain the service manager's streams — journald on Linux, the launchd files on macOS, or
the redirected file on Windows. The JSONL sink does not rotate or redact those streams, and it does not
provide an API log viewer.

## Upgrades and backup

1. Stop the daemon (the service manager sends `SIGTERM`; it waits for harness to exit).
2. Replace the code or binary.
3. Regenerate and reinstall the service file if Bun or a harness CLI moved (PATH is baked in).
4. Start it again. Schema migrations are additive; the WAL is checkpointed on shutdown.

To back up, stop the daemon and copy the whole `$VICBOT_HOME` (database, memory, sessions, context,
workspace captures). Copying while it runs is not supported. Per-task workspace capture is available;
applying a capture back to a working folder (restore) is still on the roadmap.

## Data directory

```
$VICBOT_HOME/
  vicbot-v1.db      tasks, runs, thread, cards, devices, ledger, saved sources
  daemon.lock.db    ownership lock (safe to leave in place)
  telegram-offset.json  last processed Telegram update (only when the bridge runs)
  memory/           instructions, notes, manifest
  snapshots/        opt-in workspace captures and content-addressed blobs
  sessions/  context/  work/
  logs/             vicbot.jsonl and rotated backups (structured events)
```

## Security posture

- Binds `127.0.0.1` by default. Remote access is for a private network (Tailscale, WireGuard, LAN),
  never the public internet; pair devices with `vic pair`.
- No built-in TLS. Put a reverse proxy in front if the network is not already encrypted, and keep
  `VICBOT_ALLOWED_HOSTS` in sync.
- The daemon runs as your user and passes ordinary environment variables to harnesses. Telegram,
  WeChat and `VICBOT_ASR_API_KEY` credentials are filtered from child environments. An explicit
  `OPENAI_API_KEY` is still inherited because provider-backed harness CLIs commonly use it. Treat
  harness plugins as trusted local code (see [harness-plugins.md](harness-plugins.md)).

## Honest limits in this version

- Service definitions and the install/status/uninstall plan are generated for all three platforms.
  Only macOS/Bun 1.4.2 has run the repository's tests, and those tests use an injected runner: no test
  invokes `systemctl`, `launchctl` or `schtasks`, and Linux and Windows have not been exercised. Run a
  smoke test on each target host before claiming that platform's registration works.
- Accept command checks through the platform shell: `/bin/sh -c` on POSIX, `%ComSpec% /d /s /c` on
  Windows (`shellFor` in `src/engine/verify.ts`). Windows execution is implemented but not yet exercised
  on a Windows host.
- Child cleanup is process-group based on POSIX and `taskkill /T` on Windows. A descendant that
  deliberately creates a new session/process group can escape the group. The daemon does not signal a
  group once the direct child has exited, including cancellation/timeout escalation: the pid/group id
  can be reused, so a descendant that outlives a clean exit is outside this guarantee. The direct
  child's exit state gates every group signal, which reduces reuse exposure but is not an atomic
  OS-level identity guarantee. Command checks drain output while retaining a bounded tail, and both
  command checks and PDF extraction bound their own wait with a deadline and bounded reader
  cancellation, so a descendant holding a pipe cannot hang the daemon indefinitely. OS scheduling can
  delay timers, and on Windows synchronous `taskkill` can add up to its 2-second timeout. Windows tree
  termination has not been exercised on a Windows host; even a completed `taskkill` call proves only
  that the command ran, not that every descendant was found and terminated.
- The Telegram bridge is exercised against a mocked Bot API only; a live bot token, real delivery and
  rate limits still need a smoke test. The WeChat Official Account adapter is mock-tested too; a live
  account, a public HTTPS callback and Tencent's server configuration still need a smoke test. It is
  a separate opt-in listener; personal-WeChat protocols remain out of scope. There is no QQ bridge.
  See [telegram.md](telegram.md) and [wechat.md](wechat.md).
- Workspace snapshots capture and report changes, but there is no restore yet. Excluded dependency
  and VCS metadata, hard links and file metadata beyond permission bits are outside the capture.
- No built-in TLS or auto-update.
- The shutdown latch and the snapshot scan gate are process-lifetime state. A real daemon exits
  after a stop; embedding VicBot in a longer-lived process and starting a new daemon lifetime in
  place after shutdown is not supported. `startWorker` refuses to start while a scan is still
  registered, rather than silently leaving an older scan owning the folder.

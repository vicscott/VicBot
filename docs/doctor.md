# Check an installation

`vic doctor` is a read-only preflight for a VicBot host or client. It answers the questions that
usually come first when the web UI is blank, a task will not start, or a phone cannot connect:

- Is this Bun new enough?
- Is the daemon reachable, and is it actually VicBot?
- Is this client authenticated, and with which scope?
- Are harnesses available, and is every route mapped?
- Does the data directory exist, is it writable, and can other local users read it?
- Is the ownership lock and the structured event log where this shell expects them?
- Is a generated service definition present?
- Is this shell configured to listen beyond loopback?

```sh
vic doctor
vic doctor --json
vic doctor --out ~/.config/systemd/user/vicbot.service
```

`--json` prints one machine-readable report and nothing else. `--out` points the service-file check at
a custom definition; without it, doctor uses the platform's default per-user service path. A malformed
`VICBOT_URL` fails with a clear message before any request.

For a remote daemon:

```sh
VICBOT_URL=http://10.0.0.2:7420 VICBOT_TOKEN=vb_... vic doctor
```

## Exit status

| Exit | Meaning |
|---|---|
| `0` | No check failed. Warnings and informational checks do not change the exit status. |
| `1` | At least one check failed, or the command itself could not run. |

A warning is a real finding but not necessarily an outage: a missing generated service definition
while a daemon is reachable is a warning, because it may be a manual start or a registration under a
custom path. A `fail` is something to fix before relying on the daemon.

## What is checked

| Check id | What it reads | Failure and warning examples |
|---|---|---|
| `runtime` | This CLI's Bun version, platform and architecture. | Bun older than 1.3.0 fails. |
| `daemon` | `GET /healthz` with a 2.5 s timeout. Uses `ok`, `version`, `pid`, `uptimeSec` and `busy` only. | Nothing listening, a timeout, a redirect, a non-2xx answer, or a response without the VicBot health shape fails. A different daemon version warns. |
| `auth` | `GET /v1/meta` with `VICBOT_TOKEN` when set. Uses `you.device` and `you.scope` only. | 401 fails with pairing guidance; 403 is access denied and does not claim the token is valid. |
| `harness` | The `harness` list and `mapping` in `/v1/meta`. | No harness, or none available, fails. An unavailable or paused harness, a mapping that misses any of the nine route/effort combinations, or a mapping that names an unknown or unavailable harness warns. When the daemon is down, local manifest file counts are shown instead; plugin code is not run. |
| `data` | `$VICBOT_HOME`, the database and their POSIX permission modes. | A missing or unwritable directory fails. On POSIX, group/other access warns; Windows mode bits are not treated as an ACL. A missing database while a daemon is reachable warns about a possible wrong `VICBOT_HOME`. |
| `lock` | Whether `$VICBOT_HOME/daemon.lock.db` exists. | A lock while the daemon is unreachable is normal after a stop. A missing lock while a daemon is reachable warns about a different data directory. |
| `logs` | `$VICBOT_HOME/logs/vicbot.jsonl` (or `VICBOT_LOG_FILE`): size, POSIX mode and last write. | Missing while a daemon is reachable warns. On POSIX, group/other access warns. Contents are never read. |
| `service` | Whether the generated service definition exists, and its file type. | Present and reachable is informational: a file does not prove registration or supervision. Present but daemon unreachable warns. Missing while the daemon is reachable warns that it may be manual or under a custom path. Symlinks and non-files warn. |
| `listener` | This shell's `VICBOT_HOST` and `VICBOT_LOCAL_TRUST`. | A host outside loopback warns. The value may differ from the daemon's actual environment. |
| `scope` | Only for a remote target: states that local data, lock, log, service and listener checks were skipped. | Informational. |

`data`, `lock`, `logs`, `service` and `listener` describe **this machine**. With a remote `VICBOT_URL`
they are not run, because this client's `$VICBOT_HOME` is not the server's. The report says
`target.scope` is `remote` and includes the `scope` check instead.

## What it deliberately does not do

- **It does not write the data directory.** It does not open the lock, create the database, load
  harness adapters, probe plugin commands or rotate logs. An authenticated `/v1/meta` request may
  update that paired device's `lastSeen` on the server, like any authenticated API request.
- **It does not query the service manager.** Presence of a definition does not prove the unit/task is
  loaded or running. Use `vic service status` for the manager's answer.
- **It does not prove lock ownership.** A lock file proves only that a file exists. The daemon's
  ownership is an open SQLite transaction; doctor does not contend for it.
- **It does not follow redirects.** Both probes use `redirect: "manual"`, so a bearer token cannot be
  forwarded to another origin by a redirect. A redirect is reported as a failed health response.
- **It does not print secrets or raw responses.** It never prints a token, pairing code, service file,
  environment variable or response body. `VICBOT_TOKEN` is sent only to `/v1/meta`, not `/healthz`.
  Harness labels, versions and problems are allowlisted, stripped of control characters and clipped;
  known credential values are redacted before display.
- **It does not check page rendering or mobile installation.** The browser client and PWA have their
  own checks in [pwa.md](pwa.md).

Responses are capped at 128 KiB and each probe has a 2.5 s timeout. A body that exceeds the cap or is
interrupted fails the check; a valid JSON prefix followed by excess or missing bytes is not accepted.
Doctor validates the JSON shape it uses and ignores extra fields rather than relaying them.

## JSON report

```json
{
  "product": "vicbot",
  "version": "1.0.0",
  "runtime": { "bun": "1.4.2", "platform": "darwin", "arch": "arm64" },
  "target": { "url": "http://127.0.0.1:7420", "scope": "local" },
  "checks": [
    {
      "id": "daemon",
      "title": "daemon",
      "status": "ok",
      "summary": "VicBot 1.0.0 · pid 4242 · up 2m · idle",
      "detail": "/healthz answered at http://127.0.0.1:7420"
    }
  ],
  "summary": { "ok": 8, "warn": 0, "fail": 0, "info": 1, "healthy": true },
  "generatedAt": 0
}
```

`status` is `ok`, `warn`, `fail` or `info`. `id` is stable for scripting; `title`, `summary` and
`detail` are human text and may change. `generatedAt` is epoch milliseconds. `summary.healthy` is true
exactly when `fail` is zero.

## Permission warnings

On POSIX, the daemon creates its data directory with the process umask, so a typical macOS install
can be `0755`, and its SQLite file can be `0644`. If another local account can read that directory, it
can read conversations, memory and logs. Doctor warns rather than silently changing permissions. On
Windows, mode bits are not an ACL, so doctor does not infer effective access from them. On a personal
POSIX host, tighten them:

```sh
chmod 700 ~/.vicbot
chmod 600 ~/.vicbot/vicbot-v1.db ~/.vicbot/vicbot-v1.db-wal ~/.vicbot/vicbot-v1.db-shm 2>/dev/null || true
chmod 600 ~/.vicbot/logs/vicbot.jsonl
```

On POSIX the `logs` directory and the structured log file it creates are already `0700` / `0600`; the
data directory and database are the common gaps. Permission checks are advisory: they test this user's
access and mode bits, not every ACL, mount option or SQLite write path.

`vic doctor` works from the host and can diagnose a daemon that is down. Once the daemon is
reachable, the System health view (`GET /v1/system`, `vic status`, the sidebar Status dialog) shows
its internals: live record counts, storage sizes, harness breaker state and a bounded, sanitized
event-log tail. See [system.md](system.md).

## Files and tests

- `src/doctor.ts` — check collection, bounded probes, URL sanitization, allowlisted parsing, JSON
  report and text formatter.
- `src/cli.ts` — `vic doctor [--json] [--out file]`.
- `tests/doctor.test.ts` — healthy and unreachable daemons, 401 versus 403, timeouts, redirects,
  interrupted and oversized bodies, malformed health and metadata, remote skips, loopback-versus-
  hostname classification, incomplete and unknown route mappings, unreadable data paths, version
  mismatches, data/service/log warnings, URL credentials and extra-field exclusion.
- `tests/cli.test.ts` — the real CLI's JSON output, non-zero exit on failure, secret omission and
  argument refusal.

The suite uses fakes and temporary directories. A manual check on macOS with Bun 1.4.2 started an
isolated daemon with `VICBOT_HARNESSES=null` and confirmed the reported health, local actor, harness
mapping, lock and log; a temporary `--out` definition was reported as informational, and the missing
default service file as a warning. The daemon-created data directory was `0755` and its database
`0644`, which doctor correctly reported as warnings with exit 0. Linux and Windows were not exercised
on their hosts in that check.

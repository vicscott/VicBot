# Runtime isolation

VicBot starts every agent runtime — the Pi SDK worker and each executable harness plugin — with an
operating-system sandbox around it. The sandbox is generated from the task policy (`read-only`,
`workspace-write`, `danger-full-access`, and whether the policy withholds network), applied to the
worker process, and inherited by everything that process starts. It is not a prompt instruction and
not a tool-list convention: `src/harness/isolation.ts` builds the profile, `src/harness/proc.ts`
starts the wrapper, and the kernel denies the syscall when a rule does not allow it.

```text
vic run "summarise this folder" --cwd ~/work/notes
        │
        ├─ engine/policy.ts decides trust, sandbox, tools, network
        ├─ harness/pi.ts builds the run's writable/readable/protected roots
        └─ harness/proc.ts starts: sandbox-exec -p <profile> bun <worker>   (macOS)
                                  bwrap --ro-bind / / --bind <workspace> … (Linux)
```

## What is enforced

The table is the Pi SDK worker, the run the host fully controls. External runtimes differ only in
the two rows that say so: they keep `exec` and may write their own account files.

| Access | `read-only` | `workspace-write` | `danger-full-access` |
|---|---|---|---|
| Read the task folder | yes | yes | yes |
| Read VicBot's home (`VICBOT_HOME`: sessions, memory, database) | denied | denied | not confined |
| Read the operator's home | denied (Pi SDK worker) | denied (Pi SDK worker) | not confined |
| Write the task folder | no (only `.vicbot/`) | yes | not confined |
| Write the worker's disposable home, native session store | yes | yes | not confined |
| Write outside those roots | no | no | not confined |
| Start a new program | Pi SDK worker: only its entry, runtime and `/usr/bin/env`; external runtimes: yes | yes (children stay confined) | yes |
| Listen on a socket | no | no | not confined |
| Reach the network (default `policy` mode) | the model's port only | yes | yes |

The Pi SDK worker is the strict case: it gets a disposable `HOME`, so the operator's home is closed
to it as well. Every executable runtime — the `pi` CLI compatibility path, Codex, DeepSeek Harness,
`omp` and any installed stdio plugin — is an external binary that keeps its own login, cache and
session files in the account's home, so it runs with a host-scoped write rule: the account is
writable **except** VicBot's home and the task folder (when the run is read-only), which stay
protected, plus the native session store and prompt file granted explicitly. Those runtimes keep
`exec` (they start their own agent binary) and their children inherit the filesystem and network
rules. `VICBOT_ISOLATION=require` refuses a worker whose requested class cannot be enforced; it does
not silently widen these rules.

The task's own verdict directory (`<cwd>/.vicbot`) is writable even for `read-only` runs: it is the
run's protocol channel, not the person's data, and the host reads the verdict after the run.

## Configuration

| Variable | Values | Default | Meaning |
|---|---|---|---|
| `VICBOT_ISOLATION` | `off`, `auto`, `require` | `auto` | `auto` wraps the worker when a backend is available and records when it is not; `require` refuses to start a run the host cannot confine; `off` disables the sandbox |
| `VICBOT_ISOLATION_NETWORK` | `open`, `policy` | `policy` | `policy` applies the task's network grant; `open` leaves outbound sockets open because the worker's model channel shares them |
| `VICBOT_ISOLATION_BACKEND` | `auto`, `seatbelt`, `bubblewrap`, `none` | `auto` | Forces a backend (or none) instead of probing the host |

A value the host cannot parse is a configuration error: the run is refused rather than started
without the boundary that was asked for, even in `auto`.

`require` also refuses a run whose requested class the backend cannot enforce (for example
`subprocess-exec` on a backend that cannot restrict executable paths), and it refuses a
`danger-full-access` grant: an operator who required isolation asked that no worker run without the
sandbox. `auto` still honours that grant, because the task policy explicitly asked for it.

## Checking what this host enforces

```bash
vic isolation          # human-readable: backend, self-test, egress, per-policy matrix
vic isolation --json   # the same as data
```

The backend probe is a real self-test, not a presence check: it runs the same wrapper on a scratch
file, proves the write is denied inside the profile, proves the same command succeeds outside it,
and only then reports the backend as available. The result is cached for the process.

`status: unconfined` with the reason is written to the daemon log
(`harness.isolation`) the first time a run starts without the boundary it asked for. The run's
`Proc.isolation` (`enforced` / `notEnforced` / `detail`) is available to the adapter that started
it.

## Platform support

- **macOS** — `/usr/bin/sandbox-exec` with a generated seatbelt profile. Read and write rules,
  `process-exec` allow-listing, inbound denial and outbound port filters are enforced by the kernel.
  This is the backend verified by `tests/isolation.test.ts` on this machine.
- **Linux** — `bwrap` with `--ro-bind / /`, explicit `--bind` mounts for writable roots, `--tmpfs`
  over protected roots, `--unshare-net` when the policy withholds network, and `--die-with-parent`.
  Writes, reads of protected roots and (when a network namespace can be created) the network are
  enforced; program allow-listing is **not** available, so `subprocess-exec` is reported as not
  enforced. The adapter and probe are implemented and unit-covered, but this build's test run was on
  macOS: the Linux path has not been exercised on a Linux host here.
- **Windows** — no backend. `auto` runs unconfined and records it; `require` refuses every run.

## What the OS boundary does not do

- **Host-level egress filtering.** Seatbelt cannot filter outbound connections by host name (only
  `*` / `localhost` plus a port), and bwrap either shares or unshares the network. `policy` mode
  therefore narrows outbound traffic to the model's ports: the endpoints declared in
  `$VICBOT_PI_AGENT_DIR/models.json` and `*_BASE_URL`-style variables (`localhost:<port>` for a
  local model, `*:<port>` otherwise), falling back to port 443 when no endpoint is declared.
  External runtimes also keep port 443, because their own provider endpoint is not known to the
  host. A
  worker can still reach *any* host on those ports; closing that gap needs a model proxy and is not
  part of this change. Deployments that need free egress set `VICBOT_ISOLATION_NETWORK=open` and
  accept that outbound sockets are then unconfined.
- **Prompt and tool-list restrictions.** Those are decided in the engine and are separate. The
  sandbox makes a mistake in them harder to turn into a host compromise; it does not replace them.
- **`danger-full-access`.** The policy explicitly grants full access; wrapping it would break the
  tools it exists for. `vic isolation` shows it as not confined.
- **Malicious runtime code.** A process inside the sandbox runs as the same user with the same
  credentials the host granted it. The boundary limits files, sockets and programs; it does not
  remove a credential the host passed in, and a credential that is readable is usable.
- **The daemon itself.** VicBot's own process, `vic harness check` (which the operator runs
  explicitly to execute a plugin's code) and in-process adapters are not inside this boundary. It
  covers the workers a task starts.
- **Host services.** The seatbelt profile allows `mach-lookup` because a runtime cannot start
  without it. A macOS service that accepts commands from any process on the account is therefore
  reachable; the sandbox limits files, sockets and programs, not every IPC endpoint.

## Tests

`tests/isolation.test.ts` uses only synthetic directories and a loopback server: a fake host home, a
fake VicBot home, a task folder, and scripts that attempt a protected read, a workspace write, a
write outside, a program start and a loopback fetch. The live cases are skipped on a host without a
backend, and the configuration/probe/refusal cases run everywhere.

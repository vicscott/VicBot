# Harness plugins

A harness connects VicBot's engine to an agent runtime. The engine decides the route, effort, trust,
sandbox and prompt; the harness turns that decision into a run and maps the runtime's output back into
events. The interface is defined in `src/harness/types.ts` (`Manifest`, `Adapter`, `RunSpec`, `HarnessRun`).

There are two entry kinds:

- **`stdio`** — recommended for third parties. VicBot starts your program and talks to it in JSON lines.
  None of your code runs inside the daemon.
- **`in-process`** — built-in adapters only (`pi`, `omp`, `local-chat`, `openai-compatible`, `null`). VicBot does not
  load third-party modules into the daemon. `pi` starts the bundled Pi SDK worker in its own process; the
  other in-process entries are local fixtures or opt-in adapters.

## Which built-in harness runs what

The shipped manifests express one structure; a preference in Settings overrides it per route/effort
slot, and a designation overrides everything for one task.

| Harness | Role | What it serves |
|---|---|---|
| `pi` | bundled default | Every bot, route, effort and role: host, researcher, coder, operator, librarian and reviewer. It runs the bundled Pi SDK in a separate worker process, keeps its native session under the task's directory, and resumes only the exact session the host names. |
| `codex` | optional plugin | `build` and `operate` workers plus `verify` and `chair`. Install `plugins/agents/codex` when the `codex` CLI is configured. |
| `deepseek` | optional plugin | `explore` workers, through `dsh --profile headless --json` with `--session-id` resume. Install `plugins/agents/deepseek` when the harness is configured. |

Removing both optional plugins leaves Pi serving every route and role. Codex and DeepSeek Harness are
not loaded from the checkout: install them from `plugins/agents/codex` and `plugins/agents/deepseek`
into `~/.vicbot/harness` with `vic harness add`, then reload. Their ids are unchanged, so existing
route, effort and role preferences keep working.

The SDK worker reads credentials only from VicBot's own Pi agent directory
(`$VICBOT_HOME/pi/agent`, or `VICBOT_PI_AGENT_DIR`). To configure it, sign in there:

```sh
PI_CODING_AGENT_DIR="$HOME/.vicbot/pi/agent" pi
```

The worker gets a disposable HOME, a private temporary directory and no inherited provider keys, so a
task folder's `.env` or the operator's personal `~/.pi` login cannot stand in for that configuration.
`VICBOT_PI_DRIVER=cli` (or the older `VICBOT_PI_CLI=1`) explicitly selects the previous `pi` CLI
invocation; that path inherits the operator environment and exists for compatibility and test fixtures.

`openai-compatible` is an opt-in in-process adapter for a local New API or other OpenAI-compatible
proxy. Set `VICBOT_HARNESSES=openai-compatible` together with `VICBOT_MODEL_BASE_URL` (including
`/v1`), `VICBOT_MODEL_TOKEN` (ephemeral and scoped to the Host) and `VICBOT_MODEL_NAME`. The adapter
posts to `<base>/chat/completions` with a bearer token, consumes the SSE stream, reports token usage,
and can execute only the read-only `web_fetch` and `search_papers` tools when the run's policy allows
web research. It never reads an upstream provider key. Plain HTTP is limited to loopback; use HTTPS
for a remote endpoint. The adapter is loaded only when named in `VICBOT_HARNESSES`.

`deepseek` is inert until `dsh` is on `PATH` (`npm i -g @deepseek-ai/dsh`) and a working DeepSeek key is
available (`DEEPSEEK_API_KEY`, a `$DSH_HOME/.env`, or a key saved through dsh; the plugin passes a
`--patch` overlay that re-enables the credential store the headless profile disables). Its headless
profile accepts one task per process, writes NDJSON with
`session`/`text`/`thinking`/`tool_call`/`tool_result`/`final` events, and resumes with `--session-id`.
The DeepSeek Harness is a developer preview: projection field names can change between releases, so the
plugin reads the documented fields defensively and drops an unknown event instead of failing the run.

## Where manifests are read from

In order; a duplicate `id` is loaded once, from the first directory that provides it:

1. `harness/` in the VicBot checkout (first-party)
2. `~/.vicbot/harness/` (or `$VICBOT_HOME/harness`) — install plugins here
3. `VICBOT_HARNESS_DIR` moves the first-party directory

In a compiled executable the checkout directory does not exist; the first-party manifests are embedded
text and go through the same parser and probe. User plugins under `$VICBOT_HOME/harness` are unchanged.

`VICBOT_HARNESSES=pi,echo` limits loading to the named ids. Manifests marked `"test": true` load only
when named there, so examples never take over real routes by accident. `vic harness dirs` prints the
list the daemon will scan.

Relative command tokens (`./main.ts`, `../bin/agent`) are resolved against the manifest's own directory,
so a plugin can be a self-contained folder. A manifest is read through an opened descriptor with a
1 MiB bound and must be a regular file; a FIFO, device or oversized file is skipped with a warning
instead of blocking the scan.

After adding, editing or removing a manifest, rebuild the running daemon's registry with
`vic harness reload` (or `POST /v1/harness/reload`); a restart also works. See [Reload plugins](#reload-plugins).

## Manifest

```json
{
  "id": "echo",
  "name": "Echo (example plugin)",
  "protocol": "1.0",
  "entry": { "kind": "stdio", "cmd": ["bun", "run", "./main.ts"] },
  "probe": ["--version"],
  "capabilities": { "system": "preamble", "web": false },
  "routes": ["explore", "build", "operate"],
  "serves": [],
  "roles": ["worker"],
  "rank": 900,
  "cost": "free",
  "test": true
}
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Lowercase `[a-z0-9-]`, up to 32 chars; stable across versions. |
| `protocol` | yes | `"1.x"`; the major version must be 1. |
| `entry.cmd` | yes | argv for the process. First token is looked up on `PATH` unless it is a path. Each token is capped at 1,024 characters. |
| `probe` | no | Arguments appended to `entry.cmd` to check availability; default `["--version"]`, must exit 0. |
| `capabilities.system` | no | `append` (the adapter makes context a system prompt) or `preamble` (it goes in the prompt). |
| `capabilities.web` | no | Declares a web-search tool. Web tasks prefer harnesses that declare it and fall back with a warning when none is available. |
| `capabilities.resume`, `effort`, `sandbox`, `images`, `approvals`, `steering` | no | Declarations the policy layer reads. Not enforced for stdio plugins. |
| `capabilities.hostTools` | no | The plugin implements `tool_request` / `tool_result`. Only a plugin that declares it can receive host memory tools on a knowledge-only run; without it that run is reduced to no tools. A declared plugin must drop its own filesystem and command tools for that run, or refuse it; the declaration does not make the host assume the runtime's tools are gone. |
| `capabilities.model` | no | The plugin accepts the optional `model` in the `turn` message. Declare it only if the plugin really selects that model; a VicBot run reports the configured model as effective only for harnesses that declare this. Without it, the harness keeps its own default and the run records the limitation. |
| `routes`, `roles` | yes | Which routes (`explore`, `build`, `operate`) and roles (`worker`, `verify`, `chair`, `tune`) it accepts. |
| `serves` | no | Ordered selection rules; the first harness by `rank` with a match serves the request. Each rule may contain only `route`, `effort` and `role`; an unknown field or value is rejected so a typo cannot widen a rule to a wildcard. |
| `rank` | no | Lower wins ties. Third-party plugins should use 100+. |
| `cost` | no | `subscription`, `api` or `free`, for the usage ledger. |

## The stdio protocol (protocol 1.x)

Transport: one JSON object per line over stdin/stdout. Log to **stderr** — stdout must stay protocol-only.
Non-JSON stdout lines are ignored. Protocol major must be 1; minor versions add fields, never change the
meaning of existing ones. The daemon currently sends `"protocol":"1.4"`; a plugin that implements only
1.0–1.3 still works and simply cannot use host tools.

1. The daemon starts your process and writes:

   ```json
   {"t":"hello","protocol":"1.4","caps":{},"resume":null}
   ```

2. You answer with a session (the id is stored for bookkeeping):

   ```json
   {"t":"ready","session":"echo-1"}
   ```

3. The daemon writes the turn:

   ```json
   {"t":"turn","prompt":"…","tools":["knowledge_query"],"policy":{"trust":"read","sandbox":"read-only","tools":"read","approvals":"never","thinking":"low","network":false,"web":false,"maxToolCalls":15,"maxMinutes":3,"maxCost":0.8},"model":{"provider":"lmstudio","id":"qwen2.5-coder"}}
   ```

   `tools` names the host tools this run may call. It is empty for a no-tools policy, and a plugin cannot add a name. Each call is checked again by the host against the task's grant, its current attempt and the memory revision.

   `model` is present only when the run resolved a selection and this manifest declares
   `capabilities.model`. `provider` is null for a bare model id. A plugin that cannot select a model
   must omit the declaration: VicBot then keeps the harness's own default and states the limitation
   on the run instead of claiming the configured model applied.

4. You emit any of, in order:

   | Message | Effect |
   |---|---|
   | `{"t":"thinking","d":"…"}` | Live progress, not shown as the answer. |
   | `{"t":"text","d":"…"}` | Answer text; may be emitted several times. |
   | `{"t":"tool","id":"t1","name":"read","input":{…},"phase":"start"}` | Progress card. `phase:"end"`, `ok:false` marks failure. |
   | `{"t":"source","url":"https://…","title":"…","span":"…","accessedAt":1700000000000,"tool":"fetch"}` | A fetch claim. Only `url` is required; `accessedAt` is milliseconds since epoch. The source ledger and evidence bundle show it as **harness-reported and unverified**. |
   | `{"t":"usage","in":0,"out":0,"cacheRead":0,"cost":0,"model":"name"}` | Counts toward the task budget; each message is a **delta**, not a running total. The optional `model` (up to 80 characters) is recorded on the run. |
   | `{"t":"tool_request","id":"q1","name":"knowledge_query","input":{"query":"…"}}` | Asks the host to run an advertised memory/knowledge tool. The host replies `{"t":"tool_result","id":"q1","ok":true,"result":"…"}` or `ok:false` with an error. A name that was not in `turn.tools` is refused. |
   | `{"t":"approval","id":"a1","tool":"shell"}` | Asks the daemon; it allows only at full trust and replies `{"t":"decision","id":"a1","allow":false}`. |
   | `{"t":"session","session":"native-2"}` | Replace the stored native cursor after the plugin learns it from its runtime (Codex's `thread.started`, DSH's `session`). |
   | `{"t":"done","text":"…"}` | Ends the run. The daemon terminates the process. |
   | `{"t":"error","message":"…"}` | Surfaced as a run error. A plugin must not turn a no-tools policy into a read-only one. |

5. A non-zero exit before `done` is recorded as an error event with the last stderr lines; the verdict
   rules still decide the outcome. Exit when stdin closes.

**Input robustness.** Ignore a line that is not a JSON object — invalid JSON, `null`, a scalar, an
array — and a message with a missing or unknown `t`; ignore unknown fields. A known message with an
invalid required field must not run as a turn. Today the only required field is `turn.prompt`, which
must be a string; ignore such a turn or reply with an `error`. This is what lets a protocol 1.x minor
add messages and fields without breaking older readers. The conformance checker sends invalid JSON,
`null`, a scalar, an array, a message without `t`, an unknown `t` and an invalid `turn.prompt` before
its one valid turn, with a 100 ms quiet window after each. The first six must draw no protocol message;
the invalid turn may be ignored or answered with `error`, but not with `text`, `thinking`, `tool`,
`usage`, `approval` or `done`. Output emitted while stdin closes and during the 1 s exit wait is
collected and inspected, so a late answer within that bound fails. A plugin that would answer only
after the checker's exit bound is not caught, and the check does not test policy enforcement. The
echo example shows the object check and prompt validation.

**Output bound.** A single stdout line is capped at 1 MiB of UTF-8 bytes, not characters; a line of
multibyte text can cross the cap while its character count stays below it. A longer line, with or
without a newline, fails the stdout step, and the checker kills the process tree instead of buffering
without bound. The fixture session separately caps aggregate stdout at 64 lines or 1 MiB, so many
short lines cannot grow memory without limit either. A valid line may arrive split across pipe
chunks. Log ordinary output to stderr.

**Finishing a task.** A `done` message ends the transport turn, not the task. Task completion goes
through the engine's verdict path: a worker must write `.vicbot/verdict.json` under the working
directory, or include a final `<verdict>{"decision":"pass","reason":"…"}</verdict>` in the answer text.
Without one, the engine gives one follow-up turn to file it, then records `no-verdict` and fails the
task. The conformance checker validates transport behavior only; a passing check does not show that the
work is correct. The echo example includes a fixed pass verdict so it can complete a transport smoke
task; it does not do real work, and a production harness must report the actual result.

**Reporting usage.** Emit one `usage` message per increment, as soon as the increment is known. VicBot
sums the messages; sending cumulative totals overcharges the run. Each field must be finite and
non-negative (`in`, `out` and `cacheRead` at most 50,000,000 per message; `cost` at most $10,000).
A malformed value stops the run and blocks the task; it is never quietly treated as zero spend or as
"cost unknown" — a `cost` of `"100"` (a string) is rejected, not skipped. Omit `cost` (or send
`"costReported": false`) when you only know tokens — the run still records tokens, and its dollar cost
is labeled **unknown**, not free. If you emit no usage at all, the run is labeled **unreported** and
its cost is excluded from totals.

**Reporting sources (protocol 1.3, still supported in 1.4).** A research harness should emit one `source` message for every page
it actually fetched, as soon as the fetch succeeds:

```json
{"t":"source","url":"https://example.org/paper","title":"The paper","span":"the sentence used","accessedAt":1764200000000,"tool":"web_fetch"}
```

VicBot records the URL, title and span in the task record and merges them into the conversation's source
ledger. This is a claim, not proof: the ledger does not fetch the page to confirm the report, check the
span, or verify the title.
Report only pages you fetched, with the time you fetched them. Values are capped (URL 2000 chars, title
300, span 1000, tool 64) and an implausible `accessedAt` (before 2000 or more than a day in the future) is
dropped. Omit `span` when you did not use a specific passage.

The reference implementation is [`examples/harness-echo/main.ts`](../examples/harness-echo/main.ts);
[`tests/plugin.test.ts`](../tests/plugin.test.ts) drives it end to end, and
[`tests/harness-check.test.ts`](../tests/harness-check.test.ts) covers the input fixtures, a late
answer after stdin closes, the UTF-8 stdout line bound, the aggregate fixture output bound and
chunked lines.

## Trust and safety

- Plugins run **as you**, with your environment and credentials. The host starts them behind the
  OS sandbox described in [isolation.md](isolation.md): VicBot's own data and, for a read-only run,
  the task folder are not writable, and the network/exec rules come from the task policy. That
  boundary cannot hide the account itself — a plugin keeps its own login and session files — so
  installing a plugin is still trusting its code.
- `capabilities` are declarations, not enforcement. A stdio plugin must enforce the policy itself:
  `trust:"read"` means read-only tools, `trust:"workspace"` means writes stay under the working root,
  `trust:"full"` may do anything. Network access follows `policy.network`. `policy.tools:"none"` is
  absolute: do not quietly substitute a read-only tool set.
- Install only code you trust, and read it first. VicBot does not sign or auto-update plugins, and
  the OS sandbox is a boundary, not a reputation system.
- Host tools are authorized per call. `turn.tools` is an allowlist, not proof that a call will
  succeed: a revoked attempt, a narrowed grant, a spent budget or a changed memory revision refuses
  it. The plugin must treat an `ok:false` result as a refusal, not retry with a different name.
- A plugin that submits work to a remote service sends your prompts there. Say so in your README.

## Check a plugin

Run the local conformance checker before installing a plugin:

```sh
vic harness check examples/harness-echo
vic harness check ~/.vicbot/harness/echo --json
```

It accepts a plugin directory, a `harness.json` path, or an installed id. The checker:

1. validates the manifest shape, protocol major, routes and roles;
2. refuses an `in-process` entry, which is reserved for the built-in adapters;
3. resolves relative command paths against the manifest directory and runs the probe;
4. unless `--no-run` is passed, runs a short separate fixture session in the temporary working
   directory: after `ready`, it sends invalid JSON, `null`, a scalar, an array, a message without `t`,
   an unknown `t` and a `turn` whose `prompt` is not a string, with a quiet window after each. The
   first six must draw no protocol message; the invalid turn may be ignored or answered with `error`,
   but not with an answer or `done`. Output that arrives while stdin closes or during the 1 s exit
   wait is inspected too. The session caps aggregate stdout at 64 lines or 1 MiB and kills the
   process tree if either bound is exceeded. `ready` may take up to 5 s (or `--timeout` when
   smaller); exit after stdin close gets 1 s. This is the `tolerance` step;
5. unless `--no-run` is passed, starts the plugin in a fresh temporary working directory and drives
   one synthetic turn with a strict protocol reader. It requires `ready` with a non-empty session id
   before any other output, at least one non-empty answer chunk (a `text` event or `done.text`), an
   explicit `done`, no `error` event before `done`, and protocol-only JSON on stdout through `done`.
   An `approval` request is answered with `{"t":"decision","id":…,"allow":false}` under the
   checker's read-only policy, and the denial is counted; a request with no usable id (or one over
   200 characters) fails the approval step at once instead of waiting for the timeout. It then closes stdin and
   requires exit code 0. `--timeout` (default 10s, clamped to 1–60s) bounds the handshake and turn
   output through `done`; the checker allows up to 1s more for exit and 250ms for the stderr tail.
   The separate probe has its own fixed bound (8s before SIGKILL, then a bounded wait); it reads at most
64 KiB of stdout and cancels the pipe when it gives up, so a descendant that inherited stdout cannot
keep the process alive or grow its memory after the check returns.

It prints a ✓/✗ line per step and exits non-zero on failure; `--json` returns the same result. If the
temporary working directory cannot be removed, a `cleanup` step fails and names the retained path.
This is deliberately stricter than the runtime adapter, which ignores non-JSON stdout and does not
expose `done`: a passing check proves a bounded protocol smoke test, while the daemon remains tolerant
of noisy plugins.

A pass does **not** prove behavior or trust. Approvals are exercised only as transport: the denial
is sent and counted, but nothing checks that the plugin obeyed it in its own tool calls. The
`tolerance` step observes the immediate reaction to malformed input and late output up to the exit
bound; source claims and policy/network enforcement are not exercised. The strict reader stops at
`done`, so trailing stdout or
an `error` event after `done` is not inspected. The timeout signals the plugin's process group on
POSIX (`taskkill /T` on Windows, best-effort and unverified), so ordinary descendants are cleaned with
it while the plugin process is running. Once it exits, group signals are skipped because the group id
may be reused; a plugin that exits before its descendants are cleaned, or daemonizes into a new
session/group, can leave them behind. It must not leave child processes behind.
The checker executes the plugin **as you**, with your environment and credentials. Its read-only, no-network
policy is advisory to the plugin (the conformance run itself is not sandboxed), and `maxCost: 0` is
only a value the plugin may ignore. Both the probe and the turn run code that can call paid services. Read the code before running
the check; `--no-run` still executes the probe.

## Create a plugin

`vic harness init <dir> [--id id] [--name name] [--lang bun|python]` writes a starter stdio plugin.
It creates new files only and does not run the plugin:

```sh
vic harness init ./my-plugin                  # Bun/TypeScript starter
vic harness init ./my-plugin --lang python    # Python 3 starter, standard library only
vic harness check ./my-plugin
vic harness add ./my-plugin --yes
vic harness reload
```

It creates `harness.json`, `main.ts` (Bun, the default) or `main.py` (Python), and `README.md`. The
default id is the destination folder name, which must already match `[a-z0-9][a-z0-9-]{0,31}`; pass
`--id` for a folder with other characters. The parent directory must exist. An existing file, folder
or symlink at the destination is refused and left untouched; there is no force or overwrite mode. If
a write fails, files created by that call are removed and the directory is removed only if empty.

The starter speaks protocol 1.3, validates its input, answers `--version` for the probe, and handles
a turn. It is deliberately not a working agent: it returns a fixed reply and files no verdict, so a
task that uses it ends `no-verdict` and fails closed. Replace the `turn` handler and file a real
verdict before relying on it. The stub reports zero usage and declares `cost: "free"`; both are
truthful only for its fixed reply. Update the manifest and the `usage` events when the
implementation spends money, or spend will be under-reported.

The Python starter needs Python 3 on `PATH`; VicBot does not install it. The scaffold writes the
interpreter name for the host it runs on — `python3` on POSIX, `python` on Windows — and uses only
the standard library. If your interpreter is named differently (`py -3`, a virtualenv, a specific
version), edit `entry.cmd` in `harness.json` before running the check. The conformance test in this
repository exercises the generated Python plugin where `python3` is available (macOS/Bun 1.4.2);
Windows and Linux interpreter naming is a scaffold choice, not verified here. Bun and Python are
convenient starter shapes, not requirements: `entry.cmd` may run any executable that speaks the
protocol. The generated README links to this document and to the conformance command.

## Install and remove

`vic harness add` copies a plugin into `~/.vicbot/harness`; `vic harness remove` moves it out.
`add`, `remove` and `init` never talk to a running daemon, so they refuse to run when `VICBOT_URL`
points at a remote one. Run the conformance check first.

```sh
vic harness add examples/harness-echo            # validate and preview; installs nothing
vic harness add examples/harness-echo --yes      # copy to ~/.vicbot/harness/echo
vic harness add ./my-plugin --yes --force        # replace an installed plugin with the same id
vic harness remove echo --yes                    # move to ~/.vicbot/harness/.removed/<ts>-echo
```

`add` accepts a plugin folder (with `harness.json`) or a single `.json` manifest. It validates the
manifest and refuses an `in-process` entry, a built-in id, a symlink anywhere in the tree, special
files, an oversized or non-regular manifest, an absolute command that points inside the plugin folder
(it would run from the checkout, not the installed copy), and a relative command that is missing,
points outside the folder, or whose resolved path crosses a skipped entry (`.git`, `.DS_Store`) that
the copy will not carry. The skipped-entry test compares the names `readdir` returns, so a
case-variant `.GIT` on a case-insensitive filesystem is still caught, while a path whose `..`
normalizes the skip away is allowed. The manifest is read through an opened descriptor with a 1 MiB bound, so swapping it for a
FIFO or a larger file cannot hang the preview or escape that cap. The user harness directory may not
sit inside the plugin you are installing, and may not contain `..`. A single-file manifest cannot
carry relative commands at all; install the folder instead. Caps: 1,000 files, 100 MiB, and 1 MiB for
the manifest itself.

The copy is staged in an exclusively created `.install-*` directory with a random name, then renamed
into place, so an interrupted or crashed copy never replaces the installed plugin, and a pre-planted
symlink or directory cannot capture it. The scanner ignores dot-prefixed entries, so a killed process
cannot leave a half-written copy that shadows the real one. `--force` moves the previous copy into
the staging directory and restores it if the swap fails; it never recursively deletes an object it
did not check. The moved object is also revalidated as this id's copy after the rename: if a foreign
folder or file is swapped in between the destination check and the move, it is restored and the
install fails instead of archiving it as the previous version. The staged copy is then published
exclusively — a flat manifest by hard link, a folder by claiming the name with `mkdir` and renaming
over that empty claim — so a foreign entry that appears during the swap fails the install instead of
being replaced by `rename(2)`. A folder publish also records a dot-prefixed `.claim-<id>` sidecar; if
the process dies between claiming the name and renaming, the next install recognizes a dead owner's
claim beside an empty destination, an already-completed install, or a missing destination and
recovers, while a live claim blocks with a message naming both paths. The previous copy is restored
when the destination name is free; if a foreign entry occupies it, the copy is preserved in the
staging directory and the error names the path. A flat manifest needs hard-link support: a filesystem that cannot link refuses the install
rather than falling back to a non-atomic check-then-rename.

`add` and `remove` take a per-directory `.lock` (dot-prefixed, so the scanner ignores it). A second
operation in the same directory fails with a clear "in progress" message instead of racing. A lock
whose recorded owner is dead is reclaimed; a malformed lock is reclaimed only after an hour; a lock
that cannot be inspected fails closed, and a lock path that is a symlink or other non-file is refused
without reading it. Reclaiming a stale lock moves it aside first and re-verifies the moved inode and
token before deleting it, so a live owner's lock is never stolen by a racing reclaim. A process
removes only the lock it created, comparing both the recorded token and the inode, so a lock that was
replaced during the operation is left to its new owner.

`--force` only replaces a plugin this id actually owns: a real folder whose `harness.json` names the
id, or a flat manifest that does. Any other file, folder or symlink at the destination is refused and
left untouched; the same applies when any entry exists in the other form (folder vs flat), including
a symlink or an unreadable manifest, so the two forms cannot both appear. For a flat install, any
entry under the folder name (`<id>`), including a bare directory, file or symlink, blocks the same
way. If that other-form entry is
this id's own copy the message says to remove it first; any other entry says to move it aside, which
is the action `remove` would refuse. The install re-checks the other form after the destination check
and again immediately before publishing, restoring the previous copy if one appeared. Copied
directories keep the source mode with owner access restored, and copied files lose group/other write
and setuid bits.

`--yes` confirms the printed plan; without it the command only previews and exits non-zero. Replacing
an installed copy additionally needs `--force`.
`remove` refuses built-in ids and archives rather than deletes: the folder and/or `<id>.json` move
under `.removed/`, which the scanner ignores. A folder is removed when its `harness.json` names the id
or cannot be read at all (a corrupt or unreadable manifest can still be archived); a folder whose
manifest names another id is refused, and a symlinked plugin folder is left in place rather than
moving only the link. A folder that cannot even be searched (no owner access) is left in place with a
message asking the owner to restore access (`chmod u+rwx`) or move it aside, rather than a removal
guessing at its contents. A flat `<id>.json` is removed only when
its manifest names the id; any other entry with that name is refused when there is nothing of this
id's to remove. If one form is genuinely this id's copy and the other form holds a foreign entry,
removal archives the owned form, leaves the foreign entry untouched, and lists it in `left` (the CLI
prints it). Each target is revalidated immediately before it moves, so a path replaced by something
that is not this id's harness aborts the removal. Each removal claims a fresh archive directory with
an exclusive mkdir (suffix `-1`, `-2`, ... on collision), so two concurrent removals cannot share one.
A failed multi-target move is rolled back without touching another removal's archive and never
restores over a foreign entry that appeared; if it cannot restore, the archived copy is kept and the
error names it.

The archive root itself must be a real directory, never a symlink. Inside the harness directory it
must be a dot-prefixed direct child (the default `.removed`), so it cannot be a plugin folder or sit
inside one; an `archiveRoot` supplied through the API may also be outside the harness directory. An
archive root equal to the harness directory or inside a target being removed is refused before
anything moves.

The copy re-checks each source directory before and after reading it, then re-walks and re-hashes the
source before publishing; an escaped read shows up as a mismatch and aborts the install. Node still
has no `openat`-style traversal, so a process that swaps directories inside the source at exactly the
right moments is outside what a path-based copy can guarantee. Install from a tree you control.

Installation is validation, not trust. The manifest is checked; the program runs as you when a task
selects it, with your environment and credentials, inside the OS sandbox from
[isolation.md](isolation.md). Its probe also runs at load. Read the code before installing it.

Then reload the daemon (`vic harness reload` or a restart) to load, replace or drop the plugin.

## Reload plugins

The daemon scans manifests at boot. To pick up a new, changed or removed plugin without restarting:

```sh
vic harness reload
```

It calls the full-scope `POST /v1/harness/reload` route. The reload:

- scans the same directories as boot, validates each manifest again and re-probes every command;
- builds the replacement registry off to the side, then publishes it in one step; concurrent reloads
  are serialized, and a build error leaves the previous registry in place;
- does not touch a running task: that task keeps the adapter it already selected, while new selections
  use the replacement;
- requires a full-scope device because probing executes plugin code as you, with inherited credentials
  and whatever network or paid services the code uses. It is refused once shutdown has begun.

The route returns the refreshed harness list and route mapping. Placing files is a separate step:
`vic harness add` / `vic harness remove` (above) or your own copy into `~/.vicbot/harness/`, then
reload. An unavailable command is shown with its probe problem and is not selected for new work.

Runtime start health is a bounded in-memory breaker. Three consecutive start failures — a throw from
`spawn` with a usable task working directory, or an abnormal exit before any session, text, thinking,
tool, source, usage or notice event —
pause the harness for new selections with a 30-second cooldown; a failed trial after the cooldown
pauses it again for twice as long, up to 10 minutes. The first meaningful event of any later run clears
the record, and a successful reload clears all runtime health. Health belongs to the installed adapter,
not the manifest id, so runs left on a pre-reload adapter cannot pause or unblock the replacement. A
paused harness is named in the task's
needs-route message and shown as paused in `vic harness list` and `GET /v1/meta`; an explicit `@id`
designation fails visibly with the reason instead of silently using another harness. Only
infrastructure failures count: a task-level verdict, budget stop, loop trip, time ceiling or
cancellation never pauses a harness. A running task keeps its adapter. `tests/harness-reload.test.ts`
covers serialization, failed-build preservation, scope rejection and an active event stream surviving
a replacement; `tests/harness-health.test.ts` covers the breaker, selection fallback, designated
refusal, successful recovery and reload reset.

## Conformance checklist

Run `vic harness check` first for the wire checks. It covers approval *denial transport*, malformed
input handling, the 1 MiB stdout line bound and the zero-code exit after stdin close; whether a
plugin honors a denial, and its declared sandbox/network policy, still need manual testing.

- [ ] `cmd` + `probe` exits 0 and prints one version line
- [ ] `hello` → `ready` with a session id
- [ ] one `turn` produces at least one non-empty `text` or `done.text`, and a `done`
- [ ] exits 0 when stdin closes; `done` leaves no orphan process
- [ ] stdout carries only protocol JSON; logs go to stderr
- [ ] an `approval` request has a non-empty id and a denial lets the plugin continue or stop cleanly
- [ ] honors `policy.trust`, `policy.tools` and `policy.network`; a no-tools turn runs no tools
- [ ] (optional, research harness) emits a `source` for every page it actually fetched
- [ ] repeated runs work; no state assumed between processes

## Limits in this version

- One turn per process. Resume, steering and mid-run approvals beyond the single `approval` message are
  not used by the stdio adapter yet.
- Reload is explicit. It replaces the registry for new selections; a running task keeps its original
  adapter. Install and remove are explicit commands followed by a reload; there is no automatic file
  watcher. Runtime start-failure health is in memory: a reload or daemon restart clears it, and no
  health history survives a restart.
- Manifest validation covers shape and protocol major, not behavior. `vic harness check` adds a
  strict one-turn conformance pass: it answers approval requests with a denial and checks the id, but
  it cannot tell whether the plugin obeyed the denial. Malformed input and policy enforcement are not
  tested. The strict reader stops at `done` and does not inspect trailing output. The post-`done`
  stdin-close exit is checked; a plugin that hangs during a turn hits the timeout.
- Source messages are self-reported and unverified; there is no response hash or claim-to-source check.
  The opt-in retrieval check can confirm that a cited URL loads, but not that the harness read it or
  that the span is real.

## Try the example

```sh
vic harness check examples/harness-echo
vic harness add examples/harness-echo --yes
VICBOT_HARNESSES=echo,pi bun src/cli.ts serve
vic harness list        # echo should be ✓ and available
```

With `test: true` the example stays out of the way unless you name it (`vic harness add` prints a
note about this); drop that field in the installed copy to let it serve matching routes.

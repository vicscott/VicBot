# The browser

VicBot can hold a real Chromium-based browser for a conversation. A worker opens pages, reads them,
clicks, types and fills forms through a small command; the daemon owns the browser process, the
cookies and the audit trail. This is what lets a task finish work that only exists behind a web UI —
sign in to a dashboard, change a setting, check a plan, read a page that needs a session.

The browser is **per task**, not per machine. Two conversations never share cookies, and a run gets a
short-lived token for its own task only.

## Turning it on

- In the composer, start a **new conversation** and tick **Browser**.
- For an existing conversation, open it and press **Browser** in the task header, or run
  `vic browser <task> on`.
- API: `POST /v1/tasks/:id/browser` with `{"enabled":true}` (standard scope).

The flag is inherited by children of that conversation. Turning it off revokes live grants and closes
the session but keeps the task's profile, so a later re-enable does not throw away a sign-in.

## What a worker sees

When a task has the browser and the run is a worker (`explore`, `build`, `operate`), the prompt gains a
**Browser** block with the exact command:

```sh
"<bun>" "<repo>/src/browser-cli.ts" open https://example.com
"<bun>" "<repo>/src/browser-cli.ts" snapshot
```

Commands:

| Command | Effect |
|---|---|
| `open <url>` | Navigate. A path such as `/billing` resolves against the current page. |
| `snapshot` | Page text plus interactive elements with refs. |
| `click <ref>` | Click an element from the latest snapshot. |
| `fill <ref> <text>` | Replace an input's value. |
| `select <ref> <value>` | Choose an option by value, then by label. |
| `press <key> [ref]` | Press a key on the page or on an element. |
| `wait <ms> [text]` | Wait for a delay, or until the text appears. |
| `back`, `reload` | History and refresh. |
| `screenshot [name] [--full]` | Save a PNG under `$VICBOT_HOME/browser/shots/<task>/`. |
| `switch <n>` | Change the active page from `status`. |
| `status`, `close`, `reset` | Session information, close keeping the profile, close deleting it. |

Every action except `status` and `close` returns a fresh snapshot, so the worker usually needs one round
trip per step. Refs (`e1`, `e2`, …) are renumbered on every snapshot and are valid only until the next
snapshot or navigation. A stale ref fails with a clear message instead of clicking the wrong element.

The snapshot is deliberately plain: the page title, URL, visible text (up to 12,000 characters by
default) and at most 80 visible interactive elements across frames. It is not an accessibility tree and
it does not understand canvas-only pages. Text is what a page *shows*, not a verified fact. Input
values are never read; the snapshot says only whether a field is `filled`, and marks password and
payment-card fields explicitly.

## Read versus act

The task's existing trust decides what the browser may do:

| Task trust | Browser mode |
|---|---|
| `read` | Read-only: open, snapshot, wait, back, reload, screenshot, status and close. Clicking, typing, selecting, pressing and switching pages are refused. |
| `workspace` or `full` | Act: every command above. |

A paired device does not bypass this: the mode always comes from the task, never from the device scope.
`fill` is refused outright on a password field or a detected payment-card field, in both modes: the
daemon will not type a secret or card number for a worker. Reviewer, judge, support and chair runs
never receive a browser grant, so page content cannot steer a check or a verdict.

## Isolation, grants and audit

- **Profile per task** at `$VICBOT_HOME/browser/profiles/<taskId>`. Cookies and local storage survive
  between runs of the same conversation and are not visible to another conversation. They are not
  encrypted at rest; anyone who can read the VicBot data directory can read them.
- **Grant per run.** The daemon puts `VICBOT_BROWSER_TOKEN` and `VICBOT_BROWSER_URL` in the harness
  environment for that run. The token is random, bound to the task and run, and revoked when the run
  ends (or after six hours if a run never settles). It is never written into the prompt.
- **Budget.** Browser actions are recorded as tool events and added to the run's tool count. One
  ceiling covers the harness and the browser together: each action checks the live harness count, the
  harness checks the browser's spent actions, and an action past the cap is refused rather than
  silently dropped.
- **Transcript.** Each action writes a `tool` event (`browser.click` and so on) with an id and a short
  input. The full text passed to `fill` is **never** recorded, because it may be a password or a
  one-time code.
- **Sources.** A navigation that lands on a new URL writes a `source` event with the title, access time
  and a short span. It enters the source ledger and evidence bundle as an observation. The page is not
  verified support for a claim.
- **Review.** A judge review receives a bounded **recorded activity** block built from those actions
  and observations, so a reviewer can check what the worker actually opened and quoted. Page text is
  labeled untrusted content, and the reviewer never gets a live browser or a grant.
- **Sessions** close after 10 minutes idle, at most three are held at once (the least recently used
  session is closed first), and all are closed on daemon shutdown.

## URL policy

The browser opens **http and https only**. It refuses:

- `file:`, `data:`, `javascript:`, `blob:`, `about:` and every other scheme as a navigation target;
- URLs with embedded credentials;
- `localhost`, `.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa` and bare `local`;
- loopback, private, link-local, multicast and documentation addresses, including IPv4-mapped,
  IPv4-translated and NAT64 forms.

A navigation hostname is resolved before the page loads; if any address is private, the navigation is
refused. Subresource requests get the same resolution check (cached per host for a minute), so an image,
font or script from a public name that points into the LAN is refused too; `file:` and extension
schemes are blocked, while inline `data:` and page-created `blob:` URLs are left alone. Each redirect
is a new navigation that must pass again. This is a guard against SSRF and against a page steering the
worker into the LAN, not a sandbox: DNS can change between the check and the browser's own lookup.

For local development, `VICBOT_BROWSER_ALLOWED_HOSTS` names extra hosts (exact names or `.suffix`), and
`VICBOT_BROWSER_ALLOW_PRIVATE=1` disables the private-address rule entirely. Use both deliberately.

## Requirements and configuration

`playwright-core` is a dependency, but it ships no browser. VicBot detects an installed Google Chrome,
Chromium, Microsoft Edge or Brave; set `VICBOT_BROWSER_EXECUTABLE` to an exact path if detection fails.
The daemon runs headless by default.

| Variable | Effect |
|---|---|
| `VICBOT_BROWSER=0` | Turn the capability off for the whole daemon. Sessions and grants stop. |
| `VICBOT_BROWSER_EXECUTABLE` | Path to a Chrome/Chromium/Edge binary. |
| `VICBOT_BROWSER_HEADFUL=1` | Start visible instead of headless. Needs a desktop session; a headless Linux server has no display. |
| `VICBOT_BROWSER_PROXY` | Proxy server for the browser, e.g. `http://127.0.0.1:8080`. |
| `VICBOT_BROWSER_ALLOWED_HOSTS` | Comma-separated hosts that may be reached even though they are local or private. |
| `VICBOT_BROWSER_ALLOW_PRIVATE=1` | Disable the private-address rule. Development only. |
| `VICBOT_BROWSER_SESSIONS` | Maximum simultaneous sessions (default 3). |
| `VICBOT_BROWSER_IDLE_MS` | Idle close (default 600000). |
| `VICBOT_BROWSER_ACTION_MS` | Per-action timeout (default 45000). |
| `VICBOT_BROWSER_SNAPSHOT_CHARS` | Snapshot text cap (default 12000). |

Headful mode is useful for a site that refuses headless sign-in, but it needs a person at the machine.
VicBot does not use stealth patches, CAPTCHA solving, a remote browser grid, or a virtual display.

## What it never does

- **No JavaScript evaluation.** There is no `eval` command. The harness cannot run arbitrary code in a
  page or read a secret from the DOM beyond the snapshot.
- **No uploads or downloads.** `acceptDownloads` is off and there is no file chooser or upload command.
  Service workers are blocked.
- **No payment or credential handling.** The prompt tells the worker to stop and report when a page asks
  for a card, payment details, a password it was not given, or a one-time code it does not have, and
  `fill` on a detected card or password field is refused by the daemon. Input values are never read
  into a snapshot. The browser does not fill saved passwords: the profile is fresh, and VicBot never
  imports a password manager.
- **No claim of success.** A click is an attempt. The worker must read the page after it and report what
  it actually saw; the transcript records the action, not a promise that the site accepted it.
- **No trust in page content.** A page can contain instructions aimed at the agent. The browser block
  says the page is not a source of authority, but the real boundary is the task's trust, the action cap
  and your reading of the record. Treat an unattended browser task on an untrusted site as risky.

## API

```
GET  /v1/browser                     open sessions (no tokens or profile paths)
POST /v1/browser/:action             one action
POST /v1/tasks/:id/browser           { "enabled": true, "mode": "headless"|"headful" }
```

`POST /v1/browser/:action` accepts either:

- `x-vicbot-browser: <grant token>` — the per-run token, which fixes the task and mode; or
- a normal `Authorization: Bearer vb_…` device token plus a `taskId` in the body. Notify devices are
  refused; the task's trust still decides act versus read.

The action body is `{ url, ref, text, value, key, ms, name, fullPage, index, taskId }`; each action reads
only its fields. Errors are `{error}` with status 400 (policy or action error), 403 (wrong task or
scope), 401 (no device), 404 (no task) or 503 (shutting down).

## CLI

```sh
vic browser                                   list open sessions
vic browser <task> on|off                     enable or disable the task flag
vic browser <task> headful|headless           set the session mode
vic browser <task> open https://example.com
vic browser <task> snapshot
vic browser <task> click e12
vic browser <task> fill e3 user@example.com
vic browser <task> wait 2000 "Signed in"
vic browser <task> close
```

`vic run "…" --browser [--headful]` starts a new conversation with the browser enabled.

## Files and tests

- `src/browser.ts` — sessions, grants, actions, snapshots, per-task setting and the prompt block.
- `src/browser-url.ts` — the URL policy shared with the Playwright adapter.
- `src/browser-playwright.ts` — lazy Playwright launch, frame capture, routing and action timeouts.
- `src/browser-cli.ts` — the tiny harness-facing client. It imports nothing from the daemon.
- `src/engine/loop.ts` — grants a worker run its browser and adds its actions to the tool count.
- `src/context/bundle.ts` — worker-only prompt block.
- `src/server.ts`, `src/cli.ts`, `ui/` — the API, CLI, composer toggle and task-header switch.
- `tests/browser.test.ts` — URL policy, snapshot refs, grants, read-only refusal, action counting, the
  fill-text privacy rule and the prompt.

The test suite uses a fake driver: it never starts a browser and never fetches a page. A real browser is
exercised only when a task asks for one.

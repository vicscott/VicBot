# The browser

VicBot can open Ego-Lite for a conversation. A worker opens pages, reads them,
clicks, types and fills forms through a small command. Ego-Lite manages the browser process and cookies. The daemon manages grants and the audit trail. A worker can check a plan, change a setting or read a page that needs a session. When a
sign-in or MFA step needs human control, an explicit handoff pauses the agent while the person works
in a visible browser.

Each task has its own Ego-Lite TaskSpace. Spaces on the same browser profile share site logins. A run gets a short-lived token for its own
task only.

## Institutional access for a shared article

When a guided WeChat reading identifies a supported DOI and title but cannot obtain the paper, choose **Use institutional access**. The first three choices keep their existing numbers. To resume a stopped reading, send `机构登录` in its original conversation. This opens the publisher's article on the computer running VicBot. Choose the publisher's institutional sign-in link and complete authentication and MFA there. Never send credentials to the chat. In the full-access web app, use the original conversation or **Decisions** to confirm or cancel. Chat replies cannot confirm a login.

The host waits up to 20 minutes without extracting page content. After confirmation it revisits the DOI, checks the publisher, title and DOI, and looks for substantive article sections or a matching text PDF. Abstracts, redirects to a login page and subscription notices do not establish access. A failed check leaves the original preview available for another search or PDF upload. The existing reading pipeline processes selected passages and can send those passages to the configured model. Use this only for papers and processing permitted by your institution and publisher.

VicBot hands the article Space to you. After you confirm in VicBot, approve returning control in Ego-Lite if prompted. VicBot uses a fresh tab to check the article and finishes its managed pages after reading. If the handoff expires or you cancel while in control, VicBot leaves the Space with you. Close it yourself when finished. Restarting VicBot interrupts any pending login.

A successful check allows another attempt for the same publisher and originating device or sender after public retrieval fails. **Settings → General → Institutional access** lists previous successful checks and lets you revoke reuse. Revocation leaves saved papers and Ego-Lite cookies intact. To sign out, use the site in Ego-Lite. Previous browser grants do not transfer.

Ego-Lite owns browser storage. The default profile shares sign-ins with other tasks. For separate logins, set `VICBOT_EGO_ACADEMIC_PROFILE` to an existing dedicated Ego-Lite profile ID before starting the daemon. VicBot passes that ID when creating an academic Space and never imports or erases a browser profile. This feature requires Ego-Lite on a desktop. `VICBOT_BROWSER=0` disables this path. Publisher entry points are restricted to the DOI families in `src/academic-target.ts`. Science, Nature, Springer, Wiley and several other platforms have entries. Campus-only services, rewritten library proxy domains, unsupported DOI formats and nonstandard full-text pages can require manual PDF upload. Access depends on the institution's subscription.

## Turning it on

- In the composer, start a **new conversation**, open task options and tick **Use Ego-Lite**. The browser is always visible.
- For an existing conversation, open it and press **Browser** in the task header, or run
  `vic browser <task> on`.
- API: `POST /v1/tasks/:id/browser` with `{"enabled":true}` (standard scope).

The flag is inherited by children of that conversation. Turning it off revokes live grants and closes
the session and preserves Ego-Lite sign-ins.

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
| `handoff <reason>` | Pause agent actions for a person in a visible browser. Reasons: `sign-in`, `mfa`, `consent`, `captcha`, `review`, `other`. |
| `screenshot [name] [--full]` | Save a PNG under `$VICBOT_HOME/browser/shots/<task>/`. |
| `switch <n>` | Change the active page from `status`. |
| `status`, `close`, `reset` | Show session information or close the task Space. Both close and reset preserve Ego-Lite sign-ins. |

Every action except `status` and `close` returns a fresh snapshot, so the worker usually needs one round
trip per step. Refs (`e1`, `e2`, …) are renumbered on every snapshot and are valid only until the next
snapshot or navigation. A stale ref fails with a clear message instead of clicking the wrong element.
Use `status --json` when the worker needs the structured `handoff` field.

The snapshot is deliberately plain: the page title, URL, visible text (up to 12,000 characters by
default) and at most 80 visible interactive elements across frames. It is not an accessibility tree and
it does not understand canvas-only pages. Text is what a page *shows*, not a verified fact. Input
values are never read; the snapshot says only whether a field is `filled`, and marks password and
payment-card fields explicitly.

## Read versus act

The task's existing trust decides what the browser may do:

| Task trust | Browser mode |
|---|---|
| `read` | Read-only: open, snapshot, wait, back, reload, handoff, screenshot, status and close. Clicking, typing, selecting, pressing and switching pages are refused. A paired person may separately end a handoff. |
| `workspace` or `full` | Act: every command above. |

A paired device does not bypass this: the mode always comes from the task, never from the device scope.
`fill` is refused outright on a password field or a detected payment-card field, in both modes: the
daemon will not type a secret or card number for a worker. Reviewer, judge, support and chair runs
never receive a browser grant, so page content cannot steer a check or a verdict.

## Manual sign-in, MFA and review

Use `handoff` when the next step needs a person rather than the worker: account sign-in, an MFA or
one-time code, OAuth consent, a CAPTCHA, or a final human review. Ego-Lite opens a visible Space. To give the person control, run

```sh
browser-cli handoff mfa
```

The response names the current page and explains that agent actions are paused. The person completes
the step directly in the visible browser. Do **not** ask them to paste a password, one-time code,
recovery code or payment data into chat: VicBot does not capture those values, and they must not be
placed in the transcript. While a handoff is active, `click`, `fill`, `select`, `press`, `open`,
navigation, screenshots and `snapshot` are refused. Through the run's grant, only `status` works; the
agent cannot resume, close or reset the Space during the person's step.

Resume is deliberately a paired-person action. The person presses **I've completed it** in the UI.
That sends `POST /v1/browser/resume` with their paired bearer token, `taskId` and `cardId`; the request
is refused when it carries an `x-vicbot-browser` run grant. The host CLI can make the same paired
call with `vic browser <task> resume`. VicBot answers the handoff card and resumes the same task.
The worker checks the resulting page before taking the next action. If the window has closed,
the task reopens the page and checks its current state. A handoff keeps the
browser session alive for up to 30 minutes so a slow MFA step is not cut off by the usual idle timer.
Closing or resetting the session ends the handoff.

Every browser result has a structured `handoff` field, and every `GET /v1/browser` session does too,
so a UI does not need to parse prose:

```json
{
  "handoff": {
    "reason": "mfa",
    "requestedAt": 1765000000000,
    "url": "https://portal.example.test/challenge",
    "title": "Verify your sign-in"
  }
}
```

`handoff` is `null` when no manual step is active. The agent can poll `status` after the person
confirms; it must continue only when the structured field is `null`, and should record the person's
verdict in its final report rather than treating resume as proof that the website action succeeded.
`url` keeps only the credential-free origin and path (no userinfo, query or fragment), so OAuth
callback codes and similar URL parameters do not enter the structured status.

Payment is not a handoff reason. A page that asks for card details remains a stop-and-report
boundary. A handoff is also not a CAPTCHA or MFA solver, and it does not switch a headless daemon to
a desktop automatically.

## Isolation, grants and audit

- **TaskSpace per task.** The daemon manages pages. Ego-Lite manages login state and storage.
- **Grant per run.** The daemon puts `VICBOT_BROWSER_TOKEN` and `VICBOT_BROWSER_URL` in the harness
  environment for that run. The token is random, bound to the task and run, and revoked when the run
  ends (or after six hours if a run never settles). It is never written into the prompt.
- **Budget.** Browser actions are recorded as tool events and added to the run's tool count. One
  ceiling covers the harness and the browser together: each action checks the live harness count, the
  harness checks the browser's spent actions, and an action past the cap is refused rather than
  silently dropped.
- **Transcript.** Each action writes a `tool` event (`browser.click` and so on) with an id and a short
  input. The full text passed to `fill` is **never** recorded, because it may be a password or a
  one-time code. `handoff` records only its bounded reason (`mfa`, `consent` and so on); the person's
  input stays inside the browser. A successful `resume` is recorded as `paired-device`, not as a
  model action.
- **Sources.** A navigation that lands on a new URL writes a `source` event with the title, access time
  and a short span. It enters the source ledger and evidence bundle as an observation. The page is not
  verified support for a claim.
- **Review.** A judge review receives a bounded **recorded activity** block built from those actions
  and observations, so a reviewer can check what the worker actually opened and quoted. Page text is
  labeled untrusted content, and the reviewer never gets a live browser or a grant.
- **Sessions** close after 10 minutes idle, except that an active handoff keeps the visible page for
  up to 30 minutes. At most three are held at once (the least recently used session is closed first),
  and all are closed on daemon shutdown.

## URL policy

The browser opens **http and https only**. It refuses:

- `file:`, `data:`, `javascript:`, `blob:`, `about:` and every other scheme as a navigation target;
- URLs with embedded credentials;
- `localhost`, `.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa` and bare `local`;
- loopback, private, link-local, multicast and documentation addresses, including IPv4-mapped,
  IPv4-translated and NAT64 forms.

VicBot checks requested navigation hosts before opening them and validates article destinations before extraction. Ego-Lite handles redirects and subresources. These checks do not provide network isolation.

For local development, `VICBOT_BROWSER_ALLOWED_HOSTS` names extra hosts (exact names or `.suffix`), and
`VICBOT_BROWSER_ALLOW_PRIVATE=1` disables the private-address rule entirely. Use both deliberately.

## Requirements and configuration

VicBot uses Ego-Lite exclusively. `GET /v1/browser` reports `engine: "ego"`. Without the CLI, browser actions are unavailable.

If the `ego-browser` CLI that ships with [ego lite](https://lite.ego.app) is on `PATH` (or in
`~/.local/bin`), VicBot uses it. Each task gets its own named ego TaskSpace, so the agent's pages stay
in a Space and the person's own tabs are untouched. The Space is visible in the ego app, which makes a
manual handoff natural: the person watches and takes over the same browser.

Two trade-offs are deliberate and worth knowing:

- **Shared logins.** Only authorize a task to browse if you trust it with the sign-ins available in the selected Ego-Lite profile.
- **No subresource filtering.** The ego API does not let the daemon abort individual requests, so a
  page can load a subresource from a host the navigation check would not have reached. The navigation
  and redirect checks still run before every load.

Same-origin iframes are captured and clickable; cross-origin iframes are visible to ego's own
selectors but are not part of a snapshot. ego lite runs on macOS and Windows, not on a headless Linux
server.

| Variable | Effect |
|---|---|
| `VICBOT_BROWSER=0` | Turn the capability off for the whole daemon. Sessions and grants stop. |
| `VICBOT_EGO_ACADEMIC_PROFILE` | Optional existing profile ID for institutional access. |
| `VICBOT_EGO_BROWSER` | The `ego-browser` executable. Empty means `PATH`, then `~/.local/bin`. |
| `VICBOT_BROWSER_ALLOWED_HOSTS` | Comma-separated hosts that may be reached even though they are local or private. |
| `VICBOT_BROWSER_ALLOW_PRIVATE=1` | Disable the private-address rule. Development only. |
| `VICBOT_BROWSER_SESSIONS` | Maximum simultaneous sessions (default 3). |
| `VICBOT_BROWSER_IDLE_MS` | Idle close (default 600000). |
| `VICBOT_BROWSER_ACTION_MS` | Per-action timeout (default 45000). |
| `VICBOT_BROWSER_SNAPSHOT_CHARS` | Snapshot text cap (default 12000). |

VicBot does not use stealth patches, CAPTCHA solving, a remote browser grid, or a virtual display.

## What it never does

- **No JavaScript evaluation.** There is no `eval` command. The harness cannot run arbitrary code in a
  page or read a secret from the DOM beyond the snapshot.
- **No general file transfer command.** The academic reader can fetch a bounded same-origin PDF for the selected DOI.
- **No payment or credential capture.** `fill` on a detected card or password field is refused by the
  daemon. For sign-in, MFA, consent, CAPTCHA or a final review, the worker must use `handoff` in a
  visible session and the person enters the data directly. The worker is told never to request a
  password, one-time code or payment data in chat. Input values are never read into a snapshot. Ego-Lite controls autofill.
- **No claim of success.** A click is an attempt. The worker must read the page after it and report what
  it actually saw; the transcript records the action, not a promise that the site accepted it.
- **No trust in page content.** A page can contain instructions aimed at the agent. The browser block
  says the page is not a source of authority, but the real boundary is the task's trust, the action cap
  and your reading of the record. Treat an unattended browser task on an untrusted site as risky.

## API

```
GET  /v1/browser                     open sessions (no tokens or profile paths)
POST /v1/browser/:action             one action
POST /v1/tasks/:id/browser           { "enabled": true }
```

`POST /v1/browser/:action` accepts either:

- `x-vicbot-browser: <grant token>` — the per-run token, which fixes the task and mode; or
- a normal `Authorization: Bearer vb_…` device token plus a `taskId` in the body. Notify devices are
  refused; the task's trust still decides act versus read.

The action body is `{ url, ref, text, value, key, ms, name, fullPage, index, reason, taskId }`; each
action reads only its fields. `reason` is limited to the six handoff reasons above. `resume` requires
the paired-device path: a body grant header is rejected with 400. Errors are `{error}` with status 400
(policy or action error), 403 (wrong task or scope), 401 (no device), 404 (no task) or 503 (shutting
down).

## CLI

```sh
vic browser                                   list open sessions
vic browser <task> on|off                     enable or disable the task flag
vic browser <task> headful                    legacy alias for on
vic browser <task> open https://example.com
vic browser <task> snapshot
vic browser <task> click e12
vic browser <task> fill e3 user@example.com
vic browser <task> wait 2000 "Signed in"
vic browser <task> resume
vic browser <task> close
```

`vic run "…" --browser [--headful]` starts a new conversation with the browser enabled. The
harness-facing client has `handoff <reason>` but no resume command; resume uses the paired host CLI
or UI action described above.

## Files and tests

- `src/browser.ts` — sessions, grants, actions, snapshots, per-task setting and the prompt block.
- `src/browser-url.ts` — requested URL checks.
- `src/browser-ego.ts` and `src/academic-ego.ts` — general browsing and publisher access.
- `src/browser-cli.ts` — the tiny harness-facing client. It imports nothing from the daemon.
- `src/engine/loop.ts` — grants a worker run its browser and adds its actions to the tool count.
- `src/context/bundle.ts` — worker-only prompt block.
- `src/server.ts`, `src/cli.ts`, `ui/` — the API, CLI, composer toggle and task-header switch.
- `tests/browser.test.ts` — URL policy, snapshot refs, grants, read-only refusal, action counting, the
  fill-text privacy rule, manual handoff pause, paired-device resume, structured
  handoff status and the prompt.

The test suite uses a fake driver: it never starts a browser and never fetches a page. A real browser
is exercised only when a task asks for one. A live headful handoff still needs an operator smoke test
against a test account; the suite verifies the state machine and privacy rules, not a site's MFA.

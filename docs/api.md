# HTTP API contract

VicBot is one daemon. The browser shell, the CLI, Telegram and any native client all use the same
`/v1` HTTP API. This document is the human-readable companion to the machine contract at
`GET /v1/openapi.json`.

The OpenAPI document is generated from the daemon's live route table, not maintained separately.
`tests/api-contract.test.ts` fails when a route is served without an operation, when a documented path
no longer exists, when a handler's scope and the document disagree, when a `$ref` is unresolved, or
when an example does not satisfy its schema. The served document is therefore a description of what
this build actually does.

## Get the document

```sh
curl -fsS http://127.0.0.1:7420/v1/openapi.json -o vicbot-openapi.json
```

The route is open: it contains route shapes, not conversation data, so a client project can generate
types before pairing. It is OpenAPI 3.1.

Generate TypeScript types with the standard toolchain (no VicBot dependency is added):

```sh
bunx openapi-typescript vicbot-openapi.json -o vicbot-api.d.ts
```

The document is the source for path types, request bodies and component schemas. Client code should
still treat unknown object fields as allowed; see [Compatibility](#compatibility).

## Base URL and transport

- Default: `http://127.0.0.1:7420`. `VICBOT_HOST` and `VICBOT_PORT` change the bind address and port.
- There is no built-in TLS. On a private network, terminate TLS in front of the daemon (for example
  Tailscale Serve or Caddy) and add the external host to `VICBOT_ALLOWED_HOSTS` ([pwa.md](pwa.md)).
- JSON requests need a `Content-Type` containing the case-sensitive substring `application/json`.
  Extra JSON fields are ignored; missing or malformed bodies return `400`.
- There are no CORS headers and no `OPTIONS` preflight. Native clients do not need CORS; a browser on
  another origin cannot read the API directly.
- The listener has no idle timeout, because SSE connections are long-lived. Request bodies above
  about 21 MiB are rejected by the runtime with a bare `413`, before the JSON error handler.
- No WebSocket and no application-level `Range` or multipart support. Attachment upload is raw bytes.

## Authentication

A loopback request is the local machine actor with **full** scope when all three hold:

1. the peer address is `127.0.0.1`, `::1` or `::ffff:127.0.0.1`;
2. the `Host` header is exactly one of the loopback `host:port` forms for the configured port;
3. `VICBOT_LOCAL_TRUST` is not `0`.

That actor is not a device row, cannot be revoked, and is recorded in the ledger as device `local`.

Every other client redeems a one-time pairing code:

```sh
# on the host (local full scope)
vic pair --scope standard          # prints an 8-character code, valid 5 minutes

# on the client
curl -fsS -X POST http://host:7420/v1/devices/pair \
  -H 'content-type: application/json' \
  -d '{"code":"ABCD2345","name":"phone"}'
```

The response is `{"device": …, "token": "vb_…"}`. The token is shown once; the host stores only its
SHA-256 hash. Send it as:

```http
Authorization: Bearer vb_…
```

The scheme text and the single space are case-sensitive. Legacy direct clients can use
`?token=vb_…` when they cannot set headers. Relay requires the Authorization header, including for
SSE. Tokens do not expire. Revoke a device to invalidate one.

A full-scope client can use `GET /v1/devices/direct` to check the direct-connect username and
`POST /v1/devices/direct` to set the account with `username` and `password`. For a direct
connection, `POST /v1/devices/login` exchanges those credentials and an optional device `name`
for a standard-scope token. Relay uses `POST /v1/devices/pair` with a one-time code instead.

The Host allowlist and the non-GET Origin rule are checked before authentication. A bad Host or Origin
is a plain-text `403` (`Bad host` / `Bad origin`) and is not JSON.

## Scopes

Every operation carries `x-vicbot-scope` in the OpenAPI document.

| Scope | Meaning |
|---|---|
| `full` | Everything, including pairing and revoking devices, reloading harness plugins, non-URL paper lookup, checking a saved link, creating/changing watches, full trust and host-command checks. |
| `standard` | Everything except those full-only actions. Can save, edit and remove library rows, upload files, install packs and answer every ordinary card. |
| `notify` | Read everything, export, and answer `question`/`approval` cards. Cannot write anything else. |

Scope is fixed when a pairing code is created. There is no endpoint to change it; revoke and re-pair.
The loopback actor is always full (unless local trust is disabled). Pairing a device needs full scope,
so a phone cannot mint another device.

There is no per-conversation ACL: any paired device, including notify, can read every conversation,
attachment, library row and watch. The only ownership check is at attach time: a file uploaded by one
device cannot be attached by another.

## Errors

api handlers return a JSON envelope with an HTTP status:

```json
{ "error": "no such task" }
```

| Status | Use |
|---|---|
| `400` | Validation or handler error: missing field, bad enum, malformed body, unknown card/option, a command check set by a non-full device, a bad pairing code. |
| `401` | No valid token and not the trusted loopback actor. No `WWW-Authenticate` header. |
| `403` | Bad Host/Origin (plain text), insufficient scope (JSON), or a notify device attempting a write (JSON). |
| `404` | Unknown task, saved source, watch, pack or attachment. Unknown paths are plain-text `Not found` from the runtime fallback and are outside this contract. |
| `409` | Attachment claim/state conflict, cancelled conversation, file cap, or full store. |
| `413` | Upload or request too large. |
| `415` | Unsupported file type or failed PDF/text content check. |
| `429` | More than one attachment upload at a time (one active, one waiter). |
| `500` | Blob write failure during upload. |
| `503` | The daemon is shutting down and the request is not a GET. |

Errors thrown by engine authority checks are generally `400`, not `403`; the OpenAPI operation lists
the statuses that route can return. Do not infer success from the absence of a field: response shapes
use `null` for "known absent" and omit optional fields that older rows do not have.

## Server-sent events

`GET /v1/stream?cursor=<lastThreadRowId>` returns `text/event-stream`.

- Opens with the comment `: ready`.
- With a non-zero cursor, replays up to 500 missed thread rows as `{"type":"thread","row":…}`.
- Then forwards live `BusMessage` frames.
- Sends `: ping` every 15 seconds.
- Every frame is a default SSE message (`data: <json>\n\n`); there is no `event:` or `id:` field.
- The server does not send `retry:` and does not implement `Last-Event-ID`. `EventSource` reconnects
  itself; reconnect with the last thread-row id as `cursor`.

`BusMessage` is one of:

```text
{type:"task", task}
{type:"event", taskId, event: StoredEvent}
{type:"thread", row: ThreadRow}
{type:"card", card}
{type:"decisions"}                                  // no other fields: refetch /v1/decisions
{type:"note", note}
{type:"attachment", action, ids, rootId}
```

Replay covers only thread rows. After a gap or reconnect, refetch tasks, cards, the open task detail
and files; do not assume those arrived in the missed stream. Revoking a device stops further updates
on the streams it opened and closes them; a reconnect or any later request with its token returns 401.
Bytes already sent or buffered on the client cannot be recalled.

## Routes

Scope is the minimum. "paired" means any paired device, including notify.

| Method and path | Scope | Purpose |
|---|---|---|
| `GET /healthz` | open | Liveness and version; no private data. |
| `GET /v1/openapi.json` | open | This contract. |
| `GET /v1/meta` | paired | Version, actor, harness probe/runtime health, mapping, bounds, capability flags (`telegram`, `wechat`). |
| `POST /v1/harness/reload` | full | Re-scan and re-probe plugins; publishes atomically. |
| `GET /v1/harness/settings` | paired | Disabled harness ids, worker route/effort preferences and role defaults. |
| `PUT /v1/harness/settings` | full | Set or clear one worker route/effort preference. |
| `GET /v1/harness/roles` | paired | The same engine settings, including worker, chair, verify and tune role defaults. |
| `PUT /v1/harness/roles` | full | Set or clear one role-level engine preference. |
| `GET /v1/models` | paired | Per-bot and per-profile model choices, inherited sources, Pi's startup default and the provider/model ids in the deployment `models.json`. No credentials or endpoint headers. |
| `PUT /v1/models` | full | Set or clear one bot/profile model (`provider/model` or a bare id). Invalid scope/id/reference is `400`; a broken state file is `500`. Budgets, tokens and network grants are unchanged. |
| `GET /v1/update` | standard | Channel, current and latest version, release notes and assets (each with its published `sha256` when the feed names one), plus `host` (what this machine could install, and why not) and `install` (the last attempt). |
| `POST /v1/update/check` | full | Force a network check now; returns the status and any blocking reason. |
| `POST /v1/update/apply` | full | Git checkouts only: fast-forward the upstream branch and restart. A packaged install is never replaced this way. |
| `POST /v1/update/install` | full | `{"action":"start"}` or `{"action":"cancel"}`. Installs the published release for this host: a compiled daemon verifies the release digest or `SHA256SUMS`, proves the download reports the new version, swaps its own executable and restarts; a desktop bundle or Windows downloads the installer, opens it, and stops at `staged`. The native Android app uses the same published digest with its `VicBotInstaller` bridge instead of this route. `409` while an attempt runs, `400` for an unknown action. Progress arrives on `GET /v1/update` and as an `update-install` SSE frame. |
| `GET /v1/stream` | paired | SSE; see above. |
| `GET /v1/thread?after=` | paired | Up to 300 thread rows after a cursor. |
| `GET /v1/thread/page?anchor=&before=&conversation=` | paired | One bounded page of older visible rows, oldest first; default 40, maximum 200. |
| `GET /v1/tasks` | paired | Up to 300 conversations, newest update first. |
| `GET /v1/tasks/:id` | paired | Task, runs, events, checks, notes, cards, sessions, children, parent, ledger. |
| `GET /v1/tasks/:id/handoff` | paired | Deterministic handoff sheet: decisions, latest checks, artifact hashes, unfinished branches, next step. No model call. |
| `GET /v1/tasks/:id/snapshots/:runId` | paired | One run's workspace capture: captured paths and observed changes; never contents or hashes. |
| `GET /v1/tasks/:id/snapshots/:runId/restore` | paired | Read-only restore preview: planned writes/deletes/directories, blob checks and blockers. Never writes. 409 while a task works in that folder; 429 when two previews already run; 503 during shutdown. |
| `GET /v1/tasks/:id/usage` | paired | Spend scoped to the conversation root. |
| `GET /v1/tasks/:id/team` | paired | Discussion and Board, read from the record. |
| `GET /v1/tasks/:id/sources` | paired | Source ledger; observations, not a fetch log. |
| `GET /v1/tasks/:id/citations` | paired | Claim-level citation extraction; not entailment. |
| `GET /v1/tasks/:id/evidence?format=` | paired | EvidenceBundle JSON, or md/html/bibtex/bib/ris file. The HTML reading copy is self-contained and not a generated PDF. |
| `GET /v1/tasks/:id/attachments` | paired | Files attached to the conversation. |
| `GET /v1/browser` | paired | Open task browser sessions; no tokens or profile paths. |
| `POST /v1/browser/:action` | paired* | One browser action. *A harness uses its per-run `x-vicbot-browser` grant instead of a device token. |
| `POST /v1/tasks/:id/browser` | standard | Enable/disable the browser for a task; trust decides act vs read. |
| `GET /v1/usage` | paired | Recorded spend across all conversations, plus the host-wide daily guard (`cap`). |
| `GET /v1/usage/requests?period=&q=&harness=&outcome=&limit=&offset=` | paired | The runs behind that spend, over a host-local `day` (default), `week`, `month` or `all` window: one row per run, the window's totals before the filters, and the outcome/harness lists that actually occur. A run in flight is listed and counts toward no total. `400` for an unknown `period`. |
| `GET /v1/trace/:traceId` | paired | One request end to end: receipt, enqueue, attempt, run, the model requests the adapter actually reported, retrieval, tools, the first readable answer, when a client rendered it and painted it, and how it ended. A stage that was not observed is `null`, never zero; a real adapter that reported no usage leaves `modelRequests` unknown. No prompt, answer or file body is stored. |
| `POST /v1/trace/:traceId/visible` | open | A client says the answer is on screen. Only the first report counts. Carries no content, which is why it is open. `404` for an unknown trace. |
| `POST /v1/trace/:traceId/painted` | open | The same report, one frame later: the answer was painted. Kept apart from `visible` because "the bytes arrived" and "a person could read it" are different latencies. `404` for an unknown trace. |
| `GET /v1/cards?open=1` | paired | Cards, newest first, cap 200. |
| `GET /v1/decisions` | paired | Person-ordered decision queue. |
| `GET /v1/library?q=&tag=` | paired | Saved sources with tag counts. |
| `POST /v1/library` | standard | Save a URL and optional catalog metadata; URL/DOI dedupe. |
| `POST /v1/library/lookup` | standard* | One-box paper lookup. *A non-URL query needs full. |
| `GET /v1/library/:id/article` | paired | Saved article/paper metadata, candidates, exact evidence, structured understanding and bounded text. Read-only; never fetches. Missing id returns `404`. |
| `POST /v1/library/:id/article/understand` | standard | Start or reuse the evidence-checked article-understanding task from saved excerpts. `force:true` starts fresh. Never fetches the page again. |
| `GET /v1/library/reprocess` | paired | Saved links that still need the unified reading: unread, retryable, reading, incomplete, unsupported or blocked. Oldest first, at most 200. Opens no page and starts no task. |
| `POST /v1/library/reprocess` | standard | Start the same durable reading task a share starts for up to 50 selected saved ids. Already-read rows are reported, active tasks joined, failed tasks retried in place, and finished tasks without evidence are not cloned. Repeated calls are idempotent. |
| `GET /v1/library/export?format=` | paired | BibTeX/RIS attachment; never fetches. |
| `POST /v1/library/import?name=` | full | Reference-manager import (`application/octet-stream`). Only with the Library import plugin installed; 64 MB cap. |
| `POST /v1/library/:id/update` | standard | Edit fields; blank clears, metadata becomes manual. |
| `POST /v1/library/:id/delete` | standard | Delete the saved row only. |
| `POST /v1/library/:id/check` | full | One guarded fetch; stores status, not the page. |
| `GET /v1/kg?q=&sort=&kind=&all=` | paired | Confirmed concepts with mention counts, plus the number of unconfirmed candidates. `all=1` reveals the candidates. |
| `POST /v1/kg/rebuild` | standard | Re-read tasks, person messages, final reports, library rows and long notes into the concept index. Idempotent, and it confirms nothing. |
| `POST /v1/kg/proposal/:id` | standard | Answer one keyword offer: `selected`/`custom`/`explicit`, or `skipped:true`. An offer can be answered once. |
| `GET /v1/kg/:id` | paired | One concept: its sources with snippets and authorship, its confirmed co-mentions, its monthly timeline and the conversations that mention it without finishing. |
| `POST /v1/kg/:id` | standard | Rename (the old label becomes an alias), pin, hide, set `kind`, or confirm a candidate. |
| `POST /v1/papers` | standard* | Forward a post: save one record, recall related rows and notes, optionally start a briefing. A WeChat article link is not fetched by default; set `read:true` or `VICBOT_WECHAT_READ_ARTICLES=1` to read it. A read extracts separate article/paper metadata and exact evidence, searches title/keywords/topics for a missing paper, keeps uncertain candidates visible, and starts an evidence-checked content-understanding task when excerpts exist. Only a strong title match without a competing equally strong candidate is auto-selected; an article byline is not a paper author. *An explicit DOI/arXiv lookup is part of standard paper intake; speculative article-recovery provider requests need full scope. |
| `GET /v1/attachments` | paired | Unclaimed files. |
| `POST /v1/attachments` | standard | Raw upload; name in `x-vicbot-name`. |
| `GET /v1/attachments/search?q=` | paired | FTS5 search with snippets. |
| `GET /v1/attachments/:id` | paired | Download bytes. |
| `POST /v1/attachments/:id/delete` | standard | Delete an unclaimed file; unknown id returns `{removed:false}`. |
| `POST /v1/transcribe` | standard | Raw audio to the configured OpenAI-compatible speech service; returns text and provider labels, storing neither. |
| `GET /v1/market?q=&discipline=` | paired | Domain packs and install state. |
| `POST /v1/market/:id/install` | standard | Install a snapshot. |
| `POST /v1/market/:id/remove` | standard | Remove an install. |
| `POST /v1/market/:id/enable` | standard | Enable/disable for future tasks. |
| `GET /v1/market/telegram` · `PUT` · `POST` | paired / full | The Telegram plugin: view, install, and the `token`, `scan-*` and `chat-remove` actions. |
| `GET /v1/market/telegram/sources` · `POST` | paired / full | Public channel sources; personal sources are included only for a full-scope device. |
| `GET /v1/market/telegram/user` · `POST` | full / full | Personal account: save app credentials, QR login/password, list dialogs, select/read one source and disconnect. Standard/notify devices get 403. |
| `GET /v1/market/telegram/source-watches` · `POST` | paired / full | Public monitors for standard/notify; full-scope adds personal monitors. Personal monitors never use Bot-chat delivery. |
| `GET /v1/market/feishu` · `PUT` · `POST` | paired / full | The Feishu plugin: view, install, and `save-app`, `public-url`, `scan-*`, `bind-code`, `unbind`. |
| `GET /v1/market/x` · `PUT` · `POST` | paired / full | The X plugin: view, install, and `save-client`, `public-url`, `scan-*`, `disconnect`, `post`, `timeline`. |
| `GET /v1/content/policy` | paired | The default content-reading mode and every reader's override, effective value and source. See [content-policy.md](content-policy.md). |
| `PUT /v1/content/policy` | full | Patch the default and/or named reader overrides (`inherit`, `auto`, `manual`, `disabled`). Unmentioned readers keep their value; unknown readers or modes are `400`. |
| `POST /v1/feishu/event` | open | Feishu's event subscription. Closed at the content level: the verification token or encrypt key must match, and only a bound open id may start a task. |
| `GET /v1/feishu/oauth/callback` | open | Where Feishu lands after a scan; binds the open id and returns a one-line HTML page. |
| `GET /v1/x/oauth/callback` | open | Where X lands after a scan; exchanges the PKCE code, stores the tokens and returns a one-line HTML page. |
| `GET /v1/templates` | paired | Frozen template versions and pass counts. |
| `GET /v1/profile` | paired | Standing instructions text. |
| `GET /v1/memory` | paired | Browse up to 500 long notes with full text, provenance, scope and recall controls, plus every conversation's live or archived short facts, progress and queued-message notes and the derived FTS5 index status. Read-only. |
| `GET /v1/memory/search?q=` | paired | The exact recall a task bundle receives: whole note on a key/subject match, otherwise the best chunk with the shared terms named and the full source note. Local; no model call or network. |
| `POST /v1/memory/:id/correct` | standard | Replace a long note with corrected text, mark it person-authored, re-enable recall and preserve the previous local version. |
| `POST /v1/memory/:id/control` | standard | Change `recall`, `visibility` (`project`/`global`) or `area` (`research`/`life`/`general`) without changing the note body. Omitted fields stay unchanged. |
| `GET /v1/memory/:id/revisions` | paired | Read correction, recall, scope and area revisions, newest first. Historical bodies stay on the host and are not recalled. |
| `GET /v1/memory/proposals?status=` | paired | Agent corrections and wiki page proposals, with any independent librarian recommendation. Nothing here is applied. |
| `POST /v1/memory/proposals/:id/review` | standard | The person accepts or rejects one agent proposal. Accepting a correction rechecks `expectedVersion`; accepting a wiki page writes a person-approved revision. |
| `GET /v1/knowledge/candidates?taskId=` | full | List proposed graph nodes and relations backed by readable evidence. |
| `POST /v1/knowledge/candidates` | full | Approve or reject a proposal by kind, ID and version. Review both endpoints before approving a relation. |
| `POST /v1/knowledge/extract` | full | Explicit entry to the optional model relation pass. `{kind, id}` runs one current source; `{limit, force?}` queues a bounded backfill. It only writes proposed candidates, needs the `VICBOT_KAG_LLM` opt-in, and does nothing when unconfigured. Review still happens through `/v1/knowledge/candidates`. |
| `GET /v1/knowledge/source?kind=&id=` | paired | The deterministic ingest state plus the optional model queue row (`relations`), when enabled. |
| `GET /v1/memory/forget?kind=&id=` | full | Preview a permanent forget: note ids, derived graph objects, wiki pages, sessions, local paths, a confirmation digest and the external copies this host cannot reach. Read-only. |
| `POST /v1/memory/forget` | full | Permanently forget one record after a preview. Requires the preview digest and `confirm: true`; a changed scope returns 409. |
| `GET /v1/watches` | paired | Watches plus report diffs. |
| `POST /v1/watches` | full | Create a standing research watch. |
| `GET /v1/watches/:id/sources` | paired | Bounded cited-source memory. |
| `POST /v1/watches/:id/pause` | full | Stop future firings. |
| `POST /v1/watches/:id/resume` | full | Re-arm. |
| `POST /v1/watches/:id/delivery` | full | Set Telegram delivery. |
| `POST /v1/watches/:id/delete` | full | Delete the watch. |
| `POST /v1/events` | paired* | The one write endpoint. *Notify may only answer reversible question/approval cards; preview is read-only; profile, keeper, full trust, system-level irreversible cards and host-command checks need full. A standard device may answer a task's operate approval. A `say` accepts `clientMsgId`, the client's own identity for the message: it is the trace identity and the dedupe key across retries, and the `id` is used when it is absent. The response names the `traceId`. |
| `GET /v1/devices` | full | Device records without hashes. |
| `POST /v1/devices/code` | full | Create a one-time code plus reachable addresses, a `#pair=` link and a QR PNG data URL. | Create a single-use code. |
| `POST /v1/devices/pair` | open | Redeem a code; returns the token once. |
| `POST /v1/devices/:id/revoke` | full | Revoke a device. |

`GET /v1/meta` lists each harness with `probeAvailable` (the probe result), `available` (selectable
now: probe-available and not paused), `problem` (the probe failure, if any), and `health`
(`state` of `ok`, `degraded`, `blocked` or `trial`, plus `failures`, `problem`, `retryAt`,
`retryInMs` and `lastFailureAt`). A blocked harness is excluded from `mapping` until its cooldown
ends. The same array is also returned under the pre-rename `harnesses` key so cached shells and older
CLIs keep working; new clients read `harness`. The state is in memory and cleared by a successful
reload or a restart.

### Writes

`POST /v1/events` is the single write endpoint. Its body is a discriminated union on `type`:
`say`, `reframe`, `route`, `cancel`, `terminate`, `withdraw`, `contract`, `trust`, `snapshot`, `answer`,
`decision-add`, `decision-important`, `decision-move`, `decision-decide`, `decision-dismiss`,
`preview`, `profile`, `keeper`. `say` accepts `snapshot: true` to capture the target task's
workspace, or `false` to opt out explicitly, including when the daemon default is on; `snapshot`
toggles the flag for future runs of an existing task. `cancel` stops a task and keeps its record;
`terminate` is the hard stop that also clears pending events, queued notes, timers, cards and the
worker lease, so a task that keeps retrying the same failing step cannot restart itself.

`preview` returns `related` only for strong clues such as an explicit title, filename or quoted
message. It is a composer shortcut, not an ownership decision: `say` runs a separate post-send
decision over the complete message and the candidates' current state. An explicit conversation,
a message sent inside an open conversation, or an explicit new conversation wins. A locate response
pins the offered candidates so the answer cannot select a conversation that was not shown. Old
conversations remain eligible regardless of age; ordinary drafts do not need a guessed match score.

A `say` is first decided by the unified semantic service: explicit slash commands and card answers keep
their protocol path, while ordinary natural language chooses a conversation, a registered read-only
capability, a clarification or a new task. If the model is unavailable, over budget, cancelled or
returns an invalid/unknown-id answer, the request answers `503` and stores neither the delivery id nor
a task; the same message can be retried. The decision and the failure are recorded in the ledger as
`semantic.decide` and `semantic.fail`.

Every variant accepts an optional `id`. Retrying with the same id from the same device returns the
stored prior result without running the action again. Ids are kept without a TTL, so use a fresh UUID
per real action.

The exact request variants and required fields are in the OpenAPI schema `EventRequest`. The response
shape depends on the action; `EventResponse` lists the possibilities and the operation description
names them.

## Pagination and caps

There is no generic page token. Each collection states its bound in the schema or description:

- tasks and thread rows: 300 per request; page the thread with `after` (the SSE replay uses `cursor`,
  is separate from GET pagination, and covers at most 500 rows). For older history, use
  `GET /v1/thread/page`: `anchor` is the exclusive oldest row id already loaded, `before` defaults to
  40 and is capped at 200, and `olderId` is the next anchor. Suppressed rows are omitted.
- cards: 200
- attachments: 100 unclaimed, 20 per conversation, 10 per message
- sources: 500 per conversation, scanning at most 60 tasks
- claims: 200
- snapshot detail: 500 captured paths and directories, 100 excluded/skipped entries, 200 change
  paths; counts still cover the whole scan
- restore preview: 200 planned paths and 20 blob issues listed; counts cover the whole plan, and
  blob verification is bounded by the snapshot byte limit
- library: 2,000 rows; the dialog renders 200
- decision queue: 200 open cards, 300 waiting tasks, 500 manual decisions
- watch source memory: 50 recent completed runs, 50 listed sources
- long-term memory: 500 notes with full text in `GET /v1/memory` (`truncated` when cut), a
  2,400-character prompt catalog, and at most 5 recalled notes per search. Short memory is read
  from each conversation directory and its latest archive, then returned separately with the
  rebuildable conversation state; it is not chunk-indexed.
- usage: 20,000 scanned runs; `truncated` and `scannedRuns` say when the scan hit the cap. The
  daily guard scans the same bound, marks its own `cap.truncated` and refuses new runs while it is
  truncated, because it cannot prove headroom from an incomplete total

A `truncated` flag means the list was cut but the summary counts may still be complete. Do not paginate
by re-requesting with an offset; the API does not support it.

## Compatibility

- The `/v1` JSON contract is additive. Clients must ignore unknown object fields and unknown enum
  values. Removing a field, changing its meaning or changing a required field requires a new path
  prefix.
- `EvidenceBundle.format` is `vicbot.evidence/1.2`; `MarketPack.format` is `vicbot.pack/1`. These
  payloads version themselves independently of the path.
- `GET /v1/meta` `capabilities` is how a client discovers feature availability. Hide a control when a
  capability is absent or false rather than assuming the newest daemon. `plugins` carries the install
  state of every optional plugin (`wechat`, `alarms`, `mail`, `libraryImport`, `telegram`, `feishu`,
  `x`); `telegram` and `wechat` remain top-level booleans for the two chat bridges.
- Optional fields may be absent on older rows. `undefined` is not serialized; read a missing optional
  field as unknown, not as false or zero.
- The OpenAPI `info.version` matches the daemon version. The route shapes are the stable part; the
  document itself may gain operations and fields.

## What the contract does not claim

- Source observations are not fetches. `SourcesView` and `SourceRef` record what appeared in a
  conversation; a harness-reported fetch is labeled unverified. `SourcesView.toolCalls` counts tool
  calls seen while scanning, so an empty `sources` list with a non-zero count means activity without
  emitted URL records, not that nothing was read.
- Citation extraction is same-sentence matching, not entailment. `CitationView` does not judge whether
  a page supports a claim.
- A library check is reachability, not support. A DOI is an identity, not evidence.
- Spend is reported, not billed. Missing cost is labeled unknown, never zero. The daily guard stops
  on recorded dollars plus holds for cost-unknown runs; it cannot see an unreported final increment
  and is not a provider-side limit.
- Domain packs and saved notes are guidance or provenance; they never change trust, budget, checks or
  verdicts through the API.

## Files and tests

- `src/openapi.ts` — route-scope marking, operation metadata, schemas and document generation.
- `src/server.ts` — `api()` attaches the scope; `/v1/openapi.json` serves the document.
- `tests/api-contract.test.ts` — route/scope drift, `$ref` resolution, example validation, array and
  header shapes, and open serving of the document.

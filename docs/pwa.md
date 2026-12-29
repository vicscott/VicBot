# Installable web app

The web client is a small PWA: a web manifest, icons and a service worker. It can be installed to a
dock, home screen or app launcher and opens without browser chrome. The worker caches the app shell
only; it never caches `/v1` or any conversation data. Ordinary messages also have a durable,
page-owned outbox in IndexedDB; it is not Cache Storage and the service worker never reads it.

## Requirements

- **A secure context.** Service workers and install prompts need `http://localhost` /
  `http://127.0.0.1`, or HTTPS for every other host. A plain `http://192.168.x.x:7420` page works as a
  browser client but cannot install or cache the shell. For a phone on a private network, put the
  daemon behind a trusted TLS endpoint — for example Tailscale Serve (`tailscale serve --bg 7420`),
  Caddy or nginx with a real certificate — and open that HTTPS URL. Never expose the daemon directly
  to the public internet.
- **The proxy host in `VICBOT_ALLOWED_HOSTS`.** Host pinning applies to the page and `/v1`; add the
  public `host:port` the proxy presents, not just the loopback address.
- **A paired device.** The first visit shows the pairing dialog. On the host open **Devices**, choose a
  scope and press **New pairing code**; the dialog shows the reachable address, a link and a QR code.
  Scan the QR or open `https://<host>/#pair=<code>`; the code is placed in the URL fragment so it is
  never sent to the server, and the app strips it after showing the pairing dialog. `vic pair` prints
  the same addresses and link. If the host listens only on `127.0.0.1`, the dialog warns instead of
  offering an unreachable QR. Set `VICBOT_PUBLIC_URL` to the HTTPS proxy origin (for example a
  Tailscale Serve URL) so the host can show the right address without guessing.

## Install

- **Chrome / Edge desktop:** use the install icon in the address bar, or the browser menu → Install
  VicBot. The UI also shows an **Install app** button when the browser offers a prompt.
- **Android Chrome:** menu → Add to Home screen / Install app.
- **iOS / iPadOS Safari 16.4+:** Share → Add to Home Screen. The app opens standalone; Web Push is
  not implemented, so background completion still arrives through Telegram or by opening VicBot.
- **Firefox desktop:** no install prompt; the normal web UI is unchanged.

The manifest uses `start_url` and `scope` `/`, `display: standalone`, the dark theme color
`#0f1115`, and 192/512 PNG icons plus a maskable icon and an SVG.

## What the worker caches

On install it fetches `/`, caches it, reads the local script and stylesheet URLs out of that HTML, and
caches those plus the manifest and icons. After that:

- navigations are **network first**, with the cached shell as the offline fallback;
- known static asset types (`.js`, `.css`, images, webmanifest, fonts) are
  **stale-while-revalidate**; any other same-origin GET is passed through and never cached;
- `/v1`, `/v1/*` and `/healthz` are never handled by the worker — SSE, tasks, sources, citations,
  evidence, watches, library, devices and pairing all stay network-only;
- nothing is cached for non-GET requests, other origins, or failed responses.

The cache is named `vicbot-shell-<version>-<revision>`. Activation deletes older `vicbot-shell-*`
caches. Bump `PWA_REVISION` in `src/pwa.ts` when the shell or worker changes. Under `VICBOT_DEV=1`
the server returns a worker that deletes the shell caches and unregisters itself, so development is
not trapped behind stale assets.

No API response, evidence bundle, task text, pairing code or device token is written to Cache
Storage. The device token remains in `localStorage`, as before. The outbox stores message text and
send options in IndexedDB, never a token; it is local to this browser profile and is not encrypted at
rest beyond the browser's own profile protection.

## Composer drafts

The composer keeps unsent text, the quote, uploaded attachment chips and (for a New conversation)
route, effort, cwd, browser and snapshot choices across a **reload of the same tab**. Drafts live in
`sessionStorage`, keyed by destination: one for Home, one for New conversation, and one per
conversation. They are tab-scoped, and VicBot does not synchronize them between tabs. Browsers
normally give each tab its own `sessionStorage`, but a tab opened by another page can inherit a
copy, and browser session restore may bring one back. Closed-tab recovery is not guaranteed.

- Drafts are bound to the paired device id, never the token. Re-pairing to a different device drops
  them and says so. The binding keeps one device's unsent text from appearing under another identity;
  it is not a secret from someone who already has this browser profile.
- Every field is validated and bounded on read: at most 50 drafts, 32,000 characters per draft,
  200,000 characters total, 10 files per draft and a 30-day age limit. Invalid, stale or oversized
  drafts are ignored rather than truncated. If storage is unavailable or full, the app warns once
  and the composer stays usable without recovery.
- Only metadata for an already-uploaded attachment is stored; the bytes remain in the daemon's
  store. An upload still running when the page goes away is neither restored nor resumed, and failed
  uploads are not restored. On restore the app checks `/v1/attachments`: a file deleted while the
  page was not connected is dropped with a visible warning. A file deleted while the page is
  connected is removed from the composer with a warning too. A missing conversation target or quote
  is called out instead of silently retargeting. Reconciliation is one request: a send that still
  carries a dead file is rejected by the daemon rather than accepted with it, and the saved message
  stays in the outbox as **Not accepted**.
- Send clears the stored draft only if the composer is still empty after the durable copy or the
  accepted send. Text typed while a send is in flight is kept as the next draft.

This is same-tab reload recovery, not synchronization: VicBot does not share drafts across tabs or
devices, closed-tab recovery is not guaranteed, and the outbox's manual-retry rule is unchanged.

## Offline behaviour

- An installed app opens offline to the cached shell. Conversations are not cached and are not
  available offline; the page says VicBot is unreachable.
- **Ordinary messages have a durable outbox.** Send writes the complete request — text, destination,
  quote, attachment ids and fresh-conversation options — to IndexedDB before the network call. A
  reload, a closed tab or a lost response leaves a visible **saved message** above the composer.
- The outbox is deliberately manual. It does not replay on reconnect or in the background; the
  person presses **Retry**. A queued message may be stale by the time the daemon returns, so
  replaying it without a look would be surprising.
- Retry always reuses the original idempotency id and the original request. The daemon's idempotency
  record makes a retry after an accepted-but-unanswered request return the first result instead of
  creating a second message.
- An item is bound to the device that queued or first attempted it. Every attempt re-reads `/v1/meta`
  and pins the credential it checked against for that attempt and its send. If another tab re-pairs
  as a different device, the item is marked **Needs attention** and is not replayed under the new
  device; **Copy text** creates a new message, with a new id, if you still want it.
- States are distinct: **Not sent** (no request was made, for example offline), **Sending…**,
  **Delivery unknown** (a request may have reached the daemon), **Not accepted** (the daemon
  rejected it), and **Needs attention** (device or target changed). A later page that actually owns
  the send lock recovers a page-closed `sending` row as **Delivery unknown**. A page that does not
  own the lock only displays the row and never rewrites it. Without Web Locks, there is no automatic
  recovery on load; an explicit Retry can claim an orphaned row after it has been quiet for a
  minute.
- Once a request may have reached the daemon and possibly been accepted, a later offline check, 401
  or 4xx keeps **Delivery unknown**. It does not relabel the item **Not sent**. Only an idempotent success resolves it.
- A malformed 2xx body is treated as delivery unknown, not success; the saved request and id remain
  so Retry can resolve the same idempotency record.
- Queue count and byte limits are enforced in one IndexedDB read-write transaction, so two tabs
  cannot both take the last slot. Only ordinary messages are queued. Interrupts and
  authority-changing actions are never queued; pending file uploads must finish, and a failed file
  must be removed, before Send.
- Every row has a storage revision. A state change or the claim that precedes a send is a
  compare-and-set: the write is refused unless the stored revision is still the one the tab read.
  The same rule applies without Web Locks, so two tabs cannot both claim a row or overwrite a newer
  state. Completion cleanup is revision-checked too: if another tab advanced the row while the
  request was in flight, the accepted send leaves that newer row intact and refreshes the display.
- Without Web Locks, an explicit Retry after the one-minute quiet period is a timed takeover. The
  revision check prevents stale writes, but it cannot prove the earlier network attempt has ended;
  the stable id and the daemon's idempotency record remain the duplicate guard.
- Removing a saved message cannot undo one the daemon already accepted. Uncertain items ask for
  confirmation before removal. **Discard** is disabled while this page is sending and takes the same
  cross-tab lock as Retry; its revision check also refuses a removal based on a state another tab
  has changed. A fresh `sending` row cannot be removed from another tab.
- If a message cannot be saved for retry — IndexedDB unavailable, its write fails, or the message
  is too large for the outbox — Send stops and keeps the composer. The app asks separately before
  sending once without a saved retry copy. Declining sends nothing; accepting sends a normal request
  that cannot be retried from the outbox.
- For an ordinary `say` carrying a client id, the daemon commits the message, note and task rows
  and the saved idempotency response in one SQLite transaction; bus notifications and worker
  wakeups are released only after the commit, and a failing listener or wakeup callback is reported
  without making the committed message look failed. A crash before the commit leaves nothing to
  duplicate on retry, and a crash after it replays the saved response. The same transaction journals
  the files that message will write — a new task's `told.md` line and an idea's long-memory note —
  with the exact content, its memory directory and a hash of the file it would replace; they are
  materialized only after the commit and replayed at boot if the process died first. Replay is
  idempotent, skips a note edited after intake instead of overwriting it, and refuses a row recorded
  under a different memory directory, under a root that now resolves elsewhere, recorded before the
  directory was bound, or addressed through a symlink below the memory root. Note rows are cleared
  only after the derived manifest is rebuilt. The journal is capped at 500 rows or 2 MiB; when it is
  full or unreadable the message is refused before commit rather than accepted without its memory
  write, while a later materialization failure never turns an already-accepted message into an
  error. An interrupt
  (`interrupt: true`) runs immediately outside this transaction because it can stop a live run, and
  other event variants keep their previous save-after-effect behaviour. The outbox still labels an
  interrupted attempt **Delivery unknown** rather than claiming the client saw the outcome.
- A 401 is an authentication state, not an outage. The client removes the rejected token from
  `localStorage`, stops retrying the stream with it, hides the unreachable banner, shows a persistent
  **Pair** banner and opens the pairing dialog. Saved outbox rows are kept and wait for pairing.
  Every authenticated request, upload and export uses the same path. **Retry** probes `/v1/meta`
  before reconnecting, so a revoked token cannot cause an endless stream-reconnect loop.
- The live stream reconnects every two seconds after an ordinary network failure; **Retry** forces an
  immediate attempt. Returning to the page also discards a possibly stale `EventSource` even when the
  mobile WebView still reports it open, then replays from the last thread id and fetches any newer
  rows. The daemon subscribes before replaying, buffers live messages until replay finishes, and
  de-duplicates rows to close the former gap between history and live delivery.
- Brief network loss does not lose a running task: the task lives on the daemon, and the thread
  catches up when the stream reconnects.
- The thread answers **Send** immediately with a bouncing **Sending…** row while the request is in
  flight, then an animated progress card once the daemon accepts the message. A root waiting on a
  child still animates while any part runs, so delegated work never looks like an idle conversation.
- Every dialog has a sticky top-right close control. A long panel can be dismissed without scrolling
  to its footer; the existing footer actions remain in place.

## Why a closed phone shows no update notification

The phone shell is a Capacitor WebView around the same web UI. It receives the daemon's live SSE
events only while the app is open and connected; iOS and Android suspend a backgrounded WebView.
There is no APNs, FCM or Web Push registration in this build, so a task completion or software-update
event cannot wake a closed app.

A real push channel would need three separate pieces:

- **PWA / desktop:** Web Push subscriptions, VAPID keys and payload encryption.
- **iOS native:** an Apple Developer signing identity and an APNs-enabled app; the current unsigned
  IPA is a sideload artifact and cannot receive APNs.
- **Android native:** a Firebase project, `google-services.json` and FCM handling; the current APK
  has none.

Telegram is the supported out-of-app delivery path today (and WeChat/WeCom bridges for their
networks). The **update** card and release link are durable in VicBot, so opening the app later still
shows them; that is not an OS notification. On Android, opening that banner also offers a verified
one-click APK install: the app downloads the release asset, checks its published SHA-256 and package
identity, then hands it to the Android package installer for the system confirmation.

## Deliberately not included

- **Web Push.** It needs subscription storage, VAPID keys, payload encryption and a policy for what
  may appear in a notification. Telegram is the current out-of-app delivery path.
- **Background sync / automatic replay.** The outbox is durable and idempotent, but it waits for a
  person to press Retry. It does not wake the service worker to send a stale message.
- **Share target.** Sending a page or text from another app into VicBot needs an intake that survives
  the navigation without losing the draft, quote, attachment chips or destination conversation, plus
  multi-tab intake ownership. A one-slot prototype passed a loopback browser probe but was withdrawn
  before release because a share navigation can discard an unsent draft. Same-tab composer recovery
  now protects a reload, but it does not give a share navigation ownership of a second intake or
  preserve state through a tab handoff, so the target stays out until those are designed.
  Posts may come from WeChat, 小红书, X, Bilibili or any other app, so the intake must accept a
  plain title/text/URL share and keep the original link; it is not a per-site scraper.
- **Built-in TLS.** Use a private TLS proxy. The daemon's own listener stays plain HTTP behind it.

## Files and tests

- `src/pwa.ts` — worker text, asset routes, cache revision; it reads the manifest source.
- `ui/manifest.webmanifest` — the single manifest source. Bun bundles it (and the HTML icon links)
  into hashed assets; `/manifest.webmanifest` and `/icons/*` serve the same files directly.
- `ui/icons/` — generated 192/512/maskable/apple icons and the SVG mark.
- `ui/index.html` — manifest, theme, Apple metadata and safe-area viewport.
- `ui/outbox.ts` — the outbox record, validation, bounds, device binding, state rules and the
  attempted-vs-not-sent outcome helper.
- `ui/outbox-store.ts` — IndexedDB storage; a row is written before each network attempt. Queue
  insertion, revision-checked state updates and guarded removal are transactional.
- `ui/draft.ts` — the composer draft record, per-destination keys, validation, bounds, TTL, device
  binding and serialization.
- `ui/main.ts` — service worker registration, navigation and offline notices.
- `ui/features/settings/general.ts` and `ui/features/connect/` — installation and pairing.
- `ui/core/send.ts` and `ui/features/thread/` — message delivery, manual retry and drafts.
- `ui/shell.css` and feature styles — safe-area padding and touch controls.
- `tests/stream.test.ts` — the replay/live subscription boundary, buffered delivery and duplicate-row
  suppression when a thread row races the replay query.
- `tests/pwa.test.ts` — manifest fields and icon resolution, PNG signatures and dimensions, worker
  cache exclusions (`/v1`, SSE, credentials, localStorage), the development worker, and the HTML
  install metadata.
- `tests/outbox.test.ts` — complete-request preservation, stable ids, corrupt-row rejection, bounds,
  duplicate/full-queue refusal, device binding, recovery ownership, failure-state preservation and
  the distinct delivery states.
- `tests/draft.test.ts` — destination keys, round trips, device mismatch, corrupt and wrong-version
  records, stale/future timestamps, oversized text, file and quote sanitization, entry/total caps,
  empty drafts and serialization pruning.
- `tests/idempotency.test.ts` — a real child process dies before the idempotency write, after the
  commit, after the commit but before materializing memory files, between writing a memory file and
  clearing its journal row, after appending `told.md` but before clearing that row, and while the
  note's row is cleared after the manifest rebuild; the daemon store is reopened each time to check
  rollback, replay, single intake and no duplicate memory content. A note edited before replay is
  skipped; a replay under a different memory directory, through a symlinked path, under a root
  replaced by a symlink, or under a root that appeared as a symlink when none was recorded is
  refused with the outside path untouched, as is a row recorded before the directory was bound; a real filesystem failure, a forced journal read failure and a forced
  journal-bookkeeping or failure-marker error keep the accepted message and leave the row to a later
  retry; a failed manifest rebuild keeps the note row pending and completes it on the next replay; a
  full journal (count or bytes) and a failing backlog check refuse the message before commit with no
  rows or files, and the retry succeeds after the limit is restored, while a replay that cannot read
  the journal reports an unknown backlog; a 105-row backlog reports 5 remaining after the 100-row
  batch; skipped history stays at the newest 1,000 rows with their text cleared; a symlinked
  sibling note is left out of the rebuilt manifest. A failing bus
  listener or worker wakeup is isolated from the committed write.
- `scripts/outbox-browser.mjs` — the reusable Ego-Lite probe. It starts a fresh
  loopback daemon with real paired devices and the production service worker, then covers offline
  queue and offline reload, lost response, malformed 2xx, uncertain-item offline retry, simultaneous
  Retry with and without Web Locks, closed-page sending recovery, in-flight discard in two tabs,
  completion cleanup against a row revision advanced during the send, IndexedDB unavailable with
  decline/accept and request counting, a second-tab re-pair, a token
  change between the identity response and POST followed by revocation, composer edits during a
  delayed IndexedDB write, and concurrent insertion from two tabs. It is not part of `bun test`.

- `scripts/draft-recovery-browser.mjs` — a Ego-Lite probe that starts a throwaway
  loopback daemon with two paired devices. It covers Home and conversation drafts across reload,
  quote and attachment restoration, a deleted staged file reported both live and on restore, a send
  with a deleted file rejected into the outbox, a send finishing after a destination switch (after the
  request was sent and while the outbox write was delayed), a failed direct send restored to its
  origin, separate destinations, New-conversation URL/route recovery, two-tab isolation, Send
  clearing, re-pairing, a missing target and storage refusal. It is not part of `bun test`.

The unit suite does not install the app or run a browser. On macOS, `bun scripts/draft-recovery-browser.mjs`
passed against system Chrome: all fifteen checks above passed, including both deletion warnings,
the rejected dead-file send, both navigation-during-send cases and the failed direct-send recovery. On macOS, `bun scripts/outbox-browser.mjs`
passed against system Chrome and a throwaway daemon: offline Send wrote one IndexedDB row, showed
**Not sent**, cleared the composer only after the durable write, and survived an offline shell
reload; Retry produced one person message. A dropped response after acceptance and a malformed `{}`
2xx both became **Delivery unknown**; an offline Retry kept that label, and the next Retry reused
the id without duplicating. Two tabs racing Retry produced one message with Web Locks, and the
IndexedDB revision claim produced one message with Web Locks disabled. Closing a page mid-send let
a later lock-owning page recover the row as unknown and retry it once. A second-tab re-pair blocked
replay from the original tab under either token. A token changed and revoked between the identity
response and POST did not redirect the already-pinned send. A delayed send disabled Discard in both
tabs. A newer outbox revision written during an in-flight send was preserved by completion cleanup,
and the display refreshed instead of showing the message as gone. With IndexedDB disabled, declining
the one-off send kept the draft and issued zero say
requests; accepting issued exactly one. A draft typed during a delayed IndexedDB write survived the
send. Two tabs inserting concurrently stopped at the 20-row limit. It did not exercise iOS/Android
installation, a phone share flow, Web Push, real storage exhaustion, or a daemon restart during a
queued attempt.

`tests/idempotency.test.ts` covers the daemon side in child processes with fresh temporary homes.
Dying at the idempotency write left no thread row, task, or saved response; retrying then created
exactly one message, task, and start job. A child that committed the intake and exited without
writing a response left the saved response in place; a retry with a different body replayed it
without a second message. An accepted idea journaled its long note and `told.md` line in the same
transaction: dying before materialization left both rows pending and the next boot applied them,
dying after the note was written but before its row was removed replayed without duplicating it, and
dying after the `told.md` line was appended replayed without a second line. A note edited between
intake and replay was left untouched and the effect was reported skipped; a replay under a different
memory directory or through a symlinked component was skipped with the reason and wrote nothing
outside. A real write failure (a file where a directory had to be) left the accepted message and one
pending row, and a later replay after the obstruction was removed completed it. A forced journal
bookkeeping failure also left the accepted message with both rows pending; the replay recognised the
already-written files and cleared them without duplicating. With the journal row or byte bound
lowered, and with a forced backlog-read failure, the message was refused before commit with no task,
message, idempotency record, journal row or file, and the retry succeeded once the limit was
restored or the patch removed. A note whose manifest
rebuild failed stayed pending while its told.md row completed, then finished on the next replay with
the manifest naming it; the note-completion boundary was also exercised by a child dying as that
row was cleared. A row recorded before the memory directory was bound was skipped with nothing
written, and a 105-row backlog applied 100 and reported 5 remaining before the second batch cleared
it. A forced journal-read failure and a forced failure-marker failure both left the accepted message
with retryable rows. A forced write failure in-process rolled the message back and held both bus
notifications and the worker wakeup until a later attempt committed. A throwing bus listener or
worker wakeup was isolated and reported: the committed message stayed, and later wakeups still ran.

A later loopback browser check with `VICBOT_LOCAL_TRUST=0` confirmed the auth-loss path: pairing a
standard device persisted across reload; after the token was revoked, the page removed it, hid the
unreachable banner, opened Pair and stopped creating new stream attempts; with the daemon stopped
instead, the offline banner appeared and the token was kept; after restart the page reconnected and
reported a live connection. The current shell cache revision is 5; activation removes older `vicbot-shell-*` caches. That
check used a desktop browser on macOS; it did not exercise iOS/Android installation or Web Push,
which is not implemented.

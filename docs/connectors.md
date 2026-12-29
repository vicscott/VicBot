# Connection plugins

Three optional plugins connect VicBot to a messaging or publishing account: **Telegram**, **Feishu**
and **X**. Each one is installed from the market, keeps its own directory under `~/.vicbot/`, seals its
secrets with its own AES-256-GCM key, and only starts doing anything while its `installed` marker
exists. Environment variables still work as a fallback for an operator who would rather not put
credentials in the daemon's database, but a saved secret always wins and a saved `uninstalled` marker
wins over both.

| Plugin | Directory | Environment fallback | Page |
| --- | --- | --- | --- |
| Telegram | `~/.vicbot/telegram/` | `VICBOT_TELEGRAM_TOKEN`, `VICBOT_TELEGRAM_CHATS`; optional `VICBOT_TELEGRAM_BOT_TARGETS` | Market → Telegram |
| Feishu | `~/.vicbot/feishu/` | `VICBOT_FEISHU_APP_ID`, `VICBOT_FEISHU_APP_SECRET`, `VICBOT_FEISHU_VERIFICATION_TOKEN`, `VICBOT_FEISHU_ENCRYPT_KEY` | Market → Feishu |
| X | `~/.vicbot/x/` | `VICBOT_X_CLIENT_ID`, `VICBOT_X_CLIENT_SECRET` | Market → X |

None of them has a Settings tab. A plugin that ships after the daemon is a page **inside** the market,
which is the rule in [market.md](market.md): only a default plugin owns a first-level Settings page.
Installing reveals the page and starts the runtime; removing hides the page and stops it without
deleting the credentials or the connected accounts, so reinstalling resumes where it stopped.

A connection plugin is also a **capability** in the catalogue described by
[plugin-capabilities.md](plugin-capabilities.md): its install/config/connect state, its channels, the
external sources it can query, and its bounded read actions. `vic plugins list` is the quickest way to
see what an executor can reach without opening the market.

## The address a provider calls back on

Feishu's event subscription and both OAuth redirects are dialled **by the provider**, from somewhere
that is not this machine. A loopback URL is not a placeholder that might work: it is an address no
server can reach, so printing it wastes the person's time twice — once when the console rejects it,
and again when they guess what to type instead.

So the address is a setting. Both pages carry a **Public address** form, and one file backs both
(`~/.vicbot/connectors/public-url.json`, `VICBOT_CONNECTORS_DIR` overrides it) because it describes
the machine rather than a plugin. Saving it rewrites the two URLs printed above it.

- A loopback host (`127.0.0.1`, `localhost`, `::1`, `0.0.0.0`, `*.localhost`) is refused, in the
  person's language, before the request is sent.
- A path, a query or a non-http scheme is refused: VicBot appends `/v1/...` itself, so a path would
  corrupt the callback.
- A private address (10/8, 172.16/12, 192.168/16, 169.254/16) is accepted but reported as
  unreachable — that is the right answer for a tunnel or a reverse proxy in front.
- **X insists on https.** X rejects a plain-http redirect URI at authorisation time, so the X form says
  so rather than letting the person register something X will refuse. A bare IP over http therefore
  cannot work for X; it needs a domain or a TLS tunnel.
- `VICBOT_PUBLIC_URL` still wins when an operator sets it, and the page then says the address is
  pinned by the environment instead of offering an edit that would do nothing.

Its default is `http://127.0.0.1:<VICBOT_PORT>`, read from the config rather than hard-coded, so a
second instance on another port prints a URL that someone is actually listening on.

## Scan to connect

All three authorise by scanning, and they share one implementation (`src/link-session.ts`):

- `startScanLink` renders the URL as a PNG QR (`qrcode`), remembers the session in memory, and binds it
  to the connector that started it.
- `pollScanLink` runs the connector's own check at most once per poll, so two tabs cannot double-fire a
  device-code poll or a token exchange.
- A finished session is readable **once**, and only by the connector that started it. A settlement is
  never replayed, which matters because every settlement here has a side effect: writing an account,
  binding an open id, storing tokens.
- Sessions expire (default five minutes, never more than fifteen) and an expired session says
  `expired` instead of a stale success. `cancelScanLink` and the connector's `onAbandon` cleanup run on
  cancel.

The panel (`ui/scan-panel.ts`) draws the QR and code, polls every 2.5 seconds, and offers a cancel; a
page reload redraws the same offer because the plugin view returns any session still waiting.

The button is always shown. When a connector is not ready to scan yet, the button is **disabled with
the reason** instead of missing: a missing button reads as "this connector has no scan", which is a
different and wrong story.

## Telegram

1. Create a bot with @BotFather and copy its token.
2. Market → Telegram → paste the token → **Save**. The token is proven with `getMe` before it is
   sealed; a rejected token is never stored, and no probe is issued before you press Save.
3. **Connect a chat** starts a scan whose QR opens `https://t.me/<bot>?start=<nonce>`. Pressing
   **Start** in Telegram binds that private chat once. The daemon reads the `start` update through the
   bridge that is already polling, so no second `getUpdates` consumer is opened and the running bot is
   not disturbed; the bridge restarts afterwards so the new allowlist takes effect.

The allowlist is the point: a chat that is not bound is answered with a short refusal, never with a
task. Binding is checked **before** the allowlist so a fresh chat can be added. Removing a chat from the
page is the same as uninstalling it from the allowlist. Polling stops when the plugin is uninstalled and
starts again on install — and also right after a token is saved, because installation happened when
there was nothing to poll with.

**A token with no chat yet still polls.** That is the state a bind starts from, and refusing to start
made the scan wait for a message nobody was listening for: the QR appeared, the person pressed Start,
and nothing happened. Serving is still gated per message, so an empty allowlist is a bot that answers
"connect this chat first" — not an open bot.

`telegramBindSeen` answers one of three things rather than a boolean, because "nothing happened" is the
worst reply to give someone who just pressed Start:

| Outcome | When | What the chat is told |
| --- | --- | --- |
| `bound` | The nonce matched an open session, or a `/start` was typed while one was open. | "Connected. Send a message to start working with VicBot." |
| `expired` | The nonce is spent or past its deadline. | Scan a fresh code from the plugin page. |
| `none` | The text is not a bind at all, or a bare `/start` with no session open. | Falls through to the normal allowlist rules. |

A bare `/start` (no nonce) binds the most recently opened session, because a desktop Telegram cannot
scan its own screen and a QR-only flow leaves that person stuck.

The very first poll after install deliberately skips whatever is already queued, so a fresh plugin does
not replay a backlog into new tasks. The cost is that a `/start` sent before the bridge ever polled is
dropped with it: an install that never started cannot have answered the QR, so opening the page and
pressing **Connect a chat** again is the expected next step. Every later restart resumes from the saved
offset and loses nothing.

Rebuilding the loop after a bind must not lose the chat↔conversation map, or removing one chat would
silently stop reports reaching every other chat; the state is module-level and outlives the loop. The
poll offset lives at `~/.vicbot/telegram/offset.json`, beside the token, so one directory is one bot.

The allowlist is re-read **before each update**, not once per loop. Pressing Start and sending the first
message produce two updates that can land in the same `getUpdates` batch; the loop's `cfg.chats` was
captured before either, so without the re-read that first message was answered "This VicBot is private"
— telling someone who had just connected that they were not connected.

The optional **personal account** page uses the official Telegram MTProto API. It saves the
`my.telegram.org` `api_id`/`api_hash` and a dedicated QR-authorized session, both sealed in
`~/.vicbot/telegram/account.json`; the API returns only account metadata. It never reads `tdata` or an
existing session. Selecting a channel/group from the account's own dialog list is the read boundary;
disconnect attempts to revoke the session and deletes the selected sources and their monitors. All
personal account data is full-scope only; the Bot chat sees public sources only and no personal
alerts. MTProto uses Telegram TCP directly, so the HTTP proxy above does not carry it.

## Feishu

1. In the Feishu open platform, create a self-built app, enable the bot capability, and note the App ID
   and App Secret.
2. Market → Feishu → paste the App ID and App Secret, plus the verification token or the encrypt key
   from **Event subscriptions**, then **Save**. The pair is proven by fetching a tenant access token and
   the bot's own `/bot/v3/info` before it is sealed; a rejected pair rolls back to the working one.
3. Register the URLs the page prints: the **event subscription** URL
   (`https://<host>/v1/feishu/event`) and the **redirect** URL
   (`https://<host>/v1/feishu/oauth/callback`).
4. **Bind an account** starts a scan whose QR is the app's own authorisation URL. The redirect
   exchanges the code, reads the `open_id` and binds it, then renders a one-line HTML page for the
   person's phone.

A Feishu bot *is* an app, so the scan binds a person **to** an app and cannot come first. The page says
that plainly, with a link to the console where the app is created, and the scan button stays visible but
disabled until the credentials are saved — a Feishu connector cannot authorise an app that does not
exist yet.

Two rules make the webhook safe to expose:

- **Refused by default.** If neither a verification token nor an encrypt key is saved, every event is
  refused. Encrypted bodies are decrypted with AES-256-CBC and a key derived from the encrypt key; the
  token comparison is timing-safe.
- **Only a bound open id may start a task.** A stranger's message is refused with a short reply, and
  the refusal is not a task. `/ping` answers that the account is connected; `/unbind` disconnects it.

Reports and open cards are forwarded to the bound accounts as plain text. Uninstalling stops the
forwarding and refuses events; nothing is deleted.

## X

1. In the X developer portal, create an app with OAuth 2.0 and copy the **client id** (a public client
   is fine: the PKCE flow needs no secret, and a secret is only used when one is provided).
2. Market → X → paste the client id → **Save**, and register the callback the page prints
   (`https://<host>/v1/x/oauth/callback`).
3. **Connect** starts a PKCE scan (`code_challenge_method=S256`, scopes `tweet.read tweet.write
   users.read offline.access`). The redirect exchanges the code with the verifier it kept in memory,
   reads `/2/users/me` and seals the access and refresh tokens.

Posting and reading use the authorised account; an expired access token is refreshed once and a
rejected one invalidates the connection so the panel asks to connect again. A token that cannot read
`/users/me` is reported as a permission problem, not as "Unauthorized". **Disconnect** forgets the
tokens and keeps the client id.

The plugin deliberately does **not** read DMs or mentions: those endpoints need a paid API tier.

## API

Every connector follows the same shape: read the view with `GET`, install or uninstall with `PUT
{"installed": true|false}`, and act with `POST {"type": "…"}`. Writes need a full-scope device; reading
the view needs any paired device.

| Route | Actions |
| --- | --- |
| `/v1/market/telegram` | `token`, `scan-start`, `scan-status`, `scan-cancel`, `chat-remove` |
| `/v1/market/telegram/sources` | `add`, `refresh`, `remove` |
| `/v1/market/telegram/user` | `save-app`, `login-start`, `login-status`, `login-password`, `login-cancel`, `dialogs`, `select`, `read`, `disconnect` |
| `/v1/market/telegram/source-watches` | `create`, `threshold`, `pause`, `resume`, `remove`, `compare` |
| `/v1/market/feishu` | `save-app`, `public-url`, `scan-start`, `scan-status`, `scan-cancel`, `bind-code`, `unbind` |
| `/v1/market/x` | `save-client`, `public-url`, `scan-start`, `scan-status`, `scan-cancel`, `disconnect`, `post`, `timeline` |

Both views carry `publicUrl`, `reach` (`public` / `private` / `loopback`) and `pinnedByEnv`, so a client
can warn about an address a provider will refuse without re-implementing the check. `public-url`
returns the same three fields plus the refreshed view; send an empty `url` to fall back to loopback.

Two routes are open at the transport level because the provider, not the person, calls them:
`POST /v1/feishu/event` and the two `GET …/oauth/callback` pages. Each is closed at the content level
by the rules above.

## Deliberate limits

- A connector never starts itself because an environment variable exists, once the plugin has been
  uninstalled. The `uninstalled` marker outranks the environment.
- A connector's secret is never returned by the API; the view only says whether one is configured.
- Nothing polls Feishu or X in the background. Feishu is push-only, and X is read on request, so a
  quiet daemon stays quiet.
- Telegram polling is the one background loop, and it exists only while the plugin is installed and a
  token is saved. An empty allowlist still polls, but answers every chat with a refusal.
- The public address has no cross-field cleverness: Feishu and X read the same origin, so an http-only
  host can satisfy Feishu and never satisfy X. That is a real limit of one machine with no TLS.

## Tests

`tests/scan-link.test.ts`, `tests/telegram-plugin.test.ts`, `tests/telegram-source.test.ts`,
`tests/telegram-source-watch.test.ts`, `tests/telegram-bot-query.test.ts`,
`tests/telegram-user-client.test.ts`, `tests/feishu.test.ts` and `tests/x-connector.test.ts` cover the
shared scan contract, the install markers, token proof before saving, public source parsing/dedupe,
deterministic monitors and alerts, bot-query receipts, account selection/refusal and the OAuth/PKCE
exchange, all against mocked clients or `fetch`. The public parser was also checked once against the
live anonymous `https://t.me/s/geminipro18` page without sending any message.

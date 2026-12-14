# WeChat Official Account bridge

VicBot can receive a paper post from WeChat through an official WeChat Official Account (公众号).
A forwarded article card, a pasted link, or `/paper save …` becomes the same durable library row,
explainable recall and optional briefing as the web, CLI and Telegram surfaces. With an explicit
opt-in, the same account also works as a general chat bot for allowlisted OpenIDs.

This is an **official callback adapter**, not a personal-WeChat hook. It does not log in as you, does
not use an unofficial protocol, and never asks for your WeChat password or session. A personal
WeChat account cannot receive a server callback; the callback belongs to an Official Account that
you register and configure with Tencent.

The bridge is transport only. It authenticates the callback, normalizes a message, calls the existing
paper intake at standard scope, and delivers a passive reply or report. It does not own a second
memory, a separate context policy, a separate task store or full trust; those stay in the library,
context bundle and durable task engine.

> **Status.** The adapter, signature/AES handling, allowlist, article reader and mock tests are in
> this build. The listener has also been exercised over loopback with a signed GET verification and
> an encrypted POST message: one record and one briefing were created, and a duplicate `MsgId`
> returned the stored reply without a second task. With `VICBOT_WECHAT_REQUIRE_SAFE=1`, a plaintext
> POST was refused before intake. General-chat framing, `/new`, `/status` and the plain-link split
> are covered by mocked callback tests. A live Official Account connection has not been
> exercised in this repository: that needs an account, a public callback on port 80/443 and Tencent's
> server configuration. Treat the setup below as the remaining operator step, not as a verified
> deployment.

> **Account reality.** Basic inbound callbacks and five-second passive replies are documented
> without a 微信认证 precondition, but Tencent's docs do not explicitly say that a personal-subject
> 公众号 may configure a server URL; test that with the official test account before registering.
> Every asynchronous outbound path is gated: 客服消息 is marked 仅认证 and restricted to verified
> enterprise subjects, while 模板消息 and 订阅通知 require a verified 服务号. A personal-subject
> 公众号 therefore has only the passive reply. That is enough to acknowledge a saved paper; the
> briefing report stays in VicBot. Async reports need a verified enterprise account, which a
> personal account cannot obtain.

## Why a separate listener

The WeChat callback is served by a **second listener**, `VICBOT_WECHAT_CALLBACK_PORT` (default
`7421`), bound to `127.0.0.1` by default. It is not mounted on the main `/v1` listener.

That separation matters. A reverse proxy in front of the main daemon would otherwise receive
requests from loopback; if it forwarded an attacker-supplied `Host: 127.0.0.1:7420`, the daemon's
loopback trust rule could treat a public request as a full-scope local device. The callback listener
serves only the callback path and has no `/v1`, UI, pairing or device routes.

The public reverse proxy must forward **only** the callback path to the callback port. Never expose
the main daemon port publicly.

## What you need

1. A WeChat Official Account. Tencent's 2026 docs split these into 公众号 (the former 订阅号 line,
   open to individuals) and 服务号 (enterprises and organizations only). Basic callback plus passive
   reply is the free path and appears usable by a personal-subject 公众号, but Tencent does not state
   that explicitly. The official test account at
   `https://mp.weixin.qq.com/debug/cgi-bin/sandbox?t=sandbox/login` is the right place to test the
   handshake and a forwarded link before registering. Asynchronous customer-service messages need a
   verified enterprise subject; 微信认证 currently costs 300 CNY per attempt, lasts one year, and
   cannot be bought by a personal-subject account. Read the current pages under
   `developers.weixin.qq.com/doc/subscription/` and `/doc/service/`; the old `/doc/offiaccount/`
   URLs are gone.
2. A public hostname reachable by Tencent, with a path for the callback (default `/wechat`).
   Tencent's server configuration accepts only `http://` on port 80 or `https://` on port 443, and
   the body format is XML only. The host must be publicly reachable; a laptop behind NAT needs a
   tunnel or relay.
3. A TLS reverse proxy or tunnel on the same machine as the callback listener. Caddy, nginx,
   Cloudflare Tunnel and Tailscale Funnel can all terminate TLS and forward to
   `127.0.0.1:7421`; the proxy must preserve the public `Host` header and forward the raw query
   string and body unchanged. Add latency well under five seconds.
4. The account's **Token**, **EncodingAESKey** and **AppID** from the Official Account console.
   The AppSecret is optional and only helps on an account that Tencent permits to call the
   customer-service API; on a personal account it does not enable asynchronous replies.

WeChat's menus and account rules change. The adapter implements the documented plaintext and safe
(AES) callback modes; it does not decide which account type you are eligible for.

## Configure

Set these before starting the daemon (or before `vic service print`, so the generated service
contains them):

| Variable | Required | Meaning |
|---|---|---|
| `VICBOT_WECHAT_TOKEN` | yes | The Token from the Official Account server configuration. |
| `VICBOT_WECHAT_PUBLIC_HOST` | yes | The public hostname Tencent calls, for example `vic.example.com`. The callback listener rejects every other Host. A port may be included. |
| `VICBOT_WECHAT_AES_KEY` | safe mode | The 43-character EncodingAESKey from the console. Without it the listener accepts plaintext mode only. |
| `VICBOT_WECHAT_APP_ID` | with AES key | The Official Account AppID, checked inside every decrypted envelope. |
| `VICBOT_WECHAT_OPENIDS` | recommended | Comma-separated OpenIDs allowed to use the inbox. Empty starts the listener in discovery mode: every sender is told their OpenID and nothing is processed. |
| `VICBOT_WECHAT_APP_SECRET` | optional | Enables customer-service messages for delayed results and final briefing reports. Only a verified enterprise-subject account may call that API; without eligibility the send fails and reports stay in VicBot. |
| `VICBOT_WECHAT_CALLBACK_HOST` | no | Default `127.0.0.1`. The proxy should reach this address. The listener refuses a non-loopback/non-private value unless `VICBOT_WECHAT_ALLOW_PUBLIC_BIND=1`. |
| `VICBOT_WECHAT_CALLBACK_PORT` | no | Default `7421`. Must differ from the main daemon port. |
| `VICBOT_WECHAT_PATH` | no | Default `/wechat`. Must match the path in the public URL. |
| `VICBOT_WECHAT_API` | no | Default `https://api.weixin.qq.com`; useful for a mock in tests. |
| `VICBOT_WECHAT_REQUIRE_SAFE` | no | Set to `1` to require an AES key/AppID and reject plaintext POSTs. The initial GET handshake still uses `signature`. |
| `VICBOT_WECHAT_ALLOW_PUBLIC_BIND` | no | Set to `1` only when the listener must bind a public interface. The default fails closed. |
| `VICBOT_WECHAT_READ_ARTICLES` | no | Set to `1` to fetch `mp.weixin.qq.com` article pages automatically. Off by default because Tencent's `robots.txt` disallows crawlers; `/read <link>` opts in for one message. |
| `VICBOT_WECHAT_CHAT` | no | Set to `1` to treat allowlisted text and link cards as ordinary conversation. Off by default: the account is a paper inbox only. Explicit `/paper` and `/read` still use paper intake. |

Example:

```sh
VICBOT_WECHAT_TOKEN='the-token-from-the-console' \
VICBOT_WECHAT_AES_KEY='<43-character-key>' \
VICBOT_WECHAT_APP_ID='wx1234567890abcdef' \
VICBOT_WECHAT_PUBLIC_HOST='vic.example.com' \
VICBOT_WECHAT_OPENIDS='oABC...' \
VICBOT_WECHAT_APP_SECRET='the-app-secret' \
VICBOT_WECHAT_CHAT=1 \
bun start
```

The console's server URL is then `https://vic.example.com/wechat`. Use the same Token and
EncodingAESKey in the console, and select the same plaintext/safe mode as your environment.

## Reverse proxy

Only the callback path goes to the callback port. A Caddy example:

```caddyfile
vic.example.com {
    handle /wechat* {
        reverse_proxy 127.0.0.1:7421
    }
    respond 404
}
```

A Cloudflare Tunnel ingress can map `vic.example.com/wechat` to
`http://127.0.0.1:7421`; other paths should not be routed to the main daemon. If the proxy is on a
different machine, change `VICBOT_WECHAT_CALLBACK_HOST` to a private address and firewall the
callback port to that proxy only. Do not bind it to a public interface.

## Allowlist your OpenID

Start VicBot, then send any message to the Official Account from WeChat. The reply includes the
sender's OpenID. Add it to `VICBOT_WECHAT_OPENIDS` and restart. Until an OpenID is allowlisted, the
listener answers with the id and processes nothing.

The OpenID is scoped to the Official Account; it is not a WeChat username and cannot be used to
message the person outside the account's rules.

## What you can send

- **Forward an article card.** WeChat's `link` message supplies a title, description and URL. By
  default the full title, description, commentary and `#tags` are parsed without fetching the page:
  a paper link in the forwarded text is saved and briefed, and an article with no such link is
  saved with structured metadata and available evidence. Canonical article identity ignores
  `chksm`, `scene` and share parameters, and a later read upgrades the existing card row instead of
  creating a duplicate. Set
  `VICBOT_WECHAT_READ_ARTICLES=1` to fetch article pages automatically, or use `/read` for one
  message. When a page is read, a DOI, arXiv id, `msg_source_url` or publisher link inside it becomes
  the paper, and numbered exact excerpts are saved as evidence. If no paper is identified, VicBot
  searches title/keywords/topics only when the caller has catalog scope; uncertain candidates remain
  visible in Library. A separate task extracts the research question, conclusions, methods, data,
  findings, limitations and gaps, with each claim checked against saved evidence ids. Explicit paper
  intake resolves DOI/arXiv metadata from public catalogs even though the WeChat sender is standard
  scope, but that does not grant provider access for speculative article recovery.
- **`/read <article link>`.** Fetches one `mp.weixin.qq.com` article, extracts structured article and
  paper metadata and evidence, searches for a missing paper when allowed, and starts article
  understanding. It is the explicit opt-in for the page read; `/paper save` never fetches.
- **Send a text with a paper link.** A DOI, arXiv id/URL or ordinary publisher URL works exactly
  like the Paper inbox.
- **`/paper save <link>`.** Saves and recalls without starting a briefing.
- **`/status`.** Shows the active conversation's state, or a host-wide summary when there is no
  active conversation.
- **`/new <message>`.** With `VICBOT_WECHAT_CHAT=1`, starts a separate conversation instead of
  continuing the current one.
- **Anything else.** In paper-inbox mode this gets a short help reply. In chat mode it is framed
  like the web composer: a follow-up becomes a note on the current conversation, an unrelated
  message starts a new task, and a plain URL or forwarded link card is conversation input, not an
  implicit paper save.

Chat mode is a deliberate widening of what the callback can do. It is still standard scope and
cannot pair devices, grant full trust or answer full-only card options. Turn it off when the
account should only accept papers.

Tencent's receive docs list a `link` message with `Title`, `Description`, `Url` and, when it comes
from an article, `MsgDataId`/`Idx`; they do not show a forwarding example. Test the actual WeChat
client against the test account. If forwarding does not produce a link message, use **··· → Copy
Link** in the article and send the URL as text to the account, or paste it into **Paper inbox** in
VicBot. Both reach the same intake. WeChat's share panel does not offer an installed PWA as a
destination on either iPhone or Android; there is no honest direct "share to VicBot" button inside
WeChat.

A social link alone is still refused: it does not identify a paper.

### Reading the page itself

Two things decide whether a body arrives at all, and both are properties of the page, not of VicBot:

- **The signed share link.** `mp.weixin.qq.com` serves an article to the URL that carried it, `chksm`
  included. The canonical identity above exists for dedupe and drops exactly those parameters, and the
  canonical URL is answered with a redirect to `mp/appmsgcaptcha` — a page that says
  「环境异常，完成验证后即可继续访问」 and contains no article. So a reading task fetches the link the
  person actually sent, and files the result under the canonical URL.
- **A browser identity.** The same signed link answers a non-browser user agent with the same captcha
  page. The fetch therefore introduces itself as the browser the page is written for
  (`WECHAT_PAGE_UA` in `src/article-intake.ts`), the identity `wechat-article.ts` already used.

The order is direct fetch first, headless browser second: a browser is the more suspicious client of
the two, and it is what WeChat answers with a captcha. A page that comes back as a wall is refused
rather than saved — a verification notice parsed into evidence reads like an article and cites
nothing — and the browser is asked instead. When both fail, the task settles `blocked` with one
sentence naming both causes and what to do next (paste the text, or retry later).

## Replies and reports

The callback returns a passive text reply inside WeChat's five-second window when processing is
quick. Tencent waits five seconds, then disconnects and retries up to three times; the `MsgId`
dedupe makes those retries return the stored reply instead of starting another task. If a slow
article fetch or briefing start passes the budget, the bridge acknowledges immediately and, when
AppSecret is configured and the account is eligible, uses the customer-service API for the later
result. Otherwise the record and briefing are in VicBot's web UI.

Final reports for conversations started from WeChat are sent back to the same OpenID through the
customer-service API. That API allows five messages per user message within 48 hours, and a long
report is split into several messages, so a report can use most of the window. It is marked 仅认证
and restricted to verified enterprise subjects: a personal-subject 公众号 has no documented
asynchronous channel at all. On such an account, expect the immediate passive reply and read the
report in VicBot. Template messages and subscription notifications are not general reply channels;
this bridge does not use them. The root task records its originating OpenID, so report forwarding
can still find the destination after a daemon restart. The OpenID's currently active conversation
is in memory: a message after a restart may start a new conversation, while an already-running
report still goes to the right OpenID. Without AppSecret, reports remain in VicBot as before.

## Security and privacy

| Rule | Why |
|---|---|
| Separate opt-in listener | A public proxy must never turn the main daemon into a full-scope local actor. |
| Exact public Host check | The callback answers only the configured host and port, normalized only for default HTTP/HTTPS ports. |
| Fresh timestamp | A signed request outside a ±300-second window is refused, so a captured callback cannot be replayed indefinitely. |
| Official signature | Plaintext requests need `signature`; safe-mode requests need `msg_signature` over the encrypted payload. |
| AES EncodingAESKey | Safe-mode payloads are decrypted and the inner AppID is checked; replies are encrypted again. `VICBOT_WECHAT_REQUIRE_SAFE=1` rejects plaintext POSTs. |
| DTD/entity rejection | WeChat XML is flat; a declaration or entity is rejected before fields are read. |
| OpenID allowlist | A public account can be followed by anyone. Unknown senders get their id, not a task. |
| Standard scope | The bridge can save, recall and start a standard briefing; it cannot pair devices, grant full trust or answer full-only card options. |
| Chat is opt-in | Without `VICBOT_WECHAT_CHAT=1`, arbitrary text cannot create model work and receives help. Explicit `/paper` and `/read` remain available. |
| Bounded article fetch | Article pages are not fetched unless `VICBOT_WECHAT_READ_ARTICLES=1` or `/read` asks. Only `mp.weixin.qq.com` is fetched; redirects that leave that host are refused; the body is capped. |
| Message-id dedupe | WeChat retries; the same `MsgId` returns the stored reply instead of starting a second task. |
| Size caps | The callback body is capped at 1,000,000 UTF-8 bytes and replies are clipped under the customer-service byte limit. |
| Untrusted page text | Article text is page text, not the person's note, and the briefing contract says not to treat it as verified fact. |
| Evidence-backed understanding | Every research question, conclusion, method, data description, finding and limitation cites saved evidence ids; missing facts remain gaps. The reader executes no page scripts. |

The article URL is sent to Tencent only when the daemon reads the page; the paper link and briefing
stay local. WeChat is a third party: every message and reply passes through Tencent's servers and is
subject to its retention rules. Do not use this bridge for material you would not trust Tencent to
see.

## Limits

- No unofficial personal-WeChat protocol, hook, injected client or password login. For the separate
  Tencent ClawBot / iLink QR session, see [clawbot.md](clawbot.md).
- No WeCom path in this adapter. WeCom's self-built app and 微信客服 APIs need an enterprise and
  their own callback/credential setup; they are a separate adapter, not a personal substitute.
- No card answering, attachments, voice notes, images or group messages. General text chat is opt-in
  with `VICBOT_WECHAT_CHAT=1`; without it the bridge is a paper inbox. WeChat voice messages are not
  transcribed (Telegram voice notes and the web composer are).
- Article reading is opt-in and best-effort. `mp.weixin.qq.com/robots.txt` disallows crawlers and
  Tencent's acceptable-use policy bans automated collection; VicBot does not fetch a page unless
  `VICBOT_WECHAT_READ_ARTICLES=1` or `/read` asks. A page that is JavaScript-rendered, paywalled,
  region-blocked or otherwise not in the returned HTML may yield no paper link; the article is still
  saved honestly. A paper found only by title/topic similarity is never auto-selected unless the
  title match is strong and no competing candidate is equally strong; otherwise the candidates
  stay visible for the person to choose in Library. An article byline is not treated as a paper
  author.
- The `MsgId` reply is stored in SQLite before the reply returns. A crash after work starts but
  before that store can duplicate one briefing on a WeChat retry; the record dedupe still applies.
- Passive replies have a five-second budget; delayed results and reports need AppSecret, a verified
  enterprise subject and the account's customer-service permission. A personal-subject 公众号
  cannot get that permission, so its report stays in VicBot.
- The callback URL must use port 80 or 443 and XML bodies. Tencent retries a slow callback three
  times; the bridge answers within the window or explicitly acknowledges.
- The listener is mock- and loopback-tested, not live-tested against Tencent in this repository.
- A forwarded article arriving as a `link` message is documented by its fields but not shown as a
  forwarding example; verify it with the target client. Copying the link and sending it as text is
  the fallback that always works.
- Official Account registration, verification, callback eligibility, domain/ICP rules, the 300 CNY
  verification fee and message API permissions are Tencent's to decide and can change. The daemon
  does not bypass them.

## Files and tests

- `src/wechat-config.ts` — environment, validation, secret redaction.
- `src/wechat.ts` — signatures, AES envelope, flat XML, callback listener, passive replies,
  customer-service sender, report forwarding.
- `src/wechat-article.ts` — restricted `mp.weixin.qq.com` fetch and paper-link extraction.
- `src/wechat-intake.ts` — article-aware paper intake shared with the API and Telegram.
- `tests/wechat.test.ts` — signature/AES round trips, safe-mode callback, allowlist, dedupe,
  article link/no-link behavior, opt-in chat framing and `/new`, the plain-link split, redirect
  refusal, splitting and the mocked customer-service API.
- `scripts/wechat-paper-probe.ts` — a local probe that posts signed `/paper` messages through the
  real callback handler against a fresh temporary home and an in-memory store. It never contacts
  WeChat, fetches nothing and runs no model.

On macOS, `bun scripts/wechat-paper-probe.ts` passed: a signed `/paper` created exactly one library
record and started a briefing; a second related paper recalled the first record by name; reposting
the first said **Already saved**, kept two records and started no third briefing. The second
briefing's stored first-run context carried `paper`, `library-recall` and `memory-recall` blocks, with
the recall quoting the first record exactly, and its start job was still pending. Each post wrote one
`paper.intake` ledger row. Then a local worker running the **null** harness settled the briefing
`done` with the judge review check passing — that only proves the durable task and review plumbing,
not that a briefing is useful research. The probe did not exercise Tencent's servers, a customer
service reply, article fetching, or a real harness.

See also [papers.md](papers.md) for the record, recall and briefing contract, and
[telegram.md](telegram.md) for the outbound-only chat bridge that remains available.

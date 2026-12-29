# Telegram bridge

The daemon can serve one Telegram bot, so a phone gets VicBot without installing anything. The bridge
uses outbound long polling: no webhook, no public URL, no inbound port beyond the daemon's own
loopback (or private-network) listener.

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Message the new bot once. It replies with the chat id (it refuses chats that are not allowlisted).
3. Start the daemon with the token and that id:

```sh
VICBOT_TELEGRAM_TOKEN=123456:ABC... VICBOT_TELEGRAM_CHATS=123456789 bun start
```

`VICBOT_TELEGRAM_CHATS` is a comma-separated allowlist of numeric private-chat ids. A token without
an allowlist is a configuration error: the bridge does not start.

For a service, export the same variables before `vic service print`; the generated unit/plist/task
bakes them in. The file then contains the bot token — keep it readable only by you (`chmod 600`).

## What works

- A message is framed exactly like the web composer: a follow-up continues the conversation, an
  unrelated message starts one, "thanks" is noted without a run.
- The chat gets an acknowledgement with the task id, then the root task's final report. Child parts
  stay in the record, as on the web.
- Cards are forwarded with their options. An option id/label answers without replying. Free text
  answers a card only when you reply to that card's message (so an unrelated message is not mistaken
  for an answer). Question and approval cards accept text this way.
- `/paper <post>` saves a paper from a forwarded post, recalls related saved records and memory notes,
  and starts a briefing whose report comes back to the chat. Reply `/paper` to a forwarded message to
  use its text; `/paper save <post>` skips the briefing. A Telegram chat is standard scope, so a DOI
  or arXiv identifier is saved without a catalog metadata lookup; a publisher URL saves directly.
- `/status` summarises running work from the store, `/id` prints the chat id, `/help` lists commands.
- Paste a **share on its own** — a WeChat official-account article, an X post or a Xiaohongshu
  note — and it is filed in the library instead of starting a conversation: the reply says `Saved:`
  with the link and no task is created. Only the link is saved for an article or X post; a
  Xiaohongshu note is saved with its shared text and canonical link, and its page is not read unless
  `VICBOT_XHS_READ_SHARES=1` is set. With that opt-in, the bot sends a receipt first and then the
  structured read result; a login wall or failure keeps the bookmark and says the page was not read.
  An app share with a title is filed too; a message with the person's own request stays conversation.
  Sending the same link again merges into the existing row, and the reply says so. For an X post or a
  Xiaohongshu note the row's origin detail names this chat; a WeChat article row keeps the article
  intake's own label and the arrival is recorded as `share.intake` in the ledger, with the chat id and
  whether the row was new. See [xiaohongshu.md](xiaohongshu.md).
- Send a **PDF or UTF-8 text document** (Markdown, text, CSV or JSON) with an optional caption. It goes
  through the same local attachment store and intake path as the web composer, is claimed by the task,
  and appears in the conversation's files. Without a caption the prompt is “Summarize the attached
  file.” Files larger than the existing 20 MiB PDF or 2 MiB text limit, unsupported types and unusable
  Telegram file paths are refused before the task is created. A file whose text cannot be extracted is
  rejected; an empty or scanned file is attached with a visible warning.
- Send a **voice note**. VicBot downloads it from Telegram, sends it to the configured
  OpenAI-compatible transcription endpoint, replies `Heard: …`, and then frames the recognized text
  as the message body. Spoken commands work, and the transcript is not stored separately from the
  resulting message. Voice needs `VICBOT_ASR_URL` (or `OPENAI_API_KEY`) and a configured
  transcription model; see [voice.md](voice.md).
- Watch reports opted into Telegram delivery are sent to every allowlisted private chat, including
  done, blocked and failed runs. Once a watch has two completed runs and at least one cited source,
  the message also carries its bounded source-memory summary. Delivery is queued durably and retried; see
  [watches.md](watches.md#delivery-to-telegram) and [watches.md](watches.md#source-memory).
- Long answers are split under Telegram's 4096-character limit.

## Public channel sources

The Telegram plugin page and an allowlisted chat can track **public** channel previews without a
bot token, a user account or a session. A source is the anonymous page `https://t.me/s/<channel>`;
the plugin fetches only `t.me`, refuses redirects, caps the body at 2 MiB and parses posts, items,
prices and the post's own `<time>`. A public group works only when Telegram serves the same anonymous
preview for it; a private group or a channel that hides its preview can instead be selected from your
own authorised account (C below). Invite links are not read as public sources.

Plugin page: **Settings → Plugin marketplace → Telegram → Public sources**. Paste a channel link and
press Save. The page lists each source, its latest items and prices, the post time, the previous
prices (history), and buttons to refresh or remove it.

**Scope:** public-channel sources, their price history, public monitors and public comparisons are
available to paired devices and to the allowlisted Bot chat. Personal-account sources (C) and every
derived row — items, histories, alerts, monitor runs, comparisons — are **full-scope device only**.
The Bot chat never lists, shows, reads, monitors, removes or compares a personal source. Personal
monitors are forced to delivery `none` and are never fanned out to the allowlist.

Chat commands (allowlisted private chat only):

```
/source add https://t.me/s/example_channel
/source list
/source find <item name>
/source show <id>
/source refresh [id]
/source remove <id>
/source watch <id> [daily|weekly] [HH:MM] [drop=5]
/source watches
/source threshold <watch-id> <percent>
/source unwatch <watch-id>
/source compare <item name>
```

`/source add` reads the page once immediately. `/source refresh` stores only posts this host has not
seen, so repeating it is safe: a post is identified by `(source, post id)`. Each new distinct price
for an item becomes one history row; a repeat of the same price is not another observation. The
source time is the channel post's own time; the fetch time is stored separately. If the page has no
parseable `<time>`, the UI says `unknown` rather than inventing one.

**A post is an announcement, not live inventory.** Each post is labelled `stock claim`, `promotion`
or `announcement` by its wording. A stock claim is still a claim in a public post; the plugin never
shows it as a verified live quantity. Confirm availability with the seller before buying. The sample
store `@geminiprosub_bot` publishes its public notices at `https://t.me/s/geminipro18`; a post such as
`Gemini Plus 12 Months 1.48 USD` with `?start=item_386` is stored with that post's id, time and price,
and a later `1.34 USD` post adds a second history point instead of overwriting the first. The
`?start=…` link also records `@geminiprosub_bot` against that channel, so a later ordinary message
such as `@geminiprosub_bot 现在多少钱` can continue with the channel whose announcement linked the bot.
The association is evidence of the link in the post, not proof that the bot owns the store or that a
stock claim is true.

The person does not need to remember the commands in the table. An ordinary request such as
“现在 telegram 频道里有哪些商品” is resolved through the plugin capability catalogue; the worker (or
the host-side read-only pre-read) lists the item name, price with currency, the post's own announcement
time and the post URL. `vic plugins list`, `vic plugins resolve "<the person's words>"` and
`vic plugins run telegram sources` expose the same path to a terminal or to an executor that can run a
command. If no source is configured, VicBot asks for the public channel link; if several sources name
the same item, it asks which merchant instead of merging them. See
[plugin-capabilities.md](plugin-capabilities.md).

### Deterministic monitors, alerts and comparison

`/source watch <id>` creates a **source monitor**, not a model research task. The daemon timer wakes it
at the chosen local time; it refreshes the source (public preview or the selected account source),
persists posts/prices, and evaluates a numeric drop threshold against the previous distinct
observation. The run record stores the result and any error. Ordinary research watches are unchanged
and still use the existing model runner.

- The default threshold is 5%; `/source threshold <watch-id> 8` changes it. A threshold must be
  between 1% and 90%.
- An alert is written once per `(monitor, item, currency, new price)`; a repeat run at the same price
  does not alert again. A later, lower price can alert again. Alerts are queued per allowlisted private
  chat through a durable outbox with retries, so an outage does not lose the alert.
- A failed refresh is recorded as a failed run; the next attempt uses an exponential, capped retry and
  the monitor remains armed. A successful run clears the error and returns to the configured cadence.
- A monitor created after a historical drop does not alert on that old drop. A known post time earlier
  than the monitor is skipped; with no usable post time, prices imported in the same fetch batch and
  lower/equal post ids are treated as historical. This prevents a first full-page import from alerting
  on old Apple Pay/history prices while still allowing a genuinely newer post to alert against an
  existing baseline. The first price seen after the monitor exists is its baseline.
- `/source watches` lists monitors and `/source unwatch <id>` removes one with its run/alert history.
  Pause/resume, threshold changes and removal are available on the plugin page and through the API.

**Cross-source comparison** is deliberately conservative. `compareTelegramItems` groups latest
observations by **normalised item label + currency** only. A merchant product code such as `item_386`
is merchant-scoped: the same code at a different merchant does not prove the same product, and
different codes at the same merchant do not prove different products. Codes are displayed but never
used as the equality key. Currencies are never converted; a label present in more than one currency is
reported as `mixedCurrencyKeys` and left as separate groups. The label is only as precise as the
channel text, so a match is a candidate, not a guarantee of the same specification.

## Bot-to-bot product queries (A)

Telegram only delivers messages between two bots when **both** have enabled bot-to-bot communication
in @BotFather ([official note](https://core.telegram.org/bots/features#bot-to-bot-communication)).
VicBot therefore ships this as an explicit, off-by-default query, not a background crawler.

1. Enable bot-to-bot communication for both bots in @BotFather.
2. List the only targets VicBot may talk to:

```sh
VICBOT_TELEGRAM_BOT_TARGETS=geminiprosub_bot bun start
```

3. In an allowlisted private chat:

```
/askbot @geminiprosub_bot What is the current price of Gemini Plus 12 Months?
```

Safety rules:

- A target must be in the allowlist; an empty allowlist disables the feature. Numeric ids and
  arbitrary links are not targets.
- One query per target may be waiting, with a 5-second cooldown and a 20-second timeout. There is no
  automatic retry, follow-up or recursive query, so two bots cannot loop by answering each other.
- The bridge's single long poll resolves the reply. This feature never calls `getUpdates` and never
  starts a second listener.
- A message whose sender is a bot is resolved as data or dropped **before** the chat allowlist,
  command routing, intake and cards. Its text is never executed, even when it looks like `/source`,
  `/paper` or an approval. It cannot act as the owner.
- The question and reply are bounded; the reply is shown with a `data only` warning. It is not a
  verified live inventory either: use it as a claim and confirm the final price and stock.
- `Sent to @target` is shown only after the Bot API accepted the outgoing call. A rejected or timed-out
  send says `was not sent`; it never claims delivery. A late reply after the timeout is dropped, not
  matched to a new query.

## Your own Telegram account (C)

This path uses Telegram's official MTProto API through the maintained `telegram` (GramJS) client and is
usable without an injection point:

1. Create an application at [my.telegram.org](https://my.telegram.org) and enter its `api_id` and
   `api_hash` on the plugin page. They are sealed in `$VICBOT_HOME/telegram/account.json`; the hash is
   never returned by the API and never appears in a log or a chat.
2. Press **Authorize a new session with the official Telegram QR**. VicBot connects to Telegram's
   official API and shows a `tg://login?token=...` QR.
3. Scan it with the official Telegram app (Settings → Devices → Scan QR). This creates a **new**
   session for VicBot. It does not read an existing Telegram Desktop/Web login, `tdata`, a session
   string, a phone number or a login code.
4. If the account has two-step verification, enter the password only in the local plugin form. It is
   passed once to the client, kept in memory, and never stored, logged or sent through a Telegram chat.
5. Press **List my channels and groups** and select one source. Only the dialogs in the account's
   own chat list are listed; only a selected dialog is read. **Read** refreshes that source through the
   same posts/items/prices tables. **Disconnect** tries to revoke the session on Telegram, deletes the
   sealed local session and removes all selected user sources.

Changing the application credentials or switching accounts requires disconnecting first; disconnect
removes the selected sources and their monitors so stale ids cannot be reused. The account path does
not use the bot token, does not read `tdata`, and does not import an existing session. It is a separate official MTProto user connection, not a second Bot API `getUpdates` poll;
the bot bridge keeps its single long poll. Account status, dialogs, selected sources and all derived
prices/alerts are exposed only through full-scope API devices and the plugin page. The MTProto
library is loaded only when the account path is used. The session is a real
credential on this host: protect `$VICBOT_HOME/telegram/` like a password. A dedicated account or a
carefully scoped secondary account is preferable.

The offline integration tests cover credential validation/sealing, no-session refusal, selection
persistence and disconnect cleanup; a real QR scan and real account read require the owner's
authorisation and are not run in CI.

## Daemon proxy and egress

The daemon calls `applyOutboundProxy()` before starting the Telegram bridge, so Bun's fetch layer for
public channel previews honours `HTTPS_PROXY`/`HTTP_PROXY` and the `NO_PROXY` list (`127.0.0.1`,
`localhost`, `::1` stay direct). The source reader uses the same global `fetch`; it does not open a
parallel direct socket. If a proxy is required, set it through the environment or
`$VICBOT_HOME/proxy` as described in [outbound behaviour](connectors.md).

**Known proxy case: the proxy works for other sites but `t.me` fails.** The current proxy configuration
can reach the network without being able to fetch the anonymous channel preview. A safe repair is to
keep every existing `VICBOT_NO_PROXY`/`NO_PROXY` entry and append only `t.me`:

```sh
# Inspect the current value first; do not print or overwrite secrets.
printf '%s
' "$VICBOT_NO_PROXY"
# Then set the same list plus t.me, preserving everything that was already there.
export VICBOT_NO_PROXY="${VICBOT_NO_PROXY:+$VICBOT_NO_PROXY,}t.me"
```

Restart the daemon once so `applyOutboundProxy()` rebuilds `NO_PROXY`. This is an egress repair, not a
silent bypass: the request still goes through the configured proxy path and the daemon records the
normal error if it cannot read the page. The observed repair in the acceptance environment was
`VICBOT_NO_PROXY=<existing entries>,t.me`: the next read returned 20 posts, and the following refresh
skipped the same 20 posts as already seen.

`api.telegram.org` and `t.me` are **different domains**. Exempting `api.telegram.org` does not exempt
`t.me`, and the account path does not use this HTTP proxy: official MTProto uses Telegram's own TCP
connection and a host that blocks direct Telegram TCP must allow that egress separately.

## Security and privacy

| Rule | Why |
|---|---|
| Private chats only | In a group, any member would act as the owner. |
| Numeric chat allowlist | A bot username is discoverable; the allowlist is the authorisation. |
| Standard scope | The bridge cannot pair devices or grant full trust. It may answer a task approval, including the operate confirmation; system cards that load plugins or update the host still need a full-scope device. |
| Watch delivery uses the allowlist | A watch names a destination mode, never a chat id; reports go only to positive private-chat ids from `VICBOT_TELEGRAM_CHATS`. |
| Token only in the environment | It is never written to the database, thread, logs or API responses; delivery errors are redacted. |
| Long polling | No webhook URL, no public listener, no TLS certificate to manage. |
| Offset persisted | `$VICBOT_HOME/telegram-offset.json` prevents replaying old messages after a restart. |
| Bounded document download | Bot API calls and file downloads use only the configured origin and refuse redirects; returned paths may not escape it, and bytes are capped before the existing attachment store sees them. |
| Bounded voice download | A voice note is capped by the transcription byte limit and the same origin/path checks. The provider sees the audio; VicBot keeps no recording. |
| No token in errors | Download and Bot API failures pass through the same token redaction as messages; file contents and URLs are not logged. |
| Public sources fetch only `t.me` | The host is fixed, redirects are refused, the body is capped, and only the anonymous preview is read. No cookies, bot token or account session are attached. |
| Bot replies are data | A bot sender never reaches command routing, intake or cards; only an explicitly queried, allowlisted target can resolve a pending query. |
| User-account reading is consent-gated | It uses a new official MTProto session after QR authorisation, reads only an explicitly selected dialog, and never reads an existing login, `tdata` or session file. |
| The account session is local and revocable | The session is sealed under the connector key; the API returns only account metadata, never the session, api hash or 2FA password. Disconnect revokes and deletes it. |
| Source monitors are mechanical | Their firing runs a deterministic refresh and numeric threshold check, not a model task; run history is structured and alerts are deduplicated. |
| Personal sources are full-scope only | The API redacts personal sources and monitors for standard/notify devices; Bot chat sees public channels only, and personal alerts never go to the allowlisted chats. |

Telegram is a third party: every message, report and card sent through it goes to Telegram's servers.
VicBot's own record stays local. Do not bridge a chat you would not trust Telegram to read.

## Limits in this version

- Watch delivery is opt-in per watch and only to allowlisted private chats. There is no per-watch
  chat picker, and delivery is at-least-once: a crash in the narrow window after Telegram accepts a
  message but before the outbox row is marked sent can duplicate that one report.
- Public sources read the anonymous HTML preview, not a real-time stock feed. A channel can edit or
  delete a post after it was fetched; the stored copy keeps the fetched text and timestamp and does
  not silently change. Price extraction is best-effort and needs a currency marker and a label.
- Bot-to-bot queries require both bots to enable bot-to-bot communication and the target to be
  allowlisted. The real API path is exercised against a mock in tests; a live two-bot smoke test still
  needs owner-provided bots.
- Reading your own account needs an api_id/api_hash from my.telegram.org, a QR scan with the official
  app, and a selected dialog. It is a real MTProto session on this host; a dedicated account is safer.
  The first 200 dialogs are listed and the latest 80 messages per read are bounded (the client helper caps at 200). No `tdata`,
  existing-session import or phone/code-in-chat flow is offered. The real QR scan and account read are
  owner-authorised acceptance steps, not run by CI.
- Public source reads use the daemon's global `fetch` path, so Bun applies the configured
  `HTTPS_PROXY`/`NO_PROXY`. The offline test pins that path but does not stand up a TLS proxy; a live
  proxy/TLS smoke test remains an environment check. MTProto account reads use Telegram TCP directly.
- PDF and UTF-8 text documents in, plus voice notes when speech-to-text is configured. Photos, audio
  files, video, animations, stickers and outbound evidence files are not supported; they are refused
  with a short message rather than ignored. No OCR engine runs, so a scanned PDF may attach with no text.
  A document must fit the existing file-store limits and the bounded download; this does not add a
  separate Telegram quota. `/paper` still needs the paper link in the message text (or in the message
  it replies to); it does not read link previews or a document's contents.
- A share is filed only when the message is the link on its own. A forwarded note that also carries a
  title line or a comment is treated as conversation, because those words are yours and Telegram does
  not say which part the app wrote.
- The bridge is tested against a mocked Bot API, not a live bot token; real delivery, rate limits,
  large-document downloads and restart replay still need a smoke test.
- No live progress cards, typing indicator, or evidence-file upload; reports link back to the web UI.
- One bot per daemon. Running two daemons with the same token makes Telegram return a 409 conflict to
  one of them.
- Updates are handled one at a time. A slow harness run does not block the poll, but a slow Telegram
  API call does.
- Unknown chats are told the chat id so the owner can allowlist them. This reply reveals that the bot
  exists, nothing else.

## 中文操作说明

**B：公开频道信息源（已可用）**

1. 打开「设置 → 插件市场 → Telegram」，安装插件后找到「公开信息源」。
2. 粘贴公开频道链接，例如 `https://t.me/s/geminipro18`，保存；插件会立即读取匿名预览页。
3. 列表会显示每条商品的名称、最新价格、价格历史、商品入口 `?start=item_386` 和帖子自身时间；
   可用「刷新」重新读取，只会新增没见过的帖子，不会重复记录同一价格。
4. 在已授权的私聊里也可以使用：`/source add <链接>`、`/source list`、`/source find <商品名>`、`/source show <id>`、
   `/source refresh [id]`、`/source remove <id>`。个人账号来源不在 Bot 聊天中列出或读取，只能在 full 设备插件页操作。
5. `/source watch <id> daily 09:00 drop=5` 会创建**确定性来源监控**：到期直接刷新并写入结构化历史，
   按降价阈值提醒；不调用模型猜价格。`/source watches`、`/source threshold <id> <百分比>`、
   `/source unwatch <id>` 可管理。普通研究型 watch 仍保持不变。

**公告与实时库存的区别**：频道帖子是公告或补货声明，**不是实时库存**。每条帖子会标为「库存声明」、
「促销/上新」或「公告」；价格和来源时间来自帖子原文。购买前请向卖家确认库存和最终价格。

**自然语言与来源关联**：普通聊天（Web、微信、Telegram）里直接问「现在 telegram 频道里有哪些商品」
即可，不需要记 `/source` 命令。执行器会先查已配置来源：只有一个来源或可汇总来源时直接读取，
多个来源指向同一商品时只问你要哪一个，没有来源时请你发公开频道链接。帖子里的
`https://t.me/<bot>?start=...` 或 `@…_bot` 会作为**公告中的 bot 链接**记录到该频道；之后你说
`@geminiprosub_bot` 时，可以接续到公告链接它的频道。这个关联只说明帖子链接了该 bot，不代表 bot
拥有频道或库存声明为真。实现与边界见 [plugin-capabilities.md](plugin-capabilities.md)。

**A：主动查询指定 Bot（已实现，默认关闭）**

双方都需要在 @BotFather 开启 bot-to-bot communication；然后设置
`VICBOT_TELEGRAM_BOT_TARGETS=geminiprosub_bot`，在私聊发送：

```
/askbot @geminiprosub_bot Gemini Plus 12 Months 现在多少钱？
```

目标必须在白名单内；同一目标同时只允许一个查询，有冷却与超时，不会自动追问或递归。目标 Bot 的
回复只显示为「外部数据」，不会进入命令、任务、卡片或授权流程，不能以操作者身份行动。

**权限范围**：公开频道来源、公开价格历史和公开监控可供 paired 设备与 Bot 私聊使用；个人账号、
个人来源、个人价格/告警/监控/比价数据只供 **full 设备**使用。Bot 聊天不能列出、读取、监控、移除或比较个人来源，
个人监控固定不向 Bot 聊天投递。

**C：读取自己账号已订阅的信息源（已接入官方 MTProto）**

1. 在 my.telegram.org 创建应用，把 `api_id` / `api_hash` 填到插件页；它们在本机加密保存，不通过聊天发送。
2. 点「用官方 Telegram 扫码授权新会话」，用官方 App 扫描二维码。这是新会话，不读取已有登录、`tdata` 或会话文件。
3. 如账号开启两步验证，只在本地插件页输入密码；密码只用一次，不保存、不写日志、不发聊天。
4. 点「列出我已订阅的频道/群组」，明确选择一个来源；之后「读取」只读该来源，写入与公开源相同的帖子/价格/历史表。
5. 「断开账号」会尝试在 Telegram 注销会话，并删除本地会话和已选来源。

**比价**：只有 full 设备会用个人来源参与比较；Bot 聊天的 `/source compare` 只比较公开频道。比较只按
规范化商品名 + 币种；`item_386` 这类商品编号由商家签发，不同商家的相同编号不作等价依据；不同币种不换算、不合并。

**代理失败**：如果代理能访问其它站点但不能读取 `t.me`，保留现有 `VICBOT_NO_PROXY` 全部条目并追加
`,t.me`，重启 daemon 让 `applyOutboundProxy()` 重新生成 `NO_PROXY`；这是修复出网，不是静默绕过代理。
`api.telegram.org` 与 `t.me` 是不同域名，前者豁免不代表后者可用；MTProto 走 Telegram TCP 直连，不经该 HTTP 代理。

## Other chat platforms

**WeChat has an official adapter; QQ does not.** The WeChat Official Account bridge is opt-in and
separate from Telegram: it uses an official callback listener, verifies Tencent's signature and AES
envelope, and serves only allowlisted OpenIDs. It does not use a personal-WeChat protocol, hook or
account session. See [wechat.md](wechat.md) for its setup and limits.

For WeChat Customer Service, see [wecom-kf.md](wecom-kf.md).

**QQ** has no bridge here. Its official bot platform needs an app id/secret and a public webhook
endpoint; sandbox and production access are gated.

The WeChat callback needs a public endpoint on port 80 or 443, or a relay/tunnel, so it does not have
Telegram's no-public-listener property. A personal-subject 公众号 also gets only the five-second
passive reply; asynchronous reports need a verified enterprise account. Telegram (and the browser
PWA) remain the simplest remote clients; the WeChat adapter is for people who already use an
Official Account.

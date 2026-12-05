# WeChat ClawBot bridge

VicBot can connect to a personal WeChat account through Tencent's ClawBot / iLink bot API. The
bridge is outbound-only: VicBot calls Tencent's iLink servers, long-polls for messages, and sends
replies back through the same API. There is no public callback, domain, TLS certificate, trusted IP
or inbound port.

This is different from the Official Account bridge and the WeCom customer-service bridge. ClawBot
binds to a WeChat bot session with a QR code; it does not use a WeChat password, hook, injected
client or unofficial account protocol.

## Setup

1. On the machine running the VicBot daemon, run:

   ```sh
   vic clawbot login
   ```

2. Scan the printed QR code with the WeChat account that should own the bot, then confirm the login
   in WeChat.
3. The daemon watches `$VICBOT_HOME/weixin-bot.json` and starts the bridge automatically, without a
   restart. The login owner is added to the local allowlist when the API returns that id.
4. Open the bot in WeChat and send `/id`. If the owner id was not auto-detected, run:

   ```sh
   vic clawbot allow <user id>
   ```

`vic clawbot status` prints the account id, owner id and allowlist size without printing the token.
`vic clawbot logout` removes the local session; the daemon stops polling within a few seconds.

The login QR and token are stored under `$VICBOT_HOME`:

```text
weixin-bot.json          # token, base URL, owner and local allowlist; mode 0600
weixin-bot-cursor.json   # opaque long-poll cursor; mode 0600
weixin-bot-qr.png        # most recently rendered login QR
```

## Configuration

Usually none of these are required after QR login:

| Variable | Default | Meaning |
|---|---|---|
| `VICBOT_WEIXIN_BOT_TOKEN` | session token | Override the token from the QR session. |
| `VICBOT_WEIXIN_BOT_BASE_URL` | returned by login | Override the message API base URL. Must be HTTPS, or HTTP on loopback for tests. |
| `VICBOT_WEIXIN_BOT_API` | `https://ilinkai.weixin.qq.com` | QR-login API base. |
| `VICBOT_WEIXIN_BOT_CHANNEL` | `2.4.10` | iLink channel version sent in the client header and `base_info.channel_version`. |
| `VICBOT_WEIXIN_BOT_USERS` | empty | Comma-separated user ids allowed to use VicBot. The QR owner is added automatically. |
| `VICBOT_WEIXIN_BOT_OPEN` | `0` | Set to `1` to allow every sender at standard scope. Off by default. |
| `VICBOT_WEIXIN_BOT_CHAT` | `1` | Treat allowlisted messages as ordinary conversation. Set to `0` for paper-inbox-only mode. |
| `VICBOT_WEIXIN_BOT_READ_ARTICLES` | `0` | Automatically fetch forwarded `mp.weixin.qq.com` pages. `/read <link>` opts in for one message. |

The service generator carries these variables into a generated service definition. The QR session
itself lives under `VICBOT_HOME`, so it survives daemon restarts without putting a token in a unit
file.

## What works

- Allowlisted text enters the same `intake` path as the web composer and Telegram: follow-ups
  continue the active conversation, unrelated messages start a conversation, and `/new` starts
  fresh.
- `/help`, `/id`, `/status`, `/paper [save] <link>` and `/read <link>` work like the other chat
  bridges. The paper inbox reuses the same library rows, recall and briefing task.
- Final reports are forwarded to the WeChat conversation that started the task. Open question and
  approval cards are forwarded as text; reply with the answer, `确认` or `取消`.
- The long-poll cursor is persisted, and message ids are deduplicated in the existing idempotency
  table. A daemon restart does not replay old replies.
- Group messages are refused. A group has multiple people who could act as the owner; the bridge is
  private-chat only.

## Security

| Rule | Why |
|---|---|
| Outbound long polling only | There is no public listener or callback verification to misconfigure. |
| Local QR session at mode `0600` | The bot token is a credential; it is never logged or returned by the status command. |
| Explicit sender allowlist | A bot can be discovered; only listed user ids are served unless `VICBOT_WEIXIN_BOT_OPEN=1`. |
| Standard scope only | A ClawBot sender cannot pair devices or grant full trust. |
| Cursor + message deduplication | A retry or restart cannot turn one message into repeated tasks or replies. |
| Tool-token redaction | API and network errors pass through a redactor before reaching the daemon log. |

WeChat ClawBot and Tencent's iLink servers are third parties: message text, replies and cards that
pass through the bridge are visible to Tencent. VicBot's own record stays local.

## Limits in this version

- Text, links and voice-to-text already supplied by WeChat are supported. Inbound images, files and
  video are shown as placeholders; their encrypted CDN media is not downloaded yet. Outbound replies
  are text only.
- ClawBot can receive text typed or pasted in its chat. On the tested phone, WeChat's forwarding
  picker does not list ClawBot as a destination. For articles, copy the URL into the chat and use
  `/paper <link>` or `/read <link>`. A WeChat client needs to expose a forwarding destination
  before VicBot can receive or parse a forwarded card.
- Xiaohongshu does not provide a bot contact API. A Xiaohongshu note can be sent as a copied link, but
  a bot cannot appear in Xiaohongshu's share list.
- ClawBot/iLink is a new Tencent channel. The public plugin and protocol may change; this adapter is
  built from the documented message shapes and must be smoke-tested against the account's current
  WeChat version.
- One ClawBot session per daemon. Running two daemons with the same session makes them compete for
  the same long-poll stream.
- The bridge does not expose a live typing indicator or upload evidence files back to WeChat.

## Troubleshooting

| Symptom | Check |
|---|---|
| QR login times out | Run `vic clawbot login` again. The CLI retries long polls and refreshes expired codes during the login window. |
| WeChat displays a pairing code | Enter the digits in the terminal running `vic clawbot login`. |
| Daemon says no allowed senders | Send `/id` to the bot and run `vic clawbot allow <id>`, or inspect `vic clawbot status`. |
| Messages do not arrive | Confirm `vic clawbot status` says configured and the daemon log says `ClawBot: polling`. |
| Login succeeded but bridge does not start | Check that the daemon uses the same `VICBOT_HOME` where the QR session was saved. |
| Repeated replies after a crash | The cursor and message-id deduplication are designed to prevent this; report the exact message id and daemon log line if it happens. |

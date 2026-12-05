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

Telegram is a third party: every message, report and card sent through it goes to Telegram's servers.
VicBot's own record stays local. Do not bridge a chat you would not trust Telegram to read.

## Limits in this version

- Watch delivery is opt-in per watch and only to allowlisted private chats. There is no per-watch
  chat picker, and delivery is at-least-once: a crash in the narrow window after Telegram accepts a
  message but before the outbox row is marked sent can duplicate that one report.
- PDF and UTF-8 text documents in, plus voice notes when speech-to-text is configured. Photos, audio
  files, video, animations, stickers and outbound evidence files are not supported; they are refused
  with a short message rather than ignored. OCR is not run, so a scanned PDF may attach with no text.
  A document must fit the existing file-store limits and the bounded download; this does not add a
  separate Telegram quota. `/paper` still needs the paper link in the message text (or in the message
  it replies to); it does not read link previews or a document's contents.
- The bridge is tested against a mocked Bot API, not a live bot token; real delivery, rate limits,
  large-document downloads and restart replay still need a smoke test.
- No live progress cards, typing indicator, or evidence-file upload; reports link back to the web UI.
- One bot per daemon. Running two daemons with the same token makes Telegram return a 409 conflict to
  one of them.
- Updates are handled one at a time. A slow harness run does not block the poll, but a slow Telegram
  API call does.
- Unknown chats are told the chat id so the owner can allowlist them. This reply reveals that the bot
  exists, nothing else.

## Other chat platforms

**WeChat has an official adapter; QQ does not.** The WeChat Official Account bridge is opt-in and
separate from Telegram: it uses an official callback listener, verifies Tencent's signature and AES
envelope, and serves only allowlisted OpenIDs. It does not use a personal-WeChat protocol, hook or
account session. See [wechat.md](wechat.md) for its setup and limits.

ClawBot is the separate personal-WeChat option: Tencent's official iLink bot session is obtained by
QR, needs no public callback and is documented in [clawbot.md](clawbot.md). Unofficial account
protocols and hooks remain out of scope; they break frequently and ask you to hand a third-party
binary your account session. A WeChat Official Account is another separate account that you register
and configure with Tencent; account type, verification and message-API permissions are Tencent's to
decide.

**QQ** has no bridge here. Its official bot platform needs an app id/secret and a public webhook
endpoint; sandbox and production access are gated.

The WeChat callback needs a public endpoint on port 80 or 443, or a relay/tunnel, so it does not have
Telegram's no-public-listener property. A personal-subject 公众号 also gets only the five-second
passive reply; asynchronous reports need a verified enterprise account. Telegram (and the browser
PWA) remain the simplest remote clients; the WeChat adapter is for people who already use an
Official Account.

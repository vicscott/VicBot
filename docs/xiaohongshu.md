# Xiaohongshu shares: bookmark first, read only through the plugin

A Xiaohongshu share arrives as a title, a description, a link (`xhslink.com/...` or
`www.xiaohongshu.com/explore/<id>?xsec_token=...`) and the app's "复制本条信息…" tail. VicBot treats
that as a share, not as a question to a triage model. The same handling is used by:

- WeCom customer service (`企业微信·微信客服`) text, `link` cards and `/read`/`/paper save` commands;
- the ordinary VicBot composer and the phone share sheet;
- Telegram private chat;
- `vic social xhs save`, `vic social xhs read` and the `POST /v1/social` API.

The Xiaohongshu reader is a separate platform plugin. This page describes the integration; the reader
itself owns browser/session details.

## Plugin controls

Settings → Plugin marketplace → 小红书 · Rednote shows Ego-Lite availability and lets a full-access device enable or disable the reader. Automatic reading is part of the unified [content reading policy](content-policy.md): **Settings → General → Content reading** chooses Inherit, Auto, Manual or Disabled for Xiaohongshu and for the other readers, and shows the effective value and the layer that supplied it. The card's older auto-read button still works and writes an explicit Xiaohongshu override.

An existing `autoRead` choice in the plugin's own settings file is preserved as an explicit override until the policy file names `xiaohongshu`. Send `/read <url>` in chat for a single read; Manual still allows that, Disabled refuses it with a readable explanation. A Rednote `/404` link is an error page. Copy the original link from the note’s Share menu.

## Bookmark first, then read

A share is always saved before any page is opened:

- `url` is the canonical address. `xsec_token`, `xsec_source`, `appuid`, `share_id` and the other
  tracking/signing parameters are removed. A short `xhslink.com` link is not expanded at save time.
- `title` is the card title, the app's title line, or `--title`.
- `note` is the shared text with the link and the copy-this tail removed.
- The row is tagged `xiaohongshu`, and `articleMetadata.source` is `forwarded_card`.
- The exact address the person shared, including a signature the reader needs, is kept in a private
  durable record. No library row, API view, export or reply includes it.

Then, and only when a read is asked for, the plugin may run:

```sh
vic social xhs read "随访复核口诀：先对齐样本标签
https://xhslink.com/a/bCdEfG
复制本条信息，打开【小红书】App查看精彩内容！"
```

`vic social xhs save` and `vic social collect` stop after the bookmark. `vic social xhs read` and a
WeCom `/read <link>` ask for the page explicitly. A normal share reads automatically only when the
reading setting is on:

| Setting | Effect |
|---|---|
| Unified policy **Auto** | Read a shared note automatically, unless a channel explicitly supplied a different value. |
| Unified policy **Manual** | Save the bookmark; only `/read` opens the page. |
| Unified policy **Disabled** | Save the bookmark; no automatic or explicit read starts. |
| `VICBOT_XHS_READ_SHARES=1` | The operator default for Telegram, ordinary chat and WeCom automatic reading, used while the policy is Inherit and no channel setting is supplied. |
| `VICBOT_WECOM_READ_ARTICLES=1` | The existing WeCom reading switch; it also allows a normal Xiaohongshu share to be read through that channel's own setting. |
| unset / `0` | With no other explicit choice, the share is bookmarked and the reply says the page was not read. |

The resolved value and its source are returned by `GET /v1/content/policy` and shown in Settings. A plugin override wins over the default; the default wins over the channel setting; the channel setting wins over the environment fallback.

An explicit `/paper save <link>` in WeCom is a save-only instruction even when reading is enabled.
So is `/paper save` in Telegram.

## What a successful read stores

The reader returns bounded fields (`body`, `author`, `publishedAt`, `tags`, `images`, `noteId`). The
integration writes them through the existing Library/Evidence conventions:

- `articleMetadata`: page title, author, date, description, `source: "page"`, `coverImage` and
  `images` (https only, bounded);
- `authors` and `year`, so Library search and export see the attribution;
- `articleEvidence`: numbered `xhs:body` excerpts, so an answer can cite exact text; when the unified
  reading runs, image evidence follows in page order. A section such as `xhs:image 1 (vision)`
  identifies model extraction and the original slide number.
- `articleContentPath`: the full extracted body — or the recognized image text for an image-only note —
  as a local artifact, read by the Evidence Service;
- `originDetail` updated to say the page was read in the browser.

The share summary stays in `note`; the browser body is separate metadata/evidence. A row therefore
shows whether a field came from the forwarded card or from a read page. Re-sharing the same canonical
link merges into one row. A short link keeps its own row identity; a successful read reports the resolved
note id, but two already-saved addresses are not merged.

The reader collects up to 32 ordered Xiaohongshu or Rednote image links. It can use the page's
Open Graph gallery when the carousel has only loaded its cover. The unified reading task downloads
the first ten images through the public network guard. When Pi SDK and an image-capable model are
selected, it sends image bytes to the configured model provider in tool-free batches of up to three images.
The batch supports JPEG, PNG and WebP up to 12 MiB in total. This request consumes task and daily
budget. The Pi session stays in memory. Source addresses and browser credentials stay out of the request.

The model transcribes visible text and describes charts and diagrams. Failed model requests can be retried per image. No OCR engine runs. Each image contributes at most 900 characters of unverified
evidence. Duplicate, skipped and unreadable images are reported separately. Saved evidence is reused
for follow-up questions. An explicit `/read` can discover missing galleries on older bookmarks.

## Failure is a readable downgrade

If the reader reports `login-required`, `blocked`, `unavailable`, `invalid`, `timeout` or `error`, or
returns no body:

- the bookmark remains, with the shared text and canonical link;
- no author, body evidence or content artifact is invented;
- the reply says the page was not read, not that it was.

`partial` stores only the body that was actually returned and says so. A reader result that names a
different note than the saved link is treated as `invalid` and stores no body.

## Channel details

### WeCom customer service

A `link` card is data even when its description is multi-line and contains a `?`. It is recognized by
its URL and saved/read as a share; it is never taken as an answer to an open question card. The reply
is sent in two parts when reading: an immediate receipt, then the result after the bounded read, so a
slow page does not hold up the customer-service window. A card whose title starts with `/new` is still
a card, not a command.

Text shares use the same parser as every other door. A message that asks for work ("帮我总结这个…",
"这个结论怎么看？") stays conversation.

### Telegram

A bare share and an app share with a title are filed. A message with the person's own request stays
conversation. The mock-tested sender receives only the receipt and the final readable reply.

### Ordinary VicBot chat and phone share

The composer writes the bookmark synchronously and answers immediately. With automatic reading on,
the independent reader runs after the write commits and posts the result as a later host row. No task
and no triage turn is created for a plain share.

## Privacy and permissions

- The saved row never contains a signature or tracking token.
- The private reader address is stored outside every `/v1` view and is not put in a model prompt.
- A reply contains no reader status enum, internal field names, protocol text or raw URL.
- Reading runs with the caller's existing scope. The integration never raises a standard-scope chat
  device to full scope.
- Reading is opt-in, bounded and de-duplicated in flight. An identical share that arrives twice while
  one read is running joins that read instead of launching a second one.
- Tests use a synthetic reader, mock senders and temporary homes. They never open Xiaohongshu, call a
  model, send a real message or read a personal profile.

## Reader interface

The integration imports exactly this seam from `src/social/xhs-reader.ts`:

```ts
export type XhsReadResult = {
  status: "ok" | "partial" | "login-required" | "blocked" | "unavailable" | "invalid" | "timeout" | "error";
  url: string;
  noteId?: string;
  title?: string;
  author?: string;
  body?: string;
  publishedAt?: string;
  tags?: string[];
  images?: string[];
  reason?: string;
};

export async function readXhsNote(url: string): Promise<XhsReadResult>;
```

The [Ego-Lite reader](xhs-reader.md) follows the shared link and verifies the final host and note ID. It accepts the official `www.rednote.com` redirect for the same note.

## Limits

- No comments, follower counts, private messages or account cookies are read.
- A login wall is not bypassed and a blocked page is not retried in a loop.
- The reader itself does not download or OCR images. The unified reading task uses the configured vision model; it never bypasses a login wall or invents text for an unread image.
- A short link and a full note link stay separate rows; a successful read reports the resolved note id but does not merge two already-saved addresses.

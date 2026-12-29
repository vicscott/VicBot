# Shared posts: X and Xiaohongshu

A forwarded post is one message: a title line, some commentary, a link, and whatever tail the app
appends ("复制本条信息，打开…"). This page describes what VicBot does with the two kinds of share it
collects — an **X post** and a **Xiaohongshu note** — and what it deliberately will not do.

Both go into the same library as any other saved source ([library.md](library.md)), so the same
`vic library ls`, export and tag rules apply. The difference is where the metadata comes from.

| | X | Xiaohongshu |
|---|---|---|
| Read the page | Yes, with the connected account | Only through the independent reader, when asked or enabled |
| Author | From X, verified against `author_id` | From the reader when the page was read; otherwise unknown |
| Saved address | Canonical `x.com/<author>/status/<id>` | The shared link, canonicalized without signing/tracking parameters |
| Dedupe | By status id, so every way of writing the link collapses | By note id when the link carries one; otherwise by the short link itself |
| Needs | A connected X account (OAuth 2.0 + PKCE, no client secret) | The reader plugin for a page read; nothing for the bookmark |

The full Xiaohongshu integration, including the reader seam and its failure states, is documented in
[xiaohongshu.md](xiaohongshu.md).

The parser is shared with every other door (`src/share-intake.ts`), so a paste is classified the same
way whether it arrived in Telegram, WeCom customer service or the terminal.

## X: read, then save

Saving is two steps because the two things that make a saved post trustworthy — who wrote it and what
it says — can only come from X.

```sh
vic social x read https://x.com/ada/status/42   # prints author, address and text; saves nothing
vic social x save https://x.com/ada/status/42   # reads it again and saves one library row
```

`x save` re-reads the post rather than trusting what the person pasted, so:

- the row's `authors` are the account X named (`author-42`, `@ada`), not the username in the link,
  which may be a renamed account or someone else's copy of the URL;
- the row's `url` is `https://x.com/ada/status/42`;
- the note is the post's text, with the author and the address above it, so a copied note still says
  whose words they are;
- the tag `x` is added, and any `--tag` the person gave is kept.

The same post shared as `twitter.com/ada/status/42`, `mobile.x.com/…`, `x.com/other-typo/status/42`
or `x.com/ada/status/42?s=20&t=…` is **one** row: the address is rebuilt from the status id and the
account the API returned.

A post that cannot be read is **not** saved. If the account is not connected, the reply says so and
the library is untouched — a link with no verified author is not the record the person asked for.

### More than one post in one message

Reading a post is network egress and a durable decision, so a message carrying two or more X posts is
listed and left alone until the person picks:

```sh
vic social collect "<pasted message>"        # lists 1. and 2.; reads nothing, saves nothing
vic social collect "<pasted message>" --pick 2
```

## X: replying is planned, then confirmed

A reply goes out under the person's account and cannot be taken back, so it is never composed and sent
in one move:

```sh
vic social x reply https://x.com/ada/status/42 --text "这段值得跟进"
```

That prints the **target** (`@ada`, `author-42`, the canonical address, the opening words of the
post), the exact text, its character count, and a confirmation code — and sends **nothing**. The code is valid once for five minutes on the same running daemon. Use the code from your own preview in place of the example below.

```sh
vic social x reply https://x.com/ada/status/42 --text "这段值得跟进" --confirm 3f2a-9c11
```

The second call checks the connected account, target, author, original post and reply text against the preview. The daemon consumes the code before sending. If the request times out, check X for the reply before creating a new preview. Restarting the daemon discards pending previews.

## Xiaohongshu: save first, read through the plugin

Xiaohongshu has no API this daemon may use. A shared note is therefore always saved from what the
person sent before any reader is involved:

```sh
vic social xhs save "随访复核口诀：先对齐样本标签
https://xhslink.com/a/bCdEfG
复制本条信息，打开【小红书】App查看精彩内容！"
```

What is stored:

- `url` — the shared link with tracking parameters (`xsec_token`, `appuid`, …) removed;
- `title` — the first line the app put above the link (or `--title` if the person types one);
- `note` — the same text with links and the copy-this tail stripped;
- tag `xiaohongshu`;
- `originDetail` saying the note page was not fetched, so no later reader mistakes this for a read
  page.

`vic social xhs save` and the save path make no request: the page is not opened, a `xhslink.com`
short link is **not** expanded, and no cookie is read. The exact address, including any signature the
reader needs, is kept in a private record; the row and every reply keep only the canonical address.

An explicit read asks the independent reader to open the page:

```sh
vic social xhs read "<shared text and link>"
```

A normal share in WeCom, Telegram or the ordinary composer reads automatically only when
`VICBOT_XHS_READ_SHARES=1` is set; WeCom's existing `VICBOT_WECOM_READ_ARTICLES=1` also enables it.
A successful read adds the page body as bounded `xhs:body` evidence, the full text as a local content
artifact, `articleMetadata.source: "page"`, author, date and usable image URLs. A login wall, block,
timeout or failure leaves the bookmark and says the page was not read.

The honest consequence is that a short link and a full `xiaohongshu.com/explore/<id>` link to the same
note are two rows; a successful read reports the resolved note id, but does not merge two rows that
were already saved under different addresses.

## Choosing what to save

The [Telegram bot](telegram.md) and [mail connector](mail.md) use `fileSelectedShares` to bookmark links without contacting X or opening articles. An explicit `vic social x save` can later add the author's name and post text to that same record. [WeChat Customer Service](wecom-kf.md) handles official account articles separately and uses the unified Xiaohongshu path for a shared note or card.

The social CLI calls `collectShared` through `POST /v1/social`. For example, to select the first link, send this JSON body.

```json
{ "text": "<the message exactly as it arrived>", "only": [1], "tags": ["methods"] }
```

The answer says what the message carried and what happened to each link: the address the row was
keyed by, whether the row was created or merged, and a reason for anything skipped. `only` is the
person's explicit pick for a message with several links; `kinds` narrows a paste to one platform.

A paste that carries an X post needs a full-scope device, because reading it is network egress. A
Xiaohongshu-only paste saves locally at standard scope; `action: "read"` asks the reader to open the
page with the caller's existing scope and never raises it.

## Limits

- A thread is not split into posts. A post longer than 12,000 characters is refused; save the part
  that matters instead.
- Media is not downloaded, and a post with no text is not saved.
- Mentions, DMs and a filtered stream are not read: those need a paid X API tier.
- Nothing here runs on a timer. A post is saved when a person shares it and a reply is sent when a
  person confirms it.

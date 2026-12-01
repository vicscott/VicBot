# The paper inbox

The paper inbox is for the way papers actually arrive: a post in a feed, a message from a
colleague, a link you saved to read later. Forward the post in one piece. VicBot records the paper
as a durable library row, recalls what it already has that relates, and can start a briefing that
works from those exact records. A forwarded WeChat article is not fetched by default: its card text
is parsed for a DOI, arXiv id or publisher link, and an article with none is saved as a post without
a paper briefing. The card's Chinese title, description, commentary and `#tags` are preserved even
when the same text also contains the article URL. `/read`, `vic paper --read`, the Paper inbox's
**Read WeChat page** checkbox, `read: true` on `POST /v1/papers`, or
`VICBOT_WECHAT_READ_ARTICLES=1` opts into a best-effort page read; a paper link inside then becomes
the paper.

The point is not a summary. It is memory: the library and the long-term notes are the part a person
cannot keep straight after a few hundred papers. Every recall here names why it matched and quotes
the saved text, so you can check the connection instead of trusting a similarity score. This is a
bounded, explainable memory — not an unlimited index of every conversation; the [limits](#limits)
below say exactly what it sees.

One action does three things:

1. **Identify and save.** The post is parsed locally. A DOI wins over an arXiv id, which wins over
   the first non-social URL. The identifier or URL is saved as one library record; the post itself becomes the record's note (if
   the row is new), and its `#tags` become tags. Re-forwarding the same paper merges tags and fills
   blank metadata instead of creating a duplicate. An existing non-empty note is never overwritten:
   the new post is used for recall and the briefing, and the UI says the note was kept.
2. **Recall.** Every saved row is compared with the new record, and long-term notes are candidates
   through the same derived 900-character chunk index a task bundle uses. Exact signals are named:
   a saved note that mentions the paper by title, the same author last name, a shared tag, the same
   venue, a DOI mention, and distinctive shared terms. A note is scored on its whole text and its
   closest chunk, so one relevant passage is not diluted by unrelated text. The top five rows and
   top three notes are kept; each shows its reasons and an exact excerpt (for a memory note, the
   matching chunk with its position). Nothing is summarized or invented at this stage.
3. **Brief (optional).** A normal `explore` task starts with three bounded context blocks — the
   forwarded paper, the recalled library rows, the recalled memory notes — under a judge contract.
   The contract requires quoting recalled records exactly, distinguishing what those records say
   from the worker's own suggestions, and labelling every inference or inspiration as speculation.

## What a forwarded post can contain

| The post contains | What happens |
|---|---|
| `https://arxiv.org/abs/2401.12345`, `arXiv:2401.12345` | The arXiv id is resolved through the public catalog during this explicit paper intake; the record keeps the forwarded `arxiv.org/abs/…` URL and fills authors, year and venue when available. The stable arXiv DOI is stored for dedupe. |
| `10.1038/s41586-020-2649-2`, `https://doi.org/…` | The DOI is looked up; the DOI URL is saved and the DOI is kept on the record. |
| A publisher URL such as `https://www.nature.com/articles/…` | Saved directly from the URL, with the post's `Title:` line or a quoted title as the title hint. Works on a standard device. No catalog call. |
| A public WeChat article card or `https://mp.weixin.qq.com/s/…` | The forwarded card title, description, commentary and tags are parsed without fetching. With an explicit read opt-in, one page is fetched best-effort (only that host); a DOI, arXiv id or publisher link found in the HTML or `msg_source_url` becomes the paper, and the page excerpt is supplied as labeled, unverified context. The canonical article identity ignores `chksm`, `scene` and other share parameters, and a later read upgrades the existing card row rather than adding a second record. With no paper link, the article is saved as a post and no paper briefing starts. |
| A post with a social link **and** a paper link | The paper link wins; the social link is ignored for identification. |
| Only a social link (`x.com`, `bsky.app`, …) | Refused: it does not identify a paper. Paste the DOI, arXiv id or publisher URL. |
| `#RAG #retrieval` | Saved as tags on the record and used as a recall signal. |

The parser does no page fetch for an ordinary post. The one body-fetch exception is an explicitly
opted-in `mp.weixin.qq.com` page read; redirects away from that host are refused. The opt-in
matters: Tencent's `robots.txt` disallows crawlers. A DOI or arXiv identifier is looked up in the
public metadata catalogs as part of explicit paper intake, including a standard-scope WeChat,
Telegram or `POST /v1/papers` request. A failed lookup never fails the intake: the record is saved
with the identifier URL and the failure is reported as a lookup note.

## How recall decides

Recall is local, deterministic term and metadata overlap — the same hashed vectorizer the Market
search uses, not an embedding service and not a model call. That is deliberate: it can state the
reason for every match, and the same library produces the same recall on every run.

- **Exact title mention.** A saved note that names the new paper's title, or a forwarded post that
  names a saved paper's title.
- **Same author name.** Full names are normalized order-insensitively and only an exact full-name
  match is reported as `same author name`. A shared surname alone is reported separately as
  `shared author surname` with a lower weight - “Wang” is not a person.
- **Shared tag.** The new post's `#tags` against a saved row's tags.
- **Same venue.**
- **Distinctive terms.** Shared non-generic terms from titles, notes and tags, shown when the
  hashed-vector cosine is at least 0.10 (0.12 for notes), or when at least two distinctive terms
  cover a fifth of the paper's terms. A long memory note gets up to three points from that coverage,
  and its closest chunk contributes its own cosine. Authors and venue are kept out of the term
  vector because they already have exact signals; otherwise every ICLR paper would look related
  through “conference” and “international”.
- **DOI mention in a memory note.**
- **Chunk candidates.** Memory notes are selected from the FTS5 chunk index by their distinctive
  terms; a note that names the paper's title or DOI is always considered even if the index missed
  it, and an empty or unreadable index falls back to every note file. A library of at most 200 notes
  is scored in full; larger libraries narrow by index candidates first.

A result must reach a minimum score and have at least one named reason, so a hash collision alone
cannot surface a row. The thresholds are intentionally conservative: an empty recall says the
library contains nothing similar, **not** that nothing is related. The library only holds what you
saved. Matches are capped at five rows and three notes; a memory note is quoted as its exact
best-matching chunk, with no summarization or rewriting.

The blocks sent to a briefing are each capped at 3,800 characters, so a large library cannot crowd
out the paper or the instructions. The blocks are posted as context on the task, not silently
injected into a prompt: they appear in the task record with their source labels (`person`, `web`,
`library`, `memory`). A WeChat article excerpt is labeled as page text, not the person's note.

## What the briefing is — and is not

The briefing says what the paper appears to contribute, connects it to the recalled records,
and suggests concrete follow-ups or inspiration. The judge checks four things:

- The answer names only records that appear in the supplied blocks.
- Recalled records are quoted exactly, not paraphrased into stronger claims.
- The worker's own inferences are marked as speculation.
- The follow-ups are concrete enough to act on.

It does **not** verify the paper's claims. A saved record is your record, not evidence that the
paper is right; a catalog lookup is metadata, not a fact check. If the briefing needs the paper's
actual content, give the conversation its browser or attach the PDF; the paper inbox deliberately
does not fetch the publisher page on save.

## Surfaces

- **UI.** **Paper inbox** in the header. Paste the post, optionally check **Read WeChat page**,
  choose the briefing effort, then **Save & brief** or **Save only**. The dialog shows the saved
  record, every recall reason and its quoted note, and a link to the started briefing.
- **CLI.** `vic paper "<post>" [--cwd dir] [--effort e] [--save-only] [--read]`.
- **Telegram.** `/paper <post>` in an allowlisted private chat saves and briefs; reply `/paper` to a
  forwarded post, or use `/paper save <post>` for no briefing. The report arrives in that chat.
- **WeChat.** An allowlisted OpenID can forward an article card, send `/read <article link>` to fetch
  one page, or send a paper link to the Official Account. Without `/read` or
  `VICBOT_WECHAT_READ_ARTICLES=1`, the page is not fetched. The passive reply carries the saved record
  and recall reasons; a final briefing report returns in chat only on a verified enterprise account
  with AppSecret and customer-service permission. A personal-subject account gets the passive reply
  and the report stays in VicBot. See [`docs/wechat.md`](wechat.md).
- **API.** `POST /v1/papers` with `{ text, cwd?, effort?, brief?, read? }`. Requires standard
  scope. `read: true` opts a WeChat URL into one page fetch; DOI and arXiv metadata lookup is part
  of paper intake. The response omits the internal prompt blocks. See
  [`docs/api.md`](docs/api.md).

Each intake writes a `paper.intake` ledger entry with the record id, whether it was new, the post
kind, and the number of recalled rows and notes. The intake itself is one record plus, when
requested, one ordinary task; it creates no new background process and no new trust boundary.

## Limits

- The post must be at most twice the library note cap (8,000 characters); the saved note is capped
  at 4,000.
- Recall sees the library cap (2,000 rows) and the long-term note chunk index, not conversation
  transcripts. Saving a conversation's source into the library is how you make it recallable later.
- Recall is lexical. A connection that shares no term, author, tag, venue or title will not be
  found; that is a property of an exact, explainable memory, and the empty state says so.
- A social-only post is refused rather than guessed at.
- A WeChat article is read only when the URL is on `mp.weixin.qq.com` and the read is opted in; a
  page that does not expose a DOI, arXiv id or publisher link is saved as an article without a paper
  briefing. The page excerpt is not the person's note and is never presented as verified fact.

# Saved sources

A saved source is a paper or URL you chose to keep. It is copied out of a conversation into its own
SQLite table, with provenance, your note and tags, and a retrieval status. The library is a durable
research object; the conversation ledger stays read-only and is never rewritten by library edits.

Saving does **not** fetch the page. An explicit **Check link** fetch records whether the URL was
reachable — nothing about what the page says.

To save a paper from a forwarded social post, with related saved records and memory notes recalled
automatically, use the paper inbox ([papers.md](papers.md)); it writes the same library rows.

## Ask about your own reading

On Home, ask “Have I read any psychiatry papers?” or “我看过精神病学相关论文吗？” to search
personal records. The answer distinguishes saved material, conversations and evidence that you
read a work. Saving a commentary or asking VicBot to summarize it cannot establish that you read
the paper it describes. With no relevant evidence, the answer says what could be checked.

Ask “What have I saved recently?” for an overview. To narrow it down, try “我收藏过哪些
Illustrator 教程？” or select a topic in the Library. Ask “第二篇讲了什么？” to reopen an item
from a recent list. VicBot can refer to up to four recent result sets. The lookup checks that the source is still available to your device. Use
“What is worth revisiting?” for suggestions based on saved notes, findings and excerpts.

Version 2 cards use explicit topic overrides, source tags and existing reading metadata. Older dictionary-derived cards are invalidated. A source without classification evidence can remain unclassified.
Descriptions can retain the language of the original material. A link with no descriptive text
may have no useful summary until you add a note or use the existing article reader.

## One box: find a paper

The Library has one input. Paste what you have and choose **Find paper**; the daemon parses it
locally and only then decides whether to call a catalog.

| You paste | What happens |
|---|---|
| `10.1038/s41586-020-2649-2`, `doi:…`, `https://doi.org/…` | A DOI record lookup. A returned DOI must equal the requested DOI. |
| `arXiv:1706.03762`, `https://arxiv.org/abs/1706.03762v5` | The arXiv DOI (`10.48550/arxiv.…`) is looked up as a DOI. |
| `https://example.org/paper` | A direct URL candidate. No catalog request; it resolves locally and can be saved on a standard device. |
| `Array programming with NumPy` | A title search. Free text searches titles, which is also a good interpretation of topic keywords. |
| `"Attention Is All You Need" by Vaswani` or `Attention Is All You Need by Vaswani` | A title plus author search. |
| `FOLFIRINOX pancreatic cancer Conroy NEJM` | A PubMed-style keyword search. The trailing author and journal abbreviation are separated, and `NEJM` is expanded to its full title. |
| `Vaswani` | Works by that author, with a year filter if you add one. |
| `topic:single-cell RNA-seq clustering` | OpenAlex's broader title/abstract search. The prefix is optional; without it, free text searches titles. |
| `keywords: FOLFIRINOX pancreatic cancer Conroy NEJM` | Forces the keyword interpretation and accepts the same trailing author/journal fields. |

`title:` and `author:` prefixes are also accepted when the automatic interpretation is not what you
meant. A trailing or leading four-digit year is treated as a search hint (and as a publication-year
filter for an author query), not as part of the title phrase.

The UI shows the interpretation it used, for example “Title search: … · best match” or “DOI … ·
exact identifier”. That line is not decoration: it is the difference between an identifier and a
guess.

### Exactness and candidates

- **Only a DOI or a direct URL is an exact identifier.** A DOI lookup returns one record only when
  the catalog's DOI matches the requested DOI; otherwise it reports no record rather than a
  lookalike.
- **A title, author, keyword phrase or topic is a search.** It returns at most **three** candidates, deduplicated by
  DOI and ranked locally by title overlap, author overlap, year and record type. Datasets and
  paratext are dropped; reviews, editorials and corrections are demoted. When one title match is
  clearly stronger than the rest, only that best match is shown rather than padding the list with
  weakly related works. Even then the UI asks you to confirm.
- **Nothing is saved automatically.** A candidate card has an explicit **Save to library** button.
  The save copies the metadata and URL into the library and leaves retrieval `unchecked`. Lookup is
  not a fetch, not a check and not evidence.
- Candidate metadata comes from the catalog and is untrusted input until sanitized. The daemon
  strips markup, control characters and bidi overrides, collapses whitespace and caps every field
  before it reaches the UI or database.

## What a saved source contains

| Field | Meaning |
|---|---|
| `url` | The normalized public URL. Lowercase scheme and host, no fragment or credentials, query preserved, `/` added to an empty path. One dedupe key. |
| `articleUrl` | Optional canonical WeChat article URL that led to this paper. `chksm`, `scene` and other share parameters are removed; this lets a later `/read` upgrade the same card row. |
| `title`, `note`, `tags` | Yours. Tags are lowercase, at most 8, each at most 32 characters. Notes are at most 4,000 characters. |
| `origin` | `manual`, `observed`, `reported` or `cited`. A lookup save is `manual` with an origin detail naming the catalog. |
| `originDetail` | A short free-text explanation, for example “Found via OpenAlex lookup”, “reported by omp; via web_search”, or `Sent to Telegram chat 4210 — 随访复核口诀` for a share filed from a chat. |
| `taskId`, `rootId` | The conversation that supplied the source, copied at save time. A provenance pointer, not a live join. |
| `authors`, `year`, `venue`, `doi` | Optional catalog metadata. Absent on older and manually saved rows. `doi` is canonical, lowercased and used for exact dedupe. |
| `metadataSource` | `openalex`, `pubmed` or `crossref`, or `null` when the row has no catalog metadata. It labels where the metadata came from; it is not evidence for a claim. |
| `metadataFetchedAt` | When the metadata was accepted. Not the publication date. |
| `createdAt`, `updatedAt` | When the saved row was created and last changed. |
| `status`, `checkedAt`, `httpStatus`, `contentType`, `bytes`, `checkError` | The last explicit check. `bytes` is how much of the body was read; unreadable bodies are not downloaded. |

The Board's source ledger uses three levels of evidence: seen in the record, cited in an answer, and
reported fetched by a harness. Saving keeps that distinction in `origin`; a reported fetch remains
labeled **unverified**.

## Saving and merging

- The same normalized URL is the same source. Saving it again does not create a second row.
- WeChat article URLs are canonicalized before dedupe: different `chksm`, `scene` and share
  parameters for the same article resolve to one row. If a card was saved as an article and a later
  read finds its paper, the row is upgraded in place and keeps the card's note and tags.
- A forwarded card saves the note you actually wrote. A bare card — a title and a link, no
  commentary — saves an empty note, because the title and the URL already are the row.
- **An exact DOI is also a dedupe key.** Saving a DOI record whose URL differs from an existing row
  fills that row's blank metadata instead of creating a duplicate. Similar titles never merge, and a
  second DOI never overwrites the first.
- A re-save **fills missing fields**, unions tags and may upgrade provenance (`manual` → `observed` →
  `reported` → `cited`). It never overwrites or clears a title, note, DOI or publication detail you
  already have. Use **Edit** for an explicit change or clear.
- Metadata from a lookup fills only blanks: authors, year, venue and DOI. A person's title and note
  always win over a catalog title. Editing any metadata field clears `metadataSource` and
  `metadataFetchedAt`, because the row is no longer a faithful copy of the catalog record.
- The strongest provenance wins; equal provenance keeps the first saved pointer.
- The library holds at most **2,000** sources. At the cap, a new URL is refused with a message to
  remove one first, rather than silently dropping older rows. Lists and exports are complete up to
  that cap.

### URLs that cannot be saved

- only `http` and `https`, on ports 80 and 443;
- no credentials in the URL;
- no `localhost`, loopback, private, link-local, carrier-grade NAT, metadata or documentation-range IP
  literals; no `.local`, `.internal`, `.lan`, `.home.arpa` or `.localhost` hostnames;
- no `file:`, `javascript:` or other schemes, and no URL ending in the truncation ellipsis `…` from a
  summarized tool log.

Saving a URL does not resolve DNS. A hostname can still resolve to a private address after it is
saved; the explicit check performs the full DNS and redirect validation and refuses it then. This is
the same policy as the opt-in retrieval check ([retrieval.md](retrieval.md)). A lookup request is
separate: the daemon only contacts the fixed catalog hosts below, and a provider result URL is
normalized and checked before it is shown or saved.

## Catalogs, privacy and scope

- **OpenAlex is the discovery catalog.** It handles DOI records, title searches, author filters,
  keyword searches and the optional `topic:` search. **PubMed is the search fallback** when OpenAlex
  returns no usable candidate or is unavailable; its E-utilities receive the keyword phrase plus
  `[Author]` and `[Journal]` fields. **Crossref is a DOI record fallback**. Crossref title search is
  not used because its relevance is not reliable enough to present as an answer.
- The daemon contacts only `https://api.openalex.org`, `https://api.crossref.org` and the NCBI
  E-utilities hosts `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi` and
  `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi`. Redirects are refused, each response
  is capped at 512 KB and eight seconds, and the client uses a generic `VicBot/1.0 (library lookup)`
  User-Agent. No fabricated contact email or `mailto` parameter is sent.
- The query text leaves the host only when you choose **Find paper** for a DOI, title, author,
  keyword phrase or topic. Typing in the box is local: it filters saved sources and makes no request.
  The raw query is not written to the conversation ledger, the library or logs. Successful results
  are cached in memory for five minutes under a SHA-256 hash of the query (at most 50 entries), and
  identical in-flight requests coalesce.
- OpenAlex's anonymous budget is shared and small. `VICBOT_OPENALEX_KEY` adds a free key when set;
  it is sent only to OpenAlex. A rate-limited or unavailable catalog produces an explicit message,
  not fabricated results.
- **Full scope is required for a DOI, arXiv link, title, author, keyword or topic lookup**, because
  it is network egress from the host. A **standard** device can paste an ordinary public URL (not a
  `doi.org` or arXiv link, which parse as DOI lookups): that path is local and can be saved. A
  **notify-only** device reads and exports but cannot look up or save. The server parses the query
  before allowing the call, so a standard device cannot turn the lookup route into a catalog search.

## Retrieval status

| Status | Meaning |
|---|---|
| `unchecked` | Never checked. The default, including after a lookup save. |
| `reachable` | A 2xx response with readable text (`text/html`, XHTML, plain text, Markdown or another text type). |
| `unreadable` | A 2xx response with no readable text, such as a PDF or image. The content type is kept; the body is not downloaded. |
| `blocked` | The URL policy refused before any request: private address, local hostname, credential, port, redirect or DNS failure. |
| `failed` | Non-2xx, timeout, connection error, too many redirects or another request failure. |

A check is an explicit, full-scope action. It uses the guarded fetcher from `src/retrieval.ts`:
DNS is resolved first, redirects are revalidated at every hop, only ports 80/443 are allowed, the
response is capped by bytes and time, and the response body is **never written** to the database or
the ledger. Only the status, HTTP code, content type, byte count, error text and timestamp are kept.

**Reachable is not support.** A page that loads can contradict the answer it was cited for. The
library does not read for meaning, does not score entailment, and does not change any task's checks
or evidence. Catalog metadata is also not support: a DOI and a title do not show that a paper backs a
sentence.

## Processing saved links from before the unified reading

A saved row is not automatically a read page. Old bookmarks may have only a title, a note and a link. The Library page's **Process old saved links** section lists those rows, oldest first, and lets you tick the ones to read.

The list is a view: loading it opens no page and starts no task. **Read selected** posts the ids to `POST /v1/library/reprocess`, which calls the same durable reading task as a shared link. The entry is idempotent:

- a row with saved evidence is reported `read` and is not fetched again;
- an active task is joined rather than duplicated;
- a failed or blocked task is retried in place;
- a finished task without readable evidence is reported `incomplete` rather than cloned;
- a reader disabled by the [content reading policy](content-policy.md) is blocked before any network call.

At most 50 ids are accepted per request and duplicate ids are collapsed. The view returns at most 200 rows. Source ids, states and counts go to the ledger; signed addresses and page bodies do not.

## Ownership boundary

The conversation ledger, citations view and evidence bundle are records of what happened in a task.
The library is a separate, mutable collection of things you chose to keep. Saving copies a URL and its
provenance; later ledger changes do not mutate the saved row, and editing or deleting a saved source
does not change any conversation or evidence bundle. The evidence bundle does not embed library items.
If a source task is later removed, the saved pointer remains as a historical id.

## API

Any paired device can read the library and export it. A **standard** device can save, edit and remove
and can resolve a pasted ordinary public URL. Only a **full-scope** device can look up a DOI (including
`doi.org` and arXiv links), title, author, keyword phrase or topic, or check a URL, because both are network egress
from the host.

```
POST /v1/library/lookup                     { query }  (full for non-URL; standard for a URL)
GET  /v1/library?q=<text>&tag=<tag>         list, search and tag counts
POST /v1/library                            { url, title?, note?, tags?, taskId?, origin?,
                                              originDetail?, authors?, year?, venue?, doi?,
                                              metadataSource? }
GET  /v1/library/export?format=bibtex|ris    attachment; the whole library
POST /v1/library/:id/update                 { title?, note?, tags?, authors?, year?, venue?, doi? }
POST /v1/library/:id/delete
POST /v1/library/:id/check                  full scope; stores outcome, not the page
GET  /v1/library/reprocess                  saved links that still need reading
POST /v1/library/reprocess { ids: [...] }   standard; same durable reading task, idempotent
```

`POST /v1/library/lookup` returns a `PaperLookupResult`:

```json
{
  "parsed": { "kind": "title", "title": "Array programming with NumPy" },
  "exact": false,
  "candidates": [{ "url": "https://doi.org/10.1038/s41586-020-2649-2", "title": "…",
                   "authors": ["…"], "year": 2020, "venue": "Nature",
                   "doi": "10.1038/s41586-020-2649-2", "provider": "openalex",
                   "match": "title", "savedId": null }],
  "providers": ["openalex"],
  "fetchedAt": 0,
  "note": null
}
```

A candidate's `savedId` is set when the URL or exact DOI is already saved. `note` explains an empty,
unavailable or fallback result; it is not a result.

`POST /v1/library` returns `{ item, created, mergedBy? }`. `mergedBy` is `url` or `doi` when an
existing row was filled. The list response is
`{ items, total, matched, tags: [{ tag, count }], cap }`; `total` is the whole library and `matched`
is the current query/tag result. Search covers title, URL, note, tags, provenance, status, authors,
venue, DOI and year. An empty string clears a text field in `update`; `authors: []` and `year: null`
clear those fields.

## CLI

```sh
vic library find <DOI|title|author|topic|URL> [--add N]
vic library ls [query] [--tag tag]
vic library add <url> [--title t] [--note n] [--tag tag] [--task id]
                    [--authors "A; B"] [--year y] [--venue v] [--doi d]
vic library rm <id>
vic library check <id>
vic library export [--format bibtex|ris] [--out file]
```

`find` prints the parsed interpretation and at most three candidates. `--add 2` explicitly saves
that candidate; it is never implied. `add` is the direct-URL path and does not call a catalog.
`--task` adds a provenance pointer without claiming the source appeared in that conversation. `check`
prints the status and the reminder that reachability is not support. A lookup by text or DOI needs a
full-scope token; a URL works with a standard token.

## Web UI

**Library** has two tabs. **Sources** holds the saved rows below; **Concepts** holds the derived
concept index over them and over your conversations ([knowledge-graph.md](knowledge-graph.md)), and
is fetched only when that tab is opened. The tab a screen starts on is Sources, because that is what
the library is for.

On the Sources tab, the library has a single box. Typing filters your saved sources locally; **Find paper**
performs the explicit lookup. An ordinary pasted URL works on a standard device; a DOI, arXiv link,
title, author, keyword phrase or topic needs a full-scope device, and the button reads **Find link** otherwise. Notify-only devices see no
lookup button. Candidate cards show the provider, authors, year, venue, DOI, an **exact identifier**
badge when applicable, and **Save to library**. A saved candidate says **Saved** and cannot be saved
twice. The **Edit** panel holds the person's title, note and tags plus the catalog fields, so a wrong
author, year, venue or DOI can be corrected; saving a correction makes the metadata manual again.
The Board's source rows have **Save to library**, which copies the URL, title and provenance and
upgrades an existing manual save to `cited` or `reported` where appropriate. The dialog renders at
most 200 matching rows; search or a tag narrows the view, and the export always carries the whole
library.

## Bulk import (optional plugin)

Importing an existing reference manager is opt-in. Open **Settings → Plugin marketplace → Plugins →
Library import** and install it; only then does the library dialog gain an **Import from Zotero or
EndNote** section. Removing the plugin hides that section and leaves every saved source in place.

- Accepted files: `zotero.sqlite` (read-only), a Zotero JSON export, EndNote XML and RIS.
- The format is detected from the file name and the leading bytes; the file is parsed on the host and
  is never uploaded to an external service.
- Each record goes through the same validation as a hand-saved source. Entries without a DOI or URL
  are skipped, and duplicates merge by normalized URL or exact DOI instead of being copied.
- The upload is capped at 64 MB. `vic library import-zotero` and `vic library import-endnote` need the
  same plugin; without it they stop with a message pointing at the market.

## Deliberate limits

- **No page bodies, PDFs or attachments.** The library stores URLs and metadata, not documents. Local
  full-text search and FTS5 wait for a document-retention design; today search is a case-insensitive
  substring over the saved fields.
- **Lookup is metadata, not reading.** It does not fetch a publisher landing page, download a PDF or
  check that a paper supports a sentence. A DOI is an identity, not evidence.
- **No fuzzy merging.** Only a normalized URL or an exact DOI can merge two saved rows. Similar titles
  and preprint/published pairs with different DOIs stay separate.
- **No automatic recheck.** A check is a person's explicit action; no timer re-fetches saved URLs.
- **A 200-row render cap.** The dialog draws at most 200 matching rows; the API and export are complete
  up to the 2,000-source cap.
- **Catalog availability is not guaranteed.** OpenAlex's anonymous budget is shared; a missing key or
  rate limit produces an explicit message and a PubMed search fallback. Crossref is used only for a DOI record, not as a
  title-search substitute.
- **Best-effort export.** BibTeX escapes `\ { } % & # _ $ ~ ^` (braces via
  `\textbraceleft{}`/`\textbraceright{}`) and puts the URL in `\url{...}`; both formats replace line
  breaks and C0/C1 controls with spaces before writing a record. Saved authors, year, venue and DOI
  are included; RIS uses `TY  - JOUR` when a DOI or venue is present, otherwise `ELEC`. Citation keys
  are generated (`vicbot<year><id suffix>`), not author-year keys. There is no PDF export and no
  annotation layer; bulk import exists only through the optional plugin above.
- **No support claim.** Status is reachability; it is not a judgement that the page supports a
  sentence, and it is not a substitute for the opt-in `retrieval` check's coverage result or the
  model-judged [support check](support.md).
- **No encryption at rest.** Notes, tags and metadata live in the same SQLite database as the rest of
  VicBot.

## Files and tests

- `src/lookup.ts` — one-box parsing, OpenAlex/PubMed/Crossref clients, sanitization, ranking and cache.
- `src/library.ts` — validation, save/merge, DOI dedupe, edit, remove, guarded check, search and export.
- `src/library-import.ts` — Zotero/EndNote parsers, install marker and the 64 MB upload path.
- `src/types.ts` — `PaperLookupResult`, `PaperCandidate` and the optional metadata fields.
- `src/store.ts` — the `library` table (`id`, `url` unique, JSON `data`, timestamps).
- `src/server.ts` — `/v1/library` routes and scope rules.
- `src/cli.ts` — `vic library`.
- `ui/features/library/` — source search, candidate cards and editing.
- `tests/lookup.test.ts` — parsing, DOI exactness, provider fallback, sanitization, ranking, cache.
- `tests/library.test.ts` — URL refusal, merge, DOI dedupe, metadata, search and edits, reachability
  statuses with no body persistence, exports and API scope.

The suite uses an in-memory store and fake fetchers; it never touches the network or a real data
directory. Total suite: 1,078 tests, 7,788 assertions.

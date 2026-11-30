# Sources and evidence bundles

VicBot keeps a source ledger per conversation and can export one reviewable evidence bundle per task.
Both are read-only views of the stored record: no model call, no page fetch, no network.

The saved-source library is a separate, mutable collection: saving copies a URL and its provenance out
of a conversation, and library edits or removals never change the ledger or this bundle. See
[library.md](library.md).

## What the ledger records

Every `http`/`https` URL observed in a conversation's record, with:

| Field | Meaning |
|---|---|
| `url` | Normalized: lowercased scheme/host, no fragment, no credentials; query preserved. |
| `citationKey` | Stable BibTeX/RIS key derived only from the normalized URL, e.g. `vicbot8f14e45fceea`. Same URL, same key in every conversation and export. |
| `host` | The hostname, shown separately so a title cannot disguise it. |
| `title` | Only from a Markdown link label, e.g. `[The paper](https://…)`. Never guessed. |
| `consulted` | The URL appeared in a stored tool input. `tools` lists their names. |
| `reported` | A harness emitted a `source` event for this URL: it says it fetched the page. A claim, not a verified fetch. |
| `reportedBy` | Harness ids, taken from VicBot's own run record, that emitted a source event for the URL. |
| `reports` | Each report kept separately: when it entered the record, the reported access time, the quoted span, the tool name, the harness and the run id. At most 5 per URL. |
| `cited` | The URL appeared in a task's final answer. |
| `partial` | The URL was cut off in the record (tool inputs are summarized). Not linkable. |
| `firstSeen` / `lastSeen` | When the URL entered the record — **not** an access date. |
| `taskIds`, `excerpt` | Which tasks mentioned it, and the surrounding text. |

Loopback hosts, non-web schemes (`javascript:`, `data:`, `mailto:`, `file:`) and credentials are
dropped. Duplicate URLs are merged; a truncated occurrence is folded into the complete URL when one
exists. Lists are capped at 500 sources and 60 tasks per conversation; the bundle and the Board say
when they were cut, and a BibTeX export carries the warning as a comment.

## Harness-reported sources

A harness can emit a `source` message while it runs (protocol 1.3; see
[harness-plugins.md](harness-plugins.md)):

```json
{"t":"source","url":"https://example.org/paper","title":"The paper","span":"the sentence used","accessedAt":1764200000000,"tool":"web_fetch"}
```

The ledger shows these rows with a **reported fetched (unverified)** badge, the harness that reported
them, and each report's access time, tool and quoted span. Reports stay separate: an access time is
never paired with another report's span. When the same URL also appears in a tool input or an answer,
the observations merge into one row instead of double-counting.

A structured URL is normalized as sent, not trimmed like prose: a path that ends in `.` is preserved,
and one that ends in `…` is marked truncated rather than trimmed. Non-web schemes and loopback hosts
are still dropped.

## What it does not prove

- **Not a fetch log for observed URLs.** Adapters persist summarized tool inputs and no tool results. A
  URL in a search query is a lead the run mentioned, not a page it opened.
- **A reported fetch is still the harness's word.** The ledger does not fetch the page to confirm a
  report, hash the response, check that the span exists, or verify that the title is real. A plugin
  that lies is recorded as having lied, not caught. The opt-in retrieval check
  ([retrieval.md](retrieval.md)) may separately fetch a cited URL, but it only reports whether the
  page loads; it does not confirm a harness's report, span or title.
- **Citation extraction is not entailment.** A separate claim-level view ([citations.md](citations.md))
  records which sentences carry a URL or a defined marker; it does not check that the page supports
  the sentence. `cited` in the ledger only says the URL appeared somewhere in the answer. The opt-in
  [support check](support.md) asks a reviewer to read bounded excerpts, but it is model judgement, not
  proof, and it does not rewrite the ledger.
- **Absence is weak evidence.** A run can read a page without reporting it or without a URL entering
  the summarized log. The empty state says this rather than claiming nothing was read.

Treat these views as provenance for review. A support check result is recorded under **Checks** with
best-effort reviewer attribution; the source ledger, citations view and evidence bundle still record
what happened rather than asserting that a page supports an answer.

## API

Both routes are read-only and available to a `notify` device. They resolve the task's conversation
root and cover the whole tree.

```sh
GET /v1/tasks/:id/sources
GET /v1/tasks/:id/citations              # claim sentences and their same-sentence citations
GET /v1/tasks/:id/evidence               # pretty-printed JSON bundle
GET /v1/tasks/:id/evidence?format=md     # text/markdown attachment
GET /v1/tasks/:id/evidence?format=html   # self-contained reading copy (.html)
GET /v1/tasks/:id/evidence?format=bibtex # BibTeX attachment (.bib)
GET /v1/tasks/:id/evidence?format=ris    # RIS attachment (.ris)
```

The HTML reading copy is one self-contained document: the question, answer, claim citations, sources,
checks, tasks, runs, open questions and declared files. It has no scripts, images, remote fonts or
external assets, and record text is escaped before a small Markdown subset is rendered. Links are
emitted only for URLs that parse as HTTP(S); a `javascript:` or malformed link stays text. The
response is served as an attachment with a restrictive CSP and `nosniff`, and the document carries its
own CSP meta tag. It is **not a generated PDF**: the browser's Print → Save as PDF action makes one if
the person wants it. It fetches nothing, and the same provenance caveats as the bundle apply — a
reported fetch is still a claim, and a support check is model judgement.

The bundle (format `vicbot.evidence/1.2`) contains the conversation question and answer, tasks, runs,
checks with best-effort reviewer attribution, sources with stable citation keys, claim citations,
declared artifacts, open questions and the last root verdict event. `files.changed` is `null`: changed
files are not recorded. A missing verdict stays missing. Version 1.2 adds `citationKey` to every
source; everything else is 1.1-compatible. An unsupported `format` is a 400 error, not a silent JSON
response.

The bibliography formats are built from the same bundle and fetch nothing. They include only complete,
normalized URLs: a truncated URL remains visible in the ledger and bundle but is omitted from the
`.bib` file with a count, because it cannot resolve (RIS has no comment convention, so its file
omits it silently). Keys are `vicbot` plus a hash of the URL, so they are stable across exports,
source order and conversations. No author, publication year, DOI metadata or access date is
invented. `note` carries the record provenance: observed or reported fetched (unverified), cited in
an answer, first seen in the record, and task ids. A harness-reported access time is included as an
explicitly unverified claim. BibTeX comments also state when the 500-source or 60-task scan cap made
the export incomplete. RIS cannot carry that warning in the file, so an incomplete `.ris` omits
truncated and cap-dropped sources silently; the Board and the JSON/Markdown bundle still report the
cut. An export with no complete source is empty, while an empty BibTeX export is a comment explaining
why. BibTeX entries use `@misc` with `\url{...}`, so the consuming document needs the `url` or
`hyperref` package to render links. Braces in a title or note are written as
`\textbraceleft{}`/`\textbraceright{}` and C0/C1 controls are replaced with spaces, so recorded text
cannot unbalance a field, inject an entry or start a new RIS line.

## CLI

```sh
vic sources <id>                         # observed and harness-reported URLs, cited first
vic citations <id>                       # claim sentences, cited or uncited
vic export <id>                          # Markdown to stdout
vic export <id> --out evidence.md        # Markdown file
vic export <id> --format json --out e.json
vic export <id> --format html --out reading.html
vic export <id> --format bibtex --out refs.bib
vic export <id> --format ris --out refs.ris
```

`vic export` writes the server's canonical bundle; the CLI never reconstructs it.

## Web UI

The task panel's **Board** shows a **Claim citations** section (coverage, every claim with its
sources, uncited claims flagged) and a **Sources** section under the answer, with
cited/consulted/reported badges, tools, first-seen dates, reported access times and spans, and
**Export .md** / **Export .json** buttons, plus **Reading copy** for the self-contained HTML file.
**Export .bib** and **Export .ris** appear when at least one complete URL is present. URLs are
rendered as text and only become links after an `http`/`https` check; truncated URLs are never linked
or exported as citations. The reading copy also links only validated HTTP(S) URLs. Rendering is
capped at 100 rows; the export carries up to the 500-source cap and says when either list was cut.

## Next

- Support is opt-in and excerpt-based. The next research step is calibrating it, then considering an
  automatic support gate for deep-research reports; it should stay labeled model judgement, not proof.
- A print-ready HTML reading copy covers the answer, claims, sources and record; the browser's Print
  action can save it as a PDF. A server-generated PDF file and richer bibliographic metadata (for
  example DOI-derived author/year) are not implemented, and none is inferred.
- Attachments, PDFs and local full-text search. URL-level saved sources with BibTeX/RIS export are
  delivered ([library.md](library.md)).

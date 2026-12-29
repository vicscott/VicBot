# Attachments and local full-text search

Attach a local file to a message and ask about it. VicBot stores the bytes on your host, extracts
text, and indexes the name and text with SQLite FTS5. Extraction never fetches from the network and
the original bytes are never uploaded. Bounded excerpts do enter a worker's prompt, so they leave the
host with that prompt like any other prompt content; reviewers never receive them.

```text
composer → Attach files → upload → send with the message
Files dialog → search names and extracted text
Board → Attachments section for the conversation
```

Attachments are **person-provided and untrusted**. They are never a source, citation, evidence,
check or verification ground truth. A worker gets a bounded excerpt; a reviewer, chair, support check
or judge never receives file content. That guarantee is narrow: the worker's own answer can relay
what it read.

## What is accepted

| | |
|---|---|
| PDF | `.pdf`, up to 20 MiB, must start with `%PDF-`; text extracted with `unpdf` in a separate process |
| Text | `.md`, `.markdown`, `.txt`, `.csv`, `.json`, up to 2 MiB, must decode as UTF-8 with no NUL bytes |
| Per message | 10 files |
| Per conversation | 20 files |
| Store | 2,000 files, 2 GiB of distinct bytes, 100,000,000 extracted characters |
| Extraction | 400,000 characters per file, 300 PDF pages, 30 s PDF timeout |

The upload endpoint uses a raw body, not multipart:

```http
POST /v1/attachments
content-type: application/pdf
x-vicbot-name: paper.pdf

<file bytes>
```

It returns `{ "attachment": { ... } }`. Upload and delete need a **standard** device; list, search,
download and the task view are open to **notify**. `GET /v1/meta` advertises
`capabilities.attachments`; an older daemon omits it and the UI hides every file control.

## From the command line

`vic run` and `vic say` accept a repeatable `--attach`:

```sh
vic run "summarize this paper" --attach paper.pdf --wait
vic say "compare it with the earlier note" --task t1a2b3c --attach notes.md
```

The files are read on the CLI's machine and uploaded to the daemon's file store; the message carries
attachment ids, not bytes. Up to ten files per message. Before uploading anything, the CLI refuses a
directory, special file, empty file, unsupported extension, oversized file or a `.pdf` that does not
start with `%PDF-`. Each upload sends the bearer token and rejects redirects, so a redirect cannot
forward credentials or private bytes elsewhere. Uploads are not retried. Opening the file again
happens with `O_NONBLOCK`; the opened descriptor must be the same regular file (device and inode)
with the same size that passed preflight, and exactly that many bytes are read. A path swapped for
a FIFO or another file, or a file resized after preflight, is refused instead of being read whole or
uploaded in part. The PDF header check uses the same non-blocking open and descriptor check. This is
an identity and size check, not a content snapshot: an in-place edit that keeps the same size, or a
write during the read, is not detected.

If a later file fails, no message is sent and the CLI prints the ids already uploaded; those rows
stay in the store until removed from Files. If the message request is lost after the uploads, or a
successful response cannot be parsed, the CLI says delivery is uncertain rather than claiming the
message was rejected; it never retries on its own. A remote CLI does not send its own working
directory to `vic run`; name a daemon-side folder explicitly with `--cwd`.

## Extraction

- Text is decoded as UTF-8, line endings normalized, and cut at 400,000 characters
  (`textTruncated: true`).
- PDFs are parsed in a child Bun process with a 30 s SIGKILL timeout, a page cap and a 16 MiB image
  cap. The original bytes are kept even when extraction fails, so you can still download the file.
- A PDF with no selectable text is `empty`, not failed. There is no OCR engine: scanned PDFs cannot be read
  by the worker.
- The child reads one local path and contains no fetch code; PDF.js auto-fetch, range and stream
  loading are disabled, and no proxy or API environment is passed. This is process isolation and a
  time limit, not an OS sandbox or a firewall.

## Search

`GET /v1/attachments/search?q=…` searches file names (weighted 10×) and extracted text through
`attachment_fts`, an FTS5 external-content table kept in sync by insert, update and delete triggers.
Snippets mark the matching terms. Every query term is quoted, so FTS5 operators and punctuation in a
query cannot become SQL or syntax; all terms must match.

English text uses the porter stemmer plus the unicode61 tokenizer. Chinese, Japanese and Korean text
is matched as whole runs and prefixes, not as an interior two-character fragment. There is no
trigram or `LIKE` fallback.

## Provenance and lifetime

- Files live under `$VICBOT_HOME/attachments`, content-addressed by SHA-256. Identical bytes are
  stored once; each upload still has its own row, name and extraction.
- Metadata, extracted text and the FTS index live in `vicbot-v1.db`. The message and note keep an
  `AttachmentRef[]` snapshot (name, size, status), so the conversation remembers that a file was
  attached even after it is deleted.
- An upload starts as `pending`. At startup, a pending row whose bytes never landed is discarded (it
  would otherwise keep charging the quota), one whose bytes did land is marked `failed`, and
  temporary partial files are removed. Completed user files are never deleted at startup.
- Removal is explicit and confirmed in the Files dialog and Board; the composer chip only unstages.
  It is permanent: the metadata row is deleted first, then the blob if no other row shares it. A blob
  that cannot be unlinked at that moment is left unreferenced and deleted by the startup sweep, so a
  row that no longer exists never keeps charging the quota. There is no age-based deletion, trash or undo.
- A message's `AttachmentRef` list is provenance, not ownership. Reframing moves only files the
  source conversation still owns (or files that are unclaimed); a deleted, re-claimed or
  shared-elsewhere row stays with its current owner. A withdrawn note releases a file only when no
  other queued note still names it; a delivered note is history, not a pending claim.
- **Known send-recovery limitation.** An `attachment` claim event can prune the composer's chips
  before the send HTTP response arrives. If that response is lost after the daemon committed the
  message, the text may be restored without its files. Reload to see the delivered message; a blind
  retry can be refused because the files are already attached. Ordinary messages now have a durable
  client-side outbox ([pwa.md](pwa.md)), but it stores attachment ids, not bytes, and the retry limit
  above still applies.
- Withdrawing a queued message returns its files to the unclaimed pool, so a retracted attachment
  stops appearing in the Board and in worker prompts. The message's snapshot still records that it
  was attached, but reframing a withdrawn message moves no files: it cannot reclaim one that a later
  message has since taken.
- Deleting a file does not delete the message that carried it; downloading a removed snapshot says
  the file was removed. Moving a message with `vic reframe` moves its live attachment rows with it.

## Context

On a worker turn (`explore`, `build`, `operate`) `buildBundle` adds:

1. a whole-line manifest of the conversation's live files, labelled untrusted and bounded to 1,200
   characters, and
2. up to six excerpts of 1,500 characters, each in an `<external source="attachment-data"
   trust="untrusted">` envelope.

Both sections are whole-droppable when the context budget is tight; a cut never emits a partial
envelope. The originals and their paths are not exposed to the model or harness. Reviewer, chair,
support, judge and tune prompts receive none of this, and the gate lives in `buildBundle` as well as
at the call site.

## Verification

`tests/cli.test.ts` starts a local stub server and checks that repeated `--attach` files upload in
order with their exact bytes and bearer token, that the message carries only their ids, that an
unsupported file, directory or empty file is refused before any upload, that a failed second upload
sends no message and names the first id without deleting it, that an upload redirect is not followed,
and that a 2xx message response which is not JSON is reported as uncertain delivery rather than a
rejection. It also replaces a second file with a FIFO, truncates it, and swaps in a same-sized
replacement while the first upload is held open; each is refused, no message is sent, and the first
uploaded id is named. `scripts/cli-attach-probe.ts` starts a fresh loopback daemon with a temporary home and runs
the real command: on macOS the file arrived `ready`, was owned by the created task, downloaded
byte-for-byte, and was found by full-text search. It used the null harness, so its task status says
nothing about answer quality. The probe did not exercise a remote host, TLS, Windows or Linux, a
message response lost after the daemon accepted it, or removing an upload from the CLI.

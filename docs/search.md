# Local search

Search answers "where did we talk about this?" without a cloud index. It covers two things in the
first slice: **conversations** (root task title and goal) and **messages** (thread row text). Files,
the library and long-term memory keep their own searches; folding them in would mix different
ranking and disclosure rules before conversation navigation works.

## What is indexed

Two derived SQLite FTS5 tables, both created by `src/store.ts`:

- `task_fts(title, goal)` — only root tasks (`parent_id IS NULL`). A child's internal title is not a
  conversation the person can open, so it is not a conversation result. Tasks with
  `meta.mergedInto` are indexed but excluded at query time, because the shell hides them.
- `thread_fts(text)` — an external-content table over `thread`, kept current by insert, update and
  delete triggers. Suppressed rows stay in the index but are filtered from every query, so a
  suppressed message can never be returned or opened.

Both use the **trigram** tokenizer. It matches any substring of three or more characters, which is
what makes "memor" find "memory" and makes Chinese/Japanese/Korean character runs searchable without
a word segmenter.

A database created before this feature gets a one-time backfill. The message index records completion
in the `index_meta` table inside the same transaction as the rebuild, so an interrupted rebuild is
retried. The task index compares its row count with the root-task count and rebuilds on a mismatch.
After that, triggers own maintenance; search never rewrites the index on a query.

## Query rules

- 2–200 characters, up to 8 whitespace-separated terms; every term must match.
- **All terms are three or more characters:** FTS5. Each term is a quoted phrase with a prefix
  marker, so `AND`, `OR`, `NEAR(`, `*`, quotes and other FTS syntax in a query are literal text, not
  operators.
- **Any term is shorter than three characters:** a bounded `LIKE` scan over the same fields. The
  trigram index cannot match a two-character term at all — this matters most for two-character
  Chinese words such as 记忆 — so the scan keeps the result honest. The response `note` says the
  scan was used. This path is linear in the number of rows and is meant for a local, occasional
  short query.
- CJK character runs of three or more characters use the index and match substrings. A shorter run
  uses the scan. The note states the limitation.
- Results are grouped: conversations first, then messages. Each group is bounded by `limit`
  (default 10, maximum 25); `truncated` says either group had more. Messages use `bm25` with no
  field weights; conversations weight the title ten times the goal.
- Snippets are arrays of `{text, hit}` parts. Clients render them as text nodes and style `hit`;
  the server's marker characters never reach a client.

`GET /v1/search?q=&limit=` is read-only and open to every paired device, including notify scope.
The response is a `SearchView`; the OpenAPI entry documents every field.

## Opening an old hit

The shell boots with the newest 300 thread rows and 300 tasks. A search result can be older than
either. `GET /v1/thread/{id}/context?before=&after=` returns a bounded window (30 each by default,
maximum 100), the anchor row, `hasOlder`/`hasNewer`, the adjacent message ids `olderId`/`newerId`,
and the tasks needed to resolve the row to its conversation. The window includes every task under
the conversation root, so a message on a child step opens in the right conversation. Suppressed
anchors return 404.

The shell merges the window into its row map and then uses the ordinary `openConversation` /
`jumpTo` path, which saves any composer draft as usual. It shows a gap note on a side only when the
adjacent id from the daemon is real and is not already loaded; a window that happens to be
contiguous with the newest rows gets no note. Unknown adjacent ids (an older daemon) are treated as
"cannot tell", never as missing messages. There is no infinite-scroll history view yet; the
endpoint is paged and can back one.

## Clients

- **Web shell.** `Search` in the header, or ⌘K / Ctrl-K, opens a dialog. Typing searches after a
  short debounce; Enter searches immediately. Results are buttons, reachable by Tab, and each opens
  its conversation or message. The composer draft for the open conversation is preserved.
- **CLI.** `vic search <query> [--limit n]` prints both groups with message ids; the ids are
  accepted by `vic show`-style workflows and by the context endpoint.

## Limits, stated plainly

- No typo tolerance, stemming, semantic search, embeddings or cloud index. Terms match as written
  (ASCII case-insensitively; the trigram tokenizer folds ASCII case).
- Conversation search covers the root's title and goal, not the full text of its reports. Message
  search covers thread text, so a report stored as a thread row is searchable; files and library
  records are not.
- Ranking is lexical. A short local scan is slower and returns newest first, not by relevance.
- Everything is local to the daemon's SQLite file. Nothing in a search request is sent to a harness
  or the network.

## Verification

`tests/search.test.ts` covers old-record backfill after dropping the indexes, trigger maintenance
on insert/update/delete and title changes, hostile FTS syntax, short-term and two-character CJK
fallback, three-character CJK indexed matching, suppressed-row exclusion, merged-conversation
exclusion, child-to-root conversation resolution, a hit outside the newest 300 rows, older/newer
bounds and adjacent ids, and notify-scope access through the real routes. The shell path was also
exercised in system Chrome against a temporary daemon: the dialog, ⌘K, an old-hit jump, and both
gap notes (shown for a real gap, absent when the window was contiguous). The repository suite is
macOS/Bun 1.4.2 only; Linux and Windows are not exercised.

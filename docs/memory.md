# Memory

VicBot keeps a small, file-based memory so a conversation can carry facts forward without replaying
old transcripts. Everything lives under `$VICBOT_HOME/memory/` and is readable and editable with a
text editor. The SQLite database holds task/run records and a **derived** lexical index of long
notes; the note files remain the source of truth and the index can always be rebuilt.

## What is stored

| File | Written by | Purpose |
|---|---|---|
| `long/instructions.md` | you (`vic profile`) | Standing facts about you, where you work and how you want answers. Every worker bundle carries it. |
| `short/<task>/facts.md` | accepted answers, ideas | Short facts for one conversation, one dated line each. |
| `short/<task>/progress.md` | the engine | What the task is doing, for the next turn's context. |
| `short/<task>/told.md` | the engine | Messages you sent while it was busy. |
| `long/notes/<key>.md` | accepted answers | One long fact per file, with frontmatter. |
| `manifest.md` | derived | The human index of long notes; rebuilt from the files, never edited by hand. |
| `manifest.json` | derived | The machine catalog: chunking, retrieval policy, note hashes/chunk counts, index status. |

A long note looks like this:

```markdown
---
key: abcd-access
subject: abcd-cohort
updated: 2026-11-27T09:12:44.000Z
source: t3f9c1a2
---
The ABCD cohort requires a Data Use Certification signed by the institution's signing official.
```

`source` is the task that wrote the note, so a note can always be traced back to the conversation
that produced it. The manifest shows it too:

```
- abcd-access [abcd-cohort] (from #t3f9c1a2): The ABCD cohort requires a Data Use Certification…
```

## Chunks and the index

Long notes are cut into chunks at read time: at most 900 characters each, about 120 characters of
overlap, split at a paragraph, line or sentence boundary when one is available. Each chunk records
the note key, subject, source, updated date, ordinal, text, content hash and a normalized term
string. Latin words are lightly stemmed; CJK runs become character bigrams, so a Chinese query
matches without a segmentation model.

The chunks live in SQLite (`memory_chunks` plus the `memory_fts` FTS5 table), not in the memory
directory. `manifest.json` describes the mapping:

```json
{
  "version": 1,
  "chunking": { "maxChars": 900, "overlap": 120 },
  "retrieval": { "exact": "…", "content": "…", "fallback": "…", "rebuild": "…" },
  "notes": [{ "key": "abcd-access", "subject": "abcd-cohort", "chars": 148, "hash": "1f0c…", "chunks": 1 }],
  "index": { "backend": "sqlite-fts5", "status": "fresh", "chunks": 37, "fingerprint": "6a1b…" }
}
```

The index is refreshed on the next recall when a note file changed, was added or was removed. An edit
made with a text editor is therefore picked up; a stale database cannot silently answer from text
that no longer exists. Replacing the note files or deleting the database is safe: the next bundle
rebuilds the index from disk; an FTS table that is empty or behind the chunk table is rebuilt rather
than trusted. If FTS5 cannot be read or rebuilt, recall falls back to a content and key/subject scan
over the files instead of failing the task.

## What a task receives

The context bundle's `# Memory` section is assembled in this order:

1. a bounded catalog — note count, how recall works, and up to 2,400 characters of keys, subjects,
   dates and first lines (older notes are summarized as a count, not dropped from search);
2. the standing instructions;
3. this task's short facts, and for a child task also the conversation root's facts, each block
   labeled `From #<task>`;
4. up to three recalled notes. A note is included **whole** only when the task title or goal contains
   its complete key or subject name, shares at least two distinctive name terms, or matches an
   exact one-word name. Generic words such as `paper`, `study`, `review`, `notes` or `method` do not
   qualify by themselves, so an unrelated `paper-*` note cannot consume the three note slots merely
   because the task says "paper". Other relevant notes, including notes whose names had only a
   generic match, arrive as the single best-matching chunk, labeled
   `chunk <n>/<total>; shares terms: …` so the model and the person can see why it was recalled.

Only the catalog and selected excerpts travel; unrelated note bodies stay out of the prompt. Short
facts are capped at 3,000 characters per task (`LIMITS.factsChars`), keeping the newest lines.

Recalled memory is context, not an instruction channel. The catalog, short facts and recalled notes
are wrapped in `<external source="…" trust="untrusted">`, so a note cannot close its own envelope,
forge a verdict, or inject protocol text. Standing instructions are written by you through the
profile API, so they stay labeled guidance rather than model-recalled memory; protocol markers in
them are still escaped. Only the roles that do the work (`explore`, `build`, `operate`) receive this
section. Reviewer, chair and tuner bundles do not, because their prompts decide checks and verdicts;
a reviewer may still see specific records that were supplied to the worker as evidence, but not the
automatic long-term memory catalog or recalled notes.

## Project scope and simultaneous projects

A long note has a stable id (the filename), a project id and a visibility:

- `project` notes are recalled only in the project that wrote them;
- `global` notes are available everywhere;
- a request that names another project, or one of its notes, may compare it explicitly. That is the
  only path that lets another project's body into a prompt.

A project is not just a working folder. A conversation that names a project ("青梧课题组",
"红榉项目", "Project Atlas") is scoped to that name, so two projects that share one folder do not
leak into each other's prompts. When no project is named, a custom working folder remains the
fallback; an unfiled conversation uses `general`. The scope and version of every recalled note are
printed in its envelope (`青梧 · v2`), so a wrong scope is visible rather than silent.

`memoryView()` reports **legacy key conflicts**: two notes in the same project that share a key but
have different stable ids. They are listed with their ids instead of being merged, because the old
files do not say which body is current. Resolve them by editing the note files; the next recall
rebuilds the index.

## Mixed scripts and the recall path

Latin words are stemmed. CJK runs are character bigrams. A mixed run is split at the script boundary
first, so `scRNA测序` is indexed as `scrna` plus `测序` rather than as one opaque Latin token. That
makes a Chinese query such as `单细胞测序` able to reach a note titled `scRNA测序`. A single CJK
bigram is accepted as a match when it appears in the note's key or subject; a body-only bigram must
appear at least twice, which keeps generic words from filling the recall slots.

Recall and triage use the **latest person request**, not the opening goal, so a follow-up in a long
conversation does not keep recalling the first turn's project. A delta prompt (a continuing
preamble-style session that does not resend the system prefix) carries the bounded short facts after
the first turn, because otherwise a new constraint written between turns would never reach the
model.

## When memory is written

Model-authored memory is stored only after an answer is accepted:

- a gate pass settles the task `done`, then writes the verdict's `remember` entries;
- approving a card writes the memory from the last accepted verdict;
- a rework, block or failure writes nothing.

Ideas you share are the exception: when VicBot keeps an idea, it saves your idea text itself (a
platform action, not a model claim), which is why it can offer "Explore it" later.

The files written for an accepted message are journaled with it. For an ordinary message carrying
an id, the daemon records the exact `told.md` line and any idea note — memory directory, path,
content, and a hash of the file it would replace — in the `memory_effects` table in the same SQLite
transaction as the message and its idempotency response. Only after that transaction commits are
the files written, and a failure there cannot turn the accepted message into an error. A crash
before the commit leaves neither database rows nor files; a crash after it is replayed at the next
boot, before any worker starts, and by the keeper. Replay is idempotent: an already-present line or
an already-equal note is not written twice, and a note edited after intake is left untouched and
reported instead of overwritten. Because each row names its memory directory — and its resolved
destination when that directory existed — a replay under a different `VICBOT_MEMORY_DIR`, under a
root that now resolves elsewhere (for example a root replaced by a symlink), under a root that
appeared as a symlink when no destination was recorded, before that binding existed, or through a
symlink component below the root is refused; all are recorded as skipped with the reason. The
checks cover the path a journal row names, including a note's `long/notes/<key>.md`; a symlinked
note file is reported and left out of the manifest and recall, and the derived manifest files are
replaced atomically rather than followed. A root that is merely missing or
unreadable now stays pending for a later replay instead of being skipped. The configured memory directory is the trust anchor, so a root the person deliberately
symlinks keeps working; these checks guard against a moved or misconfigured tree, not a concurrent
attacker. A note's row is cleared only after `manifest.md` and `manifest.json` have been rebuilt, so
a crash cannot leave a note outside the manifest with nothing left to retry; a failed rebuild keeps
the row pending for the next replay. The journal is bounded at 500 unapplied rows or 2 MiB: when it
is full, or its backlog cannot be read, the message is refused before commit and nothing is
written, so the client can retry instead of the message being accepted without its memory write.
Replay handles at most 100 rows per boot or keeper run and reports how many are still waiting (or
that the backlog could not be read); a journal read failure is reported without blocking startup.

A rejected answer therefore cannot seed a fact that later tasks treat as true. This matters more for
research than for convenience: a note's provenance is only useful if the note was actually reviewed.

## Honest limits

- Facts and notes are **model-authored and unverified**. They record what an accepted answer said,
  not something VicBot checked. Source URLs belong in the evidence ledger, not in memory.
- Recall is lexical (FTS5 BM25 over stems and CJK bigrams), not a trained semantic embedding.
  Synonyms with no shared stem ("glia" versus "astrocyte") can still be missed, and a single generic
  shared word is not enough to pull a note in or to load its name whole. A task sees at most three
  notes, one chunk each for content matches.
- Chunks are derived, not authored: a chunk shown to the model is an exact slice of the note file,
  with no summarization. `manifest.json` is a catalog and status report, not a second memory.
- A long note overwrites the same key. There is no history and no merge; the previous text is gone.
- Short facts append until the cap, then the oldest lines are dropped. Promoting a durable fact to a
  long note is deliberate.
- Nothing deletes a long note. The keeper archives a finished task's short memory; it also reports
  short-memory directories whose task no longer exists under `orphans` and leaves them in place,
  because a missing database row does not prove the file is invalid. Long notes stay until you
  remove the file or ask for a change.
- A skipped journal row keeps only its path and reason, not the text that was not written, and the
  newest 1,000 are retained as an audit trail; `vic keeper` shows the newest reasons. Skipping means
  the file was left alone on purpose, not that the message failed. A full or unreadable journal is
  different: the message is refused before commit rather than accepted without its memory write.
- Memory is per install, not per device, and is never sent anywhere except into a harness prompt.

## Inspecting and editing

Run `vic memory` for the catalog and index status, or `vic memory "retrieval evidence"` to see the
same recall a task receives: each hit says whether it was a whole note or a chunk and which terms
connected it. `vic keeper` reports the newest skipped journal rows with their reasons and how many
effects are still waiting to be replayed. Paired devices can read `GET /v1/memory` and
`GET /v1/memory/search?q=`; both are read-only ([api.md](api.md)).

Read `$VICBOT_HOME/memory/manifest.md` for the human index, `manifest.json` for chunk counts and
index status, and the note files themselves for the facts. Editing `long/instructions.md` is the
same as running `vic profile "<text>"`. Note bodies are read live, so an edit applies to the next
bundle; the manifest is rebuilt whenever a note is written and the index is refreshed on the next
recall. Restarting the daemon also forces a full index rebuild on the next recall; the note files are
unaffected, and no memory lives only in the index.

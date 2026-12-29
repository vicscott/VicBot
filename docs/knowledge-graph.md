# Concepts

Open a concept to see related conversations, notes and saved sources. Check the linked material to distinguish your own words from a generated summary.

The default view shows confirmed concepts. Turn on candidates to review extracted terms. Choose **Confirm** to keep a term in the default view, or **Hide** to stop offering it. Hiding a term leaves the source records in place.

Candidate checks apply to keyword suggestions, automatic keywords, reading entries and the optional model pass.

# KAG objects, evidence and entity identity

The concept list above is the vocabulary surface. The KAG layer is the governed graph behind it:
entities, explicit relations, Claims, Events and the evidence that supports each one. It shares the
same store and the same grant checks as retrieval; it is not a second index with its own permissions.

## What is written

A source is a message, task result, long note or saved source. The default extraction is local and
deterministic:

- an explicit subject–predicate–object sentence becomes a `kag_edge` (`uses`, `based-on`, `cites`,
  `corrects`, `supersedes`, `supports`, `contradicts`, `contains`, `produces`, `participates-in`,
  `prefers`, `summarizes`, `recorded-from`);
- an explicit decision, correction, reading activity or material viewpoint becomes a Claim/Event node;
- every node and edge carries one or more `kag_evidence` rows with the source id, version and a quote.

Questions (`?`, `如何`, `what`), negations (`不`, `没有`, `not`), hedges (`可能`, `might`, `maybe`)
and mere co-occurrence are not relations. A material viewpoint is stored with
`attribution: "source"` and `role: "source_viewpoint"`; it is not a user decision. A host summary is
`proposed`, not confirmed. Only user statements, source excerpts and explicit activities are
confirmed.

## Lifecycle and change

Objects use the same `status`, `verification`, `version`, `validFrom`/`validTo`, `scope`,
`permissionVersion` and `expiresAt` fields as the rest of the graph. An edit invalidates the old
evidence before the new version is indexed; a deleted or revoked source stops ordinary recall
immediately. `forgetKnowledgeSource(..., {permanent:true})` also purges objects that only that source
supported. Permission changes are checked at every hop against the live task/note/source, so moving a
conversation or revoking a scope does not expose the old label, id or path.

Ingestion is idempotent and incremental. `kag_ingest` records `(source_kind, source_id, version)`;
an unchanged repeat writes nothing and does not bump `memoryEpoch`, so a task cannot invalidate
itself merely by indexing its own new message.

```text
indexKnowledgeMessage(rowId)                 # personSaid/hostSay do this automatically
indexKnowledgeNote(noteId)                   # remember() indexes the text it just queued
indexKnowledgeRecord(savedSourceId)          # saveSource/updateSource do this automatically
indexKnowledgeSource({sourceKind, sourceId, text, scope, origin, sourceVersion})
backfillKnowledgeGraph({limit, kinds})       # startup and POST /v1/knowledge/backfill, bounded
forgetKnowledgeSource(kind, id, {permanent}) # remove one source's derived graph
ingestKnowledgeGraph({now})                  # material/title/citation seam, see below
```

## Material ingestion

`src/knowledge/ingest.ts#ingestKnowledgeGraph` is the material → graph pass. It names objects by the
material's own words and derives only relations the material already carries:

| material field | object / relation |
|---|---|
| `wiki_page.title` | entity in `wiki_page.scope` |
| `wiki_page.sources` | page → cited task (`summarizes`) or saved source (`cites`) |
| `saved_source.title` | entity in the saved source's task/personal scope |
| `saved_source.rootId` / `taskId` | source → task (`recorded-from`) |
| `note.subject` | entity in personal or project scope |
| `note.sourceRef: library:<id>` | note → saved source (`recorded-from`) |

The page's own `wiki` evidence is readable: evidence ids are stored without the `wiki:` prefix while
`wiki_page.id` keeps it, so the source check accepts both spellings. A withdrawn note, disabled source
or partial page retires what it previously supported; the next pass rebuilds from the current version.
The pass is idempotent.

`ingestKnowledgeGraph({source: {kind, id}})` is the incremental form used by material writes. A source
edit refreshes that source and only rebuilds pages/notes whose target identity changed; a page or note
edit refreshes that one page/note. A note whose file is not materialized yet goes on
`kag_ingest_dirty` and is drained after the memory-effect replay. `ingestKnowledgeGraph()` remains the
full startup/manual backfill. The seam and the dirty queue are exposed at
`src/knowledge/ingest.ts#ingestKnowledgeGraph` for the comparison harness.

## Optional model relation extraction

The extractor above is deterministic and always runs. A second pass can ask a model for relations
that span a sentence boundary, such as a method named in one sentence and used by a pronoun in the
next. It is off by default: without the `VICBOT_KAG_LLM` opt-in nothing is queued, no endpoint is
contacted and the deterministic path is unchanged.

### Configuration

| setting | meaning | default |
|---|---|---|
| `VICBOT_KAG_LLM` | The explicit opt-in. Set it to `1` to enable the pass. | off |
| `VICBOT_KAG_LLM_URL` | Full Chat Completions endpoint. When unset, the local-chat settings below are used. | unset |
| `VICBOT_LOCAL_CHAT_PORT` · `VICBOT_LOCAL_CHAT_MODEL` | Reuse the built-in local Chat Completions server. The derived endpoint is loopback HTTP. | unset |
| `VICBOT_KAG_LLM_MODEL` | Model name for the extractor. Falls back to the local-chat model. | unset |
| `VICBOT_KAG_LLM_KINDS` | Comma-separated source kinds (`message`, `note`, `source`). Only user-authored messages qualify. Host reports and status text are excluded. | all local kinds; none for external |
| `VICBOT_KAG_LLM_SCOPES` | Exact scopes allowed to be sent, such as `personal:local` or `proj:alpha`. | all for local; none for external |
| `VICBOT_KAG_LLM_REMOTE` | Second opt-in for a non-loopback endpoint. | off |
| `VICBOT_KAG_LLM_TOKEN` | Bearer token for the endpoint. Required for an external one. | unset |
| `VICBOT_KAG_LLM_MAX_INPUT_CHARS` | Cleaned source text sent in one call. | 6000, maximum 20000 |
| `VICBOT_KAG_LLM_MAX_OUTPUT_CHARS` | Accepted response content. | 6000, maximum 32000 |
| `VICBOT_KAG_LLM_MAX_RELATIONS` | Items accepted from one response. | 12, maximum 32 |
| `VICBOT_KAG_LLM_TIMEOUT_MS` | One request's deadline. | 15000, maximum 120000 |
| `VICBOT_KAG_LLM_MAX_CALLS_PER_DAY` | Host-wide call cap, stored in `kag_llm_usage`. | 100, maximum 1000 |
| `VICBOT_KAG_LLM_MAX_COST_USD` | Daily dollar cap. Required for an external endpoint; optional for a loopback one. | unset |
| `VICBOT_KAG_LLM_CALL_COST_USD` | Positive per-call reservation when a cost cap is set. A request is refused if the estimate exceeds the remaining budget. Provider charges can exceed estimates. | 0.01 when a cost cap is set; 0 otherwise |

A loopback endpoint receives only the cleaned text and title of one enabled source. It never receives
other notes, retrieved neighbours, conversation history, graph paths or a tool set. An external
endpoint needs `VICBOT_KAG_LLM_REMOTE` set to `1`, HTTPS, a token and a positive cost cap, and it
starts with no allowed kinds or scopes: enabling the feature alone never widens where private
material is sent. Calls are sequential, one at a time.

### Queue, triggers and review

`indexKnowledgeSource` queues one row per changed source after the deterministic write is durable;
the normal write does not wait for a model. The worker's existing tick drains the queue in bounded
slices. An unchanged version is not queued again. An explicit entry is available for one source and
for a bounded backfill of already-indexed material:

```text
POST /v1/knowledge/extract {kind, id}      # run one current source now
POST /v1/knowledge/extract {limit, force}  # queue existing indexed sources
GET  /v1/knowledge/source?kind=&id=        # include the queue row in the ingest state
```

The request has system instructions only, no tools and no `tool_choice`. The returned JSON is checked
against the project relation vocabulary. A relation is accepted only when its quote is a verbatim
contiguous substring of the current source text, contains both endpoints, and is not a question,
negation, hedge or instruction. A fabricated quote, an unknown relation, a pronoun endpoint, a
duplicated item or a scope outside the allowlist is rejected and counted, never repaired.

The model writes only `proposed` entities and edges with `kag_evidence` locators (`extractor: model`,
`recipient`, model name, quote and offset). It cannot review itself. A person confirms both endpoints
and then the edge through `POST /v1/knowledge/candidates`; only then does the relation appear in
`knowledgeQuery`. An existing confirmed, rejected, disabled or superseded edge is left untouched, so
a later model result cannot reopen a decision. Writes are idempotent through the graph's normal
node/edge identity and the evidence row's source-version key.

An edit, move, withdrawal or permanent forget is checked again after the model returns: the version,
scope and cleaned text must still match the request, otherwise the result is discarded as stale and
nothing is written. A missing endpoint, malformed configuration, timeout, HTTP error or invalid JSON
leaves the deterministic graph in place; the queue records the failure and does not retry the same
version automatically. `force: true` on the backfill endpoint is the explicit retry. This pass does
not add to `VICBOT_DAILY_CAP`; its own call and cost caps are separate, and it pauses while the task
daily guard is reached.

## Two-hop results

`retrieve()` keeps a two-hop KAG path even when its decayed score is below the flat-concept cutoff. The
path already passed the graph's candidate, evidence and per-hop permission checks; cutting it again by
a within-kind score fraction would drop the second hop the traversal exists to reach. Zero- and
one-hop graph hits still compete with the flat surfaces, and a conversation-only grant never widens
into organized knowledge.

## Claims and Events

`putKnowledgeClaim` and `putKnowledgeEvent` create nodes with `kind: "claim"` / `kind: "event"` and
a structured `statement`:

```ts
{
  subject: "用户",
  predicate: "decided",
  object: "PyPSA",
  role: "decision" | "correction" | "activity" | "source_viewpoint" | "plan" | "question" | "observation",
  attribution: "user" | "host" | "source" | "plugin" | "model" | "inferred",
  qualifiers: { from: "120", to: "153" },
  occurredAt: 1730000000000
}
```

`knowledgeNode(id, grant)` returns the node with `statement`, version, status and confirmation;
`knowledgeEvidence(kind, id, grant)` returns only the evidence the grant may read.

## Query and management

`knowledgeQuery({query, grant, includeStarts, hops})` follows at most two hops and returns visible
starts and paths with the relation steps. `knowledgeRelations(nodeId, grant)` is the one-hop view.
`resolveKnowledgeNode(label, scope)` is exact or alias-exact; it never guesses from a similar title.

```text
GET  /v1/knowledge/query?q=PyPSA&taskId=...
GET  /v1/knowledge/candidates?taskId=...
POST /v1/knowledge/candidates {kind, id, version, accept, taskId}
GET  /v1/knowledge/merges?nodeId=...
POST /v1/knowledge/merge   {sourceId, targetId, reason}
POST /v1/knowledge/split   {mergeId}
POST /v1/knowledge/alias   {nodeId, alias}
POST /v1/knowledge/backfill {limit}
GET  /v1/knowledge/source?kind=note&id=...
POST /v1/knowledge/forget  {kind, id, permanent}
```

Only full devices can review proposed nodes and edges. Review both endpoints before the relation appears. The host checks the source and version again on submission. A stale submission returns HTTP 409.

`mergeKnowledgeNodes` is explicit: it refuses objects in different scopes or with different owners,
keeps the source as a superseded object with its evidence, moves incident edges, and records the exact
endpoint/evidence mapping. `splitKnowledgeNode(mergeId)` restores the source and that mapping. Similar
titles are never merged by extraction; they remain candidates until a person decides.

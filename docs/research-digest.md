# Local research digests

`src/answer/research-digest.ts` builds a **local, deterministic weekly or monthly digest** from the
records the current grant can already read. It is a reading aid, not a researcher: it never fetches a
page, calls a model, sends a message or writes a personal fact.

The feature is **off by default**. There is no built-in schedule, no starter subscription and no HTTP
route in this change. A subscription exists only after a trusted local caller previews it and confirms
the exact authorization digest.

## What it does

- A subscription records a project (or the personal scope), device, cadence, local time, the
  project's context task, the current grant's permission digest, grant revision, memory revision and
  schema version.
- The existing daemon timer (`watchTick`) claims a due occurrence and writes **one local due marker**
  for that calendar period. It does not read records, create a task or deliver anything.
- `vic digest generate <id>` builds the report on demand. It rechecks the project scope, device,
  permission digest, grant revision, memory revision and project conversation before reading. After
  the asynchronous readers finish it re-opens the subscription and revalidates every collected
  source, message and evidence row before rendering or writing; a deleted subscription fails closed.
- The calendar window is the current local period: Monday 00:00 through Sunday 23:59:59.999 for a
  weekly digest, and the first through the last day of the month for a monthly one. Out-of-window
  activities are removed from item counts, titles and locators before rendering.
- Each digest stores the exact `evidenceIds`, `itemKeys` and reopenable locators that produced its
  text, so `show` can trace a claim back to the records the current grant could read. Reader names
  such as `note` or `source` are never stored as if they were locators.
- Identical output for the same calendar period returns the stored digest instead of writing a
  duplicate, even when an older out-of-window record changed or two local generations race. Changed
  rendered content creates a new retained row; it does not overwrite the old one. A digest generated
  before its scheduled slot still suppresses that period's local due marker.
- Revocation is terminal: the timer skips revoked rows and generation refuses before reading. A
  changed or revoked authorization exposes only subscription metadata, never a stored digest body.
  A stale authorization is also never shown as due.

The digest text contains only:

- exact bounded excerpts already returned by the personal evidence reader;
- titles, activity kinds and timestamps already stored on authorized items;
- counts, open questions, recommendations and record gaps produced by
  `buildPersonalInsights`;
- source locators the records themselves carry.

It does not contain a model-written summary, a new factual claim, a synonym expansion or a
natural-language query classifier.

## Local commands

```bash
# Off until this two-step local authorization completes.
vic digest preview weekly --at 09:00 --weekday mon
vic digest subscribe weekly --at 09:00 --weekday mon --authorize <digest printed by preview>

# Monthly uses day 1..28 so every month has the day.
vic digest preview monthly --at 09:00 --day 1 --project alpha
vic digest subscribe monthly --at 09:00 --day 1 --project alpha --authorize <digest>
# A project id must match a readable project conversation on this host; the CLI takes the project
# scope from that conversation rather than inventing one.

vic digest ls
vic digest show 1
vic digest generate 1
vic digest pause 1
vic digest resume 1
vic digest revoke 1

# Read-only commands also accept --json for a client or an acceptance check.
vic digest ls --json
vic digest show 1 --json
```

- `preview` writes nothing. The printed authorization digest binds the project, device, cadence,
  language, permission digest, grant revision and memory revision.
- `subscribe` refuses a different or missing digest, and refuses when the grant no longer holds the
  named project (or the personal scope).
- `generate` runs only while the subscription is armed. A paused subscription must be resumed first;
  a revoked one cannot be resumed.
- `ls` resolves a project subscription under that subscription's project conversation grant, not
  the host grant. If the conversation is gone, it shows management metadata only.
- `show` reads a project subscription under that subscription's current project conversation grant,
  not the host grant. If the conversation was deleted, merged or cancelled, `show` refuses instead of
  falling back to host scope. A subscription whose permission, revision, memory revision or project
  conversation changed shows management metadata only, with its digest bodies withheld.
- `show` prints the digest's evidence ids and item keys after the text, so a retained row can be
  traced without re-running the readers.
- `--zh` selects Chinese labels. The digest is stored in the language selected at subscription time.
- Times use the host clock. There is no timezone selector. Calendar boundaries use local `Date`
  arithmetic, so a DST change does not move the weekly boundary off local midnight.

Every command is local-only. The CLI fails closed when `VICBOT_URL` points at another host or when
`VICBOT_LOCAL_TRUST=0`. It opens the host's own store directly and never uses the HTTP API. Running a
CLI command does not create a subscription, timer, cron job or service definition on a real system
unless the person explicitly runs `subscribe` on that host.

## Authorization model

The module accepts `ResearchDigestAccess`:

```ts
interface ResearchDigestAccess {
  grant: Grant;
  actor: { device: string };
  allowTask: (task: Task | null) => boolean;
  trustedLocal: boolean;
}
```

`trustedLocal` is a proof supplied only by a local entry point. The module never mints it. The
following are rechecked on every read that can create or expose a digest:

1. The subscription exists and is not revoked. Generation additionally requires `armed`, not
   `paused`.
2. The stored row still matches its own authorization digest and the current
   `RESEARCH_DIGEST_SCHEMA_VERSION`.
3. The acting device matches the subscription and the grant.
4. The owner matches the grant.
5. `permissionDigest(grant)` matches the stored permission digest.
6. `grant.revision` matches the stored revision.
7. `configuredMemoryEpoch()` matches the stored memory revision.
8. The named project scope (or `personal:<owner>`) is still held.
9. The read is narrowed to that one scope, even when the grant also holds another scope.
10. A project subscription still names the readable context task it was created from. Deleting,
    merging or cancelling that conversation is an authorization change for list, read, resume and
    generation, not only a reason for the CLI to fail.
11. After an asynchronous read, the subscription row and every source, message and evidence record
    behind the collected view are re-opened before anything is published. A source that disappeared,
    a message that was withdrawn, a binding that moved or an item version that changed refuses the
    generation and writes no digest row.

A digest body is exposed only while the current grant still satisfies checks 2–10. A changed or
revoked grant sees the subscription's management metadata but no historical digest body. Paused is a
management state rather than a stale grant: an authorized paused subscription may still show its
existing digest, but it cannot generate a new one.

`allowTask` is the channel's own visibility rule, applied after the grant and never instead of it.
The CLI supplies the same `historyAccess` rule the answer path uses: a project digest sees that
project's root conversations, and a personal digest does not silently widen into every project.

`resume` and `generate` refuse with a reason when any check fails. `pause` and `revoke` remain
available to the owning device even after the permission changed, so a person can always stop a
subscription they own.

The timer has no caller grant. It therefore only checks the stored authorization digest, schema
version and context conversation, claims the occurrence, and records a due marker. It cannot
generate a report from a stale grant, because it never reads personal records. After the claim it
re-reads the row, so a pause or revoke that lands in the same tick cannot leave a new due marker
behind. It also pauses a subscription whose context conversation was deleted, merged or
cancelled, or whose project changed.

## Window, traceability and failure modes

- **Window.** Evidence facts and item activities are filtered to the local calendar period before
  rendering and before the stored locator lists are built. A record outside the window is not
  evidence that the period was quiet; the digest's "no dated personal fact" line says only that no
  readable dated record is visible in the window.
- **Traceability.** The digest row keeps the exact render text, counts, `sources`, `evidenceIds` and
  `itemKeys`. `sources` holds reopenable locators (URLs, or a library id when no URL is stored,
  message/task references and record citations), never a reader kind. `evidenceIds` covers the
  facts, open questions, recommendations and gaps actually rendered, bounded to 24. `show` prints
  both lists.
- **Duplicates.** The dedupe key is a stable fingerprint of the rendered content, the cited
  record versions, the locators and the counts, not the clock. Two runs over the same records in
  the same period return one row even on different days. A concurrent insert loses the
  unique-index race and returns the winning row as `deduped`; `subscribe` does the same for a
  concurrent second subscription.
- **Missing records.** A source that is missing, a message that no longer exists or was withdrawn,
  a changed binding and an item whose source version moved all refuse the generation. No partial
  digest is published under an old locator. A reader that is merely unavailable is disclosed in the
  digest's reading-limits section instead, because an unavailable reader is not an empty record.
- **Project isolation.** A project subscription reads only that project's scope, even when the
  caller's grant also holds the personal scope. The CLI derives the project grant from an existing
  project conversation and drops the personal scope before reading.

## Storage

Two tables are created lazily in the existing local SQLite store by `research-digest.ts`:

- `research_digest_subscription` — owner, device, project, context task, cadence, authorization
  digest, permission digest, grant revision, memory revision, schema version, next run, due period,
  status.
- `research_digest` — one `derived` row per generated period/input digest, with the exact text,
  counts and locators. This table is deliberately separate from notes, saved sources, the knowledge
  graph and the evidence ledger. A digest is never promoted to a personal fact.

No files, timers, service definitions or external destinations are created by the module.

## Integration points

- **Existing scheduler:** `src/watch.ts` calls `researchDigestTick(now)` at the end of `watchTick`.
  The daemon already calls `watchTick` from its timer loop, so no second timer or cron is registered.
- **Local CLI:** `src/cli.ts` implements `vic digest preview|subscribe|ls|show|generate|pause|resume|revoke`.
  It builds a full host grant with `grantForContext(null, "full")` only after
  `localDigestOnly()` proves the process is on this host.
- **Future HTTP route (not added here):** a loopback-only route can import the same functions and call
  them with an access object that sets `trustedLocal: true` only for the authenticated loopback
  actor. Do not expose `trustedLocal: true` to a paired remote device. Suggested route bodies:
  - `GET /v1/research-digest` → `listResearchDigests(access, now)`
  - `POST /v1/research-digest/preview` → `previewResearchDigest(input, access, now)`; the access
    grant must already hold the project scope, so a project subscription must come from a project
    conversation's grant rather than from a host-wide grant.
  - `POST /v1/research-digest` → `subscribeResearchDigest(input, access, authorization, now)`
  - `GET /v1/research-digest/:id` → `readResearchDigest(id, access)`
  - `POST /v1/research-digest/:id/generate` → `generateResearchDigest(id, access, now)`
  - `POST /v1/research-digest/:id/pause|resume|revoke` → the matching function.

  The route must keep `src/server.ts`'s existing local/device rules and must not add a network or
  delivery path. The access object must use a grant whose `device` equals the authenticated actor's
  device; for a loopback actor the CLI pattern is `{ ...grant, device: "local" }`, because
  `permissionDigest` does not include the device but `trustedDevice` compares it. `src/openapi.ts`
  would need the corresponding schemas; neither file is changed in this implementation.

## Limitations

- The timer does not auto-generate content. It records that a period is due; a local generation pass
  with a current grant is required. This is intentional: a report generated from a stale grant would
  violate the current-authorization rule.
- The digest is deterministic and local. It does not discover literature, compare new papers or make
  research conclusions. "No readable record" is reported as a gap, never as evidence that nothing
  happened.
- Monthly scheduling is restricted to days 1..28. Weekdays follow the existing Watch convention
  (0 = Sunday).
- Only the local CLI and explicit host code can create or read a subscription. Remote paired devices
  are not supported by this change.
- A project digest needs a readable project conversation. The CLI takes that conversation's grant,
  removes the personal scope, and never widens the host grant into a project; if no such conversation
  exists, preview and show refuse.
- The digest dedupes identical rendered output for one calendar period; it does not merge or
  supersede older rows when the evidence changes. `show` lists the retained rows newest first only
  while the current grant still matches the subscription.
- Tests use an isolated in-memory `Store` and a temporary memory root. They create no host
  subscription, timer or service. `tests/next-digest.test.ts` keeps the original contract and
  `tests/accept-digest.test.ts` covers the calendar boundary, traceability, duplicate races, missing
  source, pause/revoke and project-conversation invalidation.

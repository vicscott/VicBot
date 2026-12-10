# VicBot product roadmap

Status: 2026-12-10. This document is the canonical plan. `docs/vicbot-design.html` is the original
design record and is stale in places (for example it still lists a closed `HarnessId`); read it for
intent, not for current behaviour.

## The product bar

A mature VicBot is a personal memory assistant for researchers: it remembers what you did, why you
decided it, and where to continue, so you spend less time finding material and repeating background.
It is installed as a service, reachable from your phone and laptop, extendable with your own harness,
and honest about what was verified. It keeps the founding constraints: one host, local-first, no
mandatory cloud, no multi-tenant accounts, and the worker never reports done unchecked.

## The core points

Every feature is judged by the same core questions, with capabilities delivered through plugins
around them:

1. **Memory.** Can you remember, retrieve, continue and correct independently of a task type or
   executor? Short-term state records where a conversation stopped; long-term notes and the Library
   record available material and its provenance. The host owns commits, scope and revisions. A
   record is never silently rewritten by a later ledger change.
2. **Context.** What exactly enters a worker's prompt, in what order, with what label and bound? The
   context bundle is explicit and provenance is preserved: person-provided, observed, recalled or
   page text. No adapter may inject unbounded or unlabelled text.
3. **Multiple agents for a task.** Who plans, who works, who checks, and who decides? Routing, team
   roles, handoffs and the independent judge are part of the record. A second agent is added for a
   reason, not as a chat surface.
4. **A durable task.** What survives a client disconnect, a daemon restart or a retry? Tasks and
   their evidence live in the daemon's store; events are idempotent; a report remains readable even
   when its delivery channel does not.
5. **Capabilities as plugins.** Article reading and life workflows are features around the memory and
   task cores, not new cores. A capability declares recognition, permissions, preparation, delivery,
   steps and memory candidates; the host approves, executes, commits and delivers. A bridge (web,
   CLI, Telegram, WeChat) is transport: it authenticates,
   normalizes a message, calls the same intake or task engine at a bounded scope, and delivers a
   report. It does not get its own memory, its own task store, or full trust.

A new feature that cannot say which of these it serves, or that bypasses one of them, is out of
scope until the design changes explicitly.

## Priority: research first, daily work second

VicBot is built around the research and life context its owner accumulates. Research sets the bar for
evidence: an answer is only as good as its sources, so research work must be source-grounded,
traceable and reviewable, and it may run long. Daily work — capture, reminders, briefs, a needs-you
inbox — reuses the same memory, conversations, timers, files and verification rather than growing a
second product surface.

What research-first changes in the plan:

- Citations and a source ledger come before convenience features: every researched claim can be traced
  to a source URL, and harness-reported access dates stay labeled as claims. The observed-source
  ledger, evidence export and claim-level citation extraction shipped as first slices; entailment and
  fetch verification are open.
- Deep-research runs (plan → gather → synthesize → verify) are a first-class task shape, not one long prompt.
- Saved sources are durable objects with provenance; one-box DOI/title/author/topic lookup with
  exact-identifier resolution, at most three confirmable candidates, exact-DOI dedupe and catalog
  metadata shipped, alongside URL-level saving, search and BibTeX/RIS export. Local attachments, PDF
  text extraction and SQLite FTS5 search shipped as the first file slice. OCR, remote file import and
  a file-export policy remain.
- Evidence bundles and exports (Markdown/PDF, BibTeX/RIS) are part of the answer, not an afterthought.
- Scheduled literature scans and recurring briefs use a durable watch table checked by the existing
  timer tick.
- Verification, authority and cost decisions are prerequisites: research trust depends on them.

Daily-work features follow once the research core is trustworthy; they share the same plumbing.

## Where VicBot is today (verified)

- One Bun process serves the web UI, `/v1` HTTP and SSE (`src/server.ts`), backed by SQLite/WAL
  (`src/store.ts`), with pairing codes, device scopes and revocation (`src/auth.ts`).
- Route/effort → harness is manifest-driven (`harness/*.json`, `src/harness/registry.ts`); pi, omp and
  codex are in-process adapters, and third parties can connect any program through the stdio protocol
  (`src/harness/stdio.ts`). `vic harness check <dir|id>` validates a plugin and drives one local
  conformance turn; `vic harness reload` re-scans and publishes a replacement registry without a restart.
- Harness start health is a bounded in-memory breaker: three consecutive start failures (a spawn
  throw with a usable task directory, or an abnormal exit before any meaningful event) pause a harness
  for new selections with a
  30-second cooldown doubling to 10 minutes. Selection falls back to a healthy harness; an explicit
  `@id` fails visibly rather than silently switching; a meaningful event or successful reload clears
  the record; the state is shown in `GET /v1/meta`, `vic harness list` and the UI
  ([harness-plugins.md](harness-plugins.md)).
- Tasks are framed into conversations, run in the background, checked, and reported (`src/engine/*`,
  `src/wake/*`). The web client is vanilla TypeScript (`ui/app.ts`). Web-capable routing exists for
  current-facts questions.
- The task panel's Discussion is reconstructed from the record, not a live transcript, and the Board is
  a read-only supervision surface: a conversation-wide needs-you queue (open cards and waiting
  statuses), an observed bots-and-parts roster (task status, recorded run state, last visible step,
  open cards), per-part conclusions labeled agent claims, latest check attempts, and an explicit
  mark when the 60-task scan truncates the tree. It refreshes on task, status and settled-tool events,
  keeps its scroll position, and resnapshots tasks and cards on SSE reconnect. Agents never receive
  the Discussion or Board in a prompt (`src/engine/team.ts`, `ui/app.ts`).
- The decision queue turns the needs-you view into a person-controlled list across every conversation:
  open cards, waiting tasks without a card, taskless keeper cards and manual decisions, with stars,
  an explicit saved order, inline card answering, add/decide/dismiss for manual items, and a Recent
  list. It is derived on read, so reordering cannot hide a real question; only answering a card or
  resolving a task removes one. Stars and order are personal metadata and never enter a prompt,
  check, verdict, citation or evidence bundle. Reads work on any paired device, writes need standard
  scope, and notify devices may still answer question/approval cards. The Board's needs list follows
  the same order. Caps (200 open cards, 300 waiting tasks, 500 open manual decisions) are reported
  through `truncated` ([decisions.md](decisions.md)).
- A deterministic source ledger and evidence bundle are read from the record and shown on the Board,
  the CLI and `/v1`. Harnesses can report fetches through protocol 1.3 `source` events (URL, title,
  span, access time); those rows stay labeled harness-reported and unverified ([evidence.md](evidence.md)).
- Claim-level citation extraction reads the conversation's final answer deterministically: links and
  answer-defined `[n]` markers attached to a sentence, coverage, uncited claims, an opt-in `citations`
  check, and the same view on the Board, CLI, API and evidence bundle ([citations.md](citations.md)).
- An opt-in `retrieval` check fetches cited public URLs through a narrowly guarded fetcher and reports
  how many return 2xx, plus an advisory lexical overlap; it is reachability, not entailment, and needs
  a full-scope device ([retrieval.md](retrieval.md)).
- A saved-source library is a separate durable table: normalized public URLs, exact-DOI dedupe, your
  notes and tags, copied provenance, optional authors/year/venue/DOI from OpenAlex or Crossref, a
  guarded reachability check that stores no body, local search and BibTeX/RIS export. One box parses a
  DOI, arXiv link, URL, title, “title by author” or author; only a DOI or URL is exact, and a search
  returns at most three candidates to confirm. Reading is open to paired devices, saving and editing
  need standard scope; a non-URL lookup and checking need full scope ([library.md](library.md)).
- Explicit deep-research requests run one of three vetted plans — general
  (scope/evidence/critique), source comparison (criteria/options/counter) or dataset/statistics
  (definitions/data/checks) — then a parent synthesis under a research contract (70% citation coverage
  plus review); evidence parts must cite at 60% before the parent runs. A general request naming 2–3
  explicit sub-questions gets one evidence part per sub-question, with the list pinned in task meta.
  Selection is a deterministic text heuristic, the chosen key is pinned in task meta so renewals
  reproduce it, and there is no chair call or model-invented plan ([research.md](research.md)).
- Chair plans can add a structured discussion after the execution DAG. Independent read-only
  siblings can share a working-directory lease, while writers and browser actions keep exclusive
  access. Discussion admits each round of 2–4 participants plus the chair as a batch, leaves room
  in the root budget for synthesis and checks, and records numbered claims, objections and cast
  changes. After up to three rounds, an accepted synthesis must cite the record and pass review
  on a harness outside the working team. Review assesses whether those claims support the answer.
  Ordinary DAG runs reserve budget individually.
- A requirement change can pause new plan work at the next safe boundary. The chair gets the
  amended requirements, completed results and bounded receipts of prior actions. Unstarted work
  can be replaced and new host or browser actions need fresh authorization. In-progress steps
  keep their pinned brief, and an ambiguous action receipt may still require a person to check it.
- Standing research watches re-run one question daily or weekly on the host clock. Each firing is a
  fresh deep, web-capable root task under a citations-plus-review contract, carrying the previous
  accepted report as a bounded untrusted baseline; occurrences are claimed once, missed slots catch up
  once, overlapping runs are skipped, and the Watch dialog, `vic watch` and `/v1/watches` show a
  pairwise diff of cited sources and citation coverage from the last two completed runs. A bounded
  source memory reads up to 50 recent completed answers to show recurring, new, absent and returning
  cited sources, with first/last run attribution. A watch can opt in to Telegram delivery: a durable
  per-task/per-chat outbox retries through bridge downtime and sends only to allowlisted private chats
  ([watches.md](watches.md)).
- A Telegram bridge long-polls an allowlisted private chat, frames messages into conversations,
  forwards reports and cards at standard scope, and accepts bounded PDF/UTF-8 text documents into the
  same attachment store and intake path as the web composer ([telegram.md](telegram.md)).
- The web client is an installable PWA: manifest, icons and a service worker cache the static shell
  only, never `/v1` or conversation data. Offline opens the shell with an unreachable notice; a
  durable IndexedDB outbox keeps ordinary messages, shows pending/unknown/rejected states and waits
  for an explicit Retry with the original idempotency id. Queue limits and guarded discard are
  transactional, and every row has a revision that a state change or send claim must still match
  (IndexedDB compare-and-set, also without Web Locks). A live send is not rewritten by a reload, and
  a draft typed during the durable write is not erased. Every attempt revalidates the device and
  pins that credential, and a later offline/401/4xx attempt cannot relabel an attempted row as Not
  sent. On the daemon, an ordinary queued say commits its message rows, saved idempotency response
  and memory-file journal in one transaction, then materializes the files and releases notifications
  and worker wakeups; a crash before the commit leaves no file, and one after it is replayed at
  boot. Interrupts are never queued, and an item is bound to the device that queued it. Installation
  needs HTTPS or localhost ([pwa.md](pwa.md)).
- The `/v1` API has a machine contract: OpenAPI 3.1 at `GET /v1/openapi.json`, generated from the live
  route table with every operation's minimum scope, pairing and token rules, error envelopes, SSE
  framing and reconnect semantics, collection caps and additive compatibility. Contract tests fail on
  route, scope, `$ref` or example drift; TypeScript client types come from the standard OpenAPI
  toolchain ([api.md](api.md)).
- Paired clients are scoped and revocable: notify can read and answer cards, standard can do ordinary
  work but not administer devices or plugins, and full can mint codes, reload and revoke. A real-daemon
  regression pairs all three, restarts with local trust disabled, checks each token's observed scope
  and route permissions, and confirms revocation both rejects the token and closes its open SSE
  streams. The web client treats a 401 as authentication loss, not an outage: it clears the rejected
  token, stops stream retries with it, shows a persistent Pair banner, and keeps the offline path for
  a daemon that is actually unreachable.
- Review is fail-closed: no reviewer blocks with a card, a reviewer without a verdict fails the check,
  the same-harness fallback is labeled, command and retrieval checks need a full-scope device, and the
  dollar ceiling is enforced during a run ([verification.md](verification.md)).
- Memory is a host-owned core with provenance: dated short facts and a rebuildable conversation state
  survive archiving and executor changes; long notes carry person/model/plugin/external origin,
  source references, project/global scope, research/life/general area and recall controls. The host
  commits accepted model/plugin candidates, while an explicit “remember…” saves the person's words
  immediately. Corrections retain local revision history and replace later recall. The bundle carries
  task/root facts, conversation state and up to three recalled notes, including newly recalled memory
  in preamble delta turns. Memory browsing, correction, control and revision routes are available;
  the Board shows what an answer used ([memory.md](memory.md)).
- Article reading is the first built-in business capability (`src/capabilities/article-reading.ts`):
  it declares network/Library/memory permissions and owns recognition, preparation, structured
  delivery, stages and memory candidates. The generic engine owns approval, execution, acceptance,
  memory commits and reporting. A temporary life capability exercises the same protocol and generic
  Board fields in automated tests; a permanent life plugin remains future work
  ([papers.md](papers.md#read-and-remember-from-chat)).
- Spend is read-only and honest: delta usage is validated at the adapter boundary, every completed run
  records reported / unreported / legacy-unknown status and any rejected values, and one roll-up counts
  each run once at its conversation root. "Today" is the host-local day by run end; running and
  unscanned older runs are excluded with a visible note. Shown on the Board, the Spend dialog,
  `vic usage` and `/v1/usage` ([usage.md](usage.md)).
- An optional host-wide daily guard (`VICBOT_DAILY_CAP`) stops new runs at recorded spend plus
  conservative holds for cost-unknown, legacy, orphaned and in-flight runs. A hold is the greater of
  the run's admitted ceiling and the dollars it already reported, so a crash or a cost-silent harness
  cannot erase the day; a run stopped before its harness started holds nothing, and a truncated day
  scan admits nothing. One admission point covers worker, reviewer, chair and tune runs, the remaining
  allowance clamps each admitted run's dollar ceiling, queued work resumes at local midnight, and a
  bad value refuses startup. It is a budget stop, not a provider bill and not the task-budget card's
  Extend path ([usage.md](usage.md)).
- Self-iteration is bounded by approval: three recent failures start at most one read-only, quick
  review (seven-day cooldown, one review at a time, evidence reviewed once); its answer must name one
  proposal with a checkable done-when and becomes a proposal card. Create starts a separate root task
  in its own folder with a fresh budget and the done-when as a judge check; Keep writes a long-term
  note; Dismiss starts nothing. No path edits the running install or changes memory, trust or budgets
  without the existing gates ([self-iteration.md](self-iteration.md)).
- Editing safety has a first step: an opted-in task captures its working folder before each worker run,
  stores bounded content-addressed blobs, and reports added, deleted and modified paths after the run.
  Captures and rescans run on a worker thread, so a large folder does not hold the daemon's event
  loop; cancelling a run or shutting down aborts the scan before a harness starts. An incomplete
  capture stops the run and offers retry without snapshots; contents and hashes never reach the API.
  A read-only restore preview compares the capture with the folder now, verifies every content blob
  a write would need, and reports writes, deletes, new and removed directories and blockers without
  changing anything. Applying a restore is not implemented ([snapshots.md](snapshots.md)).
- A read-only **System health** view is one place to ask whether the daemon is well: runtime identity and uptime, memory, database/WAL/event-log sizes, live record and queue counts, harness probe/breaker state, and today's spend guard (`GET /v1/system`, `vic status`, the sidebar Status dialog). A separate full-scope route returns the newest 256 KiB of sanitized event-log records, re-redacted on read; rotated files, OS crash dumps and absolute paths are not exposed ([system.md](system.md)).
- `vic doctor` is a read-only preflight for a host or client: Bun version, daemon health, authenticated
  actor and scope, harness availability and route mapping, data-directory permissions, lock and event
  log presence, service-file presence and listener scope. It uses bounded, non-redirecting probes;
  never opens the lock, probes plugin code or queries the manager; and skips this machine's local
  checks when `VICBOT_URL` is remote. `--json` is stable for scripts ([doctor.md](doctor.md)).
- `bun run build` creates one self-contained executable. The web shell, templates, first-party
  harness manifests and bundled packs are embedded; user plugins still load from
  `$VICBOT_HOME/harness`. A compiled build runs snapshot jobs in a child process, and the PDF and
  browser helpers are internal subcommands. A macOS/Bun smoke test builds and boots it outside the
  checkout; Linux and Windows builds are not exercised ([daemon.md](daemon.md#single-file-build)).
- 1,078 tests pass on macOS with Bun 1.4.2 (`bun test`, `bun run typecheck`).

## Workstreams

### 1. Daemon lifecycle — foundation done

Delivered:

- Exclusive per-data-directory lock, acquired before any recovery or mutation; a second daemon exits 2
  (`src/daemon/lock.ts`).
- `SIGTERM`/`SIGINT` drain with a bounded grace period; the listener stops accepting and mutations
  return 503; killed harnesses and hanging startup probes are awaited (so the next boot cannot race a
  survivor in the same working root); WAL checkpoint, lock release, exit 0 (`src/daemon/lifecycle.ts`).
- Explicit production mode: Bun's development server is off unless `VICBOT_DEV=1`.
- `/healthz`, version in `/v1/meta`, `vic version`.
- `vic service print` generates systemd, launchd and Task Scheduler definitions with the environment
  (including `PATH`) baked in, and registers nothing. `vic service install|status|uninstall` adds an
  explicit `--yes` plan/execute path, a read-only state query, an injectable command runner and a
  conservative removal that never deletes `$VICBOT_HOME` (`src/service.ts`, `tests/service.test.ts`).
- Regression tests: lock exclusivity, simultaneous-start ownership, corrupt-lock diagnosis, second-daemon
  refusal, SIGTERM restart with a persisted task, SIGKILL mid-task recovery with an orphaned run, a hanging probe stopped with the
  daemon and its descendants, and a SIGTERM-resistant harness drained and killed (`tests/daemon.test.ts`,
  `tests/lifecycle.test.ts`, `tests/process-tree.test.ts`). See [daemon.md](daemon.md).
- Harness, probe, command-check, conformance-check and PDF-extraction children run in their own
  process group on POSIX; cancellation, timeout and shutdown signal the tree while the direct child is
  running. Once it exits, no group signal is sent because the group id may be reused; descendants that
  outlive a clean exit are outside the guarantee. The exit state is a reuse-reduction guard, not an
  atomic identity check. Windows uses `taskkill /T` best-effort with a bounded synchronous timeout and
  is not yet exercised; a completed call does not prove tree termination.
- Structured JSONL lifecycle/background events at `$VICBOT_HOME/logs/vicbot.jsonl`, with bounded size
  rotation, private files, best-effort recursive credential redaction and a one-warning failure path
  (`src/log.ts`, `tests/logging.test.ts`).

- Compiled single binary delivered (`bun run build`): the web shell, templates, first-party
  harness manifests and bundled packs are embedded, snapshot jobs use a child process, and the PDF
  and browser helpers are internal subcommands. `tests/compiled.test.ts` builds and boots a binary
  outside the checkout on macOS ([daemon.md](daemon.md#single-file-build)).
- Windows and Linux target-host smoke tests, including process-tree cleanup and the compiled
  snapshot child (POSIX group cleanup is exercised; Windows `taskkill /T` is not).
- CI matrix on Linux, macOS and Windows: test, typecheck, compiled-binary smoke.

### 2. Remote clients — installable shell delivered, push next

Today: any browser on a paired device, an installable PWA shell over HTTPS or localhost, the CLI, an
allowlisted Telegram private chat, and an opt-in WeChat Official Account callback. The Telegram bridge
is outbound-only (long polling), so it needs no public endpoint; the WeChat adapter uses a separate
callback listener behind the operator's own HTTPS proxy. Both are standard scope. Telegram reports
back in chat; WeChat reports back in chat only on a verified enterprise account, otherwise the report
stays in VicBot.

Delivered:

- **Installable PWA shell.** Web manifest, 192/512/maskable and Apple icons, standalone display,
  safe-area and touch layout, install prompt and an offline banner. The service worker caches only
  static shell assets and the shell document — never `/v1`, SSE, tasks, evidence or tokens — and
  unregisters itself under `VICBOT_DEV=1`. Installation needs HTTPS or localhost; offline opens the
  shell with a clear unreachable notice ([pwa.md](pwa.md)).
- **Durable message outbox.** Send writes the complete request and original idempotency id to
  IndexedDB before the network call. The UI shows Not sent, Sending, Delivery unknown, Not accepted
  and Needs attention separately; an offline reload keeps the row; Retry is manual and reuses the
  same id. A lost or malformed response is labeled unknown, not failed, and a later offline/401/4xx
  attempt cannot relabel an attempted row as Not sent. Every attempt revalidates `/v1/meta` and pins
  that credential for its send, so another tab re-pairing cannot replay an old item under the new
  device. Queue bounds, revision-checked state changes and guarded discard are transactional; a live
  send is never rewritten by a reload or discarded from another tab, and the composer is preserved
  when a newer draft was typed during the durable write. Interrupts are never queued, and no token is stored. A
  browser without working IndexedDB stops Send, keeps the composer, and asks separately before a
  one-off direct send ([pwa.md](pwa.md)).
- **Composer recovery across a same-tab reload (delivered).** Unsent text, quote, uploaded
  attachment chips and New-conversation options are kept per destination in `sessionStorage`, bound
  to the device id, bounded and validated, and restored after a reload. Deleted files, a missing
  conversation or a missing quoted row are called out; a send finishing after a destination switch
  does not clear or resurrect the wrong draft (also while its outbox write is delayed), a failed
  direct send returns to its origin draft, and a dead file is rejected by the daemon with the message
  kept in the outbox. VicBot does not synchronize tabs. Same tab only — not cross-device
  sync, and closed-tab recovery is not guaranteed
  ([pwa.md](pwa.md)).
- **WeChat Official Account adapter.** A separate opt-in callback listener, signature/AES
  verification, flat-XML parsing with DTD rejection, OpenID allowlist, message-id dedupe, passive
  replies, optional customer-service reports, and an opt-in best-effort `mp.weixin.qq.com` article
  reader that saves a paper only when the article exposes one. Customer-service reports are limited
  to verified enterprise accounts; a personal-subject 公众号 is passive-only. Mock- and
  loopback-tested; live account setup is the remaining operator step ([wechat.md](wechat.md)).

Next:

- Revisit the share target now that composer drafts survive a same-tab reload. It still needs an
  intake that owns the share navigation without losing the draft, quote, attachment chips or
  destination conversation, and multi-tab intake ownership. A prototype staged a shared page as a
  reviewed draft in desktop Chrome but was withdrawn: a share POST could navigate away an unsent
  draft, and its one-slot intake raced across tabs. The design must stay source-agnostic for posts
  from WeChat, 小红书, X and Bilibili.
- Telegram PDF/UTF-8 text documents in are delivered through the existing attachment store, with a
  bounded download, preflight limits and mocked-API tests. Voice notes, photos, audio/video and
  evidence files out remain. A second official callback adapter (WeCom or QQ) can follow the WeChat
  shape; it should keep the same allowlist, standard scope and separate-listener rules. Unofficial
  personal-account bridges are explicitly out of scope.
- Push for research completion and new cards: root task done/blocked/failed and new cards, with an opaque
  id only, quiet by default, per-device opt-in. Never put a token or approval authority in a payload.
- **Documented `/v1` contract (delivered).** OpenAPI 3.1 is served at `/v1/openapi.json`, generated
  from the live route table and contract-tested for route/scope/ref/example drift; [api.md](api.md)
  covers auth, scopes, errors, SSE, caps and compatibility. TypeScript types are generated with the
  standard OpenAPI toolchain. A checked-in generated type package and a native shell remain; native
  apps are a later, separate decision.
- TLS guidance for private networks is documented ([pwa.md](pwa.md)); there is still no built-in TLS.

### 3. Research core (first)

Goal: a research answer you can check and reuse end to end.

Delivered (first slice, read-only):

- **Observed source ledger.** URLs recorded in a conversation's tool inputs and answers, normalized,
  deduplicated and attributed to tasks, with host, Markdown-label title, tools, first-seen date and an
  excerpt. Shown on the Board; `GET /v1/tasks/:id/sources`; `vic sources <id>`. For observed-only rows
  it is explicitly not a fetch log: tool results are not stored, so access dates and quoted spans do
  not exist.
- **Harness-reported sources (protocol 1.3).** A plugin can emit `source` events with URL, title,
  span and access time. They merge with observations into one row and are labeled **reported fetched
  (unverified)** in the UI, CLI and export. The ledger records the claim; it does not fetch or check it.
- **Evidence bundle.** Question, answer, tasks, runs, checks with best-effort reviewer attribution,
  sources with stable URL-derived citation keys, declared artifacts, open questions and the last
  verdict event; JSON, Markdown, BibTeX and RIS. Bibliography exports include only complete URLs and
  infer no authors or publication years. A self-contained **HTML reading copy** carries the answer,
  claim citations, sources, checks and record into one printable document; it has no scripts or
  remote assets, escapes recorded text, links only validated HTTP(S) URLs, and is not a generated
  PDF. `GET /v1/tasks/:id/evidence?format=html`; `vic export <id> --format html`; Board **Reading
  copy** button. See [evidence.md](evidence.md).
- **Claim-level citation extraction.** The final answer is split into claims; a claim is cited only
  when a URL or an answer-defined marker is in the same sentence. Coverage, unresolved markers and
  every uncited claim are shown on the Board, `GET /v1/tasks/:id/citations`, `vic citations <id>` and
  the evidence bundle (format 1.2). An opt-in `citations` check fails below `minCoverage`; no claim is
  ever guessed from ledger order, and no entailment is claimed ([citations.md](citations.md)).
- **Retrieval check (opt-in).** A `retrieval` check fetches the cited public URLs — http(s) on ports
  80/443 only, private and local addresses refused, redirects revalidated — and passes when a share of
  them return 2xx. It reports an advisory lexical overlap but never calls that support. Needs a
  full-scope device; bodies are not stored ([retrieval.md](retrieval.md)).
- **Support check (opt-in).** A `support` check fetches the cited pages, sends bounded excerpts to a
  fresh verify-role reviewer, and requires a strict per-claim `<support>` JSON block. The daemon selects
  the claims and computes the share of `supported` claims; partial, unclear, uncited and unreadable
  claims do not count. Missing or malformed output fails closed, a missing reviewer blocks, and the
  result is labelled model judgement, not proof. Needs a full-scope device; no body is stored
  ([support.md](support.md)).
- **Deep-research shape (v2).** Explicit deep-research and literature-review requests skip the chair and
  run one of three vetted templates — general (scope/evidence/critique), source comparison
  (criteria/options/counter) or dataset/statistics (definitions/data/checks). A deterministic text
  heuristic picks the template and the key is pinned in task meta so renewals reproduce it. A general
  request that names 2–3 explicit sub-questions (numbered lines, or bullets that are all questions)
  splits its evidence part into `evidence-1..N`, pinned in `meta.researchFanout`; a single item, 4+ or
  a non-question bullet list falls back to the single evidence part. Citation gates apply to every
  evidence part. All parts are handed to the parent as separate envelopes; the parent writes one
  synthesis under the research contract (70% coverage plus a judge review). Shown as ordinary parts,
  checks and citations on the Board. Plans are vetted templates, not per-question inventions
  ([research.md](research.md)).
- **Domain packs for research fields.** A local-first market of declarative packs: a specialist persona,
  task-matched skills, curated reading and tool links, with bundled scRNA-seq, brain MRI, spatial
  transcriptomics, genomics-variants and biostatistics packs plus user packs under
  `~/.vicbot/packs`. Pack selection is deterministic (a required domain tag plus a local hashed-vector
  score), capped at two packs and two skills, pinned in task meta and inherited by children. The block
  is bounded (2,600 chars), labelled installed guidance rather than evidence, and cannot change trust,
  budget, checks or verdicts. Install/enable/remove are standard scope because no pack code runs;
  reading is open to notify devices; local packs are validated and their problems surfaced
  ([market.md](market.md)).
- **Attachments and local full-text search.** PDF, Markdown, text, CSV and JSON files are stored
  content-addressed under `~/.vicbot/attachments`, extracted on the host (PDFs in a killable child
  process) and indexed with SQLite FTS5. A message claims up to 10 files; the conversation is capped
  at 20; the store at 2,000 files/2 GiB/100M extracted characters. Workers get a bounded manifest and
  up to six untrusted excerpts; reviewers, chairs and support checks get none. The Board and Files
  dialog show provenance and search snippets; removal is explicit. No OCR, no network, no age-based
  deletion ([attachments.md](attachments.md)).

Next:

- **Support calibration.** The opt-in support check now asks a reviewer to read bounded excerpts, but
  it needs calibration on real reports: how often excerpts omit the decisive sentence, how reviewers
  treat partial support, and whether the default 60% threshold is too strict or too loose. Keep it
  labelled model judgement, not proof. Harness-reported spans are still not checked against the page;
  the splitter is heuristic, so coverage remains a prompt for review, not a grade.
- **Adaptive research plans (bounded fan-out shipped).** Three vetted templates are selected
  deterministically and pinned in task meta, and a general request with 2–3 explicit sub-questions
  fans out its evidence part, also pinned. Next: calibration of the selector and the sub-question
  extractor on real questions (both are keyword/format heuristics and can misread an outline), and
  more templates where questions warrant them.
- **Domain-pack breadth and authoring.** Five bundled packs prove the surface; the next step is a
  larger curated catalog, more field-specific reading and skills, evaluation of matching on real
  requests, and a documented authoring loop with `vic market check`. A remote registry, automatic
  install and executable pack content stay out of scope ([market.md](market.md)).
- **Longer retention and file coverage.** Saved sources now dedupe by normalized URL or exact DOI;
  attachment bytes are deduped by SHA-256. Attachment retention is still a bounded quota plus explicit
  deletion; a documented age/export policy, OCR for scanned PDFs and dataset formats are next. The
  CLI upload path is delivered: `vic run` and `vic say` take a repeatable `--attach`, preflight every
  file, re-open it non-blocking and refuse a FIFO, resized file or replacement inode, and claim the
  uploads through the same API.
- **Reading copy.** BibTeX/RIS for the saved-source library and conversation evidence shipped, with
  stable URL-derived keys; saved sources can now carry catalog authors, year, venue and DOI. A
  print-ready HTML reading copy shipped; a generated PDF file (rather than browser Print → Save as
  PDF) remains open.
- **Longer-term source history (bounded source memory shipped).** Watch source memory now covers up
  to 50 recent completed answers: recurring, new, absent and returning cited URLs, with first/last run
  attribution. Per-watch Telegram delivery is also in. PWA push, a per-watch chat picker, a page-content
  change detector and history beyond the 50-run window remain. Absence is still about the answer, not
  the page.
- **Measures:** time to first useful source, sources per answer, citation coverage, verification pass rate.

### 4. Verification, authority and cost — review is fail-closed

Delivered (see [verification.md](verification.md)):

- **No silent review pass.** No installed reviewer blocks the task with a "needs a reviewer" card and a
  failed check; a reviewer that files no verdict fails the check; the same-harness fallback remains a
  documented, labeled exception rather than independence.
- **Standard-scope authority.** `cmd`, `test`, `retrieval` and `support` checks act from the host —
  commands as the daemon user, retrieval/support as network egress — so only a full-scope device can
  set them. Standard devices keep file, citations, judge and human checks and ordinary cards.
- **Per-run cost ceiling.** The dollar share of the root budget is enforced from `usage` events during a
  run, alongside tool calls and minutes; the root is charged for review runs too.
- **Windows checks.** Checks pick `/bin/sh -c` on POSIX and `%ComSpec% /d /s /c` on Windows at run time.
- **Memory core and chunked recall.** The host maintains short facts plus a rebuildable conversation
  state, merging archived facts/progress/told notes when restoring a stale snapshot. Long notes carry
  provenance, source references, area, scope and recall controls; corrections replace the current
  body and retain local history. The bundle includes current state and newly recalled notes even in
  preamble delta turns. Key/subject matches arrive whole; other notes arrive as bounded FTS5 chunks
  with shared terms named. Model/plugin writes wait for acceptance, while explicit person memory is
  committed by the host (`src/memory-commit.ts`, `src/conversation-state.ts`,
  `src/wake/memory.ts`, `src/context/bundle.ts`, `docs/memory.md`).
- **Usage honesty and spend view.** Usage messages are deltas. Values are validated before they reach
  the transcript, run totals or budget: finite, non-negative, and bounded per message. A malformed
  message stops the run and blocks the task, so a rejected amount can never reduce spend, poison a
  root budget or slip past the dollar ceiling as zero. Each run records `usageReported`, an event count
  and its issues as the messages arrive; no report is **unreported**, zero cost is a real report,
  tokens without dollars (codex) are **cost unknown**, and runs from before the flags stay **legacy
  unknown**. The read-only roll-up sums runs once at their root (never `task.cost` plus
  `root.used.cost`), includes review runs, uses run end time and the host-local day, excludes runs in
  flight, scans at most 20,000 run rows with the conversation filter applied before the limit, and says
  when older spend is left out. Board Spend section, global Spend dialog, `GET /v1/usage`,
  `GET /v1/tasks/:id/usage`, `vic usage` ([usage.md](usage.md)).

Next:

- **Restore a workspace capture.** Capture and change review are delivered, but there is no rollback.
  Restore needs the cwd lease, a safety capture of the current tree, path/type conflict checks and a
  confirmed full-scope action; excluded dependency and VCS metadata stay outside it.
- **Provider-side spend control.** The daily guard is a recorded-spend stop, not invoice
  reconciliation or a provider hard limit. A final unreported increment can still exceed it.

### 5. Plugin harness — boundary exists, kit is next

Today: stdio plugins are discovered from `~/.vicbot/harness` (flat manifests or `<name>/harness.json`
folders), validated, probed and selected like first-party harnesses; relative commands resolve against the
manifest; the example plugin is tested end to end (`examples/harness-echo`, `tests/plugin.test.ts`).
`vic harness init <dir> [--id id] [--name name] [--lang bun|python]` writes a starter manifest,
protocol-validated stdio plugin and README in Bun/TypeScript (default) or standard-library Python 3,
refuses an existing destination (including a broken symlink), and never runs or overwrites the
result; `tests/harness-scaffold.test.ts` drives both generated plugins through conformance where the
runtime is available. `vic harness check <dir|id>` runs a local conformance pass — manifest, stdio entry, probe, an
input-tolerance session (invalid JSON, `null`, scalar, array, missing/unknown type, invalid
`turn.prompt`) with a 64-line/1 MiB aggregate output bound and late-output inspection through stdin
close and the 1 s exit wait, a 1 MiB UTF-8 stdout line cap, then a strict wire turn in a temporary
directory: ready/session ordering, a non-empty answer chunk, explicit done, protocol-only stdout and
no error through done, an approval request denied with a checked id, and a zero-code exit after
stdin close. `tests/harness-check.test.ts` covers the fixtures, a late answer, the per-line and
aggregate bounds, multibyte byte counting and chunked lines. Optional `--no-run`, timeout and JSON
output. `vic harness add/remove` manage the user directory without the daemon: add validates the
manifest, refuses built-ins, in-process entries, symlinks, special files, oversized or odd manifests,
broken/escaping relative commands and a harness directory inside the source tree; it previews until
`--yes`, stages the copy, and only replaces a destination whose own manifest claims that id; remove
archives under `.removed/` rather than deleting and validates each target. The scanner ignores
dot-prefixed staging, backup and archive entries. `vic harness
reload` (full-scope `POST /v1/harness/reload`) re-scans and re-probes, publishes the replacement
atomically, serializes concurrent reloads, preserves the old registry on a build error, and leaves
running tasks on their original adapter. A bounded in-memory start-failure breaker pauses a harness
after three consecutive failures, falls back for ordinary selection, refuses a designated `@id`
visibly, and clears on a meaningful event or a reload. See [harness-plugins.md](harness-plugins.md).

Next:

- Malformed-input fixtures, the UTF-8 stdout line bound, the aggregate fixture output bound and
  late-output inspection are delivered. Approval denial transport and the post-`done` stdin-close
  exit are covered; whether a plugin obeys a denial, and whether it honors its declared
  sandbox/network policy, still need a manual pass.
- The author kit is delivered in two starter shapes: Bun/TypeScript and standard-library Python 3.
  `vic harness init` creates a valid starter without overwriting, and each generated plugin passes
  conformance where its runtime is available. Next: an example that exercises sources, tools and
  approvals, more runtimes, and feedback from real third-party authors.
- Decide and document what manifest declarations mean: they are advisory for stdio plugins, not a sandbox.
  Signing or sandboxing third-party harness is out of scope until there is a threat model.
- Research harnesses are the first showcase: a literature-search harness and a data-analysis harness.

### 6. Daily work (second)

Only after the research core is trustworthy:

- Needs-you inbox across conversations (Linear-style), with quiet mobile push.
- Quick capture and reminders that reuse the conversation framing.
- Personal routines and briefs (non-research), on the existing timers.
- `vic doctor` and the read-only System health view (with a bounded, sanitized event-log tail) are
  delivered; OS crash dumps, snapshot restore apply, and app-wide command-palette actions remain.

## Features worth borrowing

### Research

| Feature | Borrowed from | Effort | Why it fits |
|---|---|---|---|
| Source ledger + inline citations | Perplexity, OpenAI/Gemini Deep Research | M | Research answers must be checkable. |
| Claim support check | NotebookLM grounded citations, Elicit | M | A reviewer reads cited excerpts and labels each claim; model judgment, not proof. |
| Deep-research task shape | OpenAI/Gemini Deep Research | L | Plan → gather → synthesize → verify as a contract, not a prompt. |
| Domain packs (bots, skills, reading) | ChatGPT GPTs, Claude Skills, Cursor rules | M | A field-specific working style without executing third-party code. |
| Grounded project notebook | NotebookLM | M | Notes tied to their sources, stored locally. |
| Local source library + FTS5 | Zotero, Obsidian | M | PDFs and datasets stay on the host and stay searchable. |
| Scheduled literature scans | Google Scholar alerts, ChatGPT Tasks | S | Weekly arXiv/PubMed briefs; delivered as standing watches. |
| Evidence bundles + print-ready reading copy + BibTeX/RIS export | Devin replay, Zotero export | S | Reviewable artifact; usable in writing; the HTML reading copy prints to PDF in the browser. |
| Attachments, datasets and artifacts | ChatGPT attachments, Code Interpreter | L | Analysis needs files in and artifacts out. |
| Data-analysis runs | Jupyter, Claude Code | M | Python/R through a harness with kept artifacts. |

### Daily work and platform

| Feature | Borrowed from | Effort | Why it fits |
|---|---|---|---|
| Telegram bot client | Telegram Bot API, self-hosted agents | S | A phone client with no app store and no public webhook; text, commands and PDF/UTF-8 documents in; delivered, mocked API only. |
| Quiet mobile push | Linear/Slack mobile, GitHub mobile | L | Background completion is the product. |
| Installable PWA + composer recovery, share-to-VicBot next | ChatGPT/Claude installable apps, Slack PWA | M | Installable shell, durable outbox and same-tab composer recovery delivered; share intake withdrawn until it can preserve draft, quote, files and destination and own concurrent intake. Push remains. |
| Needs-you inbox | Linear Inbox, GitHub notifications | M | Cards and blocked tasks across conversations in one place. |
| `vic doctor` | `flutter doctor`, `brew doctor` | S | Delivered: read-only preflight for Bun, daemon health, auth, harness, data permissions, lock, logs, service file and listener scope. |
| Health console + crash logs | Home Assistant System Health, Tailscale status | M | Read-only System dialog, `vic status` and `/v1/system` delivered with a bounded sanitized log tail; OS crash dumps remain. Debuggable without SSH. |
| Snapshots, restore, upgrade rollback | Home Assistant snapshots | M | Safe upgrades; complements the shutdown checkpoint. Read-only restore preview delivered. |
| Usage ledger + spend view; daily cap | Claude Code `/cost`, Cursor usage | M | Unattended work needs a visible budget; spend view and the optional host-wide daily guard delivered. |
| Personal routines and briefs | ChatGPT Tasks, Claude Code scheduled tasks | M | Uses the existing timer table. |
| Search + command palette | Linear ⌘K, ChatGPT search | M | Delivered first slice: local FTS5 over conversations and messages, a ⌘K dialog, and bounded context loading for old hits; app-wide actions and other stores remain. |
| Harness author kit + conformance | MCP SDK/Inspector | M | `vic harness init` (Bun/TypeScript or Python 3 starter manifest, plugin and README; never overwrites), `vic harness check` (incl. input-tolerance fixtures, bounded fixture output and a stdout line bound), `add`/`remove` and full-scope reload delivered; denial obedience and policy enforcement remain manual. |
| Harness health and failover | Kubernetes probes | S | A broken installed CLI degrades instead of blocking every task; delivered. |
| Documented `/v1` contract + generated clients | Stripe/OpenAI API reference, OpenAPI | M | Native shells without reading the server. |
| Managed service | Tailscale/Homebrew services, Ollama | L | Delivered: config generation plus explicit `--yes` install/status/uninstall; actual manager execution still needs a target-host smoke test. |

Deliberately **not** planned: a required cloud relay or vendor account, accounts/seats/multi-tenancy,
a public listener or permanent share links, clients that execute tasks or own state, per-bot chat
surfaces, a notification firehose, phone-home telemetry, Kubernetes/Postgres/brokers, an auto-installing or
remote marketplace, executable domain packs, cloud embeddings, five divergent native clients, or
seat-based billing.

## Sequence and exit criteria

| Slice | Content | Exit criteria |
|---|---|---|
| 1 (this) | Lock, drain, health, service print, plugin user dir + example + spec, roadmap | `bun test` green; exactly one owner under simultaneous starts; SIGTERM exits 0 and restarts; docs reviewed |
| 2 | PWA + push groundwork + `/v1` contract; Telegram bridge delivered (long poll, allowlist, reports, cards) | Installable on iOS/Android over a private network; a completed task reaches a locked phone; API doc builds; Telegram exercised against a real bot |
| 3 | Research core: observed source ledger, harness-reported source events, evidence bundle, claim-level citation extraction, retrieval and model-judged support checks, a bounded deep-research shape with three vetted plan templates selected deterministically and pinned per task, bounded sub-question fan-out for general plans pinned in task meta, standing watches with a prior-report baseline, pairwise cited-source/coverage diff, bounded source memory across recent runs and per-watch durable Telegram delivery, and a URL-level saved-source library with BibTeX/RIS export delivered; support calibration, selector/fan-out calibration, page-content change detection, PDF bundle export, OCR and file-export policy remain | A deep-research request runs its selected template (or its pinned sub-question split) and ends in a cited, reviewed synthesis; a watch starts a fresh cited run on schedule, compares with the previous accepted report, shows what cited sources and coverage changed and which sources recur, return or are absent, and can deliver its report to allowlisted Telegram chats; opt-in checks can fail a weakly cited or unsupported answer; support calibration still open |
| 4 | Verification, authority and cost decisions — review fail-closed, scope rules, per-run cost ceiling, Windows shell, host-owned memory with provenance/corrections/recall controls, usage honesty, the spend view and the optional host-wide daily guard delivered; workspace capture and restore preview delivered, restore apply remains | A review that cannot run never passes; command checks need full scope; a run stops at its dollar ceiling; accepted model/plugin answers and explicit person memory follow separate commit rules; corrections control later recall; spend is readable and missing usage is never shown as free |
| 5 | Plugin kit (`init`, conformance), reload, add/remove, failover, research harness examples | A generated starter passes conformance, and a third-party plugin loads without editing the repo |
| 6 | Daily work: inbox, capture/reminders, routines, usage view, doctor, snapshot restore preview; personal-memory continuation/correction core and article-reading capability delivered | A week-old continuation through a new entry point restores the right state and source, allows correction, and keeps research/life/project scope; article and life capabilities reuse the same host-owned memory and Board contract |
| 7 | Compiled binary + CI matrix + upgrades | Binary boots with no source tree on all three OSes; CI green; upgrade/rollback documented |

Slices 3 and 4 are both prerequisites for unattended research. Their cores are now in: sources are
reported and exported, claim sentences carry their citations, an opt-in support check reads bounded
excerpts, a review or support check that cannot run never passes, and model/plugin memory follows
host-owned acceptance and correction rules, and spend is readable with missing usage labeled instead
of estimated. Support calibration,
editing safety remain before unattended research is safe to leave running; the optional daily guard
covers the recorded-spend stop, within its documented reporting limits.

## Verification status

| Area | Verified here | Unverified |
|---|---|---|
| Daemon lock/drain/recovery | macOS, Bun 1.4.2, automated (incl. hanging probe and stubborn harness) | Linux, Windows |
| Service definitions | Generated and inspected; quoting and environment unit-tested | Actual registration on any OS |
| Stdio plugin protocol | Example plugin, `harness init` starter (overwrite/symlink refusal, generated plugin passes conformance), manifest/probe/strict one-turn conformance with failure fixtures, input-tolerance fixtures (invalid JSON, `null`, scalar, array, missing/unknown type, invalid prompt), late-output inspection, a 1 MiB stdout line bound with the byte count checked on multibyte text, a 64-line/1 MiB aggregate fixture bound, chunked lines, atomic serialized reload with active-run preservation; automated | Third-party behaviour under load, whether a plugin obeys a denial, declared sandbox/network enforcement |
| Web UI / PWA | Board sources and claim-citation panels typechecked; manifest/icons/worker served and content types checked; worker active on localhost; shell cache contains no `/v1`; offline reload served the cached shell; composer drafts restore text, quote, files and target across a same-tab reload, with live and missed deletion warnings, a dead-file send rejected into the outbox, sends finishing after a destination switch (including during a delayed outbox write), failed direct-send recovery, two-tab isolation, Send clearing and re-pair cleanup; automated plus a browser run | The install prompt, phone layout, HTTPS proxy install, closed-tab recovery, cross-tab or cross-device draft sync, a share target, push |
| Research core | Source ledger (observed + harness-reported), protocol 1.3 source events, evidence bundle, claim-level citation extraction, the opt-in retrieval check and the opt-in support check: extraction/normalization/merge, reviewer attribution, API content types, empty-state honesty, guarded fetch, automated; three vetted research templates with deterministic selection, stored-key pinning, bounded/independent/valid plans, bounded sub-question fan-out validation and extraction, and general, fan-out plus comparison flows through the null harness; UI bundle builds | Support calibration on real reports (retrieval proves reachability only; support is model judgement), template/selector and fan-out extraction on real questions, PDF export, visual UI check |
| Saved source library | One-box DOI/arXiv/URL/title/author/topic parsing, exact DOI and URL resolution, at most three ranked candidates, OpenAlex with Crossref DOI fallback, cached/single-flight lookup, sanitization, URL and exact-DOI dedupe, fill-only metadata, edit panel, search/tags, guarded check statuses with no body persistence, BibTeX/RIS metadata export, API scope rules; automated plus an isolated live OpenAlex DOI/title/topic smoke and a browser run (title and DOI lookup, save, edit, three-candidate topic search) | A live Check link against real sites, provider behavior under sustained rate limits |
| Attachments and FTS5 | Text/PDF upload and extraction in a child process, whole-file UTF-8/NUL validation, FTS5 triggers and snippet search, untrusted worker-only prompt gating, per-message/conversation/store quotas, dedupe and shared-blob deletion, task binding and reframe safety, withdraw release, startup reconciliation and orphan sweep, API scopes, old-database migration; automated plus a browser run | OCR and scanned PDFs, CJK interior-fragment matching, files near the caps, Linux and Windows hosts |
| Support check | Claim/page selection, bounded excerpts with angle brackets neutralized, strict parser failures, daemon scoring, no-readable-page and malformed-output fail-closed paths, no-reviewer block, contract bounds, full-scope authority, check order, fake-harness pass/fail and no page-body persistence; automated | Reviewer calibration on real pages and long reports, prompt-injection resistance in the wild, browser visuals |
| Telegram bridge | Allowlist/refusal, commands, framing, cards, report forwarding, splitting, PDF/text documents through the attachment store with bounded download, preflight size/type checks and ownership checks; mocked API, automated | Voice/photo/audio input, a real bot token, real Telegram delivery, rate limits, large live downloads, restart replay against the live API |
| Verification, cost, authority | Fail-closed review and blocked card, verdictless review failure, per-run cost ceiling, contract scope guard, platform shell selection; automated | A Windows host, a provider-side invoice |
| Usage and spend | Delta summing and missing-versus-zero cost in `execute`, present-but-non-numeric cost rejected rather than masked as unknown at the stdio and pi adapters, stop-and-block on negative/non-finite/implausibly large values, mid-run persistence of reporting flags and issues, one-count-per-run root attribution with child and review runs, scoped query before the scan limit, run-end local-day boundary, running/legacy/cost-unknown/partial/truncation labels, notify-scope API and 404, meta capability; automated. Browser run on an isolated daemon: empty and one-run Spend dialog (reported zero), Board spend section matching the dialog, 200s on both usage routes, no console errors | Real provider bills, long histories near the 20,000-run scan cap, browser rendering of legacy and cost-unknown records |
| Memory provenance and RAG | Dated short facts read back per task/root, host-owned conversation state restored from archived facts/progress/told notes, provenance and source references, project/global and research/life/general isolation, corrections and recall controls with revisions, explicit-person versus accepted-model/plugin commit timing, newly recalled notes in preamble delta turns, exact key/subject matching with the whole note in the bundle; automated | Relevance quality on a large real note library, long-run caps, a week-old real-user continuation through another entry point |
| Long-term memory chunks | 900-character chunks with overlap and boundary splitting, FTS5 BM25 over stems and CJK bigrams, content-only recall with shared-term reasons, exact-match whole notes, bounded prompt catalog, `manifest.json` with hashes/chunk counts/index status, refresh after an external edit, fallback scan when the index is unreadable or empty, unrelated-note exclusion, browse/search plus correction/control/revision routes, `vic memory`, paper recall through the same chunk index with whole-note-plus-best-chunk scoring, title/DOI candidates and a chunk-positioned excerpt; automated plus a daemon run across a restart | A large real note library, trained local embeddings, synonym recall, index cost at thousands of notes |
| Conversation ownership | Composer shortcuts limited to strong clues, post-send ownership from complete requests and current candidate state, pinned locate choices, old conversations beyond 30 days, explicit destination/new-task precedence, direct-reply attachment moves, new-task citation without merging; automated | Real-model judgment on ambiguous multi-conversation histories |
| Capability boundary | Article recognition/preparation/delivery/steps/reporting through the capability protocol, host-owned memory commits, generic Board work-order fields, temporary life capability exercising the same contract; automated | A permanent installable life capability, third-party capability loading and real-model article replay |
| Claim citations | Sentence extraction, inline links/URLs, answer-defined markers, unresolved markers, code/table/CJK handling, root-answer view, opt-in check reaching the rework path, contract validation, route and evidence export; automated | Splitter quality on real long answers; support is a separate opt-in gate, and this view stays extraction |
| Deep research | Phrase detection and overrides, three vetted templates with deterministic selection and stored-key pinning, plan bounds/independence/validity, explicit 2–3 item sub-question extraction and pinned fan-out with single/4+/code/quote/source fallbacks, part citation gates, synthesis receiving part envelopes, parent citations + review, general, fan-out and comparison done end to end under the null harness; automated | Real web searches and model-written reports, selector/fan-out quality on hard or outline-style questions, source-quality scoring |
| Standing watches | Local next-run calculation, exactly-once catch-up, overlap skip, pause/resume/remove, API routes and 404s, `allowEmpty`/no-change citations, prior-report baseline selection (newest accepted only, bounded, untrusted), first-run behaviour, pairwise cited-source/coverage diff with failed and blocked runs excluded, bounded source memory (recurrence, absence, returns, first/last run), per-watch delivery opt-in and legacy migration, durable per-chat outbox, allowlist/private-chat enforcement, retry/backoff with token redaction, replay idempotency, disabled/deleted watches, blocked reports, the Telegram source-memory line, one due watch end to end under the null harness; automated | A watch firing against real web sources over weeks, a live Telegram bot and delivery over real networks, timezone/DST changes, semantic or page-content change detection, PWA push |
| Checks on Windows | Shell selection unit-tested | Execution on a Windows host |

Keep this table honest when marking a slice done.

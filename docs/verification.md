# Verification, cost and authority

What VicBot means when it says a task is done, and what a paired device is allowed to do.

## Who can act

The host makes the delivery decision.
The verifier checks one assigned requirement. Its existing model preference still uses the
`reviewer` configuration key for compatibility. The independent Reviewer consumes activity
and appends observations to `review_records`. It has no model, work queue, approval right or
access to personal notes. These observations cannot authorize a retry or change a verdict.

## Continuing a task without losing its goal

Ordinary internal Task workers receive a reminder of the full delivery obligation. When the saved requirement revision matches the goal, latest request and constraints, the reminder includes the numbered active requirements if they fit. A stale list cannot override a correction. A branch keeps its own assignment. The first repeated-tool interruption on an eligible read-only research root discards the repetitive session cursor and rebuilds working context from durable records. Repeated trips still escalate. Explicit file delivery keeps a single writer.

Repair prompts name only checks actually observed passing in that verification round. A later check skipped after an earlier failure has no passing result. For a complete numbered review, including a review assembled from multiple groups with disjoint assigned IDs, a repeated failure can earn another repair if the remaining requirement IDs are a strict subset of the preceding gaps, the task and requirement versions still match, and each claimed success has checkable evidence. A rotated omission, stale checkpoint, incomplete group or changed criterion cannot earn that retry. A smaller gap set never grants acceptance. The ordinary execution budget and final review still apply.

A broken judge stream on a strict delivery or unattended task can use the existing second review attempt after the host checks the current authority, brief, input versions and execution evidence. The interrupted verdict is discarded. A second interruption blocks review. Time, cost and tool limits, cancellation and approval retain their normal handling.

After the material self-check, a read-only Pi research task with only judge checks and no web, browser, file output or private workspace may retry once for an optional text layout choice. The shared semantic service must return a single high-confidence classification. This produces a worker instruction, never a user answer or grant. A required human decision, unresolved fact, or uncertain classification remains a question. For explicit long-running goals, see [objective scheduling, recovery and evidence invalidation](long-running-objectives.md). Short restart tests do not establish multi-day reliability.

## The check order

1. **Deterministic checks** (`file`, `artifact`, `table`, `cmd`, `test`, `citations`, `retrieval`) run
   first. If one fails, the review does not run: a broken build never costs a review.
2. **Judge checks** run as a read-trust, fresh session with the work and the rubric. The Verifier is
   asked to file `pass` or fail with facts. When the conversation used the browser or reported sources,
   the Verifier also gets a bounded **recorded activity** block: the daemon's browser action log and
   the ledger's page titles, times and quoted spans. It can check that the work visited what it says
   it did. The Verifier has no browser grant and cannot re-open a page. When the task
   was started with engine-supplied evidence, the verifier receives only designated paper,
   article and catalog blocks under **Records supplied to the worker**. Private recall, generic
   handoffs and unknown context blocks stay out. The worker's submitted answer itself is still
   visible for checking. The verifier must leave unsupported attributions unverified.
3. **Support checks** fetch cited pages and ask a fresh Verifier to label bounded excerpts
   per claim. They run only after every earlier check has passed, so a rejected answer does not pay
   for page fetches ([support.md](support.md)).
4. **Human checks** become a card and the task waits for you.

A pass with declared artifacts must also have changed at least one of them.

## Executable receipts

Every deterministic check records what it actually observed in the `checks` row and the event
stream. The receipt is not a model statement:

| Check | Receipt |
|---|---|
| `cmd` / `test` | command, required `expectExit` (default 0), observed exit code, timeout, duration |
| `file` | workspace-relative path, existence, bytes, SHA-256; `contains` is a separate pass/fail |
| `artifact` | path, existence, bytes, SHA-256, optional `minBytes` and pinned SHA-256 |
| `table` | path, header columns, data-row count, distinct-value counts, missing required columns |

`expectExit` lets a check state that exit 1 means "the QC script found the expected problem" instead
of treating every non-zero exit as a broken tool. The detail line echoes the expected code, so `0/1/2`
has a checkable meaning.

A `cmd`/`test` check marked `readonly: true` hashes every declared artifact before and after the
command. If the command changes one, the check fails even when it exits 0. This is the preview /
dry-run rule: a preview may report that a write is needed, but it must not perform it.

`artifact`, `file` and `table` checks bind a confirmation to a path and a version. Pin `sha256` when
the person approved one exact file; leave it out when any regenerated version is acceptable. At the
end of verification the daemon also records a receipt for every `contract.artifacts` entry, including
missing ones, so the person can see which files the pass inspected.

```json
{"id":"qc","kind":"table","path":"samples.csv","rows":4,"unique":{"sample_id":3,"plant_id":2},
 "required":["sample_id","plant_id","batch"]}
```

The checks view shows the receipt next to the result. A model review remains a judgement; these
receipts are the direct observation it judges against.

## Handoff sheets

`GET /v1/tasks/:id/handoff` and `vic handoff <id>` build one page from the task record: the goal,
route/trust, confirmed decisions and `plan.amend`/`plan.replan` rows, the latest check result for
each check, every declared artifact with its path, size and SHA-256 (including missing files), the
unfinished plan branches, and the next step. The same text is available in the detail panel's
**交接单** button.

It is deterministic: no model call, no page fetch and no write. It is meant for an engine switch or a
restart, and for a person who needs to know what was already accepted without replaying the whole
conversation. A hash and a check receipt are observations, not proof that the artifact is correct.

A continuation after a restart or on a different harness gets the same facts in the recovery bundle
through `src/engine/resume-record.ts`. The block names passing checks and existing artifact hashes,
the acceptance checks and artifacts still missing, the workspace source versions the earlier run read,
any invalidated material, the remaining budget and the authorization the receiving turn actually
holds. It states that completed side effects must not be repeated and that the record grants no new
scope. The native transcript itself does not travel between harnesses.

A `recover` event is engine-authored. When one is left on a finished task it is ignored like a repeated
`start`; it never reopens the task and never runs the same side effect again. A person's note or answer
is still a legitimate request to continue.

The **任务说明** tab is the editable counterpart: it shows the goal, allowed operations, editable
deliverables, done-when checks, constraints, recent requirement changes and recent messages. Changing
a goal is sent as a normal message so the existing plan-amendment path records it; changing the
deliverables updates the contract for the next run.

## Handoff files and the parent's own acceptance

A completed child may leave files in the shared working folder. When it settles `done`,
`src/reviewer/handoff-record.ts` records only files that are real, inside the parent's working folder,
not a symlink, non-empty and still matching the hash the child recorded. The ledger row is append-only;
a later edit makes the old receipt stale instead of replacing it. The child's judge verdict and check
rows are never copied.

A handoff parent does not become `done` merely because its child passed. `src/engine/acceptance.ts`
registers the files, then runs the parent's own contract checks through the ordinary verify path. A
parent with no checks may finish once its declared files and result are real; a parent with a judge or
other check waits for that check's own receipt. The Host records its decision as a separate
`acceptance.record` ledger row (`authority: "host"`). The Reviewer's `review_records` batch remains an
observation (`authority: "reviewer"`, `recordOnly: true`) and never changes task status.

For new non-maintenance Task roots with judge checks, the semantic service first extracts active
requirements and concrete acceptance tests from the goal, latest user request and contract constraints.
For an orchestrated root this happens **before the planner runs**, not only at the final review. The
durable set is stored on the task with the digest of the goal, latest request and constraints and the
brief revision it was bound to. Each extracted quote must occur in the source. If the model paraphrases
a quote, the Host can request one fresh extraction while the same attempt and brief are still
authorized. Both calls exclude the submission. A missing, malformed or changed list blocks the plan
instead of dispatching a narrower one. Each extraction accepts up to 32 pairs, with up to 200 active
obligations across revisions. A missing product classification with otherwise usable quotes also
allows one fresh extraction. A model omission alone cannot remove a requirement. The extraction may
also return source-bound `add`, `replace`, `revoke` and `restore` changes for the latest request.
Replacements and revocations archive the old obligation with its source; restores reuse that archive
instead of a paraphrase. A reference that names more than one active or archived obligation blocks
with a persisted question and is applied only after the person answers with one offered id. The
documented exact lines `取消“原文”` / `cancel "exact text"` and `恢复“原文”` / `restore "exact text"`
remain deterministic commands. A binding contract constraint takes precedence until edited: a message
cannot retire or replace it. Every applied change records its action, previous and new wording, source
span and revision, and invalidates earlier plan ownership. Other paraphrased changes can leave both
obligations active.

The chair/Host plan must map each part to the active obligation ids in `covers`. The engine rejects a
partially mapped or entirely unmapped plan before any child is created. One automatic re-plan is
allowed. The plan-to-obligation map is persisted with the children in the same transaction.
Changing the active set clears earlier ownership so stale IDs cannot trigger targeted rework.

The fresh Verifier compares the list to the request, checks the full submission for contradictions,
recomputes quantities when inputs permit, and checks the available evidence. For a pass, `coverage`
must include each assigned integer ID exactly once, with `met`, an exact answer excerpt and a distinct
finding. Missing evidence, a mismatched product form or an omitted ID invalidates the verdict. A failed
substantive check identifies the discrepancy for rework. The parser accepts one explicit
`missing` array inside `coverage` or at the verdict root. Absent or duplicated arrays invalidate
coverage, and a nonempty array prevents a pass. A malformed pass gets one review retry.

When the durable set is larger than one review prompt (groups of at most 24), the review runs as
sequential independent groups. Each group keeps the original numbered ids and the same work, check and
brief; a pass receipt is written only after every group has established every one of its obligations.
A group with no verdict or an invalid coverage block is retried once and then blocks rather than
rounding up. The receipt sums all groups and records the complete requirement-to-source map.

When a failed final review names unmet requirement ids, and each one belongs to exactly one completed
plan part, the engine reruns only those parts with the exact obligation text. The root keeps the
complete durable set and its own checks; after the parts and synthesis return, the whole-root review
runs again. If a failed id is unmapped, blocked or shared by several parts, the ordinary root rework is
used instead.

A result made only of headings and short list labels is an outline, not developed work. For a strict
delivery root, the engine refuses it before the reviewer and again at settlement; a blank table or
heading structure is still judged as `requested-template` only when the person asked for that form.

A planned step may supply a blank draft when its root has this independent check. A root consisting
only of headings or empty table cells requires a `requested-template` verdict backed by the request.
A truthful explanation of missing inputs alone does not establish completion of a filled product.

## Confirmed omissions and follow-up

When a task reaches `done`, the daemon also compares the brief revision that was in force at that
completion with the artifact and check receipts recorded by then. This is a deterministic review in
`src/reviewer/goal-omission.ts`: it never calls a model, and a missing goal review is never read as a
pass. Registered handoff files count only as artifact receipts; they do not supply a passing check.

If that review names an omitted deliverable or check, `src/reviewer/omission-followup.ts` offers one
approval card. Nothing starts until the person chooses **Start follow-up**:

- Only `produce` and `run-check` requirements are candidates. Constraints, human checks and brief prose
  that no executable contract encoded stay visible but are never executed automatically.
- A build source may produce its declared artifacts and run workspace checks; an explore source may
  rerun `citations`, `retrieval`, `support` or `judge` checks as a Researcher. A missing write or
  plugin capability is reported as unsupported rather than borrowed.
- The child task is an independent root task in the same folder and project. Its contract contains
  only the omitted items, so already-passing checks and produced artifacts are not repeated.
- The card carries a digest of the source brief, project, grant and omitted set. Answering re-derives
  and compares it inside the same transaction as card answer and task creation. A changed grant,
  project, brief or finding retires the card; a second answer or restart cannot create a second task.
- At execution the Host checks the current source contract, workspace, grant and omission digest again. It blocks stale work and does not offer further automatic follow-ups for a supplemental task.
- A dismissal stays in effect while the finding is unchanged.

Authorized research turns can receive a bounded knowledge handoff built through the existing
`project_context` reader (`src/reviewer/knowledge-handoff.ts`). It contains project, task, note, page,
decision and saved-source identifiers, versions, titles, artifact paths and hashes only. Note bodies,
conversation rows and model output are never copied. Before the handoff is placed in a prompt, the
receiving run rechecks the source project, grant digest and referenced note, page and source versions.
A research turn changing harnesses rebuilds the references from the current project. A supplemental research task checks its stored handoff against the originating task. Reviewer and verification turns receive no memory packet. Starting a follow-up does not force a particular harness.

## The brief a verdict belongs to

Each worker and Verifier run stores a copy of the task's goal and contract when it starts
(`Run.brief`, with a hash). Verification and the artifact check use that pinned brief, not a contract
edited after the worker was already running. Runs recorded before this field existed have no brief
and fall back to the live contract. A contract cannot be edited while the task is `working`
or `verifying`; wait for the run to finish or stop it, then edit. If a run still finds a changed
contract (a legacy row or a race), it records a notice and judges the brief the run was actually
given; the next turn uses the current contract.

## Review is fail-closed

- **Another harness first.** The Verifier is selected from the verify role with the worker's harness
  excluded. If only the worker's harness can review, it does, and both the check detail and the
  evidence bundle say so (`same harness as the worker: no other was available`,
  `independent: false`). This is a documented exception, not independence.
- **A missing Verifier blocks delivery.** If no installed harness serves the verify role for the route, or the root
  has no budget left for a review, the check cannot run. The task moves to `blocked` with a "needs a
  review verdict" card, and the check is recorded as failed. Install a harness (see
  `docs/harness-plugins.md`), or edit the contract to drop the judge or support check, then choose
  **Try again**. The task is never reported done.
- **No verdict is retried once, then blocks.** A Verifier that exits without filing a verdict is not
  a failure of the work. The review runs once more in a fresh session; if it still files no verdict,
  the task blocks with a card that says the work is not failed but not approved. Sending the worker
  back cannot fix a review that never happened, so the engine no longer does that.
- **Support review is stricter.** A support check needs one valid entry for every reviewed claim. A
  missing block, invalid JSON, an unknown or missing id, a bad status or a URL that claim did not cite
  fails the check; it is never rounded up to a pass ([support.md](support.md)).
- **A missing verdict on the work** is asked for once more, then treated as `fail`.

## Budgets and cost

Each run gets a share of the root budget: tool calls, minutes and dollars. Exceeding any of them stops
the run and blocks the task with a budget card that can extend it. The dollar ceiling is enforced from
the harness's `usage` events during the run, not only at admission.

Cost is only as good as the harness's reported usage; VicBot cannot see a provider's bill. Enforcement
happens when a usage event arrives, so provider-side spend can exceed the ceiling by the last unreported
increment. A harness that emits no usage is marked **unreported**, not free: its cost and tokens are
unknown and excluded from spend totals, and the run says the ceiling could not be checked against
reported usage. A harness that reports tokens but no dollars (codex) is **cost unknown**: tokens
count, dollars do not, and the dollar total is labeled a lower bound. Reported values are validated
first — finite, non-negative and within a per-message cap — and a malformed message stops the run and
blocks the task instead of letting a rejected amount pass as zero spend. The accepted spend is
recorded per run as it arrives and charged to the root, including review runs. The Board, Spend
dialog, `vic usage` and `GET /v1/usage` show the run-level reporting status, rejected reports and
legacy records whose completeness is unknown ([usage.md](usage.md)).

## Device authority

| Scope | May | May not |
|---|---|---|
| `full` | Everything: pair devices, grant full trust, answer system-level irreversible cards, set every check kind. | — |
| `standard` | Frame messages, answer task approvals (including the operate confirmation), edit contracts with `file`, `citations`, `judge` or `human` checks, read everything. | Pair devices, grant full trust, answer system cards that load plugins or update the host, set `cmd`/`test`/`retrieval`/`support` checks. |
| `notify` | Read tasks and evidence, answer reversible question and approval cards. | Start or change work, answer an irreversible option. |

`cmd` and `test` checks run through the platform shell as the daemon user. Setting one is therefore
command execution with the daemon's authority, and only a full-scope device can do it. A `retrieval`
or `support` check is host network egress chosen by an answer, so both are likewise full-scope. The
local browser and CLI count as a full-scope device when reached over loopback with
`VICBOT_LOCAL_TRUST` not `0`; Telegram is always standard scope.

## Citation checks

A `citations` check reads the task's own final answer and compares citation coverage with
`minCoverage` (0 to 1, default 0.8). It runs no command, so a standard device may set it. It fails
when coverage is below the threshold or when no claim-like sentences were found, and the normal rework
or escalation path follows. `allowEmpty: true` passes a no-claims answer and discounts an uncited
sentence that starts with an explicit "no material changes / nothing changed" statement, provided at
least one other sentence names and cites what was checked; it is used by standing watches. Coverage
is deterministic marker extraction: it does not verify that a page was fetched or that it supports the
claim. See [citations.md](citations.md).

## Retrieval checks

A `retrieval` check reads the same claim sentences, takes the URLs attached to them, and fetches each
public URL once (at most `maxPages`, default 8, cap 12). It passes when the share of 2xx responses is
at least `minCoverage` (default 0.8). Non-text responses still count as reached; they just have no text
to compare. For readable pages it adds an advisory lexical overlap note, which never changes pass or
fail. The detail line says `retrieval only, not entailment`.

The fetcher refuses non-http(s) URLs, ports other than 80/443, credentials, local hostnames and
private, loopback, link-local, CGNAT, multicast, metadata and documentation addresses after DNS
resolution, revalidates
every redirect and stops after four, times out after 10 seconds, caps the body at 1 MB and reads only
`text/*`. It sends a generic User-Agent, no cookies and no auth. Bodies are never stored. DNS rebinding
between the check and the connection is a residual risk of the runtime fetch. See
[retrieval.md](retrieval.md).

## Support checks

A `support` check reads the same claim sentences, fetches the cited public pages, and sends bounded
excerpts to a fresh Verifier. The Verifier labels each reviewed claim `supported`,
`partial`, `unsupported` or `unclear` in a strict `<support>` JSON block; the daemon computes the share
of **selected claims** that are `supported` and fails below `minSupport` (default 0.6). Only `supported`
counts: partial, unclear, uncited and unreadable claims do not. The check is full-scope because the
daemon fetches pages. It is **model judgement, not proof**, and no page body is stored. Missing or
malformed Verifier output fails closed. A missing Verifier blocks delivery. See [support.md](support.md).

## Platform checks

`cmd` and `test` run through `/bin/sh -c` on POSIX and `%ComSpec% /d /s /c` on Windows, chosen at run
time (`shellFor` in `src/engine/verify.ts`). Windows execution is implemented but not yet exercised on
a Windows host; treat the first Windows run as a smoke test.

## Limits

- A same-harness review is allowed and labeled; it is not an independent review.
- A Verifier that passes without reading cannot be detected yet. The evidence bundle records which
  harness reviewed, not how carefully.
- Contract edits are recorded in the ledger and as a task event, but not versioned with diffs or an
  approval step.
- Cost ceilings come from reported usage, not provider-side enforcement. The optional daily guard
  stops on recorded dollars plus holds for cost-unknown runs; it does not estimate a provider bill
  and cannot stop an unreported final increment.
- Citation coverage is marker extraction, not entailment; a cited URL can still fail to support the
  sentence. Retrieval proves only that a page loads. The opt-in support check reads bounded excerpts,
  but its result is model judgement, not proof, and it can miss what a short excerpt omits.

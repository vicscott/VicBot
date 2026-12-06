# Verification, cost and authority

What VicBot means when it says a task is done, and what a paired device is allowed to do.

## The check order

1. **Deterministic checks** (`file`, `artifact`, `table`, `cmd`, `test`, `citations`, `retrieval`) run
   first. If one fails, the review does not run: a broken build never costs a review.
2. **Judge checks** run as a read-trust, fresh session with the work and the rubric. The reviewer is
   asked to file `pass` or fail with facts. When the conversation used the browser or reported sources,
   the reviewer also gets a bounded **recorded activity** block: the daemon's browser action log and
   the ledger's page titles, times and quoted spans. It can check that the work visited what it says
   it did; it cannot re-open a page, because reviewers never receive a browser grant. When the task
   was started with engine-supplied context — a paper intake's post, recalled library rows and recalled
   memory notes, for example — the reviewer gets those same exact blocks under **Records supplied to
   the worker**. A contract that asks the reviewer to check quotations against supplied records is
   therefore enforceable without the reviewer searching the filesystem.
3. **Support checks** fetch cited pages and ask a fresh verify-role reviewer to label bounded excerpts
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

The **任务说明** tab is the editable counterpart: it shows the goal, allowed operations, editable
deliverables, done-when checks, constraints, recent requirement changes and recent messages. Changing
a goal is sent as a normal message so the existing plan-amendment path records it; changing the
deliverables updates the contract for the next run.

## The brief a verdict belongs to

Each worker and reviewer run stores a copy of the task's goal and contract when it starts
(`Run.brief`, with a hash). Verification and the artifact check use that pinned brief, not a contract
edited after the worker was already running. Runs recorded before this field existed have no brief
and fall back to the live contract. A contract cannot be edited while the task is `working`
or `verifying`; wait for the run to finish or stop it, then edit. If a run still finds a changed
contract (a legacy row or a race), it records a notice and judges the brief the run was actually
given; the next turn uses the current contract.

## Review is fail-closed

- **Another harness first.** The reviewer is selected from the verify role with the worker's harness
  excluded. If only the worker's harness can review, it does, and both the check detail and the
  evidence bundle say so (`same harness as the worker: no other was available`,
  `independent: false`). This is a documented exception, not independence.
- **No reviewer blocks.** If no installed harness serves the verify role for the route, or the root
  has no budget left for a review, the check cannot run. The task moves to `blocked` with a "needs a
  review verdict" card, and the check is recorded as failed. Install a harness (see
  `docs/harness-plugins.md`), or edit the contract to drop the judge or support check, then choose
  **Try again**. The task is never reported done.
- **No verdict is retried once, then blocks.** A reviewer that exits without filing a verdict is not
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
excerpts to a fresh verify-role reviewer. The reviewer labels each reviewed claim `supported`,
`partial`, `unsupported` or `unclear` in a strict `<support>` JSON block; the daemon computes the share
of **selected claims** that are `supported` and fails below `minSupport` (default 0.6). Only `supported`
counts: partial, unclear, uncited and unreadable claims do not. The check is full-scope because the
daemon fetches pages. It is **model judgement, not proof**, and no page body is stored. Missing or
malformed reviewer output fails closed; a missing reviewer blocks. See [support.md](support.md).

## Platform checks

`cmd` and `test` run through `/bin/sh -c` on POSIX and `%ComSpec% /d /s /c` on Windows, chosen at run
time (`shellFor` in `src/engine/verify.ts`). Windows execution is implemented but not yet exercised on
a Windows host; treat the first Windows run as a smoke test.

## Limits

- A same-harness review is allowed and labeled; it is not an independent review.
- A reviewer that passes without reading cannot be detected yet. The evidence bundle records which
  harness reviewed, not how carefully.
- Contract edits are recorded in the ledger and as a task event, but not versioned with diffs or an
  approval step.
- Cost ceilings come from reported usage, not provider-side enforcement. The optional daily guard
  stops on recorded dollars plus holds for cost-unknown runs; it does not estimate a provider bill
  and cannot stop an unreported final increment.
- Citation coverage is marker extraction, not entailment; a cited URL can still fail to support the
  sentence. Retrieval proves only that a page loads. The opt-in support check reads bounded excerpts,
  but its result is model judgement, not proof, and it can miss what a short excerpt omits.

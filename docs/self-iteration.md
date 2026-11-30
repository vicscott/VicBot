# Self-iteration

VicBot can notice its own repeated failures and propose one bounded improvement. The loop is
deliberately narrow: a read-only review, a proposal card, and a separate task only after you press
**Create**. It is not an autonomous code-editing loop, and it cannot change the running install by
itself.

## When a review starts

The keeper runs about once a day. It starts a self-review only when all of these hold:

- at least **three** distinct tasks are currently `failed` or `blocked`, with a failure or block
  recorded in the last **14 days**, outside template-tuning and self-review tasks themselves. The
  scan reads failed/blocked ledger rows from that window rather than a fixed slice of the newest
  rows, so routine activity cannot hide eligible failures, and a task that blocked on its budget
  and later finished is not current evidence;
- no self-review is currently running or blocked with an unanswered card, and no proposal card is
  waiting for an answer;
- the last self-review started more than **7 days** ago;
- this exact evidence has not been reviewed before. The evidence fingerprint is stored on the
  review task and covers the failure lines only — changing template pass rates alone does not make
  an old failure set look new — so the same failure set is never reviewed twice, even after a
  restart. Only a review that finished `done` claims its fingerprint, and the claim is recorded at
  that moment: cancelling or re-running the review later does not free the evidence again. A review
  that failed or was cancelled before finishing produced no proposal, so its failure set stays
  eligible after the cooldown.

The evidence is bounded to eight failure lines, newest first, plus the active templates' pass rates.
It is labelled in the prompt as recorded data, not instructions. A domain pack is not pinned: words
inside failure reasons cannot choose the review's persona.

## The review task

The review is an ordinary durable task, not a separate engine:

| Field | Value |
|---|---|
| route / role | `explore` |
| effort | `quick` |
| trust | `read` — no file changes, no network |
| ceiling | `read` — a handoff or chair plan cannot start a write-capable child |
| mode | `unattended` |
| contract | one judge check on the answer format |
| meta | `kind: "self-review"`, `evidenceHash` |

It must answer with exactly one proposal:

```
TITLE: one line, at most 80 characters
GOAL: what the follow-up task should do, at most 500 characters
DONE WHEN: the check that proves it worked, at most 300 characters
ROUTE: explore, build or operate
EFFORT: quick, standard or deep
WHY: the evidence above this addresses, at most 300 characters
```

The judge fails an answer that proposes more than one task, omits a label, tries to put changes in
the review task, or states no checkable done-when condition. A failed review writes nothing, does
not become evidence for another review, and does not claim the evidence fingerprint. Like every
judged task, the review needs an independent reviewer harness: on a single-harness install it
blocks with the usual review-unavailable card instead of passing unchecked.

## The proposal card

When a review is `done`, the host opens one `proposal` card in its conversation:

- **Create this task** — starts the follow-up (below);
- **Keep as an idea** — writes the proposal to a long-term note under
  `memory/long/notes/proposal-<card>.md`, subject `self-improvement-proposal`. The note is written
  before the card is answered, so a failed write leaves the card open and retryable;
- **Dismiss** — records the answer and starts nothing.

Nothing heavy runs before you choose. A proposal whose answer lacks a parseable title, goal and
done-when gets only **Keep** and **Dismiss**. A `notify` device cannot answer a proposal card; a
standard or full device can.

The card stores the exact proposal it displayed in hidden `data`, as structured fields rather than
the rendered text, so a goal line that looks like `ROUTE:` cannot become a second route when the
snapshot is read back. **Create** and **Keep** act on that snapshot, never on a later live result, so
what you approve is what runs; a snapshot that cannot be read refuses both actions instead of
falling back to the current answer. A card is actionable only while its review is `done`: if the
review is re-run and finishes again, the previous proposal card is retired as `expired` and one new
card is opened, and if the review is instead failed, blocked or cancelled, its open proposal card is
retired too. There is never more than one open proposal card for a review. Once a task has been
created from a review, later re-runs can only be kept or dismissed — the one-task rule is shown on
the card instead of offering a Create that would be refused. The card uses the review's
`proposalTask` link and the same uncapped lookup, so a legacy review whose link was never recorded
also shows the existing task rather than offering Create.

## The created task

**Create** makes a new **root** task with its own conversation and report:

- its own working folder under the configured work directory — not the VicBot install;
- a fresh budget from the effort's base bounds × 3 (the same root budget as any task);
- default route trust (`read` for explore, `workspace` for build/operate) inside that folder;
- `mode: "unattended"`, with the approved done-when as a `proposal` judge check plus the route's
  automatic artifact checks;
- provenance in meta: `kind: "self-improvement"`, `proposalFrom` (the review task), `proposalCard`,
  and the approved `doneWhen`;
- a `proposal.create` ledger row with the review, card, title, route and effort.

The review task records `meta.proposalTask`. A second **Create** on the same review is refused, and
a review can only ever start one task. The refusal checks that link and also performs an uncapped
lookup for any self-improvement task carrying `proposalFrom` for the review, so an old follow-up,
or a legacy review with no link recorded, still blocks a second task after years of later activity;
the newest-200 task list is never the guarantee. Answering the card, recording the link and enqueuing the
task's first start commit in one transaction, so a failure leaves the card open rather than an
approval with nothing behind it. The task cannot enlarge the review, edit the running install,
change memory, trust or budgets, or merge code; it is ordinary bounded work. Its done report names
the originating review, the approved done-when, the working folder, the latest result of each check,
and every declared artifact path with what it resolved to at report time: a file, a directory, a
missing path, or not inspected (a symlinked path component, a special file, an unreadable path).
Each path component below the working folder is checked, so a symlinked folder cannot make an
outside file look present. The report never reads artifact contents, and a passing check is not
proof that a declared file exists or is useful.
Applying the files to the VicBot install is not implemented. If the task needs a capability, the
normal trust, card and budget rules apply.

## Inspecting it

`vic keeper` prints the keeper report as JSON, including `selfReview` (the task id it started) and
`selfReviewSkip` (why it did not start one). The same run is in the ledger as `keeper.run`;
proposal approvals are `card.answer` followed by `proposal.create`. Open cards are visible with
`vic cards` or `GET /v1/cards?open=1`.

## Honest limits

- Failure reasons are model-authored and may be wrong or adversarial. The review treats them as
  untrusted data and runs read-only, but a manipulated proposal still needs your approval.
- The format judge is a model judgment. It can pass a poor proposal, and the parser is tolerant by
  design; the card shows the exact proposal before anything runs.
- The follow-up is bounded, not proven safe. It runs in its own folder with the route's default
  trust; review its report before acting on its artifacts. The report's artifact line is an
  existence check of the paths the contract declared, not a content review, and it can list nothing
  when the contract declares no paths even if the worker wrote files. A symlinked path component is
  never followed, and a permission or I/O failure is shown as "could not inspect", not as a missing
  file.
- "Keep" stores a proposal, not a promise. Nothing schedules or revisits a kept proposal unless a
  later recall matches it.
- Applying a follow-up's artifacts back to the VicBot install is **not** part of this loop. That
  would be a separate full-scope gate with its own diff review; the current loop stops at bounded
  work in a separate folder.

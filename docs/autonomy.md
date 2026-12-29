# Autonomous task steps

A person can hand one piece of work to the Host, leave, and come back to a result with its evidence and
a small number of things only they can decide. This page describes the part of that behaviour that keeps
a step waiting without holding the Host, and that keeps an old answer from authorizing newer work.

The design goal is the personal-assistant scenario: hand one task over, leave, and come back to a
trustworthy result, its evidence, and the few questions only the person can answer. This page is the
implemented contract for the steps that wait.

## What is recorded

Two records live on the root task's meta. Nothing about them is inferred from a model's text.

| Record | Fields | Answers |
|---|---|---|
| Input version | `version`, `digest`, `source`, `decision`, `recordedAt`, `decidedAt`, `supersededAt` | Which version of the material the work is computed from is current, where it came from, and whether the person has frozen it |
| Result stamp | `subject`, `taskId`, `digest`, `usedInput`, `deliveredAt` | Which input version each delivered step was actually computed from |

A decision is `confirmed`, `unconfirmed` or `rejected`. A newer version does not rewrite the older
decision: it sets `supersededAt`. That is what makes "the last version you confirmed is v2" a fact a
rejection can fall back to, and what keeps the history readable after a correction.

A result stamp is written when a step reaches `done` (in `settle`, beside the report). A repeated terminal
write carries the same text, which is the same delivery, so it does not re-stamp the result with a newer
input.

## When a step waits

`coordinate()` asks two questions before it starts work:

1. **A dependent part** whose dependency delivered a result computed from an older input version that is
   still `unconfirmed` does not start. It is parked in `waiting_input` with its reason and the version it
   is waiting for.
2. **The synthesis** of a finished plan is held the same way, because it consumes the same results. The
   parent keeps `waiting_child`; the wait record is what keeps it from starting.

Everything else continues. A parked step holds no worker lease and no inbox event, so no execution slot is
held for it, and sibling parts keep their own status. Waiting is local to the step.

A result is not called stale when there is nothing to compare (no stamp), and an input version the person
already decided — confirmed or rejected — no longer holds anything: the decision is what the work was
waiting for. What still needs a re-run stays readable with `staleResults(root)`.

## The question

Every step blocked by the same subject and version shares **one** card on the queue.

- The card carries the root, the subject and the version it is about. Answering it cannot authorize a
  version it never named.
- If a newer version lands first, the older card is **retired**, the waiting steps are moved to the new
  version, and one card is opened for it. An answer to the retired card is refused (`autonomy.approval.stale`
  in the ledger); nothing is released.
- **Approve** records the version as confirmed and releases every step named on the card, once.
- A released step that has **not started yet** when a newer version lands is parked again by the next
  coordination, and the question names the new version: the earlier approval authorized the version it
  named, not the one that arrived afterwards.
- **Reject** records the version as rejected. The steps continue on the last confirmed version, and the
  same version is never asked about again (`autonomy.suppress`). If no version was ever confirmed, the steps
  stay parked and the question is suppressed rather than repeated.

Cards are the existing approval cards, so the phone, the desktop and every other channel answer the same
object through `answerCard`.

## Discovery and reminders

The worker's tick runs a throttled sweep over parked steps:

- A parked step whose subject gained a newer version is moved to it (one `host` status row naming the
  source, the decision and the version), and the earlier card is retired.
- One reminder is sent per wait and version, after `REMIND_AFTER_MS`, with a one-line summary of the rest
  of the plan. A second pass, a second device or a restart does not repeat it.
- Nothing is sent when there is nothing new: a rejected version is not reminded, and a step whose question
  is already on screen and unchanged is left alone.
- Before a final deliverable goes out, `deliveryBoundary` marks the results that were computed from an
  older input: `## Results computed from an older input` lists each part and the version it used, and the
  ledger records `autonomy.delivery.stale`. The mark is what "an old approval does not authorize a newer
  version" looks like after the step has already run; the synthesis gate is the block that happens before
  it runs.

## Restarts

`settleOrphans()` — the boot path — also runs `afterRestart()`:

- A step still waiting on an unchanged version reuses the question it already has and is marked resumed
  **once**. A second boot is silent.
- A version confirmed before the crash but never released (the crash landed between the two writes) is
  released exactly once.
- A version that changed while the process was down is moved once, with one notice.

## Duplicate side effects

Every release, reminder, retraction and boot resume claims a durable key before it acts, and the release
itself is a compare-and-set transition plus a dedupe-keyed inbox event. A retried answer, a racing sweep,
a second restart or a repeated `done` therefore cannot start a step twice, re-send a reminder, or charge a
run twice. The ledger rows below are the record of what happened:

`autonomy.version`, `autonomy.version.decide`, `autonomy.result`, `autonomy.wait`, `autonomy.wait.retarget`,
`autonomy.approval`, `autonomy.approval.approved`, `autonomy.approval.rejected`, `autonomy.approval.fallback`,
`autonomy.approval.stale`, `autonomy.approval.invalidated`, `autonomy.release`, `autonomy.suppress`,
`autonomy.delivery.stale`.

## Where the record comes from

Both paths are the production message path; nothing has to be recorded by hand.

- **Attachments.** A message that brings files after results already exist records a new input version, with
  the file digests as the identity (in `message()`). Re-sending the same file is not a correction, and a
  first upload is not one either.
- **Explicit text.** `parseInputVersion` reads a person's message for a stated version — `数据 v2`,
  `数据集更正为 v3`, `改为 v4`, `data v3`, `corrected to v4`, `from v2 to v3` — and
  `recordStatedVersion` records the number the person used as the version. It reads clauses, not the whole
  message, and rejects: questions (`数据 v3 是什么？`), historical references (`之前的数据是 v2`), negation
  (`不要用数据 v3`), quotations (`> 数据 v2`), comparisons (`数据 v2 和 v3 的区别`) and ordinary talk. A
  correction and a question about it in one message (`更正为 v3，可以吗？`) keep the correction and drop the
  question.
- A message that does nothing but state a version is **not** a plan amendment: re-planning on "data is now
  v3" would discard the parts that already ran. It still arrives as a queued note, and the version gate is
  what acts on it. A message that says more (`数据更正为 v3，并且用 CSV 输出`) keeps its amendment.
- The same intake runs when a front-desk decision attaches a message to an existing conversation, not only
  on the direct task-message path.

## API

| Function | Module | Used by |
|---|---|---|
| `recordInputVersion`, `recordInputMaterial`, `recordTextVersion` | `src/autonomy/steps.ts` | the correction intake and the message path |
| `parseInputVersion`, `versionStatementOnly` | `src/autonomy/input-text.ts` | the message intake |
| `deliveryBoundary` | `src/autonomy/steps.ts` | the report path before a deliverable is written |
| `recordStepResult` | `src/autonomy/steps.ts` | `settle` when a step reaches `done` |
| `gateReadySteps`, `gateSynthesis` | `src/autonomy/steps.ts` | `coordinate` in `src/engine/plan.ts` |
| `currentVersion`, `confirmedVersion`, `decideVersion`, `staleResults`, `describeSubject` | `src/autonomy/versions.ts` | callers that need the record |
| `parkStep`, `activeWaits`, `waitOf` | `src/autonomy/waits.ts` | the gate and the sweeps |
| `ensureConfirmation`, `answerConfirmation`, `refreshConfirmation` | `src/autonomy/approvals.ts` | the card path and the sweeps |
| `sweep` | `src/autonomy/reminders.ts` | the worker tick |
| `afterRestart` | `src/autonomy/recovery.ts` | `settleOrphans` |

## Limits

- A stale result is **not** re-run automatically. The person's decision unblocks the step that needs it,
  and `staleResults` names what still needs a re-run so the deliverable can say so.
- The text intake understands an explicit statement, not a paraphrase ("the figures were redone from the
  new export" records nothing). A message that creates a *new* conversation has no root to attach a version
  to, so nothing is recorded; the same words inside an existing conversation are.
- One input subject per root (`input`). A nested plan's parts stamp against the root's input, which is the
  personal-mode case of one corrected dataset.
- `describeSubject` separates "no version yet" from "never produced". It does not report an access refusal:
  personal mode does not narrow a person's access to their own record, and a refused read must be reported
  by the grant layer that refused it.
- Reminders are one `host` status row in the conversation, not a new notification channel.
- This is Host-local state. Nothing here copies a decision, a version or a result to another device or to
  the Cloud; a second install records its own run.

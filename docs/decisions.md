# The decision queue

VicBot can be working in several conversations while more than one thing waits for you: a route to
pick, a plan to approve, a question a worker asked, a budget to extend, a task that failed, or a
choice you have been carrying in your head. The decision queue gathers all of them into one ordered
list. You decide what matters, in what order, and answer from the same place.

Open **Decisions** in the header. The button carries the number of open items, and the Board's
**Needs you** section links to the same dialog.

## What appears

Derived on every read from the record, without a model call:

- Every open card, in every conversation, including taskless cards such as a keeper contradiction.
- Every task in `needs_route`, `waiting_approval`, `waiting_input`, `blocked` or `failed` that does
  **not** have an open card. A task with a card is represented by its card, so the same wait never
  appears twice.
- Decisions you added yourself.

Done and cancelled tasks do not appear. A task merged into another conversation is skipped. Statuses
such as `working`, `waiting_child`, `waiting_timer` and `verifying` are not waits on a person.

Once you answer a question card, that card leaves the queue at once. The task itself stays
`waiting_input` for a moment while the worker picks up the queued answer; the queue does not show
that gap as a second "Waiting for your answer" item, so an answer you already sent never looks like
a decision you still owe. The Board's **Needs you** list follows the same rule.

A card on a task is still a real bot question even if you star or move other items. There is no
"dismiss" for a derived card or task: only answering the card or resolving the task removes it. This
is deliberate — the queue must not become a way to hide something the system is waiting on you for.

## Order

- **Star** an item to make it important. Important items come first; the rest keep your order.
- **↑ / ↓** moves an item one place inside its group. Movement cannot cross the important boundary;
  unstar first if you want an important item to join the ordinary order. Your order is saved when you
  move an item, not recomputed from arrival time.
- New derived items append at the bottom. A brand-new card or a task that has just started waiting
  does not jump above something you deliberately placed.
- Until you move an item, its place uses the card's creation time or the task's last write. A later
  task write can therefore move an untouched status item; once you move it, its place is pinned.
- Two devices editing at once are last-write-wins, and every client renders the server's current
  order. There is no merge prompt.

Stars and order are **your metadata**. They are never sent to a model, a check, a verdict, a citation
or an evidence bundle. The queue cannot change what a bot asked, what a check requires, or how a task
is judged.

## Answering and deciding

- **A card** shows its options and, when allowed, a text field. Answering here is the same as
  answering in the conversation: the first answer wins. A task approval with an irreversible option
  can be answered from a standard phone or a full-scope device; system-level cards such as loading a
  plugin or applying an update still need full scope. A notify device may answer only reversible
  `question` and `approval` cards. A card acts only on the state that opened it: if you resume, stop
  or block the task another way, its question, approval, blocked or budget card is retired, and
  answering a retired card does nothing.
- **A task status** has **Open**, which closes the dialog and opens its conversation. Recovery
  happens there, not in the queue: **Message this task** sends a new instruction and resumes a failed
  or blocked task, and a task-bound blocked card offers **Try again** or **Close it**. The queue does
  not invent a retry action of its own.
- **A manual decision** is yours. Add a title, optional context and up to eight comma-separated
  options. Record the outcome by picking an option or writing the decision, or dismiss it. Closed
  manual decisions stay under **Recently closed by you**; the last ten are shown.

Manual actions and queue changes are written to the ledger as `decision.add`,
`decision.important`, `decision.move`, `decision.decide` and `decision.dismiss`, with the device that
made them.

## API and scopes

`GET /v1/decisions` returns the queue for any paired device. Writes go through the single event
endpoint, so retries are idempotent per device:

```json
{ "type": "decision-add", "title": "Pick a cohort", "detail": "…", "options": ["A", "B"] }
{ "type": "decision-important", "key": "card:c123", "important": true }
{ "type": "decision-move", "key": "manual:m123", "dir": "up" }
{ "type": "decision-decide", "key": "manual:m123", "decision": "o1" }
{ "type": "decision-dismiss", "key": "manual:m123" }
```

Queue writes need a standard or full-scope device, like other changes to work. A notify device can
read the queue and answer question/approval cards, but cannot reorder or add decisions. The server
capability is `decisions: true` in `/v1/meta`; a client hides the control when it is absent.

Every mutation returns the full current view (`items`, `recent`, `truncated`, `basis`). Items carry a
stable key — `card:<id>`, `task:<id>` or `manual:<id>` — plus their options, conversation context,
star and position.

## Storage and caps

Queue metadata lives in the `decisions` SQLite table; derived cards and tasks are not copied into it.
Only your order/star overrides and manual decisions are stored, so a restart or an upgrade recreates
the view from the record. The table is additive: an existing database gets it on the next boot.

The view is bounded and says so through `truncated`:

- 200 open cards, newest first (the same cap as `/v1/cards`);
- 300 waiting tasks, most recently changed first;
- 500 open manual decisions.

Items beyond a cap are omitted from that response. Stale order rows are pruned when you star or
move an item, so resolved work does not accumulate overrides.

## Surfaces

The queue is part of the web client / installed PWA, so a phone or another computer connected to the
daemon sees the same queue. Telegram forwards task-bound cards and reports, but it does not show the
global queue or manual decisions; open the web client for those.

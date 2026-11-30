# Standing research watches

A watch is a research question VicBot re-checks on a cadence. Each firing starts a **fresh root
task**; it never reopens or mutates an old conversation. The point is a repeatable check that keeps
its own citations, checks and evidence rather than a growing chat log.

## Creating one

The Watch dialog (full-scope devices), the CLI, or `POST /v1/watches`:

```bash
vic watch add "What changed in the ABCD cohort access policy?" --weekly --at 09:00 --weekday mon
vic watch add "What changed in the ABCD cohort access policy?" --weekly --telegram
vic watch ls
vic watch pause 1
vic watch resume 1
vic watch telegram 1 on|off
vic watch rm 1
```

- `--daily` or `--weekly` (exactly one);
- `--at HH:MM` in 24-hour **host-local** time, default `09:00`;
- `--weekday` accepts `mon`, `Monday` or `0`..`6` (Sunday is 0), default Monday;
- `--telegram` opts this watch into delivery to the bridge's allowlisted private chats; without it,
  reports stay in Home.

Changing a watch requires a full-scope device. Standard and notify devices can read
`GET /v1/watches`; this exposes the questions, delivery mode, last task ids and the pairwise diff's
cited source URLs, so pair carefully. Deleting a watch stops future firings; a run already in flight
is not cancelled, but its queued Telegram report is removed.

## How a firing runs

The timer tick checks a durable `watches` table every five seconds. When `next_at <= now`:

1. The occurrence is claimed with a compare-and-set on `next_at`; a second tick or a delayed restart
   cannot fire the same slot twice.
2. `next_at` is advanced to the next local occurrence. If the daemon was down for several days, the
   watch fires **once** on boot and then resumes its normal schedule; it does not replay every missed
   day.
3. If the previous run from this watch is still unfinished, this occurrence is skipped and the watch
   records why (`lastNote`, shown in `vic watch ls` and the dialog). It does not stack runs.
4. Otherwise a new task is created with route `explore`, effort `deep`, web search required, and the
   watch contract. It is a normal root task: it appears in Home, has its own conversation, runs,
   checks and evidence bundle.

A watch is a single deep research pass, not one of the vetted research plans. That keeps a recurring
scan bounded and avoids re-planning the same question every week; explicit deep research requests
still get the selected plan, including its bounded sub-question fan-out ([research.md](research.md)).

The task goal names the previous accepted report and its time, or says this is the first run. When a
previous accepted report exists, its final answer (verdict removed, at most 3,500 characters) is read
into the new task's turn as an untrusted context envelope, so the worker can compare against the actual
prior answer instead of only a timestamp. The durable start event stores only the previous task id; the
answer is read from its own row when the turn begins. A failed, blocked or cancelled run is never used;
the baseline is the newest run with status `done` and a non-empty answer.

The worker is asked to lead with what is new, say plainly when nothing material changed, and cite
every factual claim.

## The contract

`watchContract()` is attached when the task is created:

- `citations` with `minCoverage: 0.6` and `allowEmpty: true`;
- `review`, a judge check asking whether the answer says what changed, cites its facts, and handles a
  no-change week honestly.

`allowEmpty` does two narrow things ([citations.md](citations.md)):

- an answer with no claim-like sentences (for example only a table) passes the citation check;
- a sentence that *starts* with "No material changes", "Nothing changed", "暂无变化" and similar is
  discounted from coverage, because it describes the check rather than the world. At least one
  counted sentence must still name and cite what was checked (a no-change sentence carrying its own
  source counts); a bare "No changes." fails.

Ordinary factual claims are never discounted. The check still proves only that markers are present,
not that the page supports the sentence.

## Change detection

`GET /v1/watches`, the Watch dialog and `vic watch ls` compare the latest two **completed** runs of
each watch and show a report diff:

- **new and dropped cited sources** — normalized URLs that appear in counted claim sentences in one
  report but not the other;
- **citation coverage** — the share of counted claim sentences carrying a citation in each report.

The comparison is deterministic and reads the stored answers: it fetches nothing, stores no page text,
and does not compare page content. A new URL is a source newly cited by the report, not proof that the
page changed or that a fact changed. The full new/dropped URL lists are returned by the API (up to 20
of each; the counts are complete); the UI and CLI show the summary line.

Failed, blocked and cancelled runs are ignored, so they can neither become the baseline nor break the
comparison. Until a watch has two completed runs, its diff is `null`. A no-change week can legitimately
show `0 new, 0 dropped cited source(s)`. The diff is pairwise; source memory below adds a bounded
longer view.

## Source memory

`GET /v1/watches/:id/sources`, the Sources button in the Watch dialog and `vic watch sources <id>` read
the cited URLs from up to the 50 most recent completed runs. For each distinct URL they show:

- **seen** — how many of those runs cited it;
- **current** — cited in the newest completed run, with `new` when this is its first appearance and
  `returned` when it was seen before but not in the immediately previous run;
- **absent N** — not cited in the newest run and last seen N runs ago;
- **first and last run** — the task ids where it first and most recently appeared.

The summary counts distinct, recurring, new, absent and returned sources. This is memory of what the
reports *cited*, not a page-content index: it does not fetch a URL, prove the page still exists, or
prove that its content still supports the claim. "Absent" means the newest answer did not cite it; the source
may still be relevant. A completed, non-empty answer with no citations still counts as one run with
an empty source set, so it can make an earlier source absent; a failed, blocked or cancelled firing is not
included, and no source is guessed from ledger order. The store remains the task record; source memory
is computed from it on request, so there is no second index to migrate or drift. Telegram watch reports
append the summary once a watch has at least two completed runs and at least one cited source.

## Delivery to Telegram

A watch can opt in, per watch, to Telegram delivery. It is off by default; reports otherwise stay in
Home. Creation and later toggling require a full-scope device and a configured bridge
(`VICBOT_TELEGRAM_TOKEN` plus at least one positive private-chat id in `VICBOT_TELEGRAM_CHATS`). The
watch stores only the destination mode, never a chat id from the request: delivery uses the existing
allowlist, and groups/channels (negative ids) are excluded.

When a watch run reaches a final report (done, blocked or failed), the report is written to Home and
one outbox row per allowlisted private chat is queued in SQLite. The Telegram worker sends rows every
few seconds, splitting long text under Telegram's limit. The outbox is durable: a report queued while
Telegram is down is sent when the bridge starts again, not lost with the process. Rows are unique per
task and chat, so an event replay cannot enqueue the same report twice. Delivery is at-least-once: a
crash after Telegram accepts a message but before the row is marked sent can duplicate that message.

Failures retry with a capped exponential backoff and stop after eight attempts; the report remains in
Home either way. A chat removed from the allowlist, a deleted watch, or delivery switched off prevents
queued rows from being sent; a row already in flight when the change lands can still complete. A
report produced while the bridge is not configured stays in Home and is not delivered retroactively.
Pausing stops future firings but does not cancel a run already in flight; its report can still be
delivered. Telegram is a third party: anyone who can read the chat can read the report.

## Where it appears

- `GET /v1/watches` returns every watch, its delivery mode, next local run, last task, last note, the
  pairwise report diff (`change`, or `null`), and the host's timezone. `POST /v1/watches` creates one;
  `POST /v1/watches/:id/pause|resume|delivery|delete` changes it.
- `GET /v1/watches/:id/sources` returns the bounded source memory; it is read-only and open to paired
  devices.
- The Watch dialog lists, creates, pauses, resumes and deletes watches, shows the diff and delivery
  mode, toggles Telegram delivery when the bridge is configured, and opens the last run. A watch with
  a last run has a Sources button for its source memory.
- `vic watch ls|add|sources|pause|resume|telegram|rm`.
- Every run is an ordinary task, so its Board, sources, citations and evidence export work unchanged.
- Reports land in Home; a watch with Telegram delivery also sends the same bounded report, plus the
  source-memory summary once two completed runs exist, to the allowlisted private chats.

## Limits

- **Daemon must be running.** A watch is checked by the daemon's timer tick. If the process is off,
  nothing fires until it starts again, and then at most once per watch.
- **Host-local time, no timezone picker.** `09:00` means 09:00 in the host's zone. A move or a DST
  change can shift the wall-clock meaning; there is no per-watch timezone.
- **No calendar expressions.** Only daily and weekly wall-clock times. No "first Monday", cron
  expressions or blackout dates.
- **Report diffing, not page diffing.** Change detection compares cited URLs and citation coverage in
  the last two accepted answers. It does not fetch or fingerprint pages, keep a page-content index,
  detect semantic changes, or verify the worker's claim about what changed. A URL cited in both
  reports may have changed its content; a URL dropped from the report may still be valid. The diff is
  a reading aid, not a fact-check.
- **Source memory is answer-only and bounded.** It covers up to the 50 most recent completed runs and
  lists at most 50 distinct URLs (the counts cover all). A source absent for longer than that window
  is forgotten, and an absent source is not proof that it stopped existing or stopped supporting the
  claim.
- **No retry on failure.** A failed or blocked run is reported like any task. The watch waits for its
  next slot; it does not immediately retry.
- **Only one run at a time per watch.** Overlap is skipped, not queued.
- **Telegram or Home only; no PWA push.** Delivery needs the Telegram bridge and sends to every
  allowlisted private chat, with no per-chat picker. It is at-least-once, not exactly-once, and a
  report whose delivery exhausts its retries is still available in Home.
- **The report is the bounded Home report.** Telegram receives the same short report row (the answer is
  clipped like other reports), not the full answer or evidence bundle; open the task for those.

## Tests

`tests/watch.test.ts` covers local next-run calculation, validation, delivery opt-in/validation,
legacy-row migration, a single firing, exactly-once catch-up after downtime, overlap skipping,
pause/resume/remove, the API routes and 404s, the `allowEmpty`/no-change citation semantics, baseline
selection (newest accepted report only, bounded, untrusted), first-run behaviour, the pairwise
cited-source/coverage diff including failed and blocked runs, and source memory recurrence, absence,
returns and first/last run attribution. `tests/watch-delivery.test.ts` covers per-chat durable queuing,
replay idempotency, allowlist and private-chat enforcement, retry/backoff with token redaction,
disabled/deleted watches, blocked reports, delivery without opt-in, and the source-memory line.
`tests/flow.test.ts` runs one due watch end to end under the null harness: a fresh root task, a 75%
citation check and a passing review.

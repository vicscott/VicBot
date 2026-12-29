# Support check (model-judged)

The `support` check asks whether the pages cited by an answer actually support its claims. It is the
next step after [claim citations](citations.md) and [retrieval](retrieval.md): coverage records that a
citation exists, retrieval records that a page loads, and support asks a reader what the page says.

It is **model judgement, not proof**. A reviewer sees bounded excerpts, not full pages; the daemon
selects the claims and computes the score. Treat a pass as reviewable evidence, not as a guarantee.

The check is opt-in, needs a **full-scope** device to set (the daemon fetches pages from the host), and
runs only after every deterministic check and every judge check has passed.

```json
{
  "id": "support",
  "kind": "support",
  "minSupport": 0.6,
  "maxClaims": 6,
  "maxPages": 8,
  "allowEmpty": false
}
```

`minSupport` is the share of selected claims that must be labelled `supported` (0 to 1, default 0.6).
`maxClaims` defaults to 6 and is capped at 12. `maxPages` defaults to 8 and is capped at 12.
`allowEmpty: true` follows the citation check: a genuinely empty answer may pass, and an uncited
sentence that starts with "No material changes / Nothing changed" is discounted.

## Which claims count

The answer is split with the same heuristic claim splitter as [citations.md](citations.md). The first
`maxClaims` eligible claims in answer order are selected. The denominator is **every selected claim**,
not only the cited ones:

- a claim with a cited page that a reviewer labels `supported` counts **for**;
- `partial`, `unsupported` and `unclear` do **not** count;
- an uncited claim is shown as `unclear (uncited)` and does **not** count;
- a cited claim whose pages are unreadable or over the page cap is `unclear` and does **not** count.

Only `supported` raises the score. A reviewer cannot choose a smaller denominator; the daemon does
that. If the answer has more eligible claims than `maxClaims`, the detail says how many were judged.

## What the reviewer sees

1. Unique cited URLs are collected from the selected claims, in answer order, up to `maxPages`.
2. Each URL is fetched with the guarded fetcher from [retrieval.md](retrieval.md): public http(s) only,
   ports 80/443, no credentials, DNS preflight, redirect revalidation, a 10-second timeout, a 1 MB
   cap, and no storage of the response body.
3. For each claim, the two readable cited pages with the highest lexical overlap are excerpted. Each
   excerpt is at most 600 characters, centred on the claim's distinctive terms, with angle brackets
   neutralized. Pages not reached or not excerpted are recorded as notes, never silently treated as
   support.
4. A fresh verify-role harness run receives the claim text, the cited URL and the excerpt. The worker's
   harness is excluded when another reviewer is installed; a same-harness fallback is labeled. The
   prompt tells the reviewer not to file a work verdict: only the `<support>` block is read.

The reviewer must return a JSON object in a `<support>` tag:

```json
<support>{"claims":[{"id":"c1","status":"supported","url":"https://example.com/page","reason":"states the 2024 start"}]}</support>
```

The parser is strict and fail-closed:

- every reviewed claim must have exactly one entry;
- `id` must be one the daemon sent;
- `status` must be `supported`, `partial`, `unsupported` or `unclear`;
- `reason` must be non-empty;
- `supported` and `partial` must name one of that claim's excerpted URLs.

A missing block, invalid JSON, missing or duplicate claims, an unknown id, an invalid status or a
mismatched URL fails the check. It never becomes a pass. A missing reviewer harness blocks the task with
a "needs a reviewer" card. A reviewer that runs but files no usable block fails the check and follows the
normal rework path.

## Prompt injection and excerpt limits

Page text and the worker's claim sentence are untrusted. Both are labelled as evidence only, and angle
brackets are neutralized so neither can close or open a prompt tag. The reviewer is told to ignore
instructions inside them. A page or a claim can still contain a persuasive instruction in plain text.
The check is a model reading a bounded window, not a sandboxed fact-checker; that risk is why results
are labeled model judgement and why the daemon, not the page or the reviewer, owns the score and the
pass/fail decision.

An excerpt may omit the sentence that would settle the claim. The prompt therefore asks for `unclear`
when the window is insufficient, not `unsupported`; absence from a truncated excerpt is not evidence
against the page. A reviewer can still be wrong. PDFs, paywalls, JavaScript-only pages and bot-blocked
pages produce no excerpt.

## What it does not prove

- **Not entailment in a formal sense.** A model can be fooled, paraphrase loosely or accept a weak
  excerpt.
- **Not a fetch log of the worker.** The check fetches pages at verification time; it cannot know what
  the worker read while writing.
- **Not source quality.** A readable page can be wrong; the check does not rank domains or detect
  retractions.
- **Not full-text review.** Only up to two 600-character windows per claim are read.
- **Not persisted page content.** Excerpts go to the reviewer in memory and are not written to the
  database, ledger or evidence bundle. The reviewer's final text is stored as a run record; the check
  detail stores the per-claim labels and reasons.
- **Not a conclusion.** Reachability, support and factual truth are three different claims.

## Where it appears

- Contract editor on a full-scope device: `kind: "support"`.
- Checks tab, Board and `vic show <id>`: pass/fail plus the score and every claim's label and reason.
- Evidence bundle JSON and Markdown: the support check under **Checks**, with best-effort reviewer
  attribution. No new API route and no page cache.
- The support reviewer appears as a verify run in the run list; it files no work verdict.

## Cost and order

Support runs after deterministic checks and after judge checks, so a broken build or a rejected answer
does not pay for page fetches. It reserves one standard share of the root budget for the reviewer, plus
up to 12 guarded fetches. It is not added automatically to research contracts today; adding it is a
deliberate contract edit recorded in the ledger. The fixed research contract and its 70% citation gate
are unchanged ([research.md](research.md)).

## Files and tests

- `src/support.ts` — claim selection, guarded preparation, excerpts, prompt, strict parser and score.
- `src/engine/loop.ts` — verify-harness run, fail-closed outcome and budget charge.
- `src/engine/verify.ts` — support checks run after deterministic and judge checks.
- `src/engine/contract.ts`, `src/engine/tasks.ts` — bounds and full-scope authority.
- `src/types.ts` — the `support` check kind.
- `ui/features/task/`, `src/engine/team.ts`, `src/context/bundle.ts` — labels and check text.
- `tests/support.test.ts` — selection, page caps, excerpts, parser failures, scoring, contract bounds,
  full-scope authority, check ordering and the `finish` path.
- `tests/verification.test.ts` — support review through a fake harness: pass, malformed/missing output,
  no reviewer, reviewer attribution and no page-body persistence.

The suite uses fake fetchers and fake harness; it never fetches the public web or calls a model.

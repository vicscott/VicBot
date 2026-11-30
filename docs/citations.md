# Claim citations

VicBot can read a final answer and show which claim sentences carry a citation. It is deterministic
extraction from the record: no model is called and nothing is fetched. A citation here means **a
source marker attached to the same sentence**, not proof that the page supports the claim.

## What counts as a claim

The conversation's final answer is split into sentence-like claims:

- paragraphs are split on `.`, `!`, `?`, `。`, `！`, `？` and `；`;
- each list item is a claim (its bullet and checkbox are removed);
- headings, fenced code, inline code, tables, images, questions, source lists and marker definition
  lines are skipped;
- a bold label such as `**Conclusion:**` is removed from the claim text, but the sentence remains a
  claim;
- a sentence needs at least eight letters/digits (punctuation and spaces are not counted), and the
  splitter caps at 200 claims.

The splitter is a heuristic. Abbreviations such as `e.g.` and acronyms such as `U.S.` are kept inside
one sentence when possible, but a claim boundary can still be imperfect. Code is never a claim.

## What counts as a citation

A claim is **cited** when at least one of these is inside that same sentence:

| Form | Example | How it is read |
|---|---|---|
| Markdown link | `([NEJM](https://example.com/trial))` | The link URL, normalized (fragment dropped). |
| Bare URL | `(https://example.com/cohort)` | The URL with trailing punctuation trimmed. |
| Numeric marker | `… took effect in 2024 [1].` | Resolved through the answer's own source list to a URL. |
| Footnote marker | `… [^1]` | Same, through a `[^1]: https://…` definition. |

Numeric markers are resolved only from definitions in the answer:

```markdown
The policy took effect in 2024 [1].

## Sources
[1] Official record — https://example.com/policy
```

A marker with no matching entry makes the claim **uncited** and is reported as unresolved; it is not
guessed from the order of the source ledger. A marker-led line that contains a URL is treated as a
source entry even without a heading.

A URL in the same sentence counts even if the sentence says the page was not read; extraction does
not understand negation. It also does not verify that the page exists or says what the claim says.

## Coverage

For the conversation's final answer:

- `cited` = claims with at least one resolved source;
- `total` = claims found;
- `coverage` = `cited / total`, or `0` when no claims were found;
- `unresolved` = marker occurrences with no matching entry.

Coverage is reported as **citation markers found**. It is not a quality score, not entailment, and
not a check that the source was fetched. An answer with no claim-like sentences reports 0/0 and
explains why; it never reports 100%.

When the conversation root's contract has a `citations` check with `allowEmpty: true` (as standing
watches do), an uncited sentence that starts with an explicit no-change phrase is shown as **no
change** and excluded from `cited/total`; `exempt` records how many. This keeps the Board consistent
with the check. Contracts without `allowEmpty` count those sentences normally.

For a child task, the view reads the conversation root's final answer, because that is the answer the
person sees. A task-level `citations` check reads that task's own answer at verification time.

## The opt-in check

Add a `citations` check to a contract when a task should not pass below a coverage threshold:

```json
{ "id": "cite", "kind": "citations", "minCoverage": 0.8 }
```

`minCoverage` is a number from 0 to 1 and defaults to `0.8`. Validation rejects strings, negative
values and values above 1. `allowEmpty: true` relaxes only the no-claims case, for standing research
checks where "nothing changed" is a legitimate result ([watches.md](watches.md)). The check is
deterministic, runs with the other deterministic checks before any review, and behaves like them:

- below the minimum → failed check, with the first uncited claims in the detail; the normal rework or
  escalation path follows;
- no claim-like sentences → failed check, because nothing could be checked; with `allowEmpty`, it
  passes with a note;
- with `allowEmpty`, an uncited sentence that **starts** with "No material changes", "Nothing
  changed", "No new findings" or a Chinese equivalent is discounted from coverage, since it
  describes the check rather than a world fact. If every claim is such a sentence and none is cited,
  the check still fails: the answer must name and cite at least one thing it checked. Ordinary
  factual claims are never discounted.
- pass → recorded with `covered/total`, the percentage, and the number of discounted no-change
  statements.

It runs no command, so a standard-scope device may set it. It is not added automatically to any
contract: research that needs it opts in, and editing the contract is recorded.

## Where it appears

- Board → **Claim citations**: coverage, the note, and every claim with a cited/uncited badge and its
  source URLs (first 50 in the UI).
- `GET /v1/tasks/:id/citations` returns the view. `vic citations <id>` prints it.
- Evidence bundle JSON (format `vicbot.evidence/1.2`) carries `citations`; the Markdown export has a
  **Claim citations** section with every claim, its sources or the reason it is uncited.
- The explore template (generation 4) asks workers to attach a link or a defined marker to every
  factual sentence, and not to invent URLs.

## Limits

- **No entailment in this view.** A cited URL is not evidence that the page supports the sentence. The
  opt-in `retrieval` check ([retrieval.md](retrieval.md)) reports only whether cited public URLs load.
  The opt-in [support check](support.md) asks a reviewer to read bounded excerpts and label each
  claim, but that is model judgement, not formal entailment.
- **This view never fetches.** The source ledger already distinguishes observed URLs from
  harness-reported fetches; citations inherit that honesty and add nothing to it. A separate opt-in
  retrieval check may fetch cited pages, but its result is a check detail, not a citation verdict.
- **Heuristic splitting.** Tables, code and questions are skipped, and a malformed sentence can be
  merged or split. Claims are capped at 200; longer answers are reported as truncated.
- **Local file paths do not count.** A claim citing `src/app.ts:42` is not a URL citation, so a web
  citation check would count it uncited. The check is meant for source-grounded web research.
- **Answer only.** The view reads the final answer; intermediate run outputs and tool results are not
  claim-checked.
- **No-change detection is a starting phrase.** `allowEmpty` is a narrow, opt-in exception and can be
  fooled by a sentence that happens to start with "No change…". It never applies to contracts that
  did not set it.
- **Nothing is stored separately.** The view is recomputed from the record on each read; there is no
  claim table to migrate or drift.

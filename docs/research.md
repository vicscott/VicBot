# Deep research

An explicit deep-research or literature-review request runs one of three bounded, vetted plans and
ends in one synthesized, citation-checked answer. The shape reuses the existing orchestrated flow:
there is no new `Shape`, no new harness role, and the plan is a structured semantic decision rather
than a local phrase match.

## What counts as research

The semantic decision sets `execution.research = true` only for explicit in-depth evidence gathering,
systematic reviews or multi-source reports (`src/semantics/pi-provider.ts`). The host has no phrase
list, keyword table or language-specific rule and does not re-read the message (`src/router.ts` is a
neutral envelope now):

- `deep research`, `literature review`, `systematic review`, `evidence review`, `meta-analysis`,
  `research report`, `survey the literature`, `review the literature`
- 深度研究, 文献综述, 系统综述, 研究综述, 证据综述

These are examples of meaning the model recognizes, not a host list. A normal research question
("research the options for a message queue") stays a single task. Question punctuation and
interrogative forms across scripts still route to `explore` through the execution envelope, while a
stronger build or operate action wins. A designated turn (`@codex deep research …`) keeps its
designated shape. A request about this repo or another local path is not research. Quoting or framing
does not matter: the decision reads the message's meaning.

When the decision sets `research`:

- Shape becomes `orchestrated`.
- Route is forced to `explore`; work needs sources, not code edits.
- Effort becomes `deep`, unless the same message asks for brevity (`brief literature review`), which
  leaves `standard`.
- `web` is true, so the policy picks a harness with web search.
- The task is created with the research contract and `meta.research = "1"`.

## Choosing a plan

`understand` returns a structured `research` decision alongside the execution envelope: a plan key
and the person's explicit sub-questions. The host validates both and stores them on the task; it never
re-reads the request text to choose a template (`src/engine/research.ts`). The semantic decision is
shown here; the real Pi prompt is the source of truth for the model's instructions:

| Template | Key | The semantic decision selects it when... | Parts |
|---|---|---|---|
| general | `general` | no comparative or measured-data shape applies | `scope`, `evidence` (or `evidence-1..N`), `critique` |
| source comparison | `comparison` | the request asks for a comparative evaluation of named options | `criteria`, `options`, `counter` |
| dataset and statistics | `quantitative` | the answer turns on measured data, statistics or official figures | `definitions`, `data`, `checks` |

There is no keyword table or language-specific rule in the host. The model decides the shape from the
person's meaning, including Chinese, English, Japanese and mixed-language requests. The chosen key is
stored as `meta.researchPlan` when the task is created, so a renewal reproduces the same plan even if
the wording or the model changes. A stored valid key always wins over a later structured decision.

If the decision has no `research` object, the stored key is absent or unknown, or a caller supplies no
structured routing at all, the host uses the bounded `general` plan with no fan-out. That degradation
keeps the task runnable without guessing from text; it is not a second natural-language classifier.

Comparison and dataset plans have three independent parts; general has a scope, one or more
evidence parts, and a critique:

| Template | Part | Effort | Job |
|---|---|---|---|
| general | `scope` | `standard` | Sub-questions, the kinds of primary sources that would answer them, and what evidence would change the answer. No final report, no invented sources. |
| general | `evidence` | `deep` | Primary and official sources; each finding states its claim with the source URL in the same sentence; gaps recorded. |
| general | `evidence-1..N` | `deep` | One part per pinned sub-question (2–3), each with the same citation job and told to stay on its sub-question. Replaces `evidence`. |
| general | `critique` | `deep` | Limitations, disagreements and recent changes, each with its source; does not repeat the main evidence summary. |
| comparison | `criteria` | `standard` | Name the options, the metrics that matter and the evidence that would change the recommendation. No winner, no sources, no final report. |
| comparison | `options` | `deep` | Comparable evidence for each named option and criterion, with the same metrics and periods where possible; missing or incomparable data marked; cites every finding. |
| comparison | `counter` | `deep` | Risks, dissenting sources, hidden costs and cases where the leading option fails, each with its source; does not repeat the main evidence summary. |
| dataset | `definitions` | `standard` | Metric, denominator, unit, period and geography, plus what would make two figures non-comparable. No numbers, no final report. |
| dataset | `data` | `deep` | Primary datasets or official statistics; each figure carries its value, period, unit, geography and source; original data preferred over summaries; gaps recorded. |
| dataset | `checks` | `deep` | Definitions, revisions, coverage, base effects and conflicting sources, each with its source; does not repeat the main figures. |

No part depends on another. Parts of one conversation currently share its working directory, and
the job lock admits one run per directory, so they run in sequence; separate conversations can still
run concurrently (up to `VICBOT_CONCURRENCY`, default and maximum 5). The Board shows each part's observed state.
The first part (`scope`, `criteria` or
`definitions`) has no part-level contract; the evidence parts (`evidence`, `evidence-1..N`, `options`
or `data`) and the critique/checks part must reach 60% citation coverage before they finish, so the
parent synthesis does not inherit an uncited pile. Every template leaves the final report to the parent
and runs under the same research contract.

Three vetted templates are deliberate: research stays bounded, repeatable and cheap to review.
Selection is a model decision, so the host cannot silently invent a fourth shape. A model that is
unavailable, times out, is cancelled or returns an invalid plan fails the message before a task is
written; a valid decision without routing detail still runs the general plan.

## Sub-question fan-out

A general research request that names explicit sub-questions gets one evidence part per sub-question
instead of one broad evidence pass. This is extraction, not decomposition: VicBot never invents
sub-questions from prose.

The semantic decision copies the person's explicit list into `research.subquestions`, in their own
language. The host validates it when the task is created (`researchSubquestions` in
`src/engine/research.ts`):

- Only a `general` plan fans out. A comparative or quantitative plan ignores sub-questions.
- Exactly two or three substantive items at most 300 characters each fan out. A single item, four or
  more, a bare word, an over-long phrase or a source URL leaves the ordinary single-evidence plan.
- The host does not parse numbered or bulleted lines, fences, quotes or tables. The model reads the
  request; the host only validates the structured result. A list inside a quoted message is therefore
  not extracted unless the semantic decision names it.
- Invalid or out-of-range detail degrades to `scope`/`evidence`/`critique`; it does not block the task
  or silently drop one item from a larger list.

When two or three sub-questions pass validation, the general plan becomes `scope`, `evidence-1`,
`evidence-2` (and `evidence-3`), `critique` — at most five parts, within the plan-child cap. The scope
part is given the same names so it does not invent a different scope. The sub-questions are stored as
a JSON array in `meta.researchFanout`; a renewal uses that stored, validated list rather than asking
the model again or re-reading the request. Missing, malformed or out-of-range metadata falls back to
the single-evidence plan.

Each evidence child receives its sub-question and the original question, runs at `deep` effort with
the same 60% citation gate, and is told to stay on its sub-question. The critique part and the parent
synthesis contract are unchanged: the parent still receives every part as a separate envelope and
writes one cited, reviewed report. Sub-question text is part of the person's request, at the same
trust level as the original goal; it is not fetched page text and is not elevated into system
instructions.

The semantic decision can still mistake a numbered outline for sub-questions; the plan is always
visible in the notice and on the Board, so a bad split can be seen and the task stopped. Fan-out changes
how the evidence work is divided, not whether it is cited or reviewed, and it makes no claim that more
parts find better sources.

## Synthesis

When all parts are done the parent does not concatenate their answers. It:

1. Marks itself `synthesized`, moves to `queued`, and enqueues a `start` with the part results.
2. On wake, receives each part in its own envelope (`research-<key>`), capped like other extras, so one
   long part cannot crowd out the others.
3. Writes the final report under the research contract, then the normal checks run.

A renewal (`start.payload.chair`) rebuilds the same deterministic plan and validated fan-out rather
than trusting a chair transcript.

## The research contract

`researchContract()` is attached when the task is created, not after a failed check:

- `citations` with `minCoverage: 0.7`. Every factual claim about the world should carry a source URL (or
  an answer-defined `[n]` marker) in the same sentence.
- `review`, a judge check whose rubric asks whether the report answers the question, synthesizes rather
  than concatenates, names disagreements and gaps, and does not present an uncited claim as
  established. Style is explicitly out of scope.
- Constraints tell the worker to state uncertainty and never fill gaps with invented facts.

The ordinary rework path applies: a report below coverage or rejected by the reviewer goes back once,
then escalates. A blocked research task keeps its parts and checks on the Board.

A blocked part is not a failed part. It does not renew the plan or cancel healthy siblings; the parent
stays `waiting_child` with a status reason naming the blocked part until you retry it, close it, or it
fails. Only `failed` or `cancelled` parts trigger a renewal, and a renewal still waits while another
part is blocked or still active.

## What the UI and CLI show

The plan is visible as ordinary children: a notice names the selected template and its parts, the
Discussion lists each part's result, and the Board shows parts, shared findings, open questions, checks
and the contract. Claim citations (coverage, uncited claims, source URLs) appear for the parent answer
on the Board, in `vic citations <id>`, at `GET /v1/tasks/:id/citations`, and in the evidence bundle.
Sources remain observed-only or harness-reported as described in [evidence.md](evidence.md).

## Limits

- **Extraction, not entailment.** The 70% gate counts citation markers. It does not read the page or
  check that it supports the sentence. A separate opt-in retrieval check
  ([retrieval.md](retrieval.md)) can report that cited public URLs load, and the opt-in
  [support check](support.md) can ask a reviewer to read bounded excerpts. Reachability is not support,
  and model-judged support is not proof. Neither is added to the research contract automatically.
- **No source-quality ranking.** The plan asks for primary and official sources and for contrary
  evidence, but nothing scores a domain or rejects a weak source.
- **Three vetted templates, bounded parts.** Comparison and dataset have three fixed parts; general
  has three unless 2–3 explicit sub-questions split its evidence part, giving at most five. There is
  no dynamic search fan-out beyond that, no iteration until dry, and no model choosing or inventing a
  fourth plan. The semantic decision can still misread a request or copy an outline as sub-questions;
  the plan and its parts are still visible and can be reviewed on the Board.
- **The reviewer is a model.** It runs through the same harness policy as any judge check, with the same
  fallback and labeling rules.
- **Coverage can be gamed.** A report that sprinkles URLs into every sentence passes the deterministic
  check regardless of relevance; that is why review remains part of the contract.

## Tests

`tests/flow.test.ts` runs a general deep-research request through the null harness, and creates a
stored fan-out request and a stored comparison request directly: the parent is marked research with
the selected plan key, the children match the template (`scope`/`evidence`/`critique`,
`scope`/`evidence-1`/`evidence-2`/`critique` or `criteria`/`options`/`counter`), the synthesis receives
the part envelopes, the answer is citation-checked and reviewed, and the task ends `done`.
`tests/research-semantic.test.ts` runs the production `intakeMessage` path with a scripted semantic
provider: English comparison, Chinese and Japanese fan-out, mixed-language input, a decision without
routing detail degrading to general, an out-of-range sub-question list not fanning out, an unknown
plan refused before any task, a provider failure left retryable, and the understand prompt's schema.
`tests/units.test.ts` covers phrase detection, designation, local paths, the brief override, stored-key
and structured-routing selection, plan independence/bounds and validity, structured fan-out
validation (two/three items, single and four-plus fallback, URLs, bare words, Chinese/Japanese) and
pinned metadata precedence.

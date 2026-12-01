# Deep research

An explicit deep-research or literature-review request runs one of three bounded, vetted plans and
ends in one synthesized, citation-checked answer. The shape reuses the existing orchestrated flow:
there is no new `Shape`, no new harness role, and no model call to decide the plan.

## What counts as research

The router recognizes explicit phrases only (`src/router.ts`):

- `deep research`, `literature review`, `systematic review`, `evidence review`, `meta-analysis`,
  `research report`, `survey the literature`, `review the literature`
- 深度研究, 文献综述, 系统综述, 研究综述, 证据综述

A normal research question ("research the options for a message queue") stays a single task. Question
punctuation and interrogative forms across scripts route it to `explore`, while a stronger build or
operate action still wins. A designated turn (`@codex deep research …`) keeps its designated shape. A
request about this repo or another local path is not research. Quoting or framing does not matter:
the decision reads the task goal.

When the phrase matches:

- Shape becomes `orchestrated`.
- Route is forced to `explore`; work needs sources, not code edits.
- Effort becomes `deep`, unless the same message asks for brevity (`brief literature review`), which
  leaves `standard`.
- `web` is true, so the policy picks a harness with web search.
- The task is created with the research contract and `meta.research = "1"`.

## Choosing a plan

`researchTemplate` picks one of three vetted templates from the request text, with no model call
(`src/engine/research.ts`):

| Template | Key | Chosen when the question... | Parts |
|---|---|---|---|
| general | `general` | has no stronger signal | `scope`, `evidence` (or `evidence-1..N`), `critique` |
| source comparison | `comparison` | says compare/comparison/versus/vs, trade-off, alternatives or "which is better" (or 对比/比较/相比/优缺点) | `criteria`, `options`, `counter` |
| dataset and statistics | `quantitative` | says dataset, statistics, indicator, metric, census, survey, rate or percentage (or 数据/统计/指标/样本/比例) | `definitions`, `data`, `checks` |

Comparison wins when both signals match. A bare "VS Code" is not a comparison signal. The chosen key
is stored as `meta.researchPlan` when the task is created, so a renewal reproduces the same plan even
if the wording or the heuristics later change. An unknown stored key, or a task created before the
field existed, falls back to the same deterministic selection.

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
run concurrently (up to `VICBOT_CONCURRENCY`, default 3). The Board shows each part's observed state.
The first part (`scope`, `criteria` or
`definitions`) has no part-level contract; the evidence parts (`evidence`, `evidence-1..N`, `options`
or `data`) and the critique/checks part must reach 60% citation coverage before they finish, so the
parent synthesis does not inherit an uncited pile. Every template leaves the final report to the parent
and runs under the same research contract.

Three vetted templates are deliberate: research stays bounded, repeatable and cheap to review.
Selection is a heuristic, not a model decision, and it can choose the general plan for a question that
would have benefited from another. There is no per-question plan invention.

## Sub-question fan-out

A general research request that names explicit sub-questions gets one evidence part per sub-question
instead of one broad evidence pass. This is extraction, not decomposition: VicBot never invents
sub-questions from prose.

The request is read once, when the task is created (`researchSubquestions` in
`src/engine/research.ts`):

- **Numbered lines** work as-is: `1.`, `2.`, `1)`, `(1)`, `一、` and similar. Two or three items are
  enough; each must be a substantive phrase of at most 300 characters, not a bare URL or a single
  word.
- **Bulleted lines** (`-`, `*`, `•`) fan out only when every item ends in `?` or `？`. An outline
  bullet list is not a list of questions.
- Fenced code, blockquotes, tables and source-only lines (a bare URL, a markdown link or an
  angle-bracket URL) are skipped. A source line does not count as a sub-question. Extraction runs on
  the request before any quoted message is appended, so a numbered list inside a quote cannot trigger
  it.
- A single item, four or more items, an over-long or one-word item, or any non-question bullet falls
  back to the ordinary `scope`/`evidence`/`critique` plan. Four or more are **not** truncated, and a
  list with one unparseable item is not fanned out with that item missing, because dropping part of
  the question silently would misrepresent the request. A line that merely contains a URL is not
  treated as source-only: it fails the item check and makes the list fall back.

When two or three sub-questions are extracted, the general plan becomes `scope`, `evidence-1`,
`evidence-2` (and `evidence-3`), `critique` — at most five parts, within the plan-child cap. The scope
part is given the same names so it does not invent a different scope. The sub-questions are stored as
a JSON array in `meta.researchFanout`; a renewal uses that stored, validated list rather than
re-running the heuristic. Missing, malformed or out-of-range metadata falls back to the
single-evidence plan.

Each evidence child receives its sub-question and the original question, runs at `deep` effort with
the same 60% citation gate, and is told to stay on its sub-question. The critique part and the parent
synthesis contract are unchanged: the parent still receives every part as a separate envelope and
writes one cited, reviewed report. Sub-question text is part of the person's request, at the same
trust level as the original goal; it is not fetched page text and is not elevated into system
instructions.

The extractor is a heuristic. A numbered outline ("1. Introduction and background, 2. Methods and
data, 3. Results and discussion") can be mistaken for sub-questions; the plan is always visible in the
notice and on the Board, so a bad split can be seen and the task stopped. Fan-out changes how the
evidence work is divided, not whether it is cited or reviewed, and it makes no claim that more parts
find better sources.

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
  plan. Both the selector and the sub-question extractor are heuristics and can misread a request;
  the plan and its parts are still visible and can be reviewed on the Board.
- **The reviewer is a model.** It runs through the same harness policy as any judge check, with the same
  fallback and labeling rules.
- **Coverage can be gamed.** A report that sprinkles URLs into every sentence passes the deterministic
  check regardless of relevance; that is why review remains part of the contract.

## Tests

`tests/flow.test.ts` runs a general deep-research request, a fan-out request with two numbered
sub-questions and a comparison request through the null harness: the parent is marked research with
the selected plan key, the children match the template (`scope`/`evidence`/`critique`,
`scope`/`evidence-1`/`evidence-2`/`critique` or `criteria`/`options`/`counter`), the synthesis receives
the part envelopes, the answer is citation-checked and reviewed, and the task ends `done`.
`tests/units.test.ts` covers phrase detection, designation, local paths, the brief override,
deterministic template selection (including "VS Code" and stored-key precedence), plan
independence/bounds and plan validity, sub-question extraction (numbered, bulleted, Chinese, code,
quotes, tables, URLs, single/4+ fallback), pinned metadata validation, and the fan-out plan shape.

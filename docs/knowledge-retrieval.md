# One retrieval entry point

`retrieve(query, intent, grant, budget)` in `src/knowledge/retrieve.ts` answers "what do we know
about this" from five surfaces and keeps their disagreements.

| kind | holds | trust |
|---|---|---|
| `wiki` | what we currently think, with its sources | a dated, versioned reading |
| `note` | long notes with version and origin | person, model, plugin, external or unknown |
| `concept` | vocabulary a person confirmed | confirmed manually; candidates never returned |
| `source` | saved papers and pages | external material, with its link status |
| `message` | what was actually said | verbatim; the archive is the authority |

Each hit carries an id, a kind, a title, a snippet, when it was said or written, its **state**
(`current`, `partial`, `verbatim`, `superseded`), its scope, the terms that matched (`why`) and a
score. `used` says what was read and how much; `refused` says which surface was asked for and denied,
so a caller cannot mistake a refusal for "nothing there". `sourceReports` says what each surface did
(`complete`, `partial`, `unavailable`, `denied`, `not-attempted`) with a count when known.

`unfinished` is the strict time-budget list of surfaces that never started. `incomplete` is true when
any surface did not finish, including a graph that failed or stopped at its bound. The graph is a
separate report from the flat concept list: an unavailable graph is not a zero-hit search, and a
disabled graph is `not-attempted`, not a failure. A caller that renders `hits: []` must therefore
read `incomplete` and `sourceReports` first; the Host answer path and the L2 notice both do.

The evidence model keeps authorship separate from record state. Links only connect hits returned under the same grant and budget. A generated summary cannot confirm a sample size on its own.

## The rules that make it usable

- **Filter before scoring.** Every source is scope-checked first. An invisible identifier cannot
  influence a count, an ordering or a snippet, so a check after truncation would already have leaked.
- **Intent orders, and for a verbatim request it filters.** Asking for the original words never
  returns a page; asking what we currently think does not return last month's answer first.
- **A short query is a phrase.** `4%` is not a request for everything containing a four.
- **A term in most of the pool is furniture.** "原始资料" in every source title proves only that the
  library exists; IDF-style filtering keeps a question about one paper from returning the library.
- **One term out of six is a coincidence.** A document has to match two terms of a longer query.
- **Within one surface, a hit half as good as the best is not a citation.** Compared per kind: a page
  and a message do not score on the same scale.
- **Nothing asked is not everything.** An empty query returns nothing.

## The eval

`bun run eval:knowledge --seed=42 --out=/tmp/vicbot-v2/knowledge` builds a synthetic world (the same
one the continuity eval uses, plus wiki pages, saved sources, confirmed concepts and unconfirmed
candidates), asks 72 generated questions — Chinese, English, a remembered figure, the original words,
history, a decision, a paper, a confirmed term, and eight nobody can answer — and reports:

| measure | target | seed 42 |
|---|---|---|
| Recall@5 (macro) | ≥ 0.90 | 1.00 |
| citation precision, top 3 (macro) | ≥ 0.95 | 0.96 |
| no-answer cases returning nothing | all | 8 / 8 |

`tests/knowledge-retrieval.test.ts` asserts the same numbers and the isolation rules: a
conversation-scoped grant reads its own words and a paper saved from it, and nothing else; two
projects with one subject do not see each other's page, not even its title.

Seeds 7, 1234 and 2026 produce the same three numbers, so the result is not tuned to one fixture.

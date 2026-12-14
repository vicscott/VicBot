# Comparison test fixtures

These four files are the whole comparison's input, hashed before any run:

| file | what it fixes |
| --- | --- |
| `cases.json` | the seven cases, each group's scripted plan and scripted answers |
| `sources.json` | the synthetic evidence set, by `EVID-*` id |
| `scoring.json` | what a correct answer must contain, forbid, and end as — identical rules for all three groups |
| `budget.json` | the effort, the spent ceiling per case, the run ceiling, the seed |

`MANIFEST.json` holds their SHA-256 digests. `bun evals/m15/freeze.ts --check` prints every digest and
fails on a single changed byte. Nothing in this folder may be edited after a run; a different task set
is a different comparison, with its own manifest.

**What is deliberately not frozen:** the engine. It is the thing under measurement. The frozen side is
the input; the measured side is what VicBot does with it.

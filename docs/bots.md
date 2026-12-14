# Bots, routes, harnesses, models

Four decisions that were one, kept apart on purpose.

- **A bot is who is working.** `src/bots/spec.ts` defines the six resident bots — host, researcher,
  coder, operator, librarian, reviewer — with the routes each may take, the skills it is for, and the
  model profile it wants.
- **A route is what kind of work it is.** `explore` reads and drafts, `build` creates or edits a
  workspace deliverable, `operate` acts on the host or an external account.
- **A harness is the program that runs it.** `pi` (pi-durable) is the persistence base; `codex` and
  `deepseek` (`dsh`) are concrete executors.
- **A model profile is what sort of model the work wants:** `fast`, `reasoning`, `coding`,
  `extraction`, `verification`.

`resolveExecution(request)` returns the harness, the provider, the model, **why**, and any constraint
this environment cannot meet. The order is: the budget must exist, the bot must be allowed on the
route, the harness must be able to do the work, a person's designation outranks preference, and only
then are availability and rank used.

A designated harness is honoured or refused — never silently replaced. A harness that is installed
but paused is named with its reason (`missing API key`), not reported as absent. A model is reported
as `unknown (the CLI chooses)` unless the harness can actually be pinned: claiming "sonnet" because
the profile is `reasoning` would be a claim about a run nobody can verify.

Old rows keep working: `botForRole` maps `chat`/`triage`/`chair` to the host, `verify` to the
reviewer, `tune` to the librarian's profile, and the API's `Role` is unchanged.

## Temporary bots

`src/bots/ephemeral.ts` is a role *instance* with an expiry, a budget and a ref list — not a new
global route for every skill.

```json
{ "parentId": "t…", "objective": "check the statistics", "allowedRefs": ["conv:t…"],
  "tools": ["read"], "role": "temporary", "budget": {"toolCalls": 5, "minutes": 5, "cost": 0.5},
  "expiresAt": 1765…, "output": {"accepts": ["findings", "evidence", "memory"]} }
```

Refused at creation: a scope the parent does not hold, no scope at all, no real budget, a deadline
already past, more than four running children, a chain deeper than two levels.

Refused at submission: a ref outside the child's scopes, a kind outside its output contract, a body
over its character limit, and **anything at all once it has ended** — done, cancelled, expired or
lost. A late write is how a cancelled job reappears as a fact.

A child may submit findings, evidence, artifacts and a memory *candidate*. It may not write the wiki
and may not send anything externally: `mayWriteWiki` is false for every temporary bot, and a memory
candidate reaches the wiki only through the queue, where the diff can be reviewed.

`sweepOrphans()` ends children whose parent task is gone. Four endings, one cleanup: a crash must not
leave a bot running and billable.

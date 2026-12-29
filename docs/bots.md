# Bots, routes, harnesses, models

Four decisions that were one, kept apart on purpose.

- **A bot is who is working.** `src/bots/spec.ts` defines the six resident bots — host, researcher,
  coder, operator, librarian, reviewer — with the routes each may take, the skills it is for, and the
  model profile it wants.
- **A route is what kind of work it is.** `explore` reads and drafts, `build` creates or edits a
  workspace deliverable, `operate` acts on the host or an external account.
- **A harness is the program that runs it.** `pi` is the bundled SDK runtime and the default for every
  bot, route and role. `codex` and `deepseek` (`dsh`) are optional stdio plugins installed only when
  the person needs them; their ids and preferences survive the move.
- **A model profile is what sort of model the work wants:** `fast`, `reasoning`, `coding`,
  `extraction`, `verification`.

`resolveExecution(request)` returns the harness, the provider, the model, **why**, and any constraint
this environment cannot meet. The order is: the budget must exist, the bot must be allowed on the
route, the harness must be able to do the work, a person's designation outranks preference, and only
then are availability and rank used.

A designated harness is honoured or refused — never silently replaced. A harness that is installed
but paused is named with its reason (`missing API key`), not reported as absent. A model is reported
as `unknown (the CLI chooses)` unless the harness can actually be pinned: claiming "sonnet" because
the profile is `reasoning` would be a claim about a run nobody can verify. That value is the
harness's own default; the per-bot selection below is resolved separately and recorded on the run.

## Choosing a model per bot

Settings → Engines and models now has **Models by bot** and **Shared defaults by model profile**. The
six bot ids and five profiles are the same tables `src/bots/spec.ts` already defines; a choice is
stored in `$VICBOT_HOME/model-state.json` (or `VICBOT_MODEL_STATE`) with mode `0600`. The file is
rewritten atomically, and clearing a field restores inheritance. The same entry is available over
HTTP: `GET /v1/models` is readable by any paired device, and `PUT /v1/models` needs a full-scope
device.

One resolution decides every run, in this order:

1. **The task's explicit request** (`meta.modelRequest`, set by the optional `model` field on a
   `say` event). It outranks everything else for that task, including review turns.
2. **The bot's own choice** (`bots.<botId>`). A review uses the reviewer bot; a chair/synthesis turn
   uses the host; a tune turn uses the librarian; a worker uses the bot for the task role.
3. **The model profile's shared choice** (`profiles.<profile>`), where the profile is the one the bot
   declares. The host and operator both inherit from `fast` unless one of them has its own choice.
4. **The engine default.** With no choice the run is unchanged: Pi uses its configured startup model
   and every other harness uses its own default.

A reference is `provider/model` or a bare model id. Provider-qualified is preferred whenever more
than one provider could offer the same id. The SDK worker refuses an ambiguous bare id and names the
providers rather than choosing one by guesswork; the CLI path leaves that resolution to Pi, which
reports the model it actually chose. The Settings list is read from the deployment's
Pi agent directory `models.json` (only provider/model ids and names — never
`apiKey`, headers or a base URL), and the inherited default is read from Pi's `settings.json`
(`defaultProvider` / `defaultModel`, no credentials). A deployment without `models.json` still
accepts a typed reference so Pi's built-in catalog remains usable.

### What actually gets the choice

- The bundled **Pi SDK** worker receives the reference, resolves it against the same catalog and
  credentials it is about to use, and passes the model to `createAgentSession`. A missing or
  ambiguous model fails the run with an explanation; it does not silently run another model.
- The **Pi CLI** compatibility path gets `--provider` and `--model`.
- A review, a plan child, a continuation and a resumed native session all go through the same
  resolution. When a resumed native session selects a different model, the session records a model
  change entry, and the grant key for the native session changes so a transcript built for one
  model is not silently resumed for another.
- A harness that does not declare model support is **not given a model** and is not reported as
  using one. The run carries `modelLimitation`, the task transcript gets a notice, and Settings
  lists the engines that accept a selection separately from those that keep their own default.
- Every run records three separate facts: `requestedModel` and `modelSource` (the resolved request
  and whether it came from the task, the bot or its profile), `effectiveModel` (what VicBot handed
  to the harness) and `model` (what the harness reported it actually used). `modelLimitation`
  explains why the first two differ from the last.

No model choice changes a budget, the daily spending guard, a provider token or a network
permission. Associative recall and the optional relation extractor are deliberately **separate**:
they keep their own explicitly configured endpoint/model variables and are never enabled or
redirected by this setting.

Old behaviour is preserved: no `model-state.json`, no `model` on a `say` event, and no new
configuration means every run keeps the model it used before. The old `meta.model` field remains
what the harness reported; the new fields do not replace it.

Old rows keep working: `botForRole` maps `chat`/`triage`/`chair` to the host, `verify` to the
reviewer, `tune` to the librarian's profile, and the API's `Role` is unchanged. Without any optional
plugin installed, every bot resolves to Pi; an installed plugin is selected by a preference or a
person's designation, not by silently replacing the default.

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

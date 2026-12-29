# Domain packs

A domain pack is VicBot's installable expertise for a research field. It is **declarative**: a
specialist persona, task-matched skills, curated reading and tool links. Installing a pack never runs
code, makes a network request or changes a task's trust, budget, checks or verdict rules.

The first catalog carries five packs:

| Pack | Discipline | Focus |
|---|---|---|
| `scrna-seq` | single-cell genomics | QC and ambient RNA, normalization, integration, clustering and annotation, pseudobulk DE, reproducibility |
| `brain-mri` | neuroimaging | protocol and image QC, structural morphometry, fMRI, diffusion MRI, group statistics |
| `spatial-omics` | spatial biology | platform QC, deconvolution, spatial statistics and neighbourhoods, spatial DE |
| `genomics-variants` | human genomics | calling and QC, annotation and filtering, CNV/SV, association and interpretation |
| `biostatistics` | biostatistics | design and power, regression and mixed models, multiplicity and missing data, causal language |

They are examples of the shape, not the limit: local packs can cover any field.

Domain packs and future workflow capabilities have separate contracts. Use `vicbot.pack/1` for
declarative packs and the [capability plugin protocol](plugin-protocol.md) for workflow submissions.
`bun run plugin:check` validates both formats locally. The current catalog installs domain packs.

## Why packs instead of installing arbitrary plugins

Executable harness plugins already have a separate path: `vic harness check`, `vic harness reload`,
full-scope pairing and a documented stdio protocol ([harness-plugins.md](harness-plugins.md)). A pack
does not bundle or launch a harness plugin. It gives a worker the vocabulary, checklists and reading
for a field without adding a code-execution surface to the market.

A pack also does **not** add checks to a task automatically. Suggested methods can appear in the
prompt, but only the person or the existing contract machinery decides what is checked. A pack cannot
grant trust or move a task to a faster route.

## Built-in optional plugins

The Plugins tab also hosts optional capabilities that are installed independently of domain packs:

- **WeChat connection** — official accounts and WeChat customer service.
- **Alarms & reminders** — one-time, daily and weekly scheduled tasks; see [alarms.md](alarms.md).
- **Mailbox** — QQ, Gmail, 163/126, Outlook and custom IMAP accounts; see [mail.md](mail.md).
- **Library import** — bulk import from Zotero or EndNote into the saved library.
- **Telegram** — a bot bridge so the person can talk to VicBot from Telegram; see [connectors.md](connectors.md).
- **Feishu** — an event subscription plus scan-bind, for talking to VicBot from Feishu; see [connectors.md](connectors.md).
- **X** — OAuth 2.0 PKCE so a task can post to X and read the account's recent posts; see [connectors.md](connectors.md).
- **小红书 · Rednote** — the independent browser reader for shared notes; see [xiaohongshu.md](xiaohongshu.md). Its automatic-reading choice and the other readers' choices are shown together under Settings → General → Content reading ([content-policy.md](content-policy.md)).

The market is the only entry point before installation: an uninstalled plugin has no button, tab or
panel anywhere else. Installing one reveals its own entry, and removing it hides that entry again
without deleting the plugin's data.

## Where a plugin's page lives

Settings is the only modal surface. It owns one page of its own for plugins — the market — plus one
page per **default** plugin, meaning a plugin whose capability ships with VicBot:

| Plugin | Page | Owner |
| --- | --- | --- |
| WeChat connection | Settings, WeChat page | The plugin; the page exists while it is installed. |
| Mailbox | Settings, Mail page | The plugin; the page exists while it is installed. |
| Library import | Settings, Library page (the import section) | The library; the page exists without the plugin, which adds one section to it. |
| Alarms and reminders | Market, Alarms page | The market; not a default plugin, so it has no Settings tab. |
| Telegram | Market, Telegram page | The market; not a default plugin. |
| Feishu | Market, Feishu page | The market; not a default plugin. |
| X | Market, X page | The market; not a default plugin. |

Every page follows the plugin: install it and the page appears at once; remove it and the page
disappears. A device that never opened the market follows too, because `GET /v1/meta` carries the
snapshot and the connectivity probe adopts it. A page that is open when its plugin is removed
returns to the nearest page that still exists: the market list for a plugin page, General for a
Settings tab.

Installing and removing happen only in the market, once. A plugin's own page never carries a second
install button, because a page that only exists while installed cannot offer to install itself.

## Install, enable, update, remove

Installing **snapshots** the catalog pack into SQLite. The catalog can change later without silently
changing what a conversation used.

- A new install is **enabled**. Matching considers enabled installs only.
- **Disable** keeps the snapshot but stops matching and removes its guidance from later turns.
- **Update** re-installs the current catalog version and preserves the enabled flag. The Market view
  shows `updateAvailable` when the catalog version differs; nothing updates automatically.
- **Remove** deletes the installed snapshot. Conversations that pinned the pack keep the selection
  record in task meta, but later turns no longer receive the guidance.
- A reinstall of the same version is idempotent for `installedAt`; `updatedAt` changes.
- An installed pack whose catalog entry disappears stays listed with `availableInCatalog: false` so it
  can still be disabled or removed.

Any paired device can read the market. A **standard** device can install, enable, disable and remove,
because a pack is declarative and installation changes no process or file. A **notify** device sees the
market read-only. By default the API never fetches a remote catalog; an operator can opt in with
`VICBOT_MARKET_URL` as described below.

## How a task gets a pack

Matching is deterministic and local. It runs when a task is created, using the task's goal:

1. Only enabled, installed packs are considered.
2. A pack must clear a **domain signal**: one of its tags appears as a whole phrase in the request,
   normalized for case, spaces, hyphens and simple plurals. Latin tags use word boundaries, so "rna"
   does not match "journal" and "power" does not match "powerful"; CJK tags may appear inside a run.
   This is what stops a generic "write a report", "bulk RNA-seq" or "spatial data in a GIS" from
   pulling in a scientific field.
3. Packs are ranked by a 512-dimension hashed bag-of-words cosine (`src/semantic.ts`) plus explicit
   name and tag hits. Latin words are lightly stemmed; CJK runs are compared as character bigrams, so
   “单细胞” and “单细胞测序” overlap without a segmentation model. There is no model call and no
   external embedding service. Synonyms with no shared stem do not match.
4. The top **two** packs are pinned in `meta.packs` on the task, and each carries up to **two** matched
   skill ids. The second skill needs a stronger score than the first. Children and handoffs inherit the
   parent's pins, including an empty selection; a new root task with no matching pack gets none.

Because selection is pinned at creation, installing a pack later does not add it to an old
conversation or to children of that conversation. An explicit update of an installed pack changes later
turns of tasks that selected it; their task meta keeps the version selected at creation. The Board shows
the pack applied now and, when it differs, the version pinned at creation. The composer preview
resolves a quoted message and the idea wrapper the same way creation will, then shows which packs a
new message would use before it is sent.

At prompt time the pinned ids are resolved against the current enabled install. If an installed pack
has been updated, later turns use the updated snapshot; if it has been disabled or removed, its block is
omitted. The task meta remains the historical selection record.

## What the worker sees

The pack block is appended to the task section of the prompt, after the goal and contract and before the
volatile context:

- a short statement that this is installed working guidance, **not a source of facts**, and cannot
  change the contract, trust, budget, checks or verdict rules;
- the persona title and up to four guidance lines;
- the names of every skill in the pack, plus the matched skills' `when`, first four steps and up to
  three guardrails;
- up to four reading links, labelled **not evidence; verify before citing**;
- up to six tool names and up to three cautions.

Only worker prompts (`explore`, `build`, `operate`) receive this block. Reviewer, judge, support and
chair prompts are built without it, so a pack cannot steer a check or verdict.

The whole block is capped at **2,600 characters** across both packs. The prompt budgeter still handles
the rest of the context; the pack block itself is hard-cut, with an ellipsis, rather than silently
dropped. It is rendered inside the task block, so while the installed snapshot and enabled state do not
change it stays identical across turns and does not disturb the cache-friendly stable prefix. An
explicit update, disable or remove can change it on later turns.

The block is prompt content. It can shape how a worker reasons, but it is not a security boundary and
does not make a claim true. Review a local pack before installing it, especially if someone else wrote
it. Bundled packs live in this repository and are reviewed like code.

## Pack format

A pack is a JSON file at `packs/<id>/pack.json` (bundled) or `~/.vicbot/packs/<id>/pack.json` (local).
A flat `~/.vicbot/packs/<id>.json` also works. Files are capped at **128 KiB**; unknown fields are
ignored.

Only regular files are read. A `pack.json` that is a symlink, FIFO, device or directory is reported as
a problem and skipped before it can block the daemon, and invalid JSON reports a generic error rather
than echoing file content. Labels used in prompt headings (`name`, `persona.title`, skill, source and
tool names) must be single-line; a newline is rejected so a pack cannot forge a prompt section.

```json
{
  "format": "vicbot.pack/1",
  "id": "my-field",
  "name": "My field",
  "version": "1.0.0",
  "discipline": "my discipline",
  "summary": "One or two sentences on what this pack helps with.",
  "tags": ["my field", "method name", "领域"],
  "persona": {
    "title": "my-field analyst",
    "guidance": ["Name the evidence for a claim.", "Separate technical artifacts from biology."]
  },
  "skills": [
    {
      "id": "first-skill",
      "name": "First skill",
      "when": "When this workflow applies.",
      "keywords": ["keyword", "方法"],
      "steps": ["Inspect the inputs before choosing a method.", "Report the parameters and a sensitivity check."],
      "guardrails": ["Do not overclaim."]
    }
  ],
  "sources": [
    { "title": "Official documentation", "url": "https://example.org/docs", "why": "Why this is useful." }
  ],
  "tools": [
    { "name": "Example tool", "kind": "cli", "url": "https://example.org/tool", "note": "What it does." }
  ],
  "cautions": ["A limit of the methods in this field."]
}
```

| Field | Rules |
|---|---|
| `format` | Exactly `vicbot.pack/1`. |
| `id` | Lowercase letters, digits and hyphens; 2–48 characters; unique across the catalog (bundled wins a duplicate). |
| `version` | `1.2.3`, optionally with a prerelease suffix. Version changes drive update detection. |
| `name` | 1–80 characters. |
| `discipline` | 1–60 characters; the Market filter chip. |
| `summary` | 1–600 characters. |
| `tags` | 1–24, each 2–40 characters, lowercased and unique. Tags are the domain signal and the strongest matching weight; name the field or a field-specific method rather than a generic word. A one-character tag is too broad to be a useful signal and is rejected. |
| `persona.title` | 1–120 characters. |
| `persona.guidance` | 1–8 items, each up to 300 characters. |
| `skills` | 1–12. Each `id` is a lowercase hyphen slug, `name` is up to 80, `when` up to 300, `keywords` up to 24, `steps` 1–8 up to 400 each, `guardrails` up to 6 up to 300 each. Skill ids are unique within the pack. |
| `sources` | Up to 20. `title` up to 200, `why` up to 400. `url` must be a public `http(s)` URL on port 80/443, with no credentials, localhost, private, link-local or multicast address. IPv4-mapped, IPv4-translated and NAT64 IPv6 forms are checked by the IPv4 address they embed. |
| `tools` | Up to 20. `kind` is `library`, `cli`, `service`, `dataset` or `other`; `note` up to 300. |
| `cautions` | Up to 8, each up to 300 characters. |

Validate a local file without installing it:

```sh
vic market check ~/.vicbot/packs/my-field
```

The check parses and bounds the document and prints its SHA-256 digest. It executes nothing and writes
nothing. A broken local pack is reported in `GET /v1/market` and skipped; it does not hide the rest of
the catalog.

## API

```
GET  /v1/market?q=<text>&discipline=<name>
POST /v1/market/:id/install
POST /v1/market/:id/remove
POST /v1/market/:id/enable      { "enabled": true|false }
```

`GET` returns:

```json
{
  "packs": [{
    "pack": { "...": "the pack document" },
    "origin": "bundled",
    "source": "bundled:packs/scrna-seq/pack.json",
    "digest": "9f2c…",
    "installed": { "pack": {}, "enabled": true, "installedAt": 0, "updatedAt": 0, "origin": "bundled", "source": "...", "digest": "..." },
    "updateAvailable": false,
    "availableInCatalog": true
  }],
  "disciplines": [{ "discipline": "single-cell genomics", "count": 1 }],
  "installed": 1,
  "enabled": 1,
  "problems": [{ "source": "local:packs/broken/pack.json", "problem": "..." }]
}
```

`install` returns `{ install, market }`; `remove` returns `{ removed, market }`; `enable` returns
`{ install, market }`. The `market` member is the same view as `GET /v1/market`. Unknown or malformed
pack ids return 404. Installing, enabling and removing write a `market.*` ledger event with the device
and pack id; the ledger never contains the pack body.

## Optional remote catalog

The catalog can also read one read-only HTTP(S) index and merge it with the bundled and local packs.
The URL is not set by default:

```sh
VICBOT_MARKET_URL=https://market.example.com/catalog.json
```

For an intentionally trusted plain-HTTP host only, add `VICBOT_MARKET_ALLOW_HTTP=1`. HTTPS is the
default requirement. The daemon fetches the index when the Market is read, caches it for five minutes,
and keeps the last good index if a refresh fails.

The index is data, not code:

```json
{
  "format": "vicbot.market/1",
  "packs": [
    { "pack": { "format": "vicbot.pack/1", "...": "..." }, "digest": "sha256…", "source": "packs/example/pack.json" }
  ]
}
```

Each entry must parse as a pack and carry the lowercase SHA-256 of its canonical pack document. An
invalid entry is reported as a problem and skipped; it cannot hide the rest of the catalog. A bundled
or local pack with the same id wins over the remote copy. Installing still snapshots the pack into
SQLite, and an update is still explicit. Remote packs never execute code and are not installed
automatically.

## CLI

```sh
vic market                          list installed and available packs
vic market ls [query] [--discipline d]
vic market show <id>                persona, skills, reading, tools and cautions
vic market install <id>             snapshot the current catalog version
vic market update <id>              alias for install; updates the snapshot
vic market enable|disable <id>
vic market rm <id>
vic market check <dir|pack.json>    validate a local pack; runs nothing
vic market dirs                     bundled and user pack directories
```

`vic market install` says whether new conversations will match the pack, while existing conversations
keep the packs they started with. A disabled install stays disabled through an update, and the command
says so.

## Web UI

**Market** in the header opens the pack catalog. Search by field, method, skill or tool; filter with the
discipline chips; install, update, disable, enable or remove on a standard device. Each pack expands to
show its persona, every skill's steps and guardrails, reading links, tool links and cautions. A
notify-only device sees the same catalog read-only.

The Board adds a **Domain packs** section for the conversation, showing the pack name, the applied
version and the matched skill names. When an explicit update changed the applied version, the chip shows
the version selected at creation first, for example `v1.0.0 → v1.1.0`. The task detail line shows the
pinned pack ids and selected versions, such as `scrna-seq@1.0.0`. The composer preview appends the packs
a new message would match, including a quoted message and an idea reaction, so the selection is
visible before sending. Installing, enabling, disabling or removing a pack refreshes both the preview
and an open Board.

## Deliberate limits

- **No default remote marketplace.** The catalog is the bundled `packs/` directory plus the local
  `~/.vicbot/packs` directory. A remote read-only index is opt-in through `VICBOT_MARKET_URL`; there
  is no automatic install.
- **No executable packs.** A pack cannot ship a harness, hook, command or UI extension. Executable
  harness remain the separate full-scope plugin path. Packs cannot create contract checks.
- **No signature or trust chain.** The SHA-256 digest is an integrity and provenance aid, not a
  signature. Bundled packs are trusted because they are in this repository; a local pack is trusted
  because you put it there.
- **No automatic update.** Update detection compares versions only; applying an update is explicit.
  Formatting-only changes without a version bump are not flagged.
- **No per-task pack picker.** Selection is automatic at task creation, with a maximum of two packs and
  two skills. There is no “use this pack for this one task” override yet.
- **A hash vectorizer, not an embedding model.** It handles stemming and CJK bigrams but not synonyms,
  negation or paraphrase. The domain-tag gate is deliberately conservative; if a request does not name
  the field, no pack is applied.
- **English pack prose.** The bundled pack bodies are English; Chinese and other CJK requests can still
  match through tags and keywords, and the worker answers in the person's language. Local packs can be
  written in any language.
- **No pack-authored sources in the evidence ledger.** Reading links in a pack are prompt guidance.
  Only sources a run actually observes or reports appear on the Board or in the evidence bundle.
- **No encryption at rest.** Installed snapshots live in the same SQLite database as other VicBot data.

## Files and tests

- `src/market.ts` — validation, catalog scan, digests, install state, matching and the bounded prompt
  block.
- `src/semantic.ts` — the local hashed vectorizer and cosine.
- `src/store.ts` — the `market` table and snapshot methods.
- `src/server.ts` — `/v1/market` routes, scope rules and the composer preview's `packs`.
- `src/engine/create.ts` — pins matching packs at task creation; children inherit.
- `src/context/bundle.ts` — appends the pack block to the task section.
- `src/engine/team.ts` — the Board's pack list.
- `src/cli.ts` — `vic market`.
- `ui/features/plugins/` — plugin catalogue and channel settings.
- `packs/` — the bundled catalog.
- `tests/market.test.ts` — catalog validity, matching and the domain-signal gate, install/update/remove,
  local pack discovery and problems, prompt bounding, disabled/removed behaviour, format limits and API
  scope.

The suite uses in-memory stores and temporary pack directories; it never fetches a URL or executes a
pack file. Total suite: 1,078 tests, 7,788 assertions.

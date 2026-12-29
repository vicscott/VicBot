# Codex plugin

Optional VicBot harness. Install it only if the `codex` CLI is installed and logged in:

```sh
vic harness check plugins/agents/codex
vic harness add plugins/agents/codex --yes
vic harness reload
```

The plugin keeps the id `codex`, so existing route preferences for `codex` keep working. It runs
`codex exec --json` in the task's working directory. On a run where VicBot advertises
`project_context`, the plugin asks the host once for a bounded, project-scoped context block and
prepends it to the prompt; it never requests note bodies, conversation rows or personal memory. A
no-tools or knowledge-only run is refused rather than silently given Codex's shell and file tools.
Remove it with `vic harness remove codex --yes`; Pi then covers every route and role.

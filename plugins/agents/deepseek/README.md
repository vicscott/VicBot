# DeepSeek Harness plugin

Optional VicBot harness for the `dsh` CLI. The DeepSeek Harness is a developer preview; its
projection field names can change between releases. The plugin drops an unknown projection instead
of failing the run.

```sh
npm i -g @deepseek-ai/dsh
vic harness check plugins/agents/deepseek
vic harness add plugins/agents/deepseek --yes
vic harness reload
```

The plugin keeps the id `deepseek`, so existing route preferences keep working. It re-enables the
credential store the headless profile disables through a VicBot-owned `dsh` overlay. On a run where
VicBot advertises `project_context`, the plugin asks the host once for a bounded, project-scoped
context block and prepends it to the prompt; it never requests note bodies, conversation rows or
personal memory. A no-tools or knowledge-only run is refused rather than silently given the harness's
tools. Remove it with `vic harness remove deepseek --yes`; Pi then covers exploration by default.

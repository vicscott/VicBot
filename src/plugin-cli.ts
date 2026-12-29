import { localExtensions } from './extensions';
import { db } from "./store";
import {
  addPluginSource,
  formatPluginResolution,
  localPluginContext,
  pluginCapabilities,
  pluginCapability,
  resolvePluginCapabilities,
  runPluginAction,
  type PluginCapabilityView,
  type PluginRunContext,
} from "./plugin-capabilities";
import type { Scope } from "./types";

/**
 * `vic plugins …` — the host-side window onto the capability catalogue.
 *
 * A worker can run this because it is plain host code, not a model tool. The command is deliberately
 * small and read-only: `list`, `show`, `resolve`, `run`, and `source add`. `run` rejects every action
 * whose catalogue entry is not read-only, and the environment carries the task/run role so a reviewer
 * cannot borrow a worker's access.
 */

const HELP = `vic plugins — installed plugin capabilities, configured sources and bounded reads

  vic plugins catalog [--json]   local owner inventory of plugins, packages and skills
  vic plugins list [--json] [--personal]
  vic plugins show <id> [--json] [--personal]
  vic plugins sources [--plugin <id>] [--json] [--personal]
  vic plugins resolve "<the person's words>" [--json] [--personal]
  vic plugins run <id> <action> [args...] [--json] [--refresh]
  vic plugins source add telegram <public channel link> [--no-refresh] [--json]

Read-only examples:
  vic plugins run telegram sources [--refresh] [--limit n]
  vic plugins run telegram show <id|@handle|@bot>
  vic plugins run telegram find <text>
  vic plugins run telegram compare <text>
  vic plugins run x read <link|id>
  vic plugins run x timeline [--limit n]
  vic plugins run mail accounts
  vic plugins run mail list <account> [--unread] [--limit n]
  vic plugins run mail search <account> <text>
  vic plugins run mail read <account> <uid> [--peek]
  vic plugins run outlook mail [--unread] [--limit n]
  vic plugins run outlook search <text>
  vic plugins run outlook calendar [--days n]
  vic plugins run alarms list

The person does not need to type these commands; an executor resolves the request and runs the
matching read. A write, send, post, purchase or approval action is never run from \`run\` and stays a
separate explicit action.`;

interface Parsed {
  rest: string[];
  flags: Record<string, string | true>;
}

function parse(argv: string[]): Parsed {
  const rest: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      rest.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[token.slice(2)] = next;
      i++;
    } else {
      flags[token.slice(2)] = true;
    }
  }
  return { rest, flags };
}

const bool = (value: string | true | undefined): boolean => value === true || value === "1" || value === "true";

function context(personal: boolean): PluginRunContext {
  const taskId = process.env.VICBOT_TASK_ID?.trim() || null;
  const runId = process.env.VICBOT_RUN_ID?.trim() || null;
  const task = taskId ? db().task(taskId) : null;
  const declared = task?.meta.actorScope;
  const taskScope: Scope | null = declared === "full" || declared === "standard" || declared === "notify" ? declared : null;
  // A command cannot widen a task's scope: --personal only applies to a local shell with no task.
  const scope: Scope = taskScope ?? (!taskId && !runId && personal ? "full" : "standard");
  return localPluginContext({
    scope,
    includePersonal: scope === "full",
    taskId,
    runId,
    device: task?.meta.actorDevice ?? null,
    taskRole: task?.role ?? null,
    runRole: process.env.VICBOT_RUN_ROLE?.trim() || null,
    initiator: taskId ? "model" : "person",
  });
}

function state(plugin: PluginCapabilityView): string {
  return [plugin.status.installed ? "installed" : "not installed", plugin.status.configured ? "configured" : "not configured", plugin.status.connected ? "connected" : "not connected"].join(", ");
}

function printPlugin(plugin: PluginCapabilityView): void {
  console.log(`${plugin.name} (${plugin.id}) — ${state(plugin)}`);
  console.log(`  ${plugin.summary}`);
  for (const channel of plugin.channels) console.log(`  channel: ${channel.label}${channel.ready ? "" : " (not ready)"}${channel.note ? ` — ${channel.note}` : ""}`);
  for (const source of plugin.sources) {
    console.log(`  source: ${source.id} · ${source.title} (${source.locator})${source.url ? ` — ${source.url}` : ""}${source.associatedBots.length ? ` · bot ${source.associatedBots.join(", ")}` : ""}`);
    if (source.note) console.log(`          ${source.note}`);
  }
  for (const action of plugin.actions) console.log(`  ${action.readOnly ? "read" : "person-only"}: ${action.usage}${action.note ? ` — ${action.note}` : ""}`);
  if (plugin.status.missing.length) console.log(`  missing: ${plugin.status.missing.join("; ")}`);
  if (plugin.status.problem) console.log(`  problem: ${plugin.status.problem}`);
}

export async function pluginCommand(argv: string[]): Promise<void> {
  const [command = "list", ...tail] = argv;
  if (!command || command === "help" || command === "--help") {
    console.log(HELP);
    return;
  }
  // `run` passes action flags through untouched; only the CLI's own --json is consumed here.
  if (command === "run") {
    const args = tail.filter((arg) => arg !== "--json" && arg !== "--personal");
    const [id, actionId, ...actionArgs] = args;
    const ctx = context(tail.includes("--personal"));
    try {
      if (!id || !actionId) throw new Error("usage: vic plugins run <id> <action> [args...]");
      const result = await runPluginAction(id, actionId, actionArgs, ctx, { refresh: actionArgs.includes("--refresh") });
      if (tail.includes("--json")) return console.log(JSON.stringify(result, null, 2));
      console.log(result.text);
    } catch (error) {
      console.error((error as Error).message);
      process.exitCode = 1;
    }
    return;
  }
  const { rest, flags } = parse(tail);
  const json = bool(flags.json);
  const personal = bool(flags.personal);
  const ctx = context(personal);
  try {
    switch (command) {
      case 'catalog': {
        if (ctx.taskId || ctx.runId || ctx.runRole) throw Error('The personal catalog is available only in a local owner shell');
        const local = localExtensions();
        const rows = [
          ...pluginCapabilities().filter(p=>!local.professional.some(pro=>pro.id===p.id)).map(p => ({type:'plugin', source:'VicBot', id:p.id, name:p.name, state:p.status.installed?'installed':'not installed'})),
          ...local.professional.map(p => ({type:'plugin',source:'VicBot',id:p.id,name:p.id,state:p.enabled?'enabled':'disabled'})),
          ...db().marketInstalls().flatMap(({pack,enabled})=>pack.skills.map(s=>({type:'skill',source:`VicBot · ${pack.id}`,id:s.id,name:s.name,state:enabled?'enabled':'disabled'}))),
          ...(local.webSearch?[{type:'plugin', source:'Pi', id:'pi-web-access', name:'Pi Web Access',state:'web only'}]:[]),
          ...local.items.map(item=>{
            const grants=local.approved.filter(a=>a.package===item.package&&a.bin===item.bin);
            const active=grants.filter(a=>a.active);
            return {type:item.kind==='skill'?'skill':'plugin',source:`Pi · ${item.package}`,id:item.id,name:item.bin.replace(/^skill:/,''),state:active.length?'enabled':grants.length?'inactive':'not approved',tools:active.map(a=>({tool:a.tool,webOnly:a.web}))};
          }),
        ];
        if(json) return console.log(JSON.stringify(rows,null,2));
        for(const row of rows) console.log([row.type,row.source,row.name,row.state].join(' · ').replace(/[\x00-\x1f\x7f-\x9f]/g,' '));
        return;
      }
      case "list":
      case "ls": {
        const plugins = pluginCapabilities({ includePersonal: ctx.includePersonal });
        if (json) return console.log(JSON.stringify(plugins, null, 2));
        if (personal && ctx.scope !== "full") console.log("--personal ignored: this task/device is not full scope.\n");
        for (const plugin of plugins) {
          printPlugin(plugin);
          console.log("");
        }
        return;
      }
      case "show": {
        const id = rest[0];
        if (!id) throw new Error("usage: vic plugins show <id>");
        const plugin = pluginCapability(id, { includePersonal: ctx.includePersonal });
        if (!plugin) throw new Error(`unknown plugin capability: ${id}`);
        if (json) return console.log(JSON.stringify(plugin, null, 2));
        printPlugin(plugin);
        return;
      }
      case "sources": {
        const only = typeof flags.plugin === "string" ? flags.plugin : null;
        const plugins = pluginCapabilities({ includePersonal: ctx.includePersonal }).filter((plugin) => !only || plugin.id === only);
        const sources = plugins.flatMap((plugin) => plugin.sources);
        if (json) return console.log(JSON.stringify(sources, null, 2));
        if (!sources.length) return console.log("No queryable plugin source matches.");
        for (const source of sources) {
          console.log(`${source.plugin} · ${source.id} · ${source.title} (${source.locator})${source.url ? ` — ${source.url}` : ""}${source.associatedBots.length ? ` · bot ${source.associatedBots.join(", ")}` : ""}`);
        }
        return;
      }
      case "resolve": {
        const text = rest.join(" ").trim();
        if (!text) throw new Error("usage: vic plugins resolve \"<the person's words>\"");
        const resolution = resolvePluginCapabilities(text, { includePersonal: ctx.includePersonal });
        if (json) return console.log(JSON.stringify(resolution, null, 2));
        console.log(formatPluginResolution(resolution));
        return;
      }
      case "source": {
        const [sub, id, locator] = rest;
        if (sub !== "add" || !id || !locator) throw new Error("usage: vic plugins source add telegram <public channel link>");
        const result = await addPluginSource(id, locator, ctx, { refresh: !bool(flags["no-refresh"]) });
        if (json) return console.log(JSON.stringify({ source: result.source, created: result.created, refreshError: result.refreshError }, null, 2));
        console.log(`${result.created ? "Added" : "Already stored"}: ${result.source.title || `@${result.source.handle}`} (${result.source.url}) — ${result.source.postCount} post(s).`);
        if (result.refreshError) console.log(`The first public read failed; the source is stored and the error is recorded: ${result.refreshError}`);
        return;
      }
      default:
        throw new Error(`unknown plugins command: ${command}. Run \`vic plugins help\`.`);
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

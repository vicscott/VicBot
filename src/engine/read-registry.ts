import { actionKey, inlineVersion } from '../workflows';
import { createHash } from "node:crypto";
import { db } from "../store";
import { parsePluginResult } from "../plugin-result";
import { inlineActions, runPluginAction } from "../plugin-capabilities";
import { piActions, runPiAction } from "../pi-ecosystem";
import { taskSkills, readTaskSkill } from "../extensions";
import type { Run, Task } from "../types";

type Context = { task: Task; run: Run; scope: "full" | "standard"; personal: boolean; web: boolean };
type Call = { live: Task; args: string[]; signal: AbortSignal; authorized: () => Task };
export interface ReadAction {
  version?: string;
  offer: { plugin: string; action: string; version?: string; args: string[]; description: string; guide?: string; tool?: string };
  execute: (call: Call) => Promise<string> | string;
}
type Provider = (context: Context) => ReadAction[];

const guides: Provider = ({ task, personal }) =>
  taskSkills(task, personal).map((s) => ({
    version: s.sha256,
    offer: { plugin: "skill", action: s.id, version: s.sha256, args: [], guide: s.tool, description: s.description },
    execute({ live, args }) {
      if (args.length) throw Error("Skill not granted");
      return readTaskSkill(live, personal, s);
    },
  }));
const builtins: Provider = ({ task, run, scope }) =>
  inlineActions().map((a) => {
    const version = inlineVersion(a);
    return {
      version,
      offer: {
      plugin: a.plugin,
        action: a.action,
        version,
        args: a.usage.replace(/^vic plugins run \S+ \S+ /, "").split(" "),
      description: a.title,
    },
      async execute({ args }) {
        const result = await runPluginAction(a.plugin, a.action, args, {
          scope,
          includePersonal: false,
          device: task.meta.actorDevice ?? null,
          initiator: "model",
          taskId: task.id,
          runId: run.id,
          taskRole: task.role,
          runRole: "worker",
        });
        return JSON.stringify({ text: result.text, receipt: result.receipt });
      },
    };
  });
function allowedPi(web: boolean) {
  const seen = new Set<string>();
  return piActions().filter((a) => {
    const key = JSON.stringify([a.package, a.bin, a.tool]);
    if (seen.has(key)) return false;
    seen.add(key);
    return !a.web || web;
  });
}
const packages: Provider = ({ task, run, personal, web }) =>
  !personal
    ? []
    : allowedPi(web).map((a) => ({
        version: a.sha256,
        offer: { plugin: "pi", action: a.id, version: a.sha256, args: ["<JSON object as one string>"], tool: a.tool, description: a.description },
        async execute({ args, signal, authorized }) {
          const current = () => allowedPi(web).some((row) => JSON.stringify(row) === JSON.stringify(a));
          if (args.length !== 1 || !current()) throw Error("No approved Pi action");
          const params = JSON.parse(args[0]!);
          if (!params || Array.isArray(params) || typeof params !== "object") throw Error("Expected one object");
          const text = await runPiAction(a.id, params, web, signal);
          authorized();
          if (!current()) throw Error("Plugin approval changed");
          const detail = `Text returned by ${a.package}/${a.tool}, SHA256 ${createHash("sha256").update(text).digest("hex")}`;
          const receipt = parsePluginResult({
            status: "success",
            checks: [{ id: "text_returned", ok: true, detail }],
            artifacts: [],
            evidence: [detail],
            missingInputs: [],
            warnings: ["Execution only. Verify the content independently."],
          });
          if (!receipt) throw Error("Invalid tool receipt");
          db().ledger({
            taskId: task.id,
            runId: run.id,
            action: "plugin.receipt",
            initiator: "model",
            device: task.meta.actorDevice ?? null,
            detail: { plugin: "pi", action: a.id, receipt },
          });
          return text;
        },
      }));

/** One immutable set of authorized offers per turn. Only host code can contribute providers. */
export function readRegistry(context: Context, providers: readonly Provider[] = [guides, builtins, packages]) {
  const key = (plugin: string, action: string) => JSON.stringify([plugin, action]);
  const selected = context.task.meta.readChoices;
  const allowed = selected === undefined ? null : new Set<string>(JSON.parse(selected));
  const entries = new Map<string, ReadAction>();
  for (const provide of providers)
    for (const item of provide(context)) {
      const { plugin, action } = item.offer;
      // VicBot guides come only from active, pinned domain packs. Pi guides also need an exact grant.
      if (
        allowed &&
        !(plugin === "skill" && action.startsWith("v")) &&
        !allowed.has(actionKey(plugin, action, item.version))
      )
        continue;
      const id = key(plugin, action);
      if (entries.has(id)) throw Error("Duplicate plugin action");
      entries.set(id, item);
    }
  return {
    catalog: [...entries.values()].map(({ offer }) => offer),
    find: (plugin: string, action: string) => entries.get(key(plugin, action))?.execute,
  };
}

import { retryRead, networkFailure } from './retry-read';
import type { Task, Run } from "../types";
import { actionKey } from "../workflows";
import { connectionOffers, connectionQuery } from "../connection-actions";
import { changeDraft, destinations } from "../connection-drafts";
import { mailAccounts } from "../mailbox";
import { pluginTools } from "../harness/plugin-contract";
import { validateReader } from "../harness/pi-contract";
import { db } from "../store";
import { inlineTextLocation } from './tool-receipts';
import { readRegistry } from "./read-registry";
import type { HostRunReceipts } from "./host-direct";

type Registry = ReturnType<typeof readRegistry>;
export function pluginGateway(task: Task, run: Run, registry: Registry, web: boolean, request = task.goal, receipts?: HostRunReceipts) {
  const device = task.meta.actorDevice!;
  const selected = task.meta.readChoices === undefined ? null : new Set<string>(JSON.parse(task.meta.readChoices));
  const connections = connectionOffers().filter(
    (o) => (web || !o.web) && (!selected || selected.has(actionKey(o.plugin, o.action, o.version))),
  );
  const targets = selected ? [] : destinations();
  const catalog = [...registry.catalog, ...connections];
  // Keep opaque message IDs in this run, scoped to the originating account and folder.
  // Never infer valid IDs from the text of an email or another plugin's output.
  const mailReads = new Set<string>();
  const mailKey = (plugin: string, account: string, folder: string, id: string) => JSON.stringify([plugin, account, folder, id]);
  const names = targets.length ? Object.keys(pluginTools) : catalog.length ? ["plugins__query"] : [];
  const activeCatalog = (live: Task) => {
    const enabled = web && process.env.VICBOT_PI_WEB !== "0";
    const current = [
      ...readRegistry({ task: live, run, scope: "full", personal: true, web: enabled }).catalog,
      ...connectionOffers().filter((o) => enabled || !o.web),
    ];
    const keys = new Set(current.map((o) => actionKey(o.plugin, o.action, o.version)));
    return catalog.filter((o) => keys.has(actionKey(o.plugin, o.action, o.version)));
  };
  const visibleTargets = () =>
    destinations().filter((t) => targets.some((a) => a.plugin === t.plugin && a.account === t.account && a.from === t.from));
  return {
    names,
    async call(name: string, input: unknown, authorized: () => Task, sensitive: () => boolean, markPrivate: () => void) {
      if (!names.includes(name)) throw Error("Plugin permission missing");
      validateReader(name, input, true);
      const {
        plugin,
        action,
        version,
        args = [],
        id,
        expectedVersion,
      } = input as { plugin: string; action?: string; version?: string; args?: string[]; id?: string; expectedVersion?: number };
      const op = name.slice("plugins__".length);
      const live = authorized();
      const receipt = (operation: string, ok: boolean, proof?: Record<string,unknown>) =>
        db().ledger({
          taskId: task.id,
          runId: run.id,
          device,
          initiator: "model",
          action: "plugin.operation",
          detail: { name, plugin, operation, version, ok, ...proof },
        });
      const answer = (result: object) => {
        authorized();
        const value = JSON.stringify({ ok: true, tool: name, result });
        if (value.length > 62000) throw Error("Result too large");
        return value;
      };
      function evidence(operation: string, result: object, check: (now: Task) => boolean) {
        if (!receipts) return;
        const rows = (receipts.evidence ??= []);
        const binding = [
          "actorDevice",
          "actorScope",
          "hostPlanC",
          "connectionRow",
          "connectionNetwork",
          "personRowId",
          "readChoices",
          "packs",
          "workspaceOnly",
          "conversationOnly",
          "semanticKnowledgeOnly",
        ];
        rows.push({
          kind: "connection",
          id: `${plugin}.${operation}`,
          version: version ?? String(task.meta.connectionRow),
          text: JSON.stringify(result).slice(0, 6000),
          current: (now) =>
            now.id === task.id &&
            !now.parentId &&
            now.role === task.role &&
            !["cancelled", "failed"].includes(now.status) &&
            binding.every((k) => now.meta[k] === task.meta[k]) &&
            check(now),
        });
      }
      const actions = activeCatalog(live);
      if (op === "query" && !action) {
        return answer({
          actions: actions.filter((o) => !plugin || o.plugin === plugin),
          targets: visibleTargets()
            .filter((t) => !plugin || t.plugin === plugin)
            .map(({ plugin, account }) => ({ plugin, account })),
        });
      }
      if (op !== "query" || action === "drafts") {
        if (!visibleTargets().some((t) => t.plugin === plugin && (op === "query" || op === "delete" || t.account === args[0])))
          throw Error("Draft permission changed");
        markPrivate();
        const draft = changeDraft(device, task.id, op, plugin, args, id, expectedVersion);
        const output = answer(draft);
        evidence(`drafts.${op}`, draft, () =>
          visibleTargets().some((t) => t.plugin === plugin && (op === "query" || op === "delete" || t.account === args[0])),
        );
        receipt(op, true);
        return output;
      }
      const offer = connections.find((o) => o.plugin === plugin && o.action === action && o.version === version);
      const registered = registry.catalog.find((o) => o.plugin === plugin && o.action === action && o.version === version);
      const stillGranted = (items: typeof actions) =>
        items.some((o) => o.plugin === plugin && o.action === action && o.version === version);
      if (!action || !version || !stillGranted(actions)) throw Error("Unknown plugin or version");
      // Outbound reads cannot use material learned from files, other accounts or memory.
      const external = plugin === "pi" || !!offer?.web;
      if (external && sensitive()) {
        const account = plugin === "mail" ? args[0] : undefined;
        const values = account && mailAccounts().some((a) => a.id === account) ? args.slice(1) : args;
        const folder = values[1] === "--folder" && values.length === 3 ? values[2] : undefined;
        const knownMessage =
          action === "read" && (values.length === 1 || !!folder) && mailReads.has(mailKey(plugin, account ?? "", folder ?? "", values[0]!));
        if (plugin === "pi" || (!knownMessage && values.some((value) => !request.includes(value))))
          throw Error("No permission to send private inputs");
      }
      if (!external || offer) markPrivate();
      let retries = 0;
      const active = () => {
        const now = authorized();
        return stillGranted(activeCatalog(now)) && (!external || process.env.VICBOT_PI_WEB !== '0');
      };
      const options = { active, onRetry(reason: string, retry: number) {
        retries = retry;
        db().ledger({ taskId: task.id, runId: run.id, device, initiator: 'engine', action: 'plugin.read.retry', detail: { plugin, action, reason, retry } });
      } };
      try {
        let result: object;
        if (offer) {
          const query = () => connectionQuery(
            offer,
            args,
            {
              scope: "full",
              includePersonal: true,
              taskId: task.id,
              runId: run.id,
              device,
              taskRole: task.role,
              runRole: "worker",
              initiator: "model",
            },
            request,
            () => {
              try { return active(); }
              catch { return false; }
            },
          );
          // Article transport owns its retry budget. Never replay a multi-step image/model run.
          result = offer.web && plugin !== 'wechat-article' && plugin !== 'wechat' ? await retryRead(query, options) : await query();
          if ((plugin === "mail" || plugin === "outlook") && "messageIds" in result && Array.isArray(result.messageIds)) {
            const account = plugin === "mail" ? (args[0] ?? "") : "";
            const folder = args.includes("--folder") ? args[args.indexOf("--folder") + 1] : "";
            for (const uid of result.messageIds) if (typeof uid === "string") mailReads.add(mailKey(plugin, account, folder ?? "", uid));
          }
        } else {
          const execute = registry.find(plugin, action);
          if (!execute) throw Error("Unavailable plugin");
          const signal = AbortSignal.timeout(52000);
          const invoke = async () => execute({ live: authorized(), args, signal, authorized });
          // A third-party Pi tool has no enforced idempotency contract.
          const text = plugin === 'pi' ? await invoke() : await retryRead(invoke, {
            ...options, active: () => !signal.aborted && active(),
          });
          result = { text: text.slice(0, 14000), truncated: text.length > 14000, tool: registered?.tool };
        }
        if (!stillGranted(activeCatalog(authorized()))) throw Error("Plugin permission changed");
        const value = answer(result);
        const failed = 'fetched' in result && result.fetched === false;
        if (!failed) evidence(action, result, (now) => stillGranted(activeCatalog(now)));
        const reference = plugin==='zotero' || plugin==='endnote';
        const location=reference && action==='search' ? inlineTextLocation(task.goal,args[0]!) : undefined;
        receipt(action, !failed, {
          label:registered?.tool, web:offer?.web, networkDisabled:!web && !task.web,
          ...(location?{location,verbatimLines:args[0]!.split(/\r?\n/u).length}:{}),
        });
        return value;
      } catch (error) {
        receipt(action, false);
        const reason = networkFailure(error);
        if (reason && retries === 2 && active()) {
          return answer({ fetched: false, reason, retries, attempted: { plugin, action } });
        }
        throw error;
      }
    },
  };
}

import { createHash } from "node:crypto";
import { pluginCapabilities, runPluginAction, type PluginRunContext } from "./plugin-capabilities";
import { referenceOffers, queryReferences, type ReferenceId } from "./reference-connections";
import { destinations } from "./connection-drafts";
import { articleOffers, queryArticle } from './article-plugin';
export { articleResult } from './article-plugin';
import { xSearchRecent } from "./x";
import { publicQuery } from "./engine/public-query";

type Offer = { plugin: string; action: string; args: string[]; description: string; version: string; web: boolean };
export function connectionOffers(): Offer[] {
  const offers: Offer[] = [...referenceOffers(), ...articleOffers()];
  const targets = destinations();
  for (const { id: plugin, status, actions, sources } of pluginCapabilities({ includePersonal: true })) {
    if (!status.installed) continue;
    const add = (action: string, description: string, args: string[], web: boolean) => {
      const version = createHash("sha256")
        .update(
          JSON.stringify([
            "connections-v1",
            plugin,
            action,
            args,
            status.connected,
            sources.map((s) => s.id),
            targets.filter((t) => t.plugin === plugin),
          ]),
        )
        .digest("hex");
      offers.push({ plugin, action, args, description, web, version });
    };
    add("status", "Check connection readiness", [], false);
    if (plugin === 'wechat' && articleOffers().length) add('article', 'Compatibility alias for wechat-article.query', ['<article URL>'], true);
    if (plugin === "x" && status.connected)
      add("search", "Search recent public posts on X by explicit user keywords. Requires X API search access.", ["<keywords>"], true);
    if (!["mail", "telegram", "x", "outlook", "alarms"].includes(plugin) || (!status.connected && plugin !== "telegram")) continue;
    for (const a of actions)
      if (a.readOnly) {
        const usage =
          a.usage
            .split(" ")
            .slice(5)
            .join(" ")
            .replace("[--refresh]", "")
            .match(/\[[^\]]+\]|<[^>]+>|\S+/g) ?? [];
        add(a.id, a.title, usage, ["x", "outlook"].includes(plugin) || (plugin === "mail" && a.id !== "accounts"));
      }
  }
  return offers;
}
export async function connectionQuery(offer: Offer, args: string[], ctx: PluginRunContext, goal: string, active = () => true) {
  const { plugin, action, version } = offer;
  if (action === "status") {
    const item = pluginCapabilities().find((c) => c.id === plugin)!;
    const { installed, configured, connected } = item.status;
    return { installed, configured, connected };
  }
  if (plugin === "zotero" || plugin === "endnote") return queryReferences(plugin as ReferenceId, version, action, args);
  if ((plugin === 'wechat-article' && action === 'query') || (plugin === 'wechat' && action === 'article')) {
    return queryArticle(args, goal, {
      active,
      async vision(images, language) {
        if (!ctx.taskId || !active()) return [];
        const { extractMessageImages } = await import('./engine/message-vision');
        return extractMessageImages(ctx.taskId, null, ['wechat-article'], images, language);
      },
    });
  }
  if (plugin === "x" && action === "search") {
    const q = args[0]?.trim();
    if (!q || args.length !== 1 || !goal.includes(q)) throw Error("Invalid search arguments");
    return { scope: "X recent public posts", posts: await xSearchRecent(publicQuery(q)) };
  }
  if (args.some((s) => s.startsWith("--refresh"))) throw Error("Refresh is not granted");
  const result = await runPluginAction(plugin, action, args, ctx);
  const rows =
    plugin === "mail" && ["list", "search"].includes(action)
      ? (result.data as { messages?: unknown })?.messages
      : plugin === "outlook" && ["mail", "search"].includes(action)
        ? result.data
        : null;
  const messageIds = Array.isArray(rows)
    ? rows.flatMap((row) => {
        const value = plugin === "mail" ? row?.uid : row?.id;
        return typeof value === "number" || typeof value === "string" ? [String(value)] : [];
      })
    : undefined;
  return { text: result.text.slice(0, 12000), truncated: result.text.length > 12000, sourceIds: result.sourceIds, messageIds };
}

import { deferBus } from "./bus";
import { deferWake } from "./wake/kick";
import { saveSource } from "./library";
import { db } from "./store";
import { submit, type Actor } from "./engine/tasks";
import { personSaid } from "./engine/host";
import { recognizeCapability, resetCapabilityRequest } from "./capabilities/registry";
import { clip } from "./urls";
import { canonicalWechatArticleUrl } from "./wechat-identity";
import { resolveContentReading } from "./content-policy";

/** Only the canonical URL enters the conversation. Keep the original share URL for retrieval. */
export function queueWechatReading(url: string, title: string, actor: Actor, parallel?: string, internal = false) {
  if (!resolveContentReading("wechat-article").allowed) throw new Error("内容读取已在设置中禁用。");
  const canonical = canonicalWechatArticleUrl(url);
  if (!canonical) throw new Error("无法识别这条公众号链接。");
  return deferWake(() => deferBus(() => db().tx(() => {
    const goal = `阅读并总结这篇公众号文章\n${canonical}`;
    const match = recognizeCapability(goal, "zh");
    if (!match) throw new Error("未能创建阅读任务。");
    const request = match.request;
    const task = submit(request.goal, { fresh: true, parallel }, actor, {
      internalReading:internal,
      plan: {
        route: request.route ?? "explore",
        effort: request.effort ?? "standard",
        shape: "single",
        web: request.web ?? true,
        research: false,
        chat: false,
        knowledgeOnly: false,
        reason: "programmatic WeChat reading capability",
      },
      contract: request.contract ?? { acceptance: [], constraints: [], artifacts: [] },
      web: request.web ?? true,
      meta: { ...request.meta, ...resetCapabilityRequest(null, match), actorDevice: actor.device, actorScope: actor.scope, packs: "[]" },
      onCreated: (created) => {
        if (!internal) personSaid(goal, created.id, null, { decision: "new", taskId: created.id, reason: "new", confidence: 1, alt: null, noteId: null });
      },
    });
    if (task.meta.articleReading !== "1") throw new Error("未能创建阅读任务。");
    const { item } = saveSource({ url: canonical, articleUrl: canonical, title: title || undefined, taskId: task.id, understandingTaskId: task.id, originDetail: "微信转发" }, actor);
    if (!item.taskId && !item.rootId) db().putSavedSource({ ...item, taskId: task.id, rootId: task.rootId });
    const name = item.title || "微信公众号文章";
    db().patchTask(task.id, { title: clip(name, 100), meta: { ...task.meta, articleUrl: url, articleSourceId: item.id } });
    return { id: task.id, name };
  })));
}

import { articleConversationLanguage, articleMemoryKey, renderArticleBrief } from "../article-brief";
import { articleMemoryCandidate, saveArticleMemoryState, verifyArticleMemory } from "../article-memory";
import { prepareArticleReading } from "../article-intake";
import { failArticleUnderstanding, persistArticleUnderstanding } from "../article-understanding";
import { updateArticleSource } from "../library";
import { db } from "../store";
import { type ArticleMemoryStatus, type Task } from "../types";
import { ARTICLE_EVIDENCE_CHARS } from "../article-store";
import { articleReadingGoal, articleReadingMeta, articleReadingRequest, explicitlyRememberArticle } from "../article-reading";
import type { Capability, CapabilityCheck, CapabilityHost, CapabilitySay, CapabilityStep } from "./types";

const FINAL_STATUSES = new Set(["done", "blocked", "failed", "cancelled"]);

function sourceFor(task: Task) {
  const id = task.meta.articleSourceId ?? task.meta.articleUnderstanding;
  return id ? db().savedSource(id) : null;
}

function memoryStatus(task: Task): ArticleMemoryStatus {
  const source = sourceFor(task);
  return source?.articleMemory ?? { status: "not_requested", key: null, updatedAt: null, verifiedAt: null, queries: [], error: null };
}

function steps(task: Task, checks: { id: string; ok: boolean; detail: string; attempt: number }[]): CapabilityStep[] {
  const language = articleConversationLanguage(task);
  const zh = language === "zh";
  const source = sourceFor(task);
  const active = !["done", "failed", "cancelled", "blocked"].includes(task.status);
  const check = (id: string) => checks.filter((entry) => entry.id === id).at(-1);
  const prepared = task.meta.articlePrepared === "1" || !!source?.articleEvidence?.length;
  const understood = !!source?.articleUnderstanding && ["complete", "partial"].includes(source.articleUnderstanding.status);
  const notRequested = task.meta.articleDelivery !== "read-and-remember";
  const memory = check("article-memory");
  const delivered = check("article-delivery")?.ok === true || (task.status === "done" && task.meta.articleDelivery === "save");
  const currentMemory = memoryStatus(task);
  const remembered = (notRequested && task.status === "done") ||
    (task.status === "done" && (currentMemory.status === "review" || currentMemory.status === "saved" || currentMemory.status === "verified" && memory?.ok === true));
  const failureReason = task.statusReason ?? checks.find((entry) => !entry.ok)?.detail ?? null;
  const stages: CapabilityStep[] = [
    { key: "read", title: zh ? "读取正文" : "Read the source", done: prepared, reason: prepared ? null : failureReason },
    {
      key: "verify", title: zh ? "核对论文与数据" : "Check the paper and data", done: understood,
      reason: understood ? null : check("article-evidence")?.ok === false ? check("article-evidence")!.detail : failureReason,
    },
    {
      key: "deliver", title: task.meta.articleDelivery === "save" ? (zh ? "保存到知识库" : "Save to the Library") : (zh ? "发送速览" : "Send the brief"),
      done: delivered || (task.meta.articleDelivery !== "save" && task.status === "done"), reason: delivered ? null : failureReason,
    },
    {
      key: "remember", title: currentMemory.status === "review" ? (zh ? "提交记忆建议" : "Suggest a memory") : zh ? "保存并验证记忆" : "Save and verify memory", done: remembered,
      reason: remembered ? null : memory?.ok === false ? (zh ? "速览已保存，长期记忆验证未通过。" : "Brief saved. Long-term recall could not be verified.") : failureReason,
    },
  ];
  return stages.map((stage, index) => ({
    ...stage,
    checkIds: index === 0 ? ["article-read"] : index === 1 ? ["article-evidence", "article-understanding"] : index === 2 ? ["article-delivery"] : ["article-memory"],
    reason: stage.done || !stage.reason || active || stages.findIndex((entry) => !entry.done) !== index ? null : stage.reason,
    ...(stage.done && index === 0 ? { reason: zh ? "正文与出处已保存" : "Source text and provenance saved" } : {}),
    ...(stage.done && index === 1 ? { reason: zh ? "结构化解读已保存，缺失信息已标注" : "Structured reading saved with explicit gaps" } : {}),
    ...(stage.done && index === 2 ? { reason: task.meta.articleDelivery === "save" ? (zh ? "结构化速览已保存到知识库" : "The structured brief is saved in the Library") : (zh ? "聊天与知识库使用同一份速览" : "Chat and Library use the same brief") } : {}),
    ...(stage.done && index === 3 ? { reason: notRequested ? (zh ? "本次未要求长期记忆" : "Long-term memory was not requested") : currentMemory.status === "verified" ? (zh ? "召回验证通过" : "Recall verification passed") : currentMemory.status === "review" ? (zh ? "在记忆收件箱等待确认" : "Awaiting review in the memory inbox") : (zh ? "已写入，召回未验证" : "Written; recall is not verified") } : {}),
    ...(index > 0 && !stages.slice(0, index).every((entry) => entry.done) && active ? { reason: null } : {}),
  }));
}

export const articleReadingCapability: Capability = {
  id: "article-reading",
  version: "1",
  permissions: { network: true, libraryWrite: true, memoryCandidate: true },
  ready(task) {
    return (task.meta.capability === this.id || task.meta.articleReading === "1") && task.meta.capabilityPrepared !== "1" && task.meta.articlePrepared !== "1";
  },
  reset(_target, request) {
    return {
      articlePrepared: "0",
      articleSourceId: "",
      articleUnderstanding: "",
      capabilityRequestId: request.meta.articleRequestId ?? "",
      capabilityPrepared: "0",
    };
  },
  recognize(text, language) {
    const request = articleReadingRequest(text, language === "zh" || language === "en" ? language : null);
    if (!request) return null;
    return {
      id: "article-reading",
      version: "1",
      request: {
        ...request,
        goal: articleReadingGoal(request),
        route: "explore" as const,
        effort: "standard" as const,
        web: true,
        shape: "single" as const,
        meta: { ...articleReadingMeta(request), capability: "article-reading", capabilityLanguage: request.language },
      },
      permissions: this.permissions,
    };
  },
  async prepare(task) {
    const prepared = await prepareArticleReading(task);
    const context = prepared.context;
    return {
      task: prepared.task,
      ...(context ? { context: {
        name: context.name,
        text: context.text.slice(0, context.name === "article-evidence" ? ARTICLE_EVIDENCE_CHARS : 6000),
        ...(context.source ? { source: context.source.slice(0, 40) } : {}),
        ...(context.name === "article-evidence" ? { chars: ARTICLE_EVIDENCE_CHARS } : {}),
      } } : {}),
    };
  },
  fail(task, reason) {
    const id = task.meta.articleUnderstanding ?? task.meta.articleSourceId;
    if (id && task.meta.articleUnderstanding) failArticleUnderstanding(id, task.id);
    if (!id) return;
    updateArticleSource(id, { articleMemory: { status: "failed", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: reason } });
  },
  memoryRevised(note) {
    if (!note.key.startsWith("article-")) return;
    const sourceId = note.sourceRef?.startsWith("library:") ? note.sourceRef.slice(8) : null;
    const source = sourceId ? db().savedSource(sourceId) : db().savedSources().find((item) => articleMemoryKey(item) === note.key);
    if (!source?.articleMemory || (source.articleMemory.key ?? articleMemoryKey(source)) !== note.key) return;
    saveArticleMemoryState(source, {
      ...source.articleMemory,
      status: note.recall ? "saved" : "disabled",
      updatedAt: Date.now(),
      verifiedAt: null,
      error: null,
    });
  },
  deliver(task, result, host) {
    const source = sourceFor(task);
    if (!source) throw new Error("the article task has no saved source");
    const language = articleConversationLanguage(task);
    const persisted = persistArticleUnderstanding(source.id, result, language);
    const delivery = task.meta.articleDelivery === "save" ? "save" : task.meta.articleDelivery === "summarize" ? "summarize" : "read-and-remember";
    const checks: CapabilityCheck[] = [];
    let memory: ArticleMemoryStatus = { status: "not_requested", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null };
    if (delivery === "read-and-remember" && explicitlyRememberArticle(task.meta.articleRequest ?? "")) {
      const current = db().savedSource(source.id)!;
      const candidate = articleMemoryCandidate(current, persisted.understanding.language);
      try {
        const committed = host.commitMemory(task.id, [candidate], { origin: "plugin", sourceRef: `library:${source.id}`, requireDone: false });
        if (!committed.length) throw new Error("the host did not commit the article memory candidate");
        memory = verifyArticleMemory(source.id, persisted.understanding.language, candidate.key);
      } catch (error) {
        memory = saveArticleMemoryState(current, { status: "failed", key: candidate.key, updatedAt: Date.now(), verifiedAt: null, queries: [], error: (error as Error).message });
      }
      checks.push({
        id: "article-memory", ok: memory.status === "verified",
        kind: "article-brief", blocking: false,
        detail: memory.status === "verified" ? `the authoritative brief was recalled by ${memory.queries.length} check queries: ${memory.queries.join(" · ")}` : `article memory was not verified: ${memory.error ?? "unknown memory error"}`,
      });
    } else if (delivery === "read-and-remember") {
      const current = db().savedSource(source.id)!;
      const candidate = articleMemoryCandidate(current, persisted.understanding.language);
      const [decision] = host.proposeMemory(task.id, [candidate], `library:${source.id}`);
      saveArticleMemoryState(current, { ...memory, status: decision === "accept" ? "saved" : decision === "reject" ? "not_requested" : "review", key: decision === "reject" ? null : candidate.key });
      checks.push({ id: "article-memory", ok: true, kind: "article-brief", detail: language === "zh" ? "已处理长期记忆建议。" : "Processed the suggested memory." });
    } else {
      saveArticleMemoryState(db().savedSource(source.id)!, memory, persisted.understanding.language);
      checks.push({ id: "article-memory", ok: true, kind: "article-brief", detail: language === "zh" ? "本次未要求长期记忆；结构化速览已保存到知识库。" : "Long-term memory was not requested; the structured brief is saved in the Library." });
    }
    const saved = db().savedSource(source.id);
    const delivered = saved?.articleUnderstanding?.briefText;
    if (!delivered) {
      checks.push({ id: "article-delivery", ok: false, kind: "article-brief", detail: "the structured article brief was not available for delivery" });
      return { result, checks };
    }
    checks.push({
      id: "article-delivery", ok: true, kind: "article-brief",
      detail: delivery === "save"
        ? language === "zh" ? `结构化速览已保存到知识库（${delivered.length} 字符），可直接浏览。` : `The structured brief is saved in the Library (${delivered.length} characters) and ready to browse.`
        : language === "zh" ? `聊天回复与知识库使用同一份 ${delivered.length} 字符速览。` : `The chat reply and Library entry use the same ${delivered.length}-character brief.`,
    });
    const final = delivery === "save"
      ? language === "zh" ? `已收藏并结构化保存「${saved!.articlePaper?.title ?? saved!.title ?? saved!.url}」。可在知识库中浏览；本次未要求长期记忆。` : `Saved “${saved!.articlePaper?.title ?? saved!.title ?? saved!.url}” with its structured reading. Browse it in the Library; long-term memory was not requested.`
      : delivered;
    return { result: final, checks };
  },
  steps,
  view(task) {
    return {
      kind: "article",
      goal: task.meta.articleGoal ?? task.goal,
      language: articleConversationLanguage(task),
      delivery: task.meta.articleDelivery === "save" ? "save" : task.meta.articleDelivery === "summarize" ? "summarize" : "read-and-remember",
      memory: memoryStatus(task).status,
      initialDeliverable: task.meta.capabilityInitialDeliverable,
      doneWhen: task.meta.capabilityDoneWhen,
      scopeLabel: task.meta.capabilityScopeLabel,
      scope: task.meta.capabilityScope,
    };
  },
  start(task, harness) {
    const zh = articleConversationLanguage(task) === "zh";
    const delivery = task.meta.articleDelivery === "save"
      ? zh ? "完成后保存到知识库" : "I’ll save it to the Library when finished"
      : zh ? "完成后会在聊天中发送速览" : "I’ll send the brief in chat when it’s ready";
    return zh ? `已开始阅读任务 #${task.id} · ${harness}。${delivery}。` : `Started reading task #${task.id} · ${harness}. ${delivery}.`;
  },
  status(task) {
    const zh = articleConversationLanguage(task) === "zh";
    const labels: Record<string, [string, string]> = {
      needs_route: ["等待分配", "waiting for a route"], queued: ["排队中", "queued"], working: ["阅读与核实中", "reading and checking"],
      waiting_input: ["等待你的回复", "waiting for you"], waiting_approval: ["等待确认", "waiting for approval"], verifying: ["正在检查速览和记忆", "checking the brief and memory"],
      done: ["已完成", "done"], blocked: ["已暂停", "blocked"], failed: ["未完成", "failed"], cancelled: ["已取消", "cancelled"],
      waiting_child: ["等待子任务", "waiting for sub-tasks"], waiting_timer: ["等待后续执行", "scheduled"],
    };
    const lines = [`#${task.id} ${labels[task.status]?.[zh ? 0 : 1] ?? task.status}${task.harness ? ` · ${task.harness}` : ""}${task.statusReason ? `：${task.statusReason}` : ""}`];
    const source = sourceFor(task);
    const current = steps(task, []).find((stage) => !stage.done);
    if (current) lines.push(`${zh ? "当前步骤" : "Current step"}：${current.title}`);
    lines.push(`${zh ? "已用" : "Used"} ${task.used.toolCalls}/${task.budget.toolCalls} ${zh ? "次工具调用" : "tool calls"} · ${task.used.minutes.toFixed(1)}/${task.budget.minutes} min.`);
    if (source?.articleMemory?.status) lines.push(`${zh ? "记忆" : "Memory"}：${source.articleMemory.status}`);
    return lines.join("\n");
  },
  report(task) {
    if (!FINAL_STATUSES.has(task.status) || task.status === "cancelled") return null;
    const language = articleConversationLanguage(task);
    const source = sourceFor(task);
    if (task.status === "done") {
      if (task.meta.articleDelivery === "save") return task.result || (language === "zh" ? "已收藏并结构化保存。" : "Saved with its structured reading.");
      return source?.articleUnderstanding?.briefText ?? (source ? renderArticleBrief(source, language) : task.result) ?? "";
    }
    const why = task.statusReason || (language === "zh" ? "阅读任务未完成；原始日志保留了具体原因。" : "The reading task did not finish; see the raw log for the reason.");
    return `${task.status === "blocked" ? (language === "zh" ? "已暂停" : "Blocked") : (language === "zh" ? "未完成" : "Not finished")}: #${task.id} ${task.title}\n${why}`;
  },
  discussion(task, says) {
    const seenUser = new Set<string>();
    const requested = task.meta.articleRequest;
    const discussion = says.filter((say) => {
      if (say.from === "You") {
        const key = `${say.taskId}\u0000${say.text}`;
        if (seenUser.has(key)) return false;
        seenUser.add(key);
        if (requested && say.taskId === task.id && (say.text === requested || say.text === task.goal || say.text === task.meta.articleRequest)) say = { ...say, text: requested };
        return true;
      }
      return say.tone === "ask" || say.markdown === true || say.from === "VicBot checks" || /(?:正文|出处|论文原文|Article evidence|paper was|Direct article retrieval)/i.test(say.text);
    });
    if (task.status === "done" && task.result) discussion.push({ ts: task.updatedAt, from: "VicBot", to: "You", text: task.result, tone: "ok", taskId: task.id, markdown: true });
    return discussion;
  },
  checkLabel(task, event) {
    if (!event.checkId.startsWith("article-")) return "";
    const zh = articleConversationLanguage(task) === "zh";
    if (!zh) return `${event.ok ? "✓" : "✗"} ${event.detail}`;
    if (event.checkId === "article-memory") return event.ok ? "✓ 已保存并验证记忆召回。" : "✗ 速览已保存，长期记忆验证未通过。";
    if (event.checkId === "article-delivery") return event.ok ? "✓ 速览已发送并保存到知识库。" : `✗ 速览未能发送：${event.detail}`;
    return `${event.ok ? "✓" : "✗"} ${event.detail}`;
  },
  notice(text) {
    return /(?:正文|出处|论文原文|Article evidence|paper was|Direct article retrieval)/i.test(text);
  },
  check(task, kind) {
    const source = sourceFor(task);
    if (!source) return { ok: false, detail: "the task has no linked saved article" };
    if (kind === "article-brief") {
      const brief = source.articleUnderstanding?.briefText;
      if (!brief?.trim()) return { ok: false, detail: "the structured article brief has not been saved" };
      const expected = renderArticleBrief(source, source.articleUnderstanding?.language ?? "zh");
      return brief === expected ? { ok: true, detail: `the structured brief is saved (${brief.length} characters) and includes each supported field or an explicit missing-information statement` } : { ok: false, detail: "the saved brief differs from the structured reading" };
    }
    return null;
  },
};

import { articleConversationLanguage, articleMemoryKey, renderArticleBrief } from "../article-brief";
import { saveArticleMemoryState } from "../article-memory";
import { isWechatArticleUrl } from "../wechat-article";
import { readingConnections } from "../reading-connections";
import { wechatRecovery } from '../wechat-recovery';
import { articleImageStore, articleReadingContext, prepareArticleReading } from "../article-intake";
import { failArticleUnderstanding, persistArticleUnderstanding, recordFromSource } from "../article-understanding";
import { contentFocusPrompt, contentFollowUp, contentPlanFor, contentPrimaryOf, contentTagsOf, type ContentPlan } from "../content-plan";
import { updateArticleSource } from "../library";
import { db } from "../store";
import { type ArticleMemoryStatus, type Task } from "../types";
import { ARTICLE_EVIDENCE_CHARS } from "../article-store";
import { articleReadingGoal, articleReadingMeta, articleReadingRequest } from "../article-reading";
import { readingKindOfTask, readingSourceKindOf, readingSourceLabel } from "../reading-source";
import { clearReadingReaders } from "../reading-seam";
import { articleDeliveryFailure, deliverArticleMemory, deliveryLevelDetail, markReadingDeliveryLevel, preserveReadingGrade, refreshDurableArticleBrief, runOptionalArticleStep, safeArticleDeliveryDiagnostic, sameArticleRequest, savedBriefResult, validateDurableArticleBrief } from "../article-delivery";
import type { Capability, CapabilityCheck, CapabilityHost, CapabilitySay, CapabilityStep } from "./types";

const FINAL_STATUSES = new Set(["done", "blocked", "failed", "cancelled"]);

/** The semantic plan a reading stored; the lexical pass only serves a legacy task with no label. */
function planFor(task: Task, source: NonNullable<ReturnType<typeof sourceFor>>): ContentPlan {
  const record = recordFromSource(source);
  const primary = contentPrimaryOf(task.meta.contentPrimary);
  if (!primary) return contentPlanFor("general", [], false);
  let tags: import("../content-plan").ContentPrimary[] = [];
  try {
    const raw = JSON.parse(task.meta.contentTags ?? "[]") as unknown;
    tags = contentTagsOf(raw, primary);
  } catch {}
  const practical = primary === "resources" || primary === "tutorial" || primary === "notice"
    || primary === "lifestyle" || primary === "travel" || primary === "opinion";
  const academic = primary === "paper" || primary === "review" || tags.includes("paper") || tags.includes("review");
  return contentPlanFor(primary, tags, task.meta.readingSearch === "1" || (!practical && academic));
}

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
  const deliverable = task.meta.readingDeliveryLevel !== "unavailable";
  const delivered = deliverable && (check("article-delivery")?.ok === true || (task.status === "done" && task.meta.articleDelivery === "save"));
  const currentMemory = memoryStatus(task);
  const remembered = (notRequested && task.status === "done") ||
    (task.status === "done" && (currentMemory.status === "review" || currentMemory.status === "saved" || currentMemory.status === "verified" && memory?.ok === true));
  const failureReason = task.statusReason ?? checks.find((entry) => !entry.ok)?.detail ?? null;
  const sourceKind = readingKindOfTask(task);
  const readTitle = sourceKind === "xiaohongshu" ? (zh ? "读取笔记正文" : "Read the note")
    : sourceKind === "x" ? (zh ? "读取帖子正文" : "Read the post")
      : sourceKind === "pdf" ? (zh ? "读取 PDF" : "Read the PDF")
        : sourceKind === "web" ? (zh ? "读取网页正文" : "Read the page")
          : (zh ? "读取正文" : "Read the source");
  const verifyTitle = sourceKind && sourceKind !== "wechat-article" && sourceKind !== "pdf"
    ? (zh ? "核对来源与证据" : "Check the source and evidence")
    : (zh ? "核对论文与数据" : "Check the paper and data");
  const stages: CapabilityStep[] = [
    { key: "read", title: readTitle, done: prepared, reason: prepared ? null : failureReason },
    {
      key: "verify", title: verifyTitle, done: understood,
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
      articleConnections: "",
      articleSourceId: "",
      articleUnderstanding: "",
      readingDeliveryLevel: "",
      readingImageNote: "",
      capabilityRequestId: request.meta.articleRequestId ?? "",
      capabilityPrepared: "0",
    };
  },
  recognize(text, language) {
    const request = articleReadingRequest(text, language === "zh" || language === "en" ? language : null);
    if (!request) return null;
    const staged = isWechatArticleUrl(request.url) && request.delivery !== "save";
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
        meta: { ...articleReadingMeta(request), capability: "article-reading", capabilityLanguage: request.language,
          readingSourceKind: readingSourceKindOf(request.url) ?? "", readingSourceUrl: request.url,
          readingPhase: staged ? "preview" : "", readingSummary: "", readingAbstract: "", readingAbstractRequest: "", readingAbstractRow: "",
          readingAbstractTitle: "", readingAbstractUrl: "", readingAbstractProvider: "", readingDoi: "",
          ...(staged ? { capabilityInitialDeliverable: "公众号速览", capabilityDoneWhen: "先给出速览，按选择记忆或深入解读", capabilityScope: "先读公众号正文，选择深入解读后再查原文" } : {}),
        },
      },
      permissions: this.permissions,
    };
  },
  restoreContext(task) {
    const source = sourceFor(task);
    if (!source) throw new Error("The prepared article is no longer available.");
    const plan = planFor(task, source);
    const focus = task.meta.readingPhase === "question"
      ? "Answer the latest follow-up directly in the summary using only the saved evidence. Explicitly identify missing details. Do not reconstruct a list from its title. / 在摘要中直接回答用户最新追问，缺失的信息明确说明，禁止凭标题补全清单。" +
        (task.meta.readingSourceKind === "xiaohongshu" ? " 来源为小红书笔记，不能称为公众号或论文。只使用已提供的摘录，不要搜索本地文件。" : "")
      : ["deep", "analysis"].includes(task.meta.readingPhase ?? "") && plan.primary !== "paper" && plan.primary !== "review"
      ? contentFocusPrompt(contentFollowUp(plan.primary, source.articleEvidence?.map((item) => item.text).join("\n").slice(0, 24_000) ?? ""), plan.primary, articleConversationLanguage(task))
      : "";
    const context = articleReadingContext(source, articleConversationLanguage(task), task.meta.articleDelivery ?? "read-and-remember", plan, focus, task.meta.readingImageNote ?? "");
    return { ...context, chars: ARTICLE_EVIDENCE_CHARS, text: context.text.slice(0, ARTICLE_EVIDENCE_CHARS) };
  },
  async prepare(task, vision, traceId) {
    const prepared = await prepareArticleReading(task, { vision, traceId, onImage: articleImageStore(task.id) });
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
    const latest = db().task(task.id) ?? task;
    const safe = reason.replace(/xsec_token\s*=\s*[^\s&]+/giu, "xsec_token=[redacted]").slice(0, 300);
    db().patchTask(task.id, { meta: { ...latest.meta, readingStage: "failed", readingError: safe, readingFinishedAt: String(Date.now()), readingUpdatedAt: String(Date.now()) } });
    clearReadingReaders(task.id);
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
    const language = articleConversationLanguage(task);
    try {
      if (!sameArticleRequest(task)) throw new Error("the article request was replaced before delivery");
      const source = sourceFor(task);
      if (!source) throw new Error("the article task has no saved source");
      const plan = planFor(task, source);
      // A deep pass over a tutorial, notice or other practical content keeps the structured brief;
      // the paper-shaped guided report is reserved for paper and review readings.
      const guided = task.meta.readingPhase === "analysis" && (plan.primary === "paper" || plan.primary === "review");
      const persisted = persistArticleUnderstanding(source.id, result, language, guided);
      // The library stores the older understanding shape; keep the validated grade labels beside it.
      preserveReadingGrade(source.id, persisted.understanding, language);
      // The model may revise the lexical first pass. The task, the next card and memory follow the
      // reading's own classification, never a stale plan.
      const revised = persisted.understanding.contentPrimary;
      if (revised && sameArticleRequest(task)) {
        const latest = db().task(task.id);
        if (latest) db().patchTask(task.id, { meta: { ...latest.meta, contentPrimary: revised, contentTags: JSON.stringify(persisted.understanding.contentTags ?? []),
          ...(!["paper", "review"].includes(revised) ? { contentFollowUp: contentFollowUp(revised, persisted.understanding.summary ?? "") } : {}) } });
      }

      // The brief is the deliverable. It must describe this request's saved evidence before any
      // optional recall, indexing or memory work is allowed to run.
      let durable = validateDurableArticleBrief(task, source.id);
      if (!durable.ok && (durable.code === "missing-brief" || durable.code === "brief-mismatch")) {
        durable = refreshDurableArticleBrief(task, source.id, language);
      }
      if (!durable.ok) throw new Error(durable.detail);
      markReadingDeliveryLevel(task.id, durable.value.level, task.meta.articleRequestId);

      const checks: CapabilityCheck[] = [];
      // Recall is an inventory of related local material. It cannot alter the independent reading,
      // block delivery, or leak notes into the chat.
      const related = runOptionalArticleStep(() => {
        const latest = db().task(task.id);
        if (!latest || !sameArticleRequest(task)) return "";
        const current = db().savedSource(source.id);
        if (!current?.articleUnderstanding) throw new Error("the saved reading is unavailable");
        const articleConnections = readingConnections(latest, current);
        if ((latest.meta.articleRequestId ?? "") === (task.meta.articleRequestId ?? "")) {
          db().patchTask(task.id, { meta: { ...latest.meta, articleConnections } });
        }
        return articleConnections;
      });
      if (!related.ok) {
        try {
          db().event(task.id, null, { kind: "notice", text: language === "zh"
            ? `暂时无法查找相关资料，已保留本次速览。${safeArticleDeliveryDiagnostic(new Error(related.detail))}`
            : `Related sources could not be checked; the brief is unaffected. ${safeArticleDeliveryDiagnostic(new Error(related.detail))}` });
        } catch {}
        checks.push({
          id: "article-connections", ok: false, kind: "article-brief", blocking: false,
          detail: language === "zh" ? `相关来源查询未完成：${related.detail}` : `related-source lookup did not complete: ${related.detail}`,
        });
      }

      // Memory is optional and is never allowed to turn a supported reading into an undelivered one.
      const memory = deliverArticleMemory(task, host, durable.value.source, durable.value.level, language);
      checks.push(...memory.checks);
      // Memory updates go through the same library normalizer; restore the validated grade without
      // adding any source text or auxiliary data to the reading.
      preserveReadingGrade(source.id, durable.value.understanding, language);

      // Memory state changes the brief's final line. Re-read the exact durable text; if that derived
      // update failed, the already validated pre-memory brief remains a truthful deliverable.
      let brief = durable.value;
      const after = validateDurableArticleBrief(task, source.id);
      if (after.ok) brief = after.value;
      else {
        const repaired = refreshDurableArticleBrief(task, source.id, language);
        if (repaired.ok) brief = repaired.value;
        else if (!memory.degraded || !db().savedSource(source.id)?.articleUnderstanding) throw new Error(after.detail);
      }
      markReadingDeliveryLevel(task.id, brief.level, task.meta.articleRequestId);

      const delivery = task.meta.articleDelivery === "save" ? "save" : task.meta.articleDelivery === "summarize" ? "summarize" : "read-and-remember";
      const final = delivery === "save" ? savedBriefResult(brief.source, language) : brief.brief;
      checks.push({
        id: "article-delivery", ok: true, kind: "article-brief",
        detail: delivery === "save"
          ? language === "zh" ? `结构化速览已保存到知识库（${brief.brief.length} 字符），可直接浏览。` : `The structured brief is saved in the Library (${brief.brief.length} characters) and ready to browse.`
          : deliveryLevelDetail(brief.level, language, brief.brief.length),
      });
      return { result: final, checks };
    } catch (error) {
      markReadingDeliveryLevel(task.id, "unavailable", task.meta.articleRequestId);
      throw new Error(articleDeliveryFailure(language, error));
    }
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
    if (task.meta.readingPhase === "preview") return `已收藏，正在整理${task.meta.readingSourceKind === "xiaohongshu" ? "小红书" : "公众号"}速览。#${task.id}`;
    const delivery = task.meta.articleDelivery === "save"
      ? zh ? "完成后保存到知识库" : "I’ll save it to the Library when finished"
      : zh ? "完成后会在聊天中发送速览" : "I’ll send the brief in chat when it’s ready";
    const kind = readingKindOfTask(task);
    if (kind && kind !== "wechat-article") {
      const label = readingSourceLabel(kind, zh ? "zh" : "en");
      return zh ? `已开始读取${label} #${task.id} · ${harness}。${delivery}。` : `Started reading the ${label} #${task.id} · ${harness}. ${delivery}.`;
    }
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
      // The report is another publication path: never show an older request's reading here.
      const durable = validateDurableArticleBrief(task);
      if (durable.ok) return durable.value.brief;
      return task.result ?? "";
    }
    const why = task.statusReason || (language === "zh" ? "阅读任务未完成；原始日志保留了具体原因。" : "The reading task did not finish; see the raw log for the reason.");
    const label = task.status === 'blocked' ? (language === 'zh' ? '阅读已暂停' : 'Reading paused') : (language === 'zh' ? '阅读未完成' : 'Not finished');
    return `${label} · #${task.id}\n${why}${wechatRecovery(task)}`;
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

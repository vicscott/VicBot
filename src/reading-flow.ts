import { indexReading } from "./knowledge/backfill";
import { endTrace, markTrace, setTraceAnswerRow, traceById, withTrace } from './trace';
import { sourcePoints } from "./source-points";
import { deferBus } from "./bus";
import { db } from "./store";
import { hostSay, openCard } from "./engine/host";
import type { Actor } from "./engine/tasks";
import { commitMemory } from "./memory-commit";
import { updateArticleSource } from "./library";
import { deferWake, kick } from "./wake/kick";
import { parseReadingReply, readingAction, readingFollowUpLabel, readingOptions, readingPrompt, type ReadingAction, type ReadingStage } from "./reading-choice";
import { contentFollowUp, contentPrimaryOf } from "./content-plan";
import { academicTarget } from "./academic-target";
import { academicStatus, cancelAcademic } from "./academic-browser";
import { resumePendingReadingAbstracts, pinReadingLookup } from './reading-abstract';
import type { Card, SavedSource, Task } from "./types";

export function waitingReading(task: Task): boolean {
  return task.status === "waiting_input" && ["choice", "failed", "upload", "login"].includes(task.meta.readingPhase ?? "");
}

/** An eligible source has a verified DOI plus paper title whose publisher has an institutional target. */
export function readingInstitutionAvailable(task: Task): boolean {
  const source = task.meta.articleSourceId ? db().savedSource(task.meta.articleSourceId) : null;
  const paper = source?.articlePaper;
  return source?.articleRecovery?.status !== "candidates" && !!paper?.doi && !!paper.title && (!task.meta.readingDoi || task.meta.readingDoi === paper.doi) && !!academicTarget(paper.doi) && academicStatus().available;
}

/** Regenerate the durable options for an existing card without rewriting any stored rows. */
export function readingOptionsForTask(task: Task): Array<{ id: ReadingAction; label: string }> {
  const phase = task.meta.readingPhase;
  const stage: ReadingStage = phase === "choice" || phase === "upload" || phase === "login" ? phase : "failed";
  return readingOptions(stage, false, stage === "failed" && readingInstitutionAvailable(task), task.meta.contentPrimary ?? null);
}

/** A live handoff cannot survive process restart. Keep the original failed card and its ordinals. */
export function refreshReadingAccessCards() {
  const store = db();
  deferBus(() => store.tx(() => {
    for (const card of store.cards({open:true})) {
      const stage = card.data?.readingStage;
      if (!card.taskId || (stage !== "login" && stage !== "failed")) continue;
      const task = store.task(card.taskId);
      if (!task || !waitingReading(task) || task.meta.articleRequestId !== card.data?.readingRequest || task.meta.readingPhase !== stage) continue;
      if (stage === "login") {
        store.patchTask(task.id, { meta: { ...task.meta, academicLoginRequest: "", academicLoginMode: "", readingPhase: "failed", articleStage: "failed" } });
      }
      const options = readingOptionsForTask({ ...task, meta: { ...task.meta, readingPhase: "failed" } });
      if (stage === "failed" && JSON.stringify(options) === JSON.stringify(card.options)) continue;
      const prompt = readingPrompt("failed", false, task.title.slice(0, 60), task.id, options.some(o => o.id === "institution"));
      store.putCard({ ...card, options, title: "论文获取", body: stage === "login" ? "登录窗口已关闭。请重新选择获取方式。" : card.body,
        data: { readingStage: "failed", readingRequest: task.meta.articleRequestId!, readingPrompt: prompt } });
    }
  }));
  resumePendingReadingAbstracts();
}

/** Only a full local session or a paired device may confirm or cancel an interactive academic login. */
export function readingLoginActor(actor: Actor): boolean {
  return actor.scope === "full" && (actor.device === "local" || /^d_/.test(actor.device));
}

/** The preview, question and durable pause become visible together, before any catalogue request. */
export function pauseReading(task: Task, stage: ReadingStage, summary?: string, traceId?: string | null): Task {
  return deferBus(() => db().tx(() => {
    const store = db();
    const current = store.task(task.id);
    if (!current || current.status === "cancelled" || current.meta.articleRequestId !== task.meta.articleRequestId) throw new Error("阅读请求已失效。");
    if (current.meta.readingPhase === stage && waitingReading(current)) return current;
    const meta = { ...current.meta, articleStage: stage, readingStage: stage, readingUpdatedAt: String(Date.now()), readingPhase: stage, articlePreparing: "", articleAwaitingModel: "" };
    const hasAbstract = false; // Keep existing retry, upload and stop ordinals.
    if (stage === "failed") {
      Object.assign(meta, { academicLoginRequest: "", academicLoginMode: "" });
    }
    const hasInstitution = stage === "failed" && readingInstitutionAvailable(current);
    const primary = current.meta.contentPrimary ?? null;
    const title = current.title.replace(/\s+/g, " ").slice(0, 60);
    const prompt = readingPrompt(stage, hasAbstract, title, current.id, hasInstitution, primary);
    const paused = store.transition(task.id, ["queued", "working", "waiting_input"], "waiting_input", {
      meta, result: summary ?? current.result,
    }, stage === "choice" ? "速览已完成，等待选择" : stage === "upload" ? "等待补充论文 PDF" : stage === "login" ? "等待机构登录完成" : "未获取论文全文，等待选择");
    if (!paused) throw new Error("阅读任务已变化。");
    if (summary) {
      // The synchronous intake scope ended during acquisition. Bind the first
      // readable message to its own request, never to a newer turn or the card.
      const trace = traceId && traceById(traceId);
      const owner = trace && trace.taskId === current.id && !trace.endedAt ? traceId : null;
      const row = withTrace(owner, () => hostSay(summary, current.id, 'say', current.meta.articleSourceId));
      if (owner) {
        setTraceAnswerRow(owner,row.id);
        markTrace(owner,'answer',row.ts);
        endTrace(owner,'waiting_input',row.ts);
      }
      const saved = store.patchTask(current.id, { result:row.text, meta: { ...meta, previewRowId: String(row.id), previewRequestId: current.meta.articleRequestId!, readingSummary: row.text } });
      if (saved && stage === 'choice') pinReadingLookup(saved, row.id);
      indexReading(current.id);
    }
    const target = stage === "login" ? academicTarget(current.meta.readingDoi ?? "") : null;
    const failed = current.meta.academicLoginMode === "confirm" ? "未能核验论文正文。登录可能已过期，或机构未订阅这篇文章。"
      : current.meta.readingPhase === "institution" ? "未能打开登录页面。请检查 Ego-Lite 是否可用或有其他机构登录正在进行，稍后重试。"
      : "暂未获取可核验的论文全文。";
    const body = stage === "choice" ? (primary && !["paper", "review"].includes(contentPrimaryOf(primary) ?? "general")
        ? "速览已保存。要记住这篇内容，还是继续按内容类型处理？"
        : "速览已保存。要记住这篇文章，还是继续深入解读？")
      : stage === "failed" ? failed + (current.meta.readingAbstract ? "已找到摘要，仍缺正文。" : "")
      : stage === "login" ? `请在电脑上 Ego-Lite 打开的 ${target ? new URL(target).hostname : "出版商"} 页面选择机构并登录。请勿在聊天中发送密码或验证码。确认后将核验正文，并允许本机为此来源渠道复用登录状态。`
      : "请在本会话上传 PDF，发送「补充原文」。";
    openCard({ taskId: task.id, kind: "question", title: stage === "choice" ? "下一步" : stage === "login" ? "机构登录" : "论文获取", body,
      options: readingOptions(stage, hasAbstract, hasInstitution, primary), allowText: false,
      data: { readingStage: stage, readingRequest: current.meta.articleRequestId!, readingPrompt: prompt,
        ...(stage === "login" ? { readingLoginRequest: current.meta.academicLoginRequest ?? "" } : {}) } });
    return store.task(task.id)!;
  }));
}

export function readingCardText(card: Card): string {
  const task = card.taskId && db().task(card.taskId);
  if (!task || !waitingReading(task) || card.data?.readingRequest !== task.meta.articleRequestId) return "";
  if (card.data?.readingStage === "login") return "请在运行 VicBot 的电脑上完成机构登录，再到 VicBot 的待决事项中确认或取消。请勿在聊天中发送密码或验证码。";
  const prompt = card.data?.readingPrompt || "";
  const summary = card.data?.readingStage === "choice" ? task.meta.readingSummary : "";
  return summary ? [prompt.split("\n")[0], summary, prompt.split("\n").slice(1).join("\n")].join("\n\n") : prompt;
}

function resume(task: Task, action: ReadingAction, actor: Actor, extra: Record<string, string> = {}, preserveActor = false) {
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const store = db();
  const primary = contentPrimaryOf(task.meta.contentPrimary ?? "");
  const followUp = action === "deep" && primary && primary !== "paper" && primary !== "review"
    ? contentFollowUp(primary, task.meta.readingSummary ?? task.title)
    : "";
  const next = store.transition(task.id, ["waiting_input", "done"], "queued", { result: null, pause: null,
    meta: { ...task.meta, ...extra, readingPhase: action, readingStage: "queued", readingUpdatedAt: String(Date.now()), articleStage: "queued", articleRequestId: id, capabilityRequestId: id,
      articlePrepared: "0", capabilityPrepared: "0", articlePreparing: "", articleAwaitingModel: "", articleDelivery: task.meta.readingSourceKind === "xiaohongshu" ? "summarize" : "read-and-remember",
      articleConnections: "", articleUnderstanding: "", readingImageNote: "", articleRequest: "深入解读", articleSupplement: "", contentFollowUp: followUp,
      actorDevice: task.meta.actorDevice ?? actor.device,
      actorScope: preserveActor ? task.meta.actorScope ?? actor.scope : actor.scope,
      articleCheckOffset: String(Math.max(0, ...store.checks(task.id).map(c => c.id))), articleEventOffset: String(Math.max(0, ...store.events(task.id).map(e => e.seq))) },
  }, "已选择继续解读");
  if (!next) throw new Error("阅读任务状态已变化。");
  store.enqueue(task.id, "start", { initiator: "person" }, `reading:${task.id}:${id}`);
  kick();
}

function previewName(task: Task): string {
  return task.meta.readingSourceKind === "xiaohongshu" ? "小红书速览" : "公众号速览";
}

function rememberSummary(task: Task, source: SavedSource, actor: Actor) {
  const summary = task.meta.readingSummary;
  if (!summary) throw new Error("没有可保存的速览。");
  const points = task.meta.readingSearch === "0" ? sourcePoints(source, "", 8).filter(point => !summary.includes(point)) : [];
  const key = `summary-${source.id}`;
  const ref = `library:${source.id}`;
  const written = commitMemory(task.id, [{ key, subject: (source.articleMetadata?.title || task.title).slice(0, 150),
    text: [previewName(task) + "，仅记录来源观点，不代表用户认同。", source.articleMetadata?.title || task.title, summary, ...points, source.articleUrl || source.url].join("\n"),
    origin: "plugin", scope: "long", area: ["paper", "review"].includes(task.meta.contentPrimary ?? "") ? "research" : "general", visibility: "project", sourceRef: ref }], actor,
    { origin: "plugin", sourceRef: ref, requireDone: false, approved: true });
  if (!written.length) throw new Error("未能写入记忆，请重试。");
  if (!source.articleMemory?.key || source.articleMemory.key === key) updateArticleSource(source.id, { articleMemory: { key, status: "saved", updatedAt: Date.now(), verifiedAt: null, queries: [], error: null } });
}

export function answerReading(card: Card, option: string, actor: Actor): Card {
  if (actor.scope === "notify") throw new Error("只读设备不能更改阅读任务。");
  return deferWake(() => deferBus(() => db().tx(() => {
    const store = db();
    const task = card.taskId ? store.task(card.taskId) : null;
    if (!task || !waitingReading(task) || task.meta.articleRequestId !== card.data?.readingRequest || task.meta.readingPhase !== card.data?.readingStage) throw new Error("这次选择已失效。");
    const stage = card.data!.readingStage as ReadingStage;
    if (stage === "login") {
      if (!readingLoginActor(actor)) throw new Error("机构登录需要在已配对的客户端卡片中确认。");
      const loginRequest = card.data!.readingLoginRequest ?? "";
      if (!loginRequest || task.meta.articleRequestId !== loginRequest || task.meta.academicLoginRequest !== loginRequest) throw new Error("这次机构登录已失效。");
    }
    const action = readingAction(stage, card.options.some(o => o.id === "abstract"), option, readingInstitutionAvailable(task), task.meta.contentPrimary ?? null);
    if (!action || !card.options.some(o => o.id === action)) throw new Error("请选择当前选项。");
    if (action === "institution" && actor.device !== task.meta.actorDevice && !readingLoginActor(actor)) throw new Error("请在原会话中发起机构登录。");
    const answered = store.answerCard(card.id, { option: action, text: null, device: actor.device });
    if (!answered) throw new Error("这次选择已处理。");
    store.ledger({ taskId: task.id, runId: null, action: "card.answer", initiator: "person", device: actor.device, detail: { cardId: card.id, option: action } });
    if (stage === "login") {
      const loginRequest = card.data!.readingLoginRequest!;
      if (action === "confirmed") {
        resume(task, "deep", actor, { academicLoginRequest: loginRequest, academicLoginMode: "confirm" }, true);
      } else if (action === "cancel-login") {
        void cancelAcademic(task.id, loginRequest).catch(() => {});
        store.patchTask(task.id, { meta: { ...db().task(task.id)!.meta, academicLoginRequest: "", academicLoginMode: "" } });
        hostSay("已取消机构登录。", task.id, "status");
        pauseReading(db().task(task.id)!, "failed");
      } else throw new Error("请选择当前选项。");
      return answered;
    }
    if (action === "upload") pauseReading(task, "upload");
    else if (action === "institution") resume(task, "institution", actor, { academicLoginRequest: "", academicLoginMode: "" }, true);
    else if (action === "stop" || action === "remember") {
      if (action === "remember") {
        const source = store.savedSource(task.meta.articleSourceId!);
        if (!source) throw new Error("资料已删除。");
        rememberSummary(task, source, actor);
      }
      const result = action === "remember" ? `已将${previewName(task)}存入内容记忆。` : `已停止检索，保留${previewName(task)}。`;
      store.transition(task.id, ["waiting_input"], "done", { result: task.result || task.meta.readingSummary || result, meta: { ...task.meta, readingPhase: action, articleStage: "done" } }, result);
      indexReading(task.id);
      hostSay(result, task.id, "status");
    } else resume(task, action, actor);
    return answered;
  })));
}

/** Caller supplies the channel's ownership check. Never guess which of two articles a number means. */
export function routeReading(text: string, actor: Actor, owns: (id: string) => boolean, current?: string): { id: string; reply: string } | null {
  if (!text.trim() || actor.scope === "notify") return null;
  const store = db();
  const all = store.cards({ open: true }).filter(c => c.data?.readingStage && c.taskId && owns(c.taskId));
  // A content-type follow-up is a card label (or the label on a finished task), so the reply
  // parser has to know the labels this conversation currently offers.
  const prefixed = /^#(t[0-9a-f]{10})\s+/i.exec(text.trim());
  const candidate = prefixed?.[1]?.toLowerCase() ?? current;
  const finished = candidate ? store.task(candidate) : null;
  const offered = [
    ...new Set(all.flatMap(c => c.options.map(o => o.label))),
    ...(finished?.status === "done" ? [readingFollowUpLabel(finished.meta.contentPrimary)] : []),
  ];
  const parsed = parseReadingReply(text, offered);
  if (!parsed) return null;
  const cards = all.filter(c => !parsed.target || c.taskId === parsed.target);
  const id = parsed.target || current;
  if (!cards.length && id && owns(id)) {
    const task = store.task(id);
    const deep = task ? readingFollowUpLabel(task.meta.contentPrimary) : "";
    if (task?.status === "done" && ["remember", "stop"].includes(task.meta.readingPhase ?? "")
      && (parsed.answer === deep || /^(?:深入解读|深入解读论文原文)$/.test(parsed.answer))) {
      deferWake(() => store.tx(() => resume(task, "deep", actor)));
      return { id, reply: "已恢复阅读，正在继续处理。" };
    }
  }
  if (id && owns(id) && /^(?:机构登录|(?:通过)?机构登录获取全文)$/.test(parsed.answer) && !cards.some(card => card.taskId === id)) {
    const task = store.task(id);
    if (task?.status === "done" && (actor.device === task.meta.actorDevice || readingLoginActor(actor)) && ["remember", "stop"].includes(task.meta.readingPhase ?? "") && readingInstitutionAvailable(task)) {
      deferWake(() => store.tx(() => resume(task, "institution", actor, { academicLoginRequest: "", academicLoginMode: "" }, true)));
      return { id, reply: "正在准备机构登录，请在已配对的客户端完成。" };
    }
    if (cards.length) return { id, reply: "当前会话没有可用的机构登录请求，请在对应文章中操作。" };
  }
  if (!cards.length) return null;
  if (!parsed.target && current && cards.every(c => c.taskId !== current) && /^\d$/.test(parsed.answer)) {
    if (store.cards({ open: true }).some(c => c.taskId === current && !c.data?.readingStage)) return null;
    return { id: "", reply: "请指定要操作的文章，例如 #" + cards[0]!.taskId + " " + parsed.answer };
  }
  if (cards.length > 1) return { id: "", reply: "有多篇文章等待选择，请带上任务号，例如 #" + cards[0]!.taskId + " 2。\n" + cards.slice(0, 6).map(c => `#${c.taskId} ${store.task(c.taskId!)?.title.slice(0, 38)}`).join("\n") };
  const card = cards[0]!;
  const task = store.task(card.taskId!)!;
  if (!waitingReading(task) || task.meta.articleRequestId !== card.data?.readingRequest) return null;
  // Login confirmation and cancellation are card-only; text cannot approve a one-off browser session.
  if (card.data!.readingStage === "login") return { id: task.id, reply: "请在已配对的客户端卡片中确认或取消机构登录。" };
  const action = readingAction(card.data!.readingStage as ReadingStage, card.options.some(o => o.id === "abstract"), parsed.answer, readingInstitutionAvailable(task), task.meta.contentPrimary ?? null);
  if (!action) return { id: task.id, reply: card.data!.readingPrompt! };
  answerReading(card, action, actor);
  const practical = !!task.meta.contentPrimary && !["paper", "review"].includes(contentPrimaryOf(task.meta.contentPrimary) ?? "general");
  if (task.meta.articleLookup === '0' && action === 'deep' && !practical && task.meta.readingSourceKind !== 'xiaohongshu')
    return { id:task.id, reply:'正在根据已有正文继续解读，不会另行查找原文。' };
  return { id: task.id, reply: ({ remember: `已记住${previewName(task)}，未继续检索。`, deep: practical || task.meta.readingSourceKind === "xiaohongshu" ? "正在按内容类型继续整理。" : "正在核对论文信息并查找原文，找到后会继续解读。", retry: "正在重新检索公开来源。", upload: "", stop: "已停止检索，保留公众号速览。", abstract: "将仅根据作者摘要解读。", institution: "正在准备机构登录，请在已配对的客户端完成。", confirmed: "", "cancel-login": "" })[action] };
}

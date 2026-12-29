/**
 * The reading-choice protocol: which options a reading offers at each stage, and how a WeChat reply
 * becomes one action. The caller owns the stage, the title, the task id and persistence; this module
 * only builds options/prompts and accepts a strict reply, so ordinary chat is never read as a choice.
 */

import { contentFollowUp, contentPrimaryOf, type ContentFollowUpAction } from "./content-plan";

export type ReadingStage = "choice" | "failed" | "upload" | "login";

export type ReadingAction = "remember" | "deep" | "retry" | "upload" | "stop" | "abstract" | "institution" | "confirmed" | "cancel-login";

type ReadingOption = { id: ReadingAction; label: string };

const LABELS: Record<ReadingAction, string> = {
  remember: "到此为止，进入记忆",
  deep: "深入解读",
  retry: "继续搜索",
  upload: "自己上传论文",
  stop: "停止",
  abstract: "仅解读摘要",
  institution: "机构登录获取全文",
  confirmed: "已登录，继续获取全文",
  "cancel-login": "取消登录，返回获取选项",
};

/** One label per content-specific follow-up, shared by cards and text replies. */
export const CONTENT_FOLLOW_UP_LABELS: Record<ContentFollowUpAction, string> = {
  deep: "深入解读",
  compare: "对比综述涉及的论文",
  resources: "整理资源清单",
  steps: "整理操作步骤",
  deadline: "整理截止与材料",
  timeline: "梳理时间线",
  practical: "整理实用信息",
  itinerary: "整理行程",
  viewpoints: "梳理观点",
  entities: "提取要点与实体",
};

/** The deep-reading action keeps its id; only the label and later focus follow the content type. */
export function readingFollowUpLabel(primary: string | null | undefined): string {
  if (!primary) return CONTENT_FOLLOW_UP_LABELS.deep;
  return CONTENT_FOLLOW_UP_LABELS[contentFollowUp(contentPrimaryOf(primary) ?? "general")];
}

/** Button labels plus the short names people type instead of the number. */
const NAMES = new Map<string, ReadingAction>([
  [LABELS.remember, "remember"],
  ["深入解读论文原文", "deep"],
  ["进入记忆", "remember"],
  [LABELS.deep, "deep"],
  [LABELS.retry, "retry"],
  [LABELS.upload, "upload"],
  ["上传论文", "upload"],
  [LABELS.stop, "stop"],
  [LABELS.abstract, "abstract"],
  [LABELS.institution, "institution"],
  ["机构登录", "institution"],
  ["通过机构登录获取全文", "institution"],
  [LABELS.confirmed, "confirmed"],
  ["确认已登录", "confirmed"],
  [LABELS["cancel-login"], "cancel-login"],
  ["取消登录", "cancel-login"],
]);

const TARGET = /^#(t[0-9a-f]{10})\s+/i;

const option = (id: ReadingAction): ReadingOption => ({ id, label: LABELS[id] });

export function readingOptions(stage: ReadingStage, hasAbstract: boolean, hasInstitution = false, primary: string | null = null): Array<{ id: ReadingAction; label: string }> {
  if (stage === "choice") return [option("remember"), { id: "deep", label: readingFollowUpLabel(primary) }];
  if (stage === "login") return [option("confirmed"), option("cancel-login")];
  if (stage === "failed") {
    // Existing options keep their numbers; the institution action is appended only when eligible.
    const options: ReadingOption[] = [option("retry"), option("upload"), option("stop")];
    if (hasAbstract) options.push(option("abstract"));
    if (hasInstitution) options.push(option("institution"));
    return options;
  }
  return [option("retry"), option("stop")];
}

/**
 * A reply is an answer only when its whole answer part is one digit 1-5 or one known name. A leading
 * `#t…` task id routes the answer in a parallel chat; the returned target is that id without the `#`.
 * Anything else stays ordinary conversation.
 */
export function parseReadingReply(text: string, extraLabels: readonly string[] = []): { target: string | null; answer: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const prefixed = TARGET.exec(trimmed);
  const answer = (prefixed ? trimmed.slice(prefixed[0].length) : trimmed).trim();
  if (!answer) return null;
  if (!/^[1-5]$/.test(answer) && !NAMES.has(answer) && !extraLabels.includes(answer)) return null;
  return { target: prefixed ? prefixed[1]!.toLowerCase() : null, answer };
}

export function readingAction(stage: ReadingStage, hasAbstract: boolean, answer: string, hasInstitution = false, primary: string | null = null): ReadingAction | null {
  const options = readingOptions(stage, hasAbstract, hasInstitution, primary);
  const value = answer.trim();
  if (!value) return null;
  const byId = options.find((entry) => entry.id === value);
  if (byId) return byId.id;
  const byLabel = options.find((entry) => entry.label === value);
  if (byLabel) return byLabel.id;
  if (/^[1-5]$/.test(value)) return options[Number(value) - 1]?.id ?? null;
  const named = NAMES.get(value);
  return named && options.some((entry) => entry.id === named) ? named : null;
}

/** A short WeChat message: title, numbered options, and how to target this task when several run. */
export function readingPrompt(stage: ReadingStage, hasAbstract: boolean, title: string, taskId: string, hasInstitution = false, primary: string | null = null): string {
  const heading = `《${title.replace(/\s+/g, " ").trim()}》`;
  const practical = !!primary && !["paper", "review"].includes(contentPrimaryOf(primary) ?? "general");
  const status = stage === "failed"
    ? "未获取全文。"
    : stage === "upload"
      ? "请在原客户端会话中上传 PDF，并发送「补充原文」。"
      : stage === "login"
        ? "请在已配对的桌面客户端完成机构登录，然后在此卡片确认。登录期间不会自动读取页面。"
        : practical ? "要我记住这篇内容，还是继续按内容类型处理？" : "要我记住这篇文章，还是继续深入解读？";
  const options = readingOptions(stage, hasAbstract, hasInstitution, primary).map((entry, index) => `${index + 1} ${entry.label}`);
  const hint = stage === "login"
    ? "请在已配对的客户端卡片中确认或取消；文字回复不能执行机构登录。"
    : `回复数字或选项名；多个任务同时进行时，回复「#${taskId.trim()} 1」按任务号定向本条。`;
  return [heading, status, ...options, hint].filter((line): line is string => line !== null).join("\n");
}

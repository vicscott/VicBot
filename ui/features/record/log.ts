import type { Status } from "../../../src/types";
import { tr } from "../../core/dom";
import { statusText } from "../../core/status";

export interface Activity {
  seq: number;
  conversationId: string;
  taskId: string | null;
  ts: number;
  type: string;
  bot: string;
  phase: string | null;
  ok: number | null;
}

/** Engine bookkeeping. Kept one press away, because a record that hides things silently is not one. */
const INNER = new Set(["usage", "context", "session", "exit", "permit", "memory", "bot", "keywords", "triage", "user"]);
/** A name this page has no words for is an engine event too, until someone gives it some. */
export const inner = (a: Activity): boolean => INNER.has(a.type) || !(a.type in WORDS || TOLD.test(a.type));
/** The types `describe` puts into words by itself. */
const TOLD = /^(?:message\.say|brief|status|run|check(?:\..+)?|verdict)$/;

const WORDS: Record<string, [string, string]> = {
  'comm.ask':['团队提问','Team question'],
  'comm.notice':['团队通知','Team notice'],
  'comm.answer':['团队答复','Team answer'],
  "message.report": ["汇报结果", "Reported a result"],
  "message.card": ["向你提问", "Asked you"],
  "message.status": ["说明进展", "Gave an update"],
  route: ["分派工作", "Assigned the work"],
  tool: ["使用工具", "Used a tool"],
  source: ["记录来源", "Recorded a source"],
  handoff: ["移交工作", "Handed work over"],
  steer: ["收到补充要求", "Received a requirement"],
  claim: ["提出论点", "Made a point"],
  discussion: ["参与讨论", "Joined the discussion"],
  notice: ["记录说明", "Left a note"],
  error: ["遇到错误", "Hit an error"],
  limit: ["达到限制", "Reached a limit"],
  artifacts: ["登记交付物", "Registered deliverables"],
  "task.cancel": ["停止任务", "Stopped the task"],
  "task.resume": ["继续任务", "Resumed the task"],
  "plan.amend": ["记下补充要求", "Noted a requirement"],
  "plan.replan": ["重新规划", "Planned again"],
  "library.save": ["存入文献库", "Saved to the library"],
  "mail.send": ["发送邮件", "Sent mail"],
};
const VERDICT: Record<string, [string, string]> = {
  pass: ["提交结论", "Filed a conclusion"],
  rework: ["要求返工", "Asked for rework"],
  fail: ["判定未完成", "Judged it not done"],
  human: ["停下来等你", "Stopped for you"],
  overflow: ["要求拆分", "Asked to split the work"],
  handoff: ["建议移交", "Suggested a handoff"],
};

export function describe(a: Activity): string {
  const pick = (entry: [string, string]) => tr(entry[0], entry[1]);
  if (a.type === "message.say") return a.bot === "person" ? tr("发来消息", "Sent a message") : tr("回复", "Replied");
  if (a.type.startsWith('comm.') && WORDS[a.type]) {
    const phases:Record<string,[string,string]>={created:['已创建','created'],queued:['待投递','queued'],available:['已投递，未读','delivered, unread'],read:['已放入接收方上下文','included in recipient context'],waiting:['等待答复','waiting for an answer'],answered:['已答复','answered'],failed:['投递失败','delivery failed'],expired:['已过期','expired'],cancelled:['已取消','cancelled'],withdrawn:['已撤回','withdrawn']};
    const phase=phases[a.phase ?? ''];
    return `${pick(WORDS[a.type]!)} · ${phase ? pick(phase) : a.phase ?? ''}`;
  }
  if (a.type === "brief") return tr(`说明更新到 v${a.phase}`, `Brief moved to v${a.phase}`);
  if (a.type === "status") return tr(`状态变为${statusText(a.phase as Status)}`, `Status became ${statusText(a.phase as Status)}`);
  if (a.type === "run") return a.phase === "start" ? tr("开始一轮工作", "Started a run") : tr("结束一轮工作", "Ended a run");
  if (a.type === "check" || a.type.startsWith("check.")) return a.ok === 0 ? tr("核验未通过", "Check failed") : tr("核验通过", "Check passed");
  if (a.type === "verdict") return VERDICT[a.phase ?? ""] ? pick(VERDICT[a.phase!]!) : tr("提交结论", "Filed a conclusion");
  if (a.phase === "unknown") return tr(`${WORDS[a.type]?.[0] ?? a.type}，未见回执`, `${WORDS[a.type]?.[1] ?? a.type}, no receipt seen`);
  return WORDS[a.type] ? pick(WORDS[a.type]!) : a.type;
}

export const failed = (a: Activity): boolean => (a.type.startsWith('comm.') && a.phase==='failed') || a.ok === 0 || a.type === "error" || (a.type === "status" && (a.phase === "failed" || a.phase === "blocked"));

export interface Line {
  first: Activity;
  last: Activity;
  text: string;
  count: number;
  bad: boolean;
}

/** Folds a burst of the same action by the same bot into one line with a count. Failures never fold. */
export function fold(list: Activity[]): Line[] {
  const out: Line[] = [];
  for (const a of list) {
    // A tool's end repeats its start, unless it failed.
    if (a.type === "tool" && a.phase === "end" && a.ok !== 0) continue;
    const text = a.type === "tool" && a.ok === 0 ? tr("工具报错", "A tool failed") : describe(a);
    const bad = failed(a);
    const prev = out.at(-1);
    if (prev && !bad && !prev.bad && prev.text === text && prev.first.bot === a.bot && prev.first.conversationId === a.conversationId && a.ts - prev.last.ts < 15 * 60_000) {
      prev.last = a;
      prev.count++;
    } else out.push({ first: a, last: a, text, count: 1, bad });
  }
  return out;
}

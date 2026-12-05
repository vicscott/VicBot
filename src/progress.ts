import type { VEvent } from "./types";

/** One line of visible progress. `key` lets a tool's end update the line its start opened. */
export interface Step {
  key: string | null;
  text: string;
  tone: "busy" | "ok" | "bad" | "info";
}

type ProgressLanguage = "en" | "zh";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Tool inputs arrive as JSON that may be cut off, so fields are read with a pattern, not JSON.parse. */
function field(input: string, ...names: string[]): string | null {
  for (const name of names) {
    const m = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(input);
    if (m?.[1]) return m[1].replace(/\\n/g, " ").replace(/\\(.)/g, "$1");
  }
  return null;
}

function place(raw: string): string {
  if (/^https?:\/\//i.test(raw)) return clip(raw.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, ""), 70);
  const parts = raw.split("/").filter(Boolean);
  return clip(parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : raw, 60);
}

function shell(raw: string): string {
  const inner = /^\/bin\/(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(raw.trim())?.[2] ?? raw;
  return clip(inner.replace(/\s+/g, " ").trim(), 70);
}

/** A tool call in plain words. Internal bookkeeping (the verdict file, skills) reads as such. */
export function describeTool(name: string, input: string, language: ProgressLanguage = "en"): string {
  const zh = language === "zh";
  const n = name.toLowerCase();
  const path = field(input, "path", "file_path", "file", "url") ?? (n === "edit" && input && !input.startsWith("{") ? input : null);
  if (path?.includes(".vicbot/")) return zh ? "记录检查结论" : "Filing its verdict";
  if (path?.startsWith("skill://")) return zh ? "加载技能" : "Loading a skill";
  if (path && /^(local|artifact|memory):\/\//.test(path)) return zh ? "读取此前的结果" : "Rereading its earlier output";
  if (n.includes("search") && !n.includes("grep")) {
    const q = field(input, "query", "q") ?? (input.startsWith("{") ? "" : input);
    const label = zh ? "联网搜索" : "Searching the web";
    return q ? `${label}${zh ? "：" : ": "}“${clip(q, 70)}”` : label;
  }
  if (n === "fetch" || n === "web_fetch" || (path && /^https?:/i.test(path))) return `${zh ? "打开 " : "Opening "}${place(path ?? field(input, "url") ?? (zh ? "网页" : "a page"))}`;
  if (n === "read" || n === "read_file" || n === "view") return path ? `${zh ? "读取 " : "Reading "}${place(path)}` : zh ? "读取文件" : "Reading a file";
  if (n === "grep" || n === "rg") return `${zh ? "搜索文件中的" : "Searching files for "}“${clip(field(input, "pattern", "query") ?? "…", 40)}”`;
  if (n === "ls" || n === "glob" || n === "find") return `${zh ? "浏览 " : "Looking through "}${path ? place(path) : zh ? "文件" : "files"}`;
  if (n === "bash" || n === "shell" || n === "exec" || n === "exec_command") {
    const cmd = field(input, "command", "cmd") ?? input;
    return cmd ? `${zh ? "运行 " : "Running "}\`${shell(cmd)}\`` : zh ? "运行命令" : "Running a command";
  }
  if (n === "edit" || n === "apply_patch") return path ? `${zh ? "编辑 " : "Editing "}${place(path)}` : zh ? "编辑文件" : "Editing files";
  if (n === "write") return path ? `${zh ? "写入 " : "Writing "}${place(path)}` : zh ? "写入文件" : "Writing a file";
  return zh ? "调用工具" : `Using ${name}`;
}

/** The first line of a reasoning summary, the short headline models emit while they think. */
export function thought(text: string): string {
  const line = text.split("\n").map((l) => l.replace(/[*_#`]/g, "").trim()).find(Boolean) ?? "";
  return clip(line, 90);
}

const RUN: Record<string, (h: string) => string> = {
  work: (h) => `${h} started working`,
  continue: (h) => `${h} picked up your message`,
  rework: (h) => `${h} is fixing what the review found`,
  verdict: (h) => `${h} is wrapping up`,
  verify: (h) => `${h} is reviewing the answer`,
  chair: (h) => `${h} is planning the parts`,
};

const RUN_ZH: Record<string, string> = {
  work: "开始处理任务",
  continue: "继续处理你的消息",
  rework: "根据复核结果修正",
  verdict: "正在整理结论",
  verify: "正在复核结果",
  chair: "正在划分子任务",
};

const VERDICT_ZH: Record<string, string> = {
  pass: "处理结果已提交",
  rework: "结果需要修正",
  fail: "本轮未完成",
  human: "等待你的回复",
  overflow: "需要进一步拆分任务",
  handoff: "准备移交任务",
};

/** Turns one event into a visible step, or null for events the person does not need to see. */
export function stepOf(ev: VEvent, runId: string | null = null, language: ProgressLanguage = "en"): Step | null {
  const zh = language === "zh";
  switch (ev.kind) {
    case "run":
      if (ev.phase === "start") return RUN[ev.purpose] ? { key: null, text: zh ? RUN_ZH[ev.purpose]! : RUN[ev.purpose]!(ev.harness), tone: "info" } : null;
      return ev.outcome && /fail|error|crash|lost|limit/i.test(ev.outcome) ? { key: null, text: zh ? "本轮执行已停止" : `${ev.harness} stopped: ${ev.outcome}`, tone: "bad" } : null;
    case "tool": {
      const key = `${runId ?? ""}:${ev.id}`;
      if (ev.phase === "start") return { key, text: describeTool(ev.name, ev.input, language), tone: "busy" };
      return { key, text: describeTool(ev.name, ev.input, language), tone: ev.ok === false ? "bad" : "ok" };
    }
    case "source": {
      let host = ev.url;
      try {
        host = new URL(ev.url).hostname;
      } catch {}
      return { key: null, text: `${zh ? "已记录来源：" : "Recorded a source: "}${clip(host, 70)}`, tone: "info" };
    }
    case "verdict":
      return { key: null, text: zh ? VERDICT_ZH[ev.decision]! : `Verdict: ${ev.decision}${ev.reason ? ` · ${clip(ev.reason, 90)}` : ""}`, tone: ev.decision === "pass" ? "ok" : ev.decision === "fail" ? "bad" : "info" };
    case "check":
      if (zh) return { key: null, text: ev.check === "judge" ? ev.ok ? "复核通过" : "复核未通过" : ev.ok ? "检查通过" : "检查未通过", tone: ev.ok ? "ok" : "bad" };
      if (ev.check === "judge") return { key: null, text: ev.ok ? "Review passed" : `Review found problems: ${clip(ev.detail, 100)}`, tone: ev.ok ? "ok" : "bad" };
      return { key: null, text: `${ev.ok ? "Check passed" : "Check failed"}: ${ev.checkId}${ev.ok ? "" : ` · ${clip(ev.detail, 80)}`}`, tone: ev.ok ? "ok" : "bad" };
    case "handoff":
      if (zh && ev.phase !== "asked") return { key: null, text: ev.phase === "accepted" ? "已移交任务" : "任务移交未完成", tone: ev.phase === "accepted" ? "info" : "bad" };
      return ev.phase === "asked" ? null : { key: null, text: ev.phase === "accepted" ? `Handed off${ev.route ? ` to ${ev.route}` : ""}${ev.taskId ? ` as #${ev.taskId}` : ""}` : `Handoff failed: ${clip(ev.reason, 80)}`, tone: ev.phase === "accepted" ? "info" : "bad" };
    case "steer":
      return ev.phase === "read" ? { key: null, text: zh ? "已读取你的消息" : "Read your message", tone: "ok" } : ev.phase === "queued" ? { key: null, text: zh ? "下一轮会处理你的消息" : "Your message is queued for its next turn", tone: "info" } : null;
    case "notice":
      if (zh && !/\p{Script=Han}/u.test(ev.text)) return null;
      return /^(approval|config): /.test(ev.text) ? null : { key: null, text: clip(ev.text, 140), tone: "info" };
    case "error":
      return { key: null, text: zh ? "执行遇到问题，可查看任务详情" : clip(ev.text, 140), tone: "bad" };
    case "limit":
      return { key: null, text: zh ? "任务已达到执行限制" : `Hit the ${ev.reason} limit`, tone: "bad" };
    case "session":
      return ev.state === "lost" ? { key: null, text: zh ? "会话中断，正在从任务记录恢复" : "Session lost; continuing from its notes", tone: "bad" } : null;
    case "status":
      if (ev.to === "waiting_input") return { key: null, text: zh ? "等待你的回复" : "Waiting for your answer", tone: "info" };
      if (ev.to === "needs_route") return { key: null, text: zh ? "等待分配任务" : "Waiting for you to pick a route", tone: "info" };
      return null;
    default:
      return null;
  }
}

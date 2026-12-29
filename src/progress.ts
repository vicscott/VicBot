import type { Task, VEvent } from "./types";

/** One line of visible progress. `key` lets a tool's end update the line its start opened. */
export interface Step {
  key: string | null;
  text: string;
  tone: "busy" | "ok" | "bad" | "info";
}

type ProgressLanguage = "en" | "zh";

export function articleProgress(task: Pick<Task, "meta" | "status">, language: ProgressLanguage): string | null {
  if (task.meta.articleReading !== "1" || !["queued", "working"].includes(task.status)) return null;
  const zh = language === "zh";
  if (task.meta.readingSourceKind === "xiaohongshu" && task.meta.readingPhase === "preview") return zh ? "正在整理小红书速览" : "Preparing the Xiaohongshu preview";
  if (task.meta.readingPhase === "preview") return zh ? "正在整理公众号速览" : "Preparing the article preview";
  if (task.meta.readingPhase === "abstract") return zh ? "正在解读作者摘要" : "Reading the abstract";
  if (task.meta.readingPhase && task.meta.articlePrepared === "1" && task.meta.readingSearch === "0") return zh ? "正在整理文章要点和背景" : "Reviewing the article";
  if (task.meta.readingPhase && task.meta.articlePrepared === "1") return zh ? "已取得原文，正在整理研究结果并对照公众号观点" : "Comparing the paper with the shared article";
  if (task.meta.articlePrepared === "1") return zh ? "正文已保存，正在核对资料、整理速览" : "Source saved. Checking details and drafting the brief";
  if (task.meta.articlePreparing && task.meta.articlePreparing === task.meta.articleRequestId) {
    if (task.meta.articleStage === "vision") return zh ? "正在提取图片中的文字和图表信息" : "Reading images and charts";
    // Legacy tasks stored this stage before the vision pipeline; new work never writes it.
    if (task.meta.articleStage === "ocr") return zh ? "正在识别来源图片中的文字" : "Reading text from source images";
    if (task.meta.articleStage === "browser") return zh ? "直接读取未成功，正在用浏览器读取正文" : "Trying the browser after direct retrieval failed";
    if (task.meta.articleStage === "lookup") return zh ? "正文已保存，正在查找论文并核对出处" : "Source saved. Looking up the paper and checking its citation";
  }
  if (task.meta.articlePreparing === task.meta.articleRequestId && task.meta.articlePreparing) return zh ? "正在读取正文、核对出处" : "Reading the article and checking its source";
  return zh ? "阅读任务正在排队" : "Queued for reading";
}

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
  if (n.startsWith("memory_")) return zh ? "查找已保存的记忆" : "Checking saved memories";
  if (n.startsWith("knowledge_")) return zh ? "查找知识库资料" : "Checking the knowledge base";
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
  work: () => "Started working",
  continue: () => "Picked up your message",
  rework: () => "Fixing what the review found",
  verdict: () => "Wrapping up",
  verify: () => "Reviewing the answer",
  chair: () => "Planning the parts",
  plan: () => "Planning the parts",
};

const RUN_ZH: Record<string, string> = {
  work: "开始处理任务",
  continue: "继续处理你的消息",
  rework: "根据复核结果修正",
  verdict: "正在整理结论",
  verify: "正在复核结果",
  plan: '正在安排步骤',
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

/** Live conversation progress excludes raw commands, arguments, reviewer diagnoses and trace ids. */
export function visibleProgress(event:VEvent,language:ProgressLanguage):string|null {
  const zh=language==='zh';
  switch(event.kind){
    case 'run':return event.phase==='start' ? stepOf(event,null,language)?.text??null : null;
    case 'tool': {
      if(event.phase!=='start')return null;
      const name=event.name;
      if(name==='paper_search')return zh?'正在查找文献':'Finding papers';
      if(name==='web_search')return zh?'正在查找公开资料':'Searching public sources';
      if(name==='fetch_content'||name==='ego_read')return zh?'正在阅读网页':'Reading a page';
      if(name.startsWith('memory_')||name.startsWith('knowledge_'))return zh?'正在查阅已有资料':'Checking saved material';
      if(name==='plugin_read')return zh?'正在使用已启用的工具或技能':'Using an enabled tool or skill';
      if(['read','view','read_file'].includes(name))return zh?'正在阅读文件':'Reading files';
      if(['edit','write','write_file'].includes(name))return zh?'正在更新文件':'Updating files';
      return null;
    }
    case 'steer':return stepOf(event,null,language)?.text??null;
    case 'check':return zh?'正在核对交付要求':'Checking the deliverables';
    default:return null;
  }
}

/** Turns one event into a visible step, or null for events the person does not need to see. */
export function stepOf(ev: VEvent, runId: string | null = null, language: ProgressLanguage = "en"): Step | null {
  const zh = language === "zh";
  switch (ev.kind) {
    case "run":
      if (ev.phase === "start") return RUN[ev.purpose] ? { key: null, text: zh ? RUN_ZH[ev.purpose]! : RUN[ev.purpose]!(ev.harness), tone: "info" } : null;
      return ev.outcome && /fail|error|crash|lost|limit/i.test(ev.outcome) ? { key: null, text: zh ? "本轮执行已停止" : `Stopped: ${ev.outcome}`, tone: "bad" } : null;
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
      if (ev.text.startsWith("knowledge-only run:")) return { key: null, text: zh ? "查找已保存的资料" : "Checking saved information", tone: "info" };
      if (zh && !/\p{Script=Han}/u.test(ev.text)) return null;
      return /^(approval|config): /.test(ev.text) ? null : { key: null, text: clip(ev.text, 140), tone: "info" };
    case "error":
      return { key: null, text: zh ? "执行遇到问题，可查看任务详情" : clip(ev.text, 140), tone: "bad" };
    case "limit":
      if (ev.reason === "auth") return { key: null, text: zh ? "模型未能完成身份验证" : "Model authentication failed", tone: "bad" };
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

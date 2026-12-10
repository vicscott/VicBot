import type { Task } from "./types";

const STOP = new Set("a an and the of to for about please help me my this that read explain summarize review remember check continue update untitled 请 帮 我 你 上次 继续 并 及 其 的 和 了 一下 以及 内容 延伸 阅读 记忆 记住 解读 总结 整理".split(" "));
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

export function conversationName(task: Pick<Task, "title" | "createdAt"> & Partial<Pick<Task, "result">>, language?: string): string {
  const zh = language ? language === "zh" : /\p{Script=Han}/u.test(task.title);
  const paperTitle = task.result?.match(/\*\*(?:论文标题|Paper title)\*\*\s+_([^_\n]+)_/iu)?.[1];
  const title = (paperTitle || task.title)
    .replace(/https?:\/\/\S+|\{\{[^}]*\}\}|#?\bt[0-9a-f]{10}\b|#null:[^\s]+/giu, " ")
    .replace(/[\p{Cf}\p{Cc}]/gu, " ");
  const words = new Map<string, string>();
  for (const { segment, isWordLike } of segmenter.segment(title)) {
    const key = segment.toLowerCase();
    if (!isWordLike || STOP.has(key) || !/\p{L}/u.test(segment) || /^[\da-f]{12,}$/i.test(segment)) continue;
    if (!words.has(key)) words.set(key, segment.length > 18 ? `${segment.slice(0, 17)}…` : segment);
    if (words.size === 3) break;
  }
  const wechat = task.title.includes("mp.weixin.qq.com/");
  const topic = [...words.values()].join(" ") || (wechat ? (zh ? "公众号 阅读" : "WeChat reading") : zh ? "会话" : "Conversation");
  if (!Number.isFinite(task.createdAt) || task.createdAt <= 0) return topic;
  const date = new Date(task.createdAt);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${topic} · ${date.getFullYear()}-${month}-${day}`;
}

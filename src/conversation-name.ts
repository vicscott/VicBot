import type { Task } from "./types";

const MAX_TITLE = 56;
const URL_PATTERN = /https?:\/\/[^\s<>，。；！？）”]+/giu;
const GENERIC = /^(?:untitled(?: article)?|this paper|wechat article|wechat reading|paper (?:intake|reading|briefing)|公众号文章|公众号阅读|论文收件箱|论文阅读|所提供材料未说明。?|not stated in the supplied material\.?)$/iu;

function cleanTitle(raw: string): string {
  return raw.replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/giu, "$1")
    .replace(URL_PATTERN, ' ')
    .replace(/\{\{[^}]*\}\}|#?\bt[0-9a-f]{10}\b|#null:[^\s]+|\b[a-f0-9]{12,}\b/giu, " ")
    .replace(/[\p{Cf}\p{Cc}]/gu, " ")
    .replace(/^\s*#+\s+|[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s:：,，;；|·「“]+|[\s:：,，;；|·」”]+$/g, "");
}

function clipTitle(text: string): string {
  const chars = [...text];
  if (chars.length <= MAX_TITLE) return text;
  const prefix = chars.slice(0, MAX_TITLE - 1).join("");
  const boundary = prefix.lastIndexOf(" ");
  return `${boundary >= MAX_TITLE - 12 && !/\p{Script=Han}/u.test(prefix) ? prefix.slice(0, boundary) : prefix.trimEnd()}…`;
}

export function conversationName(task: Pick<Task, "title" | "createdAt"> & Partial<Pick<Task, "goal" | "result">>, language?: string): string {
  const zh = language ? language === "zh" : /\p{Script=Han}/u.test(task.title);
  const reportTitle = task.result?.match(/^\s*(?:[-*]\s+)?\*\*(?:论文标题|Paper title)\*\*[^\S\r\n]*[:：]?[^\S\r\n]*([^\r\n]+)/imu)?.[1];
  const articleTitle = task.result?.match(/^\s*(?:[-*]\s+)?\*\*(?:公众号标题|WeChat article)\*\*[^\S\r\n]*[:：]?[^\S\r\n]*([^\r\n]+)/imu)?.[1];
  const template = task.goal ?? task.title;
  const readingTitle = template.match(/^(?:阅读并记忆《([^》]+)》|Read and remember “([^”]+)”)/iu);
  const paperTitle = template.match(/^Paper briefing:\s*(.+?)(?: — explain what this paper contributes|$)/iu)?.[1];
  const savedTitle = task.title.match(/^\s*(?:title|文章标题|论文标题)\s*[:：]\s*([^\r\n]+)/iu)?.[1];
  const generatedLink = task.title.match(/^(?:阅读(?:并(?:记忆|总结|收藏))?「|Read(?: and (?:remember|summarize|save))? “)(https?:\/\/[^」”\s]+)/iu)?.[1];
  if (generatedLink && !reportTitle && !articleTitle) {
    try { return clipTitle(`${zh ? '文章阅读' : 'Article'} · ${new URL(generatedLink).hostname}`); } catch { /* truncated address */ }
  }
  const original = cleanTitle(task.title);
  const request = original
    .replace(/^(?:请(?:你)?(?:帮我|给我)?|麻烦(?:你)?(?:帮我)?|帮我|给我)\s*/u, "")
    .replace(/^(?:please\s+)?(?:could you\s+|can you\s+|help me\s+|please\s+)/iu, "")
    .trim();
  const reportLabels = [reportTitle, articleTitle].map((value) => value?.replace(/\s*\(\[(?:来源|Source)\]\([^)]+\)\)\s*$/iu, ""));
  const title = [...reportLabels, readingTitle?.[1] ?? readingTitle?.[2], paperTitle, savedTitle, readingTitle || paperTitle ? "" : request || original]
    .map((value) => value ? cleanTitle(value) : "")
    .find((value) => /\p{L}/u.test(value) && !GENERIC.test(value));
  if (title) return clipTitle(title);
  const topic = /mp\.weixin\.qq\.com\//i.test(task.title) || /^(?:wechat|公众号)/i.test(original)
    ? zh ? "公众号阅读" : "WeChat reading"
    : /(?:doi\.org|arxiv\.org)\//i.test(task.title) || /^(?:paper|论文)/i.test(original)
      ? zh ? "论文阅读" : "Paper reading"
      : zh ? "会话" : "Conversation";
  if (!Number.isFinite(task.createdAt) || task.createdAt <= 0) return topic;
  const date = new Date(task.createdAt);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${topic} · ${date.getFullYear()}-${month}-${day}`;
}

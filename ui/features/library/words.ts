import type { LegacyReadingCandidate } from "../../../src/reading-reprocess";
import type { ArticleMemoryStatus, ArticleMetadata, ArticleRecovery, Attachment, AttachmentPageView, PaperCandidate, PaperLookupParsed, PaperLookupResult, SavedSource, UnderstandingStatus } from "../../../src/types";
import { tr } from "../../core/dom";

/** Colour only repeats what the words say. */
export type Tone = "" | "ok" | "warn" | "bad";

export const count = (n: number): string => n.toLocaleString("en-US");
export const split = (text: string, by: RegExp): string[] => text.split(by).map((part) => part.trim()).filter(Boolean);
export const joined = (parts: unknown[]): string => parts.filter(Boolean).join(" · ");
export const many = (n: number, zh: string, en: string): string => tr(`${count(n)} ${zh}`, `${count(n)} ${en}${n === 1 ? "" : "s"}`);

// ── saved sources ────────────────────────────────────────────────────────

/** Labels the intake wrote into older notes ("Title: …"), beside values the page shows anyway. */
const NOTE_LABEL = /^(?:title|wechat article|article|url|link|标题|公众号文章|文章|链接)\s*[:：]\s*/i;
/** Page text is evidence. It is not something the person wrote. */
const EXCERPT_LABEL = /^article excerpt \(page text, unverified\)[:：]?$/i;
/** What the intake falls back to when it has no title. */
const PLACEHOLDER_TITLE = /^(?:wechat article|untitled(?: paper)?(?:\s*[—-].*)?|公众号文章|未命名(?:论文)?)$/i;

/** What the person actually wrote: everything in the note except the intake's own bookkeeping. */
export function noteOf(note: string, title: string, url: string): string {
  const shown = new Set([title.trim().toLowerCase(), url.trim().toLowerCase()]);
  const kept: string[] = [];
  for (const line of note.split("\n")) {
    const body = line.trim();
    if (EXCERPT_LABEL.test(body)) break;
    if (!body) {
      if (kept.length) kept.push("");
      continue;
    }
    if (shown.has(body.toLowerCase()) || shown.has(body.replace(NOTE_LABEL, "").trim().toLowerCase())) continue;
    kept.push(body);
  }
  while (kept.at(-1) === "") kept.pop();
  return kept.join("\n");
}

/** The paper's own title, then the person's words, then the address. */
export function titleOf(item: Pick<SavedSource, "title" | "note" | "url" | "articlePaper" | "articleMetadata">): string {
  for (const candidate of [item.articlePaper?.title, item.articleMetadata?.title, item.title]) {
    const clean = candidate?.trim();
    if (clean && !PLACEHOLDER_TITLE.test(clean)) return clean;
  }
  const spoken = noteOf(item.note, item.title ?? "", item.url).split("\n")[0]!;
  return spoken.length > 120 ? `${spoken.slice(0, 119)}…` : spoken || item.url;
}

export const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : "");

export const citation = ({ authors, year, venue }: { authors?: string[]; year?: number | null; venue?: string | null }): string =>
  joined([authors?.length && authors.slice(0, 3).join(", ") + (authors.length > 3 ? " et al." : ""), year, venue]);

/** Tags are the person's, topics the card's. A topic made from a tag is shown once, as the tag. */
export const labelsOf = (tags: string[], topics: string[] = []): { label: string; tag: boolean }[] => [
  ...tags.map((label) => ({ label, tag: true })),
  ...topics.filter((topic) => !tags.includes(topic.toLowerCase())).map((label) => ({ label, tag: false })),
];

/** A link that opens says nothing about whether the page supports a claim, so the word is about opening only. */
export function sourceStatus({ status, httpStatus }: Pick<SavedSource, "status" | "httpStatus">): [Tone, string] {
  switch (status) {
    case "reachable":
      return ["ok", tr("能打开", "Reachable")];
    case "unreadable":
      return ["warn", tr("能打开，但没有可读正文", "Reachable, but no readable text")];
    case "blocked":
      return ["warn", tr("被策略拦截", "Blocked by policy")];
    case "failed":
      return ["bad", tr("打不开", "Failed") + (httpStatus === null ? "" : ` (${httpStatus})`)];
    default:
      return ["", tr("未检查", "Not checked")];
  }
}

const ORIGIN: Record<SavedSource["origin"], [english: string, zh: string, en: string]> = {
  manual: ["saved manually", "手动保存", "Saved by you"],
  cited: ["cited in an answer", "在回答中被引用", "Cited in an answer"],
  reported: ["reported fetch (unverified)", "执行端报告读取过，未核实", "Reported as read, not verified"],
  observed: ["seen in the source ledger", "在来源记录中出现过", "Seen in the source ledger"],
};
/** The host records where a source came from in English. */
const DETAIL_ZH: [RegExp, string][] = [
  [/^forwarded wechat article$/i, "转发的公众号文章"],
  [/^forwarded post$/i, "转发的帖子"],
  [/^forwarded social post$/i, "转发的社交帖"],
  [/^saved from home chat$/i, "从首页对话保存"],
  [/^saved from a pasted url$/i, "从粘贴的链接保存"],
  [/^found via (.+) lookup$/i, "来自 $1 检索"],
  [/^wechat article; reading requested$/i, "分享的公众号文章"],
  [/^shared xiaohongshu link; reading requested$/i, "分享的小红书链接"],
  [/^shared x post; reading requested$/i, "分享的 X 帖子"],
  [/^shared pdf; reading requested$/i, "分享的 PDF"],
  [/^shared web page; reading requested$/i, "分享的网页"],
  [/^sent from the vicbot app(?: on)?/i, "从 VicBot 应用发来"],
  [/^sent to telegram(?: chat)?/i, "从 Telegram 发来"],
  [/^shared in wecom customer service(?: from)?/i, "从企业微信客服发来"],
  [/^chosen from mail/i, "从邮件选出"],
];
export function originText({ origin, originDetail }: Pick<SavedSource, "origin" | "originDetail">): string {
  const [english, zh, en] = ORIGIN[origin] ?? ORIGIN.manual;
  const detail = originDetail?.trim() ?? "";
  const known = DETAIL_ZH.find(([pattern]) => pattern.test(detail));
  return joined([tr(zh, en), detail.toLowerCase() !== english && tr(known ? detail.replace(...known) : detail, detail)]);
}

// ── looking a paper up ───────────────────────────────────────────────────

const PROVIDER = { openalex: "OpenAlex", crossref: "Crossref", pubmed: "PubMed", arxiv: "arXiv" };
export const providerName = (provider: PaperCandidate["provider"]): string => (provider === "url" ? tr("直接链接", "Direct link") : (PROVIDER[provider] ?? provider));
/** Stored with the row, so it stays in the host's language. */
export const foundVia = (provider: PaperCandidate["provider"]): string => (provider === "url" ? "Saved from a pasted URL" : `Found via ${PROVIDER[provider] ?? provider} lookup`);

/** How the words in the box were understood, so a wrong reading can be corrected. */
function understood({ kind, doi, title = "", author = "", topic = "", keywords, venue, year }: PaperLookupParsed): string {
  switch (kind) {
    case "doi":
      return `DOI ${doi}`;
    case "url":
      return tr("公开链接，没有查询学术目录", "A public link; no catalog was asked");
    case "title":
      return author ? tr(`按标题“${title}”和作者 ${author} 查找`, `Title “${title}” by ${author}`) : tr(`按标题“${title}”查找`, `Title “${title}”`);
    case "author":
      return year ? tr(`${author} 在 ${year} 年的著作`, `Works by ${author} in ${year}`) : tr(`${author} 的著作`, `Works by ${author}`);
    case "keywords":
      return tr("按关键词查找：", "Keywords: ") + joined([keywords, author && tr(`作者 ${author}`, `by ${author}`), venue, year]);
    case "topic":
      return tr(`按主题“${topic}”查找`, `Topic “${topic}”`) + (year ? ` (${year})` : "");
  }
}
export function lookupText({ parsed, exact, candidates }: Pick<PaperLookupResult, "parsed" | "exact" | "candidates">): string {
  const sure = exact
    ? parsed.kind !== "url" && tr("精确匹配", "exact match")
    : candidates.length === 1
      ? tr("最接近的一条，保存前请确认", "closest match, please check before saving")
      : candidates.length > 1 && tr("候选结果，保存前请确认", "possible matches, please check before saving");
  return joined([understood(parsed), sure]);
}

// ── what was read in a source ────────────────────────────────────────────

const MEMORY: Record<ArticleMemoryStatus["status"], () => string> = {
  verified: () => tr("已记住，并确认能想起来", "Remembered, and recall was verified"),
  saved: () => tr("已写入记忆，还没确认能想起来", "Written to memory, recall not verified"),
  pending: () => tr("等待写入记忆", "Waiting to be remembered"),
  review: () => tr("在记忆收件箱等你确认", "Waiting for you in the memory inbox"),
  failed: () => tr("没能写入记忆，或没能通过验证", "Could not be remembered or verified"),
  disabled: () => tr("已保存，但不用于回忆", "Saved, but left out of recall"),
  not_requested: () => tr("没有要求长期记忆", "Long-term memory was not requested"),
};
export const memoryText = (status: ArticleMemoryStatus["status"]): string => MEMORY[status]?.() ?? status;

const READ: Record<UnderstandingStatus, () => string> = {
  pending: () => tr("还没有解读", "Not analyzed yet"),
  complete: () => tr("解读完成", "Analysis complete"),
  partial: () => tr("只解读了一部分", "Only partly analyzed"),
  unavailable: () => tr("没能解读", "Could not be analyzed"),
};
export const readingText = (status: UnderstandingStatus): string => READ[status]?.() ?? status;

const PAPER_SEARCH: Record<ArticleRecovery["status"], () => string> = {
  unneeded: () => "",
  not_found: () => tr("没有找到对应的论文", "No matching paper was found"),
  candidates: () => tr("找到几篇可能的论文", "Possible papers were found"),
  resolved: () => tr("已找到对应的论文", "The paper was found"),
};
export const paperSearchText = (status: ArticleRecovery["status"]): string => PAPER_SEARCH[status]?.() ?? status;

const ARTICLE_TYPE: Record<ArticleMetadata["articleType"], () => string> = {
  post: () => tr("文章", "Article"),
  video: () => tr("视频", "Video"),
  image: () => tr("图片", "Images"),
  voice: () => tr("音频", "Audio"),
  text: () => tr("文字", "Text"),
  repost: () => tr("转载", "Repost"),
  unknown: () => tr("未知类型", "Unknown type"),
};
export const articleType = ({ articleType, source }: Pick<ArticleMetadata, "articleType" | "source">): string =>
  joined([ARTICLE_TYPE[articleType]?.() ?? articleType, source === "forwarded_card" ? tr("只有转发的卡片", "forwarded card only") : tr("已提取页面", "page extracted")]);

// ── links saved before they could be read ────────────────────────────────

const LINK_KIND: Record<NonNullable<LegacyReadingCandidate["kind"]>, () => string> = {
  "wechat-article": () => tr("公众号文章", "WeChat article"),
  xiaohongshu: () => tr("小红书", "Xiaohongshu"),
  x: () => tr("X 帖子", "X post"),
  web: () => tr("网页", "Web page"),
  pdf: () => "PDF",
};
export const canRead = ({ status }: Pick<LegacyReadingCandidate, "status">): boolean => status === "unread" || status === "retryable";

export function linkText({ kind, status, reason }: Pick<LegacyReadingCandidate, "kind" | "status" | "reason">): string {
  const state = {
    unread: () => tr("待读取", "Ready to read"),
    // Only here is the reason about this one link; the others are fixed sentences of the host.
    retryable: () => joined([tr("可以重试", "Can be tried again"), reason]),
    reading: () => tr("正在读取", "Being read"),
    read: () => tr("已读取", "Read"),
    incomplete: () => tr("上次没有取得正文，可以打开那次任务重试", "An earlier try found no text; open that task to try again"),
    unsupported: () => tr("不是 VicBot 能读取的公开地址", "Not a public address VicBot can read"),
    blocked: () => (/\bx post\b/i.test(reason ?? "") ? tr("读取 X 帖子需要完全权限的设备", "Reading an X post needs a full-access device") : tr("内容读取已在设置里关闭", "Reading is turned off in Settings")),
  }[status];
  return joined([kind && LINK_KIND[kind]?.(), state?.() ?? status]);
}

// ── files ────────────────────────────────────────────────────────────────

export function fileState(file: Pick<Attachment, "mime" | "status" | "pages" | "textChars" | "textTruncated">): [Tone, string] {
  if (file.status === "pending") return ["", tr("正在读取", "Being read")];
  if (file.status === "failed") return ["bad", tr("没能读取", "Could not be read")];
  if (file.status === "empty") return ["", file.mime.startsWith("image/") ? tr("图片，文字还没识别", "Image, its text is not read yet") : tr("没有可提取的文字", "No text to extract")];
  const chars = tr(`${count(file.textChars)} 字`, `${count(file.textChars)} characters`);
  return ["", joined([file.pages !== null && tr(`${file.pages} 页`, file.pages === 1 ? "1 page" : `${file.pages} pages`), chars + (file.textTruncated ? tr("，只提取了前面部分", ", cut short") : "")])];
}

/** The host explains the limits of its text search in English. */
export function searchNote(note: string): string {
  const first = /^.*Only the first (\d+) of \d+ terms/s.exec(note)?.[1];
  const said = [
    /matched as whole runs and prefixes/.test(note) && tr("中文要从一段话的开头匹配，只输入中间几个字可能找不到。", "Chinese text matches from the start of a run of characters, so words from the middle may be missed."),
    first && tr(`只用了前 ${first} 个词。`, `Only the first ${first} words were used.`),
  ].filter(Boolean);
  return said.length ? said.join(" ") : note;
}

export const fileGone = (): string => tr("这个文件已被删除或不可用；不会用别的文件顶替。", "This file was removed or is unavailable. No other file is shown in its place.");

/** Why a page is not there, for the refusals the host words in English. `pages` means only the page was wrong. */
export function pageProblem(status: number, message: string): { text: string; pages?: number } | null {
  const pages = Number(/ has (\d+) pages; there is no page \d+$/.exec(message)?.[1] ?? 0);
  if (status === 404 && pages) return { pages, text: tr(`这份文件只有 ${pages} 页。`, `This file has only ${pages} ${pages === 1 ? "page" : "pages"}.`) };
  if (status === 404 && /^no such file$/.test(message)) return { text: fileGone() };
  if (status !== 409) return null;
  if (/ is not a PDF, so it has no pages to read$/.test(message)) return { text: tr("这不是 PDF，没有页码可取；只能下载原件。", "Not a PDF, so there are no pages to show. The original can still be downloaded.") };
  if (/still uploading$/.test(message)) return { text: tr("这个文件还在上传，稍后再打开。", "This file is still uploading. Open it again in a moment.") };
  return { text: tr("没能从这份文件里提取文字；可以下载原件查看。", "No text could be extracted from this file. The original can still be downloaded.") };
}

/** Where the reader is and how much of the page is there. The host says the second part in Chinese only. */
export function pageText({ page, pageCount, chars, shown, truncated }: Pick<AttachmentPageView, "page" | "pageCount" | "chars" | "shown" | "truncated">): string {
  const where = pageCount ? tr(`第 ${page} 页，共 ${pageCount} 页`, `Page ${page} of ${pageCount}`) : tr(`第 ${page} 页`, `Page ${page}`);
  if (!chars) return where + tr("。这一页没有可提取的文字，可能是空白页或扫描页。", ". There is no text to extract on this page; it may be blank or scanned.");
  if (truncated) return where + tr(`。这一页有 ${count(chars)} 字，这里只显示前 ${count(shown)} 字，完整内容请下载原件。`, `. It has ${count(chars)} characters and only the first ${count(shown)} are shown; download the file for the rest.`);
  return where + tr(` · ${count(chars)} 字`, ` · ${count(chars)} characters`);
}

// ── concepts ─────────────────────────────────────────────────────────────

/** `2026-12` as a person says it. */
export function monthText(key: string): string {
  const [year, month] = key.split("-");
  return tr(`${year}年${Number(month)}月`, `${new Date(Number(year), Number(month) - 1).toLocaleString("en-US", { month: "short" })} ${year}`);
}

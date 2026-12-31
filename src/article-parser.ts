import { ARTICLE_LIMITS, makeArticleEvidence } from "./article-store";
import { extractHtmlMetadata, htmlToText } from "./retrieval";
import type { ArticleEvidence, ArticleMetadata, ArticleRecord } from "./types";
import { clip, normalizeUrl, oneLine } from "./urls";
import { decodeJsString } from "./js-literal";
import { decodeHtml } from "./html-literal";
import { emptyArticleRecord } from "./article-store";

interface Section {
  name: string;
  html: string;
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]+/g;
const GENERIC_TITLES = new Set(["微信公众平台", "微信公众号", "微信文章", "文章", "分享", "未命名", "无标题", "wechat", "weixin", "untitled", "article"]);
const HEADINGS = /^(?:\d+(?:\.\d+)*[.)、]?\s*|(?:摘要|背景|前言|引言|研究问题|问题提出|结论|总结|研究方法|材料与方法|方法|数据|数据集|结果|研究发现|讨论|局限性|局限|不足|展望|关键词|Abstract|Background|Introduction|Methodology|Materials and Methods|Methods?|Results?|Discussion|Conclusions?|Limitations?|Data(?:set)?|Keywords?)(?=\s|[:：]|$))/iu;

function clean(value: unknown, max = 2000): string | null {
  if (typeof value !== "string") return null;
  const text = clip(oneLine(htmlToText(value)).replace(CONTROL, " "), max);
  return text || null;
}

function attr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = re.exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

function metaValues(html: string, names: string[]): string[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const out: string[] = [];
  for (const match of html.slice(0, 120_000).matchAll(/<meta\b[^>]{1,1500}>/gi)) {
    const key = (attr(match[0], "name") ?? attr(match[0], "property") ?? attr(match[0], "itemprop") ?? "").toLowerCase();
    const content = attr(match[0], "content");
    if (wanted.has(key) && content && !out.includes(content)) out.push(content);
  }
  return out;
}

function metaFirst(html: string, names: string[]): string | null {
  return clean(metaValues(html, names)[0]);
}

/** Read a JS assignment without eval. Only quoted literals are accepted; expressions stay unknown. */
function scriptValue(html: string, name: string): string | null {
  const re = new RegExp(`(?:\\bvar\\s+|\\bwindow\\.)${name}\\s*=\\s*(["'])((?:\\\\.|(?!\\1)[\\s\\S]){0,8000})\\1`, "g");
  for (const match of html.matchAll(re)) return clean(decodeJsString(match[2] ?? ""));
  return null;
}

function scriptPropertyValue(html: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[\\s,{])${escaped}\\s*:\\s*(["'])((?:\\\\.|(?!\\1)[\\s\\S]){0,8000})\\1`, "gm");
  const match = re.exec(html);
  return match ? clean(decodeJsString(match[2] ?? "")) : null;
}

function scriptJson(html: string, name: string): unknown {
  const re = new RegExp(`(?:\\bvar\\s+|\\bwindow\\.)${name}\\s*=\\s*`, "g");
  for (const match of html.matchAll(re)) {
    const tail = html.slice((match.index ?? 0) + match[0].length);
    try {
      return JSON.parse(tail) as unknown;
    } catch {
      continue;
    }
  }
  return null;
}

function scriptDate(html: string, names: string[]): string | null {
  for (const name of names) {
    const literal = new RegExp(`(?:\\b(?:var|let|const)\\s+|\\bwindow\\.)${name}\\s*=\\s*(["'])(\\d{10,13})\\1|(?:^|[\\s,{])${name}\\s*:\\s*(["'])(\\d{10,13})\\4`, "gm");
    for (const match of html.matchAll(literal)) {
      const raw = match[2] ?? match[4]!;
      const ms = raw.length <= 10 ? Number(raw) * 1000 : Number(raw);
      if (Number.isFinite(ms) && ms >= 0 && ms <= Date.now() + 86_400_000) return new Date(ms).toISOString();
    }
  }
  for (const name of names) {
    const value = scriptPropertyValue(html, name);
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

function elementText(html: string, selector: RegExp): string | null {
  for (const match of html.matchAll(/<([a-z][\w:-]*)\b([^>]*)>/gi)) {
    const tag = match[1]!;
    if (!selector.test(match[2] ?? "")) continue;
    const closing = new RegExp(`</${tag}\\s*>`, "i").exec(html.slice((match.index ?? 0) + match[0].length));
    const inner = closing ? html.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + closing.index) : "";
    const text = clean(inner);
    if (text) return text;
  }
  return null;
}

function plainText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/t[dh]\s*[^>]*>/gi, " | ")
    .replace(/<\/(?:p|div|section|article|h[1-6]|li|blockquote|pre|tr|br)\s*[^>]*>/gi, "\n")
    .replace(/<br\s*\/?\s*[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return plainLines(text).join("\n");
}

function plainLines(html: string): string[] {
  return decodeHtml(html.replace(/<[^>]+>/g, " "))
    .split(/\n+/)
    .map((line) => line.replace(/[\t ]+/g, " ").trim())
    .filter(Boolean);
}

function contentSections(html: string): Section[] {
  const marker = /<div\b[^>]*\bid=["']js_content["'][^>]*>/i.exec(html);
  const academic = /<(?:div|article)\b[^>]*\bclass=["'][^"']*(?:c-article-body|article-body|article__body)(?=["'\s])[^"']*["'][^>]*>/i.exec(html);
  if (!marker) {
    const pmc = /<section\b[^>]*class=["'][^"']*\bmain-article-body\b[^"']*["'][^>]*>/i.exec(html);
    if (pmc) {
      const body = html.slice(pmc.index + pmc[0].length).split(/<section[^>]+(?:back-matter|ref-list)|<\/article>/i)[0]!;
      const sections: Section[] = [];
      for (const part of body.split(/(?=<h2\b)/i)) {
        const heading = /^<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(part);
        if (!heading) continue;
        const name = plainText(heading[1]!).trim();
        if (/references|bibliography|supplementary material/i.test(name)) break;
        sections.push({ name: /methods/i.test(name) ? "Methods" : /^summary$/i.test(name) ? "Abstract" : name, html: part.slice(heading[0].length) });
      }
      if (sections.length) return sections;
    }
  }
  const bodyTag = marker ?? academic;
  if (!bodyTag) return [];
  const start = (bodyTag.index ?? 0) + bodyTag[0].length;
  const rest = html.slice(start, start + ARTICLE_LIMITS.htmlChars);
  let depth = 1;
  let end = rest.length;
  for (const match of rest.matchAll(/<div\b[^>]*>|<\/div\s*>/gi)) {
    if (/^<\//.test(match[0])) depth -= 1;
    else if (!/\/\s*>$/.test(match[0])) depth += 1;
    if (depth === 0) {
      end = match.index ?? rest.length;
      break;
    }
  }
  const body = rest.slice(0, end);
  if (academic) {
    const academicSections: Section[] = [];
    for (const match of body.matchAll(/<section\b([^>]*)>([\s\S]*?)<\/section\s*>/gi)) {
      const inner = match[2] ?? "";
      const heading = /<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/i.exec(inner)?.[0];
      const dataTitle = attr(match[1] ?? "", "data-title");
      const fallback = heading?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      academicSections.push({
        name: dataTitle || fallback || "body",
        html: heading ? `${heading}\n${inner.replace(heading, "")}` : inner,
      });
    }
    if (academicSections.length) return academicSections;
  }
  const sections: Section[] = [];
  const blocks = /<(section|h[1-6]|p|blockquote|pre|ul|ol|table|li|tr)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  for (const match of body.matchAll(blocks)) {
    const inner = match[2] ?? "";
    if (!/<(?:section|h[1-6]|p|blockquote|pre|ul|ol|table|li|tr)\b/i.test(inner)) sections.push({ name: "body", html: match[0] });
  }
  const ordered = sections.sort((a, b) => body.indexOf(a.html) - body.indexOf(b.html));
  return ordered.length ? ordered : [{ name: "body", html: body }];
}

function sectionName(text: string, fallback: string): string {
  const line = text.split("\n")[0]?.trim() ?? "";
  if (line.length <= 80 && HEADINGS.test(line)) return line;
  return fallback;
}

function removeBoilerplate(lines: string[]): string[] {
  const furniture = /^(?:点击关注|关注我们|长按.*识别|扫码关注|扫描二维码|二维码|分享文章|转发文章|阅读原文|点赞|在看|收藏|留言|授权转载|本文系.*原创|版权声明|封面图片|编辑[:：]|审核[:：]|来源[:：].{0,60}$|预览|请在微信客户端打开链接|微信公众平台)(?:[，,。；;\s].*)?$/u;
  return lines.filter((line) => !furniture.test(line.trim()) && !/(?:^|[，,。；;\s])(?:编辑|审核)[:：]/.test(line.trim()));
}

function timeFromHtml(html: string): string | null {
  const script = scriptDate(html, ["ct", "create_time", "publish_time", "msg_publish_time"]);
  if (script) return script;
  const published = metaFirst(html, ["article:published_time", "publishdate", "pubdate", "date"]);
  if (published) {
    const ms = Date.parse(published);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  for (const match of html.matchAll(/\b(?:publish_time|post-date|post_date|create_time)\b[^>]*>([^<]{4,60})</gi)) {
    const value = clean(match[1], 100);
    const ms = value ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

export function parseWechatMetadata(html: string): ArticleMetadata {
  const head = extractHtmlMetadata(html);
  const ogImage = metaValues(html, ["og:image", "twitter:image", "msg_cover"])[0] ?? null;
  let coverImage: string | null = null;
  if (ogImage) {
    try {
      coverImage = normalizeUrl(new URL(ogImage, "https://mp.weixin.qq.com/").toString());
    } catch {
      coverImage = null;
    }
  }
  coverImage ??= scriptValue(html, "msg_cdn_url") ?? scriptValue(html, "cdn_url") ?? scriptPropertyValue(html, "cdn_url");
  let title = scriptValue(html, "msg_title") ?? scriptPropertyValue(html, "title") ?? metaFirst(html, ["og:title", "twitter:title"]) ?? head.title;
  if (title && GENERIC_TITLES.has(title.trim())) title = elementText(html, /\bclass=["'][^"']*\brich_media_title\b/) ?? title;
  const accountName = clean(elementText(html, /\bid=["']js_name["']/)) ?? clean(elementText(html, /\bclass=["'][^"']*\bprofile_nickname\b/)) ?? scriptValue(html, "nickname") ?? scriptValue(html, "nick_name") ?? scriptPropertyValue(html, "nickname");
  const alias = scriptValue(html, "user_name") ?? scriptPropertyValue(html, "alias") ?? clean(elementText(html, /\bid=["']append-account-alias["'][^>]*>[\s\S]{0,200}?微信号/));
  const rawAuthor = metaFirst(html, ["author", "article:author", "byl"]) ?? scriptValue(html, "msg_author") ?? scriptPropertyValue(html, "author") ?? elementText(html, /\bid=["']js_author_name["']/);
  const author = rawAuthor && !/^(?:点击蓝字关注|关注我们|扫码关注|长按.*识别)/u.test(rawAuthor.trim()) ? rawAuthor : null;
  const description = scriptValue(html, "msg_desc") ?? scriptPropertyValue(html, "summary") ?? metaFirst(html, ["og:description", "description", "twitter:description"]) ?? head.description;
  const type: ArticleMetadata["articleType"] = /share_media_text/.test(html)
    ? "text"
    : /(?:voice_parent|page_share_audio)/.test(html)
      ? "voice"
      : /id=["']js_content["']/.test(html)
        ? "post"
        : /js_share_content/.test(html)
          ? "repost"
          : /<body[^>]*class=["'][^"']*\bvideo\b/.test(html)
            ? "video"
            : /#js_content\s*>\s*#img_list|picture_page_info_list/.test(html)
              ? "image"
              : "unknown";
  const copyright = html.includes("copyright_logo") ? true : metaFirst(html, ["copyright"]) ? Boolean(metaFirst(html, ["copyright"])) : null;
  return {
    title: clean(title, 300),
    accountName: clean(accountName, 200),
    accountAlias: clean(alias, 200),
    author: clean(author, 200),
    description: clean(description, 2000),
    publishedAt: timeFromHtml(html),
    coverImage,
    articleType: type,
    copyright,
    source: "page",
  };
}

/** Read a paragraph or heading's text while preserving code and list structure as text. */
function sectionText(section: Section): string {
  const text = section.html
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_all, body: string) => `\n${htmlToText(body)}\n`)
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?\s*[^>]*>/gi, "\n");
  return removeBoilerplate(plainLines(text)).join("\n");
}

export interface ParsedArticle {
  record: ArticleRecord;
  sections: { name: string; text: string }[];
  text: string;
}

export function parseArticleContent(html: string, url: string, forwarded = ""): ParsedArticle {
  const head = extractHtmlMetadata(html);
  const record = emptyArticleRecord();
  record.metadata = parseWechatMetadata(html);
  const academicTitle = metaFirst(html, ["citation_title", "dc.title", "dcterms.title"]);
  const academicPage = !!academicTitle && !html.includes('id="js_content"');
  if (academicPage) {
    record.metadata.title = academicTitle;
    record.metadata.description = metaFirst(html, ["description", "dc.description", "dcterms.description"]);
    record.metadata.publishedAt = metaFirst(html, ["citation_publication_date", "citation_date", "prism.publicationdate", "dc.date", "dcterms.date"]);
  }
  if (!record.metadata.title && forwarded.trim()) {
    const title = forwarded.split("\n").map((line) => line.replace(/^Title\s*[:：]\s*/i, "").trim()).find((line) => line.length >= 4 && line.length <= 300);
    if (title && !/^https?:\/\//.test(title)) record.metadata.title = title;
  }
  if (!record.metadata.description && forwarded.trim()) record.metadata.description = clip(oneLine(forwarded.replace(/^Title\s*[:：].*$/im, "")), 1000);
  let currentSection = "body";
  const sections: { name: string; text: string }[] = [];
  for (const section of contentSections(html)) {
    const text = sectionText(section);
    if (!text) continue;
    const heading = /^<(h[1-6])\b/i.test(section.html) ? text.split("\n")[0]!.trim() : section.name !== "body" ? section.name : sectionName(text, "");
    if (heading && heading.length <= 120) currentSection = heading;
    const sectionNameForText = text.split("\n")[0]?.trim() ?? "";
    const withoutHeading = HEADINGS.test(sectionNameForText) || /^<(h[1-6])\b/i.test(section.html) ? text.split("\n").slice(1).join("\n").trim() : text;
    if (withoutHeading) sections.push({ name: currentSection || "body", text: withoutHeading });
  }
  const rawText = sections.map((section) => section.text).join("\n\n");
  const fullText = rawText || plainText(html);
  const text = fullText.slice(0, ARTICLE_LIMITS.textChars);
  record.content = {
    textChars: fullText.length,
    htmlChars: html.length,
    excerpt: clip(fullText, ARTICLE_LIMITS.excerptChars),
    truncated: fullText.length > ARTICLE_LIMITS.textChars,
  };
  record.evidence = makeArticleEvidence(sections.length ? sections.map((section) => ({ section: section.name, text: section.text })) : fullText.length >= 20 ? [{ section: "body", text: fullText }] : [], url);
  record.paper = {
    doi: headDoi(html, !/\bid=["']js_content["']/i.test(html)),
    pmid: headPmid(html),
    arxiv: headArxiv(html),
    title: academicTitle,
    authors: [...new Set(metaValues(html, ["citation_author", "dc.creator", "dc.contributor.author"]).map((value) => clean(value, 200)).filter((value): value is string => !!value))],
    year: headYear(metaFirst(html, ["citation_publication_date", "citation_date", "prism.publicationdate", "dc.date", "dcterms.date"])),
    venue: head.journal,
    type: null,
    url: null,
    volume: metaFirst(html, ["citation_volume", "prism.volume"]),
    issue: metaFirst(html, ["citation_issue", "prism.number"]),
    pages: metaFirst(html, ["citation_pages", "citation_firstpage", "citation_lastpage", "prism.number"]),
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  };
  const useful = record.paper.doi || record.paper.pmid || record.paper.arxiv || record.paper.title || record.paper.authors.length || record.paper.venue;
  record.paper = useful ? record.paper : null;
  if (record.paper) {
    const authors = record.paper.authors;
    const explicitCorresponding = metaValues(html, ["citation_corresponding_author", "dc.contributor.correspondingauthor"]).map((value) => clean(value, 200)).filter((value): value is string => !!value);
    const correspondingBlock = /<[^>]+\bid=["']corresponding-author-list["'][^>]*>([\s\S]*?)<\/p>/i.exec(html);
    const corresponding = correspondingBlock
      ? [...correspondingBlock[1]!.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((match) => clean(match[1], 200)).filter((value): value is string => !!value)
      : [];
    const affiliations = [...new Set(metaValues(html, ["citation_author_institution", "citation_affiliation", "dc.contributor.institution"]).map((value) => clean(value, 500)).filter((value): value is string => !!value))];
    record.paper.firstAuthor = authors[0] ?? null;
    record.paper.correspondingAuthors = [...new Set([...explicitCorresponding, ...corresponding])];
    record.paper.affiliations = affiliations;
    record.paper.firstAffiliation = affiliations[0] ?? null;
  }
  if (!academicTitle && record.metadata.title && !record.paper) {
    record.metadata.affiliations = [...new Set(metaValues(html, ["citation_author_institution", "citation_affiliation"]).map((value) => clean(value, 500)).filter((value): value is string => !!value))];
  }
  return { record, sections, text };
}

/**
 * A DOI, stopping where the DOI stops.
 *
 * A backslash ends it because WeChat serves its markup JS-escaped: a link written `\x3c/span\x3e`
 * inside the article is still markup to the page and plain text to a regex, and a DOI that swallows
 * the escape ("10.1038/s41583-026-01093-7\x3c/span...") resolves to nothing.
 */
function headDoi(html: string, scanBody: boolean): string | null {
  const explicit = metaFirst(html, ["citation_doi", "prism.doi", "dc.identifier.doi"]);
  if (explicit) {
    const match = /(10\.\d{4,9}\/[^\s"'<>\\]+)/.exec(explicit);
    if (match) return match[1]!.replace(/[.,;:）)]+$/u, "").toLowerCase();
  }
  if (!scanBody) {
    // A WeChat commentary can cite many papers. Only use an explicitly labelled original link.
    const original = /原文链接[：:]\s*[^<\r\n]{0,150}?\bDOI\s*[:：]?\s*(10\.\d{4,9}\/[^\s"'<>\\，。；（）]+)/i.exec(html);
    return original?.[1]?.replace(/[.,;:）)]+$/u, '').toLowerCase() || null;
  }
  for (const match of html.matchAll(/\b10\.\d{4,9}\/[^\s"'<>\\()\[\]{}。，；：！？、（）【】「」《〉〈“”‘’]+/g)) {
    const doi = match[0].replace(/[.,;:]+$/u, "").toLowerCase();
    if (doi.length > 8) return doi;
  }
  return null;
}

function headPmid(html: string): string | null {
  const value = metaFirst(html, ["citation_pmid"]);
  if (value && /^\d{5,10}$/.test(value)) return value;
  return null;
}

function headArxiv(html: string): string | null {
  for (const match of html.matchAll(/arxiv(?:\.org)?(?:[:\s]*(?:abs|pdf)\/|[:\s]+)([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/gi)) return match[1]!;
  return null;
}

function headYear(date: string | null): number | null {
  if (!date) return null;
  const match = /^(?:1[5-9]\d{2}|20\d{2}|21\d{2})/.exec(date);
  return match ? Number(match[0]) : null;
}

export function evidenceText(evidence: ArticleEvidence[]): string {
  return evidence.map((item) => item.text).join("\n\n");
}

export function extractJsonObject(text: string): unknown {
  // Find the envelope before inspecting any markup. A reply can contain code
  // fences, literal tags and even JSON examples inside a JSON string.
  const trimmed = text.trimStart();
  const envelope = /^(?:<article-understanding>|```(?:json)?\s*\n)\s*/i.exec(trimmed);
  const body = trimmed.slice(envelope?.[0].length ?? 0);
  const source = body.startsWith('{') || body.startsWith('[') ? body :
    (/<article-understanding>\s*([\s\S]*?)\s*<\/article-understanding>/i.exec(text)?.[1] ??
      /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1] ?? text).replace(/<verdict\b[^>]*>[\s\S]*?<\/verdict>/gi, ' ').trim();
  try {
    return JSON.parse(source) as unknown;
  } catch {
    const start = source.indexOf("{");
    if (start < 0) throw new Error("the understanding answer was not JSON");
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let at = start; at < source.length; at += 1) {
      const character = source[at]!;
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
        continue;
      }
      if (character === '"') quoted = true;
      else if (character === "{") depth += 1;
      else if (character === "}") depth -= 1;
      if (depth === 0) return JSON.parse(source.slice(start, at + 1)) as unknown;
    }
    throw new Error("the understanding answer contained an incomplete JSON object");
  }
}

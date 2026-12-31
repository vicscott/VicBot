import { articleLanguage, type ArticleLanguage } from "./article-brief";
import { instructionsBody } from "./wake/memory";

export interface ArticleReadingRequest {
  url: string;
  language: ArticleLanguage;
  delivery: "read-and-remember" | "summarize" | "save";
  text: string;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/giu;

export function explicitlyRememberArticle(text: string): boolean {
  const request = text.replace(URL_IN_TEXT, " ").trim();
  return !/(?:不(?:要|用|必)?(?:再)?(?:记住|记忆)|(?:do not|don['’]t|no need to)\s+remember)/iu.test(request) &&
    /(?:记住|并记忆|帮我记忆|长期记忆|(?:^|\s)remember\b)/iu.test(request) &&
    !/[?？]\s*$/u.test(request);
}

// Strings in example code are data, even when nearby prose mentions a
// reader. Remove only for recognition; the full message still goes to Talk.
function proseOutsideCode(text: string): string {
  let fence = '';
  return text.split('\n').map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
      return '';
    }
    if (marker) { fence = marker; return ''; }
    return line.replace(/`[^`]*(?:`|$)/g, ' ');
  }).join('\n');
}

function containsExampleLink(text: string): boolean {
  const prose = proseOutsideCode(text);
  if (prose !== text && (text.match(URL_IN_TEXT)?.length ?? 0) !== (prose.match(URL_IN_TEXT)?.length ?? 0)) return true;
  // Function arguments and string literals in assignments or object fields.
  return /(?:[=(,\[]|["']\s*:|\b[\w$]+\s*:)\s*["']\s*https?:\/\//iu.test(prose);
}

// Treat explicit restrictions as ceilings, including when the semantic model
// recommends research. A link cited as text is not permission to open it.
export function articleReadDenied(text: string): boolean {
  if (containsExampleLink(text)) return true;
  const ask = text.replace(URL_IN_TEXT, ' ');
  if (/(?:不联网|不上网|不访问外网|禁止外查|\b(?:no (?:network|internet) access|offline only)\b)/iu.test(ask)) return true;
  return /(?:不要|不用|不必|禁止|别|不可|无需|不准|勿)(?:再|去|擅自|直接)?(?:打开|访问|点开|上网|联网|读取|阅读|抓取|浏览)|(?:仅|只)(?:作|供)(?:为)?(?:引用|示例|举例)|(?:do not|don['’]t|never|without)\s+(?:open|read|visit|fetch|browse|access)(?:ing)?\b|(?:citation|example) only/iu.test(ask);
}

export function articleLookupScope(text: string, delivery: string, web: boolean, scope: string): '1' | '0' {
  if (!web || scope !== 'full' || delivery === 'save' || articleReadDenied(text)) return '0';
  const ask = text.replace(URL_IN_TEXT, ' ');
  return /(?:仅|只)(?:需|要|用|看|读|阅读|根据|依据|基于|分析|总结|概括|限于|限|参考|使用|处理|这篇|本文|本篇|原文)|(?:不要|不用|不必|禁止|别|无需|不准|勿|不)(?:再|去|额外|继续)?(?:补查|查证|调查|研究|核实|查找|搜索|外查|扩展|延伸|查阅|查资料|检索|引入|访问其他)|(?:no|without|skip|do not|don['’]t)\s+(?:(?:any|additional|external|further|other|outside|more)\s+)*(?:research|sources?|search|look\s*up|follow[- ]?up|check|investigate|browse)|(?:only|just)\s+(?:use|read|summari[sz]e|analy[sz]e|the article|the original|this)|(?:source|article|original|summary) only/iu.test(ask) ? '0' : '1';
}

/** A link plus a reading ask is one task, not a bare-link goal followed by an opaque handoff. */
export function articleReadingRequest(text: string, inherited: ArticleLanguage | null = null): ArticleReadingRequest | null {
  if (articleReadDenied(text)) return null;
  const prose = proseOutsideCode(text);
  const urls = [...prose.matchAll(URL_IN_TEXT)].map(match => {
    const raw = match[0].replace(/[，。；：！？、）】」》]+$/u, '');
    return prose.slice(match.index - 2, match.index) === '](' ? raw.replace(/\)$/, '') : raw;
  });
  if (urls.length !== 1) return null;
  let url: URL;
  try {
    url = new URL(urls[0]!);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const withoutUrl = prose.replace(urls[0]!, ' ').trim();
  const asksRead = /(?:阅读|读一下|读懂|读读|只读|看一下|看看|解读|总结|概括|梳理|分析|理解|速览|简述|提炼|记忆|记住|收藏|保存|提取|\b(?:read|summari[sz]e|analy[sz]e|explain|remember|save|review)\b)/iu.test(withoutUrl);
  if (!asksRead && withoutUrl) return null;
  const saveOnly = /(?:只|仅)(?:收藏|保存|存入知识库)|(?:save|bookmark)(?:\s+only)?$/iu.test(withoutUrl);
  const summarizeOnly = /(?:只|仅)(?:总结|概括|分析)|(?:summari[sz]e|analy[sz]e)(?:\s+only)?$|(?:不要|不用|不必)(?:再)?(?:记住|记忆)|(?:do not|don['’]t)\s+remember/iu.test(withoutUrl);
  return {
    url: url.toString(),
    language: articleLanguage(text, inherited),
    delivery: saveOnly ? "save" : summarizeOnly ? "summarize" : "read-and-remember",
    text,
  };
}

export function articleReadingGoal(request: ArticleReadingRequest): string {
  const zh = request.language === "zh";
  if (request.delivery === "save") return zh ? `阅读并收藏「${request.url}」，保存结构化信息和出处。` : `Read and save “${request.url}” with structured metadata and provenance.`;
  if (request.delivery === "summarize") return zh ? `阅读并总结「${request.url}」及其延伸内容，在聊天中发出速览。` : `Read and summarize “${request.url}” and its linked material, then send the brief in chat.`;
  if (!explicitlyRememberArticle(request.text)) return zh ? `阅读「${request.url}」及其延伸内容。` : `Read “${request.url}” and its linked material.`;
  return zh ? `阅读并记忆「${request.url}」及其延伸内容。` : `Read and remember “${request.url}” and its linked material.`;
}

export function inheritedArticleLanguage(task: { meta: Record<string, string>; goal: string } | null): ArticleLanguage | null {
  const source = task?.meta.articleLanguage;
  if (source === "zh" || source === "en") return source;
  const request = task?.meta.articleRequest;
  if (request) return articleLanguage(request);
  if (task?.goal) return articleLanguage(task.goal);
  return articleLanguage(instructionsBody());
}

export function articleReadingMeta(request: ArticleReadingRequest): Record<string, string> {
  const zh = request.language === "zh";
  const requestId = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
  const initialDeliverable = request.delivery === "save"
    ? zh ? "一份结构化文章速览" : "A structured article brief"
    : request.delivery === "summarize" ? zh ? "一份简短的中文速览" : "A concise brief" : zh ? "一份简短的中文论文速览" : "A concise paper brief";
  const doneWhen = request.delivery === "save"
    ? zh ? "核对出处、保存结构化信息" : "Verify provenance and save the structured reading"
    : explicitlyRememberArticle(request.text) && request.delivery === "read-and-remember" ? zh ? "核对论文出处、发出速览、确认已保存" : "Verify the paper, send the brief, and confirm it was saved" : zh ? "核对论文出处、发出速览、保存到知识库" : "Verify the paper, send the brief, and save it in the Library";
  return {
    articleReading: "1",
    articleRequestId: requestId,
    articleRequest: request.text,
    articleUrl: request.url,
    articleLanguage: request.language,
    articleDelivery: request.delivery,
    articleGoal: articleReadingGoal(request),
    articleInitialDeliverable: initialDeliverable,
    articleDoneWhen: doneWhen,
    articleReadScope: request.language === "zh" ? "文章直接引用的论文，以及理解结论所需的数据和补充材料" : "Papers directly cited by the article, plus data and supplements needed to understand the conclusions",
    capabilityGoal: articleReadingGoal(request),
    capabilityInitialDeliverable: initialDeliverable,
    capabilityDoneWhen: doneWhen,
    capabilityScopeLabel: request.language === "zh" ? "阅读范围" : "Reading scope",
    capabilityScope: request.language === "zh" ? "文章直接引用的论文，以及理解结论所需的数据和补充材料" : "Papers directly cited by the article, plus data and supplements needed to understand the conclusions",
  };
}

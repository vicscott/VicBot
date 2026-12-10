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

/** A link plus a reading ask is one task, not a bare-link goal followed by an opaque handoff. */
export function articleReadingRequest(text: string, inherited: ArticleLanguage | null = null): ArticleReadingRequest | null {
  const urls = [...text.matchAll(URL_IN_TEXT)].map((match) => match[0].replace(/[，。；：！？、）】」》]+$/u, ""));
  if (urls.length !== 1) return null;
  let url: URL;
  try {
    url = new URL(urls[0]!);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const withoutUrl = text.replace(urls[0]!, " ").trim();
  const asksRead = /(?:阅读|读一下|读懂|解读|总结|概括|梳理|分析|理解|速览|简述|提炼|记忆|记住|收藏|保存|提取|read|summari[sz]e|analy[sz]e|explain|remember|save|review)/iu.test(withoutUrl);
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

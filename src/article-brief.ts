import type { ArticleClaim, ArticleUnderstanding, SavedSource } from "./types";

export type ArticleLanguage = "zh" | "en";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Explicit language wins; a URL-only request inherits the conversation language, then the article. */
export function articleLanguage(text: string, inherited: ArticleLanguage | null = null): ArticleLanguage {
  const explicit = text.match(/(?:^|\n)\s*(?:language|lang|语言)\s*[:：=]\s*(zh|en|中文|英文|english|chinese)/i)?.[1]?.toLowerCase();
  if (explicit === "zh" || explicit === "中文" || explicit === "chinese") return "zh";
  if (explicit === "en" || explicit === "英文" || explicit === "english") return "en";
  if (/(?:用|使用|请|按|以)\s*(?:简体)?中文\s*(?:回复|回答|输出|总结|撰写|写)/iu.test(text) || /(?:reply|respond|answer|write|summari[sz]e|output)\s+(?:only\s+)?in\s+(?:simplified\s+)?chinese/iu.test(text)) return "zh";
  if (/(?:用|使用|请|按|以)\s*英文\s*(?:回复|回答|输出|总结|撰写|写)/iu.test(text) || /(?:reply|respond|answer|write|summari[sz]e|output)\s+(?:only\s+)?in\s+english/iu.test(text)) return "en";
  if (CJK.test(text)) return "zh";
  if (inherited) return inherited;
  return "en";
}

export function articleConversationLanguage(task: { meta: Record<string, string>; goal: string }): ArticleLanguage {
  const stored = task.meta.articleLanguage;
  if (stored === "zh" || stored === "en") return stored;
  return articleLanguage(task.meta.articleRequest ?? task.goal);
}

function labels(language: ArticleLanguage) {
  return language === "zh"
    ? {
        title: "论文标题", commentaryTitle: "公众号标题", conclusion: "结论", wechat: "公众号评论", vicbot: "VicBot 点评",
        data: "研究数据", method: "研究方法", question: "研究问题", findings: "主要发现", limitations: "局限与未核实信息",
        authors: "第一作者与通讯作者", affiliation: "第一单位", source: "来源", missing: "所提供材料未说明。",
        pending: "公众号评论：正文暂不可用，待核实。", noPaper: "不适用（直接提供论文或 PDF 时没有公众号评论）。",
        memory: "记忆", remembered: "已记忆", saving: "记忆保存中", unremembered: "尚未记忆", failed: "记忆失败", disabled: "已保存，已停止用于召回",
        notRequested: "本次未要求长期记忆", saved: "已保存到长期记忆", pendingMemory: "等待保存并验证", review: "记忆建议在收件箱等待确认",
      }
    : {
        title: "Paper title", commentaryTitle: "WeChat article", conclusion: "Conclusion", wechat: "WeChat commentary", vicbot: "VicBot commentary",
        data: "Data", method: "Methods", question: "Research question", findings: "Findings", limitations: "Limitations and gaps",
        authors: "First and corresponding authors", affiliation: "First affiliation", source: "Source", missing: "Not stated in the supplied material.",
        pending: "WeChat commentary: the article body is unavailable; pending verification.", noPaper: "Not applicable (a directly supplied paper or PDF has no WeChat commentary).",
        memory: "Memory", remembered: "Remembered", saving: "Saving memory", unremembered: "Not remembered", failed: "Memory failed", disabled: "Saved; excluded from recall",
        notRequested: "Long-term memory was not requested", saved: "Saved to long-term memory", pendingMemory: "Waiting to save and verify", review: "Suggested memory awaiting review in the memory inbox",
      };
}

function clean(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function claimTexts(claims: ArticleClaim[], fallback: string): string {
  const values = claims.map((claim) => clean(claim.text)).filter(Boolean);
  return values.length ? values.join("；") : fallback;
}

function sourceUrl(source: SavedSource): string {
  return source.articlePaper?.url ?? (source.articlePaper?.doi ? `https://doi.org/${source.articlePaper.doi}` : source.url);
}

export function renderArticleBrief(source: SavedSource, language: ArticleLanguage = articleLanguage(source.title ?? source.url)): string {
  const text = labels(language);
  const paper = source.articlePaper;
  const understanding = source.articleUnderstanding;
  const provenanceUrl = source.articleUrl ?? source.url;
  const wechatUrl = /(?:^|\.)weixin\.qq\.com$/i.test(new URL(provenanceUrl).hostname) ? provenanceUrl : null;
  const lines: string[] = [];
  const title = clean(paper?.title);
  const articleTitle = clean(source.articleMetadata?.title ?? (!paper ? source.title : null));
  const hasWechatCommentary = !!wechatUrl && source.articleMetadata?.source !== "forwarded_card" && !!source.articleEvidence?.length;
  lines.push(`- **${text.title}**　${title ? `_${title}_` : text.missing}${sourceUrl(source) ? ` ([${text.source}](${sourceUrl(source)}))` : ""}`);
  if (articleTitle && wechatUrl) lines.push(`- **${text.commentaryTitle}**　${articleTitle} ([${text.source}](${wechatUrl}))`);
  if (!understanding) {
    lines.push(`- **${text.conclusion}**　${text.pending}`);
  } else {
    lines.push(`- **${text.conclusion}**　${claimTexts(understanding.conclusions, text.missing)}${sourceUrl(source) ? ` ([${text.source}](${sourceUrl(source)}))` : ""}`);
    if (understanding.researchQuestion) lines.push(`- **${text.question}**　${clean(understanding.researchQuestion)}`);
    lines.push(`- **${text.wechat}**　${wechatUrl ? (hasWechatCommentary ? claimTexts(understanding.wechatCommentary ?? [], text.missing) : text.pending) : text.noPaper}${wechatUrl ? ` ([${text.source}](${wechatUrl}))` : ""}`);
    lines.push(`- **${text.vicbot}**　${claimTexts(understanding.vicbotCommentary ?? [], text.missing)}${sourceUrl(source) ? ` ([${text.source}](${sourceUrl(source)}))` : ""}`);
    const data = (understanding.data ?? []).map((item) => [clean(item.name), clean(item.sample), clean(item.source), (item.variables ?? []).map(clean).filter(Boolean).join(", ")].filter(Boolean).join(" · ")).filter(Boolean);
    lines.push(`- **${text.data}**　${data.length ? data.join("；") : text.missing}${sourceUrl(source) ? ` ([${text.source}](${sourceUrl(source)}))` : ""}`);
    lines.push(`- **${text.method}**　${claimTexts(understanding.methods, text.missing)}${sourceUrl(source) ? ` ([${text.source}](${sourceUrl(source)}))` : ""}`);
    const corresponding = understanding.correspondingAuthors?.length ? understanding.correspondingAuthors : (paper?.correspondingAuthors ?? []);
    const authors = [...new Set([understanding.firstAuthor ?? paper?.firstAuthor, ...corresponding].map(clean).filter((name): name is string => !!name))];
    lines.push(`- **${text.authors}**　${authors.length ? authors.join("；") : text.missing}${sourceUrl(source) ? ` ([${text.source}](${sourceUrl(source)}))` : ""}`);
    lines.push(`- **${text.affiliation}**　${clean(understanding.firstAffiliation) || clean(paper?.firstAffiliation) || text.missing}${sourceUrl(source) ? ` ([${text.source}](${sourceUrl(source)}))` : ""}`);
    if (understanding.findings?.length) lines.push(`- **${text.findings}**　${claimTexts(understanding.findings, text.missing)}`);
    const gaps = [...(understanding.gaps ?? []), ...(understanding.limitations ?? []).map((claim) => clean(claim.text))].filter(Boolean);
    if (gaps.length) lines.push(`- **${text.limitations}**　${[...new Set(gaps)].join("；")}`);
  }
  const memory = source.articleMemory?.status === "verified" ? text.remembered
    : source.articleMemory?.status === "failed" ? text.failed
      : source.articleMemory?.status === "disabled" ? text.disabled
        : source.articleMemory?.status === "saved" ? text.saved
          : source.articleMemory?.status === "pending" ? text.pendingMemory
            : source.articleMemory?.status === "review" ? text.review
              : source.articleMemory?.status === "not_requested" ? text.notRequested
                : text.unremembered;
  lines.push(`- **${text.memory}**　${memory}`);
  return lines.join("\n");
}

/** Everything a reader may want to find later, kept out of page bodies and tool logs. */
export function articleSearchText(source: SavedSource): string {
  const reading = source.articleUnderstanding;
  return [
    source.title ?? "",
    source.articleMetadata?.title ?? "",
    source.articlePaper?.title ?? "",
    source.doi ?? "",
    source.articlePaper?.doi ?? "",
    source.articlePaper?.pmid ?? "",
    source.articlePaper?.arxiv ?? "",
    ...(reading?.correspondingAuthors ?? []),
    ...(reading?.affiliations ?? []),
    reading?.firstAuthor ?? "",
    reading?.firstAffiliation ?? "",
    ...(source.articlePaper?.correspondingAuthors ?? []),
    ...(source.articlePaper?.affiliations ?? []),
    source.articlePaper?.firstAuthor ?? "",
    source.articlePaper?.firstAffiliation ?? "",
    ...(source.articlePaper?.authors ?? []),
    ...(source.articlePaper?.affiliations ?? []),
    reading?.researchQuestion ?? "",
    ...[...(reading?.conclusions ?? []), ...(reading?.methods ?? []), ...(reading?.findings ?? []), ...(reading?.limitations ?? []), ...(reading?.wechatCommentary ?? []), ...(reading?.vicbotCommentary ?? [])].map((claim) => claim.text),
    ...(reading?.data?.flatMap((item) => [item.name ?? "", item.sample ?? "", item.source ?? "", ...(item.variables ?? [])]) ?? []),
    ...(reading?.keywords ?? []),
    ...(reading?.gaps ?? []),
  ].join("\n");
}

export function articleMemoryKey(source: SavedSource): string {
  return `article-${source.id.replace(/[^a-z0-9_-]/gi, "").slice(-16).toLowerCase()}`;
}

/** One durable note, with identifiers and conclusions ahead of secondary detail. */
export function articleMemoryText(source: SavedSource, language: ArticleLanguage): string {
  const paper = source.articlePaper;
  const reading = source.articleUnderstanding;
  const head = [
    source.articleMetadata?.title ?? source.title ?? source.url,
    paper?.title ?? "",
    paper?.doi ? `DOI: ${paper.doi}` : "",
    paper?.pmid ? `PMID: ${paper.pmid}` : "",
    paper?.arxiv ? `arXiv: ${paper.arxiv}` : "",
    paper?.authors?.length ? `Authors: ${paper.authors.join("; ")}` : "",
    source.url,
    source.articleUrl ?? "",
  ].filter(Boolean).join("\n");
  const body = [
    reading?.researchQuestion ? `研究问题 / Research question: ${reading.researchQuestion}` : "",
    ...(reading?.conclusions.map((claim) => `结论 / Conclusion: ${claim.text}`) ?? []),
    ...(reading?.data?.map((item) => `数据 / Data: ${[item.name, item.sample, item.source, (item.variables ?? []).join(", "), paper?.doi ? `DOI: ${paper.doi}` : null, source.articleUrl ?? source.url].filter(Boolean).join(" · ")}`) ?? []),
    ...(reading?.findings.map((claim) => `发现 / Finding: ${claim.text}`) ?? []),
    ...(reading?.methods.map((claim) => `方法 / Method: ${claim.text}`) ?? []),
    reading?.firstAuthor ? `第一作者 / First author: ${reading.firstAuthor}` : "",
    ...(reading?.correspondingAuthors?.map((name) => `通讯作者 / Corresponding author: ${name}`) ?? []),
    ...(reading?.affiliations?.map((name) => `单位 / Affiliation: ${name}`) ?? []),
    ...(reading?.wechatCommentary.map((claim) => `公众号评论 / WeChat commentary: ${claim.text}`) ?? []),
    ...(reading?.vicbotCommentary.map((claim) => `VicBot 点评 / VicBot commentary: ${claim.text}`) ?? []),
    ...(reading?.limitations.map((claim) => `局限 / Limitation: ${claim.text}`) ?? []),
    ...(reading?.gaps.map((gap) => `未说明 / Not stated: ${gap}`) ?? []),
    reading?.keywords?.length ? `关键词 / Keywords: ${reading.keywords.join(", ")}` : "",
    `语言 / Language: ${language}`,
  ].filter(Boolean).join("\n");
  const text = `${head}\n\n${body}`;
  return text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
}

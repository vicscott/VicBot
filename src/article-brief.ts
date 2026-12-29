import { omittedReadingFieldKeys, omittedReadingFieldLabels, readingDeliveryLevel, readingReport, trustedPaperMetadata, type ReadingDeliveryLevel } from "./reading-report";
import { paperAttribution } from "./paper-attribution";
import { contentCoverage } from "./content-coverage";
import { readingImageLabel } from "./reading-images";
import { contentPrimaryLabel } from "./content-plan";
import type { ArticleClaim, ArticleEvidence, ArticleUnderstanding, SavedSource } from "./types";

import { articleLanguage, type ArticleLanguage } from "./article-language";
export { articleLanguage, type ArticleLanguage } from "./article-language";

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
        contentType: "内容类型", summary: "内容摘要", entities: "实体",
        deliveryStatus: "交付状态", partial: "部分解读", summaryOnly: "摘要级解读", unavailable: "未能形成可核实的阅读",
        omitted: "未提供", deliveryLimits: "交付限制", evidenceScope: "证据范围", bibliographicSource: "题录来源",
        savedPaperMetadata: "已保存论文元数据（不是全文证据）",
        partialNotice: "本次只交付已有证据支持的部分内容；缺失字段没有补写。",
        summaryOnlyNotice: "本次仅交付可核实的摘要；未提供详细字段。",
        unavailableNotice: "本次未能形成可核实的阅读，未摘写正文内容。",
        noSummary: "本次没有可核实的摘要。",
        pending: "公众号评论：正文暂不可用，待核实。", noPaper: "不适用（直接提供论文或 PDF 时没有公众号评论）。",
        memory: "记忆", remembered: "已记忆", saving: "记忆保存中", unremembered: "尚未记忆", failed: "记忆失败", disabled: "已保存，已停止用于召回",
        notRequested: "本次未要求长期记忆", saved: "已保存到长期记忆", pendingMemory: "等待保存并验证", review: "记忆建议在收件箱等待确认",
      }
    : {
        title: "Paper title", commentaryTitle: "WeChat article", conclusion: "Conclusion", wechat: "WeChat commentary", vicbot: "VicBot commentary",
        data: "Data", method: "Methods", question: "Research question", findings: "Findings", limitations: "Limitations and gaps",
        authors: "First and corresponding authors", affiliation: "First affiliation", source: "Source", missing: "Not stated in the supplied material.",
        contentType: "Content type", summary: "Summary", entities: "Entities",
        deliveryStatus: "Delivery status", partial: "Partial reading", summaryOnly: "Summary only", unavailable: "No verifiable reading",
        omitted: "Omitted", deliveryLimits: "Delivery limits", evidenceScope: "Evidence scope", bibliographicSource: "Bibliographic source",
        savedPaperMetadata: "Saved paper metadata (not full-text evidence)",
        partialNotice: "This delivery contains only fields supported by the available evidence; missing fields were not filled in.",
        summaryOnlyNotice: "Only an evidence-backed summary was delivered; detailed fields were not provided.",
        unavailableNotice: "No verifiable reading was produced; no source text was paraphrased.",
        noSummary: "No evidence-backed summary is available.",
        pending: "WeChat commentary: the article body is unavailable; pending verification.", noPaper: "Not applicable (a directly supplied paper or PDF has no WeChat commentary).",
        memory: "Memory", remembered: "Remembered", saving: "Saving memory", unremembered: "Not remembered", failed: "Memory failed", disabled: "Saved; excluded from recall",
        notRequested: "Long-term memory was not requested", saved: "Saved to long-term memory", pendingMemory: "Waiting to save and verify", review: "Suggested memory awaiting review in the memory inbox",
      };
}

function clean(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function claimTexts(claims: ArticleClaim[], fallback: string, language: ArticleLanguage = "zh"): string {
  const values = claims.map((claim) => clean(claim.text)).filter(Boolean);
  return values.length ? values.join(language === "zh" ? "；" : "; ") : fallback;
}

/** Claims without a citation are not shown as reading content. */
function citedClaims(claims: ArticleClaim[], evidence: ArticleEvidence[]): ArticleClaim[] {
  const allowed = new Set(evidence.map((item) => item.id));
  return claims.filter((claim) => claim.evidenceIds.length > 0
    && (allowed.size === 0 || claim.evidenceIds.some((id) => allowed.has(id))));
}

function citedIds(ids: string[], evidence: ArticleEvidence[]): boolean {
  if (!ids.length) return false;
  if (!evidence.length) return true;
  const allowed = new Set(evidence.map((item) => item.id));
  return ids.some((id) => allowed.has(id));
}

function sourceUrl(source: SavedSource, paper = trustedPaperMetadata(source)): string {
  return paper?.url ?? (paper?.doi ? `https://doi.org/${paper.doi}` : source.url);
}

const ENTITY_KIND: Record<ArticleLanguage, Record<string, string>> = {
  zh: { person: "人物", organization: "机构", place: "地点", work: "作品", dataset: "数据集", product: "产品", event: "事件", other: "其他" },
  en: { person: "person", organization: "organisation", place: "place", work: "work", dataset: "dataset", product: "product", event: "event", other: "other" },
};

function articleBriefLabels(language: ArticleLanguage, practical: boolean) {
  const base = labels(language);
  if (!practical) return base;
  return language === "zh"
    ? { ...base, conclusion: "要点", method: "步骤与做法", findings: "详细信息", data: "相关信息", question: "主题", limitations: "需要注意" }
    : { ...base, conclusion: "Key points", method: "Steps and practice", findings: "Details", data: "Relevant information", question: "Topic", limitations: "Caveats" };
}

function wechatUrlOf(source: SavedSource): string | null {
  const provenanceUrl = source.articleUrl ?? source.url;
  try {
    return /(?:^|\.)weixin\.qq\.com$/i.test(new URL(provenanceUrl).hostname) ? provenanceUrl : null;
  } catch {
    return null;
  }
}

function memoryValue(text: ReturnType<typeof labels>, status: NonNullable<SavedSource["articleMemory"]>["status"]): string {
  return status === "verified" ? text.remembered
    : status === "failed" ? text.failed
      : status === "disabled" ? text.disabled
        : status === "saved" ? text.saved
          : status === "pending" ? text.pendingMemory
            : status === "review" ? text.review
              : status === "not_requested" ? text.notRequested
                : text.unremembered;
}

function briefMemoryLine(source: SavedSource, text: ReturnType<typeof labels>): string {
  const status = source.articleMemory?.status;
  return `- **${text.memory}**　${status ? memoryValue(text, status) : text.unremembered}`;
}

function summaryCited(understanding: ArticleUnderstanding | null | undefined, evidence: ArticleEvidence[]): string {
  if (!understanding?.summary) return "";
  if (!citedIds(understanding.summaryEvidenceIds ?? [], evidence)) return "";
  return clean(understanding.summary);
}

function articleMetadataRows(
  source: SavedSource,
  understanding: ArticleUnderstanding,
  paper: ReturnType<typeof trustedPaperMetadata>,
  text: ReturnType<typeof labels>,
  language: ArticleLanguage,
  evidenceUrl: string,
): string[] {
  const rows: string[] = [];
  const title = clean(paper?.title);
  if (title) rows.push(`- **${text.title}**　_${title}_ ([${text.source}](${evidenceUrl}))`);
  const publication = [paper?.venue, paper?.year, paper?.volume && (paper.issue ? `${paper.volume}(${paper.issue})` : paper.volume), paper?.pages].filter(Boolean).join(", ");
  if (publication) rows.push(`- **${language === "zh" ? "期刊与年份" : "Publication"}**　${publication}`);
  if (paper?.authors.length) rows.push(`- **${language === "zh" ? "论文作者" : "Paper authors"}**　${paper.authors.join("; ")}`);
  if (rows.length) rows.push(`- **${text.bibliographicSource}**　${text.savedPaperMetadata}`);
  const evidence = source.articleEvidence ?? [];
  const attributed = paperAttribution(understanding, evidence).paper;
  const first = paper?.firstAuthor ?? attributed.firstAuthor;
  const corresponding = paper?.correspondingAuthors?.length
    ? paper.correspondingAuthors
    : attributed.correspondingAuthors;
  const authors = [first && (language === "zh" ? "第一作者 " : "First author ") + first, corresponding.length ? (language === "zh" ? "通讯作者 " : "Corresponding authors ") + corresponding.join("; ") : null].filter(Boolean);
  if (authors.length) rows.push(`- **${text.authors}**　${authors.join(language === "zh" ? "；" : "; ")}`);
  const affiliation = clean(paper?.firstAffiliation)
    || clean(attributed.firstAffiliation);
  if (affiliation) rows.push(`- **${text.affiliation}**　${affiliation}`);
  return rows;
}

function missingFieldLabels(understanding: ArticleUnderstanding, text: ReturnType<typeof labels>, practical: boolean, language: ArticleLanguage, evidence: ArticleEvidence[]): string[] {
  const explicit = omittedReadingFieldLabels(understanding, language);
  if (explicit.length) return explicit;
  const allowed = new Set(evidence.map((item) => item.id));
  const cited = (claims: ArticleClaim[]): boolean => claims.some((claim) => claim.evidenceIds.length > 0
    && (allowed.size === 0 || claim.evidenceIds.some((id) => allowed.has(id))));
  const citedIds = (ids: string[] | undefined): boolean => !!ids?.length && (allowed.size === 0 || ids.some((id) => allowed.has(id)));
  const expected: Array<[string, boolean]> = practical
    ? [[text.summary, !!understanding.summary && citedIds(understanding.summaryEvidenceIds)], [text.conclusion, cited(understanding.conclusions)]]
    : [
        [text.question, !!understanding.researchQuestion && citedIds(understanding.researchQuestionEvidenceIds)],
        [text.conclusion, cited(understanding.conclusions)],
        [text.method, cited(understanding.methods)],
        [text.data, understanding.data.some((item) => item.evidenceIds.length > 0 && (allowed.size === 0 || item.evidenceIds.some((id) => allowed.has(id))))],
        [text.findings, cited(understanding.findings)],
      ];
  return expected.filter(([, present]) => !present).map(([label]) => label);
}

function gradedBriefSourceRows(source: SavedSource, language: ArticleLanguage, text: ReturnType<typeof labels>, wechatUrl: string | null): string[] {
  const rows: string[] = [];
  if (wechatUrl) rows.push(`- **${text.source}**　[${language === "zh" ? "公众号原文" : "WeChat article"}](${wechatUrl})`);
  const link = sourceUrl(source);
  if (link && link !== wechatUrl) rows.push(`- **${language === "zh" ? "资料链接" : "Source link"}**　[${text.source}](${link})`);
  return rows;
}

/** A delivery grade is a rendering contract: show only what the reading actually delivered. */
function gradedArticleBrief(source: SavedSource, language: ArticleLanguage, level: Exclude<ReadingDeliveryLevel, "complete">): string {
  const understanding = source.articleUnderstanding!;
  const evidence = source.articleEvidence ?? [];
  const paper = trustedPaperMetadata(source);
  const social = evidence.some((item) => /^(xhs|x):/.test(item.section));
  const practical = !!understanding.contentPrimary && understanding.contentPrimary !== "paper" && understanding.contentPrimary !== "review";
  const text = articleBriefLabels(language, practical && !social);
  const wechatUrl = wechatUrlOf(source);
  const coverage = contentCoverage(source, language);
  const imageLabel = readingImageLabel(source, language);
  const evidenceUrl = wechatUrl && coverage.level === "source" ? wechatUrl : sourceUrl(source, paper);
  const lines = [`- **${language === "zh" ? "阅读范围" : "Reading coverage"}**　${coverage.label}`];
  if (imageLabel) lines.push(`- **${language === "zh" ? "图片证据" : "Image evidence"}**　${imageLabel}`);
  if (understanding.contentPrimary) {
    const kinds = [understanding.contentPrimary, ...(understanding.contentTags ?? [])].filter(Boolean).map((kind) => contentPrimaryLabel(kind, language));
    lines.push(`- **${text.contentType}**　${kinds.join(" · ")}`);
  }
  const omittedKeys = new Set(omittedReadingFieldKeys(understanding));
  const summary = omittedKeys.has("summary") ? "" : summaryCited(understanding, evidence);
  if (level === "unavailable") {
    lines.push(`- **${text.deliveryStatus}**　${text.unavailableNotice}`);
    lines.push(...articleMetadataRows(source, understanding, paper, text, language, evidenceUrl));
    lines.push(...gradedBriefSourceRows(source, language, text, wechatUrl));
    lines.push(briefMemoryLine(source, text));
    return lines.join("\n");
  }
  if (summary) lines.push(`- **${text.summary}**　${summary} ([${text.source}](${evidenceUrl}))`);
  else if (!social) lines.push(`- **${text.summary}**　${text.noSummary}`);
  if (level === "summary_only") {
    lines.push(`- **${text.deliveryStatus}**　${text.summaryOnly}`);
    const omitted = omittedReadingFieldLabels(understanding, language);
    if (omitted.length) lines.push(`- **${text.omitted}**　${omitted.join(language === "zh" ? "、" : ", ")}`);
    lines.push(`- **${text.evidenceScope}**　${language === "zh" ? `已保存 ${evidence.length} 条摘录。` : `${evidence.length} saved excerpt(s).`}`);
    lines.push(...articleMetadataRows(source, understanding, paper, text, language, evidenceUrl));
    lines.push(...gradedBriefSourceRows(source, language, text, wechatUrl));
    lines.push(briefMemoryLine(source, text));
    return lines.join("\n");
  }

  const attribution = wechatUrl && evidence.length ? paperAttribution(understanding, evidence) : null;
  const split = attribution && (paper || attribution.paper.status !== "unavailable") ? attribution : null;
  const primary = split?.paper ?? understanding;
  const addReading = (reading: ArticleUnderstanding, url: string, prefix = "") => {
    const link = url ? ` ([${text.source}](${url}))` : "";
    const field = (label: string, value: string) => { if (value) lines.push(`- **${label}**　${prefix}${value}${link}`); };
    const conclusions = omittedKeys.has("conclusions") ? [] : citedClaims(reading.conclusions, evidence);
    const findings = omittedKeys.has("findings") ? [] : citedClaims(reading.findings, evidence);
    const methods = omittedKeys.has("methods") ? [] : citedClaims(reading.methods, evidence);
    const limitations = omittedKeys.has("limitations") ? [] : citedClaims(reading.limitations, evidence);
    const data = omittedKeys.has("data") ? [] : reading.data.filter((item) => item.evidenceIds.length > 0
      && (evidence.length === 0 || item.evidenceIds.some((id) => evidence.some((row) => row.id === id))));
    field(text.conclusion, claimTexts(conclusions, "", language));
    if (!omittedKeys.has("researchQuestion") && reading.researchQuestion && citedIds(reading.researchQuestionEvidenceIds, evidence)) field(text.question, clean(reading.researchQuestion));
    field(text.data, data.map((item) => [item.name, item.sample, item.source, item.variables.join(", "), item.availability].map(clean).filter(Boolean).join(" · ")).filter(Boolean).join(language === "zh" ? "；" : "; "));
    field(text.method, claimTexts(methods, "", language));
    field(text.findings, claimTexts(findings, "", language));
    field(text.limitations, claimTexts(limitations, "", language));
  };
  const paperEvidenceUrl = paper ? sourceUrl(source, paper) : "";
  if (!split || primary.status !== "unavailable") addReading(primary, split ? paperEvidenceUrl : evidenceUrl, split ? (language === "zh" ? "论文原文 · " : "Paper · ") : "");
  if (split) addReading(split.shared, wechatUrl!, language === "zh" ? "公众号转述或混合引用 · " : "Shared or mixed sources · ");
  const wechatCommentary = omittedKeys.has("wechatCommentary") ? [] : citedClaims(understanding.wechatCommentary ?? [], evidence);
  if (wechatUrl && source.articleMetadata?.source !== "forwarded_card" && wechatCommentary.length) {
    lines.push(`- **${text.wechat}**　${claimTexts(wechatCommentary, "", language)} ([${text.source}](${wechatUrl}))`);
  }
  const vicbot = omittedKeys.has("vicbotCommentary") ? [] : citedClaims(understanding.vicbotCommentary ?? [], evidence);
  if (vicbot.length) lines.push(`- **${text.vicbot}**　${claimTexts(vicbot, "", language)}`);
  const entities = omittedKeys.has("entities") ? [] : (understanding.entities ?? []).filter((entity) => entity.evidenceIds.length > 0 && (evidence.length === 0 || entity.evidenceIds.some((id) => evidence.some((row) => row.id === id))));
  if (entities.length) lines.push(`- **${text.entities}**　${entities.slice(0, 12).map((entity) => `${clean(entity.name)}（${ENTITY_KIND[language][entity.kind] ?? ENTITY_KIND[language].other}）`).join(language === "zh" ? "；" : "; ")}`);
  const gaps = omittedKeys.has("gaps") ? [] : (understanding.gaps ?? []).filter(Boolean);
  if (gaps.length) lines.push(`- **${text.limitations}**　${[...new Set(gaps)].join(language === "zh" ? "；" : "; ")}`);
  const missing = missingFieldLabels(understanding, text, practical, language, evidence);
  lines.push(`- **${text.deliveryStatus}**　${text.partial}`);
  if (missing.length) lines.push(`- **${text.omitted}**　${missing.join(language === "zh" ? "、" : ", ")}。${text.partialNotice}`);
  else lines.push(`- **${text.deliveryLimits}**　${text.partialNotice}`);
  lines.push(...articleMetadataRows(source, understanding, paper, text, language, evidenceUrl));
  lines.push(...gradedBriefSourceRows(source, language, text, wechatUrl));
  if (source.articleRecovery?.status === "candidates") {
    lines.push(language === "zh" ? "- **待确认论文**　以下候选尚未核实，未作为原文引用。" : "- **Possible papers**　Unconfirmed candidates, excluded from paper evidence.");
    for (const item of source.articleRecovery.candidates.slice(0, 3)) lines.push("  - " + [clean(item.title), item.year, item.doi].filter(Boolean).join(" · "));
  }
  lines.push(briefMemoryLine(source, text));
  return lines.join("\n");
}

function legacyArticleBrief(source: SavedSource, language: ArticleLanguage): string {
  const text = articleBriefLabels(language, false);
  const paper = trustedPaperMetadata(source);
  const understanding = source.articleUnderstanding;
  const evidence = source.articleEvidence ?? [];
  const social = evidence.some(e => /^(xhs|x):/.test(e.section));
  if (social && understanding?.summary) {
    const label = readingImageLabel(source, language);
    const summary = summaryCited(understanding, evidence);
    const points = [...understanding.findings, ...understanding.conclusions, ...understanding.methods]
      .filter(item => !summary.includes(item.text))
      .filter(item => citedClaims([item], evidence).length > 0)
      .map(item => "- " + item.text);
    return [summary, ...points, ...understanding.gaps, label, "[" + (language === "zh" ? "原消息" : "Original post") + "](" + source.url + ")"].filter(Boolean).join("\n\n");
  }
  const practical = !!understanding?.contentPrimary && understanding.contentPrimary !== "paper" && understanding.contentPrimary !== "review";
  const briefText = articleBriefLabels(language, practical);
  const wechatUrl = wechatUrlOf(source);
  const coverage = contentCoverage(source, language);
  const lines = [`- **${language === "zh" ? "阅读范围" : "Reading coverage"}**　${coverage.label}`];
  const imageLabel = readingImageLabel(source, language);
  if (imageLabel) lines.push(`- **${language === "zh" ? "图片证据" : "Image evidence"}**　${imageLabel}`);
  const evidenceUrl = wechatUrl && coverage.level === "source" ? wechatUrl : sourceUrl(source, paper);
  if (understanding?.contentPrimary) {
    const kinds = [understanding.contentPrimary, ...(understanding.contentTags ?? [])].filter(Boolean).map((kind) => contentPrimaryLabel(kind, language));
    lines.push(`- **${briefText.contentType}**　${kinds.join(" · ")}`);
  }
  const summary = summaryCited(understanding, evidence);
  if (summary) lines.push(`- **${briefText.summary}**　${summary} ([${briefText.source}](${evidenceUrl}))`);
  const title = clean(paper?.title);
  const articleTitle = clean(source.articleMetadata?.title ?? (!paper ? source.title : null));
  const hasWechatCommentary = !!wechatUrl && source.articleMetadata?.source !== "forwarded_card" && evidence.length > 0;
  if (!wechatUrl || paper) lines.push(`- **${briefText.title}**　${title ? `_${title}_` : briefText.missing}${sourceUrl(source, paper) ? ` ([${briefText.source}](${sourceUrl(source, paper)}))` : ""}`);
  const publication = [paper?.venue, paper?.year, paper?.volume && (paper.issue ? `${paper.volume}(${paper.issue})` : paper.volume), paper?.pages].filter(Boolean).join(", ");
  if (publication) lines.push(`- **${language === "zh" ? "期刊与年份" : "Publication"}**　${publication}`);
  if (paper?.authors.length) lines.push(`- **${language === "zh" ? "论文作者" : "Paper authors"}**　${paper.authors.join("; ")}`);
  if (paper && (title || publication || paper.authors.length)) lines.push(`- **${briefText.bibliographicSource}**　${briefText.savedPaperMetadata}`);
  if (articleTitle && wechatUrl) lines.push(`- **${briefText.commentaryTitle}**　${articleTitle} ([${briefText.source}](${wechatUrl}))`);
  const byline = [source.articleMetadata?.accountName, source.articleMetadata?.author, source.articleMetadata?.publishedAt?.slice(0, 10)].filter(Boolean);
  if (wechatUrl && byline.length) lines.push(`- **${language === "zh" ? "公众号署名与日期" : "WeChat byline and date"}**　${byline.join(" · ")}`);
  if (!understanding) {
    lines.push(`- **${briefText.conclusion}**　${briefText.pending}`);
  } else {
    const split = wechatUrl && paper ? paperAttribution(understanding, evidence) : null;
    const primary = split?.paper ?? understanding;
    const addReading = (reading: ArticleUnderstanding, url: string, prefix = "") => {
      const link = url ? ` ([${briefText.source}](${url}))` : "";
      const field = (label: string, value: string) => { if (value) lines.push(`- **${label}**　${prefix}${value}${link}`); };
      field(briefText.conclusion, claimTexts(citedClaims(reading.conclusions, evidence), prefix ? "" : briefText.missing, language));
      if (reading.researchQuestion && citedIds(reading.researchQuestionEvidenceIds, evidence)) field(briefText.question, clean(reading.researchQuestion));
      const data = reading.data.filter((item) => item.evidenceIds.length > 0 && (evidence.length === 0 || item.evidenceIds.some((id) => evidence.some((row) => row.id === id))));
      field(briefText.data, data.map(item => [item.name, item.sample, item.source, item.variables.join(", "), item.availability].map(clean).filter(Boolean).join(" · ")).filter(Boolean).join(language === "zh" ? "；" : "; "));
      field(briefText.method, claimTexts(citedClaims(reading.methods, evidence), "", language));
      field(briefText.findings, claimTexts(citedClaims(reading.findings, evidence), "", language));
      field(briefText.limitations, claimTexts(citedClaims(reading.limitations, evidence), "", language));
    };
    if (!split || primary.status !== "unavailable") addReading(primary, evidenceUrl, split ? (language === "zh" ? "论文原文 · " : "Paper · ") : "");
    if (split) addReading(split.shared, wechatUrl!, language === "zh" ? "公众号转述或混合引用 · " : "Shared or mixed sources · ");
    const wechatCommentary = citedClaims(understanding.wechatCommentary ?? [], evidence);
    if (wechatUrl && hasWechatCommentary && wechatCommentary.length) lines.push(`- **${briefText.wechat}**　${claimTexts(wechatCommentary, briefText.missing, language)} ([${briefText.source}](${wechatUrl}))`);
    const vicbot = citedClaims(understanding.vicbotCommentary ?? [], evidence);
    if (vicbot.length) lines.push(`- **${briefText.vicbot}**　${claimTexts(vicbot, briefText.missing, language)}`);
    const entities = (understanding.entities ?? []).filter((entity) => entity.evidenceIds.length > 0 && (evidence.length === 0 || entity.evidenceIds.some((id) => evidence.some((row) => row.id === id))));
    if (entities.length) lines.push(`- **${briefText.entities}**　${entities.slice(0, 12).map((entity) => `${clean(entity.name)}（${ENTITY_KIND[language][entity.kind] ?? ENTITY_KIND[language].other}）`).join(language === "zh" ? "；" : "; ")}`);
    const authorCited = citedIds(primary.authorEvidenceIds ?? [], evidence);
    const corresponding = primary.correspondingAuthors?.length ? primary.correspondingAuthors : (paper?.correspondingAuthors ?? []);
    const first = paper?.firstAuthor ?? (authorCited ? primary.firstAuthor : null);
    const authors = [first && (language === "zh" ? "第一作者 " : "First author ") + first, corresponding.length ? (language === "zh" ? "通讯作者 " : "Corresponding authors ") + corresponding.join("; ") : null].filter(Boolean);
    if (!wechatUrl || paper || authors.length) lines.push(`- **${briefText.authors}**　${authors.length ? authors.join(language === "zh" ? "；" : "; ") : briefText.missing}${sourceUrl(source, paper) ? ` ([${briefText.source}](${sourceUrl(source, paper)}))` : ""}`);
    const affiliation = clean(paper?.firstAffiliation) || (authorCited ? clean(primary.firstAffiliation) : "");
    if (!wechatUrl || paper || affiliation) lines.push(`- **${briefText.affiliation}**　${affiliation || briefText.missing}${sourceUrl(source, paper) ? ` ([${briefText.source}](${sourceUrl(source, paper)}))` : ""}`);
    const gaps = (understanding.gaps ?? []).filter(Boolean);
    if (gaps.length) lines.push(`- **${briefText.limitations}**　${[...new Set(gaps)].join(language === "zh" ? "；" : "; ")}`);
  }
  const recovery = source.articleRecovery;
  if (recovery?.status === "candidates") {
    lines.push(language === "zh" ? "- **待确认论文**　以下候选尚未核实，未作为原文引用。" : "- **Possible papers**　Unconfirmed candidates, excluded from paper evidence.");
    for (const item of recovery.candidates.slice(0, 3)) lines.push("  - " + [clean(item.title), item.year, item.doi].filter(Boolean).join(" · "));
  } else if (recovery?.status === "not_found" && !paper) {
    lines.push(language === "zh" ? "- **论文检索**　暂未找到可确认的原论文。" : "- **Paper search**　No confirmed match yet.");
  }
  lines.push(briefMemoryLine(source, briefText));
  return lines.join("\n");
}

export function renderArticleBrief(source: SavedSource, language: ArticleLanguage = articleLanguage(source.title ?? source.url)): string {
  const understanding = source.articleUnderstanding;
  if (understanding?.reportStyle === "guided") return readingReport(source, false, language);
  const level = readingDeliveryLevel(understanding);
  if (level && level !== "complete") return gradedArticleBrief(source, language, level);
  return legacyArticleBrief(source, language);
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
    ...(source.articlePaper?.authors ?? []),
    source.articlePaper?.year?.toString() ?? "",
    source.articlePaper?.venue ?? "",
    ...(source.articlePaper?.correspondingAuthors ?? []),
    ...(source.articlePaper?.affiliations ?? []),
    source.articlePaper?.firstAuthor ?? "",
    source.articlePaper?.firstAffiliation ?? "",
    ...(source.articleEvidence ?? []).map((item) => item.text),
    ...(source.articlePaper?.authors ?? []),
    ...(source.articlePaper?.affiliations ?? []),
    reading?.researchQuestion ?? "",
    ...[...(reading?.conclusions ?? []), ...(reading?.methods ?? []), ...(reading?.findings ?? []), ...(reading?.limitations ?? []), ...(reading?.wechatCommentary ?? []), ...(reading?.vicbotCommentary ?? [])].map((claim) => claim.text),
    ...(reading?.data?.flatMap((item) => [item.name ?? "", item.sample ?? "", item.source ?? "", ...(item.variables ?? [])]) ?? []),
    ...(reading?.keywords ?? []),
    reading?.contentPrimary ?? "",
    ...(reading?.contentTags ?? []),
    reading?.summary ?? "",
    ...(reading?.entities ?? []).map((entity) => entity.name),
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
    source.articleUrl?.includes("mp.weixin.qq.com/") || source.url.includes("mp.weixin.qq.com/") ? "公众号资料与摘录，可能含转述，非用户观点。Shared commentary and excerpts, not the user's views." : "",
    reading?.contentPrimary ? `内容类型 / Content type: ${[reading.contentPrimary, ...(reading.contentTags ?? [])].map((kind) => contentPrimaryLabel(kind, language)).join(" · ")}` : "",
    reading?.summary ? `内容摘要 / Summary: ${reading.summary}` : "",
    ...(reading?.entities?.map((entity) => `实体 / Entity: ${entity.name}（${ENTITY_KIND[language][entity.kind] ?? ENTITY_KIND[language].other}）`) ?? []),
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

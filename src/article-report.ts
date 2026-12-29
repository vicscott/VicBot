import { contentPrimaryLabel } from "./content-plan";
import type { ArticleDetail, ArticleUnderstanding, SavedSource } from "./types";

export function articleReportLines(source: SavedSource): string[] {
  const metadata = source.articleMetadata;
  const lines: string[] = [];
  if (metadata?.accountName) lines.push(`公众号：${metadata.accountName}${metadata.accountAlias ? ` (${metadata.accountAlias})` : ""}`);
  if (metadata?.author) lines.push(`作者：${metadata.author}`);
  if (metadata?.publishedAt) lines.push(`发布：${metadata.publishedAt}`);
  if (source.articlePaper?.doi) lines.push(`DOI：${source.articlePaper.doi}`);
  if (source.articlePaper?.pmid) lines.push(`PMID：${source.articlePaper.pmid}`);
  if (source.articlePaper?.arxiv) lines.push(`arXiv：${source.articlePaper.arxiv}`);
  if (source.articleRecovery && source.articleRecovery.status !== "unneeded") {
    lines.push(`论文检索：${source.articleRecovery.status}`);
    if (source.articleRecovery.candidates.length) lines.push(...source.articleRecovery.candidates.slice(0, 2).map((candidate) => `候选：${candidate.title} — ${candidate.url}`));
  }
  if (source.understandingTaskId) lines.push(`内容理解任务：#${source.understandingTaskId}`);
  else if (source.articleEvidence?.length) lines.push("已保存文章证据；内容理解尚未启动。");
  return lines;
}

export function articleDetailReportLines(detail: ArticleDetail): string[] {
  const lines: string[] = [];
  if (detail.metadata?.description) lines.push(`摘要：${detail.metadata.description}`);
  const understanding = detail.understanding;
  if (understanding) lines.push(...understandingReportLines(understanding));
  if (detail.content) lines.push("", "正文：", detail.content);
  return lines;
}

export function understandingReportLines(understanding: ArticleUnderstanding): string[] {
  const lines = [`理解状态：${understanding.status}`];
  if (understanding.contentPrimary) {
    lines.push(`内容类型：${[understanding.contentPrimary, ...(understanding.contentTags ?? [])].map((kind) => contentPrimaryLabel(kind, "zh")).join(" · ")}`);
  }
  if (understanding.summary) lines.push(`内容摘要：${understanding.summary}`);
  if (understanding.entities?.length) {
    lines.push("实体：" + understanding.entities.slice(0, 12).map((entity) => `${entity.name}（${entity.kind}）`).join("；"));
  }
  if (understanding.researchQuestion) lines.push(`研究问题：${understanding.researchQuestion}`);
  const claims = (title: string, values: ArticleUnderstanding["conclusions"]): void => {
    if (!values.length) return;
    lines.push("", title);
    lines.push(...values.map((claim) => `- ${claim.text} [${claim.evidenceIds.join(", ")}]`));
  };
  claims("结论", understanding.conclusions);
  claims("方法", understanding.methods);
  claims("发现", understanding.findings);
  claims("局限", understanding.limitations);
  if (understanding.data.length) {
    lines.push("", "数据");
    for (const data of understanding.data) {
      const details = [data.name, data.source, data.sample, data.variables.join(", "), data.availability].filter(Boolean).join(" · ");
      lines.push(`- ${details} [${data.evidenceIds.join(", ")}]`);
    }
  }
  if (understanding.gaps.length) lines.push("", "未说明的信息", ...understanding.gaps.map((gap) => `- ${gap}`));
  return lines;
}

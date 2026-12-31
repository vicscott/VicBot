import { sourcePoints } from "./source-points";
import { contentPreview } from "./content-preview";
import { planContent, type ContentPlan } from "./content-plan";
import { citedStudy, explicitArxiv } from "./reading-paper";
import { paperClues } from "./paper-identity";
import { isWechatArticleUrl } from "./wechat-identity";
import type { ArticleRecord } from "./types";

/** Source-only extractive summary. Never use publisher excerpts from an earlier deep reading. */
export function quickReading(record: ArticleRecord, citationRecord?: ArticleRecord, semanticPlan?: ContentPlan, language: 'zh' | 'en' = 'zh') {
  const zh = language === 'zh';
  const evidence = record.evidence.filter(item => isWechatArticleUrl(item.sourceUrl) && !/^paper:/i.test(item.section));
  if (!evidence.length) throw new Error("没有可读取的公众号正文，请补充正文或重新发送链接。");
  const shared = { ...record, evidence, paper: null };
  const citations = citationRecord ?? shared;
  const study = citedStudy(citations);
  const plan = semanticPlan ?? planContent(shared);
  const clues = paperClues(citations);
  const title = study?.title || clues.titles[0];
  const explicit = study || title || explicitArxiv(citations).length || clues.dois.length || citations.paper?.pmid || citations.evidence.some(e => /(?:\bPMID\s*[:：]?\s*|pubmed\.ncbi\.nlm\.nih\.gov\/)\d{5,10}\b/i.test(e.text));
  const search = plan.searchPaper || (!!explicit && ["news", "general", "paper"].includes(plan.primary));
  // The semantic classification is not overridden by a title word list. An explicit cited study can
  // still make this a paper reading; otherwise the stored label is the truth.
  const primary = study && search ? "paper" : plan.primary;
  const body = evidence.map(e => e.text).join("\n").split(/(?:^|\n)\s*(?:参考资料|参考文献|references?\b|\[1\])/i)[0]!;
  const preview = contentPreview({ ...shared, evidence: [{...evidence[0]!, text: body}] }, primary, language);
  const lines = (preview?.split("\n").slice(1) ?? []).map(line => line.replace(/^-\s*/, "").replace(/^[^：]{1,14}：/, "").replace(/\s+([，。？！])/g, "$1").trim())
    .filter(line => line && !/^\[\d+\]|^参考(?:文献|资料)/.test(line));
  const practical = !search && ["general", "tutorial", "resources"].includes(primary) ? sourcePoints({articleEvidence:evidence}, "", 3) : [];
  const points = practical.length >= 2 ? practical : lines.slice(0, 3);
  if (!points.length) points.push(evidence[0]!.text.slice(0, 150));
  if (search) {
    const sentences = body.split(/(?<=[。！？])|\n/u).map(s => s.trim());
    const finding = sentences.find(s => /研究(?:团队|人员|者)?(?:发现|表明|显示)|研究结果显示|结果表明/.test(s) && !/新闻|报道|宣传/.test(s) && s.length >= 16 && s.length <= 105);
    if (finding) points[0] = finding;
    const number = sentences.find(s => /\d+(?:\.\d+)?\s*[%％]/.test(s) && s.length >= 18 && s.length <= 120);
    const caveat = sentences.find(s => /尚未|仍需|未能|无法排除|不能证明|局限性/.test(s) && s.length >= 16 && s.length <= 105);
    if (number && !points.some(p => p.includes(number))) points.splice(1, 1, number);
    if (caveat && !points.some(p => p.includes(caveat))) points.splice(2, 1, caveat);
  }
  const source = [...new Set([record.metadata.accountName, record.metadata.author].filter(Boolean))].join(" · ");
  const header = [zh ? '公众号速览' : 'WeChat article overview', source.slice(0, 28), record.metadata.publishedAt?.slice(0, 10)].filter(Boolean).join(' · ');
  const citation = title && search ? [zh ? '文中论文' : 'Study cited in the article', title.slice(0, 180), study && `${study.author} ${zh ? '等' : 'et al.'} · ${study.venue} · ${study.year}${/rxiv/i.test(study.venue) ? (zh ? '（预印本）' : ' (preprint)') : ''}`].filter(Boolean).join('\n') : '';
  const bullets: string[] = [];
  const seen = new Set<string>();
  for (const point of new Set(points)) {
    const clean = point.replace(/\s+([，。？！])/gu, "$1").replace(/([，。？！])\s+/gu, "$1").replace(/\s+/gu, " ");
    const line = "• " + (clean.length > 100 ? clean.slice(0, 99) + "…" : clean);
    if (seen.has(line)) continue;
    seen.add(line);
    if (bullets.length && Buffer.byteLength([header, ...bullets, line, citation].join("\n\n")) > 1260) break;
    bullets.push(line);
  }
  return { summary: [header, bullets.join("\n"), citation].filter(Boolean).join("\n\n"), primary, search, title, study };
}

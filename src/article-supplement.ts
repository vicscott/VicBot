import { makeArticleEvidence, mergeArticleEvidence } from "./article-store";
import { recordFromSource } from "./article-understanding";
import { quickReading } from "./reading-quick";
import { normalizeDoi } from "./lookup";
import type { SavedSource, StoredAttachment } from "./types";
import { isWechatArticleUrl } from "./wechat-article";

const key = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Only an explicit request in the original conversation may upgrade its source. */
export function asksToSupplement(text: string): boolean {
  return /^(?:请)?(?:用(?:这份|这个|附件中的?)?\s*(?:PDF|论文原文)\s*(?:更新|补全|补充)(?:这篇文章|之前的报告|报告|解读)?|补充(?:论文)?原文|补充\s*PDF|update (?:the )?(?:reading|report) with (?:this |the )?PDF)[。.!！]?$/iu.test(text.trim());
}

export function supplementalEvidence(source: SavedSource, file: StoredAttachment) {
  if (file.mime !== "application/pdf" || file.status !== "ready" || !file.text.trim()) throw new Error("请提供可提取正文的 PDF。");
  if (!isWechatArticleUrl(source.articleUrl ?? source.url) || !source.articleEvidence?.length) throw new Error("请在已有公众号正文的阅读会话中补充原文。");
  const paper = source.articlePaper;
  const doi = normalizeDoi(paper?.doi ?? source.doi);
  const title = key(paper?.title || quickReading(recordFromSource(source)).title || "");
  const lead = file.text.slice(0, 3500).split(/(?:^|\n)\s*(?:references|参考文献)\s*$/im)[0]!;
  const first = normalizeDoi(lead.match(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/i)?.[0]);
  const titleMatch = title.length >= 16 && key(lead).includes(title);
  if ((doi && first && first !== doi) || (title.length >= 16 ? !titleMatch : !(doi && first === doi)) || source.articleRecovery?.status === "candidates") {
    throw new Error("无法确认附件与当前论文一致，原报告已保留。请核对论文题名和 DOI。");
  }
  const url = doi || (titleMatch && first) ? `https://doi.org/${doi || first}` : paper?.url;
  if (!url || isWechatArticleUrl(url)) throw new Error("没有可核实的原论文链接，原报告已保留。");
  const sections = makeArticleEvidence([{ section: "paper", text: file.text }], url);
  if (!sections.length) throw new Error("PDF 未提取到足够的正文，原报告已保留。");
  const shared = source.articleEvidence.filter(e => isWechatArticleUrl(e.sourceUrl)).map(e => ({ ...e, section: e.section.replace(/^wechat:/, "") }));
  if (!shared.length) throw new Error("未找到公众号正文证据。");
  return mergeArticleEvidence(shared, sections.map(e => ({ ...e, section: `attachment-${file.id}:${e.section}` })));
}

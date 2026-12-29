import type { CitationView, SourceRef, SourcesView } from "../../../src/types";
import { sanitizeDeliveredText } from "../../../src/answer/presentation";
import { api, download } from "../../core/connection";
import { h, toast, tr, when } from "../../core/dom";
import type { Panel } from "../../core/feature";
import { action, group, line, lines, loaded, outside, save } from "../../core/kit";
import { data } from "../../core/store";
import { inline } from "../../markdown";
import { toTask } from "./links";
import { canWrite, evidenceFile, formats, taskPath } from "./operations";
import "./review.css";

function sourceRow(s: SourceRef, taskId: string) {
  const origin = s.cited ? "cited" : s.reported ? "reported" : "observed";
  const add = action("small", tr("存入文献库", "Save to library"), async () => {
    const { created } = await api<{ created: boolean }>("/v1/library", { body: {
      url: s.url, title: s.title ?? undefined, taskId: s.taskIds[0] ?? taskId, origin,
      originDetail: [...s.reportedBy, ...s.tools].join(" · ").slice(0, 290) || undefined,
    } });
    toast(created ? tr("已存入文献库。", "Source saved.") : tr("已合并到已有文献。", "Merged with the saved source."));
  });
  const facts = [s.host, s.cited && tr('已引用','Cited'), s.reported && tr('待核实','Unverified'), s.consulted && tr('检索时提及','Mentioned in search'), when(s.lastSeen)].filter(Boolean);
  const label = sanitizeDeliveredText(s.title || s.url) || s.url;
  return line(s.partial ? label : outside(s.url, label),
    h("span", "", facts.join(" · "), s.partial && tr(" · 链接不完整", " · Incomplete URL"), s.excerpt && h("span", "source-excerpt md", inline(sanitizeDeliveredText(s.excerpt), toTask))),
    !s.partial && canWrite(data.meta?.you.scope) && add);
}

function claims(view: CitationView) {
  const score = view.total ? `${view.cited}/${view.total} · ${Math.round(view.coverage * 100)}%` : "—";
  return group(tr(`引用覆盖率 ${score}`, `Citation coverage ${score}`),
    tr("覆盖率 = 有引用的陈述 / 计入的陈述。它只说明同一句里有链接或编号，不证明来源打开过或支持结论。", "Coverage is cited claims divided by counted claims. It records a link or marker in the same sentence, not that the page was opened or supports the claim."),
    h("p", "hint", tr("这里不联网核验：VicBot 没有打开这些链接；retrieval 检查只另行报告能否打开，不报告是否支持。覆盖率本身不是通过门槛，只有任务设置了引用检查时才按阈值判定。", "Nothing is fetched here: VicBot did not open these links. A retrieval check may separately report reachability, never support. Coverage alone is not a pass threshold; it is judged only when the task sets a citation check.")),
    !!view.exempt && h("p", "hint", tr(`${view.exempt} 条“没有变化”的陈述未计入。`, view.exempt === 1 ? "1 no-change statement is not counted." : `${view.exempt} no-change statements are not counted.`)),
    !view.answerPresent && h("p", "hint", tr("还没有回答。", "No answer yet.")),
    view.answerPresent && !view.claims.length && h("p", "hint", tr("没有可检查的陈述。", "No claims to check.")),
    view.answerPresent && view.claims.length > 0 && view.total === 0 && h("p", "hint", tr("所有陈述都未计入覆盖率。", "Every claim is excluded from coverage.")),
    !!view.unresolved && h("p", "review-warning", tr(`${view.unresolved} 个标记找不到对应来源。`, view.unresolved === 1 ? "1 unresolved reference." : `${view.unresolved} unresolved references.`)),
    view.truncated && h("p", "hint", tr("仅检查了部分陈述。", "Only part of the answer was checked.")),
    lines(...view.claims.map((claim) => {
      const label = claim.noChange ? tr("免计", "Exempt") : claim.cited ? tr("有引用", "Cited") : tr("缺少引用", "Uncited");
      return line(h("span", "claim-text md", inline(sanitizeDeliveredText(claim.text), toTask)), h("span", "claim-links", h("span", !claim.cited && !claim.noChange ? "review-warning" : "", label),
        ...claim.sources.map((url) => outside(url, url)), ...claim.markers.filter((m) => !m.url).map((m) => h("code", "", m.marker))));
    })));
}

export const evidence: Panel = {
  id: "evidence", icon: "record", title: () => tr("证据", "Evidence"), worlds: ["task"],
  mount(host, context) {
    const id = context.conversation.taskId!;
    const base = taskPath(id);
    const sources = h("div"), citations = h("div");
    const a = loaded(citations, () => api<CitationView>(`${base}/citations`), claims);
    const b = loaded(sources, () => api<SourcesView>(`${base}/sources`), (view) => group(
      tr(`来源 · ${view.sources.length}`, `Sources · ${view.sources.length}`),
      tr('“已引用”表示答案列出了这个来源。“待核实”表示还未独立检查内容。检索时提及的链接可能没有打开过。','Cited sources appear in the answer. Unverified sources still need an independent check. Links mentioned during search may never have been opened.'),
      (view.truncated || view.tasksTruncated || !view.sources.length) && h("p", "hint", view.truncated || view.tasksTruncated ? tr("这里只列出部分来源。", "This list is partial.") : tr("尚未记录来源。", "No sources recorded.")),
      lines(...view.sources.map((s) => sourceRow(s, id)))));
    const links = (Object.keys(formats) as (keyof typeof formats)[]).map((format) => action("small", formats[format], async () => {
      const file = evidenceFile(id, format);
      save(file.name, await download(file.path));
    }, "download"));
    host.append(h("div", "task-review", h("div", "bar", h("h2", "", tr("整个任务的证据", "Evidence for the whole task")),
      action("small", tr("刷新", "Refresh"), () => Promise.all([a.reload(), b.reload()]), "retry")),
      group(tr("导出", "Export"), tr("BibTeX 和 RIS 只包含完整链接。", "BibTeX and RIS include only complete URLs."), h("div", "review-actions", ...links)), citations, sources));
    return { destroy() { a.destroy(); b.destroy(); } };
  },
};

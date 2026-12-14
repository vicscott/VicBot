import type { RetrievalHit } from "../knowledge/retrieve";

/**
 * An L2 answer: what the record says, with the places it says it.
 *
 * This is the one answer that must not be a paraphrase. A knowledge question with no recent round to
 * recall is answered from the wiki, the archive, the saved sources and the concepts a person
 * confirmed — and every line carries the identifier a reader can open. If the record does not contain
 * it, there is no L2 answer at all: the question becomes work, not a plausible sentence.
 */

const LABEL: Record<RetrievalHit["kind"], { zh: string; en: string }> = {
  wiki: { zh: "整理结论", en: "Our notes" },
  note: { zh: "你的笔记", en: "Your note" },
  concept: { zh: "已确认概念", en: "Confirmed term" },
  source: { zh: "资料来源", en: "Source" },
  message: { zh: "当时的原话", en: "What was said" },
};

function firstLine(text: string, max = 220): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function renderRetrievalAnswer(hits: RetrievalHit[], language: "zh" | "en"): string {
  const top = hits.slice(0, 3);
  if (!top.length) return "";
  const head =
    language === "zh"
      ? `记录里有这些，不是我凭印象说的：`
      : `Here is what the record says, with where it says it:`;
  const lines = top.map((hit, index) => {
    const label = LABEL[hit.kind][language];
    const when = hit.at ? new Date(hit.at).toISOString().slice(0, 10) : "";
    const state = hit.state === "partial" ? (language === "zh" ? "（来源部分撤回）" : " (some evidence withdrawn)") : "";
    return `${index + 1}. ${label}：${hit.title}${state}\n   ${firstLine(hit.snippet)}`;
  });
  const refs = top.map((hit) => hit.ref).filter(Boolean);
  const tail =
    language === "zh"
      ? `\n\n来源：${refs.join("、")}\n要展开某一条，或者让我据此做下一步，告诉我编号。`
      : `\n\nSources: ${refs.join(", ")}\nTell me a number to open one, or what to do next with it.`;
  return `${head}\n\n${lines.join("\n")}${tail}`;
}

import type { SavedSource } from "../types";
import { libraryCard } from "../library-card";
import { db } from "../store";
import type { AnswerLanguage, AnswerRead } from "./types";

/** Recommendations explain the evidence still available for a second look.
 * A request for suggestions does not itself establish that an item was read. */
export function rereadPriority(source: SavedSource): number {
  if (source.articleMemory?.status === "disabled") return 0;
  const reading = source.articleUnderstanding;
  const notes = source.note.trim() ? 4 : 0;
  const results = reading?.findings?.length || reading?.conclusions?.length ? 2 : 0;
  const evidence = source.articleEvidence?.some(e => e.text.trim()) ? 1 : 0;
  return notes + results + evidence;
}

export function renderReread(read: AnswerRead, language: AnswerLanguage): string {
  const zh = language === "zh";
  const rows = read.items.flatMap(item => {
    const id = item.activities.find(a => a.sourceId)?.sourceId;
    const source = id && db().savedSource(id);
    if (!source || !rereadPriority(source)) return [];
    const card = libraryCard(source, language);
    const reason = source.note.trim() ? (zh ? "有保存的笔记，可对照原文回顾" : "A saved note gives you a starting point for review")
      : source.articleUnderstanding?.findings?.length || source.articleUnderstanding?.conclusions?.length
        ? (zh ? "已有研究发现可供复核" : "Recorded findings are available to check")
        : (zh ? "保留了原文摘录，方便核对细节" : "Saved excerpts let you revisit the details");
    return [[`${item.title} (${zh ? "资料库" : "library"} ${id})`, card.summary, reason].filter(Boolean).join("\n")];
  });
  if (!rows.length) return zh ? "现有收藏中没有足够的笔记或原文依据来推荐重读。" : "I found too little saved evidence to recommend a second look.";
  return [zh ? "根据收藏中的笔记和原文证据，建议回顾以下资料。无法仅凭收藏确认你已读过。" : "These saved items are worth revisiting based on their notes or evidence. Saving alone does not confirm reading.",
    ...rows.map((row, index) => `${index + 1}. ${row}`)].join("\n\n");
}

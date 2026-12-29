/**
 * The list or table a delivered chat answer put on screen.
 *
 * A personal answer records its positions in a snapshot, but a chat answer has no snapshot: the
 * visible numbered lines or table rows are the only record of what a follow-up can address. This
 * module reads that bounded display form, so "the second one" is checked against what was actually
 * shown instead of being answered with "the previous results are unavailable".
 *
 * It is deliberately a display reader, not a question parser. It recognises numbered lines, bullet
 * lines and Markdown table rows because those are the shapes a delivered answer uses to give each
 * item a visible position. Prose without positions is not a list and stays with the conversation.
 */

export interface DisplayedListItem {
  /** The 1-based position the answer displayed. */
  position: number;
  /** The row as shown, clipped for a caller's bound. */
  label: string;
}

export interface DisplayedList {
  kind: "numbered" | "bullet" | "table";
  count: number;
  items: DisplayedListItem[];
}

const NUMBERED = /^\s*(?:\[(\d{1,2})\]|(\d{1,2})[.)、])\s+(.+?)\s*$/u;
const BULLET = /^\s*[-*+]\s+(.+?)\s*$/u;
const TABLE_ROW = /^\s*\|(.+)\|\s*$/u;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/u;

function labelOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

/** Fenced code is not a delivered list even when its contents are numbered. */
function visibleLines(text: string): string[] {
  const lines: string[] = [];
  let fenced = false;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) lines.push(line);
  }
  return lines;
}

function numberedList(lines: readonly string[]): DisplayedList | null {
  let best: DisplayedListItem[] = [];
  let current: DisplayedListItem[] = [];
  const flush = () => {
    if (current.length > best.length) best = current;
    current = [];
  };
  for (const line of lines) {
    const match = NUMBERED.exec(line);
    if (!match) {
      flush();
      continue;
    }
    const printed = Number(match[1] ?? match[2]);
    // A numbered line continues the list only at the next visible position. A jump starts a new
    // list; joining it would make a sentence "2." inside prose renumber the items before it.
    if (current.length && printed !== current.length + 1) flush();
    current.push({ position: printed, label: labelOf(match[3] ?? "") });
  }
  flush();
  return best.length >= 1 ? { kind: "numbered", count: best.length, items: best } : null;
}

function bulletList(lines: readonly string[]): DisplayedList | null {
  const items: DisplayedListItem[] = [];
  for (const line of lines) {
    const match = BULLET.exec(line);
    if (!match) continue;
    items.push({ position: items.length + 1, label: labelOf(match[1] ?? "") });
  }
  return items.length >= 1 ? { kind: "bullet", count: items.length, items } : null;
}

function tableList(lines: readonly string[]): DisplayedList | null {
  const rows: DisplayedListItem[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!TABLE_RULE.test(lines[index]!)) continue;
    const body = lines.slice(index + 1);
    for (const line of body) {
      const match = TABLE_ROW.exec(line);
      if (!match) break;
      const first = (match[1] ?? "").split("|")[0] ?? "";
      // The separator row is not a body row; stop when a Markdown alignment row appears.
      if (/^\s*:?-{3,}/u.test(first)) continue;
      rows.push({ position: rows.length + 1, label: labelOf(first) });
    }
    break;
  }
  return rows.length >= 1 ? { kind: "table", count: rows.length, items: rows } : null;
}

/**
 * The best displayed list in one answer, or null when the text gives no addressable positions.
 *
 * A numbered list wins over a table because its numbers are the positions the person is most likely
 * repeating. A table is next, and a bullet list is the fallback only when nothing numbered exists.
 */
export function displayedList(text: string | null | undefined): DisplayedList | null {
  const lines = visibleLines(text ?? "");
  return numberedList(lines) ?? tableList(lines) ?? bulletList(lines);
}

/** A precise refusal for a visible position that the answer did not show. */
export function outOfRangeReply(language: "zh" | "en", requested: number, count: number): string {
  if (language === "zh") {
    return count === 1
      ? `上一份结果只有 1 项，第 ${requested} 项越界。`
      : `上一份结果只有 ${count} 项，第 ${requested} 项越界。`;
  }
  return count === 1
    ? `The previous answer has 1 item; number ${requested} is outside it.`
    : `The previous answer has ${count} items; number ${requested} is outside the list.`;
}

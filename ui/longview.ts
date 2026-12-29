/**
 * How a long answer is first shown.
 *
 * Four outcomes, and the difference between them is a promise to the reader:
 *
 *   full          the message fits; print it whole
 *   reading-list  the message is a numbered record list, so show every row with the number and
 *                 locator the answer gave it, instead of an abstract of the first row
 *   glance        the text says where its conclusion is and has at least two parts, so show the
 *                 conclusion and each part's leading sentence, and say how many parts the whole
 *                 answer has
 *   preview       the text has no structure to summarise, so show its opening markdown blocks and
 *                 say, in so many words, that this is a preview
 *
 * A reading list is not an essay and must not be summarised like one: "1. title (+N more)" hides the
 * titles, numbers and sources that are the answer's whole content, and the numbers are what a
 * follow-up ("open source 3") resolves against. A very long list scrolls inside a bounded box rather
 * than growing the message to the height of the whole page.
 *
 * A glance is an abstract, and an abstract is a claim about the text. That is why `preview` exists and
 * why the glance refuses a "conclusion" that is only the first sentence of a paragraph: the opening of an
 * answer is not its point, and printing it under a 核心结论 label would invent a summary the author never
 * wrote. Nothing here calls a model; every word shown is a slice of the message.
 *
 * The sizes are the ones this product used before a regression pushed them to 3600/5200, where nothing
 * collapsed until a message was several screens long: a phone holds about a third of what a desktop
 * window does, so the same answer is a paragraph there and a page here.
 */
import { digest, type Digest, type DigestLang } from "../src/digest";

/** Characters before a message is shown collapsed, by viewport width. */
export const PHONE_LIMIT = 460;
export const WIDE_LIMIT = 900;
/** Below this width a window is treated as a phone: a narrow desktop window has the same problem. */
export const PHONE_WIDTH = 700;

export type LongViewKind = "full" | "glance" | "preview" | "reading-list";

/** One numbered row of a reading-history or Library answer, as the answer numbers it. */
export interface ReadingListEntry {
  number: number;
  title: string;
  /** The answer's own locator: `资料库 s_1 · https://…`, `消息 #12`, or the evidence phrase. */
  source: string;
}

/** A run of numbered rows under the sentence that introduces them. */
export interface ReadingListSection {
  heading: string;
  entries: ReadingListEntry[];
  footer?: string;
}

const LIST_LINE = /^\s*(\d{1,3})[.、)）]\s+(.+?)\s*$/u;
const URL_TAIL = /^(.*?)\s+·\s+(https?:\/\/\S+)$/u;
const MESSAGE_TAIL = /^(.*?)\s*（((?:消息|message)\s*#\d+(?:[、,，]\s*(?:消息|message)\s*#\d+)*)）$/u;

/** The row's leading number, title and locator, or null when the line is not a numbered record. */
function readingListEntry(line: string): ReadingListEntry | null {
  const match = LIST_LINE.exec(line);
  if (!match) return null;
  const number = Number(match[1]);
  let body = match[2]!.trim();
  let source = "";
  // Renderers join the locator with an em dash; a title may contain one too, so split at the last.
  const dash = body.lastIndexOf(" — ");
  if (dash > 0) {
    source = body.slice(dash + 3).trim();
    body = body.slice(0, dash).trim();
  }
  if (!source) {
    const url = URL_TAIL.exec(body);
    if (url) {
      body = url[1]!.trim();
      source = url[2]!;
    }
  }
  if (!source) {
    // A recommendation names its origin in parentheses: `Smith et al.（消息 #12）`.
    const tail = MESSAGE_TAIL.exec(body);
    if (tail) {
      body = tail[1]!.trim();
      source = tail[2]!;
    }
  }
  if (!body) return null;
  return { number, title: body, source };
}

/**
 * The numbered records in an answer, grouped under the sentence that introduces each run.
 *
 * A reading-history answer has up to three runs — direct records, background records, and earlier
 * recommendations — and their difference is the point: a recommendation is not a reading. Keeping the
 * runs separate is what lets the list be read without flattening that distinction. This only reads the
 * answer's lines; it never invents a title or a locator.
 */
export function readingListSections(text: string): ReadingListSection[] {
  const sections: ReadingListSection[] = [];
  let heading: string[] = [];
  let current: ReadingListSection | null = null;
  let afterEntry = false;
  for (const line of (text ?? "").split("\n")) {
    const entry = readingListEntry(line);
    if (entry) {
      if (!current || !afterEntry) {
        current = { heading: heading.join("\n").trim(), entries: [] };
        sections.push(current);
        heading = [];
      }
      current.entries.push(entry);
      afterEntry = true;
      continue;
    }
    afterEntry = false;
    if (line.trim()) heading.push(line.trim());
  }
  // The final lines carry partial-search warnings and instructions for reopening the list.
  if (current && heading.length) current.footer = heading.join("\n");
  return sections.filter((section) => section.entries.length > 0);
}

/**
 * Whether a `topic:memory` row carries a reading list rather than a recollection.
 *
 * Older memory answers were written with that one pointer for every recall, so the pointer alone
 * cannot say which kind of answer it is. A numbered list is a memory too when it has no locators at
 * all — "1. 先读原文 2. 再复核" is a procedure. It is a record list when its rows name where they came
 * from, or when its opening counts records the way the reading and Library renderers do.
 */
export function looksLikeReadingList(text: string): boolean {
  const entries = readingListSections(text).flatMap((section) => section.entries);
  const countHead = /(?:资料库共|这 \d+ 条是|我找到 \d+ 项|Your Library has|These \d+ are|I found \d+ record)/u.test(text ?? "");
  // One record is still a record list when the answer introduces it with its own count and locator;
  // a lone numbered line in a recollection is not.
  if (entries.length < 2) return entries.length === 1 && countHead && !!entries[0]!.source;
  const sourced = entries.filter((entry) => entry.source).length;
  return sourced >= Math.min(2, entries.length) || countHead;
}

/** The count of parts a glance leaves out. English never says "1 more parts". */
export function morePartsLabel(count: number, lang: DigestLang): string {
  return lang === "zh" ? `还有 ${count} 个部分` : `${count} more ${count === 1 ? "part" : "parts"}`;
}

export interface LongView {
  kind: LongViewKind;
  /** The message itself, unchanged. Expanding must show this and nothing else. */
  whole: string;
  /**
   * The digest the glance was built from. Present only for `glance`, and never with a conclusion the
   * text did not claim — see the module comment.
   */
  digest: Digest | null;
  /** The opening blocks, for `preview`. Always a prefix of `whole` (an ellipsis is added on render). */
  preview: string;
  /** Characters in the whole message, so a preview can say how much it is not showing. */
  chars: number;
  /** The limit that applied, so a caller can explain itself without recomputing it. */
  limit: number;
  /** The numbered runs, for `reading-list`. Empty for every other kind. */
  sections: ReadingListSection[];
}

export interface LongViewOptions {
  /**
   * Parsed records when the row is known to be a reading-history or Library answer. A list is shown
   * row by row instead of as an abstract, because "first item (+N more)" is not a list: the titles,
   * the answer's numbers and the locators are the content.
   */
  readingList?: readonly ReadingListSection[] | null;
}

export function longLimit(width: number): number {
  return width < PHONE_WIDTH ? PHONE_LIMIT : WIDE_LIMIT;
}

/**
 * The opening of a long message: whole blocks, cut at a line break.
 *
 * A cut in the middle of a table row or a list item produces markdown that renders as a broken block, so
 * the cut is moved back to the previous line boundary whenever that keeps at least 40% of the budget.
 */
export function previewMarkdown(text: string, limit = 560): string {
  const cut = text.slice(0, limit);
  const at = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf("\n"));
  const body = (at > limit * 0.4 ? cut.slice(0, at) : cut).trimEnd();
  return body;
}

/**
 * Whether the digest is an abstract of this text or only its opening.
 *
 * `conclusionFrom === "lead"` means `digest()` fell back to the first sentence; that is a summary of the
 * first sentence, not of the answer, so the glance drops it and lets the parts speak. With no parts left
 * either, an unstructured text is a preview.
 */
function abstractOf(d: Digest): Digest | null {
  if (d.short) return null;
  const conclusion = d.conclusionFrom === "lead" ? null : d.conclusion;
  if (conclusion || d.parts.length >= 2) return { ...d, conclusion, conclusionFrom: conclusion ? d.conclusionFrom : null };
  return null;
}

export function longView(text: string, width: number, lang: DigestLang = "en", options: LongViewOptions = {}): LongView {
  const whole = text ?? "";
  const limit = longLimit(width);
  const d = abstractOf(digest(whole, lang));
  // A list answer takes the row-by-row shape whenever the ordinary path would have summarised it:
  // a long one by length, or a multi-run history answer by the abstract's own rule. A list that fits
  // is printed whole, which already shows every title and locator.
  const sections = (options.readingList ?? []).filter((section) => section.entries.length > 0);
  if (sections.length && (d || whole.length > limit)) {
    return { kind: "reading-list", whole, digest: null, preview: "", chars: whole.length, limit, sections: [...sections] };
  }
  if (d) return { kind: "glance", whole, digest: d, preview: "", chars: whole.length, limit, sections: [] };
  if (whole.length > limit) {
    return { kind: "preview", whole, digest: null, preview: previewMarkdown(whole, Math.round(limit * 0.62)), chars: whole.length, limit, sections: [] };
  }
  return { kind: "full", whole, digest: null, preview: "", chars: whole.length, limit, sections: [] };
}

/**
 * Which messages a person has opened, remembered by key for the life of the page.
 *
 * The state is keyed outside the DOM on purpose: the thread rebuilds a row whenever its text changes, and
 * a message that collapsed itself again half a second after being expanded would be unusable while an
 * answer streams in. The same object holds the task-detail answer (`task:<id>`).
 */
export class ExpandedRows {
  private readonly open = new Set<string>();
  private readonly limit: number;

  constructor(limit = 200) {
    this.limit = limit;
  }

  has(key: string): boolean {
    return this.open.has(key);
  }

  /** Records the person's own decision. Re-membering moves the key to the young end of the queue. */
  set(key: string, open: boolean): void {
    if (!open) {
      this.open.delete(key);
      return;
    }
    this.open.delete(key);
    this.open.add(key);
    while (this.open.size > this.limit) {
      const oldest = this.open.values().next().value;
      if (oldest === undefined) break;
      this.open.delete(oldest);
    }
  }

  forget(key: string): void {
    this.open.delete(key);
  }

  get size(): number {
    return this.open.size;
  }
}

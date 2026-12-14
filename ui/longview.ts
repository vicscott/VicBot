/**
 * How a long answer is first shown.
 *
 * Three outcomes, and the difference between them is a promise to the reader:
 *
 *   full     the message fits; print it whole
 *   glance   the text says where its conclusion is and has at least two parts, so show the conclusion
 *            and each part's leading sentence, and say how many parts the whole answer has
 *   preview  the text has no structure to summarise, so show its opening markdown blocks and say, in so
 *            many words, that this is a preview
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

export type LongViewKind = "full" | "glance" | "preview";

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

export function longView(text: string, width: number, lang: DigestLang = "en"): LongView {
  const whole = text ?? "";
  const limit = longLimit(width);
  const d = abstractOf(digest(whole, lang));
  if (d) return { kind: "glance", whole, digest: d, preview: "", chars: whole.length, limit };
  if (whole.length > limit) {
    return { kind: "preview", whole, digest: null, preview: previewMarkdown(whole, Math.round(limit * 0.62)), chars: whole.length, limit };
  }
  return { kind: "full", whole, digest: null, preview: "", chars: whole.length, limit };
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

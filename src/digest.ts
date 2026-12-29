import { sanitizeDeliveredText } from "./answer/presentation";

/**
 * A long answer read at a glance: its conclusion, how many parts it has, and the leading sentence of
 * each part. Built from the markdown alone, with no model call, so it works for every harness.
 */
export interface DigestPart {
  title: string | null;
  lead: string;
}

export interface Digest {
  conclusion: string | null;
  parts: DigestPart[];
  /** Short answers are shown whole; a digest of them would only repeat them. */
  short: boolean;
  /**
   * Where the conclusion came from, because not every conclusion is one.
   *
   * `label`, `heading` and `closer` are the answer saying "this is the point". `lead` is this module
   * falling back to the opening sentence of a text that never said where its point was — useful as a
   * one-line summary in a task list, and dishonest as an abstract heading, because it is the beginning of
   * the answer dressed as its conclusion. The UI refuses it; see `ui/longview.ts`.
   */
  conclusionFrom: "label" | "heading" | "closer" | "lead" | null;
}

const SHORT_CHARS = 600;
const LEAD_CHARS = 220;
const LABEL = /^\s*(?:\*\*|__)?\s*(conclusion|bottom line|tl;?dr|in short|short answer|answer|summary|结论|总结|简短回答|一句话|答案)\s*(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*/i;
// The boundary after the word is a lookahead rather than \b: \b never matches between a Han
// character and the end of the line, so 结论 as a heading never qualified.
const HEADING_CONCLUSION = /^(conclusions?|summaries?|summary|tl;?dr|bottom line|in short|short answers?|answers?|结论|总结|小结|简短回答)(?=$|[\s:：,.，。—-])/i;
const CLOSER = /^(so,|overall|in summary|in short|to sum up|all in all|总之|综上|因此|所以|总的来说)/i;

const stripTags = (s: string) => sanitizeDeliveredText(s, { preserveCode: true }).replace(/\r/g, "").trim();

/** Inline markdown that would read oddly when cut out of its block. */
function plainInline(s: string): string {
  return s
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first sentence, or the first LEAD_CHARS characters of it. Bold and code survive; links keep their text. */
export function firstSentence(text: string): string {
  const s = plainInline(text);
  const m = /^(.+?[.!?](?=\s|$)|.+?[。！？])/.exec(s);
  let out = (m?.[1] ?? s).trim();
  if (out.length > LEAD_CHARS) out = `${out.slice(0, LEAD_CHARS - 1).trimEnd()}…`;
  const bolds = (out.match(/\*\*/g) ?? []).length;
  if (bolds % 2) out = out.replace(/\*\*(?!.*\*\*)/, "");
  return out;
}

interface Block {
  kind: "para" | "list" | "code" | "table" | "quote";
  lines: string[];
}

interface Section {
  title: string | null;
  blocks: Block[];
}

function blocksOf(md: string): Section[] {
  const sections: Section[] = [{ title: null, blocks: [] }];
  let cur: Block | null = null;
  let fence = false;
  const flush = () => {
    if (cur && cur.lines.some((l) => l.trim())) sections.at(-1)!.blocks.push(cur);
    cur = null;
  };
  for (const line of md.split("\n")) {
    if (fence) {
      cur!.lines.push(line);
      if (/^\s*(```|~~~)/.test(line)) {
        fence = false;
        flush();
      }
      continue;
    }
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      cur = { kind: "code", lines: [line] };
      fence = true;
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      sections.push({ title: plainInline(heading[1]!.replace(/\*\*/g, "")), blocks: [] });
      continue;
    }
    if (!line.trim()) {
      if (cur?.kind !== "list") flush();
      continue;
    }
    const kind: Block["kind"] = /^\s*\|/.test(line) ? "table" : /^\s*(?:[-*+]|\d+[.)])\s+/.test(line) ? "list" : /^\s*>/.test(line) ? "quote" : "para";
    const cont = cur && (cur.kind === kind || (cur.kind === "list" && /^\s{2,}\S/.test(line)));
    if (!cont) {
      if (cur?.kind === "list" && kind === "para" && !/^\s/.test(line)) flush();
      else if (cur && cur.kind !== kind) flush();
      cur ??= { kind, lines: [] };
    }
    cur!.lines.push(line);
  }
  flush();
  return sections.filter((s) => s.title || s.blocks.length);
}

const ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
/** A list item that opens with a bold label: `- **Methods**　…`, or `- **Methods:** …`. */
const LABELLED_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*|__)\s*([^*_]{1,24}?)\s*(?:\*\*|__)\s*[:：]?\s*(\S[\s\S]*)$/;

/**
 * A list where every item opens with its own bold label — the shape a brief is written in.
 *
 * `- **论文标题**　…` × 7 is seven labelled facts, but as a block it is one list with one leading
 * sentence, which is why a brief used to be shown whole: the digest found neither a conclusion nor
 * two sections. Each item is a part in its own right, and the label is what the reader scans.
 *
 * A mixed list is left alone: one unlabelled item means the labels are decoration on this list, not
 * its structure.
 */
function labelledItems(block: Block): { label: string; value: string }[] | null {
  if (block.kind !== "list") return null;
  const items = block.lines.filter((l) => ITEM.test(l));
  if (items.length < 3) return null;
  const out: { label: string; value: string }[] = [];
  for (const line of items) {
    const m = LABELLED_ITEM.exec(line);
    if (!m) return null;
    out.push({ label: plainInline(m[1]!), value: m[2]! });
  }
  return out;
}

/**
 * A part's leading line comes from its first block, so a section that opens with a table is described as
 * one. The description is written in the reader's language: the message's own words are never translated,
 * but "A table of 3 rows" is the interface speaking, not the author, and it was the only English left in a
 * Chinese abstract.
 */
function leadOf(blocks: Block[], lang: DigestLang = "en"): string {
  const zh = lang === "zh";
  const first = blocks[0];
  if (!first) return "";
  if (first.kind === "para" || first.kind === "quote") {
    const lead = firstSentence(first.lines.join(" "));
    const next = blocks[1];
    const items = next?.kind === "list" ? next.lines.filter((l) => ITEM.test(l)).length : 0;
    if (!items || !/[:：]$/.test(lead)) return lead;
    return zh ? `${lead} 共 ${items} 项。` : `${lead} ${items} item${items > 1 ? "s" : ""}.`;
  }
  if (first.kind === "list") {
    const items = first.lines.filter((l) => ITEM.test(l));
    const more = items.length > 1 ? (zh ? `（另 ${items.length - 1} 项）` : ` (+${items.length - 1} more)`) : "";
    return `${firstSentence(items[0] ?? "")}${more}`;
  }
  if (first.kind === "table") {
    const cols = first.lines[0]!.split("|").map((c) => c.trim()).filter(Boolean);
    const rows = Math.max(first.lines.filter((l) => !/^\s*\|?\s*:?-{2,}/.test(l)).length - 1, 0);
    const list = `${cols.slice(0, 4).join(", ")}${cols.length > 4 ? ", …" : ""}`;
    return zh ? `表格 ${rows} 行：${list}` : `A table of ${rows} row${rows === 1 ? "" : "s"}: ${list}`;
  }
  const fence = /^\s*```\s*(\w+)/.exec(first.lines[0]!)?.[1];
  if (zh) return `代码块${fence ? `（${fence}）` : ""}`;
  return `A code block${fence ? ` (${fence})` : ""}`;
}

export type DigestLang = "zh" | "en";

export function digest(raw: string | null | undefined, lang: DigestLang = "en"): Digest {
  const md = stripTags(raw ?? "");
  const sections = blocksOf(md);
  const count = sections.reduce((n, s) => n + s.blocks.length, 0);
  if (md.length <= SHORT_CHARS && count <= 3) return { conclusion: null, parts: [], short: true, conclusionFrom: null };
  let conclusion: string | null = null;
  let conclusionFrom: Digest["conclusionFrom"] = null;
  const take = (s: Section, i: number) => {
    const text = s.blocks[i]!.lines.join(" ");
    s.blocks.splice(i, 1);
    return text;
  };
  for (const s of sections) {
    const i = s.blocks.findIndex((b) => b.kind === "para" && LABEL.test(b.lines[0]!));
    if (i < 0) continue;
    conclusion = firstSentences(take(s, i).replace(LABEL, ""));
    conclusionFrom = "label";
    break;
  }
  // A brief states its conclusion as one labelled item among seven, not as a paragraph of its own.
  const labelled = new Map<Block, { label: string; value: string }[]>();
  for (const s of sections) for (const b of s.blocks) {
    const items = labelledItems(b);
    if (items) labelled.set(b, items);
  }
  let conclusionItem: { label: string; value: string } | null = null;
  if (!conclusion) {
    for (const items of labelled.values()) {
      const hit = items.find((item) => HEADING_CONCLUSION.test(item.label));
      if (!hit) continue;
      conclusionItem = hit;
      conclusion = firstSentences(hit.value);
      conclusionFrom = "label";
      break;
    }
  }
  if (!conclusion) {
    const i = sections.findIndex((s) => s.title && HEADING_CONCLUSION.test(s.title));
    if (i >= 0) {
      const lead = leadOf(sections[i]!.blocks, lang);
      if (lead) {
        conclusion = firstSentences(sections[i]!.blocks.find((b) => b.kind === "para")?.lines.join(" ") ?? lead);
        conclusionFrom = "heading";
        sections.splice(i, 1);
      }
    }
  }
  if (!conclusion) {
    const last = sections.at(-1)?.blocks.at(-1);
    if (last?.kind === "para" && CLOSER.test(plainInline(last.lines[0]!))) {
      conclusion = firstSentences(take(sections.at(-1)!, sections.at(-1)!.blocks.length - 1));
      conclusionFrom = "closer";
    }
  }
  if (!conclusion) {
    const first = sections[0];
    if (first && !first.title && first.blocks[0]?.kind === "para") {
      conclusion = firstSentences(take(first, 0));
      conclusionFrom = "lead";
    }
  }
  const parts: DigestPart[] = [];
  for (const s of sections) {
    if (s.title) {
      const lead = leadOf(s.blocks, lang);
      if (lead || s.blocks.length) parts.push({ title: s.title, lead });
      continue;
    }
    for (let i = 0; i < s.blocks.length; i++) {
      const b = s.blocks[i]!;
      const next = s.blocks[i + 1];
      const items = labelled.get(b);
      if (items) {
        for (const item of items) {
          // The conclusion is already shown above; printing it again as a part would say it twice.
          if (item === conclusionItem) continue;
          parts.push({ title: item.label, lead: firstSentence(item.value) });
        }
        continue;
      }
      if (b.kind === "para" && next?.kind === "list" && /[:：]\s*$/.test(b.lines.join(" "))) {
        parts.push({ title: null, lead: leadOf([b, next], lang) });
        i++;
        continue;
      }
      const lead = leadOf([b], lang);
      if (lead) parts.push({ title: null, lead });
    }
  }
  return { conclusion, parts: parts.filter((p) => p.lead || p.title), short: false, conclusionFrom };
}

/** Punctuation that opens what is left once a sentence has been cut out of the middle of a paragraph. */
const LEAD_PUNCT = /^[\s;；,，。.、:：—–-]+/;

/**
 * How long a conclusion may be.
 *
 * A glance has a budget. The brief on this machine states its conclusion in two Chinese sentences
 * that together run to about eight lines on a phone, and printing both turned the summary into a
 * second copy of the answer — the summary was the thing being summarised. A second sentence joins
 * only when both still fit; a first sentence that is too long is cut with an ellipsis rather than
 * wrapped.
 */
const CONCLUSION_CHARS = 120;

/** Up to two sentences, within the budget, for a conclusion. */
function firstSentences(text: string): string {
  const flat = plainInline(text);
  const one = firstSentence(flat);
  // The budget is applied before the clipping check: a sentence long enough to be cut at LEAD_CHARS
  // is already past this one, and returning it whole would honour the weaker bound.
  if (one.length > CONCLUSION_CHARS) return `${one.replace(/…$/, "").slice(0, CONCLUSION_CHARS - 1).trimEnd()}…`;
  if (one.endsWith("…")) return one;
  // What follows the first sentence, without the punctuation that separated the two: a conclusion
  // that read "…相互作用。；现代连接组…" is one sentence, a stray semicolon, and another thought.
  const at = flat.indexOf(one);
  const rest = at < 0 ? "" : flat.slice(at + one.length).replace(LEAD_PUNCT, "").trim();
  if (!rest) return one;
  const two = firstSentence(rest);
  if (one.length + two.length + 1 > CONCLUSION_CHARS) return one;
  return `${one} ${two}`;
}

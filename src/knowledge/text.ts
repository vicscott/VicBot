/**
 * Cleaning at the knowledge intake boundary.
 *
 * Text reaches the record from PDF extraction, image recognition, chat exports and copy buttons. Those paths insert
 * zero-width characters, control bytes, replacement glyphs and spaces between Chinese characters, while
 * the symbols a scientific sentence depends on — ±, ×, Greek letters, subscripts, units — are already
 * present and must survive. This module is deliberately conservative: it removes only characters that
 * carry no text and only spaces that Chinese typesetting treats as noise. It never rewrites wording,
 * digits, punctuation or script.
 *
 * `cleanKnowledgeTextWithOffsets` also returns the original UTF-16 offset of every kept character, so
 * a snippet quoted from the cleaned text can still be located in the record it came from.
 */

const HAN = /\p{Script=Han}/u;

/** Chinese punctuation and full-width punctuation. Spaces beside these are typography, not grammar. */
const CJK_PUNCT = /[\u3000-\u303f\uFE10-\uFE1f\uFE30-\uFE4f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2018\u2019\u201c\u201d\u2026]/u;

function isHan(ch: string): boolean {
  return HAN.test(ch);
}

function isCjkPunct(ch: string): boolean {
  return CJK_PUNCT.test(ch);
}

/**
 * Whether a run of horizontal whitespace still separates two words after cleaning.
 *
 * Han–Han spaces are the PDF/image-recognition gap between characters of one word. Han–punctuation and punctuation–
 * Han spaces are full-width layout. Every other boundary is kept: Latin words, numbers, units and the
 * Han/Latin seam are meaning, and deleting that space would join two different tokens.
 */
function keepsSpace(prev: string, next: string): boolean {
  if (!prev || !next) return false;
  if (prev === "\n" || next === "\n") return false;
  if (isCjkPunct(prev) || isCjkPunct(next)) return false;
  if (isHan(prev) && isHan(next)) return false;
  // Every remaining boundary is kept. That includes digit–digit: joining "1 000" or "5 000" would
  // silently change the number, which is worse than a visible space.
  return true;
}

interface Piece {
  ch: string;
  at: number;
}

function isHorizontalSpace(cp: number): boolean {
  return cp === 0x20 || cp === 0x09 || cp === 0xa0 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x202f || cp === 0x205f || cp === 0x3000;
}

function isLineBreak(cp: number): boolean {
  return cp === 0x0a || cp === 0x0d || cp === 0x85 || cp === 0x2028 || cp === 0x2029;
}

/**
 * The character this code point contributes.
 *
 * Returns `null` for a joiner that must disappear without leaving a boundary (ZWNJ, ZWJ, BOM, soft
 * hyphen, bidi controls) and a space for a character that is not text but did occupy a position
 * (zero-width space, replacement glyph, other control bytes).
 */
function contribution(cp: number): string | null {
  if (isLineBreak(cp)) return "\n";
  if (isHorizontalSpace(cp)) return " ";
  // Zero-width space is a word boundary in the source, so it becomes a real space; Chinese spacing
  // is then removed by keepsSpace, while a Latin or cross-script boundary survives.
  if (cp === 0x200b) return " ";
  if (cp === 0x200c || cp === 0x200d) return null;
  if (cp === 0x180e || cp === 0x2060 || cp === 0x2061 || cp === 0x2062 || cp === 0x2063 || cp === 0x2064) return null;
  if (cp === 0xfeff || cp === 0x00ad) return null;
  if (cp >= 0x202a && cp <= 0x202e) return null;
  if (cp >= 0x2066 && cp <= 0x2069) return null;
  if (cp >= 0xe0000 && cp <= 0xe007f) return null;
  // A lone surrogate is not a character. Keeping it would make every later index unusable.
  if (cp >= 0xd800 && cp <= 0xdfff) return " ";
  if (cp === 0xfffc || cp === 0xfffd) return " ";
  if (cp < 0x20 || cp === 0x7f) return " ";
  if (cp >= 0x80 && cp <= 0x9f) return " ";
  // Nothing else is touched. This is where ± × − ≤ ≥ ≈ ° µ Ω → and every letter, digit and unit stay.
  return String.fromCodePoint(cp);
}

/**
 * Clean one text for knowledge intake, retaining newlines and paragraph structure.
 *
 * The result is deterministic and idempotent: cleaning an already cleaned string returns the same
 * string.
 */
export function cleanKnowledgeText(text: string): string {
  return cleanKnowledgeTextWithOffsets(text).text;
}

export interface CleanKnowledgeTextResult {
  text: string;
  /** `offsets[i]` is the index in `text` from which cleaned UTF-16 position `i` came. */
  offsets: number[];
}

/**
 * Cleaning with a position map.
 *
 * The map has one entry per UTF-16 code unit of the returned text. A caller that finds a term at
 * cleaned index `i` can translate it back with `offsets[i]`, even after invisible characters and
 * Chinese typographic spaces were removed.
 */
export function cleanKnowledgeTextWithOffsets(text: string): CleanKnowledgeTextResult {
  if (!text) return { text: "", offsets: [] };
  const out: Piece[] = [];
  let pending = "";
  let pendingAt = 0;
  const flush = (next: string): void => {
    if (!pending) return;
    const prev = out.at(-1)?.ch ?? "";
    if (keepsSpace(prev, next)) out.push({ ch: " ", at: pendingAt });
    pending = "";
  };
  const emit = (ch: string, at: number): void => {
    if (ch === " ") {
      if (!pending) pendingAt = at;
      pending = " ";
      return;
    }
    if (ch === "\n") {
      pending = "";
      // A blank line is a paragraph boundary and stays; runs longer than one blank line do not.
      if (out.at(-1)?.ch !== "\n" || out.at(-2)?.ch !== "\n") out.push({ ch, at });
      return;
    }
    flush(ch);
    out.push({ ch, at });
  };
  for (let at = 0; at < text.length; ) {
    const cp = text.codePointAt(at)!;
    const ch = String.fromCodePoint(cp);
    if (cp === 0x0d) {
      // CRLF is one line break. Two would read as a paragraph gap and reflow every Windows text.
      emit("\n", at);
      at += text.charCodeAt(at + 1) === 0x0a ? 2 : 1;
      continue;
    }
    const piece = contribution(cp);
    if (piece !== null) emit(piece, at);
    at += ch.length;
  }
  // Trailing horizontal whitespace is layout, and so is a trailing run of empty lines.
  let start = 0;
  let end = out.length;
  while (start < end && (out[start]!.ch === " " || out[start]!.ch === "\n")) start += 1;
  while (end > start && (out[end - 1]!.ch === " " || out[end - 1]!.ch === "\n")) end -= 1;
  const kept = out.slice(start, end);
  const offsets: number[] = [];
  let cleaned = "";
  for (const piece of kept) {
    cleaned += piece.ch;
    for (let i = 0; i < piece.ch.length; i += 1) offsets.push(piece.at + i);
  }
  return { text: cleaned, offsets };
}

/**
 * Reading text that was reflowed by a PDF extractor, a copy button or an image-recognition pass.
 *
 * `cleanKnowledgeText` already removes Han–Han spaces and invisible bytes. This second step repairs the
 * two line-break artifacts that remain: a Latin word hyphenated across a line (`Piggy-\nBac`) and a
 * Han word split by a hard line (`图结构泛\n基因组`). It is for reading and matching only; the stored
 * artifact is never rewritten.
 */
export function joinBrokenText(text: string): string {
  return cleanKnowledgeText(text)
    .replace(/(\p{L})[\u2010\u2011-]\s*\n\s*(?=\p{L})/gu, "$1")
    .replace(/(\p{Script=Han})[ \t]*\n[ \t]*(?=\p{Script=Han})/gu, "$1");
}

function squashSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The passage around a term, for a snippet rather than for a search index.
 *
 * The window with the most distinct query terms wins, and ties go to the earlier occurrence. A snippet
 * that is only a URL is not a snippet; when the text has no other readable passage the caller gets an
 * empty string and must fall back to a title or a stated metadata line.
 */
export function matchedSnippet(text: string, terms: readonly string[], max = 240): string {
  const display = joinBrokenText(text);
  const limit = Math.max(40, max);
  const wanted = [...new Set(terms.map((term) => term.toLowerCase()).filter((term) => term.length > 0))];
  const lower = display.toLowerCase();
  let best = "";
  let bestScore = -1;
  let bestAt = Number.POSITIVE_INFINITY;
  for (const term of wanted) {
    let at = lower.indexOf(term);
    while (at >= 0) {
      const start = Math.max(0, at - Math.floor(limit * 0.35));
      const end = Math.min(display.length, start + limit);
      const window = lower.slice(start, end);
      const score = wanted.filter((candidate) => window.includes(candidate)).length;
      if (score > bestScore || (score === bestScore && at < bestAt)) {
        bestScore = score;
        bestAt = at;
        best = display.slice(start, end);
      }
      at = lower.indexOf(term, at + Math.max(1, term.length));
    }
  }
  let snippet = squashSnippet(best);
  if (!snippet) {
    const first = display.split("\n").map((line) => line.trim()).find((line) => line && !/^https?:\/\//i.test(line));
    snippet = squashSnippet(first ?? "");
  }
  if (/^https?:\/\/\S+$/i.test(snippet)) return "";
  if (snippet.length > limit) snippet = `${snippet.slice(0, Math.max(1, limit - 1))}…`;
  return snippet;
}

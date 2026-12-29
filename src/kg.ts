import { randomBytes } from "node:crypto";
import { bus } from "./bus";
import { longNotes } from "./wake/memory";
import { db } from "./store";
import type { KeywordDetail, KeywordListView, KeywordNode, KeywordProposal, KeywordProposalItem, KeywordSource } from "./types";
import { conceptGraphStates, invalidConceptMentions, mirrorLegacyConcept, resetLegacyConceptGraph, syncLegacyConcepts, touchKnowledgeEpoch } from "./knowledge/graph";
import { cleanKnowledgeText } from "./knowledge/text";
import {
  CJK_TECHNICAL_EXACT,
  GENERIC,
  GENERIC_ANY,
  LATIN_STOP,
  classifyConceptLabel,
  cjkTechnical,
  conceptLabelRejected,
  conceptRoundIsReview,
  latinTechnical,
  type RawConcept,
  rankConceptCandidates,
  sanitizeConceptText,
  type ConceptKind,
} from "./knowledge/concepts";
import { knowledgeForgottenNorm } from "./governance/tombstones";

/**
 * The concept graph over what this person has saved and discussed.
 *
 * Two rules shape the whole module.
 *
 * 1. A person names a concept; the machine only proposes. Automatic extraction can find that a phrase
 *    recurs, but it cannot know whether "RAG" and "检索增强生成" are one thing, and it happily produces
 *    "论文" and "结果". So extraction only ever offers candidates, and a node becomes `confirmed` when a
 *    person chooses or types it. Nothing in the list is presented as a fact about their reading that
 *    nobody has agreed to.
 *
 * 2. The graph is a derived index. Notes, conversations and library rows stay authoritative; these
 *    tables can be dropped and rebuilt. A rebuild is a button, not a migration.
 *
 * Extraction is deterministic and local: no model call, no embedding, no process spawn. Chinese is
 * split into character n-grams and scored with C-value, which prefers a phrase that recurs on its own
 * over one that only ever appears inside a longer phrase; Latin words are paired and scored by length.
 */

const MAX_TEXT = 8_000;
const MAX_PER_ARTIFACT = 6;
const LIST_LIMIT = 400;

/* ── tokenizing and scoring ─────────────────────────────────────────────── */

/** Characters that never sit inside a term. Finding one means the candidate crossed a clause. */
const PARTICLES = new Set([..."的了着过吗呢吧啊呀哦嗯嘛啦"]);

/**
 * Characters that make a bad edge: a term rarely starts or ends with one of these.
 *
 * The last run are bare verbs. "一起看" and "跑完" are what a sentence does with a concept; ending a
 * chip on one is how a window of a clause gets offered as if it were a thing.
 */
const EDGE = new Set([..."是在和与或及等对从把被这那些个就都也很更最又还并且但而所以如果因为然后可需要让使给由于之其该每各些种样们我你他她您咱看说做跑找想让咋凭一次第共约其中"]);

/** Dates and measures. A phrase bounded by two of them on both edges is a quantity, not a concept. */
const MEASURE = new Set([..."至日月年号期时分秒第周"]);

/**
 * True when every occurrence of `term` sits between the same two characters.
 *
 * A term travels: it is followed by a verb here, a comma there, a different noun next time. A copied
 * sentence keeps its surroundings, and its interior windows inherit them.
 */
function fixedContext(text: string, term: string): boolean {
  const left = new Set<string>();
  const right = new Set<string>();
  let seen = 0;
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
    // An occurrence cut off by the edge of a field says nothing about either neighbour. Counting the
    // empty string as a third context would let every truncated echo back in.
    if (at === 0 || at + term.length >= text.length) continue;
    seen += 1;
    left.add(text[at - 1]!);
    right.add(text[at + term.length]!);
    if (left.size > 1 || right.size > 1) return false;
  }
  // One context is not a pattern: 总参谋长埃森科特 opens one sentence and sits mid-way through the
  // other, so only one occurrence has neighbours to compare, and by itself that is not a copy.
  return seen >= 2;
}

/** The longest run of `piece` that also appears in `haystack`, up to a bounded length. */
function longestShared(piece: string, haystack: string, cap = 48): number {
  for (let n = Math.min(piece.length, cap); n >= 8; n -= 1) {
    for (let i = 0; i + n <= piece.length; i += 1) {
      if (haystack.includes(piece.slice(i, i + n))) return n;
    }
  }
  return 0;
}

/**
 * Drops the parts of the answer that are the question being read back.
 *
 * A round usually opens by restating what was asked — "Idea: #t… <the person's message>" — and the
 * title is cut from the same text. Counting those words twice does two things at once: a fragment of
 * one sentence starts to look like it recurs, and the person's own phrase comes back as a suggested
 * concept. Neither is true, so the echo is removed before anything is counted.
 */
function withoutEcho(answer: string, ...echoes: string[]): string {
  const haystack = echoes.join("\n").replace(/\s+/g, "");
  if (!haystack) return answer;
  return answer
    .split(/(?<=[。！？；!?;\n])/)
    .filter((piece) => {
      const flat = piece.replace(/\s+/g, "");
      if (flat.length < 8) return true;
      return longestShared(flat, haystack) < Math.max(8, Math.floor(flat.length * 0.6));
    })
    .join("");
}

/** Joiners. In the middle of a phrase they connect two things ("基底节与丘脑"), not one term. */
const JOINERS = new Set([..."与和及或、"]);

/** Whether a number sits just before `at`, allowing one space: "9日", "300 次". */
function numberBefore(text: string, at: number): boolean {
  const near = text[at - 1] ?? "";
  if (/[0-9]/.test(near)) return true;
  return near === " " && /[0-9]/.test(text[at - 2] ?? "");
}

/** Whether a number sits just after `at`, allowing one space: "第3名", "5 %". */
function numberAfter(text: string, at: number): boolean {
  const near = text[at] ?? "";
  if (/[0-9]/.test(near)) return true;
  return near === " " && /[0-9]/.test(text[at + 1] ?? "");
}

const CJK_RUN = /[\p{Script=Han}]+/gu;
const LATIN_WORD = /[A-Za-z][A-Za-z0-9+#]*(?:-[A-Za-z0-9]+)*/g;

/** Sentence boundaries used to quote the line a concept came from. */
const SENTENCE_END = new Set([..."。！？!?；;\n"]);

export interface Candidate {
  label: string;
  score: number;
  /** The sentence it first appeared in, trimmed. */
  snippet: string;
  /** The closest scientific category the label's shape supports. */
  kind: ConceptKind;
  /** Surface forms the text itself attaches to the term. */
  aliases: string[];
  /** Offset of the first occurrence in the cleaned concept text. */
  offset: number;
}

function sentenceAt(text: string, index: number): string {
  let start = Math.max(0, Math.min(index, text.length - 1));
  while (start > 0 && !SENTENCE_END.has(text[start - 1]!)) start -= 1;
  let end = start;
  while (end < text.length && !SENTENCE_END.has(text[end]!)) end += 1;
  const piece = text.slice(start, Math.min(end + 1, start + 220)).replace(/\s+/g, " ").trim();
  return piece.length > 200 ? piece.slice(0, 199) + "…" : piece;
}

/**
 * Suffixes that bind to the word before them. 抑制性中间神经元 and 兴奋性中间神 are windows that start
 * one character too late, and the character they start on is the adjective's ending, not a word.
 */
const STARTS_BAD = new Set([..."性化型率者员"]);

/**
 * Predicate openings. 发表重要讲话 and 赴迈阿密出席 are what the record did, not what it is about, and a
 * chip that starts with a verb reads as an unfinished sentence.
 */
const PREDICATE = ["发表", "出席", "举行", "表示", "指出", "认为", "成为", "实现", "达到", "提到", "介绍", "强调", "赴", "率"];

function badEdge(term: string): boolean {
  if (EDGE.has(term[0]!) || EDGE.has(term[term.length - 1]!)) return true;
  if (STARTS_BAD.has(term[0]!)) return true;
  for (const ch of term) if (PARTICLES.has(ch)) return true;
  // 和平 and 或者 are words; 基底节与丘脑 is two things held together by a joiner.
  for (let i = 1; i < term.length - 1; i += 1) if (JOINERS.has(term[i]!)) return true;
  return false;
}

/**
 * C-value over the character n-grams of one text.
 *
 * A phrase earns more when it is long and frequent, and less for every occurrence that is really part of
 * a longer phrase: "单细胞测序" five times should not also report "细胞测序" five times. The
 * same-frequency test drops a substring that never appears without its longer form.
 */
function cjkCandidates(text: string): RawConcept[] {
  const counts = new Map<string, number>();
  // How many occurrences of each window are followed (or preceded) by another Han character inside the
  // same run. A window that is *always* continued is not a word: it was cut one character too early.
  // This is the only boundary evidence available without a dictionary, and it is exact rather than a
  // guess — every occurrence contributes exactly one continuation.
  const continues = new Map<string, number>();
  const opens = new Map<string, number>();
  // Which character it runs on into, and whether that ever changes. 兴奋性中间神 is always followed by
  // 经 — one word cut short — while 单细胞测序 is followed by 很, 的 and 能 in turn, which are the words
  // that come after it. Only a continuation that never varies is evidence of a cut.
  const nextChar = new Map<string, string>();
  const nextVaries = new Set<string>();
  const prevChar = new Map<string, string>();
  const prevVaries = new Set<string>();
  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0]!;
    const chars = [...run];
    if (chars.length < 2) continue;
    // "300 次蒙特卡洛" and "12月9日至10日": a Han run glued to a number is a quantity, and the character
    // against the digit belongs to the number. Dropping that one character keeps 蒙特卡洛 and keeps
    // 次蒙特卡洛 out, where refusing the whole run would have lost the term with the noise.
    const start = match.index ?? 0;
    const lead = numberBefore(text, start) ? 1 : 0;
    const tail = numberAfter(text, start + run.length) ? 1 : 0;
    // Up to eight, so a six-character prefix of a longer word (兴奋性中间神) has its whole word on
    // the list and is recognised as a prefix instead of being offered on its own.
    for (let n = 2; n <= 8; n += 1) {
      for (let i = lead; i + n <= chars.length - tail; i += 1) {
        const term = chars.slice(i, i + n).join("");
        counts.set(term, (counts.get(term) ?? 0) + 1);
        if (i + n < chars.length) {
          continues.set(term, (continues.get(term) ?? 0) + 1);
          const next = chars[i + n]!;
          const seenNext = nextChar.get(term);
          if (seenNext === undefined) nextChar.set(term, next);
          else if (seenNext !== next) nextVaries.add(term);
        }
        if (i > 0) {
          opens.set(term, (opens.get(term) ?? 0) + 1);
          const prev = chars[i - 1]!;
          const seenPrev = prevChar.get(term);
          if (seenPrev === undefined) prevChar.set(term, prev);
          else if (seenPrev !== prev) prevVaries.add(term);
        }
      }
    }
  }
  if (!counts.size) return [];
  const terms = [...counts.keys()].sort((a, b) => b.length - a.length);
  const out: RawConcept[] = [];
  for (const term of terms) {
    if (GENERIC.has(term) || GENERIC_ANY.has(term)) continue;
    if (PREDICATE.some((verb) => term.startsWith(verb))) continue;
    if (badEdge(term)) continue;
    if (MEASURE.has(term[0]!) && MEASURE.has(term[term.length - 1]!)) continue;
    const count = counts.get(term)!;
    // A one-off phrase is admitted only when its shape is a term. Recurrence is the other, stronger
    // signal: one occurrence is otherwise a slice of the sentence it sits in.
    const singleTechnical = count === 1 && cjkTechnical(term);
    // One occurrence is not a term, it is a slice of the sentence it sits in: every six-character
    // window of a paragraph occurs exactly once, so without this the longest window always wins and
    // the offer reads "学证据显示皮". A concept comes back; a clause does not.
    if (count < 2 && !singleTechnical) continue;
    // A short window is cheap to repeat by accident: "京举行" comes from 北京举行 and 记者会, and "经济"
    // from 经济工作和 经济定调. Two of those is a coincidence; three starts to be a topic. A longer
    // phrase carries its own evidence, so twice is enough for it.
    if (term.length <= 3 && count < 3 && !singleTechnical) continue;
    // A phrase that is always preceded and followed by the same characters was not used twice, it was
    // copied twice — a brief quotes its article's title, and the whole title line then looks like a
    // recurring concept while "路需要重新绘" is exactly as common as "经典环路需要重新绘制了".
    if (fixedContext(text, term)) continue;
    // 总参谋长埃森科 is a window cut one character short: every occurrence runs on into the same 特.
    // Only the right side can be judged this way. On the left the same test would refuse every compound
    // of a fixed modifier — 经济工作会议 is always preceded by 央 — which is a word, not a cut.
    if (!singleTechnical && continues.get(term) === count && !nextVaries.has(term)) continue;
    // Only a longer window that could itself be offered may absorb this one. A one-off tail such as
    // "泛基因组分析" is a slice of the sentence, not evidence that "泛基因组" is part of a longer term.
    const longer = terms.filter((other) => other.length > term.length && other.includes(term) && (counts.get(other)! >= 2 || cjkTechnical(other)));
    // Never a unit on its own: every occurrence belongs to a longer phrase that is at least as common.
    if (longer.some((other) => counts.get(other)! >= count)) continue;
    const nested = longer.length ? longer.reduce((sum, other) => sum + counts.get(other)!, 0) / longer.length : 0;
    const score = term.length * count - nested;
    if (score < 3) continue;
    // "相互" and "相互作用" on the same list is one term offered twice. A longer phrase already on the
    // list absorbs a shorter one when it merely adds a character or two; a phrase that glues on a whole
    // noun (基底节与丘脑) does not, because then the short noun is what the person actually wants.
    if (out.some((kept) => kept.label.length > term.length && kept.label.length - term.length <= 3 && kept.label.includes(term))) continue;
    const at = text.indexOf(term);
    out.push({ label: term, score, snippet: at >= 0 ? sentenceAt(text, at) : "" });
  }
  return out;
}

function latinCandidates(text: string): RawConcept[] {
  const words = [...text.matchAll(LATIN_WORD)].map((m) => ({ word: m[0], at: m.index ?? 0 }));
  const counts = new Map<string, { label: string; count: number; at: number }>();
  const add = (label: string, at: number): void => {
    const key = label.toLowerCase();
    const seen = counts.get(key);
    if (seen) seen.count += 1;
    else counts.set(key, { label, count: 1, at });
  };
  const usable = (word: string): boolean => {
    if (LATIN_STOP.has(word.toLowerCase())) return false;
    // "s41583-026-01093-7" and "c10ed5c96ece" are identifiers, not words: a few letters followed by a
    // long run of digits is a serial number.
    if (/\d{3,}/.test(word)) return false;
    if (/^[A-Z0-9]{2,8}$/.test(word)) return true;
    return word.length >= 3;
  };
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (!usable(word.word)) continue;
    add(word.word, word.at);
    const next = words[i + 1];
    const gapText = next ? text.slice(word.at + word.word.length, next.at) : "";
    // A line break is a clause boundary, not a space between the words of one term. Pairing across
    // it is how a title and the next question became "sequencing benchmark Perturb-seq".
    const adjacent = gapText.length <= 2 && !/[\r\n]/.test(gapText);
    if (next && adjacent && usable(next.word)) add(word.word + " " + next.word, word.at);
    const third = words[i + 2];
    const thirdGap = third && next ? text.slice(next.at + next.word.length, third.at) : "";
    const thirdAdjacent = thirdGap.length <= 2 && !/[\r\n]/.test(thirdGap);
    if (next && third && adjacent && thirdAdjacent && usable(next.word) && usable(third.word) && word.word.length + next.word.length >= 9) {
      add(word.word + " " + next.word + " " + third.word, word.at);
    }
  }
  const best = new Map<string, RawConcept>();
  for (const entry of counts.values()) {
    const lower = entry.label.toLowerCase();
    const acronym = /^[A-Z0-9]{2,8}$/.test(entry.label);
    const technical = latinTechnical(entry.label);
    const words = entry.label.split(" ");
    // A single lowercase word seen once is almost always part of a sentence ("compares", "approach"),
    // while an acronym seen once is exactly what a reader wants to keep. A domain-shaped word is the
    // same: "pangenome" and "pan-genome" are terms even on their first appearance.
    if (!acronym && entry.count < 2 && !technical) continue;
    // Two or three words in a row are only a term when something marks them as one: they recur, the
    // first word is hyphenated ("single-cell sequencing"), or every word is capitalised as a name.
    // A run of words seen once is a slice of a sentence, exactly like a character window seen once:
    // "cortico-basal ganglia thalamic" and "ganglia thalamic network" are the same four words cut at
    // two different places. A name that matters says itself twice in a brief — once in the title, once
    // in the body — and a name that does not can still be typed by hand.
    if (words.length >= 2 && entry.count < 2 && !technical) continue;
    const score = (acronym ? 6 : technical ? 4 : 0) + entry.label.length * (words.length > 1 ? 1.4 : 1) * entry.count;
    if (score < 4) continue;
    best.set(lower, { label: entry.label, score, snippet: sentenceAt(text, entry.at) });
  }
  // "single cell" and "single cell sequencing": keep the longer when both are as common.
  for (const [key, value] of [...best]) {
    for (const [otherKey, other] of best) {
      if (otherKey !== key && otherKey.includes(key) && other.score >= value.score) {
        best.delete(key);
        break;
      }
    }
  }
  // Two phrases cut from the same words — "cortico-basal ganglia thalamic" and "ganglia thalamic
  // network" — are one phrase offered at two offsets. Only the better-scored cut survives.
  for (const [key, value] of [...best]) {
    const words = key.split(" ");
    if (words.length < 2) continue;
    for (const [otherKey, other] of best) {
      if (otherKey === key) continue;
      const shared = words.filter((w) => otherKey.split(" ").includes(w)).length;
      // Drop the weaker cut, never the better one: the first attempt at this deleted the phrase the
      // person had just written because the longer, rarer one scored lower.
      if (shared >= 2 && other.score > value.score) {
        best.delete(key);
        break;
      }
    }
  }
  return [...best.values()];
}

/**
 * The best candidates from one text, best first. Deterministic: same text, same list.
 *
 * `topic` is the round's subject (the person's words and title). It is used for relevance and for
 * the review/chatter gate; it is never counted as a second mention. The extraction itself is
 * unchanged — C-value over Han n-grams and paired Latin words — while `concepts.ts` removes the
 * record's own furniture and ranks what is left by evidence, completeness, domain shape, relevance
 * and novelty.
 */
export function extractKeywords(text: string, limit = 10, opts: { topic?: string; authority?: "person" | "original" | "host" } = {}): Candidate[] {
  const sanitized = sanitizeConceptText(text);
  // A URL, a DOI suffix, a checksum or an address is not a concept, and every one of them looks
  // like a term to a tokenizer: they are long, they recur, and they are all punctuation to a reader.
  const clean = sanitized
    .replace(/\b\d{4,9}-\d{3,5}-\d{3,5}-[\w-]+\b/g, " ")
    .replace(/\b[0-9a-f]{12,}\b/gi, " ");
  const bounded = boundedConceptText(clean);
  if (!bounded.trim()) return [];
  if (bounded.trim().length < 8 && !CJK_TECHNICAL_EXACT.has(bounded.trim()) && !latinTechnical(bounded.trim())) return [];
  // A known technical name has a real boundary even when embedded in a long Han run.
  // Do not let an arbitrary eight-character window or a repeated English adjective displace it.
  const exact = [...CJK_TECHNICAL_EXACT].filter(label => label.length >= 3 && bounded.includes(label));
  // A short field word inside a longer name is the same term offered twice ("测序" under
  // "单细胞测序"). A substantial core inside a longer compound is not: a graph pangenome is a kind
  // of pangenome, and both are useful nodes. Keep a nested name only when it is at least four
  // characters and the longer one adds a real modifier.
  const names = exact.filter(label => !exact.some(other => other !== label && other.includes(label) && (label.length < 4 || other.length - label.length < 2)));
  const all = [
    ...names.map(label => ({label,score: 24 + label.length, snippet:sentenceAt(bounded,bounded.indexOf(label))})),
    ...cjkCandidates(bounded).filter(c => !names.some(name => c.label.includes(name) || name.includes(c.label))),
    ...latinCandidates(bounded).map(c => latinTechnical(c.label) ? {...c,score:c.score+16} : c),
  ].sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const ranked = rankConceptCandidates(all, {
    text: bounded,
    topic: opts.topic,
    authority: opts.authority,
    limit: Math.max(1, Math.min(limit, 20)),
  });
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const candidate of ranked) {
    const norm = normalize(candidate.label);
    if (!norm || seen.has(norm)) continue;
    // Do not offer a phrase and its own extension: "sequencing" under "single-cell sequencing" adds
    // nothing. An acronym is exempt, because "RAG" inside "retrieval augmented generation" is the
    // form a person actually types, and it must survive its own expansion.
    const acronym = /^[A-Z0-9]{2,8}$/.test(candidate.label);
    if (
      out.some((kept) => {
        const other = normalize(kept.label);
        const longerWords = kept.label.split(" ").length > candidate.label.split(" ").length;
        return longerWords && (other.includes(norm) || norm.includes(other)) && !acronym;
      })
    ) {
      continue;
    }
    seen.add(norm);
    out.push({
      label: candidate.label,
      score: candidate.score,
      snippet: candidate.snippet,
      kind: candidate.kind,
      aliases: candidate.aliases,
      offset: candidate.offset,
    });
  }
  return out;
}

/**
 * Cut a long text at a sentence or word boundary.
 *
 * A hard `slice` can end a Latin word in the middle; the fragment is then extracted as if it were a
 * name. Ending on the last complete sentence keeps the tail truthful even when the body is long.
 */
function boundedConceptText(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  const head = text.slice(0, MAX_TEXT);
  const breakAt = Math.max(head.lastIndexOf("\n"), head.lastIndexOf("。"), head.lastIndexOf("！"), head.lastIndexOf("？"), head.lastIndexOf("；"), head.lastIndexOf(". "));
  if (breakAt > MAX_TEXT * 0.6) return head.slice(0, breakAt + 1);
  const space = head.lastIndexOf(" ");
  if (space > MAX_TEXT * 0.6) return head.slice(0, space);
  // No boundary at all: at least do not end on half a Latin word.
  return head.replace(/[A-Za-z][A-Za-z0-9-]*$/u, "").trimEnd();
}

/** Matching key: case, spacing, underscores and hyphens are not meaning. */
export function normalize(label: string): string {
  return label
    .toLowerCase()
    .replace(/[_\-]+/g, " ")
    .replace(/[^\p{L}\p{N} ]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/* ── nodes and mentions ─────────────────────────────────────────────────── */

const handle = () => db().db;

interface NodeRow {
  id: string;
  label: string;
  norm: string;
  kind: string;
  aliases: string;
  confirmed: number;
  pinned: number;
  hidden: number;
  created_at: number;
  updated_at: number;
}

interface CountRow extends NodeRow {
  notes: number;
  tasks: number;
  library: number;
  mentions: number;
  last_at: number;
}

function safeJson<T>(raw: string, fallback: T): T {
  try {
    const value = JSON.parse(raw) as T;
    return (value ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function toNode(r: NodeRow & Partial<CountRow>): KeywordNode {
  return {
    id: r.id,
    label: r.label,
    kind: (r.kind as KeywordNode["kind"]) ?? "topic",
    aliases: safeJson<string[]>(r.aliases, []),
    confirmed: r.confirmed === 1,
    pinned: r.pinned === 1,
    hidden: r.hidden === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    notes: r.notes ?? 0,
    tasks: r.tasks ?? 0,
    library: r.library ?? 0,
    mentions: r.mentions ?? 0,
    lastAt: r.last_at ?? 0,
  };
}

function nodeByNorm(norm: string): NodeRow | null {
  return (handle().query("SELECT * FROM kg_node WHERE norm = ?").get(norm) as NodeRow | null) ?? null;
}

/**
 * The node an alias already names.
 *
 * An alias is a surface form the text itself attached to a term, so a later round that writes the
 * English gloss must land on the same node as the Chinese label. The comparison mirrors `normalize`
 * for the two separators an alias can carry.
 */
function nodeByAlias(norm: string): NodeRow | null {
  if (!norm) return null;
  return (handle()
    .query("SELECT * FROM kg_node WHERE EXISTS (SELECT 1 FROM json_each(kg_node.aliases) WHERE lower(trim(replace(replace(json_each.value, '-', ' '), '_', ' '))) = ?) LIMIT 1")
    .get(norm) as NodeRow | null) ?? null;
}

function nodeForLabel(label: string): NodeRow | null {
  const norm = normalize(label);
  return nodeByNorm(norm) ?? nodeByAlias(norm);
}

/**
 * The node a phrase belongs to, created on first sight.
 *
 * Only a person's choice confirms a node; automatic extraction leaves it unconfirmed so the list can
 * keep guesses out of the way until a phrase recurs on its own.
 */
export function ensureNode(label: string, opts: { confirmed?: boolean; kind?: KeywordNode["kind"]; aliases?: string[] } = {}): KeywordNode | null {
  const clean = label.replace(/\s+/g, " ").trim().slice(0, 120);
  const norm = normalize(clean);
  if (!norm) return null;
  // A permanent forget blocks automatic re-extraction. The raw material may still contain the
  // phrase; that does not make it a memory the person asked to keep.
  if (knowledgeForgottenNorm(norm)) return null;
  const now = Date.now();
  const existing = nodeForLabel(clean);
  if (existing && knowledgeForgottenNorm(existing.norm)) return null;
  const provided = (opts.aliases ?? []).map((alias) => alias.replace(/\s+/g, " ").trim()).filter((alias) => alias.length >= 2 && alias.length <= 120 && normalize(alias) !== norm);
  if (existing) {
    // A confirmed node belongs to the person. Classification and aliases learned by a later
    // automatic pass may fill in an unconfirmed node, but they never rewrite a human decision.
    const aliases = safeJson<string[]>(existing.aliases, []);
    const next = existing.confirmed === 1 || opts.confirmed ? 1 : 0;
    const candidates = existing.confirmed === 1 ? [] : [clean, ...provided];
    const merged = [...new Set([...aliases, ...candidates])].filter(Boolean).slice(-24);
    const kind = existing.confirmed === 1 ? existing.kind : opts.kind && existing.kind === "topic" ? opts.kind : existing.kind;
    handle().query("UPDATE kg_node SET kind = ?, confirmed = ?, aliases = ?, updated_at = ? WHERE id = ?").run(kind, next, JSON.stringify(merged), now, existing.id);
    return toNode({ ...existing, kind, confirmed: next, aliases: JSON.stringify(merged), updated_at: now });
  }
  const id = "kg_" + randomBytes(6).toString("hex");
  const kind = opts.kind ?? "topic";
  const aliases = [...new Set([clean, ...provided])].slice(-24);
  handle()
    .query("INSERT INTO kg_node (id, label, norm, kind, aliases, confirmed, pinned, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)")
    .run(id, clean, norm, kind, JSON.stringify(aliases), opts.confirmed ? 1 : 0, now, now);
  return toNode({ id, label: clean, norm, kind, aliases: JSON.stringify(aliases), confirmed: opts.confirmed ? 1 : 0, pinned: 0, hidden: 0, created_at: now, updated_at: now });
}

interface MentionInput {
  snippet?: string;
  title?: string;
  weight: number;
  origin: "person" | "auto";
  ts?: number;
}

/**
 * Records that a concept appeared in a record.
 *
 * The weight only ever rises, and a person's mention replaces an automatic one's snippet: repeating the
 * same answer must not keep lowering the score of something the person confirmed.
 */
export function addMention(nodeId: string, source: KeywordSource["source"], ref: string, input: MentionInput): void {
  handle()
    .query(
      "INSERT INTO kg_mention (node_id, source, ref, title, snippet, weight, origin, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(node_id, source, ref) DO UPDATE SET " +
        "weight = MAX(kg_mention.weight, excluded.weight), " +
        "snippet = CASE WHEN excluded.weight > kg_mention.weight OR (excluded.origin = 'person' AND kg_mention.origin <> 'person') THEN excluded.snippet ELSE kg_mention.snippet END, " +
        "title = CASE WHEN excluded.weight > kg_mention.weight OR kg_mention.title = '' THEN excluded.title ELSE kg_mention.title END, " +
        "origin = CASE WHEN excluded.origin = 'person' THEN 'person' ELSE kg_mention.origin END, " +
        "ts = MAX(kg_mention.ts, excluded.ts)",
    )
    .run(nodeId, source, ref, (input.title ?? "").slice(0, 200), (input.snippet ?? "").slice(0, 400), input.weight, input.origin, input.ts ?? Date.now());
}

function touchMeta(key: string, value: string): void {
  handle().query("INSERT INTO kg_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

function meta(key: string): string | null {
  const row = handle().query("SELECT value FROM kg_meta WHERE key = ?").get(key) as { value?: string } | null;
  return row?.value ?? null;
}

/* ── the offer after each round ─────────────────────────────────────────── */

interface ProposalRow {
  id: string;
  thread_id: number | null;
  task_id: string;
  created_at: number;
  status: "open" | "saved" | "skipped";
  data: string;
}

function proposalRow(id: string): ProposalRow | null {
  return (handle().query("SELECT * FROM kg_proposal WHERE id = ?").get(id) as ProposalRow | null) ?? null;
}

function proposalView(row: ProposalRow): KeywordProposal {
  return {
    id: row.id,
    status: row.status,
    items: safeJson<KeywordProposalItem[]>(row.data, []).map((item) => ({
      label: item.label,
      selected: item.selected !== false,
      known: item.known === true,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.aliases?.length ? { aliases: item.aliases } : {}),
      ...(item.evidence ? { evidence: item.evidence } : {}),
    })),
  };
}

/** The person's own words in that conversation, newest first, bounded. */
function personText(taskId: string, limit = 3): string {
  const rows = handle()
    .query("SELECT text FROM thread WHERE task_id = ? AND author = 'person' AND delivery <> 'suppressed' ORDER BY id DESC LIMIT ?")
    .all(taskId, limit) as { text: string }[];
  return rows.reverse().map((r) => r.text).join("\n");
}

interface KeywordRoundText {
  text: string;
  topic: string;
  authority: "person" | "original";
}

/**
 * The text an offer and its fallback defaults both read. One source, so they cannot disagree.
 *
 * A reading entry supplies `articleText` already built from authorized original evidence; the title
 * still leads it because the title is the round's subject. A normal round reads the person's words
 * and the answer, with the answer's read-back of the question removed.
 */
function keywordRound(task: { title: string; result?: string | null }, asked: string, articleText?: string): KeywordRoundText {
  if (articleText !== undefined) {
    const body = task.title && !articleText.includes(task.title) ? task.title + "\n" + articleText : articleText;
    return { text: body, topic: task.title, authority: "original" };
  }
  const topic = asked.includes(task.title) ? asked : task.title + "\n" + asked;
  // The title is what the round was about, so its words belong to the offer even when the answer
  // drifts to something narrower — but only when it says something the message did not. A title carved
  // out of the message is the message, and counting it twice turns any phrase in it into a recurrence.
  const answer = withoutEcho(boundedConceptText(sanitizeConceptText(task.result ?? "")), task.title, asked);
  return { text: topic + "\n" + answer, topic, authority: "person" };
}

/**
 * Offers up to ten keywords for a finished round, attached to the answer it belongs to.
 *
 * The candidates come from the person's own message and the answer together, and a phrase that already
 * names a known concept is marked `known` so the picker shows it as recognition rather than a new guess.
 * A round that is only an acknowledgement, a review or small talk gets no card: there is nothing new to
 * name, and a picker that always appears is a picker people learn to dismiss.
 */
export function proposeKeywordsFor(taskId: string, threadId: number, articleText?: string): KeywordProposal | null {
  const task = db().task(taskId);
  if (!task) return null;
  const row = db().threadRow(threadId);
  if (row?.pointer?.startsWith("topic:") || task.meta.memorySources || task.meta.triageMode === "ack") return null;
  // An article round is offered from its captured evidence by `indexReading`, never from the brief a
  // model wrote about it. Offering the brief first would fill the card with field labels before the
  // original text even arrives.
  if (articleText === undefined && task.meta.articleReading === "1") return null;
  const asked = personText(taskId);
  const latest = personText(taskId, 1);
  const round = keywordRound(task, asked, articleText);
  const current = articleText === undefined ? latest + "\n" + (task.result ?? "") : round.text;
  if (conceptRoundIsReview(current)) return null;
  const candidates = extractKeywords(round.text, 10, { topic: round.topic, authority: round.authority });
  if (!candidates.length) return null;
  const items: KeywordProposalItem[] = [];
  for (const candidate of candidates) {
    const node = nodeForLabel(candidate.label);
    if (node && node.hidden === 1) continue;
    items.push({
      label: node ? node.label : candidate.label,
      selected: true,
      known: !!node && node.confirmed === 1,
      kind: candidate.kind,
      ...(candidate.aliases.length ? { aliases: candidate.aliases } : {}),
      evidence: {
        source: "task",
        ref: taskId,
        title: task.title,
        snippet: candidate.snippet,
        offset: candidate.offset,
      },
    });
  }
  if (!items.length) return null;
  // Nothing new to confirm: a round that only repeats what the person already saved does not need a
  // card. Known labels stay available in the concept list; they are not offered again as a guess.
  if (items.every((item) => item.known)) return null;
  const prior = articleText ? proposalForRow(threadId) : null;
  if (prior) {
    if (prior.status !== "open") return prior;
    handle().query("UPDATE kg_proposal SET data=? WHERE id=? AND status='open'").run(JSON.stringify(items),prior.id);
    emitRowWithOffer(threadId);
    return { ...prior, items };
  }
  const id = "kp_" + randomBytes(6).toString("hex");
  handle()
    .query("INSERT INTO kg_proposal (id, thread_id, task_id, created_at, status, data) VALUES (?, ?, ?, ?, 'open', ?)")
    .run(id, threadId, taskId, Date.now(), JSON.stringify(items));
  // The answer was published a moment before its offer existed. Re-publishing the row is how an open
  // page learns about it: the offer rides on the message, so no client has to poll for one.
  emitRowWithOffer(threadId);
  return { id, status: "open", items };
}

/** Re-publishes one thread row together with the offer that belongs to it, if any. */
function emitRowWithOffer(threadId: number): void {
  const row = db().threadRow(threadId);
  if (!row) return;
  const proposal = proposalForRow(threadId);
  bus.emit({ type: "thread", updated: true, row: proposal ? { ...row, keywords: proposal } : row });
}

/**
 * Offers keywords for the answers that were given before the offer existed.
 *
 * The offer used to be attached in only some branches, so a brief — the round where the keywords
 * matter most — carried none at all. Those answers are already on screen and cannot be asked again,
 * so the newest few are caught up: bounded, one offer per conversation, and only where the answer is
 * still the last thing said. Nothing is confirmed and no mention is written until a person answers,
 * so a picker nobody wants costs one dismissable line.
 */
export function backfillKeywordOffers(limit = 5): number {
  const rows = handle()
    .query(
      `SELECT th.id AS threadId, th.task_id AS taskId
         FROM thread th JOIN tasks k ON k.id = th.task_id
        WHERE th.author = 'host' AND th.kind = 'report' AND k.status = 'done'
          AND th.delivery <> 'suppressed'
          AND COALESCE(json_extract(k.data, '$.meta.articleReading'), '') <> '1'
          AND th.id = (SELECT MAX(x.id) FROM thread x WHERE x.task_id = th.task_id)
          AND NOT EXISTS (SELECT 1 FROM kg_proposal p WHERE p.thread_id = th.id)
          AND NOT EXISTS (SELECT 1 FROM kg_proposal p WHERE p.task_id = th.task_id)
        ORDER BY th.id DESC LIMIT ?`,
    )
    .all(limit) as { threadId: number; taskId: string }[];
  let made = 0;
  for (const row of rows) if (proposeKeywordsFor(row.taskId, row.threadId)) made += 1;
  return made;
}

/** The offer attached to a thread row, if that answer carried one. */
export function proposalForRow(threadId: number): KeywordProposal | null {
  const row = handle().query("SELECT * FROM kg_proposal WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1").get(threadId) as ProposalRow | null;
  return row ? proposalView(row) : null;
}

/* ── default keywords for an unanswered offer ───────────────────────────── */

/** A default is weaker evidence than a rebuild's automatic mention: it rides on one answer alone. */
const DEFAULT_KEYWORD_WEIGHT = 1.0;
const DEFAULT_KEYWORD_LIMIT = 6;

interface DefaultKeywordRow {
  task_id: string;
  node_id: string;
  norm: string;
  label: string;
  weight: number;
  mention_origin: string | null;
}



function defaultKeywordRows(taskId: string, threadId?: number): DefaultKeywordRow[] {
  const scope = threadId === undefined ? "" : " AND d.thread_id = ?";
  return handle()
    .query(
      "SELECT d.task_id, d.node_id, d.norm, d.label, d.weight, m.origin AS mention_origin " +
        "FROM kg_default_keyword d LEFT JOIN kg_mention m ON m.node_id = d.node_id AND m.source = 'task' AND m.ref = d.task_id " +
        "WHERE d.task_id = ?" + scope,
    )
    .all(...(threadId === undefined ? [taskId] : [taskId, threadId])) as DefaultKeywordRow[];
}

function deleteDefaultMarker(taskId: string, nodeId: string): void {
  handle().query("DELETE FROM kg_default_keyword WHERE task_id = ? AND node_id = ?").run(taskId, nodeId);
}

/** A default mention is removed only while it is still automatic; a person's later choice wins. */
function removeDefaultMention(row: DefaultKeywordRow): void {
  const current = handle()
    .query("SELECT origin FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?")
    .get(row.node_id, row.task_id) as { origin?: string } | null;
  if (!current || current.origin === "person") return;
  handle().query("DELETE FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?").run(row.node_id, row.task_id);
}

/** Removes the marker rows for one report (or one thread), and optionally the auto mentions they created. */
function clearDefaultKeywords(taskId: string, threadId?: number, removeMentions = true): string[] {
  const rows = defaultKeywordRows(taskId, threadId);
  const labels: string[] = [];
  for (const row of rows) {
    if (removeMentions) removeDefaultMention(row);
    deleteDefaultMarker(taskId, row.node_id);
    labels.push(row.label);
  }
  return labels;
}

function removeDefaultForNode(nodeId: string): void {
  const rows = handle()
    .query(
      "SELECT d.task_id, d.node_id, d.norm, d.label, d.weight, m.origin AS mention_origin " +
        "FROM kg_default_keyword d LEFT JOIN kg_mention m ON m.node_id = d.node_id AND m.source = 'task' AND m.ref = d.task_id " +
        "WHERE d.node_id = ?",
    )
    .all(nodeId) as DefaultKeywordRow[];
  for (const row of rows) {
    removeDefaultMention(row);
    deleteDefaultMarker(row.task_id, row.node_id);
  }
}

export interface DefaultKeywordResult {
  taskId: string;
  threadId: number;
  status: "added" | "kept" | "chosen" | "skipped" | "excluded" | "empty";
  /** Defaults active after this call. */
  labels: string[];
  added: string[];
  removed: string[];
}

/**
 * Adds the fallback keywords for a finished conversation report nobody answered.
 *
 * The person still owns the offer. A default is written as an automatic, unconfirmed mention plus a
 * `kg_default_keyword` marker, so the graph can say "inferred from this answer" without presenting it
 * as something the person confirmed. `answerProposal` deletes the defaults that were not kept, turns
 * the kept ones into person mentions, and a skip removes them all. Calling this twice changes nothing.
 */
export function recordDefaultKeywords(taskId: string, threadId: number, opts: { now?: number; limit?: number; articleText?: string } = {}): DefaultKeywordResult | null {
  const task = db().task(taskId);
  const row = db().threadRow(threadId);
  if (!task || !row) return null;
  const empty: DefaultKeywordResult = { taskId, threadId, status: "empty", labels: [], added: [], removed: [] };
  // The legacy automatic index is personal. Project terms stay in their scoped graph.
  if (task.meta.projectBound==='1')return {...empty,status:'excluded'};
  const excluded =
    row.author !== "host" || row.taskId !== taskId || row.delivery !== "sent" || task.parentId || task.meta.mergedInto ||
    (!opts.articleText && (row.kind !== "report" || task.status !== "done" || task.meta.articleReading === "1")) ||
    !!row.pointer?.startsWith("topic:") || !!task.meta.memorySources || task.meta.triageMode === "ack" ||
    !!task.meta.continuityBrief || task.meta.actorScope === "notify";
  if (excluded) return { ...empty, status: "excluded" };
  const proposal = proposalForRow(threadId);
  if (proposal?.status === "skipped" || proposal?.status === "saved") {
    const removed = clearDefaultKeywords(taskId, threadId);
    return { ...empty, status: proposal.status === "skipped" ? "skipped" : "chosen", removed };
  }
  // A fallback is still an offer. A review, an acknowledgement or small talk has nothing new to
  // name, so it gets no defaults even when a report row exists for it.
  const round = keywordRound(task, personText(taskId), opts.articleText);
  const current = opts.articleText === undefined ? personText(taskId, 1) + "\n" + row.text : round.text;
  if (conceptRoundIsReview(current)) return empty;
  let items: KeywordProposalItem[];
  if (proposal && !opts.articleText) items = proposal.items;
  else {
    const created = proposeKeywordsFor(taskId, threadId, opts.articleText);
    if (!created) return empty;
    items = created.items;
  }
  if (!items.some((item) => !item.known)) return empty;
  const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_KEYWORD_LIMIT, 10));
  const now = opts.now ?? row.ts;
  const activeByNorm = new Map<string, DefaultKeywordRow>();
  for (const existing of defaultKeywordRows(taskId)) {
    // A person's choice or a deleted mention has already replaced this marker; do not keep a stale one.
    if (existing.mention_origin !== "auto") {
      deleteDefaultMarker(taskId, existing.node_id);
      continue;
    }
    activeByNorm.set(existing.norm, existing);
  }
  const added: string[] = [];
  const removed: string[] = [];
  const wanted = new Set<string>();
  for (const item of items.slice(0, limit)) {
    const norm = normalize(item.label);
    if (!norm || conceptLabelRejected(item.label)) continue;
    const node = nodeForLabel(item.label);
    const canonicalNorm = node?.norm ?? norm;
    wanted.add(canonicalNorm);
    if (node?.hidden === 1) {
      // Hiding or deleting a concept is a decision the fallback may not undo, including an older
      // default that is still sitting on this report.
      removeDefaultForNode(node.id);
      continue;
    }
    if (node?.confirmed === 1) {
      // A confirmed node does not need an inferred source, and the fallback must not relabel it.
      const marked = activeByNorm.get(canonicalNorm);
      if (marked) deleteDefaultMarker(taskId, marked.node_id);
      continue;
    }
    // Classification and aliases are candidate metadata; `ensureNode` only applies them to a node a
    // person has not confirmed, so a later automatic pass cannot rewrite a human decision.
    const target = node ?? ensureNode(item.label, { kind: item.kind, aliases: item.aliases });
    if (!target || target.hidden) continue;
    const active = activeByNorm.get(canonicalNorm);
    if (active) {
      // The same term said again in a later round belongs to that round. Leaving the old thread id
      // here would make the graph attribute the default to an answer that no longer contains it.
      const label = node?.label ?? active.label;
      const currentNorm = node?.norm ?? active.norm;
      handle()
        .query("UPDATE kg_default_keyword SET thread_id = ?, norm = ?, label = ?, created_at = ? WHERE task_id = ? AND node_id = ?")
        .run(threadId, currentNorm, label, now, taskId, active.node_id);
      continue;
    }
    const mention = handle()
      .query("SELECT origin FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?")
      .get(target.id, taskId) as { origin?: string } | null;
    // An older automatic mention is already in the source chain and is not a new default. A person's
    // mention is the stronger statement and must not be relabelled by this fallback.
    if (mention) continue;
    addMention(target.id, "task", taskId, {
      title: task.title,
      snippet: item.evidence?.snippet ?? "",
      weight: DEFAULT_KEYWORD_WEIGHT,
      origin: "auto",
      ts: now,
    });
    handle()
      .query("INSERT OR REPLACE INTO kg_default_keyword (task_id, thread_id, node_id, norm, label, weight, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(taskId, threadId, target.id, normalize(target.label), target.label, DEFAULT_KEYWORD_WEIGHT, now);
    added.push(target.label);
  }
  // A default that the current offer no longer names (the node was hidden, the offer was trimmed) is
  // not allowed to linger in the source chain.
  for (const existing of defaultKeywordRows(taskId, threadId)) {
    if (wanted.has(existing.norm)) continue;
    if (existing.mention_origin === "auto") {
      handle().query("DELETE FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?").run(existing.node_id, taskId);
      removed.push(existing.label);
    }
    deleteDefaultMarker(taskId, existing.node_id);
  }
  const labels = defaultKeywordRows(taskId, threadId).filter((entry) => entry.mention_origin === "auto").map((entry) => entry.label);
  return {
    taskId,
    threadId,
    status: added.length ? "added" : labels.length ? "kept" : "empty",
    labels,
    added,
    removed,
  };
}

export interface DefaultKeywordBackfill {
  reports: number;
  added: number;
  kept: number;
  skipped: number;
}

/**
 * Catches up finished conversation reports that have no settled keyword offer.
 *
 * Server startup calls this after `backfillKeywordOffers()`. Like that function it is bounded and
 * insert-once: a restart adds no second set of defaults, and a report the person saved or skipped is
 * never touched. The function itself creates an offer when one is missing, so the person can still
 * replace or remove what the fallback wrote.
 */
export function backfillDefaultKeywords(limit = 20, opts: { now?: number } = {}): DefaultKeywordBackfill {
  const rows = handle()
    .query(
      `SELECT th.id AS threadId, th.task_id AS taskId
         FROM thread th JOIN tasks k ON k.id = th.task_id
        WHERE th.author = 'host' AND th.kind = 'report' AND k.status = 'done'
          AND COALESCE(th.delivery, 'sent') <> 'suppressed'
          AND COALESCE(th.pointer, '') NOT LIKE 'topic:%'
          AND th.id = (SELECT MAX(x.id) FROM thread x WHERE x.task_id = th.task_id)
          AND NOT EXISTS (SELECT 1 FROM kg_proposal p WHERE p.task_id = th.task_id AND p.status IN ('saved', 'skipped'))
        ORDER BY th.id DESC LIMIT ?`,
    )
    .all(Math.max(1, Math.min(limit, 200))) as { threadId: number; taskId: string }[];
  const out: DefaultKeywordBackfill = { reports: 0, added: 0, kept: 0, skipped: 0 };
  for (const row of rows) {
    const result = recordDefaultKeywords(row.taskId, row.threadId, opts);
    if (!result || result.status === "excluded" || result.status === "empty") continue;
    out.reports += 1;
    out.added += result.added.length;
    if (result.status === "kept") out.kept += 1;
    if (result.status === "skipped") out.skipped += 1;
  }
  return out;
}

export interface ProposalAnswer {
  /** Every label the person kept, including the pre-selected ones they left alone. */
  selected?: string[];
  /** Labels the person added by hand. Always kept at full weight. */
  custom?: string[];
  /** Labels the person clicked or typed, as opposed to ones that were pre-selected. */
  explicit?: string[];
  skipped?: boolean;
}

/**
 * Records a person's choice.
 *
 * A pre-selected keyword counts, but at 70% of the weight of one the person actually picked or typed:
 * leaving the defaults alone is not the same statement as choosing. That is the whole reason the offer
 * exists — it separates "the machine noticed" from "I say so".
 */
export function answerProposal(id: string, input: ProposalAnswer): KeywordProposal | null {
  const row = proposalRow(id);
  if (!row) return null;
  if (row.status !== "open") return proposalView(row);
  const task = db().task(row.task_id);
  const asked = personText(row.task_id, 6);
  const answer = task?.result ?? "";
  const text = sanitizeConceptText(asked + "\n" + answer);
  const offered = new Map(proposalView(row).items.map((item) => [normalize(item.label), item]));
  const now = Date.now();
  if (input.skipped) {
    clearDefaultKeywords(row.task_id, row.thread_id ?? undefined);
    const items = proposalView(row).items.map(item => ({...item,selected:false}));
    handle().query("UPDATE kg_proposal SET status = 'skipped', data=? WHERE id = ?").run(JSON.stringify(items),id);
  } else {
    const explicit = new Set((input.explicit ?? []).map((label) => normalize(label)));
    const kept = new Map<string, string>();
    for (const label of [...(input.selected ?? []), ...(input.custom ?? [])]) {
      const clean = cleanKnowledgeText(label).replace(/\s+/g, " ").trim().slice(0, 120);
      if (clean) kept.set(normalize(clean), clean);
    }
    // A default the person did not keep leaves the source chain with the marker. A default they kept
    // is converted by the person mention below; the marker goes either way, so the graph stops calling
    // it inferred once the person has spoken.
    for (const fallback of defaultKeywordRows(row.task_id, row.thread_id ?? undefined)) {
      if (!kept.has(fallback.norm)) removeDefaultMention(fallback);
      deleteDefaultMarker(row.task_id, fallback.node_id);
    }
    // A person's kept term is no longer inferred anywhere in this conversation, even when a later
    // round had already taken ownership of the same default.
    for (const norm of kept.keys()) {
      for (const marked of defaultKeywordRows(row.task_id)) {
        if (marked.norm === norm) deleteDefaultMarker(row.task_id, marked.node_id);
      }
    }
    for (const [norm, label] of kept) {
      const item = offered.get(norm);
      const node = ensureNode(label, { confirmed: true, kind: item?.kind, aliases: item?.aliases });
      if (!node) continue;
      const inPersonWords = normalize(asked).includes(norm);
      const base = inPersonWords ? 3 : 1.5;
      const factor = explicit.has(norm) ? 1 : 0.7;
      const at = text.toLowerCase().indexOf(label.toLowerCase());
      addMention(node.id, "task", row.task_id, {
        title: task?.title ?? "",
        snippet: at >= 0 ? sentenceAt(text, at) : "",
        weight: Math.round(base * factor * 100) / 100,
        origin: "person",
        ts: now,
      });
    }
    const items = proposalView(row).items.map(item => ({...item,selected:kept.has(normalize(item.label))}));
    for (const [norm,label] of kept) {
      if (!items.some(item => normalize(item.label) === norm)) items.push({label,selected:true,known:true});
    }
    handle().query("UPDATE kg_proposal SET status = 'saved', data=? WHERE id = ?").run(JSON.stringify(items),id);
  }
  touchKnowledgeEpoch("keyword.review");
  const updated = proposalRow(id)!;
  // Other devices hold the same row; the bus is how a settled offer stops being draggable everywhere.
  // The row goes out with its offer attached, or the settled receipt would be replaced by a bare
  // message on every device that did not answer it.
  if (updated.thread_id) emitRowWithOffer(updated.thread_id);
  return proposalView(updated);
}

/* ── reading ─────────────────────────────────────────────────────────────── */

const COUNTS =
  "SELECT n.*, " +
  "SUM(CASE WHEN m.source = 'note' THEN 1 ELSE 0 END) AS notes, " +
  "SUM(CASE WHEN m.source = 'task' THEN 1 ELSE 0 END) AS tasks, " +
  "SUM(CASE WHEN m.source = 'library' THEN 1 ELSE 0 END) AS library, " +
  "COUNT(m.node_id) AS mentions, " +
  "COALESCE(MAX(m.ts), n.updated_at) AS last_at " +
  "FROM kg_node n LEFT JOIN kg_mention m ON m.node_id = n.id";

/**
 * The list is what a person has agreed to.
 *
 * Automatic extraction cannot tell a concept from a clause: on this host's own record it offers
 * "作模拟数据" and "status" as readily as "PyPSA". So the default list holds confirmed nodes only, and
 * the candidates it could not judge are counted separately and shown behind a toggle.
 */
const DEFAULT_HAVING = "mentions > 0 AND n.confirmed = 1";

/**
 * What makes an unconfirmed candidate worth a row.
 *
 * A host's own record holds hundreds of phrases lifted from news articles, in single use, and a list
 * of all of them buries the twenty that matter. Two reasons survive without a model or a second
 * pass: the phrase recurs in the record, or it reads like a name — an acronym, a capitalised phrase,
 * a hyphenated term. That second test is the same signal the extractor uses to keep a one-off
 * acronym, expressed in SQL because the list is filtered before it is paged.
 */
const NAME_LIKE = "n.label GLOB '[A-Z0-9][A-Z0-9]*' OR instr(n.label, '-') > 0 OR substr(n.label, 2) GLOB '*[A-Z]*'";
const CANDIDATE_HAVING = "mentions > 0 AND (n.confirmed = 1 OR mentions > 1 OR EXISTS (SELECT 1 FROM kg_default_keyword d WHERE d.node_id=n.id) OR " + NAME_LIKE + ")";

export function kgList(opts: { q?: string; sort?: "recent" | "count" | "label"; kind?: string; all?: boolean; limit?: number } = {}): KeywordListView {
  const sort = opts.sort ?? "recent";
  const order = sort === "count" ? "mentions DESC, last_at DESC" : sort === "label" ? "label COLLATE NOCASE ASC" : "last_at DESC";
  // Confirmed concepts show at any count, because a person already said the count is not the point.
  const having = opts.all ? CANDIDATE_HAVING : DEFAULT_HAVING;
  const q = (opts.q ?? "").trim();
  const params: (string | number)[] = [];
  let where = "WHERE n.hidden = 0";
  if (opts.kind) {
    where += " AND n.kind = ?";
    params.push(opts.kind);
  }
  if (q) {
    where += " AND n.label LIKE ? ESCAPE '\\'";
    params.push("%" + q.replace(/[%_\\]/g, (m) => "\\" + m) + "%");
  }
  const rows = handle()
    .query(COUNTS + " " + where + " GROUP BY n.id HAVING " + having + " ORDER BY n.pinned DESC, " + order + " LIMIT ?")
    .all(...params, Math.min(opts.limit ?? LIST_LIMIT, LIST_LIMIT)) as CountRow[];
  // The graph is the governance record. A concept revoked, invalidated or deleted there must leave
  // the old list too; a node the graph has never seen stays visible (RAG fallback).
  let hiddenByGraph = 0;
  let visible = rows;
  try {
    syncLegacyConcepts();
    const states = conceptGraphStates(rows.map((row) => row.id));
    visible = rows.filter((row) => {
      const state = states.get(row.id);
      // `pending_review` is exactly what `all: true` exists to show; the graph only removes objects
      // that a lifecycle decision has taken out of even the candidate list.
      if (!state || state.status === "active" || state.status === "pending_review") return true;
      hiddenByGraph += 1;
      return false;
    });
  } catch {
    visible = rows;
  }
  const total = Math.max(visible.length, ((handle().query("SELECT COUNT(*) AS n FROM (" + COUNTS + " " + where + " GROUP BY n.id HAVING " + having + ")").get(...params) as { n: number } | null)?.n ?? rows.length) - hiddenByGraph);
  // The number the empty state reports and the toggle reveals must match what the toggle actually
  // shows, so it counts under the same rule as the list rather than counting every unconfirmed row.
  const single =
    (handle()
      .query(
        "SELECT COUNT(*) AS n FROM (" + COUNTS + " WHERE n.hidden = 0 AND n.confirmed = 0 GROUP BY n.id HAVING " + CANDIDATE_HAVING + ")",
      )
      .get() as { n: number } | null)?.n ?? 0;
  const generated = Number(meta("rebuilt_at") ?? 0) || null;
  return { nodes: visible.map((r) => toNode(r)), total, truncated: total > visible.length, single, generated };
}

function sourcesFor(nodeId: string, source: KeywordSource["source"], limit: number, stale: Set<string>): KeywordSource[] {
  const rows = handle()
    .query("SELECT source, ref, title, snippet, weight, origin, ts FROM kg_mention WHERE node_id = ? AND source = ? ORDER BY weight DESC, ts DESC LIMIT ?")
    .all(nodeId, source, limit) as { source: string; ref: string; title: string; snippet: string; weight: number; origin: string; ts: number }[];
  // A source that was corrected or withdrawn must not put its old quote back on the detail page.
  return rows.filter((r) => r.weight > 0 && !stale.has(`${nodeId}\u0000${source}\u0000${r.ref}`)).map((r) => ({
    source: r.source as KeywordSource["source"],
    ref: r.ref,
    title: r.title || r.ref,
    snippet: r.snippet,
    weight: r.weight,
    origin: r.origin === "person" ? "person" : "auto",
    ts: r.ts,
  }));
}

/** Calendar months from one timestamp to another, as `YYYY-MM` in the host timezone. */
function monthsBetween(from: number, to: number): string[] {
  const out: string[] = [];
  const start = new Date(from);
  const end = new Date(to);
  const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  while (cursor.getTime() <= end.getTime() && out.length < 60) {
    out.push(cursor.getFullYear() + "-" + String(cursor.getMonth() + 1).padStart(2, "0"));
    cursor.setMonth(cursor.getMonth() + 1);
  }
  return out;
}

export function kgDetail(id: string, limit = 12): KeywordDetail | null {
  const row = handle().query(COUNTS + " WHERE n.id = ? GROUP BY n.id").get(id) as CountRow | null;
  if (!row) return null;
  const node = toNode(row);
  try {
    syncLegacyConcepts();
  } catch {}
  const stale = invalidConceptMentions();
  const notes = sourcesFor(id, "note", limit, stale);
  const tasks = sourcesFor(id, "task", limit, stale);
  const library = sourcesFor(id, "library", limit, stale);
  const relatedRows = handle()
    .query(
      "SELECT b.node_id AS id, n.label AS label, COUNT(*) AS together, n.confirmed AS confirmed " +
        "FROM kg_mention a " +
        "JOIN kg_mention b ON b.source = a.source AND b.ref = a.ref AND b.node_id <> a.node_id " +
        "JOIN kg_node n ON n.id = b.node_id " +
        "WHERE a.node_id = ? AND n.hidden = 0 " +
        "GROUP BY b.node_id ORDER BY n.confirmed DESC, together DESC, n.label ASC LIMIT ?",
    )
    .all(id, limit) as { id: string; label: string; together: number; confirmed: number }[];
  // Only confirmed neighbours. An unconfirmed one is a phrase the extractor noticed, and offering
  // "authors assume" as a related concept is worse than offering nothing: the section is a link list,
  // and every link costs the reader a click to find out it was never a concept.
  const related = relatedRows.filter((row) => row.confirmed === 1).map((r) => ({ id: r.id, label: r.label, together: r.together }));
  const stamps = handle().query("SELECT ts FROM kg_mention WHERE node_id = ? ORDER BY ts").all(id) as { ts: number }[];
  const buckets = new Map<string, number>();
  for (const stamp of stamps) {
    const d = new Date(stamp.ts);
    const key = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  const timeline = monthsBetween(stamps[0]?.ts ?? node.createdAt, stamps.at(-1)?.ts ?? node.lastAt).map((month) => ({ month, count: buckets.get(month) ?? 0 }));
  const openRows = handle()
    .query(
      "SELECT t.id AS id, json_extract(t.data, '$.title') AS title, t.status AS status " +
        "FROM kg_mention m JOIN tasks t ON t.id = m.ref " +
        // Cancelled and failed are not owed work: they were abandoned or broke, and listing them would
        // turn "what this concept still needs" into a history of dead ends.
        "WHERE m.node_id = ? AND m.source = 'task' AND t.status NOT IN ('done', 'cancelled', 'failed') ORDER BY t.updated_at DESC LIMIT 12",
    )
    .all(id) as { id: string; title: string | null; status: string }[];
  const counted = (handle().query("SELECT COUNT(*) AS n FROM kg_mention WHERE node_id = ?").get(id) as { n: number } | null)?.n ?? 0;
  return {
    node,
    notes,
    tasks,
    library,
    related,
    timeline,
    open: openRows.map((r) => ({ id: r.id, title: r.title ?? r.id, status: r.status })),
    truncated: counted > notes.length + tasks.length + library.length,
  };
}

export function kgUpdate(id: string, patch: { label?: string; pinned?: boolean; hidden?: boolean; confirmed?: boolean; kind?: KeywordNode["kind"] }): KeywordNode | null {
  const row = handle().query("SELECT * FROM kg_node WHERE id = ?").get(id) as NodeRow | null;
  if (!row) return null;
  const label = (patch.label ?? row.label).trim().slice(0, 120);
  const norm = patch.label ? normalize(label) : row.norm;
  if (!norm) return toNode(row);
  const clash = nodeByNorm(norm) ?? (patch.label ? nodeByAlias(norm) : null);
  if (clash && clash.id !== id) throw new Error("a concept with that name already exists; open it instead");
  const aliases =
    patch.label && patch.label !== row.label
      ? [...new Set([...safeJson<string[]>(row.aliases, []), row.label])].slice(-24)
      : safeJson<string[]>(row.aliases, []);
  handle()
    .query("UPDATE kg_node SET label = ?, norm = ?, kind = ?, aliases = ?, confirmed = ?, pinned = ?, hidden = ?, updated_at = ? WHERE id = ?")
    .run(
      label,
      norm,
      patch.kind ?? row.kind,
      JSON.stringify(aliases),
      // Confirming from the candidate list is the same act as choosing it after a round: a person
      // saying "yes, this is a concept", which is what separates a node from a guess.
      patch.confirmed === undefined ? row.confirmed : patch.confirmed ? 1 : 0,
      patch.pinned === undefined ? row.pinned : patch.pinned ? 1 : 0,
      patch.hidden === undefined ? row.hidden : patch.hidden ? 1 : 0,
      Date.now(),
      id,
    );
  const updated = toNode(handle().query("SELECT * FROM kg_node WHERE id = ?").get(id) as NodeRow);
  // Hiding is a person's decision. The fallback keywords for this node leave with it, and a later
  // backfill sees `hidden = 1` and does not recreate them.
  if (updated.hidden) removeDefaultForNode(id);
  // A person's action here is binding on the graph too: extraction may not later restore a hidden
  // concept or undo a rename.
  mirrorLegacyConcept(id, { label: updated.label, kind: updated.kind, hidden: updated.hidden, confirmed: updated.confirmed });
  return updated;
}

/* ── rebuilding from the record ──────────────────────────────────────────── */

/**
 * Re-derives mentions from everything the daemon already holds.
 *
 * This is the baseline graph: conversations (the person's messages, the title, the final answer), saved
 * sources and long notes. Proposals are the confirmed layer on top; a bare rebuild never confirms a node,
 * so it can only add candidates the list hides until they recur.
 */
export function kgRebuild(): { artifacts: number; mentions: number; nodes: number; ms: number } {
  const started = Date.now();
  const store = db();
  let artifacts = 0;
  let mentions = 0;
  const touch = (candidate: { label: string; kind?: ConceptKind; aliases?: string[] }, source: KeywordSource["source"], ref: string, title: string, snippet: string, weight: number, ts: number): void => {
    const node = ensureNode(candidate.label, { kind: candidate.kind, aliases: candidate.aliases });
    if (!node) return;
    addMention(node.id, source, ref, { title, snippet, weight, origin: "auto", ts });
    mentions += 1;
  };
  const take = (text: string, limit = MAX_PER_ARTIFACT, opts: { topic?: string; authority?: "person" | "original" | "host" } = {}): Candidate[] => extractKeywords(text, limit, opts);

  for (const task of store.tasks(2000)) {
    if (task.parentId) continue;
    const text = task.title + "\n" + (task.goal ?? "");
    for (const candidate of take(text, 4, { topic: text, authority: "person" })) touch(candidate, "task", task.id, task.title, candidate.snippet, 2, task.updatedAt);
    artifacts += 1;
  }

  const asked = handle()
    .query("SELECT task_id, text, ts FROM thread WHERE author = 'person' AND delivery <> 'suppressed' AND length(text) > 12 ORDER BY id DESC LIMIT 4000")
    .all() as { task_id: string | null; text: string; ts: number }[];
  for (const row of asked) {
    if (!row.task_id) continue;
    const title = store.task(row.task_id)?.title ?? "";
    // The person's own words weigh most: this is the only text that is unambiguously theirs.
    for (const candidate of take(row.text, 5, { topic: row.text, authority: "person" })) touch(candidate, "task", row.task_id, title, candidate.snippet, 3, row.ts);
  }

  const answers = handle()
    .query("SELECT task_id, text, ts FROM thread WHERE COALESCE(pointer, '') NOT LIKE 'topic:%' AND kind = 'report' AND task_id IS NOT NULL AND delivery <> 'suppressed' AND id IN (SELECT MAX(id) FROM thread WHERE kind = 'report' AND task_id IS NOT NULL GROUP BY task_id) LIMIT 4000")
    .all() as { task_id: string; text: string; ts: number }[];
  for (const row of answers) {
    if (store.task(row.task_id)?.meta.memorySources) continue;
    const title = store.task(row.task_id)?.title ?? "";
    for (const candidate of take(row.text, MAX_PER_ARTIFACT, { topic: title, authority: "host" })) touch(candidate, "task", row.task_id, title, candidate.snippet, 1.2, row.ts);
  }

  const saved = handle().query("SELECT id, data, updated_at FROM library").all() as { id: string; data: string; updated_at: number }[];
  for (const row of saved) {
    if (store.savedSource(row.id)?.articleMemory?.status === "disabled") continue;
    let item: { title?: string | null; note?: string; tags?: string[]; authors?: string | null; venue?: string | null } = {};
    try {
      item = JSON.parse(row.data) as typeof item;
    } catch {}
    const text = [item.title ?? "", item.note ?? "", (item.tags ?? []).join(" "), item.authors ?? "", item.venue ?? ""].join("\n");
    const title = item.title ?? "saved source";
    // A tag the person wrote is a concept by naming, not a guess.
    for (const tag of item.tags ?? []) {
      const clean = tag.trim();
      if (clean.length >= 2 && !conceptLabelRejected(clean)) touch({ label: clean, kind: classifyConceptLabel(clean) }, "library", row.id, title, "tag: " + clean, 2.5, row.updated_at);
    }
    for (const candidate of take(text, MAX_PER_ARTIFACT, { topic: item.title ?? "", authority: "original" })) touch(candidate, "library", row.id, title, candidate.snippet, 2, row.updated_at);
    artifacts += 1;
  }

  for (const note of longNotes()) {
    if (!note.recall) continue;
    const text = note.title + "\n" + note.subject + "\n" + note.text;
    const ts = Date.parse(note.updated) || Date.now();
    for (const candidate of take(text, MAX_PER_ARTIFACT, { topic: note.title, authority: "person" })) touch(candidate, "note", note.id, note.title, candidate.snippet, 3, ts);
    artifacts += 1;
  }

  touchMeta("rebuilt_at", String(Date.now()));
  try {
    syncLegacyConcepts();
  } catch {}
  const nodes = (handle().query("SELECT COUNT(*) AS n FROM kg_node").get() as { n: number } | null)?.n ?? 0;
  return { artifacts, mentions, nodes, ms: Date.now() - started };
}

/** Drops every node, mention and offer. The records they were derived from are untouched. */
export function kgReset(): void {
  handle().exec("DELETE FROM kg_proposal; DELETE FROM kg_mention; DELETE FROM kg_node; DELETE FROM kg_meta; DELETE FROM kg_default_keyword; DELETE FROM kg_article_index;");
  try {
    resetLegacyConceptGraph();
  } catch {}
}

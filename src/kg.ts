import { randomBytes } from "node:crypto";
import { bus } from "./bus";
import { longNotes } from "./wake/memory";
import { db } from "./store";
import type { KeywordDetail, KeywordListView, KeywordNode, KeywordProposal, KeywordProposalItem, KeywordSource } from "./types";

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

/** Two-character phrases that carry no information on their own. Longer ones are kept. */
const GENERIC = new Set([
  "我们", "你们", "他们", "它们", "这个", "那个", "这些", "那些", "可以", "需要", "如果", "因为",
  "所以", "但是", "而且", "然后", "就是", "也是", "还是", "只是", "这样", "那样", "什么", "怎么",
  "一个", "一下", "一些", "进行", "通过", "根据", "关于", "对于", "以及", "同时", "目前", "现在",
  "之后", "之前", "时候", "问题", "方法", "结果", "内容", "部分", "情况", "方面", "过程", "作用",
  "影响", "研究", "分析", "数据", "论文", "文章", "实验", "工作", "东西", "事情", "地方", "时间",
  "今天", "昨天", "明天", "第一", "第二", "第三", "最后", "另外", "此外", "因此", "于是", "或者",
  "连接", "关系", "意义", "背景", "重点", "核心", "目标", "结论", "局限", "展望",
  // Verbs that pass the edge test. "决定" and "看" are what a sentence does with a concept, not the
  // concept; on a list of ten they read as if the assistant had not finished the thought.
  "决定", "一起", "显示", "包括", "取决", "意味", "认为", "发现", "提到", "指出", "看到", "看出",
]);

/**
 * Longer phrases that are furniture rather than concepts. Every WeChat article carries "公众号",
 * "原文", "点击" and "关注"; offering them would make the first chip a label for the page.
 */
const GENERIC_ANY = new Set([
  "公众号", "微信", "原文", "作者", "编辑", "审核", "来源", "阅读", "关注", "点击", "图片", "视频",
  "参考", "文献", "正文", "标题", "摘要", "关键词", "编译", "排版", "责编", "转自", "版权",
  // Who said it and how, rather than what it was about: every news round would open with 新华网 and
  // close with 发表重要讲话.
  "新华网", "新浪", "澎湃", "央视", "记者", "报道", "发表", "讲话", "出席", "主持", "致辞", "表示",
  // Abstract nouns. A concept is a thing you would put on a card; "结构" and "水平" are what is said
  // about the thing, and on a list of ten they crowd out the two real terms beside them.
  "组织", "信息", "结构", "功能", "机制", "系统", "状态", "变化", "水平", "程度", "方式", "特征",
  "条件", "情况", "过程", "结果", "差异", "趋势", "范围", "概念", "框架",
  // "综述" is the genre of the thing, not the thing: every literature round would offer it.
  "综述", "评论", "简介", "概述", "导语", "编者",
  // What the brief says when it does not know. A chip reading 未说明 is the record admitting a gap,
  // and it is not a concept anybody chose.
  "未说明", "未提及", "未提供", "不明确", "暂无", "待定", "未知",
]);

const LATIN_STOP = new Set([
  "the", "and", "for", "with", "that", "this", "from", "were", "was", "are", "has", "have", "had",
  "but", "not", "you", "our", "its", "can", "will", "would", "could", "should", "may", "might",
  "also", "than", "then", "them", "they", "there", "here", "what", "when", "where", "which", "who",
  "how", "why", "all", "any", "both", "each", "few", "more", "most", "some", "such", "only", "own",
  "same", "very", "just", "into", "over", "under", "about", "between", "through", "during", "before",
  "after", "above", "below", "out", "off", "again", "once", "used", "using", "use", "get", "got",
  "make", "made", "does", "did", "done", "one", "two", "three", "new", "see", "says", "said", "like",
  "http", "https", "www", "com", "org", "pdf", "html", "doi",
  "status", "page", "try", "error", "file", "text", "code", "done", "work", "task", "note", "line",
  "item", "list", "table", "level", "case", "time", "step", "part", "type", "name", "value", "point",
  "form", "call", "set", "add", "run", "sent", "send", "check", "ready", "start", "stop", "next",
]);

const CJK_RUN = /[\p{Script=Han}]+/gu;
const LATIN_WORD = /[A-Za-z][A-Za-z0-9+#]*(?:-[A-Za-z0-9]+)*/g;

/** Sentence boundaries used to quote the line a concept came from. */
const SENTENCE_END = new Set([..."。！？!?；;\n"]);

export interface Candidate {
  label: string;
  score: number;
  /** The sentence it first appeared in, trimmed. */
  snippet: string;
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
function cjkCandidates(text: string): Candidate[] {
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
  const out: Candidate[] = [];
  for (const term of terms) {
    if (GENERIC.has(term) || GENERIC_ANY.has(term)) continue;
    if (PREDICATE.some((verb) => term.startsWith(verb))) continue;
    if (badEdge(term)) continue;
    if (MEASURE.has(term[0]!) && MEASURE.has(term[term.length - 1]!)) continue;
    const count = counts.get(term)!;
    // One occurrence is not a term, it is a slice of the sentence it sits in: every six-character
    // window of a paragraph occurs exactly once, so without this the longest window always wins and
    // the offer reads "学证据显示皮". A concept comes back; a clause does not.
    if (count < 2) continue;
    // A short window is cheap to repeat by accident: "京举行" comes from 北京举行 and 记者会, and "经济"
    // from 经济工作和 经济定调. Two of those is a coincidence; three starts to be a topic. A longer
    // phrase carries its own evidence, so twice is enough for it.
    if (term.length <= 3 && count < 3) continue;
    // A phrase that is always preceded and followed by the same characters was not used twice, it was
    // copied twice — a brief quotes its article's title, and the whole title line then looks like a
    // recurring concept while "路需要重新绘" is exactly as common as "经典环路需要重新绘制了".
    if (fixedContext(text, term)) continue;
    // 总参谋长埃森科 is a window cut one character short: every occurrence runs on into the same 特.
    // Only the right side can be judged this way. On the left the same test would refuse every compound
    // of a fixed modifier — 经济工作会议 is always preceded by 央 — which is a word, not a cut.
    if (continues.get(term) === count && !nextVaries.has(term)) continue;
    const longer = terms.filter((other) => other.length > term.length && other.includes(term));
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

function latinCandidates(text: string): Candidate[] {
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
    const gap = next ? next.at - (word.at + word.word.length) : 99;
    if (next && usable(next.word) && gap <= 2) add(word.word + " " + next.word, word.at);
    const third = words[i + 2];
    if (next && third && usable(next.word) && usable(third.word) && gap <= 2 && third.at - (next.at + next.word.length) <= 2 && word.word.length + next.word.length >= 9) {
      add(word.word + " " + next.word + " " + third.word, word.at);
    }
  }
  const best = new Map<string, Candidate>();
  for (const entry of counts.values()) {
    const lower = entry.label.toLowerCase();
    const acronym = /^[A-Z0-9]{2,8}$/.test(entry.label);
    const words = entry.label.split(" ");
    // A single lowercase word seen once is almost always part of a sentence ("compares", "approach"),
    // while an acronym seen once is exactly what a reader wants to keep.
    if (!acronym && entry.count < 2) continue;
    // Two or three words in a row are only a term when something marks them as one: they recur, the
    // first word is hyphenated ("single-cell sequencing"), or every word is capitalised as a name.
    // A run of words seen once is a slice of a sentence, exactly like a character window seen once:
    // "cortico-basal ganglia thalamic" and "ganglia thalamic network" are the same four words cut at
    // two different places. A name that matters says itself twice in a brief — once in the title, once
    // in the body — and a name that does not can still be typed by hand.
    if (words.length >= 2 && entry.count < 2) continue;
    const score = (acronym ? 6 : 0) + entry.label.length * (words.length > 1 ? 1.4 : 1) * entry.count;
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

/** The best candidates from one text, best first. Deterministic: same text, same list. */
export function extractKeywords(text: string, limit = 10): Candidate[] {
  // A URL, a DOI suffix, a checksum or an address is not a concept, and every one of them looks
  // like a term to a tokenizer: they are long, they recur, and they are all punctuation to a reader.
  const clean = text
    .replace(/\r\n/g, "\n")
    // An en dash or em dash between two words is a compound name, not a sentence break: the paper
    // writes "cortico-basal ganglia–thalamic network", and splitting there offered the two halves of
    // one title as two separate chips.
    .replace(/[–—]/g, "-")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, " ")
    .replace(/\b\d{4,9}-\d{3,5}-\d{3,5}-[\w-]+\b/g, " ")
    .replace(/\b[0-9a-f]{12,}\b/gi, " ")
    .slice(0, MAX_TEXT);
  if (clean.trim().length < 8) return [];
  const all = [...cjkCandidates(clean), ...latinCandidates(clean)].sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const candidate of all) {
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
    out.push(candidate);
    if (out.length >= limit) break;
  }
  return out;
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
 * The node a phrase belongs to, created on first sight.
 *
 * Only a person's choice confirms a node; automatic extraction leaves it unconfirmed so the list can
 * keep guesses out of the way until a phrase recurs on its own.
 */
export function ensureNode(label: string, opts: { confirmed?: boolean; kind?: KeywordNode["kind"] } = {}): KeywordNode | null {
  const clean = label.replace(/\s+/g, " ").trim().slice(0, 120);
  const norm = normalize(clean);
  if (!norm) return null;
  const now = Date.now();
  const existing = nodeByNorm(norm);
  if (existing) {
    const aliases = safeJson<string[]>(existing.aliases, []);
    const next = existing.confirmed === 1 || opts.confirmed ? 1 : 0;
    const merged = aliases.includes(clean) || clean === existing.label ? aliases : [...aliases, clean].slice(-24);
    handle().query("UPDATE kg_node SET confirmed = ?, aliases = ?, updated_at = ? WHERE id = ?").run(next, JSON.stringify(merged), now, existing.id);
    return toNode({ ...existing, confirmed: next, aliases: JSON.stringify(merged), updated_at: now });
  }
  const id = "kg_" + randomBytes(6).toString("hex");
  handle()
    .query("INSERT INTO kg_node (id, label, norm, kind, aliases, confirmed, pinned, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)")
    .run(id, clean, norm, opts.kind ?? "topic", JSON.stringify([clean]), opts.confirmed ? 1 : 0, now, now);
  return toNode({ id, label: clean, norm, kind: opts.kind ?? "topic", aliases: JSON.stringify([clean]), confirmed: opts.confirmed ? 1 : 0, pinned: 0, hidden: 0, created_at: now, updated_at: now });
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
    items: safeJson<KeywordProposalItem[]>(row.data, []).map((item) => ({ label: item.label, selected: item.selected !== false, known: item.known === true })),
  };
}

/** The person's own words in that conversation, newest first, bounded. */
function personText(taskId: string, limit = 3): string {
  const rows = handle()
    .query("SELECT text FROM thread WHERE task_id = ? AND author = 'person' AND delivery <> 'suppressed' ORDER BY id DESC LIMIT ?")
    .all(taskId, limit) as { text: string }[];
  return rows.reverse().map((r) => r.text).join("\n");
}

/**
 * Offers up to ten keywords for a finished round, attached to the answer it belongs to.
 *
 * The candidates come from the person's own message and the answer together, and a phrase that already
 * names a known concept is marked `known` so the picker shows it as recognition rather than a new guess.
 */
export function proposeKeywordsFor(taskId: string, threadId: number): KeywordProposal | null {
  const task = db().task(taskId);
  if (!task) return null;
  const asked = personText(taskId);
  const answer = (task.result ?? "").slice(0, MAX_TEXT);
  // The title is what the round was about, so its words belong to the offer even when the answer
  // drifts to something narrower — but only when it says something the message did not. A title carved
  // out of the message is the message, and counting it twice turns any phrase in it into a recurrence.
  const lead = asked.includes(task.title) ? asked : task.title + "\n" + asked;
  const text = lead + "\n" + withoutEcho(answer, task.title, asked);
  const candidates = extractKeywords(text, 10);
  if (!candidates.length) return null;
  const items: KeywordProposalItem[] = [];
  for (const candidate of candidates) {
    const node = nodeByNorm(normalize(candidate.label));
    if (node && node.hidden === 1) continue;
    items.push({ label: node ? node.label : candidate.label, selected: true, known: !!node && node.confirmed === 1 });
  }
  if (!items.length) return null;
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
  bus.emit({ type: "thread", row: proposal ? { ...row, keywords: proposal } : row });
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
  const text = asked + "\n" + answer;
  const now = Date.now();
  if (input.skipped) {
    handle().query("UPDATE kg_proposal SET status = 'skipped' WHERE id = ?").run(id);
  } else {
    const explicit = new Set((input.explicit ?? []).map((label) => normalize(label)));
    const kept = new Map<string, string>();
    for (const label of [...(input.selected ?? []), ...(input.custom ?? [])]) {
      const clean = label.replace(/\s+/g, " ").trim().slice(0, 120);
      if (clean) kept.set(normalize(clean), clean);
    }
    for (const [norm, label] of kept) {
      const node = ensureNode(label, { confirmed: true });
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
    handle().query("UPDATE kg_proposal SET status = 'saved' WHERE id = ?").run(id);
  }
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
const CANDIDATE_HAVING = "mentions > 0 AND (n.confirmed = 1 OR mentions > 1 OR " + NAME_LIKE + ")";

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
  const total = (handle().query("SELECT COUNT(*) AS n FROM (" + COUNTS + " " + where + " GROUP BY n.id HAVING " + having + ")").get(...params) as { n: number } | null)?.n ?? rows.length;
  // The number the empty state reports and the toggle reveals must match what the toggle actually
  // shows, so it counts under the same rule as the list rather than counting every unconfirmed row.
  const single =
    (handle()
      .query(
        "SELECT COUNT(*) AS n FROM (" + COUNTS + " WHERE n.hidden = 0 AND n.confirmed = 0 GROUP BY n.id HAVING " + CANDIDATE_HAVING + ")",
      )
      .get() as { n: number } | null)?.n ?? 0;
  const generated = Number(meta("rebuilt_at") ?? 0) || null;
  return { nodes: rows.map((r) => toNode(r)), total, truncated: total > rows.length, single, generated };
}

function sourcesFor(nodeId: string, source: KeywordSource["source"], limit: number): KeywordSource[] {
  const rows = handle()
    .query("SELECT source, ref, title, snippet, weight, origin, ts FROM kg_mention WHERE node_id = ? AND source = ? ORDER BY weight DESC, ts DESC LIMIT ?")
    .all(nodeId, source, limit) as { source: string; ref: string; title: string; snippet: string; weight: number; origin: string; ts: number }[];
  return rows.map((r) => ({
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
  const notes = sourcesFor(id, "note", limit);
  const tasks = sourcesFor(id, "task", limit);
  const library = sourcesFor(id, "library", limit);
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
  const clash = nodeByNorm(norm);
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
  return toNode(handle().query("SELECT * FROM kg_node WHERE id = ?").get(id) as NodeRow);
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
  const touch = (label: string, source: KeywordSource["source"], ref: string, title: string, snippet: string, weight: number, ts: number): void => {
    const node = ensureNode(label);
    if (!node) return;
    addMention(node.id, source, ref, { title, snippet, weight, origin: "auto", ts });
    mentions += 1;
  };
  const take = (text: string, limit = MAX_PER_ARTIFACT): Candidate[] => extractKeywords(text.slice(0, MAX_TEXT), limit);

  for (const task of store.tasks(2000)) {
    if (task.parentId) continue;
    const text = task.title + "\n" + (task.goal ?? "");
    for (const candidate of take(text, 4)) touch(candidate.label, "task", task.id, task.title, candidate.snippet, 2, task.updatedAt);
    artifacts += 1;
  }

  const asked = handle()
    .query("SELECT task_id, text, ts FROM thread WHERE author = 'person' AND delivery <> 'suppressed' AND length(text) > 12 ORDER BY id DESC LIMIT 4000")
    .all() as { task_id: string | null; text: string; ts: number }[];
  for (const row of asked) {
    if (!row.task_id) continue;
    const title = store.task(row.task_id)?.title ?? "";
    // The person's own words weigh most: this is the only text that is unambiguously theirs.
    for (const candidate of take(row.text, 5)) touch(candidate.label, "task", row.task_id, title, candidate.snippet, 3, row.ts);
  }

  const answers = handle()
    .query("SELECT task_id, text, ts FROM thread WHERE kind = 'report' AND task_id IS NOT NULL AND delivery <> 'suppressed' AND id IN (SELECT MAX(id) FROM thread WHERE kind = 'report' AND task_id IS NOT NULL GROUP BY task_id) LIMIT 4000")
    .all() as { task_id: string; text: string; ts: number }[];
  for (const row of answers) {
    const title = store.task(row.task_id)?.title ?? "";
    for (const candidate of take(row.text, MAX_PER_ARTIFACT)) touch(candidate.label, "task", row.task_id, title, candidate.snippet, 1.2, row.ts);
  }

  const saved = handle().query("SELECT id, data, updated_at FROM library").all() as { id: string; data: string; updated_at: number }[];
  for (const row of saved) {
    let item: { title?: string | null; note?: string; tags?: string[]; authors?: string | null; venue?: string | null } = {};
    try {
      item = JSON.parse(row.data) as typeof item;
    } catch {}
    const text = [item.title ?? "", item.note ?? "", (item.tags ?? []).join(" "), item.authors ?? "", item.venue ?? ""].join("\n");
    const title = item.title ?? "saved source";
    // A tag the person wrote is a concept by naming, not a guess.
    for (const tag of item.tags ?? []) {
      const clean = tag.trim();
      if (clean.length >= 2) touch(clean, "library", row.id, title, "tag: " + clean, 2.5, row.updated_at);
    }
    for (const candidate of take(text, MAX_PER_ARTIFACT)) touch(candidate.label, "library", row.id, title, candidate.snippet, 2, row.updated_at);
    artifacts += 1;
  }

  for (const note of longNotes()) {
    const text = note.title + "\n" + note.subject + "\n" + note.text;
    const ts = Date.parse(note.updated) || Date.now();
    for (const candidate of take(text, MAX_PER_ARTIFACT)) touch(candidate.label, "note", note.id, note.title, candidate.snippet, 3, ts);
    artifacts += 1;
  }

  touchMeta("rebuilt_at", String(Date.now()));
  const nodes = (handle().query("SELECT COUNT(*) AS n FROM kg_node").get() as { n: number } | null)?.n ?? 0;
  return { artifacts, mentions, nodes, ms: Date.now() - started };
}

/** Drops every node, mention and offer. The records they were derived from are untouched. */
export function kgReset(): void {
  handle().exec("DELETE FROM kg_proposal; DELETE FROM kg_mention; DELETE FROM kg_node; DELETE FROM kg_meta;");
}

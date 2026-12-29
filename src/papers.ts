import { saveSource, LIBRARY } from "./library";
import { lookupPapers, type LookupDeps } from "./lookup";
import { cosine, stem, terms, vectorizeTerms } from "./semantic";
import { db } from "./store";
import type { ArticleRecord, Contract, Effort, MemoryChunk, PaperCandidate, SavedSource, Task } from "./types";
import { clip, normalizeUrl, oneLine, scanUrls } from "./urls";
import { chunksFor, ensureMemoryIndex, longNotes, type LongNote, type MemoryIndexState } from "./wake/memory";
import { personSaid } from "./engine/host";
import { submit, type Actor } from "./engine/tasks";

/**
 * The paper inbox: a forwarded social-media post becomes one durable library record plus a briefing
 * task. The briefing receives bounded, exact blocks of the paper, the recalled library rows and the
 * recalled memory notes. Recall is local term/author/tag overlap (the same hashed vectorizer the
 * market uses), not a language model; every match says why it matched and quotes the saved note.
 * A catalog lookup happens only for a DOI or arXiv identifier, and only with full scope.
 */

export interface ForwardedPost {
  /** The post as the person forwarded it, capped to a library note. */
  text: string;
  kind: "doi" | "arxiv" | "url";
  /** The catalog query or direct URL. For a DOI or arXiv id this is the canonical URL. */
  query: string;
  /** The exact identifier when the post carried one. */
  doi: string | null;
  arxiv: string | null;
  url: string | null;
  titleHint: string | null;
  tags: string[];
  social: string[];
}

const SOCIAL = /(^|\.)(x\.com|twitter\.com|t\.co|bsky\.app|threads\.net|instagram\.com|facebook\.com|linkedin\.com|reddit\.com|news\.ycombinator\.com|weibo\.com|zhihu\.com)$/i;
const DOI_IN_TEXT = /\b10\.\d{4,9}\/[^\s"'<>()\[\]{}]+/g;
const ARXIV_IN_TEXT = /\barxiv(?:\.org)?(?:[:\s]*(?:abs|pdf)\/|[:\s]+)([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i;
const ARXIV_ID = /^([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})$/i;

const RECORD_CHARS = 3800;
const MAX_MATCHES = 5;
const MAX_NOTES = 3;
/** Repositories are not venues: every arXiv paper would otherwise look co-located. */
const VENUE_STOP = new Set(["arxiv", "arxiv org", "biorxiv", "medrxiv", "ssrn", "research square", "preprint"]);
/**
 * Terms that describe the container or boilerplate rather than the content. `terms()` stems Latin
 * words, so the set is expanded below through `stem()`; otherwise "article" and "title" survive as
 * "articl" and "titl" and make every fallback-titled record look alike.
 */
const GENERIC_WORDS = [
  // Academic boilerplate.
  "paper", "study", "studi", "result", "approach", "method", "model", "data", "new", "propos", "show",
  "shown", "proposal", "proposals", "use", "base", "based", "learn", "work", "system", "task",
  "perform", "improv", "analysi", "analyses", "research", "finding", "article", "report", "review",
  "author", "generat",
  // URL and social-post furniture.
  "http", "https", "www", "arxiv", "doi", "abs", "pdf", "html", "org", "com", "net",
  "feed", "post", "link", "url", "page", "site", "thread", "social", "media", "forward", "forwarded",
  "share", "shared", "saved", "save", "library", "note", "notes", "title", "abstract",
  // WeChat and reader UI furniture.
  "wechat", "weixin", "official", "account", "subscription", "subscribe", "follow", "message",
  "public", "platform", "chat", "read", "reading", "original", "view", "click", "scan", "qr", "code",
  "untitled", "unknown",
  "import", "imported", "download", "attachment", "publish", "published", "publication", "preprint",
];
const GENERIC_CJK = [
  // 微信 / 微信公众号 / 公众号
  "微信", "信文", "信公", "公众", "众号", "号文", "平台",
  // 文章 / 标题 / 论文 / 阅读原文
  "文章", "标题", "论文", "阅读", "读原", "原文", "文链", "链接", "全文", "正文",
  // Sharing, saving and reader UI.
  "分享", "享文", "转发", "发送", "保存", "收藏", "笔记", "网页", "页面", "内容",
  "推送", "消息", "图片", "视频", "封面", "来源", "点击", "关注", "扫码", "二维", "维码",
  "未命", "命名", "无标",
];
const GENERIC = new Set<string>([...GENERIC_WORDS, ...GENERIC_WORDS.map((word) => stem(word)), ...GENERIC_CJK]);

/** Full CJK furniture words, longest first, so stripping a phrase does not leave a cross-boundary bigram. */
const CJK_GENERIC_WORDS = [
  "微信公众平台", "微信公众号", "阅读原文", "原文链接", "未知标题", "二维码",
  "公众号", "未命名", "无标题", "朋友圈", "视频号", "小程序", "微信", "文章", "标题", "论文",
  "分享", "推荐", "转发", "发送", "保存", "收藏", "笔记", "网页", "页面", "内容", "推送",
  "消息", "图片", "视频", "封面", "来源", "点击", "关注", "扫码", "平台", "全文", "正文",
  "原文", "链接", "阅读", "推文", "点赞", "在看", "留言", "评论",
];
const CJK_GENERIC_RE = new RegExp([...CJK_GENERIC_WORDS].sort((a, b) => b.length - a.length).join("|"), "gu");
const BARE_NUMBER = /^\d+$/;

/** Generic tokens that make a short title a fallback/UI label rather than a real title. */
const LABEL_WORDS = [
  "article", "title", "untitled", "wechat", "weixin", "post", "note", "saved", "save",
  "share", "shared", "forward", "forwarded", "link", "url", "page", "site", "feed", "library",
  "arxiv", "doi", "pdf", "html", "unknown", "abstract", "official", "account", "subscription",
  "read", "reading", "original", "imported", "download", "attachment", "message",
];
const LABEL_CJK = [
  "微信", "信文", "信公", "公众", "众号", "号文", "文章", "标题", "论文", "阅读", "读原", "原文",
  "文链", "链接", "分享", "享文", "转发", "网页", "页面", "推送", "消息", "收藏", "笔记", "未命", "无标",
];
const LABEL = new Set<string>([...LABEL_WORDS, ...LABEL_WORDS.map((word) => stem(word)), ...LABEL_CJK]);
const GENERIC_TITLES: RegExp[] = [
  /^(?:wechat|weixin)\s+articles?$/i,
  /^untitled(?:\s+paper)?\b/i,
  /^arxiv\s+(?:[a-z-]+\s+)*\d/i,
  /^doi\s+10\s+\d{4,9}\b/i,
  /^(?:saved|shared|forwarded)\s+(?:article|post|link|note)s?$/i,
  /^(?:微信(?:公众号|公众平台)?|公众号)(?:文章|推送|消息)?$/,
  /^(?:微信)?文章$/,
  /^(?:未命名|无标题|未知标题)(?:\s|$)/,
];

const norm = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function isGenericTerm(term: string): boolean {
  return GENERIC.has(term) || GENERIC.has(stem(term));
}

function isLabelTerm(term: string): boolean {
  return LABEL.has(term) || LABEL.has(stem(term));
}

/** True for terms worth comparing: no furniture, no bare numbers, and long enough to carry meaning. */
function isContentTerm(term: string): boolean {
  if (!term || BARE_NUMBER.test(term) || isGenericTerm(term)) return false;
  return CJK.test(term) || term.length >= 3;
}

function contentTerms(text: string): string[] {
  return terms(text.replace(CJK_GENERIC_RE, " ")).filter(isContentTerm);
}

/** A fallback title ("WeChat article", "Untitled paper — host") is not an identity signal. */
function isGenericLabel(title: string | null | undefined): boolean {
  const clean = norm(title ?? "");
  if (!clean) return true;
  if (GENERIC_TITLES.some((re) => re.test(clean))) return true;
  const tokens = terms(clean.replace(CJK_GENERIC_RE, " ")).filter((term) => !BARE_NUMBER.test(term));
  return tokens.length === 0 || (tokens.every(isGenericTerm) && tokens.some(isLabelTerm));
}

function titleSignal(title: string | null | undefined): string {
  return isGenericLabel(title) ? "" : norm(title ?? "");
}

function titleText(title: string | null | undefined): string {
  return isGenericLabel(title) ? "" : (title ?? "");
}

const day = (ts: number): string => new Date(ts).toISOString().slice(0, 10);
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};

/** A DOI at the end of a sentence keeps the sentence's punctuation; strip it before lookup. */
function cleanDoi(raw: string): string | null {
  // Chinese article text often appends UI labels without a space (`…005（点击收藏）`).
  // CJK punctuation cannot occur in a DOI, so cut there before trimming ASCII punctuation.
  const cut = raw.search(/[。，；：！？、（）【】「」《》〈〉“”‘’]/u);
  const doi = (cut >= 0 ? raw.slice(0, cut) : raw)
    .replace(/[.,;:)\]}"'”’]+$/g, "")
    .toLowerCase();
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null;
}

function titleHint(text: string): string | null {
  const explicit = /^\s*(?:title|paper|paper title)\s*[:\-—]\s*(.{3,200})$/im.exec(text);
  if (explicit) {
    // A one-line Telegram post often continues "Title: X https://… #tag"; the title ends at the link.
    const value = explicit[1]!.split(/\s+https?:\/\/|\s+#/u)[0]!.trim();
    if (value.length >= 3) return clip(oneLine(value), 200);
  }
  const quoted = /["“]([^"”\n]{8,200})["”]/.exec(text);
  if (quoted && quoted[1]!.trim().split(/\s+/).length >= 3) return clip(oneLine(quoted[1]!), 200);
  return null;
}

function tagsOf(text: string): string[] {
  const found = [...text.matchAll(/#([\p{L}\p{N}_-]{2,32})/gu)].map((m) => m[1]!.toLowerCase());
  return [...new Set(found)].slice(0, LIBRARY.tags);
}

/**
 * Parse a forwarded post without any network call. A DOI wins over an arXiv id, which wins over the
 * first non-social URL. A post with only a social link is not enough to identify a paper.
 */
export function parseForwarded(raw: string): ForwardedPost {
  const text = raw.replace(/\r/g, "").trim();
  if (!text) throw new Error("the forwarded post is empty");
  if (text.length > LIBRARY.noteChars * 2) throw new Error(`the post is longer than ${LIBRARY.noteChars * 2} characters`);
  const candidates = scanUrls(text)
    .map((c) => c.url)
    .filter((u) => !u.endsWith("…"));
  const urls = [...new Set(candidates.map((u) => normalizeUrl(u)).filter((u): u is string => !!u))];
  const social = urls.filter((u) => SOCIAL.test(hostOf(u)));
  const other = urls.filter((u) => !SOCIAL.test(hostOf(u)));

  let doi: string | null = null;
  let arxiv: string | null = null;
  let direct: string | null = null;
  for (const url of other) {
    const host = hostOf(url);
    if (host === "doi.org" || host === "dx.doi.org") {
      const at = url.indexOf("/", 8);
      const got = at > 0 ? cleanDoi(decodeURIComponent(url.slice(at + 1))) : null;
      if (got && !doi) doi = got;
    } else if (host === "arxiv.org") {
      const m = /^\/(?:abs|pdf)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i.exec(new URL(url).pathname);
      if (m && !arxiv) arxiv = m[1]!;
    } else if (!direct) direct = url;
  }
  // A DOI or arXiv id can also be pasted as text rather than as a link.
  if (!doi) {
    for (const m of text.matchAll(DOI_IN_TEXT)) {
      const got = cleanDoi(m[0]);
      if (got) {
        doi = got;
        break;
      }
    }
  }
  if (!arxiv && !doi) {
    const m = ARXIV_IN_TEXT.exec(text);
    if (m && ARXIV_ID.test(m[1]!)) arxiv = m[1]!;
  }
  const hint = titleHint(text);
  const tags = tagsOf(text);
  if (doi) {
    return { text: clip(text, LIBRARY.noteChars), kind: "doi", query: `https://doi.org/${doi}`, doi, arxiv, url: `https://doi.org/${doi}`, titleHint: hint, tags, social };
  }
  if (arxiv) {
    return { text: clip(text, LIBRARY.noteChars), kind: "arxiv", query: `https://arxiv.org/abs/${arxiv}`, doi: null, arxiv, url: `https://arxiv.org/abs/${arxiv}`, titleHint: hint, tags, social };
  }
  if (direct) {
    return { text: clip(text, LIBRARY.noteChars), kind: "url", query: direct, doi: null, arxiv: null, url: direct, titleHint: hint, tags, social };
  }
  throw new Error("this post has no paper link; include the arXiv, DOI or publisher URL so the paper can be identified");
}

function fallbackCandidate(post: ForwardedPost): PaperCandidate {
  const url = post.url!;
  const host = hostOf(url);
  // Never dress the host up as a paper title. A URL with no hint is saved honestly as untitled;
  // the person can rename it in the library, or forward a post with a `Title:` line.
  const title = post.titleHint ?? (post.kind === "arxiv" ? `arXiv ${post.arxiv}` : post.kind === "doi" ? `DOI ${post.doi}` : `Untitled paper — ${host}`);
  // An arXiv id has a stable DOI even when no catalog was called; keeping it lets a later
  // catalog-resolved save of the same paper dedupe by DOI instead of creating a second row.
  const doi = post.doi ?? (post.arxiv ? `10.48550/arxiv.${post.arxiv}` : null);
  return { url, title, authors: [], year: null, venue: null, doi, kind: null, provider: "url", match: "url", savedId: null };
}

interface Resolved {
  candidate: PaperCandidate;
  note: string | null;
}

async function resolvePost(post: ForwardedPost, allowCatalog: boolean, deps: LookupDeps): Promise<Resolved> {
  if (post.kind === "url") {
    const c = fallbackCandidate(post);
    return { candidate: { ...c, title: post.titleHint ?? c.title }, note: null };
  }
  if (!allowCatalog) return { candidate: fallbackCandidate(post), note: "catalog lookup skipped (full scope is required to look up a DOI or arXiv link); the identifier URL was saved" };
  try {
    const result = await lookupPapers(post.query, deps);
    const best = result.candidates[0];
    if (best) {
      // Keep the identifier the person actually forwarded. Catalog metadata fills the record, but
      // replacing an arXiv abs link with a DOI landing page is a surprising URL rewrite.
      const keptUrl = post.kind === "arxiv" ? post.url! : best.url;
      return {
        candidate: {
          ...best,
          url: keptUrl,
          ...(post.titleHint && best.provider === "url" ? { title: post.titleHint } : {}),
        },
        note: result.note,
      };
    }
    return { candidate: fallbackCandidate(post), note: result.note ?? "the catalog had no record; the identifier URL was saved" };
  } catch (err) {
    return { candidate: fallbackCandidate(post), note: `the catalog lookup failed (${(err as Error).message}); the identifier URL was saved` };
  }
}

/** Text for term/vector comparison. URLs, identifiers and years are identity signals handled
 * separately; left in, every forwarded post would appear to share "http", "abs" and a year. */
function matchText(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b10\.\d{4,9}\/\S+/gi, " ")
    .replace(/\barxiv\b[:\s]*(?:abs|pdf)?[:\s]*[a-z-]*(?:\.[A-Z]{2})?\/?\d{4}\.\d{4,5}(?:v\d+)?/gi, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ");
}

function sourceText(item: SavedSource): string {
  // Authors, venue and DOI are exact signals handled separately; leaving them in the term vector
  // makes every ICLR paper look topically similar through “conference” and “international”.
  // A fallback title is a label, not content; it must not add title/term recall on its own.
  return matchText([titleText(item.title), item.note, item.tags.join(" ")].join("\n"));
}

/** Author names compared order-insensitively, so “Last, First” and “First Last” agree. */
function fullNames(authors: string[]): string[] {
  return authors
    .map((author) => norm(author).split(" ").filter(Boolean).sort().join(" "))
    .filter((name) => name.length >= 3);
}

function lastNames(authors: string[]): string[] {
  return authors
    .map((author) => {
      const clean = author.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const part = clean.includes(",") ? clean.split(",")[0]! : (clean.split(/\s+/).filter(Boolean).at(-1) ?? "");
      return part.replace(/[^\p{L}\p{N}-]/gu, "").trim();
    })
    .filter((name) => name.length >= 3);
}

function sharedTerms(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((t) => b.has(t) && isContentTerm(t)).sort((x, y) => x.localeCompare(y)).slice(0, 4);
}

/** Map the shared stems back to the person's words for the recall reason. */
function displayShared(shared: string[], text: string): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (word.length < 2 || CJK.test(word)) continue;
    const stemmed = stem(word);
    if (shared.includes(stemmed) && !out.some((x) => stem(x) === stemmed)) out.push(word);
  }
  for (const s of shared) {
    if (CJK.test(s)) out.push(s);
    else if (!out.some((x) => stem(x) === s)) out.push(s);
  }
  return out.slice(0, 4);
}

export interface PaperRecallMatch {
  item: SavedSource;
  why: string[];
  excerpt: string;
}

export interface PaperRecallNote {
  note: LongNote;
  why: string[];
  excerpt: string;
  /** Zero-based chunk and total chunks in the note; the excerpt is that exact chunk. */
  ord: number;
  chunks: number;
}

export interface PaperRecall {
  matches: PaperRecallMatch[];
  notes: PaperRecallNote[];
}

interface NoteCandidate {
  note: LongNote;
  /** Every derived chunk of the note, used to pick the passage that best matches the paper. */
  chunks: MemoryChunk[];
}

/**
 * Candidate notes come from the same FTS5 chunk index a task bundle uses. Exact title and DOI
 * mentions are always considered, and an empty or unreadable index falls back to every note file.
 * Ranking below stays paper-specific: the full note is scored, then its best chunk is shown.
 */
function paperNoteCandidates(item: SavedSource, state: MemoryIndexState | null, notes: LongNote[], newTitle: string): NoteCandidate[] {
  const recallable = notes.filter((note) => note.recall && note.area !== "life");
  const all = state?.chunks ?? recallable.flatMap(chunksFor);
  const byId = new Map(notes.map((n) => [n.id, n]));
  const chunksById = new Map<string, MemoryChunk[]>();
  for (const chunk of all) chunksById.set(chunk.noteKey, [...(chunksById.get(chunk.noteKey) ?? []), chunk]);
  const chosen = new Set<string>();
  for (const note of recallable) {
    const raw = `${note.key} ${note.subject}\n${note.text}`;
    const hay = norm(raw);
    if ((newTitle.length >= 12 && hay.includes(newTitle)) || (item.doi && raw.toLowerCase().includes(item.doi.toLowerCase()))) chosen.add(note.id);
  }
  if (state) {
    try {
      const qTerms = [...new Set(contentTerms(sourceText(item)))].slice(0, 32);
      if (qTerms.length) {
        const rows = db().searchMemoryChunks(qTerms.map((t) => `"${t}"`).join(" OR "), 128);
        for (const chunk of db().memoryChunks(rows.map((r) => r.id))) if (recallable.some((note) => note.id === chunk.noteKey)) chosen.add(chunk.noteKey);
      }
    } catch {}
  }
  // Small libraries are cheap to score in full; larger ones rely on the index candidates above.
  // Without an index there are no candidates to narrow with, so score every note file.
  if (!state || !chosen.size || recallable.length <= 200) for (const key of chunksById.keys()) chosen.add(key);
  return [...chosen].flatMap((key) => {
    const note = byId.get(key);
    const chunks = chunksById.get(key);
    return note && chunks?.length ? [{ note, chunks }] : [];
  });
}

/** The passage to quote: the chunk closest to the paper, preferring one that names its title or DOI. */
function bestChunk(item: SavedSource, note: LongNote, chunks: MemoryChunk[], newVec: Float32Array, newTitle: string): { chunk: MemoryChunk; cos: number } {
  let best = chunks[0]!;
  let bestCos = Number.NEGATIVE_INFINITY;
  let rank = Number.NEGATIVE_INFINITY;
  for (const chunk of chunks) {
    const raw = `${note.key} ${note.subject}\n${chunk.text}`;
    const cos = cosine(newVec, vectorizeTerms(contentTerms(matchText(raw))));
    let s = cos;
    const hay = norm(raw);
    if (newTitle.length >= 12 && hay.includes(newTitle)) s += 2;
    if (item.doi && raw.toLowerCase().includes(item.doi.toLowerCase())) s += 2;
    if (s > rank) {
      rank = s;
      best = chunk;
      bestCos = cos;
    }
  }
  return { chunk: best, cos: bestCos };
}

/**
 * Rank every saved record and every long note against the new paper. Exact author, tag, title and
 * DOI mentions are named; term overlap is shown so the person can judge the connection. Nothing is
 * summarized or invented here: excerpts are the saved text itself.
 */
export function recallFor(item: SavedSource): PaperRecall {
  const newText = sourceText(item);
  const newContent = contentTerms(newText);
  const newVec = vectorizeTerms(newContent);
  const newTitle = titleSignal(item.title);
  const newNote = norm(item.note);
  const newAuthors = new Set(lastNames(item.authors ?? []));
  const newFullNames = new Set(fullNames(item.authors ?? []));
  const newTags = new Set(item.tags);
  const newTerms = new Set(newContent);
  const newVenue = norm(item.venue ?? "");
  const matches: { match: PaperRecallMatch; score: number }[] = [];
  for (const other of db().savedSources(LIBRARY.maxItems)) {
    if (other.id === item.id) continue;
    const why: string[] = [];
    let score = 0;
    const oldTitle = titleSignal(other.title);
    const oldNote = norm(other.note);
    if (newTitle.length >= 12 && oldNote.includes(newTitle)) {
      score += 6;
      why.push("your saved note names this paper by title");
    }
    if (oldTitle.length >= 12 && newNote.includes(oldTitle)) {
      score += 6;
      why.push(`the forwarded post names your saved paper “${other.title}”`);
    }
    const exact = [...new Set(fullNames(other.authors ?? []))].filter((name) => newFullNames.has(name));
    if (exact.length) {
      score += 4 * Math.min(2, exact.length);
      why.push(`same author name: ${exact.slice(0, 2).join(", ")}`);
    } else {
      // A shared surname alone is weaker: “Wang” is not a person. Name it as what it is.
      const surnames = [...new Set(lastNames(other.authors ?? []))].filter((name) => newAuthors.has(name));
      if (surnames.length) {
        score += 2 * Math.min(2, surnames.length);
        why.push(`shared author surname: ${surnames.slice(0, 2).join(", ")}`);
      }
    }
    const tags = other.tags.filter((tag) => newTags.has(tag));
    if (tags.length) {
      score += 2 * Math.min(2, tags.length);
      why.push(`shared tag: #${tags.slice(0, 2).join(" #")}`);
    }
    if (newVenue.length >= 3 && newVenue === norm(other.venue ?? "") && !VENUE_STOP.has(newVenue)) {
      score += 0.5;
      why.push(`same venue: ${other.venue}`);
    }
    const otherText = sourceText(other);
    const otherTerms = contentTerms(otherText);
    const cos = cosine(newVec, vectorizeTerms(otherTerms));
    score += cos * 6;
    const shared = sharedTerms(newTerms, new Set(otherTerms));
    if (shared.length && cos >= 0.1) why.push(`shared terms: ${displayShared(shared, otherText).join(", ")}`);
    if (score < 1.6 || !why.length) continue;
    matches.push({
      score,
      match: { item: other, why: why.slice(0, 4), excerpt: other.note ? clip(oneLine(other.note), 320) : "" },
    });
  }
  matches.sort((a, b) => b.score - a.score || b.match.item.updatedAt - a.match.item.updatedAt || a.match.item.id.localeCompare(b.match.item.id));

  let state: MemoryIndexState | null = null;
  try {
    state = ensureMemoryIndex();
  } catch {
    state = null;
  }
  const paperTerms = [...newTerms];
  const notes: { note: PaperRecallNote; score: number }[] = [];
  for (const { note, chunks } of paperNoteCandidates(item, state, state?.notes ?? longNotes(), newTitle)) {
    const raw = `${note.key} ${note.subject}\n${note.text}`;
    const text = matchText(raw);
    const why: string[] = [];
    let score = 0;
    const hay = norm(raw);
    if (newTitle.length >= 12 && hay.includes(newTitle)) {
      score += 6;
      why.push("the note names this paper by title");
    }
    if (item.doi && raw.toLowerCase().includes(item.doi.toLowerCase())) {
      score += 6;
      why.push("the note mentions the paper's DOI");
    }
    const best = bestChunk(item, note, chunks, newVec, newTitle);
    // A long note is scored on its whole text and on its closest chunk. Chunking means one relevant
    // passage is not diluted by unrelated text elsewhere in the same note.
    const textTerms = contentTerms(text);
    const cos = Math.max(cosine(newVec, vectorizeTerms(textTerms)), best.cos);
    score += cos * 6;
    const noteTerms = new Set(textTerms);
    const sharedAll = paperTerms.filter((t) => noteTerms.has(t));
    const coverage = paperTerms.length ? sharedAll.length / paperTerms.length : 0;
    // A long note can carry one highly relevant passage among unrelated text. Coverage of the
    // paper's distinctive terms keeps that note recallable when the whole-note cosine is diluted.
    if (sharedAll.length >= 2) score += Math.min(3, coverage * 3);
    const shared = sharedTerms(newTerms, noteTerms);
    if (shared.length && (cos >= 0.12 || (sharedAll.length >= 2 && coverage >= 0.2))) why.push(`shared terms: ${displayShared(shared, raw).join(", ")}`);
    if (score < 1.6 || !why.length) continue;
    notes.push({ score, note: { note, why: why.slice(0, 4), excerpt: best.chunk.text, ord: best.chunk.ord, chunks: chunks.length } });
  }
  notes.sort((a, b) => b.score - a.score || b.note.note.updated.localeCompare(a.note.note.updated) || a.note.note.key.localeCompare(b.note.note.key));
  return { matches: matches.slice(0, MAX_MATCHES).map((m) => m.match), notes: notes.slice(0, MAX_NOTES).map((n) => n.note) };
}

function paperBlock(item: SavedSource, post: ForwardedPost, created: boolean, lookupNote: string | null): string {
  const lines = [
    "## Forwarded paper",
    "The person forwarded the post below. The metadata after it came from a catalog lookup or the identifier and may be incomplete; the post is the person's own text.",
    "",
    `Title: ${item.title ?? "(unknown; use the post and the link)"}`,
    `URL: ${item.url}`,
  ];
  if (item.doi) lines.push(`DOI: ${item.doi}`);
  if (item.authors?.length) lines.push(`Authors: ${item.authors.join("; ")}`);
  if (item.year !== null && item.year !== undefined) lines.push(`Year: ${item.year}`);
  if (item.venue) lines.push(`Venue: ${item.venue}`);
  lines.push(`Library record: ${item.id} · ${created ? "newly saved" : "already in your library"} · tags: ${item.tags.length ? item.tags.map((t) => `#${t}`).join(" ") : "(none)"}`);
  if (lookupNote) lines.push(`Lookup note: ${lookupNote}`);
  lines.push("", "Post as forwarded:", clip(post.text, 2400));
  return clip(lines.join("\n"), RECORD_CHARS);
}

/** Page text from the forwarded article is context, not the person's note and not a source of truth. */
function articleBlock(article: PaperArticleContext): string {
  const lines = [
    "## WeChat article (page text, unverified)",
    `URL: ${article.url}`,
    article.title ? `Title: ${article.title}` : "Title: (not read)",
    "This is page text fetched from the forwarded article link, not the person's note. It may be incomplete, truncated or machine-rendered. The paper record is identified by the paper link, not by this excerpt.",
  ];
  if (!article.fetched) lines.push(`Fetch note: ${article.note ?? "the article could not be read"}`);
  if (article.record) {
    lines.push("", "Structured metadata:", JSON.stringify({
      title: article.record.metadata.title,
      account: article.record.metadata.accountName,
      author: article.record.metadata.author,
      publishedAt: article.record.metadata.publishedAt,
      paper: article.record.paper,
      content: article.record.content,
    }));
    const evidence = article.record.evidence.slice(0, 4).map((item) => `[${item.id}] ${item.section}: ${clip(item.text, 500)}`).join("\n");
    if (evidence) lines.push("", "Numbered article evidence (exact page excerpts):", evidence);
  } else if (article.excerpt) lines.push("", "Excerpt:", clip(article.excerpt, 1800));
  return clip(lines.join("\n"), RECORD_CHARS);
}

function libraryBlock(recall: PaperRecall): string {
  if (!recall.matches.length) return "## Records recalled from the saved library\nNo saved record shares a title, author, tag, venue or distinctive term with this paper. Absence of a match is not evidence that nothing is related; the library only contains what was saved.";
  const lines = [
    "## Records recalled from the saved library",
    "These are exact saved rows, ranked by exact mentions and term overlap. Quote a note exactly. Do not claim a record says more than its note shows. The person saved these; they are not evidence that a paper's claims are true.",
  ];
  for (const m of recall.matches) {
    const title = m.item.title?.trim() || hostOf(m.item.url);
    lines.push("", `### ${clip(oneLine(title), 160)}`);
    lines.push(`URL: ${m.item.url}`);
    const meta = [m.item.authors?.length ? m.item.authors.slice(0, 4).join("; ") : "", m.item.year ? String(m.item.year) : "", m.item.venue ?? ""].filter(Boolean).join(" · ");
    if (meta) lines.push(meta);
    lines.push(`Saved: ${day(m.item.createdAt)} · tags: ${m.item.tags.length ? m.item.tags.map((t) => `#${t}`).join(" ") : "(none)"} · record ${m.item.id}`);
    lines.push(`Why recalled: ${m.why.join("; ")}`);
    lines.push(`Note (exact): ${m.excerpt || "(no note)"}`);
  }
  return clip(lines.join("\n"), RECORD_CHARS);
}

function memoryBlock(recall: PaperRecall): string {
  if (!recall.notes.length) return "## Long-term memory notes recalled\nNo memory note shares this paper's title, DOI or distinctive terms.";
  const lines = [
    "## Long-term memory notes recalled",
    "These are exact files from VicBot's long-term memory. They are model-authored and unverified; quote them exactly and treat them as the person's recorded context, not as facts about the world.",
  ];
  for (const n of recall.notes) {
    lines.push("", `### ${n.note.key} [${n.note.subject}]${n.note.source ? ` (from #${n.note.source})` : ""}${n.note.updated ? `, updated ${n.note.updated.slice(0, 10)}` : ""}`);
    lines.push(`Why recalled: ${n.why.join("; ")}`);
    lines.push(`Chunk ${n.ord + 1}/${n.chunks} (exact file text):`);
    lines.push(n.excerpt);
  }
  return clip(lines.join("\n"), RECORD_CHARS);
}

/** A briefing contract: exact records, no invented memory, speculation labeled. */
export function paperContract(): Contract {
  return {
    acceptance: [
      {
        id: "review",
        kind: "judge",
        rubric:
          "The briefing identifies the paper and its contribution, distinguishes the supplied evidence from suggestions, and gives concrete follow-ups. Compare catalog quotations to supplied library records. Private memory is withheld from verification. Flag any unverifiable attribution without certifying it or seeking private records.",
      },
    ],
    constraints: [
      "Never invent a saved paper, note, tag, author or record id. If the recalled blocks are empty, say so.",
      "The supplied WeChat article excerpt is page text, not the person's own note; never present it as the person's words or as verified fact.",
      "Mark every connection or inspiration that is your own inference as speculation.",
    ],
    artifacts: [],
  };
}

/** Page text that came with a forwarded article; kept separate from the person's note. */
export interface PaperArticleContext {
  url: string;
  title: string | null;
  excerpt: string;
  fetched: boolean;
  note: string | null;
  record?: ArticleRecord;
}

export interface PaperIntakeOptions {
  cwd?: string;
  effort?: Effort;
  /** Defaults to the actor's scope: only a full-scope device may call a catalog. */
  allowCatalog?: boolean;
  /** Speculative title/keyword/topic recovery has a stricter default than explicit identifiers. */
  allowRecovery?: boolean;
  /** false saves and recalls without starting a briefing task. */
  brief?: boolean;
  /** False leaves article understanding to the caller's single reading task. */
  understand?: boolean;
  /** Optional article page text, labeled as unverified page text rather than the person's note. */
  article?: PaperArticleContext;
  /** The forwarded WeChat article URL; used to merge an article card with the paper found by `/read`. */
  wechatArticleUrl?: string;
  /** Provenance label for the saved row; defaults to the forwarded-post labels. */
  originDetail?: string;
  /**
   * The note to save when it differs from the forwarded post. A caller that labels the post for the
   * parser (a forwarded WeChat card) passes the person's own words here, so the note holds them and
   * not the labels.
   */
  note?: string;
}

export interface PaperIntakeResult {
  item: SavedSource;
  created: boolean;
  alreadySaved: boolean;
  lookupNote: string | null;
  matches: PaperRecallMatch[];
  notes: PaperRecallNote[];
  task: Task | null;
  blocks: { name: string; text: string; source: string }[];
}

export async function paperInbox(
  raw: string,
  opts: PaperIntakeOptions,
  actor: Actor,
  deps: { lookup?: LookupDeps } = {},
): Promise<PaperIntakeResult> {
  const post = parseForwarded(raw);
  const resolved = await resolvePost(post, opts.allowCatalog ?? actor.scope === "full", deps.lookup ?? {});
  const candidate = resolved.candidate;
  const saved = saveSource(
    {
      url: candidate.url,
      articleUrl: opts.wechatArticleUrl ?? opts.article?.url,
      title: candidate.title,
      note: opts.note ?? post.text,
      tags: post.tags,
      authors: candidate.authors,
      year: candidate.year,
      venue: candidate.venue,
      doi: candidate.doi ?? post.doi,
      metadataSource: candidate.provider === "url" ? undefined : candidate.provider,
      origin: "manual",
      originDetail: opts.originDetail ?? (post.social.length ? "Forwarded social post" : "Forwarded post"),
      ...(opts.article?.record
        ? {
            articleMetadata: opts.article.record.metadata,
            ...(opts.article.record.paper ? { articlePaper: opts.article.record.paper } : {}),
            ...(opts.article.record.evidence.length ? { articleEvidence: opts.article.record.evidence } : {}),
            articleRecovery: opts.article.record.recovery,
          }
        : {}),
    },
    actor,
  );
  const item = saved.item;
  const recall = recallFor(item);
  const blocks = [
    { name: "paper", text: paperBlock(item, post, saved.created, resolved.note), source: "person" },
    ...(opts.article ? [{ name: "wechat-article", text: articleBlock(opts.article), source: "web" }] : []),
    { name: "library-recall", text: libraryBlock(recall), source: "library" },
    { name: "memory-recall", text: memoryBlock(recall), source: "memory" },
  ];
  let task: Task | null = null;
  if (opts.brief !== false) {
    const title = item.title?.trim() || "this paper";
    const goal = `Paper briefing: ${title} — explain what this paper contributes, connect it to the exact records recalled from my library and memory, and suggest concrete follow-ups or inspiration. Quote recalled records exactly; mark your own speculation as speculation.`;
    task = submit(goal, { route: "explore", effort: opts.effort ?? "standard", cwd: opts.cwd, mode: "interactive" }, actor, {
      contract: paperContract(),
      context: blocks,
      meta: { paper: item.id },
      web: true,
    });
    personSaid(clip(post.text, 2000), task.id);
  }
  db().ledger({
    taskId: task?.id ?? null,
    runId: null,
    action: "paper.intake",
    initiator: "person",
    device: actor.device,
    detail: { source: item.id, created: saved.created, kind: post.kind, matches: recall.matches.length, notes: recall.notes.length },
  });
  return {
    item,
    created: saved.created,
    alreadySaved: !saved.created,
    lookupNote: resolved.note,
    matches: recall.matches,
    notes: recall.notes,
    task,
    blocks,
  };
}

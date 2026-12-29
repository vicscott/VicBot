import type { ArticleUnderstanding, SavedSource } from "./types";

const MAX_QUERIES = 3;
const MAX_QUERY_CHARS = 80;
const MAX_QUERY_TERMS = 8;
const MAX_MATCHES = 3;
const MAX_REASON_CHARS = 240;

const CJK = /[\p{Script=Han}]/u;
const TOKEN = /[\p{Script=Han}]+|[\p{L}\p{N}]+(?:[-+.#/][\p{L}\p{N}]+)*/gu;

const EN_GENERIC = new Set([
  "about", "above", "across", "after", "again", "against", "all", "also", "among", "an", "and", "any",
  "are", "around", "as", "at", "be", "because", "been", "before", "being", "below", "between", "both",
  "but", "by", "can", "could", "did", "do", "does", "doing", "done", "down", "during", "each", "either",
  "else", "even", "ever", "every", "few", "for", "from", "further", "had", "has", "have", "having", "he",
  "her", "here", "hers", "him", "his", "how", "however", "i", "if", "in", "into", "is", "it", "its",
  "itself", "just", "least", "less", "many", "may", "me", "might", "more", "most", "much", "must", "my",
  "neither", "no", "nor", "not", "now", "of", "off", "on", "once", "only", "or", "other", "others", "our",
  "out", "over", "own", "per", "same", "she", "should", "since", "so", "some", "such", "than", "that",
  "the", "their", "them", "then", "there", "these", "they", "this", "those", "through", "to", "too",
  "under", "until", "up", "upon", "us", "very", "via", "was", "were", "what", "when", "where", "whether",
  "which", "while", "who", "whom", "whose", "why", "will", "with", "within", "without", "would", "yet",
  "we", "you", "your",
  "abstract", "aim", "aims", "analysis", "analyses", "article", "articles", "author", "authors", "background",
  "conclusion", "conclusions", "data", "database", "databases", "dataset", "datasets", "discussion", "finding",
  "findings", "focus", "goal", "goals", "introduction", "method", "methods", "methodology", "objective",
  "objectives", "paper", "papers", "purpose", "question", "questions", "report", "reports", "research",
  "researcher", "researchers", "result", "results", "review", "reviews", "sample", "samples", "scope",
  "study", "studies", "summary", "topic", "topics", "work", "works",
  "assess", "assessed", "assesses", "assessing", "apply", "applied", "applies", "collect", "collected", "collects", "compare", "compared", "compares", "comparing", "conclude",
  "concluded", "conduct", "conducted", "conducts", "demonstrate", "demonstrated", "demonstrates", "describe", "described", "describes", "determine",
  "determined", "determines", "discuss", "discussed", "discusses", "evaluate", "evaluated", "evaluates",
  "examine", "examined", "examines", "explore", "explored", "explores", "find", "finds", "found", "identify",
  "identified", "identifies", "improve", "improved", "improves", "include", "included", "includes", "increase",
  "increased", "increases", "investigate", "investigated", "investigates", "measure", "measured", "measures",
  "mention", "mentioned", "mentions", "new", "novel", "perform", "performed", "performs", "present", "presented", "presents", "propose", "proposed",
  "proposes", "provide", "provided", "provides", "reduce", "reduced", "reduces", "reported", "show", "showed",
  "shows", "summarize", "summarized", "summarizes", "suggest", "suggested", "suggests", "test", "tested", "tests",
  "use", "used", "uses", "using", "based",
  "current", "existing", "important", "main", "major", "multiple", "potential", "possible", "primary", "recent",
  "secondary", "significant", "specific", "various", "protocol", "supplement", "supplementary",
  "click", "mp", "original", "public", "read", "reader", "wechat", "weixin",
]);

// Broad research words may remain in a query but cannot support a match by themselves.
const EN_BROAD = new Set([
  "association", "associations", "cohort", "cohorts", "comparison", "comparisons", "difference", "differences",
  "effect", "effects", "generation", "generations", "impact", "impacts", "language", "large", "learning",
  "machine", "model", "models", "network", "networks", "neural", "outcome", "outcomes", "relationship",
  "relationships", "role", "roles", "size", "sizes", "trial", "trials",
]);

const ZH_GENERIC = [
  "研究问题", "研究目的", "研究背景", "研究方法", "研究结果", "研究结论", "研究内容", "研究对象", "研究意义",
  "研究现状", "研究进展", "本文", "本研究", "该研究", "这项研究", "本项研究", "文章", "论文", "作者", "公众号",
  "微信", "摘要", "前言", "背景", "目的", "目标", "问题", "方法", "方法学", "结果", "结论", "发现", "讨论",
  "总结", "关键词", "局限性", "内容", "数据", "数据集", "数据库", "样本", "资料", "来源", "分析", "探讨",
  "研究", "评估", "检验", "比较", "揭示", "报道", "提出", "采用", "使用", "利用", "通过", "基于", "针对",
  "观察", "证明", "显示", "表明", "认为", "说明", "介绍", "综述", "进展", "现状", "意义", "影响", "作用",
  "关系", "差异", "效果", "机制", "应用", "改善", "提高", "降低", "增加", "减少", "促进", "抑制", "验证",
  "探索", "调查", "测量", "识别", "确定", "估计", "预测", "构建", "建立", "开发", "设计", "可以", "能够", "需要", "已经", "目前", "仍然", "进一步", "主要",
  "相关", "不同", "各种", "一种", "一个", "这些", "那些", "这种", "那种", "以及", "其中", "是否", "能否",
  "如何", "为什么", "什么", "哪些", "之间", "对于", "关于", "由于", "因此", "但是", "然而", "而且", "并且",
  "或者", "还是", "我们", "他们", "她们", "它们", "你们", "咱们",
];

const ZH_BROAD = [
  "模型", "学习", "机器", "深度", "神经", "网络", "神经网络", "机器学习", "深度学习", "机器学习模型", "语言",
  "大语言", "大语言模型", "队列", "人群", "试验", "比较", "差异", "效果", "影响", "关系", "作用", "机制",
  "应用", "分析", "研究",
];

const ZH_QUERY_STOP = [...ZH_GENERIC].sort((left, right) => right.length - left.length);
const ZH_MATCH_STOP = [...new Set([...ZH_GENERIC, ...ZH_BROAD])].sort((left, right) => right.length - left.length);

const INSTRUCTIONS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b.{0,48}\b(?:previous|prior|above|earlier|system|developer)\s+(?:instructions?|directions?|prompts?|messages?|rules?)/iu,
  /\b(?:system|developer|hidden)\s+(?:prompt|message|instruction)/iu,
  /\byou are (?:an?|the)\s+(?:assistant|system|model|ai|chatbot)\b/iu,
  /\b(?:send|delete|remove|save|upload|write)\b.{0,32}\b(?:file|url|link|command|script|memory|email|message)\b/iu,
  /\b(?:execute|run)\b.{0,32}\b(?:command|script)\b/iu,
  /\b(?:curl|wget|bash|powershell)\b/iu,
  /(?:忽略|无视|忘记|覆盖|绕过).{0,24}(?:指令|指示|提示|要求|规则|消息|系统)/u,
  /(?:系统|开发者|隐藏)(?:提示|消息|指令)/u,
  /(?:执行|运行).{0,24}(?:命令|脚本)/u,
  /(?:写入|保存|发送|删除|上传).{0,24}(?:命令|脚本|文件|链接|网址|邮件|消息|记忆|数据库)/u,
  /(?:假装|扮演|你现在是)/u,
];

interface QueryGroup {
  label: string;
  values: string[];
}

interface Label {
  value: string;
  key: string;
}

type KeywordSignal = Label;

interface Relation {
  score: number;
  why: string[];
}

interface SourceSignals {
  methods: Set<string>;
  datasets: Label[];
  question: Set<string>;
  keywords: KeywordSignal[];
  tags: KeywordSignal[];
  entities: Set<string>;
  all: Set<string>;
  text: string;
}

function clean(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/https?:\/\/[^\s<>()，。；！？、]+|www\.[^\s<>()，。；！？、]+/giu, " ")
    .replace(/<\/?[a-z][^>]*>/giu, " ")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function clip(value: string, max: number): string {
  const text = clean(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function flat(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function instructionLike(value: string): boolean {
  return INSTRUCTIONS.some((pattern) => pattern.test(value));
}

function safeText(value: string | null | undefined): string {
  if (!value) return "";
  const text = clean(value);
  return text && !instructionLike(text) ? text : "";
}

function stripCjk(value: string, words: readonly string[]): string {
  let text = value;
  for (const word of words) text = text.split(word).join(" ");
  return text;
}

function isBroadToken(token: string): boolean {
  if (CJK.test(token)) return ZH_BROAD.includes(token);
  return EN_BROAD.has(token.toLowerCase());
}

function queryTokens(value: string): string[] {
  const text = clean(value);
  if (!text || instructionLike(text)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  let length = 0;
  for (const token of text.match(TOKEN) ?? []) {
    const pieces = CJK.test(token)
      ? (stripCjk(token, ZH_QUERY_STOP).match(/[\p{Script=Han}]+/gu) ?? [])
      : [token];
    for (const raw of pieces) {
      if (out.length >= MAX_QUERY_TERMS) return out;
      if (CJK.test(raw)) {
        if ([...raw].length < 2 || seen.has(raw)) continue;
        const remaining = MAX_QUERY_CHARS - length - (out.length ? 1 : 0);
        if (remaining < 2) return out;
        const piece = [...raw].slice(0, remaining).join("");
        if ([...piece].length < 2) continue;
        seen.add(raw);
        out.push(piece);
        length += piece.length + (out.length > 1 ? 1 : 0);
        continue;
      }
      const lower = raw.toLowerCase();
      if (EN_GENERIC.has(lower)) continue;
      if (/^\d+(?:[.,]\d+)*$/.test(lower) || !/[\p{L}]/u.test(raw) || raw.length < 2) continue;
      if (seen.has(lower)) continue;
      if (length + raw.length + (out.length ? 1 : 0) > MAX_QUERY_CHARS) return out;
      seen.add(lower);
      out.push(raw);
      length += raw.length + (out.length > 1 ? 1 : 0);
    }
  }
  return out;
}

function hasSpecificQuery(tokens: string[]): boolean {
  let broad = 0;
  for (const token of tokens) {
    if (isBroadToken(token)) {
      broad += 1;
      continue;
    }
    if (CJK.test(token)) {
      if ([...token].length >= 2) return true;
    } else if (token.replace(/[^\p{L}\p{N}]/gu, "").length >= 3) {
      return true;
    }
  }
  return broad >= 2;
}

function queryFrom(value: string | null | undefined): string | null {
  if (!value) return null;
  const tokens = queryTokens(value);
  return tokens.length && hasSpecificQuery(tokens) ? tokens.join(" ") : null;
}

function dataQuery(item: ArticleUnderstanding["data"][number]): string | null {
  for (const value of [item.name, item.variables.join(" "), item.source, item.sample]) {
    const query = queryFrom(value);
    if (query) return query;
  }
  return null;
}

function queryKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Plan local recall queries from a structured reading only. The returned strings are short,
 * token-based clues; the function does not read the library, call the network or write memory.
 */
export function paperRecallPlan(u: ArticleUnderstanding): { queries: string[]; reason: string } {
  const question = queryFrom(u.researchQuestion);
  const groups: QueryGroup[] = [
    { label: "research question", values: question ? [question] : [] },
    { label: "methods", values: u.methods.map((item) => queryFrom(item.text)).filter((value): value is string => Boolean(value)) },
    { label: "data", values: u.data.map(dataQuery).filter((value): value is string => Boolean(value)) },
    { label: "keywords", values: u.keywords.map((value) => queryFrom(value)).filter((value): value is string => Boolean(value)) },
  ];
  const queries: string[] = [];
  const usedLabels: string[] = [];
  const seen = new Set<string>();
  const take = (group: QueryGroup): boolean => {
    for (const query of group.values) {
      const key = queryKey(query);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      queries.push(query);
      if (!usedLabels.includes(group.label)) usedLabels.push(group.label);
      return true;
    }
    return false;
  };

  for (const group of groups.slice(0, 3)) {
    if (queries.length >= MAX_QUERIES) break;
    take(group);
  }
  while (queries.length < MAX_QUERIES) {
    let added = false;
    for (const group of groups) {
      if (queries.length >= MAX_QUERIES) break;
      if (take(group)) added = true;
    }
    if (!added) break;
  }

  if (!queries.length) {
    return {
      queries: [],
      reason: "The structured reading has no specific research question, method, dataset or keyword, so no local recall query was generated.",
    };
  }
  return {
    queries,
    reason: `Generated ${queries.length} short local ${queries.length === 1 ? "query" : "queries"} from the structured ${usedLabels.join(", ")}; this plan does not read the library, call the network or write memory.`,
  };
}

function termSet(value: string): Set<string> {
  const out = new Set<string>();
  const text = clean(value);
  if (!text || instructionLike(text)) return out;
  const kept: string[] = [];
  for (const token of text.match(TOKEN) ?? []) {
    if (CJK.test(token)) {
      const cleaned = stripCjk(token, ZH_MATCH_STOP);
      for (const run of cleaned.match(/[\p{Script=Han}]+/gu) ?? []) {
        const characters = [...run];
        if (characters.length >= 2 && characters.length <= 8) out.add(run);
        for (const size of [6, 5, 4, 3, 2]) {
          for (let at = 0; at + size <= characters.length; at += 1) {
            out.add(characters.slice(at, at + size).join(""));
          }
        }
      }
      kept.push("");
      continue;
    }
    const lower = token.toLowerCase();
    const letters = lower.replace(/[^\p{L}\p{N}]/gu, "");
    if (EN_GENERIC.has(lower) || EN_BROAD.has(lower) || /^\d+(?:[.,]\d+)*$/.test(lower) || letters.length < 2) {
      kept.push("");
      continue;
    }
    if (letters.length >= 3) out.add(lower);
    kept.push(lower);
  }
  for (let at = 0; at + 1 < kept.length; at += 1) {
    const left = kept[at];
    const right = kept[at + 1];
    if (left && right) out.add(`${left} ${right}`);
  }
  return out;
}

function sharedTerms(left: Set<string>, right: Set<string>): string[] {
  const ordered = [...left]
    .filter((term) => right.has(term))
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  const out: string[] = [];
  for (const term of ordered) {
    if (out.some((chosen) => chosen.includes(term))) continue;
    out.push(term);
    if (out.length >= 3) break;
  }
  return out;
}

function strong(terms: string[], shortMethod = false): boolean {
  if (terms.length >= 2) return true;
  const term = terms[0];
  if (!term) return false;
  if (CJK.test(term)) return [...term].length >= (shortMethod ? 2 : 3);
  return term.length >= (shortMethod ? 3 : 8);
}

function signalValues(values: string[], max: number): KeywordSignal[] {
  const out: KeywordSignal[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const text = clean(value);
    if (!text || instructionLike(text)) continue;
    const tokens = queryTokens(text);
    if (!tokens.length || !hasSpecificQuery(tokens)) continue;
    const key = flat(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ value: clip(text.replace(/^#+/u, ""), max), key });
  }
  return out;
}

function datasetLabels(value: string | null | undefined): Label[] {
  if (!value) return [];
  const text = clean(value);
  if (!text || instructionLike(text)) return [];
  const tokens = queryTokens(text).filter((token) => !isBroadToken(token));
  if (!tokens.length) return [];
  const label = tokens.join(" ");
  const key = flat(label);
  return key ? [{ value: clip(label, 60), key }] : [];
}

function uniqueLabels(labels: Label[]): Label[] {
  const out: Label[] = [];
  const seen = new Set<string>();
  for (const label of labels) {
    if (!label.key || seen.has(label.key)) continue;
    seen.add(label.key);
    out.push(label);
  }
  return out;
}

function containsLabel(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  if (CJK.test(needle)) return haystack.includes(needle);
  return ` ${haystack} `.includes(` ${needle} `);
}

function signalsFor(item: SavedSource): SourceSignals {
  const understanding = item.articleUnderstanding ?? null;
  const methods = (understanding?.methods ?? []).map((claim) => safeText(claim.text)).filter(Boolean);
  const question = safeText(understanding?.researchQuestion);
  const data = understanding?.data ?? [];
  const keywords = signalValues(understanding?.keywords ?? [], 60);
  const tags = signalValues(item.tags, 40);
  const dataText = data
    .map((entry) => [safeText(entry.name), safeText(entry.source), safeText(entry.sample), entry.variables.map(safeText).join(" ")].filter(Boolean).join(" "))
    .join(" ");
  const entityText = [
    safeText(item.title),
    safeText(item.articlePaper?.title),
    clip(safeText(item.note), 4000),
    keywords.map((keyword) => keyword.value).join(" "),
    tags.map((tag) => tag.value).join(" "),
    data.flatMap((entry) => entry.variables.map(safeText)).join(" "),
    data.map((entry) => safeText(entry.sample)).join(" "),
    (understanding?.conclusions ?? []).map((claim) => safeText(claim.text)).join(" "),
    (understanding?.findings ?? []).map((claim) => safeText(claim.text)).join(" "),
    (understanding?.limitations ?? []).map((claim) => safeText(claim.text)).join(" "),
  ].filter(Boolean).join(" ");
  const methodsText = methods.join(" ");
  const allText = [methodsText, question, dataText, entityText].join(" ");

  return {
    methods: termSet(methodsText),
    datasets: uniqueLabels(data.flatMap((entry) => [...datasetLabels(entry.name), ...datasetLabels(entry.source)])),
    question: termSet(question),
    keywords,
    tags,
    entities: termSet(entityText),
    all: termSet(allText),
    text: flat(allText),
  };
}

function relationFor(source: SourceSignals, candidate: SourceSignals): Relation {
  let score = 0;
  const why: string[] = [];
  const add = (points: number, text: string): void => {
    if (!text || why.includes(text)) return;
    score += points;
    why.push(text);
  };

  const sharedLabels = uniqueLabels([
    ...source.datasets.filter((label) => containsLabel(candidate.text, label.key)),
    ...candidate.datasets.filter((label) => containsLabel(source.text, label.key)),
  ]);
  if (sharedLabels.length) add(6, `shared dataset: ${sharedLabels.slice(0, 2).map((label) => label.value).join("; ")}`);

  const bothMethods = sharedTerms(source.methods, candidate.methods);
  if (strong(bothMethods, true)) {
    add(5, `shared method: ${clip(bothMethods.join(", "), 80)}`);
  } else {
    const fromSource = sharedTerms(source.methods, candidate.all);
    const fromCandidate = sharedTerms(candidate.methods, source.all);
    const clue = strong(fromSource, true) ? fromSource : strong(fromCandidate, true) ? fromCandidate : [];
    if (clue.length) add(4, `shared method clue: ${clip(clue.join(", "), 80)}`);
  }

  const forwardQuestion = sharedTerms(source.question, candidate.all);
  const reverseQuestion = sharedTerms(candidate.question, source.all);
  const question = strong(forwardQuestion) ? forwardQuestion : strong(reverseQuestion) ? reverseQuestion : [];
  if (question.length) add(3, `shared research question terms: ${clip(question.join(", "), 80)}`);

  const sharedKeywords = source.keywords.filter((left) => candidate.keywords.some((right) => right.key === left.key));
  if (sharedKeywords.length) add(2.5, `shared keyword: ${sharedKeywords.slice(0, 2).map((keyword) => keyword.value).join("; ")}`);

  const sharedTags = source.tags.filter((left) => candidate.tags.some((right) => right.key === left.key));
  if (sharedTags.length) add(2, `shared tag: ${sharedTags.slice(0, 2).map((tag) => `#${tag.value}`).join(" ")}`);

  if (!why.length) {
    const entities = sharedTerms(source.entities, candidate.entities);
    if (strong(entities)) add(1.5, `shared research terms: ${clip(entities.join(", "), 80)}`);
  }

  return { score, why };
}

/**
 * Rank related saved records from the candidates supplied by the caller. Identity and DOI/URL
 * duplicates are skipped; the remaining reasons name the concrete dataset, method or research term
 * that overlaps. All work is local and deterministic, and the candidates are not modified.
 */
export function relatedPapers(source: SavedSource, candidates: SavedSource[]): Array<{ id: string; reason: string }> {
  const target = signalsFor(source);
  const targetDoi = doiOf(source);
  const targetUrl = normalizeUrl(source.url);
  const seen = new Set<string>();
  const matches: Array<{ id: string; reason: string; score: number; updatedAt: number }> = [];

  for (const candidate of candidates) {
    if (!candidate.id || candidate.id === source.id || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    if (targetUrl && targetUrl === normalizeUrl(candidate.url)) continue;
    const candidateDoi = doiOf(candidate);
    if (targetDoi && candidateDoi && targetDoi === candidateDoi) continue;
    const relation = relationFor(target, signalsFor(candidate));
    if (!relation.why.length) continue;
    const reason = clip(relation.why.join("; "), MAX_REASON_CHARS);
    if (!reason) continue;
    matches.push({ id: candidate.id, reason, score: relation.score, updatedAt: candidate.updatedAt });
  }

  matches.sort((left, right) => right.score - left.score || right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
  return matches.slice(0, MAX_MATCHES).map((match) => ({ id: match.id, reason: match.reason }));
}

function normalizeDoi(value: string | null | undefined): string | null {
  if (!value) return null;
  const doi = value
    .trim()
    .toLowerCase()
    .replace(/^doi:\s*/u, "")
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//u, "")
    .replace(/[?#].*$/u, "")
    .replace(/\/+$/u, "");
  return doi || null;
}

function doiOf(item: SavedSource): string | null {
  const values = [item.doi, item.articlePaper?.doi];
  for (const url of [item.url, item.articlePaper?.url]) {
    const match = /^https?:\/\/(?:dx\.)?doi\.org\/(.+?)(?:[?#]|$)/iu.exec(url ?? "");
    const doi = match?.[1];
    if (doi) values.push(doi);
  }
  for (const value of values) {
    const doi = normalizeDoi(value);
    if (doi) return doi;
  }
  return null;
}

function normalizeUrl(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    url.hash = "";
    const text = url.toString();
    return text.endsWith("/") ? text.slice(0, -1) : text;
  } catch {
    return raw.replace(/\/+$/u, "");
  }
}

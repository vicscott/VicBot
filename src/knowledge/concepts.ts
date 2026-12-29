/**
 * Concept quality: the vocabulary rules shared by the concept list and the KAG extractor.
 *
 * A phrase can recur in a record and still not be a concept. The same round that names "PiggyBac"
 * also carries "本轮重新检索", "论文标题" and the tail of a cut-off word. Those are the shape of the
 * record, not what it is about. This module owns the one set of rules that decides what may be
 * offered, so the keyword picker and the graph cannot drift apart:
 *
 * 1. Text that is about the work rather than the subject — retrieval status, budgets, protocol
 *    fields, UI hints, citations of a field label — is removed before extraction.
 * 2. A label must be complete (not a prefix or a fragment), domain-shaped or evidence-backed, and
 *    relevant to the topic. A short list of good candidates is preferred to a full list of guesses.
 * 3. A candidate carries a classification, its source aliases and a locatable quote. It is still a
 *    candidate: nothing here confirms a node or writes a human decision.
 *
 * The same rules are applied to a concept offer, an automatic default keyword, the reading entry and
 * the optional model pass, so a label rejected in one place cannot enter through another.
 */

import { cleanKnowledgeText } from "./text";

/* ── vocabulary the extractor already knew ─────────────────────────────── */

/** Two-character phrases that carry no information on their own. Longer ones are kept. */
export const GENERIC = new Set([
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
  // A question is not a term. "如何" and "是否" are how a round asks, not what it is about.
  "如何", "是否", "为什么", "为何", "哪些", "哪个", "多少",
]);

/**
 * Longer phrases that are furniture rather than concepts. Every WeChat article carries "公众号",
 * "原文", "点击" and "关注"; offering them would make the first chip a label for the page.
 */
export const GENERIC_ANY = new Set([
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
  // Reading and conversation furniture. These are labels on a report, not subjects in it.
  "论文标题", "公众号标题", "研究问题", "研究方法", "研究数据", "主要发现", "资料缺口", "缺口",
  "阅读范围", "期刊", "年份", "第一作者", "通讯作者", "第一单位", "单位", "待确认论文", "论文检索",
  "记忆", "开头", "本轮", "下一轮", "上一轮", "本轮重新检索", "重新检索", "检索过程", "检索范围",
  "检索状态", "检索结果", "搜索结果", "查询结果", "操作状态", "操作失败", "失败", "错误", "异常",
  "预算", "余额", "上限", "费用", "成本", "调用", "调用次数", "超时", "重试", "排队", "等待",
  "完成", "处理中", "协议", "接口", "字段", "版本", "模型调用", "工具调用", "请求", "响应",
  "提示", "按钮", "卡片", "界面", "备注", "注",
]);

/** Words that are grammar in an English sentence rather than a term. */
export const LATIN_STOP = new Set([
  "against", "among", "without", "throughout", "across", "whether", "although", "because",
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
  // Report and protocol furniture that used to look like a word.
  "retrieval", "search", "query", "fetch", "load", "write", "written", "failed", "failure", "budget",
  "quota", "retry", "timeout", "pending", "running", "saved", "source", "sources", "reply", "verdict",
  "http", "json", "tool", "function", "schema", "prompt", "token", "endpoint", "protocol", "api",
]);

/**
 * Domain endings that make a one-off phrase a term rather than a slice of a sentence.
 *
 * A recurring phrase earns a candidate by recurrence alone. A phrase seen once has no such evidence,
 * so it needs the shape of a term: "泛基因组" ends like a field's vocabulary, while "结果" and
 * "实验方法" are exactly the generic words a sentence is made of.
 */
export const CJK_TECHNICAL_SUFFIXES = [
  "基因组", "转录组", "蛋白质组", "蛋白组", "代谢组", "微生物组", "表观组", "宏基因组",
  "组学", "测序", "图谱", "数据库", "数据集", "算法", "模型", "网络", "通路", "变异",
  "突变", "表达", "调控", "免疫", "蛋白", "酶", "受体", "抗体", "神经元", "突触",
  "芯片", "优化", "采样", "推断", "识别", "分割", "聚类", "回归", "分类", "检索",
  "生成", "推理", "嵌入", "向量", "张量", "梯度",
];

/**
 * Named terms that are concepts on one occurrence.
 *
 * Recurrence is the general signal. These are the exceptions a domain text states once and still
 * expects a reader to keep: a compound whose parts are ordinary words ("图结构泛基因组") is not a
 * different term just because the article mentions it once.
 */
export const CJK_TECHNICAL_EXACT = new Set([
  "泛基因组", "宏基因组", "单倍型", "结构变异", "单细胞测序", "转座元件", "表观基因组", "转录组学", "蛋白质组学",
  "基因组", "转录组", "蛋白组", "蛋白质", "代谢组", "微生物组", "测序", "算法", "模型", "图谱",
  "突变", "通路", "受体", "抗体", "蛋白", "酶",
  // A graph pangenome and speciation are standard research terms, not slices of the sentence that
  // happens to carry them. A title that asks what colour development does to speciation still names
  // the entities the round is about.
  "图结构泛基因组", "物种形成",
]);

export function cjkTechnical(term: string): boolean {
  if (term.length < 3 || term.length > 16) return false;
  if (CJK_TECHNICAL_EXACT.has(term)) return true;
  if (term.length < 4) return false;
  return CJK_TECHNICAL_SUFFIXES.some((suffix) => term.endsWith(suffix));
}

const LATIN_TECHNICAL_EXACT = new Set([
  "pangenome", "metagenome", "hologenome", "transcriptome", "transcriptomics", "proteome",
  "proteomics", "metabolome", "metabolomics", "microbiome", "microbiomics", "methylome",
  "epigenome", "phenome", "regulome", "interactome", "exposome", "genomics", "genome",
  "singlecellsequencing", "perturbseq",
]);

const LATIN_TECHNICAL_ENDING = /(?:genome|genomic|genomics|transcriptome|transcriptomics|proteome|proteomics|metabolome|metabolomics|microbiome|microbiomics|methylome|epigenome|phenome|regulome|sequencing|algorithm|database|dataset|pipeline|workflow|seq)$/i;

/** Gene/protein names carry a capital and a number: CD4, IL-6, CAS9. */
const LATIN_GENE = /^[A-Z][A-Za-z]{0,5}-?\d+[A-Za-z]?$/;

/** A camel-case name is a name, not the sentence around it: PiggyBac, PyPSA, WeChat. */
const LATIN_CAMEL = /^[A-Z][a-z]+(?:[A-Z][a-z0-9]*)+$/;

export function latinTechnical(label: string): boolean {
  if (/^[A-Z0-9]{2,8}$/.test(label)) return true;
  if (LATIN_GENE.test(label)) return true;
  if (LATIN_CAMEL.test(label)) return true;
  const lowered = label.toLowerCase();
  const flat = lowered.replace(/[\s-]+/g, "");
  if (LATIN_TECHNICAL_EXACT.has(flat)) return true;
  const words = lowered.split(/[\s-]+/).filter(Boolean);
  if (!words.length) return false;
  const last = words.at(-1)!;
  const strong = LATIN_TECHNICAL_EXACT.has(last) || LATIN_TECHNICAL_ENDING.test(last);
  if (!strong) return false;
  if (words.length === 1) return true;
  // "ATAC-seq" is one hyphenated token, not a sentence of words; its tail already made it strong.
  if (!label.includes(" ") && label.includes("-")) return true;
  // A run of words is a term only when its head is a compound too. "single-cell sequencing" is one
  // term; "compares pipelines Perturb-seq" is a sentence slice whose tail happens to look technical.
  return words[0]!.includes("-") && !LATIN_STOP.has(words[0]!);
}

/* ── scientific classification and aliases ─────────────────────────────── */

export type ConceptKind = "topic" | "method" | "dataset" | "tool" | "person" | "venue" | "field" | "gene" | "species" | "protein";

export const CONCEPT_KINDS: readonly ConceptKind[] = ["topic", "method", "dataset", "tool", "person", "venue", "field", "gene", "species", "protein"];

/**
 * The closest scientific category the label's own shape supports, or `topic` when the shape says
 * nothing. This is a hint on a candidate, never a claim: a person can change it on the concept page.
 */
export function classifyConceptLabel(label: string): ConceptKind {
  const clean = label.trim();
  if (!clean) return "topic";
  if (LATIN_GENE.test(clean) || LATIN_CAMEL.test(clean) || /(?:基因|转座子|转座元件)$/u.test(clean)) return "gene";
  if (/(?:蛋白|酶|受体|抗体)$/u.test(clean)) return "protein";
  if (/^[A-Z][a-z]{2,}\s+[a-z]{2,}$/u.test(clean)) return "species";
  if (/(?:测序|算法|模型|聚类|回归|分类|推断|识别|分割|优化|采样|组装|编辑)$/u.test(clean) || /(?:seq|algorithm|model|pipeline|workflow|analysis)$/i.test(clean)) return "method";
  if (/(?:数据集|数据库|图谱|队列|图集)$/u.test(clean) || /(?:dataset|database|atlas)$/i.test(clean)) return "dataset";
  if (/(?:组学)$/u.test(clean)) return "field";
  if (/(?:实验室|大学|研究所|学院|医院|研究院)$/u.test(clean)) return "venue";
  return "topic";
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function usableAlias(value: string, label: string): boolean {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length < 2 || clean.length > 80) return false;
  if (clean.toLowerCase() === label.toLowerCase()) return false;
  if (/[\u0000-\u001f\u007f]/u.test(clean)) return false;
  if (/^(?:https?:\/\/|www\.)/i.test(clean)) return false;
  if (GENERIC.has(clean) || GENERIC_ANY.has(clean)) return false;
  return true;
}

/**
 * Surface forms the text itself attaches to a term.
 *
 * Two forms are evidence, not inference: a parenthetical gloss ("图结构泛基因组（graph pangenome）")
 * and a spelling variant ("pan-genome" beside "pangenome"). Anything else — a translation from
 * memory, a similar title — is an identity decision and belongs to a person.
 */
export function conceptAliases(label: string, text: string): string[] {
  const out: string[] = [];
  const keep = (value: string): void => {
    const clean = value.replace(/\s+/g, " ").trim();
    if (usableAlias(clean, label) && !out.some((entry) => entry.toLowerCase() === clean.toLowerCase())) out.push(clean);
  };
  if (!label || !text) return out;
  const escaped = escapePattern(label);
  for (const match of text.matchAll(new RegExp(`${escaped}\\s*[（(]\\s*([^）)\\n]{2,80}?)\\s*[）)]`, "gu"))) keep(match[1]!);
  for (const match of text.matchAll(new RegExp(`([^\\s，,。；;（(]{2,80}?)\\s*[（(]\\s*${escaped}\\s*[）)]`, "gu"))) keep(match[1]!);
  if (/[A-Za-z]/.test(label) && /[\s-]/.test(label)) {
    for (const variant of [label.replace(/[\s-]+/g, ""), label.replace(/\s+/g, "-"), label.replace(/-/g, " ")]) {
      if (variant !== label && text.includes(variant)) keep(variant);
    }
  }
  return out.slice(0, 4);
}

/* ── what is not a concept ─────────────────────────────────────────────── */

/**
 * The sentence is about the work, not the subject.
 *
 * These patterns are start-anchored and specific on purpose. A scientific sentence may contain
 * "状态", "检索" or "失败"; "检索增强生成" is a term, while "检索结果" is a receipt. Deleting every
 * sentence that contains a word would lose the article with the status line.
 */
const STATUS_START = /^(?:https?:\/\/|www\.|```|\{|\}|\[[^\]]*\]\s*[:：]|json\b|api\b|tool[_-]?call|function[_-]?call|schema\b|prompt\b|token\b|status\b|error\b|verdict\b|retrieval\b|search\s+(?:results?|status)\b|saved\s+sources?\b|query\b|fetch(?:ed|ing)?\b|load(?:ed|ing)?\b|writ(?:e|ten|ing)\b|budget\b|quota\b|retry\b|timeout\b|pending\b|running\b|done\b)/iu;

const WORK_START = /^(?:本轮(?:重新)?(?:检索|搜索|查询|召回)|这一轮|上一轮|下一轮|重新(?:检索|搜索|查询)|检索(?:过程|范围|状态|结果|到|中|后|：|:)|搜索(?:过程|结果|到|中|后|：|:)|查询(?:过程|结果|到|中|后|：|:)|资料库(?:共|中|里)|数据库(?:共|中|里)|已(?:保存|收录|加载|完成|缓存|记录|同步|处理|检索|读取|更新|删除|记忆|收藏)|正在(?:检索|搜索|查询|加载|保存|处理|读取|生成|调用|连接|重试)|当前(?:任务|状态|进度|轮次|版本|模型|接口|协议)|系统(?:状态|提示|消息|错误)|服务(?:状态|异常|不可用)|任务(?:状态|进度|失败|完成)|操作(?:失败|成功|状态|结果)|请求(?:失败|超时|参数|状态)|响应(?:状态|超时|错误|结果)|调用(?:失败|超时|次数|模型|工具|结果)|模型(?:调用|请求|响应|输出)|工具调用|接口(?:调用|错误|协议|字段)|协议(?:错误|版本|字段)|(?:资料缺口|缺口|论文标题|公众号标题|研究问题|研究方法|研究数据|主要发现|局限(?:与未核实信息)?|记忆|阅读范围|期刊与年份|作者|单位|来源|摘要|关键词|开头)\s*[：:]|(?:失败|错误|异常|超时|预算|余额|上限|费用|成本|排队|等待|重试|完成|结束|开始|停止|返回)(?=[\s：:，,。]|$)|生成完成|以下是|下面是|如上|如下|见上|见下|注[:：]|备注[:：])/u;

const UI_START = /^(?:点击|请点击|回复[「“]|选择|输入|发送|查看|打开|扫码|扫描二维码|关注|分享|收藏|点赞|在看|长按|复制|刷新|返回|继续|关闭|提示|按钮|卡片|滑|下拉|上方|下方|右上|左下|界面|预览|原文链接)/u;

const QUESTION_MARK = /(?:如何|怎么|怎样|是否|为何|为什么|什么|哪些|哪个|多少|能否|可否|何时|请问)|[?？]\s*$/u;


function sentencesOf(line: string): string[] {
  return line
    .split(/(?<=[。！？!?；;\n])|(?<=\.)\s+(?=[A-Z])/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

function stripMarkup(line: string): string {
  return line
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/gu, " ")
    .replace(/\*\*|__|`{1,3}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * The text a concept may be taken from.
 *
 * Cleaning is deliberately conservative: it removes work-state lines, protocol and UI sentences,
 * field labels that a brief puts in front of substantive content, citations and the tail of an
 * obviously cut-off word. It keeps the prose, numbers, names and punctuation that a concept lives in.
 * Idempotent: cleaning already-cleaned text returns it unchanged.
 */
export function sanitizeConceptText(raw: string): string {
  if (!raw) return "";
  const cleaned = cleanKnowledgeText(raw).replace(/[–—]/g, "-");
  const out: string[] = [];
  let fenced = false;
  for (const original of cleaned.split(/\r?\n/)) {
    let line = original.trim();
    if (!line) continue;
    if (/^```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    // A field label on a brief: keep the value of a substantive field, drop metadata and gaps.
    const field = /^(?:[-*+]\s+)?\*\*(.+?)\*\*\s*[：:]?\s*(.*)$/u.exec(line);
    if (field) {
      const label = field[1]!.trim();
      const value = stripMarkup(field[2] ?? "");
      if (/^(?:论文标题|公众号标题|Paper title|WeChat article|阅读范围|期刊与年份|Publication|论文作者|Paper authors|第一作者与通讯作者|First and corresponding authors|第一单位|First affiliation|来源|Source|记忆|Memory|关键词|Keywords|待确认论文|Possible papers|论文检索|Paper search|公众号署名与日期|WeChat byline and date|资料缺口|缺口|Gaps?)$/iu.test(label)) continue;
      if (/^(?:结论|主要结论|结果|主要结果|研究问题|研究方法|方法|研究数据|数据|主要发现|发现|局限(?:与未核实信息)?|公众号评论|点评|VicBot 点评|摘要|正文|要点|关键发现)$/iu.test(label)) {
        line = value;
        if (!line) continue;
      } else {
        line = stripMarkup(line);
      }
    } else {
      line = stripMarkup(line);
    }
    // A Latin token followed by an ellipsis was cut by a display limit. "Pigg…" is not PiggyBac;
    // removing the fragment is better than offering a word that does not exist.
    line = line.replace(/\b[A-Za-z][A-Za-z0-9-]*(?:…|\.\.\.)/gu, " ");
    if (!line) continue;
    const kept: string[] = [];
    for (const sentence of sentencesOf(line)) {
      if (STATUS_START.test(sentence) || WORK_START.test(sentence) || UI_START.test(sentence)) continue;
      kept.push(sentence);
    }
    if (kept.length) out.push(kept.join(""));
  }
  return out.join("\n").replace(/[ \t]+/gu, " ").trim();
}

/** True when a text still carries enough wording to talk about; status-only rounds do not. */
export function conceptTextSubstantial(text: string): boolean {
  const clean = sanitizeConceptText(text);
  if (!clean) return false;
  // A short round that names a real term is substantive even when it has fewer than eight Han
  // characters. "泛基因组" alone is a topic; "好的" alone is not.
  for (const term of CJK_TECHNICAL_EXACT) if (term.length >= 3 && clean.includes(term)) return true;
  for (const word of clean.match(/[A-Za-z][A-Za-z0-9+#-]*/g) ?? []) if (word.length >= 3 && latinTechnical(word)) return true;
  const han = (clean.match(/[\p{Script=Han}]/gu) ?? []).length;
  const latin = (clean.match(/[A-Za-z]{3,}/g) ?? []).length;
  return han >= 8 || latin >= 2;
}

const CHATTER = /^(?:好的?|好呀|收到|谢谢|感谢|明白(?:了)?|了解(?:了)?|知道(?:了)?|行|可以|嗯+|哦+|ok(?:ay)?|sure|thanks?|thank you|got it|great|fine|nice|cool|哈哈+|是的|对的|没错|没问题|继续|再来|换一个|不用(?:了)?|算了|先这样|辛苦了|你好|您好|在吗|怎么样|如何|什么|为什么|好吧|请继续|继续吧|接着来|然后呢|还有呢|看看|看一下|读一下|继续看)[\s。！？!?，,、~～]*$/iu;

const REVIEW_ASK = /^(?:请?(?:回顾|总结|复盘|复习|复述|重复|再说)(?:一下|一遍|下|一次)?)/u;

/**
 * A round that is only a review, an acknowledgement or small talk has nothing new to name.
 *
 * The test is about the current turn, not the whole conversation: a person who says "好的" after a
 * long answer has already been offered the concepts of that answer.
 */
export function conceptRoundIsReview(text: string): boolean {
  const clean = sanitizeConceptText(text);
  if (!clean) return true;
  const pieces = clean.split(/(?<=[。！？!?；;\n])|(?<=\.)\s+(?=[A-Z])/u).map((part) => part.trim()).filter(Boolean);
  if (!pieces.length) return true;
  const substantive = pieces.filter((piece) => !CHATTER.test(piece) && !REVIEW_ASK.test(piece));
  const rest = substantive.join("");
  if (!rest) return true;
  // A review request — "总结一下", "回顾一下上次说的" — is a request to repeat material, not new
  // material. It gets no card even when the answer mentions a term: the person already has it.
  if (REVIEW_ASK.test(clean)) return true;
  return !conceptTextSubstantial(rest);
}

/* ── ranking ────────────────────────────────────────────────────────────── */

export interface RankedConcept {
  label: string;
  score: number;
  snippet: string;
  offset: number;
  mentions: number;
  kind: ConceptKind;
  aliases: string[];
  /** The label occurs in the person's words or the round's title. */
  relevant: boolean;
  technical: boolean;
}

export interface RankOptions {
  /** The cleaned text the candidates were extracted from. */
  text: string;
  /** The round's subject: the person's words and title. Used for relevance, never as evidence. */
  topic?: string;
  authority?: "person" | "original" | "host";
  limit?: number;
}

export interface RawConcept {
  label: string;
  score: number;
  snippet: string;
}

export function technicalConcept(label: string): boolean {
  return cjkTechnical(label) || latinTechnical(label);
}

/**
 * Whether a label is the shape of the record instead of its subject.
 *
 * `text` is the cleaned source; it is only used to prove a Latin label is a complete word. A reason
 * is returned for tests and diagnostics; production only needs the truth value.
 */
export function conceptNoise(label: string, text = ""): string | null {
  const clean = label.replace(/\s+/g, " ").trim();
  if (!clean) return "empty";
  if (clean.length > 120) return "too-long";
  if (/[\u0000-\u001f\u007f\n\r]/u.test(clean)) return "control-character";
  if (/^(?:https?:\/\/|www\.)/i.test(clean) || /\b[\w.+-]+@[\w-]+\.[\w.]+\b/u.test(clean)) return "locator";
  if (/(?:…|\.\.\.)/u.test(clean)) return "truncated";
  const technical = technicalConcept(clean);
  if (!technical && (GENERIC.has(clean) || GENERIC_ANY.has(clean))) return "generic";
  if (QUESTION_MARK.test(clean)) return "question";
  if (/^[0-9\s.,，。%％+\-–—/]+$/u.test(clean)) return "quantity";
  if (/^(?:第[一二三四五六七八九十百0-9]+|共\s*[0-9]+|约\s*[0-9]+|[0-9]+\s*条|[0-9]+\s*次)$/u.test(clean)) return "quantity";
  if (STATUS_START.test(clean) || WORK_START.test(clean) || UI_START.test(clean)) return "work-state";
  if (!technical && /^(?:本轮|这一轮|上一轮|下一轮|重新|再次|目前|当前|系统|服务|任务|操作|请求|响应|调用|检索|搜索|查询|读取|加载|保存|写入|处理|排队|等待|重试|超时|失败|错误|异常|预算|余额|上限|费用|成本|完成|结束|开始|停止|返回|生成|输出|提示|点击|回复|选择|输入|发送|查看|打开|扫码|关注|分享|收藏|点赞|在看|长按|复制|刷新|继续|关闭|按钮|卡片)/u.test(clean)) return "work-state";
  // A label that is only the first half of a longer Latin word is a truncation, not a term. This is
  // how "Pigg" (the display cut of PiggyBac) is refused even when the ellipsis was already stripped.
  if (/^[A-Za-z][A-Za-z0-9-]*$/.test(clean) && text) {
    const escaped = escapePattern(clean);
    if (new RegExp(`(?:^|[^A-Za-z0-9])${escaped}[A-Za-z0-9]`, "u").test(text)) return "truncated";
    if (new RegExp(`[A-Za-z0-9]${escaped}(?:$|[^A-Za-z0-9])`, "u").test(text)) return "fragment";
  }
  if (/^(?:一个|这个|那个|这些|那些|我们|你们|他们|它们)/u.test(clean)) return "fragment";
  if (/[的着了过]$/u.test(clean)) return "fragment";
  return null;
}

/** Short public form used by other modules that only need a boolean. */
export function conceptLabelRejected(label: string, text = ""): boolean {
  return conceptNoise(label, text) !== null;
}

function occurrences(text: string, term: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) out.push(at);
  return out;
}

function inTopic(topic: string, label: string): boolean {
  if (!topic) return false;
  return topic.includes(label);
}

/**
 * Keep the candidates a person could plausibly want on a card, best first.
 *
 * The score combines the extractor's own evidence (recurrence, term shape, C-value) with the signals
 * the offer is judged by: relevance to the person's words and title, domain distinctiveness,
 * completeness of the label and the source's authority. Noise is a veto, not a penalty. The list is
 * never padded to reach `limit`: a round with two good terms offers two.
 */
export function rankConceptCandidates(candidates: RawConcept[], opts: RankOptions): RankedConcept[] {
  const text = opts.text;
  const topic = opts.topic ? cleanKnowledgeText(opts.topic) : "";
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 20));
  const authorityBonus = opts.authority === "original" ? 2.5 : opts.authority === "person" ? 2 : opts.authority === "host" ? 0 : 1;
  const out: RankedConcept[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const label = candidate.label.replace(/\s+/g, " ").trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    const at = occurrences(text, label);
    if (!at.length) continue;
    const reason = conceptNoise(label, text);
    if (reason) continue;
    const technical = technicalConcept(label);
    const relevant = inTopic(topic, label);
    const kind = classifyConceptLabel(label);
    // A phrase seen once is a slice of its sentence unless its shape or the topic says otherwise. The
    // extractor already applies this; the ranker repeats it because a candidate may arrive from a
    // caller that built its own list.
    if (at.length < 2 && !technical && !relevant) continue;
    const length = [...label].length;
    const score =
      candidate.score +
      authorityBonus +
      (technical ? 4 : 0) +
      (kind !== "topic" ? 2 : 0) +
      (relevant ? 3 : 0) +
      Math.min(3, Math.max(0, length - 2)) +
      Math.min(4, (at.length - 1) * 1.5);
    const threshold = technical || relevant || kind !== "topic" ? 6 : 7;
    if (score < threshold) continue;
    seen.add(key);
    out.push({
      label,
      score,
      snippet: candidate.snippet,
      offset: at[0]!,
      mentions: at.length,
      kind,
      aliases: conceptAliases(label, text),
      relevant,
      technical,
    });
  }
  out.sort((a, b) => b.score - a.score || b.mentions - a.mentions || a.label.localeCompare(b.label));
  return out.slice(0, limit);
}

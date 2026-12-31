/**
 * One readable delivery for every answer path.
 *
 * The Host used to hand four different surfaces the same raw model text: a task report, a Pi
 * synthesis, a triage reply and a direct answer. Each carried its own protocol residue — a verdict
 * tag, a tool-call block, a memory path, a budget line or a raw `lib_` row — and each client decided
 * for itself whether to clean it before showing it. This module makes the decision once: the body is
 * readable prose, sources are identified by title or message number, limitations are explicit, and
 * the machine fields (snapshot, plan, verification, budget, verdict) stay in diagnostics.
 *
 * This file is deliberately browser-safe. The client imports the same cleaner so an expanded answer
 * cannot show text that the summary did not.
 */
import type {
  AnswerAction,
  AnswerActionView,
  AnswerDiagnostics,
  AnswerIntent,
  AnswerItem,
  AnswerLanguage,
  AnswerPresentation,
  AnswerPresentationKind,
  AnswerQueryPlan,
  AnswerResearchPacket,
  AnswerSnapshot,
  AnswerSourceStatus,
  AnswerSourceView,
  AnswerSufficiency,
  DeliveryVerification,
  SnapshotItem,
} from "./types";

export interface SanitizeOptions {
  /**
   * A question that asks what the protocol markup itself means keeps the markup. The default is to
   * remove it: an accidental DSML/tool-call block is not an answer.
   */
  preserveProtocol?: boolean;
  /** Keep fenced code blocks. A request about code or protocol must not lose its quotation. */
  preserveCode?: boolean;
  /** A working folder that must not be printed to the person. */
  root?: string | null;
  /** Render a WeChat share as a readable link label instead of its random path token. */
  markdownLinks?: boolean;
}

const FENCED = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;

let maskSerial = 0;

function maskFences(text: string): { text: string; restore: (value: string) => string } {
  const blocks: string[] = [];
  const serial = ++maskSerial;
  const masked = text.replace(FENCED, (block) => {
    const token = `\u0000VICBOT-${serial}-CODE-${blocks.length}\u0000`;
    blocks.push(block);
    return token;
  });
  return {
    text: masked,
    restore: (value: string) => value.replace(new RegExp(`\u0000VICBOT-${serial}-CODE-(\\d+)\u0000`, "g"), (_, index: string) => blocks[Number(index)] ?? ""),
  };
}

function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/([^\n \t])[ \t]{2,}/g, "$1 ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\(\s*\)|（\s*）/g, "")
    .trim();
}

/**
 * True when the person explicitly asked about the protocol text rather than accidentally receiving
 * it. This is intentionally narrow: a normal answer that merely says the word "protocol" does not
 * become a reason to show raw DSML.
 */
export function requestMentionsProtocol(text: string | null | undefined): boolean {
  const value = text ?? "";
  // A leaked protocol block is not a question about the protocol. Only an explicit request for an
  // explanation or a quotation keeps the markup.
  const asks = /(?:解释|说明|这是|这段|上面|以下|为什么|怎么|如何|是什么|什么意思|显示|认出|识别|识别一下|what|why|how|explain|mean|shown|displayed|quote|quoted|syntax)/iu.test(value);
  if (!asks) return false;
  return /(?:\bDSML\b|\|\s*DSML\s*\||<\|\s*\|?\s*(?:tool|function)|<\s*\/?\s*(?:tool_calls?|function_calls?)\b|\bantml:|\b(?:tool|function)[ _-]?call|工具调用|函数调用|协议(?:标记|原文|格式|内容|文本)?|原始(?:输出|文本)|protocol|markup|tag)/iu.test(value);
}

const PROTOCOL_BLOCKS: readonly RegExp[] = [
  /<\s*\|?\s*DSML\s*\|?\s*(?:function_calls?|tool_calls?|invoke)\b[^>]*>[\s\S]*?<\s*\/\s*\|?\s*DSML\s*\|?\s*(?:function_calls?|tool_calls?|invoke)\s*>/gi,
  /<\s*(?:function_calls?|tool_calls?|tool_call|function_call)\b[^>]*>[\s\S]*?<\s*\/\s*(?:function_calls?|tool_calls?|tool_call|function_call)\s*>/gi,
  /<\s*(?:antml:)?invoke\b[^>]*>[\s\S]*?<\s*\/\s*(?:antml:)?invoke\s*>/gi,
];

const PROTOCOL_MARKER = /(?:\|\s*DSML\s*\||<\s*\|[^|>]{1,64}\|>|<\s*\/?\s*(?:tool_calls?|function_calls?|tool_call|function_call|invoke|parameter)\b|\bantml:(?:invoke|parameter|tool_calls?)\b)/i;
const PROTOCOL_LINE = /^\s*(?:\|\s*DSML\s*\||<\s*\|[^|>]{1,64}\|>|<\s*\/?\s*(?:tool_calls?|function_calls?|tool_call|function_call|invoke|parameter)\b)/i;
const PROTOCOL_PAYLOAD_LINE = /^\s*(?:<\/?[a-z_:-]*parameter\b|["']?(?:name|arguments|parameters)["']?\s*[:=])/i;
const PROTOCOL_CLOSE_AHEAD = /<\s*\/\s*(?:\|?\s*DSML\s*\|?\s*)?(?:function_calls?|tool_calls?|invoke|parameter)\b[^>]*>/i;
const PURE_JSON_TOOL = /^\s*[\[{][\s\S]*["'](?:tool_calls?|function_call|arguments|parameters)["']\s*:[\s\S]*[\]}]\s*$/i;

import { DECISIONS } from '../types';
function bareVerdict(text:string) {
  if(!text.trimStart().startsWith('{')) return false;
  try {
    const record=JSON.parse(text);
    return DECISIONS.includes(record.decision) && typeof record.reason==='string';
  } catch {return false;}
}

/** True when some unparsed protocol marker is present, even if readable prose sits beside it. */
export function hasUnparsedProtocol(text: string): boolean {
  return PROTOCOL_MARKER.test(text ?? "") || /<\s*\|[^|>]{1,64}\|>/u.test(text ?? "");
}

/**
 * Removes an unparsed DSML/tool-call block while keeping the prose around it.
 *
 * A paired block is removed whole. An unclosed block is removed line by line until a normal prose
 * line starts again, so a truncated model response cannot swallow the rest of an answer. The caller
 * decides whether a protocol question means the block should stay.
 */
export function stripProtocolBlocks(text: string): string {
  // Truncated tag names occasionally wrap an otherwise complete protocol
  // record. Preserve markup and fenced examples unless the body is a verdict.
  const masked=maskFences(text ?? '');
  let value=masked.restore(masked.text.replace(/\s*<verifier>\s*<\/verifier>\s*$/iu,'').replace(/<(ver(?:d(?:i(?:c)?)?)?)>\s*(\{[\s\S]*?\})\s*<\/\1>/gi,
    (block,_name,body)=>bareVerdict(body)?'':block));
  for (const block of PROTOCOL_BLOCKS) value = value.replace(block, "");
  if (PURE_JSON_TOOL.test(value) || bareVerdict(value)) return "";
  const kept: string[] = [];
  const lines = value.split("\n");
  let inside = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (!inside) {
      if (bareVerdict(trimmed)) continue;
      if (PROTOCOL_MARKER.test(trimmed)) {
        // Prose before an inline marker is still the person's answer; the marker itself and what
        // follows it are protocol until a closing tag or a normal sentence.
        const at = trimmed.search(PROTOCOL_MARKER);
        const before = at > 0 ? trimmed.slice(0, at).replace(/[<|]\s*$/u, "").trim() : "";
        if (before && /[\p{L}\p{N}]/u.test(before)) kept.push(before);
        inside = true;
        continue;
      }
      if (PROTOCOL_LINE.test(trimmed)) continue;
      kept.push(line);
      continue;
    }
    if (PROTOCOL_LINE.test(trimmed) || /^\s*(?:["'}\]<>]|[{[])/u.test(trimmed)) continue;
    if (trimmed === "") {
      // An unclosed block ends at the first blank line; prose after it is kept.
      inside = false;
      continue;
    }
    // A closing tag later in the stream means this line is payload, even if it ends in a full stop.
    if (PROTOCOL_CLOSE_AHEAD.test(lines.slice(index + 1, index + 8).join("\n"))) continue;
    // A complete sentence outside parameter syntax means the block ended without a closing tag.
    // Ordinary parameter payloads do not end in sentence punctuation.
    if (/[。！？.!?]\s*$/u.test(trimmed) && !/^\s*["'`{[]/u.test(trimmed)) {
      inside = false;
      kept.push(line);
      continue;
    }
    continue;
  }
  return tidy(kept.join("\n"));
}

/** The verdict forms models leak into prose, including a backticked phrase and its parenthetical. */
const VERDICT_PHRASE = /(?:\*\*|__|`|\[)?\s*(?:final\s+)?verdict\s*(?:[:：=]|->)\s*(?:\*\*|__)?\s*(?:pass|fail|rework|human|overflow|handoff|partial|completed|complete|通过|不通过|部分完成|完成|失败)(?:\s*(?:\*\*|__|`|\]))?(?:\s*(?:[（(][^）)\n]{0,80}[）)]|,\s*(?:partial|partially)\s+(?:complete|completed|completion|部分完成)))?\s*(?:\*\*|__|`|\])?/giu;

/** Strips verdict tags and leaked directives without touching fenced code the person asked about. */
export function stripVerdictMarkers(text: string): string {
  const masked = maskFences(text ?? "");
  let value = masked.text
    .replace(/<\s*verdict\b[^>]*>[\s\S]*?<\s*\/\s*verdict\s*>/gi, "")
    .replace(/<\s*verdict\b[^>]*>[\s\S]*$/gi, "")
    .replace(/^[ \t]*::[a-z0-9_-]+\{[^\n]*\}[ \t]*\r?\n?/gim, "")
    .replace(VERDICT_PHRASE, "");
  value = value.replace(/\s+([。；;，,])/gu, "$1");
  return masked.restore(tidy(value));
}

/** Internal memory and daemon paths are not part of an answer. Ordinary repository paths stay. */
function stripPaths(text: string, root: string | null | undefined): string {
  // Replace the whole daemon workspace path even inside inline Markdown code.
  // The UI may render the full result without a task-specific root argument.
  const english = !/\p{Script=Han}/u.test(text);
  let value = text.replace(/(?:~|\/(?:Users|home|private|tmp|var|opt|root))\/[^\s"'`<>()]*?\/work\/t[0-9a-f]{10}\b/gi, english ? "workspace" : "工作目录");
  value = value.replace(/\.vicbot[\\/][^\s"'`<>()，。；、]*/gi, english ? "internal record" : "内部记录");
  if (root && root.trim()) {
    const escaped = root.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[\\/]+/g, "[\\\\/]");
    value = value.replace(new RegExp(escaped, "g"), "工作目录");
  }
  value = value.replace(/(?:^|[\s(（])(?:~[\\/]|\/(?:Users|home|private|tmp|var|opt|root)\/|[A-Za-z]:\\)[^\s"'`<>()，。；、]*/gu, (match) => {
    const lead = match.trimStart()[0];
    const prefix = lead === "(" || lead === "（" ? lead : "";
    return prefix + "内部路径";
  });
  return value.replace(/\bVICBOT_(?:HOME|MEMORY_DIR)\b/g, "内部目录");
}

/** A budget is an internal run fact, not part of the answer. */
function stripBudgets(text: string): string {
  return text
    .replace(/^[ \t]*(?:Used\s+\d+\/\d+\s+tool calls?[^\n]*|Run ceiling:[^\n]*|Budget left:[^\n]*|Remaining budget:[^\n]*)[ \t]*\r?$/gim, "")
    .replace(/^[ \t]*(?:已用|剩余|预算)[^\n]*(?:工具调用|分钟|美元|次|\$)[^\n]*$/gim, "")
    .replace(/\b\d+\s*(?:tool calls?|tools?)\s*(?:left|remaining)\b[^\n]*/gi, "")
    .replace(/\d+\s*\/\s*\d+\s*次工具调用[^\n]*/gu, "")
    .replace(/\$\d+(?:\.\d+)?\s*\/\s*\$\d+(?:\.\d+)?/g, "");
}

/** Raw internal identifiers are replaced with the source, channel or person they stand for. */
function stripRawIdentifiers(text: string): string {
  return text
    .replace(/(资料库|\blibrary)\s+lib_[a-z0-9_-]+\b/gi, (match, label: string) => label.toLowerCase() === "library" ? "library source" : "资料库来源")
    .replace(/\blib_[a-z0-9_-]+\b/gi, "资料库来源")
    .replace(/\b(?:wechat|wecom-kf|telegram|telegram-user|feishu|x|mail):[A-Za-z0-9:_-]+/gi, "消息渠道")
    .replace(/\bwxid_[A-Za-z0-9_-]+\b/gi, "微信联系人")
    .replace(/\bwechat-[ep]\d+\b/gi, "微信来源")
    .replace(/\bwechat[-_][A-Za-z0-9_-]{10,}\b/gi, "微信来源");
}

const WECHAT_LINK = /(?<!\]\()(https?:\/\/mp\.weixin\.qq\.com\/[^\s)<>（）"']+)/gi;

function stripWechatTokens(text: string, markdownLinks: boolean): string {
  const label = "微信公众号文章";
  const safe = (url: string) => !/…|\.\.\./.test(url) && !/[?&](?:mid|sn|idx|__biz)=$/i.test(url);
  return text.replace(/\[([^\]\n]+)\]\((https?:\/\/mp\.weixin\.qq\.com\/[^\s)]*)\)/gi,
    (link, title, url) => safe(url) ? link : title)
    .replace(WECHAT_LINK, (url: string) => markdownLinks && safe(url) ? `[${label}](${url})` : label);
}

// Markdown cells are rendered as text. Keep a single row on screen and in
// the copied report. Do not interpret HTML or edit code examples.
function normalizeTableBreaks(text: string): string {
  if (!/<br[ \t]*\/?>/i.test(text)) return text;
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i++) {
    // Recognize the same table start and body rows as ui/markdown.ts.
    if (!/^\s*\|.*\|\s*$/.test(lines[i-1]!) || !/^\s*\|?\s*:?-{2,}/.test(lines[i]!)) continue;
    for (i++; i < lines.length && /^\s*\|/.test(lines[i]!); i++) {
      lines[i] = lines[i]!.replace(/(`+).*?\1|<br[ \t]*\/?>/gi, part => part.startsWith('`') ? part : ' ');
    }
  }
  return lines.join('\n');
}

/**
 * The one text cleaner for a delivered answer.
 *
 * It removes protocol residue, a leaked verdict, internal ids and paths, and budget lines. Fenced
 * code survives by default, and `preserveProtocol` keeps the markup when the person asked about it.
 */
export function sanitizeDeliveredText(text: string | null | undefined, options: SanitizeOptions = {}): string {
  const source = text ?? "";
  if (!source) return "";
  const { preserveProtocol = false, preserveCode = true, root = null, markdownLinks = true } = options;
  const masked = preserveCode ? maskFences(source) : null;
  let value = masked?.text ?? source;
  value = stripVerdictMarkers(value);
  if (!preserveProtocol) {
    value = normalizeTableBreaks(stripProtocolBlocks(value));
    // Opaque privacy tokens are not user-visible evidence. Never try to reconstruct their values.
    value = value.replace(/\{\{(?:ADDRESS|EMAIL|PHONE|SECRET|PERSON|LOCATION|IP)_[a-z0-9]{6,32}\}\}/gi,
      /\p{Script=Han}/u.test(value) ? '〔已隐去〕' : '[redacted]');
  }
  value = stripPaths(value, root);
  value = stripBudgets(value);
  value = stripRawIdentifiers(value);
  value = stripWechatTokens(value, markdownLinks);
  value = tidy(value);
  return masked ? masked.restore(value) : value;
}

/** True only when the text contains something a person can actually read. */
export function hasDeliverableContent(text: string | null | undefined, options: { allowProtocol?: boolean } = {}): boolean {
  const raw = text ?? "";
  if (!raw.trim()) return false;
  if (!options.allowProtocol && hasUnparsedProtocol(raw) && !stripProtocolBlocks(raw).trim()) return false;
  const cleaned = sanitizeDeliveredText(raw, { preserveProtocol: options.allowProtocol === true });
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return false;
  // A response that is only an empty citation marker or a source line is not an answer.
  const withoutLinks = cleaned
    .replace(/\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[\d{1,3}\]/g, "")
    .replace(/^\s*(?:来源|Sources)\s*$/gim, "")
    .trim();
  return /[\p{L}\p{N}]/u.test(withoutLinks);
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

function sourceLabel(item: AnswerItem | SnapshotItem, language: AnswerLanguage): string {
  const title = item.title || (language === "zh" ? "未命名条目" : "untitled item");
  return language === "zh" ? `《${clip(title, 120)}》` : `“${clip(title, 120)}”`;
}

function viewForItem(item: AnswerItem | SnapshotItem, language: AnswerLanguage): { view: AnswerSourceView; sourceId?: string; row?: number; taskId?: string } | null {
  const activity = item.activities.find((entry) => entry.row != null) ??
    item.activities.find((entry) => entry.sourceId) ??
    item.activities.find((entry) => entry.url) ??
    item.activities[0];
  if (!activity) return null;
  const label = sourceLabel(item, language);
  if (activity.row != null) {
    return {
      view: { label: language === "zh" ? `${label} · 消息 #${activity.row}` : `${label} · message #${activity.row}`, locator: "message", target: String(activity.row) },
      row: activity.row,
    };
  }
  if (activity.sourceId) {
    return {
      view: {
        label: language === "zh" ? `资料库${label}` : `library ${label}`,
        locator: "library",
        target: activity.sourceId,
        ...(activity.url ? { href: activity.url } : {}),
      },
      sourceId: activity.sourceId,
    };
  }
  if (activity.url) return { view: { label, locator: "url", href: activity.url } };
  if (activity.taskId) return { view: { label, locator: "task", target: activity.taskId }, taskId: activity.taskId };
  return { view: { label, locator: "other", target: activity.evidenceId } };
}

/** Every readable source a snapshot holds, in its frozen order. */
export function sourceViewsForSnapshot(snapshot: AnswerSnapshot | null | undefined, language: AnswerLanguage): AnswerSourceView[] {
  if (!snapshot) return [];
  const views: AnswerSourceView[] = [];
  const seen = new Set<string>();
  for (const item of snapshot.items) {
    const found = viewForItem(item, language);
    if (!found) continue;
    const key = found.sourceId ? `library:${found.sourceId}` : found.row != null ? `row:${found.row}` : `${found.view.locator}:${found.view.target ?? found.view.href ?? found.view.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    views.push(found.view);
  }
  return views;
}

function sourceGapLines(statuses: readonly AnswerSourceStatus[], language: AnswerLanguage): string[] {
  return statuses
    .filter((status) => status.status !== "complete")
    .map((status) => {
      const label = ({ messages: "对话记录", library: "资料库", wiki: "整理结论", notes: "长期笔记", graph: "知识图谱", semantic: "语义索引" } as Record<string, string>)[status.source] ?? status.source;
      if (language !== "zh") return `${label}: ${status.status}${status.detail ? ` (${status.detail})` : ""}`;
      const reason = /timed out/i.test(status.detail ?? "") ? "超时" : status.status === "denied" ? "无权读取" : status.status === "partial" ? "仅完成部分检索" : status.status === "not-attempted" ? "本次未启用或未开始" : "暂不可用";
      return `${label}：${reason}`;
    });
}

function limitationLines(input: {
  language: AnswerLanguage;
  sufficiency?: AnswerSufficiency;
  research?: AnswerResearchPacket;
}): string[] {
  const language = input.language;
  const lines: string[] = [];
  for (const gap of input.sufficiency?.gaps ?? []) lines.push(gap);
  for (const detail of input.sufficiency?.fieldDetail ?? []) {
    if (detail.missing.length) {
      lines.push(language === "zh"
        ? `${detail.title} 缺少：${detail.missing.join("、")}`
        : `${detail.title} is missing: ${detail.missing.join(", ")}`);
    }
    for (const conflict of detail.conflicts) lines.push(`${detail.title}: ${conflict}`);
    for (const uncertainty of detail.uncertainties) lines.push(`${detail.title}: ${uncertainty}`);
  }
  for (const gap of input.research?.missing ?? []) {
    lines.push(language === "zh" ? `${gap.title} 缺少${gap.field}` : `${gap.title} is missing ${gap.field}`);
  }
  for (const conflict of input.research?.conflicts ?? []) lines.push(conflict);
  for (const uncertainty of input.research?.uncertainties ?? []) lines.push(uncertainty);
  for (const line of sourceGapLines(input.research?.sourceStatus ?? [], language)) lines.push(line);
  return [...new Set(lines.map((line) => line.trim()).filter(Boolean))];
}

function defaultActions(kind: AnswerPresentationKind, language: AnswerLanguage): AnswerActionView[] {
  const zh = language === "zh";
  switch (kind) {
    case "library":
    case "list":
      return [{ kind: "list-all", label: zh ? "查看同一范围内的全部条目" : "Show every item in this view" }];
    case "reading-history":
    case "research":
    case "direct":
      return [{ kind: "expand", label: zh ? "展开回答" : "Expand this answer" }];
    default:
      return [];
  }
}

export interface AnswerPresentationInput {
  kind: AnswerPresentationKind;
  text: string;
  language: AnswerLanguage;
  snapshot?: AnswerSnapshot | null;
  items?: readonly (AnswerItem | SnapshotItem)[];
  sources?: readonly AnswerSourceView[];
  limitations?: readonly string[];
  sufficiency?: AnswerSufficiency;
  research?: AnswerResearchPacket;
  verification?: DeliveryVerification;
  plan?: AnswerQueryPlan;
  intent?: AnswerIntent;
  actions?: readonly AnswerAction[];
  preserveProtocol?: boolean;
  root?: string | null;
}

/**
 * Build the structured answer.
 *
 * The text is cleaned before it becomes the body. A raw `资料库 lib_x` citation is replaced by the
 * number of its snapshot row and that source is put in `sources`; a message row stays the readable
 * `消息 #n` locator. An id the view does not contain becomes the invalid `[0]` marker so delivery
 * verification refuses it instead of inventing a source. The source list is therefore the only
 * place a library row is identified, and it has a title and optionally a URL rather than an
 * internal id.
 */
export function buildAnswerPresentation(input: AnswerPresentationInput): AnswerPresentation {
  const { language } = input;
  const items = input.items ?? input.snapshot?.items ?? [];
  const lookup = new Map<string, AnswerSourceView>();
  const byRow = new Map<number, AnswerSourceView>();
  for (const item of items) {
    const found = viewForItem(item, language as AnswerLanguage);
    if (!found) continue;
    if (found.sourceId && !lookup.has(found.sourceId)) lookup.set(found.sourceId, found.view);
    if (found.row != null && !byRow.has(found.row)) byRow.set(found.row, found.view);
  }

  const sources: AnswerSourceView[] = [...(input.sources ?? [])];
  /** The item-position number a snapshot row already owns, not a new display index. */
  const itemNumber = (sourceId: string): number =>
    items.findIndex((item) => item.activities.some((activity) => activity.sourceId === sourceId)) + 1;
  const sourceAt = (index: number): AnswerSourceView => {
    const existing = sources[index];
    if (existing) return existing;
    const item = items[index];
    const found = item ? viewForItem(item, language) : null;
    const view = found?.view ?? {
      label: language === "zh" ? `来源 ${index + 1}` : `source ${index + 1}`,
      locator: "other" as const,
    };
    sources[index] = view;
    return view;
  };

  // Text that already numbers its citations (`[1]`, `[2]`) is a synthesis or a direct comparison
  // that already knows its own order. Seed the source list from that order before adding new rows.
  let body = input.text ?? "";
  let referenced = 0;
  for (const match of body.matchAll(/\[(\d{1,3})\]/g)) referenced = Math.max(referenced, Number(match[1]));
  for (let ordinal = 0; ordinal < referenced; ordinal += 1) sourceAt(ordinal);

  body = body.replace(/(资料库|library)\s+(lib_[a-z0-9_-]+)\b/gi, (match, label: string, id: string) => {
    const view = lookup.get(id) ?? { label: label.toLowerCase() === "library" ? "library source" : "资料库来源", locator: "library" as const, target: id };
    // A snapshot row is cited by its own position, even when an earlier row has no library id. The
    // old first-occurrence count could label the second row `[1]` and make verification resolve the
    // citation against the wrong item.
    const number = itemNumber(id);
    if (number > 0) {
      for (let ordinal = 0; ordinal < number; ordinal += 1) sourceAt(ordinal);
      sources[number - 1] = view;
      return `[${number}]`;
    }
    const listed = sources.findIndex((source) => source.locator === "library" && source.target === id);
    if (listed >= 0) return `[${listed + 1}]`;
    // A raw library id the view does not contain is not a source the answer earned. Leave an
    // explicitly invalid number so delivery verification refuses it instead of inventing a source.
    return "[0]";
  });
  // A row citation is already readable and a client can open it; keep it as-is.
  body = sanitizeDeliveredText(body, {
    preserveProtocol: input.preserveProtocol === true,
    preserveCode: true,
    root: input.root,
  });

  const limitations = [...new Set([...(input.limitations ?? []), ...limitationLines({ language, sufficiency: input.sufficiency, research: input.research })].map((line) => line.trim()).filter(Boolean))];
  const actions: AnswerActionView[] = input.actions?.length
    ? input.actions.map((action) => ({ kind: action.kind, label: sanitizeDeliveredText(action.label, { preserveCode: true }) }))
    : defaultActions(input.kind, language);
  const diagnostics: AnswerDiagnostics = {
    ...(input.intent ? { intent: input.intent } : {}),
    snapshotId: input.snapshot?.id ?? null,
    ...(input.plan ? { plan: input.plan } : {}),
    ...(input.sufficiency ? { sufficiency: input.sufficiency } : {}),
    ...(input.research ? { research: input.research } : {}),
    ...(input.verification ? { verification: input.verification } : {}),
  };

  return {
    kind: input.kind,
    language,
    body: body.trim(),
    sources: sources.map((source) => ({ ...source, label: sanitizeDeliveredText(source.label, { preserveCode: true }) })),
    limitations,
    actions,
    diagnostics,
  };
}

/** The text form of a structured answer. Limits are opt-in because the body may already state them. */
export function renderAnswerPresentation(
  presentation: AnswerPresentation,
  options: { includeLimitations?: boolean } = {},
): string {
  const parts: string[] = [];
  if (presentation.body.trim()) parts.push(presentation.body.trim());
  if (presentation.sources.length) {
    const head = presentation.language === "zh" ? "来源" : "Sources";
    const lines = presentation.sources.map((source, index) => {
      const label = source.label || (presentation.language === "zh" ? "来源" : "source");
      return `[${index + 1}] ${label}${source.href ? ` — ${source.href}` : ""}`;
    });
    parts.push([head, ...lines].join("\n"));
  }
  if (options.includeLimitations && presentation.limitations.length) {
    const head = presentation.language === "zh" ? "限制" : "Limitations";
    parts.push([head, ...presentation.limitations.map((line) => `- ${line}`)].join("\n"));
  }
  if (!parts.length) {
    return presentation.language === "zh" ? "本次没有产生可读回答。" : "This turn produced no readable answer.";
  }
  return parts.join("\n\n");
}

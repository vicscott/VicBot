import { createHash } from "node:crypto";
import { db } from "../store";
import { hasDeliverableContent, requestMentionsProtocol } from "../answer/presentation";
import { ownerId, personalScope, projectScope } from "../recent-topic";
import type { SavedSource } from "../types";
import { noteScope } from './note-scope';
import { longNotes } from "../wake/memory";
import type { LongNote } from "../wake/memory";
import { cleanKnowledgeText } from "./text";
import {
  addKnowledgeEvidence,
  forgottenEntity, forgottenRelation,
  ensureKnowledgeEdge,
  ensureKnowledgeNode,
  invalidateKnowledgeSource,
  knowledgeGraphAvailable,
  purgeKnowledge,
  withoutKnowledgeEpoch,
} from "./graph";
import type {
  KnowledgeAttribution,
  KnowledgeClaimRole,
  KnowledgeNode,
  KnowledgeQualifier,
  KnowledgeSourceRef,
  KnowledgeStatement,
  KnowledgeVerification,
} from "./graph";

/**
 * Explicit, local relation extraction.
 *
 * A relation is written only when a sentence names a subject, an explicit predicate and an object.
 * Co-occurrence, a question, a negation and a hedge are not evidence of a relation, so they never
 * become a confirmed edge. The extractor is deterministic and never calls a model or the network.
 */

export type KnowledgeOrigin = "user" | "host" | "source" | "plugin" | "model";

/** The source kinds the optional model relation pass may read. */
export type KnowledgeRelationSourceKind = "message" | "note" | "source";

export interface KnowledgeExtractOptions {
  sourceKind: KnowledgeSourceRef["kind"];
  sourceId: string;
  sourceVersion?: string;
  sourceTitle?: string;
  origin?: KnowledgeOrigin;
  now?: number;
  maxRelations?: number;
  maxStatements?: number;
}

export interface ExtractedRelation {
  subject: string;
  relation: string;
  object: string;
  quote: string;
  offset: number;
}

export interface ExtractedClaim {
  statement: string;
  subject: string;
  predicate: string;
  object?: string;
  role: KnowledgeClaimRole;
  attribution: KnowledgeAttribution;
  qualifiers: Record<string, KnowledgeQualifier>;
  occurredAt: number | null;
  quote: string;
  offset: number;
}

export interface ExtractedEvent {
  statement: string;
  subject: string;
  predicate: string;
  object?: string;
  role: "activity";
  attribution: KnowledgeAttribution;
  qualifiers: Record<string, KnowledgeQualifier>;
  occurredAt: number;
  quote: string;
  offset: number;
}

export interface KnowledgeExtraction {
  relations: ExtractedRelation[];
  claims: ExtractedClaim[];
  events: ExtractedEvent[];
  skipped: string[];
}

const RELATION_WORDS: { relation: string; words: string[] }[] = [
  { relation: "uses", words: ["使用", "采用", "用了", "uses", "use", "used", "using", "adopts", "adopted", "employs", "employed"] },
  { relation: "based-on", words: ["基于", "基于此", "is based on", "was based on", "are based on", "based on", "based upon", "builds on", "built on"] },
  { relation: "cites", words: ["引用", "参考", "cites", "cited", "references", "referenced"] },
  { relation: "corrects", words: ["更正", "纠正", "corrects", "corrected"] },
  { relation: "supersedes", words: ["取代", "替代", "supersedes", "superseded", "replaces", "replaced"] },
  { relation: "supports", words: ["支持", "supports", "supported"] },
  { relation: "contradicts", words: ["矛盾", "相悖", "contradicts", "contradicted"] },
  { relation: "contains", words: ["包含", "包括", "contains", "includes", "included"] },
  { relation: "produces", words: ["产出", "产生", "produces", "produced", "generates", "generated"] },
  { relation: "participates-in", words: ["参与", "participates", "participated"] },
  { relation: "prefers", words: ["偏好", "prefers", "preferred"] },
  { relation: "summarizes", words: ["总结", "概括", "summarizes", "summarized"] },
  { relation: "recorded-from", words: ["记录自", "来源于", "recorded from", "recorded-from"] },
];

const PREDICATE_TO_RELATION = new Map<string, string>();
for (const entry of RELATION_WORDS) for (const word of entry.words) PREDICATE_TO_RELATION.set(word.toLowerCase(), entry.relation);

const HAN_PREDICATE = RELATION_WORDS.flatMap((entry) => entry.words).filter((word) => /[\p{Script=Han}]/u.test(word)).sort((a, b) => b.length - a.length);
const LATIN_PREDICATE = RELATION_WORDS.flatMap((entry) => entry.words).filter((word) => /^[A-Za-z]/.test(word)).sort((a, b) => b.length - a.length);

const NEGATION = /(?:不是|并非|没有|没|不|未|无|并非|never|not|without|cannot|can't|couldn't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|n't)\b|(?:不|未|没|无)/iu;
const HEDGE = /(?:可能|也许|或许|大概|似乎|好像|推测|猜测|不确定|尚不确定|有待|未证实|尚未|疑似|估计|suggest|suggests|suggested|may|might|maybe|perhaps|probably|possibly|likely|presumably|uncertain|unconfirmed)/iu;
const QUESTION = /[?？]|(?:是否|有没有|什么|为什么|怎么|怎样|如何|哪些|哪个|谁|何时|何地|请问)|(?:吗|呢)[。！？!?；;]?\s*$|^\s*(?:what|why|how|does|do|did|is|are|can|could|should|would|when|where|which|who|whether)\b/iu;
const PRONOUN_SUBJECT = /^(?:it|this|that|they|we|our|the study|this study|the paper|the authors?|本研究|本文|该研究|我们|它们?|这|其|作者|团队)$/iu;
const GENERIC_OBJECT = /^(?:it|this|that|them|something|anything|东西|事物|内容)$/iu;

/** Why a sentence cannot support a relation, if it cannot. Shared with the optional model extractor. */
export type SentenceRejection = "question" | "negation" | "hedge";

export function sentenceRejection(text: string): SentenceRejection | null {
  if (QUESTION.test(text)) return "question";
  if (NEGATION.test(text)) return "negation";
  if (HEDGE.test(text)) return "hedge";
  return null;
}

/** A pronoun, a generic word or an unusable label is not an extracted entity. */
export function modelEntityRejected(value: string): boolean {
  const clean = value.trim();
  if (clean.length < 2 || clean.length > 80) return true;
  if (/[\u0000-\u001f\u007f]/u.test(clean)) return true;
  return PRONOUN_SUBJECT.test(clean) || GENERIC_OBJECT.test(clean) || /^(?:他|她|它|这|那|其|该|此)$/u.test(clean);
}

function sentences(text: string): { text: string; offset: number }[] {
  const out: { text: string; offset: number }[] = [];
  const pattern = /[^。！？!?；;\n]+[。！？!?；;\n]?/gu;
  for (const match of text.matchAll(pattern)) {
    const value = match[0]!.trim();
    if (value) out.push({ text: value, offset: match.index ?? 0 });
  }
  return out;
}

function cleanEntity(value: string): string {
  let out = value.replace(/^[\s"'“”‘’《》〈〉【】\[\]()（）]+|[\s"'“”‘’《》〈〉【】\[\]()（）]+$/gu, "");
  out = out.replace(/\s+/g, " ").trim();
  out = out.replace(/^(?:the|a|an|this|that|these|those|其|该|这个|那个|这些|那些)\s+/iu, "");
  out = out.replace(/^(?:并|且|又|也|都|被|将|把|对|向|从|由|在|和|与|及|或)\s*/u, "");
  out = out.replace(/[\s:：,，;；]+$/u, "").trim();
  return out.slice(0, 80);
}

function cleanObject(value: string): string {
  const cut = value.split(/\s+(?:to|for|in order to|by|with|and|while|because|which|that)\b|(?:用于|用来|以便|从而|进而|并用|并|构建|建立|开展|进行|完成|分析|检测|验证|评估|实现|开发|设计|观察|测量|比较|研究|建模|处理|测序|实验|测试|采集|记录|保存|提取|培养|染色|成像|计算|统计|预测|训练|做|以|为|来|使|让|的)/iu)[0]!;
  return cleanEntity(cut);
}

function usableEntity(value: string, sourceTitle: string | undefined): string | null {
  let clean = cleanEntity(value);
  if (!clean || clean.length < 2 || clean.length > 80) return null;
  // "我们决定采用 X" makes "我们决定" a prefix of the subject, not an entity.
  clean = clean.replace(/^(?:我们|我|本项目|本研究|本文|该研究|课题|实验|团队|项目组|the study|this study|we|our team)(?:已经|已|决定|确定|计划|拟|将|会|同意|选择|打算)*$/iu, "").trim();
  // "Our results show that PyPSA supports X" names PyPSA, not the whole reporting clause.
  const reported = /(?:^|\s)(?:that|show(?:s|ed)? that|found that|suggest(?:s|ed)? that|indicate(?:s|d)? that)\s+(.+)$/iu.exec(clean);
  if (reported?.[1]) clean = cleanEntity(reported[1]);
  for (const marker of ["显示", "表明", "发现", "证明", "指出", "认为", "说明"]) {
    const at = clean.lastIndexOf(marker);
    if (at >= 0 && at + marker.length < clean.length) clean = cleanEntity(clean.slice(at + marker.length));
  }
  if (!clean && sourceTitle) clean = cleanEntity(sourceTitle);
  if (!clean) return null;
  if (PRONOUN_SUBJECT.test(clean) || GENERIC_OBJECT.test(clean)) return sourceTitle ? cleanEntity(sourceTitle) : null;
  if (/^(?:他|她|它|这|那|其|该|此)$/u.test(clean)) return null;
  if (/^(?:the|a|an)$/iu.test(clean)) return null;
  return clean;
}

function relationOf(predicate: string): string {
  return PREDICATE_TO_RELATION.get(predicate.toLowerCase()) ?? "recorded-from";
}

function attributionOf(origin: KnowledgeOrigin): KnowledgeAttribution {
  if (origin === "user") return "user";
  if (origin === "host") return "host";
  if (origin === "source") return "source";
  if (origin === "plugin") return "plugin";
  return "model";
}

function relationMatches(sentence: string): { subject: string; predicate: string; object: string }[] {
  const out: { subject: string; predicate: string; object: string }[] = [];
  for (const predicate of LATIN_PREDICATE) {
    const escaped = predicate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`([\\p{L}\\p{N}][\\p{L}\\p{N} .+#/&_-]{1,60}?)\\s+${escaped}\\s+([\\p{L}\\p{N}][\\p{L}\\p{N} .+#/&_-]{1,60}?)(?=\\s+(?:to|for|in order to|by|with|and|while|because|which|that)\\b|[.,;:]|$)`, "giu");
    for (const match of sentence.matchAll(re)) out.push({ subject: match[1]!, predicate, object: match[2]! });
  }
  for (const predicate of HAN_PREDICATE) {
    const escaped = predicate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`([\\p{Script=Han}A-Za-z0-9][^，。；！？\\n]{0,40}?)\\s*${escaped}\\s*([\\p{Script=Han}A-Za-z0-9][^，。；！？\\n]{0,60})`, "gu");
    for (const match of sentence.matchAll(re)) out.push({ subject: match[1]!, predicate, object: match[2]! });
  }
  return out;
}

function decision(sentence: string): { predicate: string; object: string } | null {
  const zh = /(?:决定|确定|敲定|定下|商定|同意)(?:采用|使用|按|将|以|用|把)?\s*(.{2,80})/u.exec(sentence);
  if (zh) return { predicate: "decided", object: zh[1]!.trim() };
  const en = /\b(?:decided|agreed|chose|will use|we use)\b\s*(.{2,80})/iu.exec(sentence);
  if (en) return { predicate: "decided", object: en[1]!.trim() };
  return null;
}

function correction(sentence: string): { from?: string; to?: string } | null {
  if (!/(?:更正|纠正|改为|改成|更正为|corrected|correction|instead of|不是.*而是)/iu.test(sentence)) return null;
  const zh = /(?:从|由)?\s*([^，。；;]{1,40}?)\s*(?:改为|改成|更正为)\s*([^，。；;]{1,60})/u.exec(sentence);
  const notBut = /不是\s*([^，。；;]{1,40}?)\s*[，,]?\s*而是\s*([^，。；;]{1,60})/u.exec(sentence);
  const source = notBut ?? zh;
  if (source) {
    const from = cleanEntity(source[1]!.replace(/^(?:更正|纠正)[:：]?\s*/u, "").replace(/(?:样本量|数值|结果)?(?:由|从)?\s*/u, ""));
    return { ...(from ? { from } : {}), to: cleanEntity(source[2]!) };
  }
  const en = /\bfrom\s+(.{1,40}?)\s+to\s+(.{1,60}?)(?:[.;,]|$)/iu.exec(sentence);
  if (en) return { from: cleanEntity(en[1]!), to: cleanEntity(en[2]!) };
  return {};
}

function activity(sentence: string): string | null {
  const zh = /(?:我(?:已经|已)?(?:读|看|听|转发|收藏|保存|下载|讨论)|读过|看过|阅读了|已获取全文|获取了全文|转发了|收藏了|保存了|下载了|讨论了)/u.exec(sentence);
  if (zh) return zh[0];
  const en = /\b(?:I (?:read|reviewed|saved|bookmarked|forwarded|downloaded|discussed)|we (?:read|reviewed|saved|bookmarked|forwarded|downloaded|discussed)|read|reviewed|saved|bookmarked|forwarded|downloaded|discussed)\b/iu.exec(sentence);
  return en ? en[0] : null;
}

function viewpoint(sentence: string): boolean {
  return /(?:本研究|本文|该研究|我们的(?:结果|研究|分析|实验|数据)|我们(?:发现|表明|显示|证实|观察到)|our (?:results?|study|analysis|data)|we (?:found|show|demonstrate|report|observed|measured)|results? (?:show|suggest|indicate|demonstrate))/iu.test(sentence);
}

/** The pure extractor. It never writes; `indexKnowledgeSource` decides what is worth storing. */
export function extractKnowledge(text: string, options: KnowledgeExtractOptions): KnowledgeExtraction {
  const clean = cleanKnowledgeText(text).slice(0, 20_000);
  const result: KnowledgeExtraction = { relations: [], claims: [], events: [], skipped: [] };
  const maxRelations = Math.max(1, Math.min(options.maxRelations ?? 12, 32));
  const maxStatements = Math.max(1, Math.min(options.maxStatements ?? 12, 32));
  const origin = options.origin ?? "model";
  const attribution = attributionOf(origin);
  const now = options.now ?? Date.now();
  for (const entry of sentences(clean)) {
    const line = entry.text;
    if (QUESTION.test(line)) {
      result.skipped.push("question");
      continue;
    }
    const correctionValue = correction(line);
    if (NEGATION.test(line) && !correctionValue) {
      result.skipped.push("negation");
      continue;
    }
    if (HEDGE.test(line)) {
      result.skipped.push("hedge");
      continue;
    }
    const matches = relationMatches(line);
    for (const match of matches) {
      if (result.relations.length >= maxRelations) break;
      const subject = usableEntity(match.subject, options.sourceTitle);
      const object = usableEntity(cleanObject(match.object), options.sourceTitle);
      if (!subject || !object || subject.toLowerCase() === object.toLowerCase()) continue;
      if (subject === options.sourceTitle && object === options.sourceTitle) continue;
      result.relations.push({ subject, relation: relationOf(match.predicate), object, quote: line.slice(0, 500), offset: entry.offset });
    }
    if (result.claims.length + result.events.length >= maxStatements) continue;
    if (correctionValue) {
      const claim: ExtractedClaim = {
        statement: line.slice(0, 200),
        subject: options.sourceTitle ? cleanEntity(options.sourceTitle) : attribution === "user" ? "用户" : attribution,
        predicate: "corrected",
        ...(correctionValue.from ? { object: correctionValue.from } : {}),
        role: "correction",
        attribution,
        qualifiers: { ...(correctionValue.from ? { from: correctionValue.from } : {}), ...(correctionValue.to ? { to: correctionValue.to } : {}) },
        occurredAt: now,
        quote: line.slice(0, 500),
        offset: entry.offset,
      };
      result.claims.push(claim);
      continue;
    }
    const act = activity(line);
    if (act) {
      result.events.push({
        statement: line.slice(0, 200),
        subject: attribution === "user" ? "用户" : attribution,
        predicate: act.slice(0, 40),
        ...(options.sourceTitle ? { object: cleanEntity(options.sourceTitle) } : {}),
        role: "activity",
        attribution,
        qualifiers: {},
        occurredAt: now,
        quote: line.slice(0, 500),
        offset: entry.offset,
      });
      continue;
    }
    const decided = decision(line);
    if (decided) {
      result.claims.push({
        statement: line.slice(0, 200),
        subject: attribution === "user" ? "用户" : options.sourceTitle ? cleanEntity(options.sourceTitle) : attribution,
        predicate: attribution === "user" ? "decided" : "reports",
        object: cleanEntity(decided.object).slice(0, 160),
        role: attribution === "user" ? "decision" : attribution === "source" ? "source_viewpoint" : "observation",
        attribution,
        qualifiers: {},
        occurredAt: now,
        quote: line.slice(0, 500),
        offset: entry.offset,
      });
      continue;
    }
    if (viewpoint(line)) {
      result.claims.push({
        statement: line.slice(0, 200),
        subject: options.sourceTitle ? cleanEntity(options.sourceTitle) : attribution,
        predicate: "reports",
        object: line.slice(0, 160),
        role: "source_viewpoint",
        attribution,
        qualifiers: {},
        occurredAt: now,
        quote: line.slice(0, 500),
        offset: entry.offset,
      });
      continue;
    }
    // A relation already carries an explicit predicate. A generic sentence is not a claim.
    if (matches.length) continue;
    result.skipped.push("no explicit relation");
  }
  return result;
}

/* ── production ingestion ───────────────────────────────────────────────── */

export interface IndexKnowledgeSourceInput {
  sourceKind: KnowledgeSourceRef["kind"];
  sourceId: string;
  text: string;
  scope: string;
  ownerId?: string;
  origin?: KnowledgeOrigin;
  sourceVersion?: string;
  sourceTitle?: string;
  occurredAt?: number;
  now?: number;
  force?: boolean;
}

export interface IndexKnowledgeResult {
  sourceKind: KnowledgeSourceRef["kind"];
  sourceId: string;
  indexed: boolean;
  reason?: string;
  nodes: number;
  edges: number;
  claims: number;
  events: number;
  evidence: number;
  version: string;
}

interface IngestRow {
  source_kind: string;
  source_id: string;
  source_version: string;
  status: string;
  detail: string;
  indexed_at: number;
}

function ingestRow(kind: string, id: string): IngestRow | null {
  return db().db.query("SELECT * FROM kag_ingest WHERE source_kind = ? AND source_id = ?").get(kind, id) as IngestRow | null;
}

function setIngest(kind: string, id: string, version: string, status: string, detail: unknown, now: number): void {
  db().db.query(
    "INSERT INTO kag_ingest (source_kind, source_id, source_version, status, detail, indexed_at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(source_kind, source_id) DO UPDATE SET source_version = excluded.source_version, status = excluded.status, detail = excluded.detail, indexed_at = excluded.indexed_at",
  ).run(kind, id, version, status, JSON.stringify(detail).slice(0, 4_000), now);
}

function versionOf(input: IndexKnowledgeSourceInput): string {
  if (input.sourceVersion !== undefined && input.sourceVersion !== "") return input.sourceVersion.slice(0, 120);
  return createHash("sha256").update(input.text).digest("hex").slice(0, 20);
}

function stableNodeId(scope: string, label: string): string {
  const norm = label.toLowerCase().replace(/[_\-]+/g, " ").replace(/[^\p{L}\p{N} ]+/gu, "").replace(/\s+/g, " ").trim();
  return `kn_${createHash("sha256").update(`kag\0${scope}\0${norm}`).digest("hex").slice(0, 20)}`;
}

function stableEdgeId(scope: string, fromId: string, relation: string, toId: string): string {
  return `ke_${createHash("sha256").update(`kag\0${scope}\0${fromId}\0${relation}\0${toId}`).digest("hex").slice(0, 20)}`;
}

function entityVerification(origin: KnowledgeOrigin): KnowledgeVerification {
  return origin === "user" || origin === "source" ? "confirmed" : "proposed";
}

function writeExtraction(input: IndexKnowledgeSourceInput, extraction: KnowledgeExtraction): Omit<IndexKnowledgeResult, "sourceKind" | "sourceId" | "indexed" | "version"> {
  const now = input.now ?? Date.now();
  const scope = input.scope;
  const owner = input.ownerId?.trim() || ownerId();
  const origin = input.origin ?? "model";
  const verification = entityVerification(origin);
  const sourceRef: KnowledgeSourceRef = { kind: input.sourceKind, id: input.sourceId, ...(input.sourceVersion ? { version: input.sourceVersion } : {}) };
  const access = { ownerId: owner, scope, visibility: "private" as const };
  const nodes = new Map<string, KnowledgeNode>();
  let evidence = 0;
  const writeEntity = (label: string, statement?: KnowledgeStatement | null, kind = "entity"): KnowledgeNode => {
    const node = ensureKnowledgeNode(
      {
        id: stableNodeId(scope, label),
        label,
        kind,
        access,
        status: "active",
        verification: statement ? (origin === "user" || origin === "source" || (origin === "host" && statement.role === "activity") ? "confirmed" : "proposed") : verification,
        sourceRefs: [sourceRef],
        ...(statement ? { statement } : {}),
      },
      { now },
    );
    nodes.set(node.id, node);
    return node;
  };
  const writeEvidence = (target: { nodeId?: string; edgeId?: string }, quote: string, offset: number): void => {
    addKnowledgeEvidence(
      {
        ...target,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        sourceVersion: input.sourceVersion ?? "",
        locator: { quote, offset, sourceTitle: input.sourceTitle ?? "" },
      },
      { now },
    );
    evidence += 1;
  };
  for (const relation of extraction.relations) {
    if (forgottenEntity(relation.subject, scope) || forgottenEntity(relation.object, scope)) continue;
    const from = writeEntity(relation.subject);
    const to = writeEntity(relation.object);
    if (from.id === to.id || forgottenRelation(scope, from.id, relation.relation, to.id)) continue;
    const edge = ensureKnowledgeEdge(
      {
        id: stableEdgeId(scope, from.id, relation.relation, to.id),
        fromId: from.id,
        toId: to.id,
        relation: relation.relation,
        access,
        status: "active",
        verification,
        sourceRefs: [sourceRef],
      },
      { now },
    );
    writeEvidence({ nodeId: from.id }, relation.quote, relation.offset);
    writeEvidence({ nodeId: to.id }, relation.quote, relation.offset);
    writeEvidence({ edgeId: edge.id }, relation.quote, relation.offset);
  }
  const writeStatement = (value: ExtractedClaim | ExtractedEvent, kind: "claim" | "event"): KnowledgeNode | undefined => {
    const statement: KnowledgeStatement = {
      subject: value.subject,
      predicate: value.predicate,
      ...(value.object ? { object: value.object } : {}),
      role: value.role,
      attribution: value.attribution,
      qualifiers: value.qualifiers,
      occurredAt: value.occurredAt,
    };
    const verified = value.attribution === "user" || value.attribution === "source" || value.role === "activity"
      ? "confirmed" as const
      : "proposed" as const;
    if (forgottenEntity(value.statement, scope)) return;
    const node = ensureKnowledgeNode(
      {
        id: stableNodeId(scope, value.statement),
        label: value.statement,
        kind,
        access,
        status: "active",
        verification: verified,
        sourceRefs: [sourceRef],
        statement: kind === "event" ? { ...statement, role: "activity", occurredAt: value.occurredAt ?? now } : statement,
        ...(kind === "event" ? { validFrom: value.occurredAt ?? now } : {}),
      },
      { now },
    );
    nodes.set(node.id, node);
    writeEvidence({ nodeId: node.id }, value.quote, value.offset);
    return node;
  };
  for (const claim of extraction.claims) writeStatement(claim, "claim");
  for (const event of extraction.events) writeStatement(event, "event");
  return { nodes: nodes.size, edges: extraction.relations.length, claims: extraction.claims.length, events: extraction.events.length, evidence };
}

export function indexKnowledgeSource(input: IndexKnowledgeSourceInput): IndexKnowledgeResult {
  const sourceKind = input.sourceKind;
  const sourceId = input.sourceId.trim();
  const version = versionOf(input);
  const empty: IndexKnowledgeResult = { sourceKind, sourceId, indexed: false, nodes: 0, edges: 0, claims: 0, events: 0, evidence: 0, version };
  if (!sourceId || !input.text.trim()) return { ...empty, reason: "empty" };
  if (!knowledgeGraphAvailable()) return { ...empty, reason: "unavailable" };
  const existing = ingestRow(sourceKind, sourceId);
  if (existing && existing.source_version === version && existing.status !== "failed" && input.force !== true) return { ...empty, reason: "unchanged" };
  const now = input.now ?? Date.now();
  const text = cleanKnowledgeText(input.text).slice(0, 40_000);
  const extraction = extractKnowledge(text, {
    sourceKind,
    sourceId,
    sourceVersion: version,
    sourceTitle: input.sourceTitle,
    origin: input.origin,
    now,
  });
  // An edited source stops supporting its old graph before the new version is written. This is the
  // one place where a changed source invalidates cached answers.
  if (existing && existing.source_version !== version) {
    try {
      invalidateKnowledgeSource({ sourceKind, sourceId, reason: "knowledge.reindex" }, { now });
    } catch {}
  }
  let written = { nodes: 0, edges: 0, claims: 0, events: 0, evidence: 0 };
  try {
    written = withoutKnowledgeEpoch(() => writeExtraction({ ...input, text, sourceVersion: version }, extraction));
  } catch (error) {
    setIngest(sourceKind, sourceId, version, "failed", { error: error instanceof Error ? error.message : String(error) }, now);
    return { ...empty, reason: "failed" };
  }
  const semantics = { relations: extraction.relations.length, claims: extraction.claims.length, events: extraction.events.length, skipped: extraction.skipped.slice(0, 20) };
  setIngest(sourceKind, sourceId, version, extraction.relations.length || extraction.claims.length || extraction.events.length ? "indexed" : "empty", { ...written, ...semantics }, now);
  // The optional model pass is queued after the deterministic write is durable. It is a no-op when
  // no model is configured, and it never delays the caller: the queue is drained by the scheduler.
  if (process.env.VICBOT_KAG_LLM === "1") {
    try {
      const { enqueueKnowledgeRelations } = require("./relations") as typeof import("./relations");
      enqueueKnowledgeRelations({ kind: sourceKind, id: sourceId, version, now, force: input.force === true });
    } catch {}
  }
  return { sourceKind, sourceId, indexed: true, version, ...written };
}

function rootScopeOfTask(taskId: string): { scope: string; origin: KnowledgeOrigin } | null {
  const task = db().task(taskId);
  if (!task || task.status === "cancelled" || task.meta.mergedInto) return null;
  const root = task.rootId && task.rootId !== task.id ? task.rootId : task.id;
  const project = (task.meta.project ?? "").trim();
  return { scope: project ? projectScope(project) : `conv:${root}`, origin: "user" };
}

export function indexKnowledgeMessage(rowId: number, opts: { force?: boolean; origin?: KnowledgeOrigin; now?: number } = {}): IndexKnowledgeResult {
  const input = messageInput(rowId);
  if (!input) return { sourceKind: "message", sourceId: String(rowId), indexed: false, reason: "not-eligible", nodes: 0, edges: 0, claims: 0, events: 0, evidence: 0, version: "" };
  return indexKnowledgeSource({
    ...input,
    origin: opts.origin ?? input.origin,
    now: opts.now,
    force: opts.force,
  });
}

function messageInput(rowId: number): IndexKnowledgeSourceInput | null {
  const row = db().threadRow(rowId);
  if (!row || !row.taskId || row.delivery !== "sent" || row.pointer?.startsWith("topic:") || db().withdrawnBeforeDelivery([row]).size) return null;
  if (row.kind !== "say" && row.kind !== "report") return null;
  const task = db().task(row.taskId);
  if (!task || task.status === "cancelled" || task.meta.mergedInto || task.meta.actorScope === "notify") return null;
  const scoped = rootScopeOfTask(task.id);
  if (!scoped) return null;
  // A generated row with only unparsed protocol is not evidence, even when it was written as a
  // report. A host row that asked the model about the protocol itself keeps its quotation.
  if (row.author === "host" && !hasDeliverableContent(row.text, { allowProtocol: requestMentionsProtocol(`${task.goal}\n${task.title}`) })) return null;
  return {
    sourceKind: "message",
    sourceId: String(rowId),
    text: row.text,
    scope: scoped.scope,
    origin: row.author === "person" ? "user" : "host",
    sourceVersion: String(rowId),
    sourceTitle: task.title,
  };
}

function noteOrigin(note: { origin: string }): KnowledgeOrigin {
  if (note.origin === "person") return "user";
  if (note.origin === "model") return "model";
  if (note.origin === "plugin") return "plugin";
  return "source";
}

function noteInput(note: LongNote): IndexKnowledgeSourceInput | null {
  if (note.deleted || !note.recall) return null;
  const scope = noteScope(note);
  return {
    sourceKind: "note",
    sourceId: note.id,
    text: `${note.title}\n${note.subject}\n${note.text}`,
    scope,
    origin: noteOrigin(note),
    sourceVersion: String(note.version),
    sourceTitle: note.title,
  };
}

function indexNote(note: LongNote, opts: { force?: boolean; now?: number } = {}): IndexKnowledgeResult {
  const input = noteInput(note);
  if (!input) {
    return { sourceKind: "note", sourceId: note.id, indexed: false, reason: "not-eligible", nodes: 0, edges: 0, claims: 0, events: 0, evidence: 0, version: "" };
  }
  return indexKnowledgeSource({ ...input, now: opts.now, force: opts.force });
}

export function indexKnowledgeNote(noteId: string, opts: { force?: boolean; now?: number } = {}): IndexKnowledgeResult {
  const note = longNotes().find((entry) => entry.id === noteId);
  if (!note) {
    return { sourceKind: "note", sourceId: noteId, indexed: false, reason: "not-eligible", nodes: 0, edges: 0, claims: 0, events: 0, evidence: 0, version: "" };
  }
  return indexNote(note, opts);
}

function sourceInput(source: SavedSource): IndexKnowledgeSourceInput | null {
  if (source.articleMemory?.status === "disabled") return null;
  let scope = personalScope(ownerId());
  if (source.rootId) {
    const scoped = rootScopeOfTask(source.rootId);
    if (scoped) scope = scoped.scope;
  }
  const excerpts = (source.articleEvidence ?? []).slice(0, 24).map((entry) => entry.text).join("\n");
  const text = [source.title ?? "", source.note, excerpts, source.articlePaper?.title ?? ""].filter(Boolean).join("\n");
  return {
    sourceKind: "source",
    sourceId: source.id,
    text,
    scope,
    origin: "source",
    sourceVersion: String(source.updatedAt),
    sourceTitle: source.title ?? source.articlePaper?.title ?? undefined,
  };
}

export function indexKnowledgeRecord(sourceId: string, opts: { force?: boolean; now?: number } = {}): IndexKnowledgeResult {
  const source = db().savedSource(sourceId);
  const input = source ? sourceInput(source) : null;
  if (!input) {
    return { sourceKind: "source", sourceId, indexed: false, reason: "not-eligible", nodes: 0, edges: 0, claims: 0, events: 0, evidence: 0, version: "" };
  }
  return indexKnowledgeSource({ ...input, now: opts.now, force: opts.force });
}

/** Accept a bare source id or the `kind:` spelling used by some graph evidence rows. */
export function knowledgeSourceId(kind: KnowledgeSourceRef["kind"], id: string): string {
  const value = id.trim();
  const prefix = `${kind}:`;
  const bare = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  return kind === "message" && bare.startsWith("thread:") ? bare.slice("thread:".length) : bare;
}

/**
 * The exact record an optional model pass may read for one source, or null when the source is
 * missing, withdrawn or outside the index. Both the durable extractor and the model pass use it, so
 * a version or eligibility check cannot drift between them.
 */
export function knowledgeSourceSnapshot(kind: KnowledgeSourceRef["kind"], id: string): IndexKnowledgeSourceInput | null {
  const sourceId = knowledgeSourceId(kind, id);
  if (!sourceId) return null;
  switch (kind) {
    case "message": {
      const rowId = Number(sourceId);
      return Number.isSafeInteger(rowId) && rowId > 0 ? messageInput(rowId) : null;
    }
    case "note": {
      const note = longNotes().find((entry) => entry.id === sourceId);
      return note ? noteInput(note) : null;
    }
    case "source": {
      const source = db().savedSource(sourceId);
      return source ? sourceInput(source) : null;
    }
    default:
      return null;
  }
}

export function knowledgeSourceState(kind: KnowledgeSourceRef["kind"], id: string): { version: string; status: string; indexedAt: number } | null {
  if (!knowledgeGraphAvailable()) return null;
  const row = ingestRow(kind, knowledgeSourceId(kind, id));
  return row ? { version: row.source_version, status: row.status, indexedAt: row.indexed_at } : null;
}

/**
 * A bounded, incremental catch-up over sources that predate extraction. The repeat call skips an
 * unchanged version, so a restart is not a full rebuild; an edited source is invalidated and rebuilt.
 */
export function backfillKnowledgeGraph(opts: { limit?: number; kinds?: ("message" | "note" | "source")[]; now?: number; force?: boolean } = {}): {
  scanned: number; indexed: number; skipped: number; nodes: number; edges: number; claims: number; events: number; evidence: number;
} {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000));
  const kinds = new Set(opts.kinds ?? ["note", "source", "message"]);
  // No single surface can consume the whole budget: with many notes, saved sources and messages
  // would otherwise never be reached by a bounded startup backfill.
  const perKind = Math.max(1, Math.ceil(limit / Math.max(1, kinds.size)));
  const result = { scanned: 0, indexed: 0, skipped: 0, nodes: 0, edges: 0, claims: 0, events: 0, evidence: 0 };
  const collect = (value: IndexKnowledgeResult): void => {
    result.scanned += 1;
    if (value.indexed) result.indexed += 1; else result.skipped += 1;
    result.nodes += value.nodes; result.edges += value.edges; result.claims += value.claims; result.events += value.events; result.evidence += value.evidence;
  };
  if (kinds.has("note") && result.scanned < limit) {
    const notes = longNotes().sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, perKind);
    for (const note of notes) {
      if (result.scanned >= limit) break;
      collect(indexNote(note, { force: opts.force, now: opts.now }));
    }
  }
  if (kinds.has("source") && result.scanned < limit) {
    const rows = db().db.query("SELECT id FROM library ORDER BY updated_at DESC LIMIT ?").all(Math.min(perKind, 500)) as { id: string }[];
    for (const row of rows) {
      if (result.scanned >= limit) break;
      collect(indexKnowledgeRecord(row.id, { force: opts.force, now: opts.now }));
    }
  }
  if (kinds.has("message") && result.scanned < limit) {
    const rows = db().db.query(
      "SELECT id FROM thread WHERE delivery = 'sent' AND author IN ('person','host') AND kind IN ('say','report') AND (pointer IS NULL OR pointer NOT LIKE 'topic:%') ORDER BY id DESC LIMIT ?",
    ).all(Math.min(perKind * 2, 1000)) as { id: number }[];
    for (const row of rows) {
      if (result.scanned >= limit) break;
      collect(indexKnowledgeMessage(row.id, { force: opts.force, now: opts.now }));
    }
  }
  return result;
}

/** Remove one source's derived graph. `permanent` also purges objects that only this source supported. */
export function forgetKnowledgeSource(kind: KnowledgeSourceRef["kind"], id: string, opts: { permanent?: boolean; now?: number } = {}): number {
  if (!knowledgeGraphAvailable()) return 0;
  const sourceId = id.trim();
  if (!sourceId) return 0;
  const now = opts.now ?? Date.now();
  invalidateKnowledgeSource({ sourceKind: kind, sourceId, reason: "knowledge.forget" }, { now });
  db().db.query("DELETE FROM kag_ingest WHERE source_kind = ? AND source_id = ?").run(kind, sourceId);
  if (opts.permanent !== true) return 0;
  const nodeIds = (db().db.query("SELECT DISTINCT node_id FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND node_id IS NOT NULL")
    .all(kind, sourceId) as { node_id: string }[]).map((row) => row.node_id);
  let purged = 0;
  for (const nodeId of nodeIds) {
    const remaining = db().db.query("SELECT COUNT(*) AS n FROM kag_evidence WHERE node_id = ? AND status = 'active' AND NOT (source_kind = ? AND source_id = ?)")
      .get(nodeId, kind, sourceId) as { n: number };
    if (remaining.n > 0) continue;
    // Purging a node also removes its incident edges. Leave the node as invalid if another source
    // still supports one of those edges; permanent forgetting one source must not erase another's.
    const sharedEdge = db().db.query(
      "SELECT 1 AS found FROM kag_edge e JOIN kag_evidence ev ON ev.edge_id = e.id " +
        "WHERE (e.from_id = ? OR e.to_id = ?) AND ev.status = 'active' AND NOT (ev.source_kind = ? AND ev.source_id = ?) LIMIT 1",
    ).get(nodeId, nodeId, kind, sourceId) as { found?: number } | null;
    if (sharedEdge?.found) continue;
    if (purgeKnowledge("node", nodeId, { permanent: true, now })) purged += 1;
  }
  const edgeIds = (db().db.query("SELECT DISTINCT edge_id FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND edge_id IS NOT NULL")
    .all(kind, sourceId) as { edge_id: string }[]).map((row) => row.edge_id);
  for (const edgeId of edgeIds) {
    const remaining = db().db.query("SELECT COUNT(*) AS n FROM kag_evidence WHERE edge_id = ? AND status = 'active' AND NOT (source_kind = ? AND source_id = ?)")
      .get(edgeId, kind, sourceId) as { n: number };
    if (remaining.n > 0) continue;
    if (purgeKnowledge("edge", edgeId, { permanent: true, now })) purged += 1;
  }
  return purged;
}

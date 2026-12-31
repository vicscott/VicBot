import { withNoteSnapshot } from '../wake/memory';
import { capabilityRequestId } from "../capabilities/registry";
import { grantForContext, permissionDigest, type Grant } from "../context/scope";
import type { Actor, IntakeOptions } from "../engine/tasks";
import { db } from "../store";
import { conversationScope } from "../recent-topic";
import { messageDigest } from "../trace";
import { externalChannelActor } from "../semantics/intake";
import { semanticService } from "../semantics";
import type { SemanticFailureReason, SemanticUnderstanding } from "../semantics/types";
import { associativeRecallEnabled, hybridLongMemoryOrder } from '../knowledge/associative';
import { retrieve, type RetrievalHit } from "../knowledge/retrieve";
import { personMessageHits } from "./correction-recall";
import type { Task } from "../types";

/**
 * The Host's semantic record answer.
 *
 * This is the L2 replacement. It reads only what the grant allows, has the semantic service rank
 * the bounded hits and asks one answer operation to decide whether the evidence actually answers the
 * question. A confident answer is returned with its evidence ids; an insufficient, stale or
 * conflicting record is a gap for the worker, never a template sentence. A model failure is a failure
 * with no local fallback.
 */
export type SemanticRecordOutcome =
  | { status: "answered"; reply: string; used: RetrievalHit[]; gaps: string[]; hits: RetrievalHit[] }
  | { status: "none"; gaps: string[]; hits: RetrievalHit[] }
  | { status: "notice"; reply: string; hits: RetrievalHit[] }
  | { status: "failed"; reason: SemanticFailureReason; detail: string; retryable: boolean };

const MAX_HITS = 24;
const MAX_ANSWER_EVIDENCE = 8;

function languageOf(understanding: SemanticUnderstanding): "zh" | "en" {
  return understanding.language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** The grant a record answer runs under: the channel's binding, narrowed for an external chat. */
export function recordAnswerGrant(contextTaskId: string | null, actor: Actor, owner: Task): Grant {
  // Home has no context task; using the hidden decision envelope as the grant would limit a
  // personal record answer to that envelope's own conversation. A full owner device reads the
  // personal scope, exactly as it does for a conversation.
  const projectOpening=!contextTaskId && actor.scope==='full' && owner.meta.kind==='semantic-intake' && owner.meta.project;
  const grant = grantForContext(projectOpening ? owner.id : contextTaskId, actor.scope);
  if (!externalChannelActor(actor)) return grant;
  // A customer chat sees this conversation and nothing else in the owner's record.
  const task = contextTaskId ? db().task(contextTaskId) : owner;
  const root = task ? task.rootId || task.id : null;
  if (root) grant.scopes = grant.scopes.filter((scope) => scope === conversationScope(root));
  else grant.scopes = [];
  grant.knowledge = false;
  return grant;
}

type RecordRetrieval = ReturnType<typeof retrieve>;

function mergeHits(parts: readonly RecordRetrieval[]): RetrievalHit[] {
  const seen = new Set<string>();
  const hits: RetrievalHit[] = [];
  for (const part of parts) {
    for (const hit of part.hits) {
      if (seen.has(hit.id)) continue;
      seen.add(hit.id);
      hits.push(hit);
    }
  }
  return hits;
}

function mergeReports(parts: readonly RecordRetrieval[]): RecordRetrieval["sourceReports"] {
  const merged = new Map<string, RecordRetrieval["sourceReports"][number]>();
  for (const report of parts.flatMap((part) => part.sourceReports)) {
    const existing = merged.get(report.source);
    if (!existing) {
      merged.set(report.source, { ...report });
      continue;
    }
    const rank = { complete: 0, partial: 1, unavailable: 2, denied: 3, "not-attempted": 4 } as const;
    const worse = rank[report.status] > rank[existing.status] ? report.status : existing.status;
    merged.set(report.source, {
      ...existing,
      status: worse,
      ...(existing.detail || report.detail ? { detail: existing.detail ?? report.detail } : {}),
      ...(existing.count != null || report.count != null ? { count: (existing.count ?? 0) + (report.count ?? 0) } : {}),
    });
  }
  return [...merged.values()];
}

/**
 * One read of several independently named subjects.
 *
 * A question can ask for a remembered number, a finished task's result and a book record at once.
 * Reading only the whole sentence, or only the library, lets one surface's zero hide the others. The
 * parts keep their own source reports and unfinished sources; the caller renders each gap separately.
 */
function mergeRetrieval(parts: readonly RecordRetrieval[]): RecordRetrieval {
  const first = parts[0]!;
  return {
    hits: mergeHits(parts),
    used: {
      sources: [...new Set(parts.flatMap((part) => part.used.sources))],
      candidates: parts.reduce((sum, part) => sum + part.used.candidates, 0),
      chars: parts.reduce((sum, part) => sum + part.used.chars, 0),
      ms: parts.reduce((sum, part) => sum + part.used.ms, 0),
    },
    refused: [...new Set(parts.flatMap((part) => part.refused))],
    unfinished: [...new Set(parts.flatMap((part) => part.unfinished))],
    incomplete: parts.some((part) => part.incomplete),
    sourceReports: mergeReports(parts),
    applied: first.applied,
  };
}

function candidateOf(hit: RetrievalHit, index: number): { id: string; kind: string; title: string; text: string } {
  const when = new Date(hit.at).toISOString().slice(0, 10);
  return {
    id: `e${index + 1}`,
    kind: `${hit.kind}/${hit.state}`,
    title: hit.title.slice(0, 500),
    text: `observed: ${when}; state: ${hit.state}\n${hit.snippet.slice(0, 8000)}`,
  };
}

/**
 * Number citations by the candidate id the model saw, not by the order the model happened to list
 * usedIds in. A reply citing only [e2] therefore renders [2], and the source line is also [2].
 */
function numberedReply(reply: string, used: RetrievalHit[], hits: RetrievalHit[], language: "zh" | "en"): string {
  const numberById = new Map<string, number>();
  for (const [index, hit] of hits.entries()) numberById.set(hit.id, index + 1);
  const available = new Set(hits.map((_, index) => index + 1));
  const clean = reply
    .replace(/\[?e(\d{1,3})\]?/giu, (whole, digits: string) => available.has(Number(digits)) ? `[${Number(digits)}]` : whole)
    .trim();
  const sources = used
    .map((hit) => ({ number: numberById.get(hit.id) ?? 0, hit }))
    .filter((entry) => entry.number > 0)
    .sort((left, right) => left.number - right.number)
    .map(({ number, hit }) => {
      const when = new Date(hit.at).toISOString().slice(0, 10);
      return `[${number}] ${hit.title} — ${hit.state} · ${when} · ${hit.ref}`;
    });
  return sources.length ? `${clean}\n\n${language === "zh" ? "来源" : "Sources"}:\n${sources.join("\n")}` : clean;
}

export async function answerFromRecord(
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  owner: Task,
  understanding: SemanticUnderstanding,
  prepared?: import('../context/manager').ParallelTurnPrep | null,
): Promise<SemanticRecordOutcome> {
  const contextTaskId = opts.taskId ?? (!opts.fresh ? opts.context ?? null : null);
  const grant = recordAnswerGrant(contextTaskId, actor, owner);
  const expanded = [text, ...understanding.entities.map((entity) => entity.text)].join(" ").trim().slice(0, 2_000);
  const targets = [...new Set([
    ...understanding.entities.map((entity) => entity.text),
    ...(understanding.personalQuery?.evidenceNeeds ?? []),
  ].map((value) => value.trim()).filter((value) => value.length >= 2))].slice(0, 8);
  const queries=new Set<string>();
  const lookup=(query:string,access:Grant)=>retrieve(query, 'current', access, { limit: MAX_HITS, chars: 1_200, candidates: 200, ms: 250 });
  const read = (query: string): RecordRetrieval => {
    queries.add(query);
    return lookup(query,grant);
  };
  const quotes = understanding.personalQuery?.recordSource === 'own-messages';
  // Each synchronous pass gets one fresh note snapshot. Never retain it across
  // a model call, where edits and revocations can interleave with this request.
  const found=withNoteSnapshot(()=>{
    const messages = externalChannelActor(actor) || actor.scope === 'notify' ? [] : personMessageHits(grant, contextTaskId, actor.device, quotes ? 12 : 2);
    if(quotes) return {hits:messages,used:{sources:[],candidates:messages.length,chars:messages.reduce((n,h)=>n+h.snippet.length,0),ms:0},refused:[],unfinished:[],incomplete:false,sourceReports:[],applied:{ms:250,limit:12,chars:1200,candidates:120}} as RecordRetrieval;
    const parts=[read(expanded)];
    // Look up each named subject independently. A single subject is the fallback
    // if the sentence itself didn't match.
    if(targets.length>=2 || !parts[0]!.hits.length) {
      for(const target of targets) if(!queries.has(target)) parts.push(read(target));
    }
    const result=parts.length===1 ? parts[0]! : mergeRetrieval(parts);
    return messages.length ? {...result,hits:mergeHits([{...result,hits:messages},result])} : result;
  });
  const language = languageOf(understanding);
  if (found.unfinished.length && !found.hits.length) {
    return {
      status: "notice",
      hits: [],
      reply: language === "zh"
        ? "这次检索没读完（时间预算用尽），所以我不会说记录里没有。再问一次，或让我继续查。"
        : "This search did not finish (its time budget ran out), so I will not claim the record has nothing. Ask again, or let me keep looking.",
    };
  }
  if (!found.hits.length) return { status: "none", gaps: [], hits: [] };

  // Both model calls yield control. Recheck every exposed candidate, even
  // uncited ones, because the model could have used them in the reply.
  const changed=():SemanticRecordOutcome=>({status:'notice',hits:[],reply:language==='zh'
    ? '刚才查到的记录或读取权限已变化，暂时无法确认。请重新查询。'
    : 'The records or access changed during lookup. Please ask again.'});
  const current=(exposed:RetrievalHit[])=>withNoteSnapshot(()=>{
    const access=recordAnswerGrant(contextTaskId,actor,owner);
    if(permissionDigest(access)!==permissionDigest(grant))return false;
    const available=externalChannelActor(actor) || actor.scope==='notify' ? [] : personMessageHits(access,contextTaskId,actor.device,quotes?12:2);
    const matches=(hit:RetrievalHit)=>available.some(item=>item.id===hit.id && item.kind===hit.kind && item.scope===hit.scope && item.at===hit.at && item.title===hit.title && item.state===hit.state && item.ref===hit.ref && item.snippet===hit.snippet && JSON.stringify(item.evidence)===JSON.stringify(hit.evidence));
    for(const query of queries){
      if(exposed.every(matches))break;
      available.push(...lookup(query,access).hits);
    }
    return exposed.every(matches);
  });
  // Prepared IDs only influence order among freshly authorized reads. Never promote a snippet to evidence.
  if (prepared && !quotes) {
    const preferred = new Set([
      ...prepared.knowledgeHits.map(h=>`${h.kind}:${h.id}`),
      ...prepared.relatedConversations.map(h=>`message:${h.messageId}`),
      ...prepared.memoryHits.map(h=>`note:${h.id}`),
    ]);
    const weight = (hit: RetrievalHit) => Number(preferred.has(`${hit.kind}:${hit.id}`));
    found.hits = [...found.hits].sort((a,b)=>weight(b)-weight(a));
  }
  const candidates = found.hits.map(candidateOf);
  const base = {
    requestId: opts.clientMsgId ?? messageDigest(text, opts),
    text: expanded,
    authorization: {
      taskId: owner.id,
      requestId: capabilityRequestId(owner),
      kinds: ["answer"],
      scope: actor.scope,
    },
  };
  const ranked = await semanticService().rank({
    ...base,
    requestId: `${base.requestId}:rank`,
    candidates,
    maxItems: Math.min(candidates.length, MAX_HITS),
    timeoutMs: 30_000,
  });
  if (!ranked.ok) return { status: "failed", reason: ranked.reason, detail: ranked.detail, retryable: ranked.retryable };
  if(!current(found.hits))return changed();
  const byCandidate = new Map(candidates.map((candidate, index) => [candidate.id, found.hits[index]!]));
  const rankedHits = ranked.value.order.map((id) => byCandidate.get(id)!).filter(Boolean);
  const hits = !quotes && associativeRecallEnabled() && grant.knowledge && !externalChannelActor(actor)
    ? hybridLongMemoryOrder(rankedHits, text, 'current') : rankedHits;
  if (!hits.length) return { status: "none", gaps: [], hits: found.hits };

  const answerCandidates = hits.slice(0, MAX_ANSWER_EVIDENCE).map(candidateOf);
  const answerHits = new Map(answerCandidates.map((candidate, index) => [candidate.id, hits[index]!]));
  const gaps = [
    ...found.unfinished.map((source) => `${source}: not read before the budget ended`),
    ...found.sourceReports.filter((report) => report.status === "unavailable" || report.status === "partial").map((report) => `${report.source}: ${report.detail ?? report.status}`),
    ...found.refused.map((source) => `${source}: refused by the grant`),
  ];
  const answered = await semanticService().answer({
    ...base,
    text: gaps.length ? `${expanded}\n[retrieval gaps]\n${gaps.slice(0, 8).join("\n")}` : expanded,
    requestId: `${base.requestId}:answer`,
    candidates: answerCandidates,
    maxItems: answerCandidates.length,
    timeoutMs: 30_000,
  });
  if (!answered.ok) return { status: "failed", reason: answered.reason, detail: answered.detail, retryable: answered.retryable };
  if(!current(hits.slice(0,MAX_ANSWER_EVIDENCE)))return changed();
  const value = answered.value;
  if (!value.confident || value.format === "gap") {
    return {
      status: "none",
      gaps: value.gaps.length ? value.gaps : [language === "zh" ? "现有记录不足以回答。" : "The record does not settle the question."],
      hits,
    };
  }
  const used = value.usedIds.map((id) => answerHits.get(id)!).filter(Boolean);
  if (!used.length) return { status: "none", gaps: value.gaps, hits };
  const original = quotes && !used.some(hit => value.reply.includes(hit.snippet))
    ? used.map(hit => `> ${hit.snippet}`).join('\n') : '';
  const reply = numberedReply([original,value.reply].filter(Boolean).join('\n\n'), used, hits, language);
  return { status: "answered", reply, used, gaps: value.gaps, hits };
}

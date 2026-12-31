import { db } from "../store";
import {
  listDependencies,
  memoryObjectId,
  resolveEffectiveMemory,
  verifyDependencyChain,
  versionRef,
} from "../memory/core";
import { disclosureFor, grantForTask, permissionDigest, type DisclosureLevel, type Grant, type MemoryPurpose, type MemoryRecipient } from "../context/scope";
import { contentHash } from "../hash";
import { commitMemory, memoryRevisions } from "../memory-commit";
import { conversationScope, ownerId, personalScope, projectScope, recentTopics } from "../recent-topic";
import { longNotes, projectForTask, projectIdForLabel, type LongNote } from "../wake/memory";
import { retrieve, queryTerms, type RetrievalHit } from "./retrieve";
import {
  knowledgeEvidence,
  knowledgeHistory,
  knowledgeNode,
  knowledgeQuery,
  knowledgeRelations,
  type KnowledgeObjectKind,
  type KnowledgePath,
  type KnowledgeRelationView,
} from "./graph";
import { readablePages, history as wikiHistory, WIKI_KINDS, type WikiKind, type WikiPage } from "../wiki";
import { getProposal, listProposals, proposeCorrection, proposeWiki, recommendProposal, type AgentProposalSummary } from "./proposals";
import { agentTool } from "./agent-tools";
import { matchesSelectedProject } from './note-scope';
import { talkAllowsRoot } from '../context/talk-history';
import { invokeSourceTool } from "./source-tools";

/**
 * The Memory Service behind the tool gateway.
 *
 * Every entry point here is a read of an already-authorized grant, or a candidate that a person will
 * review. Nothing in this file decides whether the task may act; the gateway re-checks the attempt,
 * budget, memory epoch and disclosure before handing the request over. This file does not widen a
 * grant: it filters a note or a graph object before it is named or scored.
 */

export interface AgentMemoryContext {
  taskId: string;
  attemptId: string;
  grant: Grant;
  recipient: MemoryRecipient;
  purpose: MemoryPurpose;
  /** The question being answered cannot corroborate itself. */
  excludeTrace?: string | null;
}

export interface AgentToolResult {
  level: DisclosureLevel;
  result: unknown;
}

type Input = Record<string, unknown>;

function text(input: Input, name: string, max: number, required = false): string | undefined {
  const value = input[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  const trimmed = value.trim();
  if (!trimmed && required) throw new Error(`${name} is required`);
  return trimmed.slice(0, max);
}

function integer(input: Input, name: string, min: number, max: number, fallback: number): number {
  const value = input[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function boolean(input: Input, name: string, fallback = false): boolean {
  const value = input[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}

function choice<T extends string>(input: Input, name: string, allowed: readonly T[], fallback?: T): T | undefined {
  const value = input[name];
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new Error(`${name} must be one of ${allowed.join(", ")}`);
  return value as T;
}

/**
 * A note can carry the stable project id, while a task's grant carries the project label the person
 * used. Existing retrieval accepts both when they resolve to the same note, and this reader does the
 * same: either scope names the same project, never a different one.
 */
function noteScopes(note: Pick<LongNote, "visibility" | "project" | "projectLabel">): string[] {
  if (note.visibility === "global" || note.project === "general" || note.project === "global") return [personalScope(ownerId())];
  const scopes = [projectScope(note.project)];
  if (note.projectLabel && projectIdForLabel(note.projectLabel).id === note.project) scopes.push(projectScope(note.projectLabel));
  return [...new Set(scopes)];
}

function noteReadable(note: LongNote, grant: Grant): boolean {
  if (note.deleted || !matchesSelectedProject(note,grant)) return false;
  return noteScopes(note).some((scope) => grant.scopes.includes(scope));
}

/** The disclosure level a note body falls under. Global/life/general notes are personal, not project. */
function noteLevel(note: Pick<LongNote, "visibility" | "project" | "area">): DisclosureLevel {
  if (note.visibility === "global" || note.area === "life" || note.project === "general" || note.project === "global") return "private";
  return "project";
}

function assertNote(note: LongNote | undefined, grant: Grant): LongNote {
  if (!note || !noteReadable(note, grant)) throw new Error("no such memory note in this grant");
  return note;
}

function allow(ctx: AgentMemoryContext, level: DisclosureLevel): void {
  const decision = disclosureFor(ctx.grant, { recipient: ctx.recipient, purpose: ctx.purpose, level });
  if (!decision.allowed) throw new Error(decision.reason ?? "this recipient may not receive that record");
}

function hideForExternal(ctx: AgentMemoryContext): boolean {
  return ctx.recipient === "stdio";
}

function compactHit(hit: RetrievalHit, ctx: AgentMemoryContext): Record<string, unknown> | null {
  if (hit.kind !== "note" && hit.kind !== "message") return null;
  if (hit.kind === "message") {
    if (hideForExternal(ctx)) return null;
    if (ctx.excludeTrace && db().threadRow(Number(hit.id.replace(/^thread:/,'')))?.traceId===ctx.excludeTrace) return null;
    return {
      id: hit.id,
      kind: hit.kind,
      title: hit.title,
      snippet: hit.snippet.slice(0, 400),
      at: hit.at,
      state: hit.state,
      why: hit.why,
      evidence: hit.evidence,
      links: hit.links ?? [],
    };
  }
  const noteId = hit.ref;
  const note = longNotes().find((entry) => entry.id === noteId);
  if (!note || !noteReadable(note, ctx.grant)) return null;
  const level = noteLevel(note);
  if (!disclosureFor(ctx.grant, { recipient: ctx.recipient, purpose: ctx.purpose, level }).allowed) return null;
  return {
    id: note.id,
    kind: "note",
    title: note.title || note.subject || note.topic || note.key,
    topic: note.topic,
    key: note.key,
    snippet: hideForExternal(ctx) ? hit.snippet.slice(0, 240) : hit.snippet,
    at: hit.at,
    updated: note.updated,
    state: hit.state,
    version: note.version,
    origin: note.origin,
    visibility: note.visibility,
    project: note.project,
    why: hit.why,
    evidence: { ...hit.evidence, ...(hideForExternal(ctx) ? { locator: undefined } : {}) },
  };
}

function memorySearch(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const query = text(input, "query", 512, true)!;
  const intent = choice(input, "intent", ["current", "history", "decision", "topic", "verbatim"] as const, "current")!;
  const limit = integer(input, "limit", 1, 20, 8);
  const found = retrieve(query, intent, ctx.grant, { limit: Math.max(limit * 2, 12), chars: 3200, candidates: 200 },
    {memorySearch:hideForExternal(ctx) ? 'notes' : 'notes-and-messages'});
  const hits = found.hits.map((hit) => compactHit(hit, ctx)).filter((hit): hit is Record<string, unknown> => !!hit).slice(0, limit);
  return {
    level: hits.some((hit) => hit.kind === "note") ? "project" : hits.length ? (hideForExternal(ctx) ? "project" : "private") : "shared",
    result: {
      hits,
      refused: found.refused,
      unfinished: found.unfinished,
      incomplete: found.incomplete || found.unfinished.length > 0,
      note: found.incomplete ? "some sources did not run; this is not proof that the record has nothing" : undefined,
    },
  };
}

function memoryRecall(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const id = text(input, "id", 120, true)!;
  const note = assertNote(longNotes().find((entry) => entry.id === id), ctx.grant);
  if (!note.recall) throw new Error("this note is paused from recall");
  const level = noteLevel(note);
  allow(ctx, level);
  return {
    level,
    result: {
      id: note.id,
      key: note.key,
      title: note.title,
      topic: note.topic,
      subject: note.subject,
      text: note.text,
      version: note.version,
      updated: note.updated,
      origin: note.origin,
      source: note.source,
      sourceRef: note.sourceRef,
      project: note.project,
      projectLabel: note.projectLabel,
      visibility: note.visibility,
      area: note.area,
      recall: note.recall,
      corrects: note.corrects,
    },
  };
}

function memoryHistory(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const id = text(input, "id", 120, true)!;
  const note = assertNote(longNotes().find((entry) => entry.id === id), ctx.grant);
  allow(ctx, noteLevel(note));
  const limit = integer(input, "limit", 1, 50, 20);
  const revisions = memoryRevisions(note.id).slice(0, limit).map((entry) => ({
    action: entry.action,
    at: entry.at,
    device: hideForExternal(ctx) ? undefined : entry.device,
  }));
  const activity: Record<string, unknown>[] = [];
  if (!hideForExternal(ctx) && note.source) {
    const sourceTask = db().task(note.source);
    const root = sourceTask?.rootId ?? note.source;
    // A project note may cite a conversation this turn does not hold. The locator remains useful;
    // the message body does not travel without that conversation's own scope.
    const readsConversation = ctx.grant.scopes.includes(conversationScope(root));
    for (const row of db().threadFor([note.source], Math.min(limit, 20))) {
      activity.push({
        kind: "message",
        id: `thread:${row.id}`,
        taskId: row.taskId,
        at: row.ts,
        author: row.author,
        messageKind: row.kind,
        delivery: row.delivery,
        ...(readsConversation ? { text: row.text.slice(0, 1000) } : { textWithheld: true }),
        pointer: row.pointer,
      });
    }
  }
  return { level: noteLevel(note), result: { id: note.id, version: note.version, recall: note.recall, deleted: note.deleted ?? false, revisions, activity, activityOmitted: hideForExternal(ctx) } };
}


function memoryPropose(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const body = text(input, "text", 2000, true)!;
  const key = text(input, "key", 120) ?? `model-${contentHash(body).slice(0, 16)}`;
  const subject = text(input, "subject", 120) ?? key;
  const area = choice(input, "area", ["research", "life", "general"] as const, "general")!;
  const visibility = choice(input, "visibility", ["project", "global"] as const, "project")!;
  const sourceRef = text(input, "sourceRef", 300) ?? `task:${ctx.taskId}`;
  const task = db().task(ctx.taskId);
  if (!task) throw new Error("the task no longer exists");
  commitMemory(task.id, [{
    key,
    subject,
    text: body,
    scope: "long",
    area,
    visibility,
    origin: "model",
    sourceRef,
    recall: true,
  }], { device: "agent", scope: "full" }, { origin: "model", sourceRef, requireDone: false });
  const candidate = db().memoryCandidates(50).find((entry) =>
    entry.taskId === task.id && entry.write.text === body && entry.write.scope === "long" &&
    (entry.write.visibility ?? "project") === visibility);
  return {
    level: "proposal",
    result: {
      id: candidate?.id ?? null,
      status: candidate ? "pending_review" : "already_present",
      message: "The candidate is in the person's memory inbox; it is not recalled until accepted.",
    },
  };
}

function memoryProposeCorrection(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const id = text(input, "id", 120, true)!;
  const note = assertNote(longNotes().find((entry) => entry.id === id), ctx.grant);
  allow(ctx, noteLevel(note));
  if (typeof input.expectedVersion !== "number") throw new Error("expectedVersion is required; read the note before proposing a correction");
  const expectedVersion = integer(input, "expectedVersion", 1, Number.MAX_SAFE_INTEGER, note.version);
  const body = text(input, "text", 2000, true)!;
  const proposal = proposeCorrection({ note, expectedVersion, text: body, sourceRef: text(input, "sourceRef", 300) }, { taskId: ctx.taskId, attemptId: ctx.attemptId });
  return { level: "proposal", result: { id: proposal.id, status: proposal.status, message: "The correction is pending the person's review; the current note is unchanged." } };
}

function projectReadable(task: { meta: Record<string, string> }, grant: Grant): boolean {
  const raw = typeof task.meta.project === "string" ? task.meta.project.trim() : "";
  const id = projectForTask(task as Parameters<typeof projectForTask>[0]).id;
  if (id === "general") return grant.scopes.includes(personalScope(ownerId()));
  return (!!raw && grant.scopes.includes(projectScope(raw))) || grant.scopes.includes(projectScope(id));
}

function candidateVisible(candidate: { taskId: string; write: { visibility?: string; project?: string } }, ctx: AgentMemoryContext): boolean {
  const task = db().task(candidate.taskId);
  if (!task) return false;
  if (candidate.write.visibility === "global") {
    return ctx.grant.scopes.includes(personalScope(ownerId())) &&
      disclosureFor(ctx.grant, { recipient: ctx.recipient, purpose: ctx.purpose, level: "private" }).allowed;
  }
  return projectReadable(task, ctx.grant) &&
    disclosureFor(ctx.grant, { recipient: ctx.recipient, purpose: ctx.purpose, level: "project" }).allowed;
}

function memoryCandidates(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const limit = integer(input, "limit", 1, 50, 20);
  const inbox = db().memoryCandidates(limit * 2).filter((entry) => candidateVisible(entry, ctx)).slice(0, limit).map((entry) => ({
    id: entry.id,
    kind: "memory",
    taskId: entry.taskId,
    createdAt: entry.createdAt,
    subject: entry.write.subject,
    excerpt: entry.write.text.slice(0, 240),
    area: entry.write.area,
    visibility: entry.write.visibility,
    sourceRef: entry.write.sourceRef,
    proposal: false,
  }));
  const proposals = listProposals({ status: "pending", limit: limit * 2 })
    .filter((entry) => proposalVisible(entry, ctx))
    .slice(0, limit)
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      taskId: entry.taskId,
      createdAt: entry.createdAt,
      subject: entry.subject,
      excerpt: entry.excerpt,
      scope: entry.scope,
      project: entry.project,
      review: entry.review,
      proposal: true,
    }));
  return { level: "project", result: { candidates: [...inbox, ...proposals].slice(0, limit) } };
}

function proposalVisible(proposal: AgentProposalSummary, ctx: AgentMemoryContext): boolean {
  const level: DisclosureLevel = proposal.scope.startsWith("personal:") ? "private" : "project";
  if (!disclosureFor(ctx.grant, { recipient: ctx.recipient, purpose: ctx.purpose, level }).allowed) return false;
  if (proposal.scope && ctx.grant.scopes.includes(proposal.scope)) return true;
  // A note may store the stable project id while the grant names the human label. Resolve both
  // through the proposing task; never fall back to "a librarian may see every project".
  const task = db().task(proposal.taskId);
  return !!task && projectReadable(task, ctx.grant);
}

function memoryReviewCandidate(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const id = text(input, "id", 120, true)!;
  const recommendation = choice(input, "recommendation", ["accept", "reject"] as const);
  if (!recommendation) throw new Error("recommendation is required");
  const note = text(input, "note", 1000) ?? "";
  if (id.startsWith("ap_")) {
    const proposal = getProposal(id);
    if (!proposal || !proposalVisible(proposal, ctx)) throw new Error("no such candidate");
    const updated = recommendProposal(id, { taskId: ctx.taskId, recommendation, note });
    if (!updated) throw new Error("no such candidate");
    return { level: "proposal", result: { id: updated.id, status: updated.status, review: updated.review, message: "Recommendation recorded. The person still decides." } };
  }
  if (!/^mc_[0-9a-f]{32}$/.test(id)) throw new Error("no such candidate");
  const candidate = db().memoryCandidate(id);
  if (!candidate) throw new Error("no such candidate");
  if (candidate.taskId === ctx.taskId) throw new Error("a task may not review its own candidate");
  const proposer = db().task(candidate.taskId);
  const reviewer = db().task(ctx.taskId);
  if (proposer && reviewer && proposer.rootId === reviewer.rootId) throw new Error("a candidate must be reviewed outside the conversation that produced it");
  if (!candidateVisible(candidate, ctx)) throw new Error("the candidate belongs to a project this task cannot read");
  const current = candidate as unknown as Record<string, unknown>;
  current.review = { taskId: ctx.taskId, recommendation, note: note.slice(0, 1000), at: Date.now() };
  db().db.query("UPDATE memory_candidates SET data = ? WHERE id = ? AND data IS NOT NULL").run(JSON.stringify(current), id);
  db().ledger({ taskId: ctx.taskId, runId: null, action: "memory.candidate.recommended", initiator: "agent", device: null, detail: { id, recommendation } });
  return { level: "proposal", result: { id, status: "pending", review: current.review, message: "Recommendation recorded. The person still decides." } };
}

function pathView(path: KnowledgePath): Record<string, unknown> {
  const node = path.node;
  return {
    id: node.id,
    label: node.label,
    kind: node.kind,
    status: node.status,
    verification: node.verification,
    scope: node.scope,
    version: node.version,
    validFrom: node.validFrom,
    validTo: node.validTo,
    hops: path.hops,
    why: path.why,
    relations: path.relations,
  };
}

function knowledgeSearch(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const query = text(input, "query", 512, true)!;
  const intent = choice(input, "intent", ["current", "history", "decision", "topic", "verbatim"] as const, "current")!;
  const hops = integer(input, "hops", 1, 2, 2) as 1 | 2;
  const limit = integer(input, "limit", 1, 20, 8);
  const found = knowledgeQuery({ query, terms: queryTerms(query), grant: ctx.grant, intent, limit, hops, candidates: 160, includeStarts: true });
  return {
    level: "shared",
    result: {
      available: found.available,
      epoch: found.epoch,
      incomplete: found.incomplete,
      starts: found.starts.map(pathView),
      paths: found.paths.map(pathView),
      note: found.available ? undefined : "the knowledge graph is unavailable; authorized direct retrieval is unaffected",
    },
  };
}

function relationView(view: KnowledgeRelationView): Record<string, unknown> {
  return {
    relation: view.edge.relation,
    direction: view.direction,
    edgeId: view.edge.id,
    edgeVersion: view.edge.version,
    status: view.edge.status,
    verification: view.edge.verification,
    node: {
      id: view.node.id,
      label: view.node.label,
      kind: view.node.kind,
      status: view.node.status,
      verification: view.node.verification,
      version: view.node.version,
    },
  };
}

function knowledgeRelationTool(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const id = text(input, "id", 120, true)!;
  const limit = integer(input, "limit", 1, 50, 20);
  const anchor = knowledgeNode(id, ctx.grant);
  if (!anchor) throw new Error("no such knowledge object in this grant");
  return {
    level: "shared",
    result: {
      id: anchor.id,
      label: anchor.label,
      version: anchor.version,
      relations: knowledgeRelations(id, ctx.grant, { limit }).map(relationView),
    },
  };
}

function timeline(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const query = text(input, "query", 512);
  const id = text(input, "id", 120);
  const limit = integer(input, "limit", 1, 50, 25);
  const history = boolean(input, "history", false);
  if (!query && !id) throw new Error("give a query or an id");
  let paths: KnowledgePath[] = [];
  if (id) {
    const node = knowledgeNode(id, ctx.grant);
    if (!node) throw new Error("no such knowledge object in this grant");
    paths = [{ node, score: 1, hops: 0, why: ["named"], relations: [] }];
    for (const relation of knowledgeRelations(id, ctx.grant, { limit: Math.min(limit, 20) })) {
      const target = knowledgeNode(relation.node.id, ctx.grant);
      if (target) paths.push({ node: target, score: 0.5, hops: 1, why: [`${relation.edge.relation} ${node.label}`], relations: [] });
    }
  } else {
    const found = knowledgeQuery({ query: query!, terms: queryTerms(query!), grant: ctx.grant, intent: "history", limit, hops: 1, candidates: 120, includeStarts: true });
    paths = [...found.starts, ...found.paths];
  }
  const seen = new Set<string>();
  const entries: Record<string, unknown>[] = [];
  for (const path of paths) {
    if (seen.has(path.node.id)) continue;
    seen.add(path.node.id);
    const at = path.node.validFrom ?? path.node.createdAt ?? path.node.updatedAt;
    entries.push({
      kind: "object",
      id: path.node.id,
      title: path.node.label,
      at,
      status: path.node.status,
      verification: path.node.verification,
      version: path.node.version,
      validFrom: path.node.validFrom,
      validTo: path.node.validTo,
      ref: `knowledge:node:${path.node.id}`,
    });
    if (history) {
      for (const revision of knowledgeHistory("node", path.node.id, Math.min(limit, 20))) {
        entries.push({
          kind: "revision",
          id: `${path.node.id}@v${revision.version}`,
          title: path.node.label,
          at: revision.at,
          action: revision.action,
          actor: revision.actor,
          version: revision.version,
          ref: `knowledge:node:${path.node.id}`,
          body: hideForExternal(ctx) ? undefined : revision.after,
        });
      }
    }
  }
  entries.sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0));
  return { level: "shared", result: { entries: entries.slice(0, limit), incomplete: paths.length > limit } };
}

function evidenceSourceState(row: { sourceKind: string; sourceId: string; sourceVersion: string }, ctx: AgentMemoryContext): { readable: boolean; stale: boolean } {
  switch (row.sourceKind) {
    case "note": {
      const note = longNotes().find((entry) => entry.id === row.sourceId);
      if (!note || !noteReadable(note, ctx.grant)) return { readable: false, stale: false };
      return { readable: true, stale: !!row.sourceVersion && String(note.version) !== row.sourceVersion };
    }
    case "task": {
      const task = db().task(row.sourceId);
      if (!task) return { readable: false, stale: false };
      const scope = conversationScope(task.rootId || task.id);
      if (!ctx.grant.scopes.includes(scope) && !ctx.grant.scopes.includes(personalScope(ownerId()))) return { readable: false, stale: false };
      return { readable: true, stale: !!row.sourceVersion && String(task.updatedAt) !== row.sourceVersion };
    }
    case "message": {
      const id = Number(row.sourceId.replace(/^thread:/, ""));
      const message = Number.isSafeInteger(id) ? db().threadRow(id) : null;
      if (!message || message.delivery !== "sent") return { readable: false, stale: false };
      const task = message.taskId ? db().task(message.taskId) : null;
      if (!task) return { readable: false, stale: false };
      if (!ctx.grant.scopes.includes(conversationScope(task.rootId || task.id)) && !ctx.grant.scopes.includes(personalScope(ownerId()))) return { readable: false, stale: false };
      return { readable: true, stale: false };
    }
    case "source": {
      const source = db().savedSource(row.sourceId);
      if (!source) return { readable: false, stale: false };
      const readable = !source.rootId || ctx.grant.scopes.some((scope) => scope === conversationScope(source.rootId!) || scope === personalScope(ownerId()));
      return { readable, stale: readable && !!row.sourceVersion && String(source.updatedAt) !== row.sourceVersion };
    }
    case "wiki": {
      const page = readablePages(ctx.grant).find((entry) => entry.id === row.sourceId);
      if (!page) return { readable: false, stale: false };
      return { readable: true, stale: !!row.sourceVersion && String(page.version) !== row.sourceVersion };
    }
    case "concept":
      return { readable: ctx.grant.scopes.includes(personalScope(ownerId())), stale: false };
    case "external":
      return { readable: true, stale: false };
    default:
      return { readable: false, stale: false };
  }
}

function knowledgeEvidenceTool(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const kind = choice(input, "kind", ["node", "edge"] as const) as KnowledgeObjectKind | undefined;
  if (!kind) throw new Error("kind must be node or edge");
  const id = text(input, "id", 120, true)!;
  if (kind === "node") {
    if (!knowledgeNode(id, ctx.grant)) throw new Error("no such knowledge object in this grant");
  } else {
    const edge = db().db.query("SELECT from_id, to_id FROM kag_edge WHERE id = ?").get(id) as { from_id: string; to_id: string } | null;
    if (!edge || !knowledgeNode(edge.from_id, ctx.grant) || !knowledgeNode(edge.to_id, ctx.grant)) throw new Error("no such knowledge relation in this grant");
  }
  const active = knowledgeEvidence(kind, id, ctx.grant);
  const evidence = active
    .filter((row) => {
      const source = evidenceSourceState(row, ctx);
      if (!source.readable) return false;
      if (hideForExternal(ctx) && (row.sourceKind === "note" || row.sourceKind === "message")) return false;
      return true;
    })
    .map((row) => {
      const source = evidenceSourceState(row, ctx);
      return {
        id: row.id,
        sourceKind: row.sourceKind,
        sourceId: row.sourceId,
        sourceVersion: row.sourceVersion,
        state: source.stale ? "stale" : row.status,
        verified: !source.stale,
        locator: source.stale || (hideForExternal(ctx) && (row.sourceKind === "note" || row.sourceKind === "message" || row.sourceKind === "task" || row.sourceKind === "concept")) ? undefined : row.locator,
      };
    });
  return { level: "shared", result: { kind, id, evidence, note: "a stale source is reported, not quoted" } };
}

function wikiSearch(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const query = text(input, "query", 512, true)!;
  const limit = integer(input, "limit", 1, 20, 8);
  const terms = queryTerms(query);
  const literal = query.toLowerCase();
  const scored = readablePages(ctx.grant)
    .filter((page) => disclosureFor(ctx.grant, { recipient: ctx.recipient, purpose: ctx.purpose, level: pageLevel(page) }).allowed)
    .map((page) => {
      const haystack = `${page.title}\n${page.body}\n${page.project}`.toLowerCase();
      // A query made only of stop words is not a request for every page.
      const why = terms.length ? terms.filter((term) => haystack.includes(term.toLowerCase())) : (haystack.includes(literal) ? [query] : []);
      return { page, why, score: why.length * 2 + (page.title.toLowerCase().includes(literal) ? 3 : 0) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.page.updated - a.page.updated)
    .slice(0, limit);
  return {
    level: scored.some(({ page }) => pageLevel(page) === "private") ? "private" : "shared",
    result: {
      pages: scored.map(({ page, why }) => ({
        id: page.id,
        kind: page.kind,
        slug: page.slug,
        title: page.title,
        scope: page.scope,
        project: page.project,
        version: page.version,
        updated: page.updated,
        edited: page.edited,
        partial: page.partial,
        why,
        excerpt: page.body.slice(0, 240),
      })),
    },
  };
}

function pageLevel(page: Pick<WikiPage, "kind" | "scope">): DisclosureLevel {
  return page.kind === "me" || page.scope.startsWith("personal:") ? "private" : "shared";
}

function pageView(page: WikiPage): Record<string, unknown> {
  return {
    id: page.id,
    kind: page.kind,
    slug: page.slug,
    title: page.title,
    scope: page.scope,
    project: page.project,
    version: page.version,
    updated: page.updated,
    edited: page.edited,
    partial: page.partial,
    sources: page.sources,
    body: page.body,
  };
}

function wikiRead(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const id = text(input, "id", 200);
  const kind = choice(input, "kind", WIKI_KINDS, undefined);
  const slug = text(input, "slug", 200);
  let page: WikiPage | undefined;
  if (id) {
    const match = /^wiki:([a-z]+):(.+)$/.exec(id);
    if (!match) throw new Error("id must look like wiki:<kind>:<slug>");
    page = readablePages(ctx.grant).find((entry) => entry.id === id);

  } else if (kind && slug) {
    page = readablePages(ctx.grant).find((entry) => entry.kind === kind && entry.slug === slug);
  } else throw new Error("give an id, or kind and slug");
  if (!page) throw new Error("no such wiki page in this grant");
  allow(ctx, pageLevel(page));
  return {
    level: pageLevel(page),
    result: {
      ...pageView(page),
      history: wikiHistory(page.id).slice(0, 10).map((entry) => ({
        version: entry.version,
        at: entry.at,
        source: entry.source,
        body: hideForExternal(ctx) ? undefined : entry.body,
      })),
    },
  };
}

function wikiPropose(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const kind = choice(input, "kind", WIKI_KINDS, undefined)!;
  const title = text(input, "title", 160, true)!;
  const body = text(input, "body", 12000, true)!;
  const rawSources = input.sources;
  if (!Array.isArray(rawSources) || !rawSources.length) throw new Error("a page needs at least one source");
  const sources = rawSources.slice(0, 16).map((value) => {
    if (!value || typeof value !== "object") throw new Error("each source must be an object");
    const source = value as Record<string, unknown>;
    const sourceKind = choice(source, "kind", ["task", "message", "source", "concept", "person", "note", "wiki"] as const, "task")!;
    const sourceId = text(source, "id", 200, true)!;
    const version = text(source, "version", 80) ?? "";
    return { kind: sourceKind, id: sourceId, version };
  });
  const scope = text(input, "scope", 120) ?? (ctx.grant.scopes.find((entry) => entry.startsWith("proj:")) ?? personalScope(ownerId()));
  if (!ctx.grant.scopes.includes(scope)) throw new Error("the proposal scope is not in this grant");
  if (kind === "me" || scope.startsWith("personal:")) allow(ctx, "private");
  const project = text(input, "project", 120) ?? projectForTask(db().task(ctx.taskId) ?? { cwd: "", meta: {} }).label;
  const expectedVersion = input.expectedVersion === undefined ? undefined : integer(input, "expectedVersion", 1, Number.MAX_SAFE_INTEGER, 1);
  const proposal = proposeWiki({
    taskId: ctx.taskId,
    attemptId: ctx.attemptId,
    suggestion: { kind, title, body, sources, scope, project, expectedVersion },
  });
  return { level: "proposal", result: { id: proposal.id, status: proposal.status, message: "The page is pending human review; nothing was written." } };
}

function projectContext(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const task = db().task(ctx.taskId);
  if (!task) throw new Error("the task no longer exists");
  const project = projectForTask(task);
  const projectScopeId = task.meta.project?.trim() ? projectScope(task.meta.project.trim()) : null;
  const scope = projectScopeId && ctx.grant.scopes.includes(projectScopeId)
    ? projectScopeId
    : ctx.grant.scopes.find((entry) => entry.startsWith("proj:")) ?? personalScope(ownerId());
  if (!ctx.grant.scopes.includes(scope) && !ctx.grant.scopes.includes(personalScope(ownerId()))) throw new Error("this task cannot read the project");
  const external = hideForExternal(ctx);
  if (external && (!projectScopeId || scope !== projectScopeId || !ctx.grant.scopes.includes(scope))) {
    throw new Error('External project context requires an explicit authorized project');
  }
  const limit = integer(input, "limit", 1, 20, 8);
  const tasks = db().tasks(300).filter((entry) =>
    !entry.parentId && !entry.meta.mergedInto && entry.status !== "cancelled" && projectForTask(entry).id === project.id &&
    talkAllowsRoot(ctx.grant,entry.id) && (!external || entry.meta.project?.trim() === task.meta.project?.trim()));
  const allNotes = longNotes().filter((note) => note.recall && noteReadable(note, ctx.grant) && note.project === project.id &&
    (!external || noteLevel(note) === 'project'));
  const notes = allNotes.slice(0, external ? limit : 50);
  const allPages = readablePages(ctx.grant).filter((page) => page.scope === scope || (!external && page.project === project.id));
  const pages = allPages.slice(0, limit);
  const projectKeys = new Set([project.id, ...(task.meta.project?.trim() ? [task.meta.project.trim()] : [])]);
  const topics = recentTopics({ scopes: ctx.grant.scopes, limit: limit * 2 })
    .filter((topic) => projectKeys.has(topic.projectId) && talkAllowsRoot(ctx.grant,topic.rootId) && (!external || topic.scopeId === scope))
    .slice(0, limit);
  return {
    level: "project",
    result: {
      id: project.id,
      label: project.label,
      scope,
      tasks: {
        total: tasks.length,
        recent: tasks.slice(0, limit).map((entry) => ({ id: entry.id, title: entry.title, status: entry.status, updatedAt: entry.updatedAt })),
      },
      notes: {
        total: allNotes.length,
        keys: notes.map((note) => ({ id: note.id, key: note.key, topic: note.topic, subject: note.subject, version: note.version, visibility: note.visibility, area: note.area })),
      },
      pages: {
        total: allPages.length,
        recent: pages.map((page) => ({ id: page.id, title: page.title, kind: page.kind, version: page.version, edited: page.edited, partial: page.partial })),
      },
      decisions: topics.map((topic) => ({
        topicId: topic.topicId,
        title: topic.title,
        decisions: topic.decisions.map((decision) => ({ text: decision.text, refs: decision.refs })),
        pending: topic.pending,
      })),
    },
  };
}

/**
 * The bounded project context a host handoff may reuse.
 *
 * This is the same `project_context` reader the agent tools use, with two deliberate differences:
 * the host performs the read for a handoff rather than handing the tool to the receiving agent, and
 * the recipient is the external one. The result therefore carries ids, keys, titles, versions and
 * references only -- never a note body, a conversation row or another project's records. The grant
 * and the explicit project scope are re-derived here, not accepted from the caller.
 */
export interface ProjectContextHandoff {
  projectId: string;
  scope: string;
  grantRevision: number;
  permission: string;
  result: unknown;
}

export function projectContextHandoff(taskId: string, limit = 5): ProjectContextHandoff | null {
  const task = db().task(taskId);
  if (!task || task.status === "cancelled") return null;
  const explicit = task.meta.project?.trim();
  if (!explicit) return null;
  const scope = projectScope(explicit);
  const grant = grantForTask(task);
  if (!grant.knowledge || !grant.caps.read || !grant.scopes.includes(scope)) return null;
  if (!disclosureFor(grant, { recipient: "stdio", purpose: "research", level: "project" }).allowed) return null;
  const invoked = projectContext({ limit }, { taskId, attemptId: `handoff:${taskId}`, grant, recipient: "stdio", purpose: "research" });
  const result = invoked.result as { id?: unknown };
  return {
    projectId: typeof result.id === "string" && result.id ? result.id : projectForTask(task).id,
    scope,
    grantRevision: grant.revision,
    permission: permissionDigest(grant),
    result: invoked.result,
  };
}

function memoryFind(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const kind = choice(input, "kind", ["all", "note", "message", "wiki", "source"] as const, "all")!;
  const query = text(input, "query", 512, true)!;
  const limit = integer(input, "limit", 1, 20, 8);
  const items: Record<string, unknown>[] = [];
  let incomplete = false;
  let level: DisclosureLevel = "shared";

  if (kind === "all" || kind === "note" || kind === "message") {
    const base = memorySearch({ query, intent: input.intent, limit }, ctx);
    const res = base.result as { hits: Record<string, unknown>[]; incomplete?: boolean };
    if (res.incomplete) incomplete = true;
    for (const hit of res.hits) {
      if (kind !== "all" && hit.kind !== kind) continue;
      const k = hit.kind === "note" ? "note" : "message";
      const bareId = String(hit.id).replace(/^thread:/u, "");
      const ver = typeof hit.version === "number" ? hit.version : typeof hit.at === "number" ? hit.at : 1;
      items.push({
        ...hit,
        memoryId: memoryObjectId(k, bareId),
        ...(typeof hit.version === "number" ? { ref: versionRef(memoryObjectId(k, bareId), hit.version) } : {}),
        version: ver,
      });
    }
    if (base.level === "private") level = "private";
    else if (base.level === "project" && level === "shared") level = "project";
  }

  if (kind === "all" || kind === "wiki") {
    const wikiOut = wikiSearch({ query, limit }, ctx);
    const wikiRes = wikiOut.result as { pages: Record<string, unknown>[] };
    if (wikiOut.level === "private") level = "private";
    else if (wikiOut.level === "project" && level === "shared") level = "project";
    for (const page of wikiRes.pages) {
      const id = String(page.id);
      const ver = Number(page.version ?? 1);
      items.push({
        id,
        kind: "wiki",
        memoryId: memoryObjectId("wiki", id),
        ref: versionRef(memoryObjectId("wiki", id), ver),
        title: page.title,
        version: ver,
        snippet: String(page.excerpt ?? ""),
      });
    }
  }

  if (kind === "all" || kind === "source") {
    const srcRes = invokeSourceTool("source_search", { query, limit }, ctx).result as { sources?: Record<string, unknown>[] };
    for (const src of srcRes.sources ?? []) {
      const id = String(src.id);
      const ver = Number(src.version ?? 1);
      items.push({
        id,
        kind: "source",
        memoryId: memoryObjectId("source", id),
        ...(Number.isSafeInteger(ver) && ver >= 1 ? { ref: versionRef(memoryObjectId("source", id), ver) } : {}),
        title: src.title ?? id,
        version: src.version ?? ver,
        snippet: String(src.excerpt ?? src.snippet ?? ""),
      });
    }
    if ((srcRes.sources ?? []).length && level === "shared") level = "project";
  }

  return {
    level,
    result: {
      hits: items.slice(0, limit),
      incomplete,
    },
  };
}

function scopeChainForGrant(ctx: AgentMemoryContext): string[] {
  const external = hideForExternal(ctx);
  const canPrivate = !external && disclosureFor(ctx.grant, { recipient: ctx.recipient, purpose: ctx.purpose, level: "private" }).allowed;
  const scopes: string[] = [];
  for (const s of ctx.grant.scopes) {
    if (s.startsWith("proj:")) {
      scopes.push(`project:${s.slice(5)}`);
      scopes.push(s);
    } else if (!external && s.startsWith("conv:")) {
      scopes.push(`conversation:${s.slice(5)}`);
      scopes.push(s);
    } else if (canPrivate && s.startsWith("personal:")) {
      scopes.push("global");
      scopes.push(s);
    }
  }
  return [...new Set(scopes)];
}

function memoryRead(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const kind = choice(input, "kind", ["note", "wiki", "source"] as const, "note")!;
  const id = text(input, "id", 200, true)!;
  const expectedVersion = typeof input.version === "number" ? integer(input, "version", 1, Number.MAX_SAFE_INTEGER, 1) : undefined;
  const asOfRecordedAt = typeof input.asOfRecordedAt === "number" ? integer(input, "asOfRecordedAt", 0, Number.MAX_SAFE_INTEGER, 0) : undefined;
  const asOfValidAt = typeof input.asOfValidAt === "number" ? integer(input, "asOfValidAt", 0, Number.MAX_SAFE_INTEGER, 0) : undefined;
  const historicalQuery = asOfRecordedAt !== undefined || asOfValidAt !== undefined;
  const grantedScopes = scopeChainForGrant(ctx);

  if (kind === "note") {
    const recalled = memoryRecall({ id }, ctx);
    const data = recalled.result as { id: string; version: number; text: string; project: string; visibility: string };
    if (expectedVersion !== undefined && data.version !== expectedVersion) {
      throw new Error(`version conflict: requested note ${data.id}@v${expectedVersion}, current is v${data.version}`);
    }
    const memId = memoryObjectId("note", data.id);
    const noteScope = data.visibility === "global" ? "global" : `project:${data.project}`;
    const scopeChain = grantedScopes.includes(noteScope) ? [noteScope, ...grantedScopes] : grantedScopes;
    const effective = resolveEffectiveMemory(memId, {
      scopeChain,
      asOfRecordedAt,
      asOfValidAt,
    });
    const isOlder = historicalQuery && !!effective && effective.revision.version !== data.version;
    return {
      level: recalled.level,
      result: {
        ...data,
        ...(isOlder ? { text: "", historicalBodyOmitted: true } : {}),
        kind: "note",
        memoryId: memId,
        ref: versionRef(memId, effective?.revision.version ?? data.version),
        version: effective?.revision.version ?? data.version,
        currentVersion: data.version,
        historical: isOlder,
        digest: effective?.revision.digest ?? null,
        effectiveVersion: effective?.revision.version ?? data.version,
        effectiveScope: effective?.scope ?? noteScope,
      },
    };
  }

  if (kind === "wiki") {
    const page = wikiRead({ id }, ctx);
    const data = page.result as { id: string; version: number; body: string; scope: string };
    if (expectedVersion !== undefined && data.version !== expectedVersion) {
      throw new Error(`version conflict: requested wiki ${data.id}@v${expectedVersion}, current is v${data.version}`);
    }
    const memId = memoryObjectId("wiki", data.id);
    const scopeChain = grantedScopes.includes(data.scope) ? [data.scope, ...grantedScopes] : grantedScopes;
    const effective = resolveEffectiveMemory(memId, {
      scopeChain,
      asOfRecordedAt,
      asOfValidAt,
    });
    const isOlder = historicalQuery && !!effective && effective.revision.version !== data.version;
    return {
      level: page.level,
      result: {
        ...data,
        kind: "wiki",
        text: isOlder ? "" : data.body,
        ...(isOlder ? { body: "", historicalBodyOmitted: true } : {}),
        memoryId: memId,
        ref: versionRef(memId, effective?.revision.version ?? data.version),
        version: effective?.revision.version ?? data.version,
        currentVersion: data.version,
        historical: isOlder,
        digest: effective?.revision.digest ?? null,
      },
    };
  }

  const src = invokeSourceTool("source_read", { id }, ctx);
  const data = src.result as { id: string; version?: number | string };
  const ver = Number(data.version ?? 1);
  if (expectedVersion !== undefined && ver !== expectedVersion) {
    throw new Error(`version conflict: requested source ${data.id}@v${expectedVersion}, current is v${ver}`);
  }
  const memId = memoryObjectId("source", data.id);
  return {
    level: src.level,
    result: {
      ...data,
      kind: "source",
      memoryId: memId,
      ...(Number.isSafeInteger(ver) && ver >= 1 ? { ref: versionRef(memId, ver) } : {}),
    },
  };
}

function assertDependencyScopes(resultRef: string, allowedScopes: ReadonlySet<string>): void {
  const visited = new Set<string>();
  const queue: string[] = [resultRef];
  let directCount = 0;
  while (queue.length > 0) {
    const ref = queue.shift()!;
    if (visited.has(ref)) continue;
    visited.add(ref);
    const deps = listDependencies(ref).filter((d) => d.relation !== "supersedes");
    if (ref === resultRef) directCount = deps.length;
    for (const dep of deps) {
      if (!dep.scope || !allowedScopes.has(dep.scope)) {
        throw new Error("no such memory record in this grant");
      }
      const objRow = db().db.query("SELECT scope FROM memory_object WHERE id = ?").get(dep.sourceId) as { scope: string } | null;
      if (objRow && !allowedScopes.has(objRow.scope)) {
        throw new Error("no such memory record in this grant");
      }
      queue.push(dep.sourceRef);
    }
  }
  if (directCount === 0) throw new Error("no such memory record in this grant");
}

function memoryVerify(input: Input, ctx: AgentMemoryContext): AgentToolResult {
  const grantedScopes = scopeChainForGrant(ctx);
  const allowedScopes = new Set(grantedScopes);
  const resultRef = text(input, "resultRef", 240);
  if (resultRef) {
    assertDependencyScopes(resultRef, allowedScopes);
    const check = verifyDependencyChain(resultRef, { scopeChain: grantedScopes });
    return {
      level: "project",
      result: {
        resultRef,
        ...check,
      },
    };
  }

  const kind = choice(input, "kind", ["note", "wiki", "source"] as const, "note")!;
  const id = text(input, "id", 200, true)!;
  const asOfRecordedAt = typeof input.asOfRecordedAt === "number" ? integer(input, "asOfRecordedAt", 0, Number.MAX_SAFE_INTEGER, 0) : undefined;
  const asOfValidAt = typeof input.asOfValidAt === "number" ? integer(input, "asOfValidAt", 0, Number.MAX_SAFE_INTEGER, 0) : undefined;

  let preferredScope: string | null = null;
  if (kind === "note") {
    const note = assertNote(longNotes().find((entry) => entry.id === id), ctx.grant);
    allow(ctx, noteLevel(note));
    preferredScope = note.visibility === "global" ? "global" : `project:${note.project}`;
  } else if (kind === "wiki") {
    const page = wikiRead({ id }, ctx).result as { scope: string };
    preferredScope = page.scope;
  } else {
    invokeSourceTool("source_availability", { id }, ctx);
  }

  const memId = memoryObjectId(kind, id);
  const scopeChain = preferredScope && allowedScopes.has(preferredScope) ? [preferredScope, ...grantedScopes] : grantedScopes;
  const resolved = resolveEffectiveMemory(memId, {
    scopeChain,
    asOfRecordedAt,
    asOfValidAt,
  });
  return {
    level: "project",
    result: {
      memoryId: memId,
      found: !!resolved,
      ...(resolved
        ? {
            ref: resolved.ref,
            version: resolved.revision.version,
            scope: resolved.scope,
            digest: resolved.revision.digest,
            recordedAt: resolved.revision.recordedAt,
            validFrom: resolved.revision.validFrom,
            validTo: resolved.revision.validTo,
            expiredOverlaySkipped: resolved.expiredOverlaySkipped,
          }
        : {}),
    },
  };
}

export function invokeAgentTool(name: string, raw: unknown, ctx: AgentMemoryContext): AgentToolResult {
  const spec = agentTool(name);
  if (!spec) throw new Error(`unknown memory tool ${name}`);
  if (!spec.roles.includes(ctx.grant.role)) throw new Error(`${ctx.grant.role} may not use ${name}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("tool input must be an object");
  const input = raw as Input;
  switch (name) {
    case "memory_search": return memorySearch(input, ctx);
    case "memory_recall": return memoryRecall(input, ctx);
    case "memory_history": return memoryHistory(input, ctx);
    case "memory_find": return memoryFind(input, ctx);
    case "memory_read": return memoryRead(input, ctx);
    case "memory_verify": return memoryVerify(input, ctx);
    case "memory_write": return memoryPropose(input, ctx);
    case "memory_edit": return memoryProposeCorrection(input, ctx);
    case "memory_propose": return memoryPropose(input, ctx);
    case "memory_propose_correction": return memoryProposeCorrection(input, ctx);
    case "memory_candidates": return memoryCandidates(input, ctx);
    case "memory_review_candidate": return memoryReviewCandidate(input, ctx);
    case "knowledge_query": return knowledgeSearch(input, ctx);
    case "knowledge_relations": return knowledgeRelationTool(input, ctx);
    case "knowledge_timeline": return timeline(input, ctx);
    case "knowledge_evidence": return knowledgeEvidenceTool(input, ctx);
    case "source_search":
    case "source_get":
    case "source_metadata":
    case "source_read":
    case "source_evidence":
    case "source_history":
    case "source_availability":
      return invokeSourceTool(name, input, ctx);
    case "wiki_search": return wikiSearch(input, ctx);
    case "wiki_read": return wikiRead(input, ctx);
    case "wiki_propose": return wikiPropose(input, ctx);
    case "project_context": return projectContext(input, ctx);
    default: throw new Error(`unknown memory tool ${name}`);
  }
}

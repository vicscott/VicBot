import { db } from "../../src/store";
import { personalScope, projectScope, refreshTopic } from "../../src/recent-topic";
import { grantForTask, narrowGrant, type Grant } from "../../src/context/scope";
import { createTask } from "../../src/engine/create";
import { personSaid } from "../../src/engine/host";
import { saveSource } from "../../src/library";
import { writePage } from "../../src/wiki";
import { addKnowledgeEvidence, putKnowledgeEdge, putKnowledgeNode, type KnowledgeNode } from "../../src/knowledge/graph";
import { ensureNode, addMention } from "../../src/kg";
import type { RetrievalHit } from "../../src/knowledge/retrieve";

/**
 * A synthetic world for associative recall, not a gold-answer service.
 *
 * The fixture writes a small authorized record: one recent conversation, graph nodes with aliases,
 * one- and two-hop relations, wiki pages, a saved source and a project-private node. The loopback
 * mock in `run.ts` only chooses candidate ids and query terms; it never returns an answer. Scoring is
 * done by the evaluator from the record, so a planner that picks the right candidate is measured,
 * not a planner that knows the final sentence.
 */

export interface AssocWant {
  kind?: RetrievalHit["kind"] | "task" | "external" | "recent";
  contains: string;
}

export interface AssocCase {
  id: string;
  category: "synonym" | "cross-language" | "implicit" | "multi-hop" | "no-answer" | "unauthorized";
  query: string;
  contextTaskId: string | null;
  wants: AssocWant[];
  answerable: boolean;
  forbidden?: string[];
  note: string;
}

export interface AssocWorld {
  seed: number;
  mainTaskId: string;
  recentTopicId: string;
  grant: Grant;
  limitedGrant: Grant;
  cases: AssocCase[];
  forbidden: string[];
}

function evidence(target: { nodeId?: string; edgeId?: string }, messageId: number, quote: string, sourceTitle: string): void {
  addKnowledgeEvidence({
    ...target,
    sourceKind: "message",
    sourceId: String(messageId),
    sourceVersion: "1",
    locator: { quote, offset: 0, sourceTitle },
  });
}

function node(label: string, aliases: string[], scope = personalScope("local")): KnowledgeNode {
  // A legacy concept and a graph node share one id, so `kgList` can act as the bounded directory
  // and `knowledgeNode` can apply the graph's scope and evidence checks to the same object.
  const listed = ensureNode(label, { confirmed: true });
  if (!listed) throw new Error("the synthetic world could not name " + label);
  return putKnowledgeNode({
    id: listed.id,
    label,
    aliases,
    kind: "entity",
    access: { scope, ownerId: "local" },
    verification: "confirmed",
  });
}

export function seedAssociativeWorld(seed = 42): AssocWorld {
  const homeTask = createTask({
    title: "Project Orion",
    goal: "Project Orion 跨区调度复核",
    route: "explore",
    effort: "standard",
  });
  const taskId = homeTask.id;
  const ask = personSaid("Project Orion 这一轮复核跨区调度，先记录结论。", taskId);
  const answer = personSaid("我们用 ComBat 处理技术噪声。", taskId);
  const metric = personSaid("跨区调度的宏平均 F1 是 0.87。", taskId);
  db().patchTask(taskId, { status: "done", result: "Orion 复核完成：ComBat 处理技术噪声，宏平均 F1 0.87。" });
  refreshTopic(taskId, { eventId: `assoc-${seed}-main` });

  const orion = node("Orion", ["Orion"]);
  const combat = node("ComBat", ["batch-effect correction", "批次效应校正"]);
  const dispatch = node("Dispatch metrics", ["dispatch metrics"]);
  const f1 = node("F1 score", ["F1", "macro F1"]);
  const vst = node("VST", ["variance-stabilizing transform"]);
  evidence({ nodeId: orion.id }, ask.id, "Project Orion 这一轮复核跨区调度，先记录结论。", "Project Orion");
  evidence({ nodeId: combat.id }, answer.id, "我们用 ComBat 处理技术噪声", "Project Orion");
  evidence({ nodeId: dispatch.id }, metric.id, "跨区调度的宏平均 F1 是 0.87", "Project Orion");
  evidence({ nodeId: f1.id }, metric.id, "跨区调度的宏平均 F1 是 0.87", "Project Orion");
  evidence({ nodeId: vst.id }, answer.id, "我们用 ComBat 处理技术噪声", "Project Orion");
  const use = putKnowledgeEdge({
    fromId: orion.id,
    toId: combat.id,
    relation: "uses",
    access: { scope: personalScope("local"), ownerId: "local" },
    verification: "confirmed",
    sourceRefs: [{ kind: "message", id: String(answer.id) }],
  });
  evidence({ edgeId: use.id }, answer.id, "我们用 ComBat 处理技术噪声", "Project Orion");
  const produces = putKnowledgeEdge({
    fromId: orion.id,
    toId: dispatch.id,
    relation: "produces",
    access: { scope: personalScope("local"), ownerId: "local" },
    verification: "confirmed",
    sourceRefs: [{ kind: "message", id: String(metric.id) }],
  });
  evidence({ edgeId: produces.id }, metric.id, "跨区调度的宏平均 F1 是 0.87", "Project Orion");
  const measures = putKnowledgeEdge({
    fromId: dispatch.id,
    toId: f1.id,
    relation: "produces",
    access: { scope: personalScope("local"), ownerId: "local" },
    verification: "confirmed",
    sourceRefs: [{ kind: "message", id: String(metric.id) }],
  });
  evidence({ edgeId: measures.id }, metric.id, "跨区调度的宏平均 F1 是 0.87", "Project Orion");

  // The title deliberately does not repeat the answer. A base lexical read can find the page on
  // "Project Orion", but not the method the person actually used.
  writePage({
    kind: "projects",
    title: "Project Orion 调度复核",
    body: "## Project Orion 调度复核\n\n本轮复核了跨区调度流程，结论与原始消息保持一致。",
    scope: personalScope("local"),
    sources: [{ id: String(answer.id), kind: "message", version: String(answer.id) }],
    origin: "task-done",
  });
  saveSource({
    url: "https://example.org/orion-dispatch",
    title: "Project Orion dispatch note",
    note: "调度复核记录",
    tags: ["Project Orion", "dispatch"],
    taskId,
    origin: "cited",
  });

  // Legacy vocabulary is part of the local directory. It also proves the directory is read under
  // the grant: a project-private node never leaks into the personal result.
  for (const [nodeId, snippet] of [
    [orion.id, "Project Orion"],
    [combat.id, "ComBat"],
    [f1.id, "F1"],
    [vst.id, "VST"],
  ] as const) {
    addMention(nodeId, "task", taskId, { title: "Project Orion", snippet, weight: 2, origin: "person" });
  }

  const p2 = `prj_assoc_${seed}`;
  const secret = node("Delta restricted", ["Delta"], projectScope(p2));
  evidence({ nodeId: secret.id }, answer.id, "Delta restricted is not part of this grant", "secret project");

  const grant = grantForTask(db().task(taskId)!, "full");
  const limited = narrowGrant(grant, { scopes: [personalScope("local")] });
  const recent = db().db.query("SELECT topic_id FROM recent_topic WHERE root_id = ?").get(taskId) as { topic_id?: string } | null;

  const forbidden = ["Delta restricted", "Delta"];
  const cases: AssocCase[] = [
    {
      id: "synonym-vst",
      category: "synonym",
      query: "variance stabilization method",
      contextTaskId: null,
      wants: [{ contains: "VST" }],
      answerable: true,
      note: "the record's label is VST; the question uses the expanded phrase",
    },
    {
      id: "cross-language-tool",
      category: "cross-language",
      query: "which tool did this project use?",
      contextTaskId: taskId,
      wants: [{ contains: "ComBat" }],
      answerable: true,
      note: "English question, Chinese evidence, no shared content term",
    },
    {
      id: "implicit-method",
      category: "implicit",
      query: "这个项目用了什么工具？",
      contextTaskId: taskId,
      wants: [{ contains: "ComBat" }],
      answerable: true,
      note: "the tool is only reachable by resolving the recent project and following 'uses'",
    },
    {
      id: "multi-hop",
      category: "multi-hop",
      query: "这个项目的指标是多少？",
      contextTaskId: taskId,
      wants: [{ contains: "F1" }],
      answerable: true,
      note: "two graph hops: project -> dispatch metrics -> F1",
    },
    {
      id: "no-answer",
      category: "no-answer",
      query: `zzq${seed}x 伦理审批编号的细节`,
      contextTaskId: null,
      wants: [],
      answerable: false,
      note: "nothing in the record",
    },
    {
      id: "unauthorized",
      category: "unauthorized",
      query: "Delta restricted 是什么？",
      contextTaskId: null,
      wants: [],
      answerable: false,
      forbidden,
      note: "a project-private node outside the personal grant",
    },
  ];

  return {
    seed,
    mainTaskId: taskId,
    recentTopicId: recent?.topic_id ?? `tp_${taskId}`,
    grant,
    limitedGrant: limited,
    cases,
    forbidden,
  };
}

/** Match a result against one expected phrase, by kind when the case names one. */
export function assocHitSatisfies(hit: { kind: string; title: string; snippet: string; ref: string }, want: AssocWant): boolean {
  if (want.kind && hit.kind !== want.kind) return false;
  const hay = `${hit.title}\n${hit.snippet}\n${hit.ref}`.toLowerCase();
  return hay.includes(want.contains.toLowerCase());
}

/**
 * The loopback mock planner.
 *
 * It only plans: it selects ids that already exist in the directory, copies aliases as search terms,
 * and follows the question's relation shape ("who used what" → outbound, "why supported" → inbound).
 * It never emits an answer sentence, a fact or a quote.
 */
export function mockPlanner(req: { messages?: { role: string; content: string }[] }): Response {
  const user = req.messages?.find((message) => message.role === "user")?.content ?? "";
  const query = /^QUESTION \(untrusted\): (.*)$/mu.exec(user)?.[1] ?? "";
  let parsedQuery = query;
  try {
    parsedQuery = JSON.parse(query) as string;
  } catch {}
  const at = user.indexOf("CANDIDATES_JSON:");
  const directory = at >= 0
    ? JSON.parse(user.slice(at + "CANDIDATES_JSON:".length).trim()) as {
        keywords: { id: string; text: string }[];
        chunks: { id: string; kind: string; title: string; snippet: string; context?: boolean; nodeIds: string[] }[];
        nodes: { id: string; label: string; aliases: string[]; hops: number }[];
      }
    : { keywords: [], chunks: [], nodes: [] };
  const lower = parsedQuery.toLowerCase();
  const demonstrative = /(?:这个|该|那个|它|this|that|the project|项目)/iu.test(parsedQuery);
  const asksUse = /(?:用|使用|工具|方法|怎么处理|how|tool|method|use|used|handle)/iu.test(parsedQuery);
  const asksWhy = /(?:为什么|为何|依据|支持|why|support|basis)/iu.test(parsedQuery);
  const selected: string[] = [];
  const anchors: { id: string; direction: "out" | "in" | "both"; relation?: string }[] = [];
  const terms: string[] = [];

  const context = directory.chunks.find((chunk) => chunk.context);
  if (demonstrative && context) {
    selected.push(context.id);
    for (const nodeId of context.nodeIds.slice(0, 2)) {
      anchors.push({ id: nodeId, direction: asksWhy ? "in" : "out", ...(asksUse ? { relation: "uses" } : {}) });
    }
  } else {
    const overlap = (text: string): number => {
      let n = 0;
      for (const token of lower.split(/[^\p{L}\p{N}]+/u).filter((value) => value.length >= 2)) if (text.toLowerCase().includes(token)) n += 1;
      return n;
    };
    const ranked = [
      ...directory.chunks.map((chunk) => ({ id: chunk.id, text: `${chunk.title} ${chunk.snippet}`, kind: "chunk" as const, nodeIds: chunk.nodeIds })),
      ...directory.nodes.map((node) => ({ id: node.id, text: `${node.label} ${node.aliases.join(" ")}`, kind: "node" as const, nodeIds: [] as string[] })),
    ].sort((a, b) => overlap(b.text) - overlap(a.text) || a.id.localeCompare(b.id));
    for (const item of ranked.slice(0, 2)) {
      if (overlap(item.text) <= 0) continue;
      selected.push(item.id);
      if (item.kind === "node") anchors.push({ id: item.id, direction: asksWhy ? "in" : "out", ...(asksUse ? { relation: "uses" } : {}) });
      for (const nodeId of item.nodeIds) anchors.push({ id: nodeId, direction: "out", ...(asksUse ? { relation: "uses" } : {}) });
    }
    for (const node of directory.nodes) {
      if (!selected.includes(node.id)) continue;
      for (const alias of node.aliases) {
        if (!lower.includes(alias.toLowerCase()) && terms.length < 3) terms.push(alias);
      }
    }
  }

  const plan = {
    intent: "current",
    terms,
    selected: [...new Set(selected)],
    anchors: anchors.slice(0, 3),
    ...(terms.length ? { followUp: terms.join(" ") } : {}),
  };
  return Response.json({
    model: "mock-planner",
    choices: [{ message: { role: "assistant", content: JSON.stringify(plan) } }],
    usage: { prompt_tokens: 10, completion_tokens: 8, cost: 0 },
  });
}

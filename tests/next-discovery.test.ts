import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groundPersonalClaims, type PersonalClaimCandidate } from "../src/answer/personal-claims";
import { composePersonal, semanticRecall } from "../src/answer/personal-compose";
import { collectPersonalEvidence, type PersonalEvidence } from "../src/answer/personal-evidence";
import { buildPersonalInsights } from "../src/answer/personal-insights";
import { executePersonalQuery } from "../src/answer/personal-execute";
import type { PersonalQuery } from "../src/answer/personal-query";
import { setMemoryEpochSource } from "../src/answer/epoch";
import type { ReadingActivity, SnapshotItem } from "../src/answer/types";
import { grantForTask } from "../src/context/scope";
import type { Actor } from "../src/engine/tasks";
import { conversationScope, refreshTopic, writeTopic, type RecentTopic } from "../src/recent-topic";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type { SemanticPlan } from "../src/semantics/intake";
import type {
  SemanticProvider,
  SemanticProviderCall,
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { SavedSource, Task, ThreadRow } from "../src/types";
import { ensureMemory, setInstructions } from "../src/wake/memory";

/**
 * The discovery path over real synthetic records: records are written to an isolated store, read
 * back through the ordinary grant/evidence path, and composed by a deterministic provider that
 * never leaves this process. The same tests prove that claim-prefix residue cannot be published,
 * that a merged work never borrows a different copy's note, that an undated finding keeps no date,
 * and that the recap window comes from the validated query rather than from prose.
 */

const EPOCH = "next-discovery-epoch";
const NOW = Date.UTC(2026, 0, 20, 12);
const DAY = 86_400_000;
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const ACTOR: Actor = { device: "next-discovery-device", scope: "full" };
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-next-discovery-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setMemoryEpochSource(() => EPOCH);
  ensureMemory();
});

afterEach(() => {
  setMemoryEpochSource(null);
  setSemanticServiceForTest(null);
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
  rmSync(home, { recursive: true, force: true });
});

function task(id = "t_discovery", overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    title: "Discovery test",
    goal: "Exercise the personal discovery path",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "working",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "pi",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 20, minutes: 10, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function say(t: Task, author: "person" | "host", text: string, frame?: Record<string, unknown>): ThreadRow {
  return db().addThread({
    author,
    kind: author === "host" ? "report" : "say",
    text,
    taskId: t.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    ...(frame ? { frame: frame as never } : {}),
  });
}

function plan(id: string, text: string): SemanticPlan {
  const understanding: SemanticUnderstanding = {
    language: text.match(/[\u3400-\u9fff]/u) ? "zh" : "en",
    intents: [{ kind: "question", confidence: 1 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: text,
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
  };
  return {
    ownerTaskId: id,
    text,
    action: "answer",
    targetTaskId: null,
    answerTaskId: id,
    capabilityIds: ["knowledge.history"],
    language: understanding.language as "zh" | "en",
    clarification: null,
    reason: "test",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    understanding,
  };
}

function query(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "list",
    scope: "all",
    combine: "any",
    include: [],
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

function savedSource(id: string, title: string, overrides: Partial<SavedSource> = {}): SavedSource {
  const now = overrides.createdAt ?? Date.now();
  return {
    id,
    url: `https://example.org/${id}`,
    title,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: overrides.updatedAt ?? now,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...overrides,
  };
}

function provider(onAnswer: (request: SemanticRequest) => { reply: string; usedIds: string[] }): SemanticProvider & { requests: SemanticRequest[] } {
  const requests: SemanticRequest[] = [];
  return {
    id: "next-discovery-provider",
    requests,
    async run(call: SemanticProviderCall) {
      requests.push(call.request);
      if (call.request.operation === "answer") {
        const answer = onAnswer(call.request);
        return {
          output: { format: "answer", reply: answer.reply, usedIds: answer.usedIds, gaps: [], confident: true },
          model: "next-discovery-provider",
        };
      }
      if (call.request.operation === "extract") {
        const fields = (call.request.fields ?? []).map((field) => field.name);
        return {
          output: { values: Object.fromEntries(fields.map((name) => [name, []])) },
          model: "next-discovery-provider",
        };
      }
      throw new Error(`unexpected operation ${call.request.operation}`);
    },
  };
}

function install(service: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider: service, cacheTtlMs: 0 }));
}

function evidence(overrides: Partial<PersonalEvidence> = {}): PersonalEvidence {
  return {
    id: "note:discovery",
    text: "I prefer matched sampling for this cohort.",
    basis: "explicit",
    source: "note",
    kind: "opinion",
    record: "note",
    author: "user",
    origin: "person",
    role: "note",
    verification: "confirmed",
    question: false,
    assertive: true,
    at: NOW - DAY,
    ref: "discovery",
    version: "1",
    ...overrides,
  };
}

function activity(kind: ReadingActivity["kind"], overrides: Partial<ReadingActivity> = {}): ReadingActivity {
  return {
    kind,
    actor: "user",
    at: NOW - DAY,
    evidenceId: "source:lib_discovery",
    sourceId: "lib_discovery",
    coverage: "metadata",
    ...overrides,
  };
}

function item(overrides: Partial<SnapshotItem> = {}): SnapshotItem {
  const title = overrides.title ?? "Shared synthetic cohort study";
  return {
    order: 0,
    key: `source:${title}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "title", value: title, verified: false },
    relevance: "direct",
    state: "current",
    activities: [],
    scope: "personal:local",
    version: "1",
    objectKind: "library",
    ...overrides,
  };
}

function recordCandidate(id: string, text: string, overrides: Partial<PersonalEvidence> = {}): PersonalClaimCandidate {
  const entry = evidence({ id, text, ...overrides });
  return {
    id,
    kind: "record",
    subject: entry.source,
    text: JSON.stringify({ evidence: entry.text, question: entry.question }),
    texts: [{ value: entry.text.slice(0, 850), use: "personal" }],
    evidence: entry,
  };
}

function candidateDetails(request: SemanticRequest): Array<Record<string, unknown>> {
  return (request.candidates ?? []).flatMap((candidate) => {
    try {
      const parsed = JSON.parse(candidate.text ?? "{}") as Record<string, unknown>;
      return [{ ...parsed, id: candidate.id }];
    } catch {
      return [];
    }
  });
}

describe("claim protocol residue and host numbering", () => {
  test("a relation outside the bracket is normalised away and host numbering is preserved", () => {
    const text = "I prefer matched sampling.";
    const candidate = recordCandidate("p1", text);
    const result = groundPersonalClaims({
      reply: [
        '[p1] : stance You wrote "I prefer matched sampling."',
        '[p1]: fact You also wrote "I prefer matched sampling."',
      ].join("\n"),
      usedIds: ["p1"],
      candidates: [candidate],
    });

    expect(result.complete).toBeTrue();
    expect(result.claims.map((claim) => claim.relation)).toEqual(["stance", "fact"]);
    expect(result.claims.map((claim) => claim.citations)).toEqual([[1], [1]]);
    expect(result.text).not.toContain(": stance");
    expect(result.text).not.toContain(": fact");
    expect(result.text).not.toContain("stance You");
    expect(result.sources).toHaveLength(1);
    expect(result.text.match(/\[1\]/gu)).toHaveLength(2);
  });

  test("a legacy plain answer cannot publish a leaked prefix", () => {
    const text = "I prefer matched sampling.";
    const leaked = groundPersonalClaims({
      reply: 'fact: You wrote "I prefer matched sampling."',
      usedIds: ["p1"],
      candidates: [recordCandidate("p1", text)],
    });
    expect(leaked.complete).toBeTrue();
    expect(leaked.text.startsWith("fact:")).toBeFalse();
    expect(leaked.text).toContain("You wrote");
  });
});

describe("questions are evidence only in their own relation", () => {
  test("an exact personal question is accepted with the question relation", () => {
    const question = "Should we use stratified sampling for the follow-up?";
    const candidate = recordCandidate("p1", question, {
      id: "message:91",
      source: "conversation",
      record: "message",
      role: "say",
      question: true,
      assertive: false,
      row: 91,
    });
    const accepted = groundPersonalClaims({
      reply: '[p1:question] You asked "Should we use stratified sampling for the follow-up?".',
      usedIds: ["p1"],
      candidates: [candidate],
    });
    expect(accepted.complete).toBeTrue();
    expect(accepted.claims[0]?.relation).toBe("question");
    expect(accepted.claims[0]?.quote).toBe(question);
    expect(accepted.claims[0]?.basis).toBe("explicit");

    const asFact = groundPersonalClaims({
      reply: '[p1:fact] You asked "Should we use stratified sampling for the follow-up?".',
      usedIds: ["p1"],
      candidates: [candidate],
    });
    expect(asFact.complete).toBeFalse();

    const paraphrase = groundPersonalClaims({
      reply: '[p1:question] You asked "Should we use stratified sampling?".',
      usedIds: ["p1"],
      candidates: [candidate],
    });
    expect(paraphrase.complete).toBeFalse();
    expect(paraphrase.rejected[0]?.reason).toContain("not in the cited record");
  });
});

describe("a merged work never borrows another copy's record", () => {
  test("only a single source is described from its note and the claim locator stays neutral", async () => {
    db().putTask(task());
    db().putSavedSource(savedSource("lib_copy_a", "Shared synthetic cohort study", { note: "Note from copy A must stay local." }));
    db().putSavedSource(savedSource("lib_copy_b", "Shared synthetic cohort study", { note: "Note from copy B must stay local." }));
    const merged = item({
      key: "source:lib_copy_a",
      title: "Shared synthetic cohort study",
      activities: [
        activity("saved", { evidenceId: "source:lib_copy_a", sourceId: "lib_copy_a" }),
        activity("saved", { evidenceId: "source:lib_copy_b", sourceId: "lib_copy_b" }),
      ],
    });
    const service = provider((request) => {
      const titles = candidateDetails(request).map((candidate) => String(candidate.title ?? ""));
      expect(titles).not.toContain("Note from copy A must stay local.");
      expect(titles).not.toContain("Note from copy B must stay local.");
      return {
        reply: '[w1:fact] "Shared synthetic cohort study" is the record under discussion.',
        usedIds: ["w1"],
      };
    });
    install(service);

    const composed = await composePersonal(plan("t_discovery", "Tell me about the shared record."), ACTOR, query({ operation: "list" }), [merged], []);
    expect(composed).not.toBeNull();
    const described = candidateDetails(service.requests[0]!)[0]!;
    expect(described.sourceId).toBeNull();
    expect(described.note).toBeUndefined();
    expect(described.summary).toBeUndefined();
    expect(composed!.claims?.[0]?.evidenceIds[0]).toBe("item:source:lib_copy_a");
  });
});

describe("topic projects, decisions and question withdrawal", () => {
  test("a project term retrieves a decision that does not repeat the project name, dated by its own message", async () => {
    const t = task("t_project_topic", {
      title: "Project-PN10 决策记录",
      goal: "记录 Project-PN10 的合成样本决定",
      meta: { project: "pn10" },
    });
    db().putTask(t);
    const opening = say(t, "person", "我在 Project-PN10 里记录新的合成样本。");
    const decision = say(t, "person", "决定：后续实验改用 B-12 批次。");
    const later = say(t, "host", "Project-PN10 的记录已更新。");
    db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(decision.ts + 5_000, later.id);
    refreshTopic(t.id, { eventId: "next-discovery-topic" });
    // The topic id is derived from the root in refreshTopic; inspect the actual row through the store.
    const row = db().db.query("SELECT topic_id, last_active_at FROM recent_topic WHERE root_id = ?").get(t.id) as { topic_id: string; last_active_at: number } | null;
    expect(row).not.toBeNull();
    expect(row!.last_active_at).toBeGreaterThanOrEqual(later.ts);

    const evidenceRows = await collectPersonalEvidence({
      grant: grantForTask(t),
      allowTask: () => true,
      text: "Project-PN10 有哪些决定",
      terms: ["project-pn10"],
      limit: 20,
    });
    const found = evidenceRows.find((entry) => entry.role === "decision" && entry.text.includes("B-12"));
    expect(found).toBeDefined();
    expect(found!.id.startsWith(`topic:${row!.topic_id}:decision:`)).toBeTrue();
    expect(found!.at).toBe(decision.ts);
    expect(found!.at).not.toBe(row!.last_active_at);
    expect(opening.ts).toBeLessThanOrEqual(decision.ts);
  });

  test("a question whose message was withdrawn before delivery is not question evidence", async () => {
    const t = task("t_withdrawn_question");
    db().putTask(t);
    say(t, "host", "记录已建立。");
    const noteId = "n_withdrawn_question";
    db().putNote({
      id: noteId, taskId: t.id, text: "这个问题已经撤回。", mode: "push", status: "queued",
      device: "test", createdAt: Date.now(), readAt: null, attachments: null, quote: null, frame: null, traceId: null,
    } as never);
    const question = db().addThread({
      author: "person", kind: "say", text: "我们应该改用分层抽样吗？", taskId: t.id,
      cardId: null, pointer: null, delivery: "sent",
      frame: { decision: "new", taskId: t.id, reason: "new", confidence: 1, alt: null, noteId } as never,
    });
    db().moveNote(noteId, "queued", "withdrawn");
    const last = db().db.query("SELECT id FROM thread WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(t.id) as { id: number } | null;
    const topic: RecentTopic = {
      topicId: "tp_withdrawn_question",
      rootId: t.id,
      projectId: "",
      scopeId: conversationScope(t.id),
      owner: "local",
      title: "撤回的问题",
      aliases: [],
      objective: "测试撤回",
      constraints: [],
      findings: [{ text: "我们应该改用分层抽样吗？", origin: "person", basis: "mention", refs: [{ kind: "message", id: String(question.id), version: String(question.id) }] }],
      decisions: [],
      completed: [],
      pending: [],
      nextAction: undefined,
      artifacts: [],
      status: "working",
      lastActiveAt: NOW,
      asOf: NOW,
      pinned: false,
      revision: 1,
      sourceWatermark: `${last?.id ?? 0}:${db().task(t.id)!.updatedAt}`,
      schemaVersion: 1,
    };
    writeTopic(topic);

    const evidenceRows = await collectPersonalEvidence({
      grant: grantForTask(t),
      allowTask: () => true,
      text: "问题",
      terms: [],
      limit: 20,
    });
    expect(evidenceRows.some((entry) => entry.id.startsWith("topic:tp_withdrawn_question:"))).toBeFalse();
  });
});

describe("discovery briefs carry the links, gaps and the explicit recap window", () => {
  test("project links and gaps are in the text and the recap window is exact", () => {
    const projectFact = evidence({ id: "note:alpha", text: "Alpha uses matched sampling.", scope: "proj:alpha" });
    const decisionFact = evidence({ id: "note:alpha-decision", text: "We decided to keep the Alpha design.", role: "decision", scope: "proj:alpha" });
    const inside = evidence({ id: "note:inside", text: "Recorded inside the chosen week.", at: NOW - 2 * DAY });
    const outside = evidence({ id: "note:outside", text: "Recorded before the chosen week.", at: NOW - 10 * DAY });
    const saved = item({ key: "source:lib_discovery", title: "A saved project source", scope: "proj:alpha" });

    const connections = buildPersonalInsights({
      mode: "connections", language: "en", now: NOW,
      evidence: [projectFact, decisionFact], items: [saved],
    });
    expect(connections.brief.connections.some((entry) => entry.id === "project:alpha")).toBeTrue();
    expect(connections.brief.text).toContain("Linked records:");
    expect(connections.brief.text).toContain("project: alpha");

    const recap = buildPersonalInsights({
      mode: "recap", language: "en", now: NOW,
      evidence: [inside, outside],
      window: { from: NOW - 7 * DAY, to: NOW },
    });
    expect(recap.window).toEqual({ from: NOW - 7 * DAY, to: NOW, days: 7 });
    expect(recap.recap.facts.map((fact) => fact.id)).toEqual(["note:inside"]);
    expect(recap.brief.text).toContain("Recap window:");
    expect(recap.brief.text).toContain(new Date(NOW - 7 * DAY).toISOString());
    expect(recap.brief.text).toContain(new Date(NOW).toISOString());
    expect(recap.brief.evidence.some((entry) => entry.factId === "note:outside")).toBeFalse();

    const empty = buildPersonalInsights({ mode: "gaps", language: "en", now: NOW });
    expect(empty.gaps.map((gap) => gap.kind)).toContain("no-records");
    expect(empty.brief.gaps.map((gap) => gap.kind)).toContain("no-records");
    expect(empty.brief.text).toContain("No authorized personal record");
    expect(empty.brief.constraints.some((constraint) => constraint.includes("notification"))).toBeTrue();
  });

  test("an open-question answer keeps the exact question and the later decision separate", () => {
    const question = evidence({
      id: "message:17", text: "Should we use stratified sampling?", kind: "question",
      source: "conversation", record: "message", role: "say", question: true, assertive: false, row: 17,
    });
    const answer = evidence({
      id: "topic:tp:decision:0", text: "Decided to use stratified sampling for the follow-up.",
      source: "conversation", record: "topic", role: "decision", at: NOW - DAY,
    });
    const view = buildPersonalInsights({ mode: "open-questions", language: "en", now: NOW, evidence: [question, answer] });
    expect(view.openQuestions.map((fact) => fact.id)).toEqual(["message:17"]);
    expect(view.byCategory.decision.map((fact) => fact.id)).toEqual(["topic:tp:decision:0"]);
    expect(view.brief.evidence.map((entry) => entry.factId)).toContain("message:17");
    expect(view.brief.text).toContain("Should we use stratified sampling?");
    expect(view.brief.text).not.toContain("Recorded inside the chosen week.");
  });
});

describe("the production query path", () => {
  test("open-questions offers authorized question evidence to the one synthesis call and publishes no prefix", async () => {
    const t = task("t_open_question");
    db().putTask(t);
    say(t, "host", "记录已建立。");
    const question = say(t, "person", "我们应该改用分层抽样吗？");
    refreshTopic(t.id, { eventId: "next-discovery-open-question" });
    const service = provider((request) => {
      const found = candidateDetails(request).find((candidate) => candidate.question === true);
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:question] 你问过“我们应该改用分层抽样吗？”`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(t.id, "我之前问过什么？"),
      query({ operation: "list", discovery: "open-questions" }),
      { taskId: t.id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("我们应该改用分层抽样吗？");
    expect(result.answerReply).toContain("[1]");
    expect(result.answerReply).not.toContain(": question");
    expect(service.requests.map((request) => request.operation)).toEqual(["answer"]);
    expect(db().task(t.id)?.result).toBeNull();
    expect(question.author).toBe("person");
  });

  test("an open question and the decision that followed it are answered as two separate records", async () => {
    const t = task("t_open_and_resolved");
    db().putTask(t);
    say(t, "host", "记录已建立。");
    say(t, "person", "我们应该改用分层抽样吗？");
    const decision = say(t, "person", "决定：后续实验改用分层抽样。");
    const later = say(t, "host", "记录已更新。");
    db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(decision.ts + 5_000, later.id);
    refreshTopic(t.id, { eventId: "next-discovery-open-resolved" });
    const service = provider((request) => {
      const question = candidateDetails(request).find((candidate) => candidate.question === true);
      const decisionCandidate = candidateDetails(request).find((candidate) => typeof candidate.evidence === "string" && String(candidate.evidence).includes("后续实验改用分层抽样"));
      expect(question).toBeDefined();
      expect(decisionCandidate).toBeDefined();
      return {
        reply: [
          `[${question!.id}:question] 你问过“我们应该改用分层抽样吗？”`,
          `[${decisionCandidate!.id}:fact] 你后来决定“决定：后续实验改用分层抽样。”`,
        ].join("\n"),
        usedIds: [String(question!.id), String(decisionCandidate!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(t.id, "我有哪些还没解决的问题？"),
      query({ operation: "list", discovery: "open-questions" }),
      { taskId: t.id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply!).toContain("我们应该改用分层抽样吗？");
    expect(result.answerReply!).toContain("决定：后续实验改用分层抽样。");
    expect(result.answerReply!.indexOf("[1]")).toBeLessThan(result.answerReply!.indexOf("[2]"));
    expect(service.requests.filter((request) => request.operation === "answer")).toHaveLength(1);
  });

  test("a recap uses the validated date window and excludes the record outside it", async () => {
    const t = task("t_recap_window");
    db().putTask(t);
    const today = new Date();
    const date = today.toISOString().slice(0, 10);
    db().putSavedSource(savedSource("lib_recap_today", "Recap window synthetic source", { createdAt: today.getTime(), updatedAt: today.getTime() }));
    const old = today.getTime() - 10 * DAY;
    db().putSavedSource(savedSource("lib_recap_old", "Old recap synthetic source", { createdAt: old, updatedAt: old }));
    const service = provider((request) => {
      const found = candidateDetails(request).find((candidate) => typeof candidate.title === "string" && candidate.title.includes("Recap window"));
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:fact] "Recap window synthetic source" is in the saved record.`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(t.id, "Review the source I saved today."),
      query({ operation: "list", discovery: "recap", dateWindow: { from: date, to: date } }),
      { taskId: t.id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    const answerRequest = service.requests.find((request) => request.operation === "answer");
    expect(answerRequest).toBeDefined();
    expect(answerRequest!.text).toContain("Recap window:");
    expect(answerRequest!.text).toContain(`${date}T00:00:00.000Z`);
    expect(answerRequest!.text).toContain(`${date}T23:59:59.999Z`);
    expect(answerRequest!.text).not.toContain("Old recap synthetic source");
  });


  test("a cross-time interest change is answered from the earlier and later saved notes", async () => {
    const t = task("t_interest_change");
    db().putTask(t);
    const old = Date.now() - 40 * DAY;
    db().putSavedSource(savedSource("lib_interest_old", "Zircon 旧兴趣记录", {
      note: "我以前关注 Zircon。", createdAt: old, updatedAt: old,
    }));
    db().putSavedSource(savedSource("lib_interest_new", "Interest-7 现兴趣记录", {
      note: "现在更关注 Interest-7 和 Project-PN10。", createdAt: Date.now(), updatedAt: Date.now(),
    }));
    const service = provider((request) => {
      const found = candidateDetails(request).filter((candidate) => typeof candidate.note === "string" && String(candidate.note).length > 0);
      expect(found.length).toBe(2);
      return {
        reply: found.map((candidate) => `[${candidate.id}:fact] 你记录道“${candidate.note}”`).join("\n"),
        usedIds: found.map((candidate) => String(candidate.id)),
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(t.id, "我以前关注什么，现在关注什么？"),
      query({ operation: "profile" }),
      { taskId: t.id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("我以前关注 Zircon。");
    expect(result.answerReply).toContain("现在更关注 Interest-7 和 Project-PN10。");
    expect(result.answerReply).toContain("[1]");
    expect(result.answerReply).toContain("[2]");
    expect(service.requests.filter((request) => request.operation === "answer")).toHaveLength(1);
  });

  test("a project decision is answered from the topic record, dated by its own message", async () => {
    const t = task("t_project_answer", {
      title: "Project-PN10 决策记录",
      goal: "记录 Project-PN10 的决定",
      meta: { project: "pn10" },
    });
    db().putTask(t);
    const decision = say(t, "person", "决定：后续实验改用 B-12 批次。");
    const later = say(t, "host", "Project-PN10 的记录已更新。");
    db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(decision.ts + 5_000, later.id);
    refreshTopic(t.id, { eventId: "next-discovery-project-answer" });
    const service = provider((request) => {
      const found = candidateDetails(request).find((candidate) => typeof candidate.evidence === "string" && String(candidate.evidence).includes("B-12"));
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:fact] 你记录了“决定：后续实验改用 B-12 批次。”`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(t.id, "Project-PN10 有哪些决定？"),
      query({ operation: "profile", include: [["project-pn10"]] }),
      { taskId: t.id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("B-12");
    expect(result.answerReply).toContain("[1]");
    expect(db().task(t.id)?.result).toBeNull();
  });

  test("a discovery gap names the missing evidence instead of inventing a record", async () => {
    const t = task("t_gap_answer");
    db().putTask(t);
    setInstructions("我是建筑领域的研究者。");
    const service = provider((request) => {
      const found = candidateDetails(request).find((candidate) => typeof candidate.evidence === "string" && String(candidate.evidence).includes("建筑领域"));
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:fact] 你记录道“我是建筑领域的研究者。”`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(t.id, "我现在有哪些知识缺口？"),
      query({ operation: "list", discovery: "gaps" }),
      { taskId: t.id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    const answerRequest = service.requests.find((request) => request.operation === "answer");
    expect(answerRequest).toBeDefined();
    expect(answerRequest!.text).toContain("已知缺口:");
    expect(answerRequest!.text).toContain("no-dated-records");
    expect(result.answerReply).toContain("我是建筑领域的研究者。");
    expect(result.answerReply).toContain("[1]");
  });

  test("a recommendation is grounded in the person's record and the selected candidate", async () => {
    const t = task("t_recommend_answer");
    db().putTask(t);
    setInstructions("I prefer matched sampling for cohort studies.");
    db().putSavedSource(savedSource("lib_recommend", "Matched sampling in cohort studies", {
      note: "A worked example.", doi: "10.5555/recommend",
    }));
    const service = provider((request) => {
      const found = candidateDetails(request).find((candidate) => typeof candidate.title === "string" && candidate.title.includes("Matched sampling"));
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:recommendation] "Matched sampling in cohort studies" fits your recorded preference.`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(t.id, "What should I read next?"),
      query({ operation: "recommend" }),
      { taskId: t.id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("Matched sampling in cohort studies");
    expect(result.answerReply).toContain("[1]");
    expect(service.requests.filter((request) => request.operation === "answer")).toHaveLength(1);
  });

  test("the insight builder is a pure read: no task, note, message or notification is written", async () => {
    const before = {
      tasks: db().db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number },
      threads: db().db.query("SELECT COUNT(*) AS n FROM thread").get() as { n: number },
      notes: db().db.query("SELECT COUNT(*) AS n FROM notes").get() as { n: number },
      sources: db().db.query("SELECT COUNT(*) AS n FROM library").get() as { n: number },
    };
    const view = buildPersonalInsights({
      mode: "recommendations", language: "zh", now: NOW,
      evidence: [evidence({ id: "note:pure", text: "我对匹配合成样本感兴趣。", at: NOW - DAY })],
      items: [item({ key: "source:lib_pure", title: "匹配合成样本资料" })],
    });
    expect(view.facts.length).toBeGreaterThan(0);
    const after = {
      tasks: db().db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number },
      threads: db().db.query("SELECT COUNT(*) AS n FROM thread").get() as { n: number },
      notes: db().db.query("SELECT COUNT(*) AS n FROM notes").get() as { n: number },
      sources: db().db.query("SELECT COUNT(*) AS n FROM library").get() as { n: number },
    };
    expect(after).toEqual(before);
  });
});

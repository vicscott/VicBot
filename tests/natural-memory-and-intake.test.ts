import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createConversation } from "../src/conversations";
import { grantForTask } from "../src/context/scope";
import { createTask } from "../src/engine/create";
import { intakeMessage, planMessage } from "../src/engine/intake";
import type { Actor } from "../src/engine/tasks";
import { invokeAgentTool } from "../src/knowledge/agent-memory";
import { extractMemoryTopic, topicMatchScore } from "../src/memory/topic";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import { SemanticProviderError } from '../src/semantics/types';
import { openingDigest, openingNeeds, turnNeedsForRow } from "../src/semantics/talk-needs";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest } from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import { longNotes, remember } from "../src/wake/memory";
import { isolateSemanticMemory } from "./semantic-memory-fixture";

const LOCAL_OWNER: Actor = { device: "local-owner", scope: "full" };
const EXTERNAL_USER: Actor = { device: "telegram:chat-42", scope: "standard" };

function freshTalk(actor: Actor = LOCAL_OWNER): string {
  return (createConversation({ type: "talk.create" }, actor) as { conversation: { id: string } }).conversation.id;
}

function scriptedProvider(
  handler: (request: SemanticRequest) => unknown,
): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "natural-memory-fixture",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      return { model: "fixture-model", output: handler(call.request) };
    },
  };
}

describe("topic-indexed memory, natural correction, URL non-early-exit & turnNeeds", () => {
  isolateSemanticMemory();

  beforeEach(() => {
    useStore(new Store(":memory:"));
  });

  afterEach(() => {
    setSemanticServiceForTest(null);
  });

  test("extractMemoryTopic produces concise human-readable topics and ignores opaque keys", () => {
    expect(
      extractMemoryTopic("请记住，目前我们正在做的 MRI-转录组预实验队列共有 220 例受试者，其中配对样本 136 例，9 例质控不合格。", {
        key: "person-704ab6a1",
        subject: "person-704ab6a1",
      }),
    ).toBe("MRI-转录组预实验队列");

    expect(
      extractMemoryTopic("单细胞测序预实验：总样本 120 例，不合格 5 例", {
        key: "person-aabbccdd",
      }),
    ).toBe("单细胞测序预实验");

    expect(
      extractMemoryTopic("PBMC single-cell batch A currently has 18 samples with 2 failed QC.", {
        key: "person-11223344",
      }),
    ).toBe("PBMC single-cell batch A");

    expect(
      extractMemoryTopic("目前我们正在做的脑影像-转录组预实验队列共有 220 例受试者，其中配对样本 136 例，9 例质控不合格。", {
        key: "person-9050f2a0",
        subject: "目前我们正在做的脑影像-转录组预实验队列共有 220 例受试者，其中配对样本 136 例，9 例质控不合格。",
      }),
    ).toBe("脑影像-转录组预实验队列");

    expect(topicMatchScore("之前那个 MRI 预实验不合格有几例", "MRI-转录组预实验队列")).toBeGreaterThanOrEqual(5);
    expect(topicMatchScore("Please review this paper and study the methods and note", "paper-notes")).toBe(0);
  });

  test("remember stores concise topic metadata and exposes it in Code Mode memory_find and recall", () => {
    const t = createTask({
      goal: "记录实验队列",
      title: "实验队列",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope },
    });
    remember(t.id, {
      key: "person-704ab6a1",
      subject: "person-704ab6a1",
      text: "目前我们正在做的 MRI-转录组预实验队列共有 220 例受试者，其中配对样本 136 例，9 例质控不合格。",
      scope: "long",
      visibility: "global",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });

    const notes = longNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.topic).toBe("MRI-转录组预实验队列");
    expect(notes[0]!.title).toBe("MRI-转录组预实验队列");

    const ctx = {
      taskId: t.id,
      attemptId: "att_test",
      grant: grantForTask(t, "full"),
      recipient: "pi" as const,
      purpose: "question" as const,
    };
    const found = invokeAgentTool("memory_find", { query: "MRI 预实验", limit: 5 }, ctx);
    const foundHits = (found.result as { hits: { topic?: string }[] }).hits;
    expect(foundHits.length).toBeGreaterThanOrEqual(1);
    expect(foundHits[0]!.topic).toBe("MRI-转录组预实验队列");

    const recalled = invokeAgentTool("memory_recall", { id: notes[0]!.id }, ctx);
    expect((recalled.result as { topic?: string }).topic).toBe("MRI-转录组预实验队列");
  });

  test("natural-language correction without '请长期记住' updates the matched long note to v2 and preserves its topic", async () => {
    const convId = freshTalk();
    const t = createTask({
      goal: "MRI 预实验记录",
      title: "MRI 预实验记录",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope },
    });
    db().patchTask(t.id, { status: "done" });
    remember(t.id, {
      key: "person-704ab6a1",
      subject: "person-704ab6a1",
      text: "MRI-转录组预实验队列共有 220 例受试者，其中配对样本 136 例，9 例质控不合格。",
      scope: "long",
      visibility: "project",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });
    const noteBefore = longNotes()[0]!;
    expect(noteBefore.version).toBe(1);
    expect(noteBefore.topic).toBe("MRI-转录组预实验队列");

    const msg = "对了，刚才那个 MRI 预实验不合格其实是 7 例，不是 9 例";
    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "correction", confidence: 0.96 }],
          entities: [{ text: "MRI 预实验", type: "topic" }],
          references: [],
          relation: "correction",
          informationNeed: "update failed QC count from 9 to 7",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: true,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          correctionScope: "unclear",
          needsClarification: true,
          clarification: "你想更正哪一项？",
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      if (req.operation === "extract" && req.requestId.endsWith(":memory-correction")) {
        const parsed = JSON.parse(req.text) as { candidates: { id: string; topic: string }[] };
        expect(parsed.candidates.some((c) => c.id === noteBefore.id && c.topic === "MRI-转录组预实验队列")).toBe(true);
        return {
          values: {
            mode: "update",
            targetId: noteBefore.id,
            updatedText: "MRI-转录组预实验队列共有 220 例受试者，其中配对样本 136 例，7 例质控不合格。",
            changedTo: "7 例",
            topic: "MRI-转录组预实验队列",
          },
        };
      }
      throw new Error(`Unexpected semantic call: ${req.operation} ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const result = await intakeMessage(msg, { fresh: true, conversationId: convId }, LOCAL_OWNER);
    expect(result.task).toBeDefined();

    const noteAfter = longNotes().find((n) => n.id === noteBefore.id)!;
    expect(noteAfter.version).toBe(2);
    expect(noteAfter.topic).toBe("MRI-转录组预实验队列");
    expect(noteAfter.text).toContain("7 例质控不合格");
    expect(noteAfter.text).not.toContain("9 例");

    expect(result.answer?.text).toContain("《MRI-转录组预实验队列》");
    expect(result.answer?.text).toContain("v2");
  });

  test("ambiguous natural-language correction across multiple experiments asks for topic disambiguation without overwriting", async () => {
    const t = createTask({
      goal: "多实验记录",
      title: "多实验记录",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope },
    });
    remember(t.id, {
      key: "person-aaaa1111",
      text: "MRI-转录组预实验队列共有 220 例受试者，9 例质控不合格。",
      scope: "long",
      visibility: "project",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });
    remember(t.id, {
      key: "person-bbbb2222",
      text: "PBMC单细胞预实验队列共有 180 例样本，9 例质控不合格。",
      scope: "long",
      visibility: "project",
      area: "research",
      origin: "person",
      sourceRef: "row:2",
    });
    const notesBefore = longNotes();
    expect(notesBefore).toHaveLength(2);

    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "correction", confidence: 0.95 }],
          entities: [],
          references: [],
          relation: "correction",
          informationNeed: "update failed QC count",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: true,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      if (req.operation === "extract" && req.requestId.endsWith(":memory-correction")) {
        return {
          values: {
            mode: "ambiguous",
            targetId: null,
            ambiguousIds: notesBefore.map((n) => n.id),
            updatedText: null,
            changedTo: null,
          },
        };
      }
      throw new Error(`Unexpected semantic call: ${req.operation} ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const convId = freshTalk();
    const planned = await planMessage("不对，那个预实验不合格其实是 5 例，不是 9 例", { fresh: true, conversationId: convId }, LOCAL_OWNER);
    expect(planned.action).toBe("clarify");
    expect(planned.clarification).toContain("《MRI-转录组预实验队列》");
    expect(planned.clarification).toContain("《PBMC单细胞预实验队列》");
    // Neither note was mutated.
    expect(longNotes().every((n) => n.version === 1 && n.text.includes("9 例"))).toBe(true);
  });

  test("external channel actor cannot mutate long-term memory via natural correction", async () => {
    const t = createTask({
      goal: "MRI 预实验记录",
      title: "MRI 预实验记录",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope },
    });
    remember(t.id, {
      key: "person-704ab6a1",
      text: "MRI-转录组预实验队列共有 220 例受试者，9 例质控不合格。",
      scope: "long",
      visibility: "project",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });

    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "correction", confidence: 0.95 }],
          entities: [],
          references: [],
          relation: "correction",
          informationNeed: "update failed QC",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: false,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      throw new Error(`External actor should not invoke memory-correction: ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    await planMessage("不对，MRI 预实验不合格其实是 7 例", { fresh: true }, EXTERNAL_USER);
    expect(provider.calls.some((c) => c.requestId.endsWith(":memory-correction"))).toBe(false);
    expect(longNotes()[0]!.version).toBe(1);
  });

  test("external dataset URL with download/analysis intent never early-exits via candidateReply and enables web", async () => {
    const convId = freshTalk();
    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "request", confidence: 0.95 }],
          entities: [{ text: "GSE70302", type: "dataset" }],
          references: [],
          relation: "new",
          informationNeed: "download and analyze GEO dataset GSE70302",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: false,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          candidateClaims: [],
          candidateReply: "该链接中的 accession 为占位符，无法下载。",
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      throw new Error(`Unexpected semantic call: ${req.operation} ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const msg = "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE70302 我想下载这个数据集进行分析，看看里面有哪些细胞类型";
    const planned = await planMessage(msg, { fresh: true, conversationId: convId }, LOCAL_OWNER);
    expect(planned.action).toBe("chat");
    expect(planned.answerReply).toBeUndefined();
    expect(planned.candidateReply).toBeUndefined();
    expect(planned.execution.web).toBe(true);
    expect(planned.execution.knowledgeOnly).toBe(false);

    // When the user explicitly disables web, we still never early-exit, and we respect web: false.
    const offlinePlanned = await planMessage(msg, { fresh: true, conversationId: freshTalk(), web: false }, LOCAL_OWNER);
    expect(offlinePlanned.action).toBe("chat");
    expect(offlinePlanned.answerReply).toBeUndefined();
    expect(offlinePlanned.execution.web).toBe(false);
  });

  test("follow-up Talk persists turnNeeds bound to the exact message digest to avoid redundant semantic calls", async () => {
    const convId = freshTalk();
    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        const isFirst = req.text.includes("第一问");
        return {
          language: "zh",
          intents: [{ kind: "question", confidence: 0.95 }],
          entities: [],
          references: [],
          relation: isFirst ? "new" : "followup",
          informationNeed: req.text,
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: false,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: !isFirst,
          },
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      throw new Error(`Unexpected semantic call: ${req.operation} ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const first = await intakeMessage("第一问：脑影像和转录组怎么结合？", { fresh: true, conversationId: convId }, LOCAL_OWNER);
    expect(first.task).toBeDefined();
    db().patchTask(first.task!.id, { status: "done" });

    const secondMsg = "第二问：如果结合我们之前的实验记录呢？";
    const second = await intakeMessage(secondMsg, { conversationId: convId, context: first.task!.id }, LOCAL_OWNER);

    const updatedTask = db().task(first.task!.id)!;
    const digest = openingDigest(secondMsg, LOCAL_OWNER.device, LOCAL_OWNER.scope, undefined);
    const parsed = turnNeedsForRow(updatedTask.meta.turnNeeds, digest, second.row!.id);
    expect(parsed).toMatchObject({ plugin: false, memory: false, recallEarlierConversation: true });

    // A mismatched row id or mismatched digest cannot reuse turnNeeds across turns.
    expect(turnNeedsForRow(updatedTask.meta.turnNeeds, digest, second.row!.id + 1)).toBeUndefined();
    const wrongDigest = openingDigest("其他问题", LOCAL_OWNER.device, LOCAL_OWNER.scope, undefined);
    expect(turnNeedsForRow(updatedTask.meta.turnNeeds, wrongDigest, second.row!.id)).toBeUndefined();
  });

  test("project-bound fresh Talk never leaks other projects' notes into natural correction candidates", async () => {
    const otherTask = createTask({
      goal: "白杨项目实验",
      title: "白杨项目实验",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope, project: "白杨", projectBound: "1" },
    });
    remember(otherTask.id, {
      key: "person-other999",
      text: "白杨预实验队列共有 100 例样本，9 例质控不合格。",
      scope: "long",
      visibility: "project",
      project: "白杨",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });

    const blueTalk = (createConversation({ type: "talk.create", project: "青梧" } as { type: "talk.create" }, LOCAL_OWNER) as { conversation: { id: string } }).conversation.id;
    db().db.query("INSERT OR REPLACE INTO conversation_project(conversation_id, project) VALUES(?, ?)").run(blueTalk, "青梧");

    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "correction", confidence: 0.95 }],
          entities: [],
          references: [],
          relation: "correction",
          informationNeed: "update failed QC count",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: true,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      throw new Error(`Project-bound Talk should not see another project's note: ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const planned = await planMessage("不对，预实验不合格其实是 7 例，不是 9 例", { fresh: true, conversationId: blueTalk }, LOCAL_OWNER);
    expect(provider.calls.some((c) => c.requestId.endsWith(":memory-correction"))).toBe(false);
    expect(planned.clarification ?? "").not.toContain("白杨");
    expect(longNotes()[0]!.version).toBe(1);
  });

  test("rejected explicit storageRequest span split cannot fall through into natural correction", async () => {
    const t = createTask({
      goal: "青梧预实验",
      title: "青梧预实验",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope, project: "青梧", projectBound: "1" },
    });
    remember(t.id, {
      key: "person-qw1234",
      text: "青梧预实验队列共有 100 例样本，9 例质控不合格。",
      scope: "long",
      visibility: "project",
      project: "青梧",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });

    const convId = freshTalk();
    db().db.query("INSERT OR REPLACE INTO conversation_project(conversation_id, project) VALUES(?, ?)").run(convId, "青梧");

    const msg = "不要记住这条更正：青梧预实验不合格是 7 例";
    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "correction", confidence: 0.9 }],
          entities: [],
          references: [],
          relation: "correction",
          informationNeed: "negated correction",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: false,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: {
            storageRequest: "记住这条更正",
            text: "青梧预实验不合格是 7 例",
            scope: "long",
            area: "research",
            visibility: "project",
            correction: true,
          },
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      if (req.operation === "extract" && req.requestId.endsWith(":storage-spans")) {
        return { values: { instruction: null, note: null, complete: false } };
      }
      throw new Error(`Rejected storage span must not fall through to memory-correction: ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    await planMessage(msg, { fresh: true, conversationId: convId }, LOCAL_OWNER);
    expect(provider.calls.some((c) => c.requestId.endsWith(":storage-spans"))).toBe(true);
    expect(provider.calls.some((c) => c.requestId.endsWith(":memory-correction"))).toBe(false);
    expect(longNotes()[0]!.version).toBe(1);
  });

  test("externalActionUrl preserves storageGrant when message both updates memory and includes dataset URL", async () => {
    const t = createTask({
      goal: "GEO 实验记录",
      title: "GEO 实验记录",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope },
    });
    remember(t.id, {
      key: "person-geo1234",
      text: "GEO 预实验队列共有 220 例样本，9 例质控不合格。",
      scope: "long",
      visibility: "global",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });
    const noteBefore = longNotes()[0]!;

    const msg = "对了，GEO 预实验不合格其实是 7 例，不是 9 例；顺便帮我下载分析 https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=GSE70302 这个数据集";
    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "correction", confidence: 0.9 }, { kind: "request", confidence: 0.9 }],
          entities: [{ text: "GSE70302", type: "dataset" }],
          references: [],
          relation: "correction",
          informationNeed: "update GEO QC count and analyze dataset",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: true,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      if (req.operation === "extract" && req.requestId.endsWith(":memory-correction")) {
        return {
          values: {
            mode: "update",
            targetId: noteBefore.id,
            updatedText: "GEO 预实验队列共有 220 例样本，7 例质控不合格。",
            changedTo: "7 例",
            topic: "GEO 预实验队列",
          },
        };
      }
      throw new Error(`Unexpected semantic call: ${req.operation} ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const result = await intakeMessage(msg, { fresh: true, conversationId: freshTalk() }, LOCAL_OWNER);
    expect(result.task?.web).toBe(true);
    const noteAfter = longNotes().find((n) => n.id === noteBefore.id)!;
    expect(noteAfter.version).toBe(2);
    expect(noteAfter.text).toContain("7 例质控不合格");
  });

  test("same-conversation natural correction updates the conversation's saved long note even when model labels correctionScope=conversation, unless user restricts to local-only", async () => {
    const convId = freshTalk();
    const t = createTask({
      goal: "神经影像预实验",
      title: "神经影像预实验",
      cwd: "/tmp",
      role: "chat",
      route: "explore",
      effort: "quick",
      trust: "read",
      meta: { actorDevice: LOCAL_OWNER.device, actorScope: LOCAL_OWNER.scope },
    });
    db().patchTask(t.id, { status: "done" });
    remember(t.id, {
      key: "person-ni1234",
      text: "神经影像-空间转录组预实验队列共有 220 例受试者，其中配对样本 136 例，9 例质控不合格。",
      scope: "long",
      visibility: "project",
      area: "research",
      origin: "person",
      sourceRef: "row:1",
    });
    const noteBefore = longNotes()[0]!;

    const provider = scriptedProvider((req) => {
      if (req.operation === "understand") {
        return {
          language: "zh",
          intents: [{ kind: "correction", confidence: 0.95 }],
          entities: [],
          references: [{ text: "神经影像预实验", targetId: t.id }],
          relation: "correction",
          informationNeed: "update failed QC count",
          freshness: "none",
          conditions: [],
          talkNeeds: {
            plugin: false,
            memory: false,
            needsMaterial: false,
            refersToFile: false,
            wantsImage: false,
            conferenceSchedule: false,
            recallEarlierConversation: false,
          },
          correctionScope: "conversation",
          needsClarification: false,
          clarification: null,
          capabilityIds: [],
          memory: null,
          personalQuery: null,
          execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: true },
        };
      }
      if (req.operation === "extract" && req.requestId.endsWith(":memory-correction")) {
        return {
          values: {
            mode: "update",
            targetId: noteBefore.id,
            updatedText: "神经影像-空间转录组预实验队列共有 220 例受试者，其中配对样本 136 例，7 例质控不合格。",
            changedTo: "7 例",
            topic: "神经影像-空间转录组预实验队列",
          },
        };
      }
      if (req.operation === "extract" && req.requestId.endsWith(":duration")) {
        return { values: { duration: "conversation", localOnly: true } };
      }
      throw new Error(`Unexpected semantic call: ${req.operation} ${req.requestId}`);
    });
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    // Negative: explicit local-only restriction must NOT mutate the long note.
    await planMessage("仅在本次对话先按 7 例算，不要改长期记忆", { context: t.id }, LOCAL_OWNER);
    expect(provider.calls.some((c) => c.requestId.endsWith(":memory-correction"))).toBe(false);
    expect(longNotes()[0]!.version).toBe(1);

    // Positive: informal correction in the same conversation updates the saved long note to v2.
    const res = await intakeMessage("对了，刚才那个神经影像预实验不合格其实是 7 例，不是 9 例", { context: t.id }, LOCAL_OWNER);
    expect(res.answer?.text).toContain("《神经影像-空间转录组预实验队列》");
    expect(res.answer?.text).toContain("v2");
    const noteAfter = longNotes().find((n) => n.id === noteBefore.id)!;
    expect(noteAfter.version).toBe(2);
    expect(noteAfter.text).toContain("7 例质控不合格");

    // An interrupted extraction must not be treated as a negative match.
    const interrupted=scriptedProvider((req)=>{
      if(req.operation==='understand') return {
        language:'zh',intents:[{kind:'correction',confidence:0.95}],entities:[],references:[],
        relation:'correction',informationNeed:'update failed QC count',freshness:'none',conditions:[],
        correctionScope:'conversation',needsClarification:false,clarification:null,capabilityIds:[],
        memory:null,personalQuery:null,execution:{route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true},
      };
      throw new SemanticProviderError('timeout','synthetic extraction deadline');
    });
    setSemanticServiceForTest(new SemanticService({provider:interrupted,cacheTtlMs:0}));
    await expect(planMessage('神经影像预实验不合格其实是 6 例，记错了',{context:t.id},LOCAL_OWNER)).rejects.toThrow('timeout');
    expect(interrupted.calls.at(-1)?.requestId.endsWith(':memory-correction')).toBe(true);
    expect(longNotes().find(n=>n.id===noteBefore.id)?.version).toBe(2);
  });
});

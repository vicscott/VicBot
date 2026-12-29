import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachmentManifest, uploadAttachment } from "../src/attachments";
import { conversationInputFor } from "../src/answer/conversation-context";
import { displayedList, outOfRangeReply } from "../src/answer/delivered-list";
import { currentCorrection, correctionKey } from "../src/answer/personal-correction";
import { executePersonalQuery, personalContext } from "../src/answer/personal-execute";
import type { PersonalQuery } from "../src/answer/personal-query";
import { answerFromRecord } from "../src/answer/semantic-record";
import { recordAnswerDelivery, resolveConversationReference } from "../src/answer/conversation-state";
import { rememberSnapshot } from "../src/answer/store";
import type { AnswerSnapshot, SnapshotItem } from "../src/answer/types";
import { grantForContext } from "../src/context/scope";
import { createTask } from "../src/engine/create";
import { personSaid } from "../src/engine/host";
import { intakeMessage } from "../src/engine/intake";
import type { Actor } from "../src/engine/tasks";
import { conversationCandidates } from "../src/semantics/intake";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type {
  SemanticProvider,
  SemanticProviderCall,
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

const ACTOR: Actor = { device: "boundary-device", scope: "full" };
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vicbot-followup-boundary-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  setSemanticServiceForTest(null);
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
  rmSync(home, { recursive: true, force: true });
});

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "the follow-up under test",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

function scripted(
  onUnderstand: (request: SemanticRequest) => SemanticUnderstanding,
  onAnswer?: (request: SemanticRequest) => { reply: string; usedIds: string[] },
): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "boundary-script",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      switch (call.request.operation) {
        case "understand":
          return { output: onUnderstand(call.request), model: "boundary" };
        case "rank":
          return { output: { order: (call.request.candidates ?? []).map((candidate) => candidate.id) }, model: "boundary" };
        case "answer": {
          const answer = onAnswer?.(call.request) ?? { reply: "answer", usedIds: [] };
          return { output: { format: "answer", reply: answer.reply, usedIds: answer.usedIds, gaps: [], confident: true }, model: "boundary" };
        }
        default:
          throw new Error(`unexpected operation ${call.request.operation}`);
      }
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

function chatTask(): Task {
  return createTask({ goal: "Discuss the three synthetic cards", route: "explore", effort: "quick", role: "chat", meta: { actorDevice: ACTOR.device } });
}

function hostAnswer(taskId: string, text: string): { id: number; text: string; ts: number } {
  return db().addThread({
    author: "host",
    kind: "report",
    taskId,
    text,
    pointer: `task:${taskId}`,
    cardId: null,
    delivery: "sent",
  });
}

function item(position: number, title: string, extra: Partial<SnapshotItem> = {}): SnapshotItem {
  return {
    order: position,
    key: `doi:10.5555/boundary/${position}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "doi", value: `10.5555/boundary/${position}`, verified: true },
    relevance: "direct",
    state: "current",
    activities: [],
    scope: "",
    version: "1",
    objectKind: "research",
    ...extra,
  };
}

function snapshotOf(taskId: string | null, titles: string[]): { snapshot: AnswerSnapshot; input: NonNullable<ReturnType<typeof conversationInputFor>> } {
  const input = conversationInputFor(taskId, ACTOR, {});
  if (!input) throw new Error("expected a conversation window");
  const snapshot = rememberSnapshot({
    intent: "library-list",
    language: "zh",
    filter: "",
    ordering: "saved",
    grant: input.grant,
    memoryEpoch: input.memoryEpoch,
    total: titles.length,
    matched: titles.length,
    unit: "item",
    items: titles.map((title, index) => item(index + 1, title)),
    sourceStatus: [{ source: "library", status: "complete", count: titles.length }],
  });
  return { snapshot, input };
}

function personalQuery(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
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

describe("delivered list positions", () => {
  test("a numbered list, a one-row table and a numbered line are readable as displayed positions", () => {
    expect(displayedList("1. A\n2. B\n3. C")).toMatchObject({ kind: "numbered", count: 3 });
    expect(displayedList("1. only item")).toMatchObject({ kind: "numbered", count: 1 });
    expect(displayedList("| Work | Year |\n|---|---|\n| A | 2020 |")).toMatchObject({ kind: "table", count: 1 });
    expect(displayedList("plain prose with no list")).toBeNull();
    expect(outOfRangeReply("en", 2, 1)).toContain("outside");
    expect(outOfRangeReply("zh", 2, 1)).toContain("越界");
  });

  test("an ordinal resolves only against positions the delivered answer showed", () => {
    const { snapshot, input } = snapshotOf(null, ["A", "B", "C"]);
    recordAnswerDelivery(input, { snapshotId: snapshot.id, kind: "library", language: "zh", positions: [1] });

    const first = resolveConversationReference(input, { kind: "ordinal", ordinal: 1 });
    expect(first.ok).toBe(true);
    expect(first.items[0]?.position).toBe(1);
    for (const ordinal of [2, 3]) {
      const hidden = resolveConversationReference(input, { kind: "ordinal", ordinal });
      expect(hidden.ok).toBe(false);
      expect(hidden.reason).toBe("out-of-range");
    }
  });

  test('a direct Talk answer survives fresh execution flags only inside its own conversation', () => {
    const {snapshot} = snapshotOf(null, ['Single paper']);
    const opts = {fresh:true,conversationId:'talk-one'};
    const input = conversationInputFor(null,ACTOR,opts)!;
    recordAnswerDelivery(input,{snapshotId:snapshot.id,kind:'library',language:'zh',positions:[1]});
    expect(personalContext(opts,ACTOR)?.ids).toEqual([snapshot.id]);
    expect(personalContext({...opts,conversationId:'talk-two'},ACTOR)).toBeNull();
    expect(personalContext(opts,{...ACTOR,device:'different'})).toBeNull();
    expect(personalContext({fresh:true},ACTOR)).toBeNull();
  });

  test("a one-item list keeps number 1 and refuses number 2 with the real bound", () => {
    const { snapshot, input } = snapshotOf(null, ["Only record"]);
    recordAnswerDelivery(input, { snapshotId: snapshot.id, kind: "library", language: "zh", positions: [1] });
    expect(resolveConversationReference(input, { kind: "ordinal", ordinal: 1 }).ok).toBe(true);
    const outside = resolveConversationReference(input, { kind: "ordinal", ordinal: 2 });
    expect(outside.ok).toBe(false);
    expect(outside.reason).toBe("out-of-range");
    expect(outside.state.state.unresolved[0]).toMatchObject({ position: 2, reason: "out-of-range" });
    // The refusal does not move the focus: the valid first item still continues.
    expect(resolveConversationReference(input, { kind: "ordinal", ordinal: 1 }).ok).toBe(true);
  });
});

describe("the visible chat answer, not an older snapshot, decides a position", () => {
  test("a stale valid snapshot does not hide the numbered list that is actually on screen", async () => {
    const task = chatTask();
    hostAnswer(task.id, "1. Alpha record");

    // A valid personal snapshot exists in the same conversation but is not the answer on screen.
    const { snapshot, input } = snapshotOf(task.id, ["Other saved record"]);
    recordAnswerDelivery(input, { snapshotId: snapshot.id, kind: "library", language: "zh", positions: [1] });

    install(scripted(() => understanding({
      personalQuery: personalQuery({ operation: "detail", scope: "previous", ordinal: 2 }),
    })));
    const outside = await intakeMessage("我把上一段重新打开看看", { context: task.id }, ACTOR);
    expect(outside.answer?.text).toContain("1 项");
    expect(outside.answer?.text).toContain("越界");
    expect(outside.answer?.text).not.toContain("不可用");

    install(scripted(() => understanding({
      personalQuery: personalQuery({ operation: "detail", scope: "previous", ordinal: 1 }),
    })));
    const first = await intakeMessage("那就第一篇", { context: task.id }, ACTOR);
    expect(first.note?.taskId).toBe(task.id);
    expect(first.answer).toBeUndefined();
  });

  test("a stale personal snapshot no longer blocks an out-of-range chat position", async () => {
    const task = chatTask();
    hostAnswer(task.id, "1. Alpha record");
    const { snapshot, input } = snapshotOf(task.id, ["Other saved record"]);
    recordAnswerDelivery(input, { snapshotId: snapshot.id, kind: "library", language: "zh", positions: [1] });

    // The old bug returned "the previous results are unavailable" because a valid snapshot existed
    // somewhere in the window but was not the list on screen.
    install(scripted(() => understanding({
      personalQuery: personalQuery({ operation: "detail", scope: "previous", ordinal: 2 }),
    })));
    const result = await intakeMessage("请只在上面的列表里看第二篇", { context: task.id }, ACTOR);
    expect(result.answer?.text).toBeDefined();
    expect(result.answer?.text).not.toContain("不可用");
    expect(result.answer?.text).not.toContain("重新查询");
  });
});

describe("correction words and their source", () => {
  test("a correction row survives a cold process and is quoted with its record number", async () => {
    const task = createTask({ goal: "北辰项目记忆", route: "explore", effort: "quick", role: "chat" });
    personSaid("我的北辰项目有 4 名独立供者。", task.id);
    const correction = personSaid("更正：北辰项目实际有 6 名独立供者，替换之前的 4 名。", task.id);

    const key = correctionKey(grantForContext(task.id, "full"), ACTOR, { taskId: task.id }, task.id, "epoch");
    expect(currentCorrection(key, task.id)).toMatchObject({ id: correction.id, text: correction.text });

    install(scripted(
      () => understanding({ personalQuery: personalQuery({ operation: "opinion" }) }),
      (request) => {
        expect(request.candidates?.some((candidate) => candidate.id === "correction" && candidate.text?.includes(correction.text))).toBe(true);
        return { reply: `[correction:stance] 你当时的原话是“${correction.text}”`, usedIds: ["correction"] };
      },
    ));
    const result = await executePersonalQuery(
      { ownerTaskId: task.id, text: "我上次更正的原话是什么？", action: "answer", targetTaskId: null, answerTaskId: task.id, capabilityIds: [], language: "zh", clarification: null, reason: "test", execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: false }, understanding: understanding({ personalQuery: personalQuery({ operation: "opinion" }) }) },
      personalQuery({ operation: "opinion" }),
      { taskId: task.id },
      ACTOR,
    );
    expect(result.answerReply).toContain(correction.text);
    expect(result.answerReply).toContain(`记录 ${correction.id}`);
  });

  test("an opinion query with no synthesized stance quotes the stored correction instead of saying none exists", async () => {
    const task = createTask({ goal: "北辰项目记忆", route: "explore", effort: "quick", role: "chat" });
    const correction = personSaid("更正：北辰项目实际有 6 名独立供者，替换之前的 4 名。", task.id);
    const provider = scripted(
      () => understanding({ personalQuery: personalQuery({ operation: "opinion" }) }),
    );
    // Return a gap, which is what the observed run produced before the host answered "no opinion".
    provider.run = async (call: SemanticProviderCall) => ({
      output: call.request.operation === "answer"
        ? { format: "gap", reply: "", usedIds: [], gaps: ["没有可直接引用的看法"], confident: false }
        : call.request.operation === "extract"
          ? { values: { matching: [] } }
          : understanding({ personalQuery: personalQuery({ operation: "opinion" }) }),
      model: "boundary",
    });
    install(provider);
    const result = await executePersonalQuery(
      { ownerTaskId: task.id, text: "我上次更正的原话是什么？", action: "answer", targetTaskId: null, answerTaskId: task.id, capabilityIds: [], language: "zh", clarification: null, reason: "test", execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: false }, understanding: understanding({ personalQuery: personalQuery({ operation: "opinion" }) }) },
      personalQuery({ operation: "opinion" }),
      { taskId: task.id },
      ACTOR,
    );
    expect(result.answerReply).toContain(correction.text);
    expect(result.answerReply).toContain(`消息 #${correction.id}`);
    expect(result.answerReply).not.toContain("没有找到你本人的明确看法");
  });

  test("a record answer offers the correction first and cites its row, not only the replaced value", async () => {
    const task = createTask({ goal: "北辰项目供者数", route: "explore", effort: "quick", role: "chat" });
    personSaid("我的北辰项目有 4 名独立供者。", task.id);
    const correction = personSaid("更正：北辰项目实际有 6 名独立供者，替换之前的 4 名。", task.id);

    const service = scripted(
      () => understanding(),
      (request) => {
        const first = request.candidates?.[0];
        expect(first?.text).toContain("6 名独立供者");
        return { reply: "现任供者数是 6 名 [e1]。", usedIds: [first?.id ?? "e1"] };
      },
    );
    install(service);
    const result = await answerFromRecord(
      "北辰项目现在有多少独立供者？",
      { context: task.id },
      ACTOR,
      task,
      understanding({ entities: [{ text: "北辰项目", type: "organization" }, { text: "独立供者", type: "topic" }] }),
    );
    if (result.status !== "answered") throw new Error(`expected an answer, got ${result.status}`);
    expect(result.reply).toContain("6 名");
    expect(result.reply).toContain(`· ${correction.id}`);
    expect(result.reply).not.toContain("4 名独立供者。 — verbatim");
  });
});

describe("attachment state is visible before the answer", () => {
  test("a ready attachment is never introduced by a clarification saying it was not received", async () => {
    const file = await uploadAttachment(
      new Request("http://localhost/", {
        method: "POST",
        headers: { "x-vicbot-name": "qc.csv" },
        body: "donor,baseline\nD1,1\n",
      }),
      { device: ACTOR.device },
    );
    install(scripted(() => understanding({
      needsClarification: true,
      clarification: "未收到附件，请上传。",
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    })));
    const result = await intakeMessage("读取附件里的合成样本表", { attachments: [file.id] }, ACTOR);
    expect(result.answer).toBeUndefined();
    expect(result.task?.id).toBeTruthy();
    expect(db().attachmentsByIds([file.id])[0]?.taskId).toBe(result.task!.id);

    const service = scripted(() => understanding({
      relation: "followup",
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    }));
    install(service);
    await intakeMessage("再看一下这张表", { context: result.task!.id }, ACTOR);
    const status = service.calls
      .find((request) => request.operation === "understand")
      ?.candidates?.find((candidate) => candidate.id === "attachment-status");
    expect(status?.text).toContain("qc.csv");
    expect(status?.text).toContain('"status":"ready"');
  });

  test("pending and failed files say they were received, not missing", async () => {
    const base = {
      id: "a_pending",
      sha256: "0".repeat(64),
      name: "qc.csv",
      mime: "text/csv",
      bytes: 10,
      device: ACTOR.device,
      pages: null,
      text: "",
      textChars: 0,
      textTruncated: false,
      error: null,
      taskId: null,
      rootId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    expect(attachmentManifest([{ ...base, status: "pending" }])).toContain("still processing");
    expect(attachmentManifest([{ ...base, status: "failed", error: "bad zip" }])).toContain("the upload was received");
  });
});

describe("cross-source evidence and displayed summaries", () => {
  test("two named values are read independently; one empty surface does not become a Library zero", async () => {
    const task = createTask({ goal: "组会摘要", route: "explore", effort: "quick", role: "chat" });
    personSaid("北辰项目的独立供者数是 6 名。", task.id);
    personSaid("那次临床预测模型审计按人重评的敏感度是 2/3。", task.id);
    const service = scripted(
      () => understanding({
        personalQuery: personalQuery({
          operation: "search",
          include: [["不存在的筛选词"]],
          evidenceNeeds: ["北辰项目供者数", "审计敏感度"],
        }),
      }),
      (request) => {
        const candidates = request.candidates ?? [];
        expect(candidates.some((candidate) => candidate.text?.includes("6 名"))).toBe(true);
        expect(candidates.some((candidate) => candidate.text?.includes("2/3"))).toBe(true);
        return {
          reply: "供者数 6 名 [e1]；敏感度 2/3 [e2]；伦理编号未知。",
          usedIds: candidates.slice(0, 2).map((candidate) => candidate.id),
        };
      },
    );
    install(service);
    const result = await intakeMessage("北辰供者数、审计敏感度和伦理编号做成三行", {}, ACTOR);
    expect(result.answer?.text).toContain("6 名");
    expect(result.answer?.text).toContain("2/3");
    expect(result.answer?.text).not.toContain("资料库不是空的");
    expect(result.answer?.text).not.toContain("匹配 0 条");
  });

  test("the latest delivered table is carried into the next decision and visible field values are bounded", () => {
    const task = chatTask();
    hostAnswer(task.id, [
      "| 资料 | 年份 | 指标 |",
      "|---|---|---|",
      "| B | 2024 | ROC-AUC 0.94 |",
      "| C | 2023 | balanced accuracy 0.78 |",
    ].join("\n"));
    const candidates = conversationCandidates(task, task.id, ACTOR);
    const current = candidates.find((candidate) => candidate.id === task.id);
    expect(current?.text).toContain("ROC-AUC 0.94");
    expect(current?.text).toContain("balanced accuracy 0.78");

    const { snapshot, input } = snapshotOf(task.id, ["Table record"]);
    const withFields = rememberSnapshot({
      intent: "library-list",
      language: "zh",
      filter: "",
      ordering: "saved",
      grant: input.grant,
      memoryEpoch: input.memoryEpoch,
      total: 1,
      matched: 1,
      unit: "item",
      items: [
        item(1, "Table record", {
          fields: {
            results: { status: "sourced", basis: "table", value: "ROC-AUC 0.94", evidenceIds: [], citations: [] },
            methods: { status: "reported", basis: "table", value: "balanced accuracy 0.78", evidenceIds: [], citations: [] },
            title: { status: "sourced", basis: "table", value: "Table record", evidenceIds: [], citations: [] },
          },
        }),
      ],
      sourceStatus: [{ source: "library", status: "complete", count: 1 }],
    });
    recordAnswerDelivery(input, { snapshotId: withFields.id, kind: "library", language: "zh", positions: [1] });
    const context = personalContext({ taskId: task.id }, ACTOR);
    expect(context?.hint.text).toContain("ROC-AUC 0.94");
    expect(context?.hint.text).toContain("balanced accuracy 0.78");
    expect(context?.hint.text).not.toContain("Table record");
    expect(snapshot.id).not.toBe(withFields.id);
  });
});

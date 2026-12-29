import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import type { Card, Task } from "../src/types";

// Every path in this file is synthetic: a fresh home and memory directory plus an in-memory store.
// No production data, network, model, send or channel instance is used.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-media-pending-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-media-pending-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const { db, Store, useStore } = await import("../src/store");
const { createTask } = await import("../src/engine/create");
const { openCard } = await import("../src/engine/host");
const { answerCard } = await import("../src/engine/tasks");
const { validateSemanticOutput } = await import("../src/semantics");
const { decidePendingInteraction, pendingInteractionHandled } = await import("../src/answer/pending-interaction");
const { seedTemplates } = await import("../src/templates");
const { ensureMemory } = await import("../src/wake/memory");

const actor = { device: "wecom-kf:pending", scope: "standard" as const };
const AUTH = { taskId: "t_pending_validation", requestId: null, kinds: ["answer"], scope: "standard" as const };
let requestSerial = 0;

afterAll(() => {
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

function waitingTask(title: string): Task {
  const task = createTask({ title, goal: title, route: "explore", effort: "quick" });
  return db().transition(task.id, ["queued"], "waiting_input")!;
}

function questionCard(taskId: string, options: Card["options"] = [], allowText = true): Card {
  return openCard({
    taskId,
    kind: "question",
    title: "需要你的回复",
    body: "请补充继续处理所需的信息。",
    options,
    allowText,
  });
}

/** Validate first, as the production intake does, so every semantic input here is a accepted shape. */
function understanding(
  overrides: Partial<SemanticUnderstanding> = {},
  request: Partial<SemanticRequest> = {},
): SemanticUnderstanding {
  requestSerial += 1;
  const result = validateSemanticOutput({
    requestId: `req-pending-${requestSerial}`,
    operation: "understand",
    text: "这是一条待处理的消息",
    authorization: AUTH,
    ...request,
  }, {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "当前问题",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  });
  if (!result.ok) throw new Error(result.detail);
  return result.value as SemanticUnderstanding;
}

function readingCard(task: Task, stage: "choice" | "login"): Card {
  const request = crypto.randomUUID();
  const login = stage === "login";
  const patched = db().patchTask(task.id, {
    meta: {
      ...task.meta,
      articleRequestId: request,
      readingPhase: stage,
      ...(login ? { academicLoginRequest: request } : {}),
    },
  })!;
  return openCard({
    taskId: patched.id,
    kind: "question",
    title: "下一步",
    body: stage === "choice" ? "要记住这篇文章，还是继续深入解读？" : "请在电脑上完成机构登录。",
    options: stage === "choice"
      ? [{ id: "remember", label: "到此为止，进入记忆" }, { id: "deep", label: "深入解读" }]
      : [{ id: "confirmed", label: "已登录，继续获取全文" }, { id: "cancel-login", label: "取消登录，返回获取选项" }],
    allowText: false,
    data: {
      readingStage: stage,
      readingRequest: request,
      readingPrompt: "文章阅读选项",
      ...(login ? { readingLoginRequest: request } : {}),
    },
  });
}

describe("pending interaction arbitration", () => {
  test("a follow-up question is not consumed by an open question card", () => {
    const task = waitingTask("生成评审意见");
    const card = questionCard(task.id);
    const cards = db().cards({ open: true });

    const decision = decidePendingInteraction({
      text: "现在进展怎么样？",
      cards,
      understanding: understanding({ intents: [{ kind: "question", confidence: 0.95 }] }),
    });
    expect(decision).toEqual({ kind: "followup", reason: "not-a-reply", cardId: card.id });
    expect(pendingInteractionHandled(decision)).toBeFalse();
    expect(db().card(card.id)?.status).toBe("open");
    expect(db().card(card.id)?.answer).toBeNull();

    const withoutUnderstanding = decidePendingInteraction({ text: "现在进展怎么样？", cards, understanding: null });
    expect(withoutUnderstanding.kind).toBe("followup");
    expect(db().card(card.id)?.status).toBe("open");

    const freeText = decidePendingInteraction({ text: "请用三点概括", cards, understanding: null });
    expect(freeText.kind).toBe("followup");
    expect(db().card(card.id)?.status).toBe("open");
  });

  test("a validated request answers only a text-enabled question card", () => {
    const task = waitingTask("补充回复要求");
    const card = questionCard(task.id, [], true);
    const decision = decidePendingInteraction({
      text: "请用三点概括",
      cards: db().cards({ open: true }),
      understanding: understanding({ intents: [{ kind: "request", confidence: 0.9 }] }),
    });
    expect(decision).toMatchObject({ kind: "answer", optionId: null, text: "请用三点概括", via: "structured-reply" });
    if (decision.kind !== "answer") return;
    answerCard(decision.cardId, decision.optionId, decision.text, actor);
    expect(db().card(card.id)?.status).toBe("answered");
    expect(db().card(card.id)?.answer?.text).toBe("请用三点概括");

    const closed = questionCard(waitingTask("没有文本输入").id, [{ id: "yes", label: "是" }], false);
    const notAccepted = decidePendingInteraction({
      text: "请用三点概括",
      cards: [closed],
      understanding: understanding({ intents: [{ kind: "request", confidence: 0.9 }] }),
    });
    expect(notAccepted.kind).toBe("followup");
    expect(db().card(closed.id)?.status).toBe("open");
  });

  test("a real button names its card even when another interaction is pending", () => {
    const first = questionCard(waitingTask("第一个问题").id, [{ id: "yes", label: "是" }, { id: "no", label: "否" }], false);
    const second = questionCard(waitingTask("第二个问题").id, [{ id: "yes", label: "是" }], false);
    const decision = decidePendingInteraction({
      text: "",
      button: { cardId: first.id, optionId: "yes" },
      cards: db().cards({ open: true }),
    });
    expect(decision).toMatchObject({ kind: "answer", cardId: first.id, optionId: "yes", via: "button" });
    if (decision.kind !== "answer") return;
    answerCard(decision.cardId, decision.optionId, decision.text, actor);
    expect(db().card(first.id)?.status).toBe("answered");
    expect(db().card(second.id)?.status).toBe("open");
  });

  test("card option ids, labels and numbers stay explicit without a model decision", () => {
    const card = questionCard(waitingTask("标准选项").id, [{ id: "yes", label: "是" }, { id: "no", label: "否" }], false);
    const cards = [card];
    for (const [text, optionId] of [["yes", "yes"], ["是", "yes"], ["2", "no"]] as const) {
      expect(decidePendingInteraction({ text, cards, understanding: null }))
        .toMatchObject({ kind: "answer", cardId: card.id, optionId, via: "option" });
    }
    expect(db().card(card.id)?.status).toBe("open");
  });

  test("reading choices keep number, label, alias and task-target compatibility", () => {
    const task = waitingTask("论文阅读");
    const card = readingCard(task, "choice");
    const cards = db().cards({ open: true });

    for (const text of ["2", "深入解读", "深入解读论文原文", `#${task.id} 2`]) {
      const decision = decidePendingInteraction({ text, cards, understanding: null });
      expect(decision).toMatchObject({ kind: "answer", cardId: card.id, optionId: "deep", via: "option" });
    }

    const decision = decidePendingInteraction({ text: "2", cards, understanding: null });
    if (decision.kind !== "answer") return;
    answerCard(decision.cardId, decision.optionId, decision.text, actor);
    const resumed = db().task(task.id)!;
    expect(resumed.status).toBe("queued");
    expect(resumed.meta.readingPhase).toBe("deep");
  });

  test("reading login text never confirms; a button remains the explicit path", () => {
    const task = waitingTask("机构登录");
    const card = readingCard(task, "login");
    const cards = db().cards({ open: true });

    for (const text of ["1", "已登录，继续获取全文", "确认已登录"]) {
      const decision = decidePendingInteraction({ text, cards, understanding: null });
      expect(decision).toMatchObject({ kind: "refused", cardId: card.id, reason: "login-needs-button" });
    }
    expect(db().card(card.id)?.status).toBe("open");

    const button = decidePendingInteraction({
      text: "",
      button: { cardId: card.id, optionId: "confirmed" },
      cards,
    });
    expect(button).toMatchObject({ kind: "answer", cardId: card.id, optionId: "confirmed", via: "button" });
  });

  test("approval text needs explicit confirmation and never guesses the first option", () => {
    const task = waitingTask("提交申请");
    const card = openCard({
      taskId: task.id,
      kind: "approval",
      title: "提交申请",
      body: "确认向机构提交数据申请？",
      options: [{ id: "approve", label: "Approve" }, { id: "cancel", label: "Cancel" }],
      allowText: false,
    });
    const cards = db().cards({ open: true });

    expect(decidePendingInteraction({ text: "确认", cards, understanding: null }).kind).toBe("followup");
    expect(decidePendingInteraction({
      text: "请继续",
      cards,
      understanding: understanding({ intents: [{ kind: "request", confidence: 0.9 }] }),
    }).kind).toBe("followup");
    expect(db().card(card.id)?.status).toBe("open");

    const confirmed = decidePendingInteraction({
      text: "确认",
      cards,
      understanding: understanding({ intents: [{ kind: "confirmation", confidence: 0.95 }] }),
    });
    expect(confirmed).toMatchObject({ kind: "answer", cardId: card.id, optionId: "approve", via: "structured-reply" });
    if (confirmed.kind !== "answer") return;
    answerCard(confirmed.cardId, confirmed.optionId, confirmed.text, actor);
    expect(db().card(card.id)?.status).toBe("answered");
    expect(db().card(card.id)?.answer?.option).toBe("approve");

    const odd = openCard({
      taskId: waitingTask("非标准审批").id,
      kind: "approval",
      title: "非标准审批",
      body: "是否继续？",
      options: [{ id: "yes", label: "Yes" }],
      allowText: false,
    });
    const noProtocol = decidePendingInteraction({
      text: "确认",
      cards: [odd],
      understanding: understanding({ intents: [{ kind: "confirmation", confidence: 0.95 }] }),
    });
    expect(noProtocol).toMatchObject({ kind: "refused", reason: "no-protocol-option" });
    expect(db().card(odd.id)?.status).toBe("open");

    const conflict = decidePendingInteraction({
      text: "确认但算了",
      cards: [odd],
      understanding: understanding({
        intents: [{ kind: "confirmation", confidence: 0.9 }, { kind: "cancellation", confidence: 0.6 }],
      }),
    });
    expect(conflict).toMatchObject({ kind: "refused", reason: "ambiguous-intent" });
    expect(db().card(odd.id)?.status).toBe("open");
  });

  test("multiple pending interactions never answer free text, but a task-targeted option names one", () => {
    const first = questionCard(waitingTask("第一项").id, [{ id: "one", label: "一" }, { id: "two", label: "二" }], false);
    const second = questionCard(waitingTask("第二项").id, [{ id: "one", label: "一" }], false);
    const cards = db().cards({ open: true });

    expect(decidePendingInteraction({ text: "1", cards, understanding: null })).toMatchObject({ kind: "clarify" });
    expect(decidePendingInteraction({
      text: "请继续",
      cards,
      understanding: understanding({ intents: [{ kind: "request", confidence: 0.9 }] }),
    })).toMatchObject({ kind: "clarify" });
    expect(db().card(first.id)?.status).toBe("open");
    expect(db().card(second.id)?.status).toBe("open");

    const targeted = decidePendingInteraction({ text: `#${first.taskId} 2`, cards, understanding: null });
    expect(targeted).toMatchObject({ kind: "answer", cardId: first.id, optionId: "two", via: "option" });
    if (targeted.kind !== "answer") return;
    answerCard(targeted.cardId, targeted.optionId, targeted.text, actor);
    expect(db().card(first.id)?.status).toBe("answered");
    expect(db().card(second.id)?.status).toBe("open");
  });

  test("conversation requests and personal queries are not preempted by an open card", () => {
    const task = waitingTask("媒体追问");
    const card = questionCard(task.id);
    const cards = db().cards({ open: true });

    const media = decidePendingInteraction({
      text: "上次那篇为什么没有返回图片？",
      cards,
      understanding: understanding({
        intents: [{ kind: "request", confidence: 0.9 }],
        conversationRequest: { action: "retry-images", target: null, ordinals: [2], all: false },
      }),
    });
    expect(media).toEqual({ kind: "followup", reason: "conversation-request", cardId: card.id });

    const confirmation = decidePendingInteraction({
      text: "确认这篇",
      cards,
      understanding: understanding({
        intents: [{ kind: "confirmation", confidence: 0.95 }],
        conversationRequest: { action: "confirm", target: null, ordinals: [], all: false },
      }),
    });
    expect(confirmation).toEqual({ kind: "followup", reason: "conversation-request", cardId: card.id });

    // Exact text that is also an approval label still belongs to the delivered media request.
    const approval = openCard({
      taskId: waitingTask("媒体确认").id,
      kind: "approval",
      title: "提交确认",
      body: "是否确认？",
      options: [{ id: "approve", label: "确认" }, { id: "cancel", label: "取消" }],
      allowText: false,
    });
    const exactText = decidePendingInteraction({
      text: "确认",
      cards: [approval],
      understanding: understanding({
        intents: [{ kind: "confirmation", confidence: 0.95 }],
        conversationRequest: { action: "confirm", target: null, ordinals: [], all: false },
      }),
    });
    expect(exactText).toEqual({ kind: "followup", reason: "conversation-request", cardId: approval.id });
    expect(db().card(approval.id)?.status).toBe("open");

    const personal = decidePendingInteraction({
      text: "看看我最近收藏了什么",
      cards,
      understanding: understanding({
        intents: [{ kind: "request", confidence: 0.9 }],
        personalQuery: { operation: "list", scope: "all", combine: "all", include: [], exclude: [], activity: "any", kind: "any", ordinal: null },
      }),
    });
    expect(personal).toEqual({ kind: "followup", reason: "personal-query", cardId: card.id });
    expect(db().card(card.id)?.status).toBe("open");
  });

  test("slash commands and a conversation with no pending interaction stay out of the card path", () => {
    expect(decidePendingInteraction({ text: "/status", cards: [], understanding: null })).toEqual({ kind: "none" });

    const card = questionCard(waitingTask("等待回复").id);
    const decision = decidePendingInteraction({ text: "/status", cards: [card], understanding: null });
    expect(decision).toEqual({ kind: "followup", reason: "explicit-command", cardId: null });
    expect(db().card(card.id)?.status).toBe("open");
  });

  test("a read-only device cannot answer a reading card or an irreversible option", () => {
    const reading = readingCard(waitingTask("只读阅读"), "choice");
    const readingDecision = decidePendingInteraction({
      text: "",
      button: { cardId: reading.id, optionId: "deep" },
      cards: [reading],
      actor: { scope: "notify" },
    });
    expect(readingDecision).toMatchObject({ kind: "refused", reason: "read-only" });

    const approval = openCard({
      taskId: waitingTask("不可撤销确认").id,
      kind: "approval",
      title: "不可撤销确认",
      body: "是否继续？",
      options: [{ id: "approve", label: "Approve", irreversible: true }, { id: "cancel", label: "Cancel" }],
      allowText: false,
    });
    const approvalDecision = decidePendingInteraction({
      text: "",
      button: { cardId: approval.id, optionId: "approve" },
      cards: [approval],
      actor: { scope: "notify" },
    });
    expect(approvalDecision).toMatchObject({ kind: "refused", reason: "irreversible" });
  });
});

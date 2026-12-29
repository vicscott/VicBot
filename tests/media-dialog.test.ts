import { describe, expect, test } from "bun:test";
import {
  conversationDiagnosis,
  conversationRequestCandidates,
  diagnoseConversation,
  readingDiagnosisFacts,
  renderConversationDiagnosis,
  resolveConversationRequest,
  type ConversationRequestTarget,
} from "../src/answer/conversation-request";
import { validateSemanticOutput } from "../src/semantics";
import { PiSemanticProvider } from "../src/semantics/pi-provider";
import type {
  ConversationRequest,
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";

const AUTH = { taskId: "t_dialog", requestId: null, kinds: ["answer"], scope: "standard" as const };

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "why the previous post failed",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

function request(extra: Partial<SemanticRequest> = {}): SemanticRequest {
  return {
    requestId: "req-dialog",
    operation: "understand",
    text: "上次那篇为什么没有返回图片？",
    authorization: AUTH,
    ...extra,
  };
}

function validate(output: SemanticUnderstanding, extra: Partial<SemanticRequest> = {}) {
  return validateSemanticOutput(request(extra), output);
}

function accepted(output: SemanticUnderstanding, extra: Partial<SemanticRequest> = {}): ConversationRequest | null {
  const result = validate(output, extra);
  expect(result.ok).toBeTrue();
  if (!result.ok) throw new Error(result.detail);
  return (result.value as SemanticUnderstanding).conversationRequest ?? null;
}

function target(overrides: Partial<ConversationRequestTarget> = {}): ConversationRequestTarget {
  return {
    code: "c1",
    kind: "conversation",
    taskId: "t_conversation",
    title: "A conversation",
    ...overrides,
  };
}

function post(overrides: Partial<ConversationRequestTarget> = {}): ConversationRequestTarget {
  return {
    code: "p1",
    kind: "post",
    taskId: "t_conversation",
    title: "A delivered post",
    delivered: true,
    current: true,
    mediaOrdinals: [1, 2],
    sourceId: "s_saved",
    removable: true,
    ...overrides,
  };
}

async function understandPrompt(extra: Partial<SemanticRequest> = {}): Promise<string> {
  const prompts: string[] = [];
  const provider = new PiSemanticProvider(async (call) => {
    prompts.push(call.prompt);
    return {
      ok: true,
      text: JSON.stringify(understanding()),
      reason: null,
      detail: null,
      retryable: false,
      runId: null,
      model: "test",
      usage: null,
    };
  });
  await provider.run({ request: request(extra), signal: new AbortController().signal, timeoutMs: 30_000 });
  return prompts[0] ?? "";
}

describe("conversationRequest semantics", () => {
  test("an older understanding without conversationRequest retains the legacy contract", () => {
    const result = validate(understanding());
    expect(result.ok).toBeTrue();
    if (!result.ok) return;
    expect((result.value as SemanticUnderstanding).conversationRequest).toBeUndefined();
  });

  test("an omitted target defaults to the host's current target and media positions stay bounded", () => {
    const value = accepted(understanding({
      conversationRequest: { action: "retry-images", target: undefined, ordinals: [2, 1] },
    }), { candidates: [{ id: "p1", kind: "post", title: "A delivered post" }] });
    expect(value).toEqual({ action: "retry-images", target: null, ordinals: [2, 1], all: false });
    const media = accepted(understanding({
      conversationRequest: { action: "media", target: "p1" },
    }), { candidates: [{ id: "p1", kind: "post" }] });
    expect(media).toEqual({ action: "media", target: "p1", ordinals: [], all: false });
  });

  test("targets are only offered conversation, task or post codes", () => {
    const candidates = [
      { id: "c1", kind: "conversation", title: "Current conversation" },
      { id: "p1", kind: "post", title: "Delivered post" },
      { id: "task.status", kind: "capability", title: "Task status" },
    ];
    expect(accepted(understanding({ conversationRequest: { action: "status", target: "c1" } }), { candidates }))
      .toEqual({ action: "status", target: "c1", ordinals: [], all: false });
    expect(accepted(understanding({ conversationRequest: { action: "diagnose", target: "p1" } }), { candidates }))
      .toEqual({ action: "diagnose", target: "p1", ordinals: [], all: false });

    const unknown = validate(understanding({ conversationRequest: { action: "diagnose", target: "row-42" } }), { candidates });
    expect(unknown.ok).toBeFalse();
    if (!unknown.ok) expect(unknown.detail).toContain("not offered");

    const capability = validate(understanding({ conversationRequest: { action: "status", target: "task.status" } }), { candidates });
    expect(capability.ok).toBeFalse();
    if (!capability.ok) expect(capability.detail).toContain("not an executable target");

    const untyped = validate(understanding({ conversationRequest: { action: "diagnose", target: "plain" } }), {
      candidates: [{ id: "plain", title: "No kind" }],
    });
    expect(untyped.ok).toBeFalse();
  });

  test("the request object cannot smuggle a row id, url or credential through extra fields", () => {
    for (const extra of [
      { url: "https://example.org/private" },
      { rowId: 42 },
      { token: "secret" },
      { password: "secret" },
    ]) {
      const value = {
        ...understanding(),
        conversationRequest: { action: "media", target: "p1", ...extra },
      } as unknown as SemanticUnderstanding;
      const result = validate(value, { candidates: [{ id: "p1", kind: "post" }] });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("not a request field");
    }
    const urlTarget = validate(understanding({
      conversationRequest: { action: "media", target: "https://example.org/private" },
    }), { candidates: [{ id: "p1", kind: "post" }] });
    expect(urlTarget.ok).toBeFalse();
    if (!urlTarget.ok) expect(urlTarget.detail).toContain("not offered");
  });

  test("ordinals and all are media-only, mutually exclusive and bounded", () => {
    const candidates = [{ id: "p1", kind: "post" }];
    for (const conversationRequest of [
      { action: "diagnose", ordinals: [1] },
      { action: "status", all: true },
      { action: "media", ordinals: [1], all: true },
      { action: "retry-images", ordinals: [0] },
      { action: "retry-images", ordinals: [41] },
      { action: "retry-images", ordinals: [1, 1] },
    ] as ConversationRequest[]) {
      const result = validate(understanding({ conversationRequest }), { candidates });
      expect(result.ok).toBeFalse();
    }
    expect(accepted(understanding({ conversationRequest: { action: "media", ordinals: [2] } }), { candidates }))
      .toEqual({ action: "media", target: null, ordinals: [2], all: false });
    expect(accepted(understanding({ conversationRequest: { action: "media", all: true } }), { candidates }))
      .toEqual({ action: "media", target: null, ordinals: [], all: true });
  });

  test("confirm and decline require an explicit matching intent", () => {
    const candidates = [{ id: "p1", kind: "post" }];
    const confirmation = { conversationRequest: { action: "confirm" as const, target: "p1" } };
    expect(accepted(understanding({ ...confirmation, intents: [{ kind: "confirmation", confidence: 0.9 }] }), { candidates }))
      .toEqual({ action: "confirm", target: "p1", ordinals: [], all: false });
    const weakConfirm = validate(understanding(confirmation), { candidates });
    expect(weakConfirm.ok).toBeFalse();

    const decline = { conversationRequest: { action: "decline" as const, target: "p1" } };
    expect(accepted(understanding({ ...decline, intents: [{ kind: "cancellation", confidence: 0.9 }] }), { candidates }))
      .toEqual({ action: "decline", target: "p1", ordinals: [], all: false });
    const weakDecline = validate(understanding(decline), { candidates });
    expect(weakDecline.ok).toBeFalse();
  });

  test("a question without execution status intent cannot expose a task through task.status", () => {
    const candidates = [{ id: "task.status", kind: "capability" as const }];
    const capabilityIds = ["task.status"];
    expect(validate(understanding({ capabilityIds, intents: [{kind: "question", confidence: 1}] }), { candidates }).ok).toBeFalse();
    expect(validate(understanding({ capabilityIds, intents: [{kind: "status", confidence: 1}] }), { candidates }).ok).toBeTrue();
  });

  test("a capability cannot preempt the conversation request", () => {
    const result = validate(understanding({
      conversationRequest: { action: "status" },
      capabilityIds: ["task.status"],
    }), { candidates: [
      { id: "c1", kind: "conversation" },
      { id: "task.status", kind: "capability" },
    ] });
    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.detail).toContain("preempt");
  });

  test("the understand prompt exposes the bounded request and keeps capability status out of it", async () => {
    const prompt = await understandPrompt({ candidates: [{ id: "p1", kind: "post", title: "A post" }] });
    expect(prompt).toContain('"conversationRequest"');
    expect(prompt).toContain("never a task.status capability");
    expect(prompt).toContain("ordinals");
    expect(prompt).toContain("delivered preview");
    expect(prompt).not.toContain("confirmedRow");
  });
});

describe("host target projection", () => {
  test("only the per-turn code and bounded label reach the model", () => {
    const candidates = conversationRequestCandidates([post({ title: "A previous image post" })]);
    expect(candidates).toEqual([{ id: "p1", kind: "post", title: "A previous image post" }]);
    const serialized = JSON.stringify(candidates);
    for (const hidden of ["t_conversation", "s_saved", "mediaOrdinals", "removable"]) {
      expect(serialized).not.toContain(hidden);
    }
  });
});

describe("host request resolution", () => {
  test("an omitted target uses the current conversation, and ambiguity asks instead of guessing", () => {
    const current = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "diagnose" } }),
      targets: [target({ code: "c1", current: true }), target({ code: "c2" })],
      current: "c1",
    });
    expect(current.kind).toBe("resolved");
    if (current.kind === "resolved") {
      expect(current.target.code).toBe("c1");
      expect(current.readOnly).toBeTrue();
    }

    const ambiguous = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "status" } }),
      targets: [target({ code: "c1" }), target({ code: "c2" })],
    });
    expect(ambiguous.kind).toBe("clarify");
  });

  test("a code that was not offered is refused and never becomes a database id", () => {
    const result = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "diagnose", target: "t_elsewhere" } }),
      targets: [target({ code: "c1", current: true })],
      current: "c1",
    });
    expect(result.kind).toBe("refused");
    if (result.kind === "refused") expect(result.text).toContain("没有执行");
  });

  test("confirm binds only to one current delivered preview and an explicit agreement", () => {
    const confirmed = resolveConversationRequest({
      understanding: understanding({
        intents: [{ kind: "confirmation", confidence: 0.9 }],
        conversationRequest: { action: "confirm" },
      }),
      targets: [target({ code: "c1", current: true }), post()],
      current: "c1",
    });
    expect(confirmed.kind).toBe("resolved");
    if (confirmed.kind === "resolved") {
      expect(confirmed.target.code).toBe("p1");
      expect(confirmed.confirmedDelivery).toBeTrue();
    }

    const noPreview = resolveConversationRequest({
      understanding: understanding({
        intents: [{ kind: "confirmation", confidence: 0.9 }],
        conversationRequest: { action: "confirm" },
      }),
      targets: [target({ code: "c1", current: true })],
      current: "c1",
    });
    expect(noPreview.kind).toBe("refused");

    const stale = resolveConversationRequest({
      understanding: understanding({
        intents: [{ kind: "confirmation", confidence: 0.9 }],
        conversationRequest: { action: "confirm" },
      }),
      targets: [target({ code: "c1", current: true }), post({ current: false })],
      current: "c1",
    });
    expect(stale.kind).toBe("refused");

    const twoPreviews = resolveConversationRequest({
      understanding: understanding({
        intents: [{ kind: "confirmation", confidence: 0.9 }],
        conversationRequest: { action: "confirm" },
      }),
      targets: [post({ code: "p1" }), post({ code: "p2" })],
    });
    expect(twoPreviews.kind).toBe("clarify");

    const weak = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "confirm" } }),
      targets: [target({ code: "c1", current: true }), post()],
      current: "c1",
    });
    expect(weak.kind).toBe("refused");
  });

  test("decline requires an explicit cancellation", () => {
    const declined = resolveConversationRequest({
      understanding: understanding({
        intents: [{ kind: "cancellation", confidence: 0.9 }],
        conversationRequest: { action: "decline" },
      }),
      targets: [target({ code: "c1", current: true }), post()],
      current: "c1",
    });
    expect(declined.kind).toBe("resolved");
    if (declined.kind === "resolved") expect(declined.confirmedDelivery).toBeFalse();

    const weak = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "decline" } }),
      targets: [target({ code: "c1", current: true }), post()],
      current: "c1",
    });
    expect(weak.kind).toBe("refused");
  });

  test("media positions come only from the offered projection", () => {
    const selected = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "retry-images", ordinals: [2] } }),
      targets: [post()],
      current: "p1",
    });
    expect(selected.kind).toBe("resolved");
    if (selected.kind === "resolved") {
      expect(selected.ordinals).toEqual([2]);
      expect(selected.readOnly).toBeFalse();
    }

    const missing = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "retry-images", ordinals: [4] } }),
      targets: [post()],
      current: "p1",
    });
    expect(missing.kind).toBe("refused");

    const all = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "media", all: true } }),
      targets: [post()],
      current: "p1",
    });
    expect(all.kind).toBe("resolved");
    if (all.kind === "resolved") {
      expect(all.ordinals).toEqual([1, 2]);
      expect(all.readOnly).toBeTrue();
    }
  });

  test("remove-source always returns to the restricted confirmation entry", () => {
    const resolved = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "remove-source" } }),
      targets: [post()],
      current: "p1",
    });
    expect(resolved.kind).toBe("resolved");
    if (resolved.kind === "resolved") {
      expect(resolved.confirmation).toBe("required");
      expect(resolved.readOnly).toBeFalse();
    }

    const noSource = resolveConversationRequest({
      understanding: understanding({ conversationRequest: { action: "remove-source" } }),
      targets: [target({ code: "c1", current: true })],
      current: "c1",
    });
    expect(noSource.kind).toBe("refused");
  });
});

describe("read-only diagnostics", () => {
  const note = "配图共 3 张，视觉模型提取 1 张，重复 0 张，下载失败 1 张（第 1 张），识别失败 1 张（第 2 张），超出上限 1 张。未读取的内容不能推断。";

  test("reports discovered, acquisition, recognition, login and the historical note verbatim", () => {
    const facts = {
      status: "failed",
      failureReason: "未能核验论文正文。",
      discovered: 3,
      acquisitionFailures: 1,
      recognitionFailures: 1,
      loginEvidence: "readingStage=login",
      readingImageNote: note,
    };
    const diagnosis = conversationDiagnosis(facts);
    expect(diagnosis.causeUnknown).toBeFalse();
    expect(diagnosis.readingImageNote).toBe(note);
    const text = renderConversationDiagnosis(diagnosis, "zh");
    expect(text).toContain("已发现数量：3");
    expect(text).toContain("获取失败数量：1");
    expect(text).toContain("识别失败数量：1");
    expect(text).toContain(`历史图片记录（原文）：${note}`);
    expect(text).toContain("登录证据：readingStage=login");
    expect(text).toContain("记录的原因：未能核验论文正文。");
    expect(text).not.toContain("原因未知");
  });

  test("missing evidence stays unknown and is never filled with a zero or a success claim", () => {
    const text = diagnoseConversation({ status: "failed" }, "zh");
    expect(text).toContain("已发现数量：未知");
    expect(text).toContain("获取失败数量：未知");
    expect(text).toContain("识别失败数量：未知");
    expect(text).toContain("登录证据：无记录（不能据此判断未登录）");
    expect(text).toContain("原因未知");
    expect(text).not.toContain("获取失败数量：0");
    expect(text).not.toContain("识别失败数量：0");
  });

  test("a historical note is quoted but never parsed into structured counts", () => {
    const text = diagnoseConversation({ status: "failed", readingImageNote: note }, "zh");
    expect(text).toContain(note);
    expect(text).toContain("获取失败数量：未知");
    expect(text).toContain("识别失败数量：未知");
    expect(text).not.toContain("获取失败数量：1");
  });

  test("zero failure counts do not establish a cause", () => {
    const diagnosis = conversationDiagnosis({ status: "failed", discovered: 2, acquisitionFailures: 0, recognitionFailures: 0 });
    expect(diagnosis.causeUnknown).toBeTrue();
    const text = renderConversationDiagnosis(diagnosis, "en");
    expect(text).toContain("Cause unknown");
    expect(text).not.toContain("succeeded");
  });

  test("login evidence alone is not promoted to a cause", () => {
    const text = diagnoseConversation({ status: "failed", loginEvidence: "readingStage=login" }, "zh");
    expect(text).toContain("登录证据：readingStage=login");
    expect(text).toContain("原因未知");
  });

  test("readingDiagnosisFacts reads only explicit task/source fields", () => {
    const facts = readingDiagnosisFacts({
      status: "failed",
      meta: { readingError: "未能打开登录页面。", readingImageNote: note, readingStage: "login" },
      source: { articleMetadata: { images: ["https://example.org/a.jpg", "https://example.org/b.jpg", "https://example.org/a.jpg"] } },
    });
    expect(facts.failureReason).toBe("未能打开登录页面。");
    expect(facts.discovered).toBe(2);
    expect(facts.readingImageNote).toBe(note);
    expect(facts.loginEvidence).toBe("readingStage=login");
    expect(facts.acquisitionFailures).toBeNull();
    expect(facts.recognitionFailures).toBeNull();
    expect(readingDiagnosisFacts({ status: "failed" }).discovered).toBeNull();
  });
});

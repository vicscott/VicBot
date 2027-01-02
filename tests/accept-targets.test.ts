import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_TARGET_LIMIT,
  captureConversationTargets,
  conversationTargetByCode,
  conversationTargetCandidates,
  conversationTargetContract,
  type ConversationTargetWindow,
} from "../src/answer/conversation-targets";
import { setMemoryEpochSource } from "../src/answer/epoch";
import type { Actor } from "../src/engine/tasks";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import { conversationTargetState, understandIncoming } from "../src/semantics/intake";
import { PiSemanticProvider } from "../src/semantics/pi-provider";
import type {
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";
import { validateSemanticOutput, validateSemanticRequest } from "../src/semantics/validate";
import { Store, db, useStore } from "../src/store";
import type { Contract, SavedSource, Task } from "../src/types";

/**
 * The conversation-target contract over an isolated synthetic store.
 *
 * Every task, transcript row and saved source is created here. VICBOT_HOME and VICBOT_MEMORY_DIR
 * are fresh temporary directories, the store is in memory, and the semantic provider is a scripted
 * local callback. No production data, network, model, channel, send or deployment is touched.
 */

const ACTOR: Actor = { device: "wecom-kf:wx-contract", scope: "standard" };
const PARALLEL = "kf:contract-scene";
const EPOCH = "contract-epoch";
const NOW = 1_700_000_000_000;
const CONTRACT: Contract = { acceptance: [], constraints: [], artifacts: [] };
const AUTH = { taskId: "t_contract", requestId: null, kinds: ["answer"], scope: "standard" as const };

let home = "";
let previousHome: string | undefined;
let previousMemory: string | undefined;

beforeEach(() => {
  previousHome = process.env.VICBOT_HOME;
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vic-accept-targets-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setMemoryEpochSource(() => EPOCH);
});

afterEach(() => {
  setSemanticServiceForTest(null);
  setMemoryEpochSource(null);
  rmSync(home, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
});

function task(id: string, over: Partial<Task> = {}): Task {
  const base: Task = {
    id,
    title: "Synthetic conversation",
    goal: "a private goal that must never become a candidate label",
    contract: CONTRACT,
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp/vic-accept-targets",
    harness: null,
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {
      actorDevice: ACTOR.device,
      actorScope: ACTOR.scope,
      parallel: PARALLEL,
      project: "contract-project",
    },
    budget: { toolCalls: 10, minutes: 10, cost: 0 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { ...base, ...over, meta: { ...base.meta, ...(over.meta ?? {}) } };
}

let sourceSerial = 0;

function savedSource(title: string, imageCount = 0, over: Partial<SavedSource> = {}): SavedSource {
  const id = over.id ?? `contract_source_${++sourceSerial}`;
  return {
    id,
    url: `https://example.org/${id}`,
    articleUrl: null,
    title,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: NOW,
    updatedAt: NOW,
    status: "reachable",
    checkedAt: null,
    httpStatus: 200,
    contentType: "text/html",
    bytes: 10,
    checkError: null,
    articleMetadata: {
      title,
      accountName: null,
      accountAlias: null,
      author: null,
      description: null,
      publishedAt: null,
      coverImage: null,
      articleType: "post",
      copyright: null,
      source: "page",
      images: Array.from({ length: imageCount }, (_, index) => `https://img.example/${id}/${index + 1}.jpg`),
    },
    ...over,
  };
}

function addPost(root: Task, source: SavedSource): void {
  db().putSavedSource({ ...source, taskId: root.id, rootId: root.id });
  db().addThread({
    author: "host",
    kind: "say",
    text: "delivered preview body that must never become a label",
    taskId: root.id,
    cardId: null,
    pointer: `task:${root.id}`,
    delivery: "sent",
    quote: null,
    frame: null,
    attachments: null,
  }, source.id);
}

function capture(root: Task): ConversationTargetWindow {
  const result = captureConversationTargets({ context: root.id, parallel: PARALLEL }, ACTOR, { now: () => NOW });
  if (result.kind !== "captured") throw new Error(`capture refused: ${result.reason}`);
  return result.window;
}

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "the recorded outcome of the last operation",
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
    requestId: "accept-targets-request",
    operation: "understand",
    text: "上一次操作成功了吗？",
    authorization: AUTH,
    ...extra,
  };
}

function validate(output: SemanticUnderstanding, extra: Partial<SemanticRequest> = {}) {
  return validateSemanticOutput(request(extra), output);
}

describe("conversationRequest.subject", () => {
  test("a targetless status can name only the host's last operation", () => {
    const accepted = validate(understanding({
      conversationRequest: { action: "status", subject: "last-operation" },
    }), { candidates: [{ id: "c1", kind: "conversation", title: "current conversation" }] });
    expect(accepted.ok).toBeTrue();
    if (!accepted.ok) return;
    expect((accepted.value as SemanticUnderstanding).conversationRequest)
      .toEqual({ action: "status", target: null, ordinals: [], all: false, subject: "last-operation" });

    const explicitNull = validate(understanding({
      conversationRequest: { action: "status", subject: null },
    }), { candidates: [{ id: "c1", kind: "conversation" }] });
    expect(explicitNull.ok).toBeTrue();
    if (explicitNull.ok) {
      expect((explicitNull.value as SemanticUnderstanding).conversationRequest)
        .toEqual({ action: "status", target: null, ordinals: [], all: false, subject: null });
    }
  });

  test("a subject outside a bare status is refused instead of combining operations", () => {
    const candidates = [{ id: "p1", kind: "post", title: "delivered post" }];
    const cases: unknown[] = [
      { action: "media", subject: "last-operation" },
      { action: "status", target: "p1", subject: "last-operation" },
      { action: "status", ordinals: [1], subject: "last-operation" },
      { action: "status", all: true, subject: "last-operation" },
      { action: "status", subject: "last" },
      { action: "status", subject: 1 },
    ];
    for (const conversationRequest of cases) {
      const output = { ...understanding(), conversationRequest } as SemanticUnderstanding;
      const result = validate(output, { candidates });
      expect(result.ok).toBeFalse();
    }
    const explicitNull = { ...understanding(), conversationRequest: { action: "media", target: "p1", subject: null } } as SemanticUnderstanding;
    expect(validate(explicitNull, { candidates }).ok).toBeTrue();
  });
});

describe("the model-facing target contract", () => {
  test("the prompt separates this turn's projection from legacy conversation candidates", async () => {
    let prompt = "";
    let system = "";
    const provider = new PiSemanticProvider(async (call) => {
      system = call.system;
      prompt = call.prompt;
      return {
        ok: true,
        text: JSON.stringify(understanding()),
        reason: null,
        detail: null,
        retryable: false,
        runId: null,
        model: "scripted",
        usage: null,
      };
    });
    await provider.run({
      request: request({
        candidates: [
          { id: "c1", kind: "conversation", title: "current conversation", requestTarget: true },
          { id: "p1", kind: "post", title: "current post", requestTarget: true, current: true, delivered: true },
          { id: "legacy-task", kind: "conversation", title: "an older conversation" },
        ],
        conversationTargets: { codes: ["c1", "p1"], current: "p1", previous: null, delivered: ["p1"] },
      }),
      signal: new AbortController().signal,
      timeoutMs: 30_000,
    });
    expect(prompt).toContain("<conversation_targets>");
    expect(prompt).toContain('"code":"p1"');
    expect(prompt).toContain('"current":true');
    expect(prompt).toContain('"delivered":true');
    expect(system).toContain("Legacy conversation candidates");
    expect(system).toContain("most recent successful delivery");
    expect(system).toContain("subject=last-operation");
    expect(system).toContain('"subject":null|"last-operation"');
    expect(system).not.toContain('legacy-task');
    const block = prompt.slice(prompt.lastIndexOf("<conversation_targets>"), prompt.lastIndexOf("</conversation_targets>"));
    expect(block).not.toContain("legacy-task");
  });

  test("the request input keeps the projection bounded to offered codes", () => {
    const candidates = [
      { id: "c1", kind: "conversation" },
      { id: "p1", kind: "post", requestTarget: true, current: true, delivered: true },
    ];
    const valid = request({ candidates, conversationTargets: { codes: ["c1", "p1"], current: "p1", previous: null, delivered: ["p1"] } });
    expect(validateSemanticRequest(valid)).toBeNull();

    for (const conversationTargets of [
      { codes: ["missing"] },
      { codes: ["p1", "p1"] },
      { codes: ["p1"], current: "c1" },
      { codes: ["p1"], delivered: ["c1"] },
      { codes: ["p1"], unknown: [] },
      { codes: [42] },
    ] as unknown as SemanticRequest["conversationTargets"][]) {
      expect(validateSemanticRequest(request({ candidates, conversationTargets }))).not.toBeNull();
    }
    expect(validateSemanticRequest(request({
      operation: "classify",
      labels: ["question"],
      candidates,
      conversationTargets: { codes: ["p1"] },
    }))).not.toBeNull();
  });

  test("an empty projection authorizes no request target at all", () => {
    const output = understanding({
      conversationRequest: { action: "media", target: "legacy-task", ordinals: [1] },
    });
    const result = validateSemanticOutput(
      request({
        candidates: [{ id: "legacy-task", kind: "conversation", title: "an older conversation" }],
        conversationTargets: { codes: [], current: null, previous: null, delivered: [] },
      }),
      output,
    );
    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.detail).toContain("no target authorized");
  });

  test("understandIncoming keeps legacy conversations for references but not as request targets", async () => {
    const current = db().putTask(task("t_contract_projected"));
    const legacy = db().putTask(task("t_contract_legacy", { createdAt: NOW + 1_000 }));
    addPost(current, savedSource("Projected current article", 2));
    const window = capture(current);
    const projected = conversationTargetCandidates(window);
    let requestSeen: SemanticRequest | null = null;
    const provider = {
      id: "accept-targets-script",
      async run(call: { request: SemanticRequest }) {
        requestSeen = call.request;
        return { output: understanding(), model: "scripted" };
      },
    };
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const result = await understandIncoming(
      "再发一下这篇的图片",
      { context: current.id, parallel: PARALLEL },
      ACTOR,
      current,
      current,
      undefined,
      projected,
    );
    expect(result.ok).toBeTrue();
    expect(requestSeen).not.toBeNull();
    expect(requestSeen!.conversationTargets).toEqual(conversationTargetContract(window));
    const ids = (requestSeen!.candidates ?? []).map((candidate) => candidate.id);
    for (const code of projected.map((candidate) => candidate.id)) expect(ids).toContain(code);
    expect(ids).toContain(legacy.id);
    for (const code of projected.map((candidate) => candidate.id)) {
      expect(requestSeen!.conversationTargets!.codes).toContain(code);
    }
    expect(requestSeen!.conversationTargets!.codes).not.toContain(legacy.id);
  });
});

describe("the host projection's current, previous and delivered contract", () => {
  test("role flags match the contract and only projection candidates are request targets", () => {
    const root = db().putTask(task("t_contract_root"));
    addPost(root, savedSource("First delivered article", 2));
    addPost(root, savedSource("Second delivered article", 3));
    const window = capture(root);
    const contract = conversationTargetContract(window);

    expect(contract.codes).toEqual(["c1", "p1", "p2"]);
    expect(contract.current).toBe("p1");
    expect(contract.previous).toBe("p2");
    expect(contract.delivered).toEqual(["p1", "p2"]);
    expect(window.deliveredCodes).toEqual(["p1", "p2"]);

    const candidates = conversationTargetCandidates(window);
    expect(candidates.map((candidate) => candidate.id)).toEqual(contract.codes);
    for (const candidate of candidates) expect(candidate.requestTarget).toBeTrue();
    const current = candidates.find((candidate) => candidate.id === "p1")!;
    const previous = candidates.find((candidate) => candidate.id === "p2")!;
    const conversation = candidates.find((candidate) => candidate.id === "c1")!;
    expect(current.current).toBeTrue();
    expect(current.previous).toBeFalse();
    expect(current.delivered).toBeTrue();
    expect(previous.previous).toBeTrue();
    expect(previous.current).toBeFalse();
    expect(conversation.current).toBeFalse();
    expect(conversation.delivered).toBeFalse();

    // The same contract the understand request receives is derived from those candidates.
    expect(conversationTargetState(candidates)).toEqual(contract);
  });

  test("a long local history never truncates the cross-root h1 code", () => {
    const previous = db().putTask(task("t_contract_previous", { createdAt: NOW - 10_000 }));
    const current = db().putTask(task("t_contract_current", { createdAt: NOW }));
    addPost(previous, savedSource("Previous cross-root article", 2, { id: "contract_previous_source" }));
    for (let index = 0; index < 25; index += 1) {
      addPost(current, savedSource(`Current article ${index + 1}`, 1));
    }
    const window = capture(current);
    const codes = window.targets.map((target) => target.code);

    expect(codes).toHaveLength(CONVERSATION_TARGET_LIMIT);
    expect(codes[0]).toBe("c1");
    expect(codes).toContain("p1");
    expect(codes).toContain("h1");
    expect(codes.indexOf("h1")).toBe(codes.length - 1);
    expect(codes).not.toContain(`p${CONVERSATION_TARGET_LIMIT}`);
    expect(window.currentCode).toBe("p1");
    expect(window.previousCode).toBe("p2");
    expect(conversationTargetByCode(window, "h1")?.taskId).toBe(previous.id);

    const contract = conversationTargetContract(window);
    expect(contract.codes).toEqual(codes);
    expect(contract.delivered).toContain("h1");
  });
});

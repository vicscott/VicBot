import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { planMessage } from "../src/engine/intake";
import { confirmHostAction, hostAction, previewHostAction, registerHostActionPreview, type HostActionContext, type HostActionOptions } from "../src/answer/host-actions";
import { personalAnswerPlan, type HostActionAnswerPlan } from "../src/answer/personal-plan";
import type { PersonalQuery } from "../src/answer/personal-query";
import { saveSource } from "../src/library";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { pauseReading, routeReading } from "../src/reading-flow";
import { emptyArticleRecord } from "../src/article-store";
import { SemanticService } from "../src/semantics/service";
import { PiSemanticProvider, setSemanticServiceForTest } from "../src/semantics";
import { validateSemanticOutput } from "../src/semantics/validate";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import type { SemanticPlan } from "../src/semantics/intake";
import { semanticTestService } from "./semantic-stub";

// The preload owns one fresh VICBOT_HOME for every test process; this file adds its own memory
// directory and a second empty home so no runtime path can reach an installed record.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-semantic-host-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-semantic-host-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const actor = { scope: "full" as const, device: "host-actions-test" };
const opts: HostActionOptions = { parallel: "semantic-host" };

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

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
});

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

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "act on the visible result",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    ...overrides,
  };
}

function plan(overrides: Partial<SemanticPlan> = {}): SemanticPlan {
  return {
    ownerTaskId: "t_owner",
    text: "act on the visible result",
    action: "answer",
    targetTaskId: null,
    answerTaskId: null,
    capabilityIds: [],
    language: "en",
    clarification: null,
    reason: "the person asked for a host action",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    understanding: understanding(),
    ...overrides,
  };
}

function reportTask(title: string, body: string) {
  const task = createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel: opts.parallel! } });
  const row = hostSay(body, task.id, "report");
  db().patchTask(task.id, { status: "done", result: body });
  return { task, row };
}

function article(title: string, body: string) {
  const task = createTask({
    title,
    goal: title,
    route: "explore",
    effort: "quick",
    meta: {
      parallel: opts.parallel!,
      actorDevice: actor.device,
      articleRequestId: crypto.randomUUID(),
      readingSearch: "0",
      contentPrimary: "general",
      readingPhase: "preview",
    },
  });
  const url = "https://mp.weixin.qq.com/s/" + task.id;
  const source = saveSource({
    url,
    title,
    taskId: task.id,
    articleEvidence: [{ id: "e1", sourceUrl: url, section: "body", text: body }],
  }).item;
  const next = db().patchTask(task.id, { meta: { ...task.meta, articleSourceId: source.id } })!;
  pauseReading(next, "choice", "公众号速览\n" + body);
  routeReading("1", actor, (id) => id === task.id);
  return db().task(task.id)!;
}

const batchBody = "- [文章一](https://doi.org/10.1234/one)\n- [文章二](https://doi.org/10.1234/two)";

describe("host action validation", () => {
  const AUTH = { taskId: "t_validator", requestId: null, kinds: ["answer"], scope: "full" as const };
  const REQUEST: SemanticRequest = { requestId: "req-host-action", operation: "understand", text: "act on the visible result", authorization: AUTH };

  function validate(personalQuery: unknown) {
    return validateSemanticOutput(REQUEST, understanding({ personalQuery } as Partial<SemanticUnderstanding>));
  }

  test("accepts only the bounded action kinds and preserves every optional query field", () => {
    const personalQuery = query({
      scope: "previous",
      ordinal: 1,
      hostAction: { kind: "select", ordinal: 1 },
      clues: [["soft clue"]],
      assumptions: ["an uncertain reading"],
      relationRefs: [{ from: 1, to: 2, kind: "method" }],
      goal: "settle the relation",
      evidenceNeeds: ["methods"],
      dateWindow: { from: "2024-01-01", to: "2024-12-31" },
      answerPreferences: [{ scope: "answer", text: "brief" }],
      discovery: "timeline",
    });
    const result = validate(personalQuery);
    expect(result.ok).toBeTrue();
    if (!result.ok) return;
    expect((result.value as SemanticUnderstanding).personalQuery).toEqual(personalQuery);
  });

  test("collect and expand carry no row, snapshot, task or source id", () => {
    for (const hostAction of [
      { kind: "collect", confirmedRow: 7 },
      { kind: "collect", snapshotId: "ans-x" },
      { kind: "expand", taskId: "t_x" },
      { kind: "expand", sourceId: "lib_x" },
    ]) {
      const result = validate(query({ scope: "previous", hostAction: hostAction as unknown as PersonalQuery["hostAction"] }));
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("hostAction");
    }
  });

  test("select needs a previous position and cannot be smuggled through a different field", () => {
    for (const [personalQuery, detail] of [
      [query({ hostAction: { kind: "select", ordinal: 1 } }), "scope=previous"],
      [query({ scope: "previous", hostAction: { kind: "select" } as unknown as PersonalQuery["hostAction"] }), "ordinal"],
      [query({ hostAction: { kind: "collect", ordinal: 1 } as unknown as PersonalQuery["hostAction"] }), "must not name a position"],
      [query({ hostAction: { kind: "expand" } }), "scope=previous"],
      [query({ hostAction: { kind: "unknown" } as unknown as PersonalQuery["hostAction"] }), "kind"],
    ] as const) {
      const result = validate(personalQuery);
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain(detail);
    }
  });

  test("an older provider that omits hostAction retains the legacy contract", () => {
    const result = validate(query());
    expect(result.ok).toBeTrue();
    if (!result.ok) return;
    const accepted = (result.value as SemanticUnderstanding).personalQuery!;
    expect(Object.prototype.hasOwnProperty.call(accepted, "hostAction")).toBeFalse();
  });

  test("the understand prompt keeps hostAction and bounded conversation context", async () => {
    const prompts: string[] = [];
    const instructions: string[] = [];
    const provider = new PiSemanticProvider(async (call) => {
      instructions.push(call.system);
      prompts.push(call.prompt);
      return { ok: true, text: JSON.stringify(understanding()), reason: null, detail: null, retryable: false, runId: null, model: "test", usage: null };
    });
    await provider.run({
      request: {
        ...REQUEST,
        conversation: { taskId: "t_conversation", subject: "visible result", views: [{ view: 1, count: 2, focus: 1 }] },
      },
      signal: new AbortController().signal,
      timeoutMs: 30_000,
    });
    expect(prompts[0]).toContain("<conversation_context>");
    expect(instructions[0]).toContain('"hostAction"');
    expect(instructions[0]).toContain('retry-reading');
    expect(instructions[0]).not.toContain('t_conversation');
    expect(prompts[0]).not.toContain("confirmedRow");
  });
});

describe("host action previews and confirmation", () => {
  function scripted(personalQuery: PersonalQuery): SemanticProvider & { calls: SemanticRequest[] } {
    const calls: SemanticRequest[] = [];
    return {
      id: "host-action-scripted",
      calls,
      async run(call: SemanticProviderCall) {
        calls.push(call.request);
        return { output: understanding({ personalQuery }), model: "scripted" };
      },
    };
  }

  test("planMessage returns the link preview without saving or starting anything", async () => {
    const { task } = reportTask("previous report", batchBody);
    const provider = scripted(query({ hostAction: { kind: "collect" } }));
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
    const tasksBefore = db().tasks().length;
    const rowsBefore = db().threadFor([task.id], 50).length;
    const approved = await planMessage("collect the links from the previous report", { context: task.id, parallel: opts.parallel }, actor);
    expect(approved.action).toBe("answer");
    expect(approved.answerReply).toContain("10.1234/one");
    expect(approved.answerReply).toContain("10.1234/two");
    expect(approved.answerReply).toContain("Pending confirmation");
    expect((approved as HostActionAnswerPlan).hostActionPreview?.action.kind).toBe("collect");
    expect(db().savedSources()).toHaveLength(0);
    expect(db().tasks()).toHaveLength(tasksBefore);
    expect(db().threadFor([task.id], 50)).toHaveLength(rowsBefore);
    expect(provider.calls).toHaveLength(1);
  });

  test("collect preview is read-only and the exact token is required to write once", () => {
    const { task, row } = reportTask("previous report", batchBody);
    const context: HostActionContext = { answerTaskId: task.id, language: "zh" };
    const preview = previewHostAction(query({ hostAction: { kind: "collect" } }), context, opts, actor)!;
    expect(preview).toBeDefined();
    expect(preview.text).toContain("10.1234/one");
    expect(preview.text).toContain("10.1234/two");
    expect(preview.text).toContain(`/confirm ${preview.token}`);
    expect(db().savedSources()).toHaveLength(0);

    // A token from a preview that was never delivered is not registered.
    const wrong = confirmHostAction("0".repeat(32), opts, actor);
    expect(wrong.task).toBeUndefined();
    expect(db().savedSources()).toHaveLength(0);

    const bound = { ...opts, context: task.id };
    expect(registerHostActionPreview(preview, bound, actor)).toBeTrue();

    const foreign = confirmHostAction(preview.token, bound, { ...actor, device: "another-channel" });
    expect(foreign.task).toBeUndefined();
    expect(db().savedSources()).toHaveLength(0);

    // The client cannot substitute an action; only the token is accepted.
    const changed = confirmHostAction(preview.token.slice(0, -1) + (preview.token.endsWith("0") ? "1" : "0"), bound, actor);
    expect(changed.task).toBeUndefined();
    expect(db().savedSources()).toHaveLength(0);

    const saved = confirmHostAction(preview.token, bound, actor);
    expect(saved.text).toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
    expect(db().savedSources().every((source) => source.taskId === task.id)).toBeTrue();
    expect(db().savedSources().every((source) => source.doi?.startsWith("10.1234/"))).toBeTrue();
    expect(row.id).toBeGreaterThan(0);
    expect(saved.confirmed).toBeTrue();
    expect(saved.context).toBe(task.id);

    const repeated = confirmHostAction(preview.token, bound, actor);
    expect(repeated.task).toBeUndefined();
    expect(repeated.confirmed).toBeFalse();
    expect(db().savedSources()).toHaveLength(2);
  });

  test("personalAnswerPlan never executes a host action directly", async () => {
    const { task } = reportTask("previous report", batchBody);
    const pending = plan({
      answerTaskId: task.id,
      ownerTaskId: task.id,
      understanding: understanding({ personalQuery: query({ hostAction: { kind: "collect" } }) }),
    });
    const result = await personalAnswerPlan(pending, { parallel: opts.parallel }, actor);
    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("Pending confirmation");
    expect(result.hostActionPreview?.action.kind).toBe("collect");
    expect(db().savedSources()).toHaveLength(0);
  });

  test("select and expand bind to the visible snapshot, preview without a task, then dispatch once", () => {
    article("Cell 教育成就与遗传", "研究分析了超罕见遗传变异与教育成就的关联。");
    article("Cell 脑图谱研究", "研究绘制了多个脑区的高精度分子图谱。");
    const shown = hostAction({ kind: "show", subject: "Cell" }, opts, actor);
    expect(shown.snapshot).toBeTruthy();
    const tasksBefore = db().tasks().length;
    const selectQuery = query({ scope: "previous", hostAction: { kind: "select", ordinal: 1 } });
    const selectPreview = previewHostAction(selectQuery, { answerTaskId: null, previousPersonalViews: [shown.snapshot!], language: "en" }, opts, actor)!;
    expect(selectPreview.action).toMatchObject({ kind: "select", ordinal: 1 });
    expect(selectPreview.text).toContain("Cell");
    expect(db().tasks()).toHaveLength(tasksBefore);
    expect(registerHostActionPreview(selectPreview, opts, actor)).toBeTrue();
    const chosen = confirmHostAction(selectPreview.token, opts, actor);
    expect(chosen.task).toBeDefined();
    expect(chosen.task!.meta.continuityBrief).toContain("Cell");

    article("Adobe Illustrator 的基础操作", "关注公众号获取更多教程。用快捷键 Ctrl+T 打开字符面板，将水平和垂直缩放恢复到100%。");
    article("Adobe Illustrator 绘图技巧", "扫码加入交流群。双击魔棒工具设置容差，可以批量选中同色对象。");
    const points = hostAction({ kind: "points", subject: "Adobe illustrator" }, opts, actor);
    expect(points.snapshot).toBeTruthy();
    const expandQuery = query({ scope: "previous", hostAction: { kind: "expand" } });
    const expandPreview = previewHostAction(expandQuery, { answerTaskId: null, previousPersonalViews: [points.snapshot!], language: "en" }, opts, actor)!;
    expect(expandPreview.action.kind).toBe("expand");
    expect(expandPreview.text).toContain("Ctrl+T");
    expect(expandPreview.text).toContain("魔棒");
    expect(registerHostActionPreview(expandPreview, opts, actor)).toBeTrue();
    const expanded = confirmHostAction(expandPreview.token, opts, actor);
    expect(expanded.task).toBeDefined();
    expect(expanded.task!.meta.continuityBrief).toContain("Ctrl+T");
    expect(expanded.task!.meta.memorySources).toContain("#");
  });

  test("a stale or foreign visible candidate yields no preview", () => {
    reportTask("previous report", batchBody);
    expect(previewHostAction(query({ hostAction: { kind: "collect" } }), { answerTaskId: "missing", language: "en" }, opts, actor)).toBeNull();
    expect(previewHostAction(query({ hostAction: { kind: "collect" } }), { answerTaskId: null, language: "en" }, opts, actor)).toBeNull();
    expect(previewHostAction(query({ hostAction: { kind: "collect" } }), { answerTaskId: null, language: "en" }, opts, { ...actor, scope: "notify" })).toBeNull();
  });
});

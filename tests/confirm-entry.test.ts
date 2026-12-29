import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { SemanticProvider, SemanticProviderCall, SemanticUnderstanding } from "../src/semantics/types";
import type { HostActionAnswerPlan } from "../src/answer/personal-plan";

// Every runtime path in this file is synthetic and process-local. The home and memory directory are
// fresh temporary directories, and the database is an in-memory Store.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-confirm-entry-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-confirm-entry-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const { Store, db, useStore } = await import("../src/store");
const { createTask } = await import("../src/engine/create");
const { hostSay } = await import("../src/engine/host");
const { intakeMessage, planMessage } = await import("../src/engine/intake");
const {
  HOST_ACTION_CONFIRM_TTL_MS,
  HOST_ACTION_PREVIEW_LIMIT,
  confirmHostAction,
  hostAction,
  previewHostAction,
  registerHostActionPreview,
} = await import("../src/answer/host-actions");
const { saveSource } = await import("../src/library");
const { seedTemplates } = await import("../src/templates");
const { ensureMemory } = await import("../src/wake/memory");
const { pauseReading, routeReading } = await import("../src/reading-flow");
const { SemanticService } = await import("../src/semantics/service");
const { setSemanticServiceForTest } = await import("../src/semantics");
const { semanticTestService } = await import("./semantic-stub");

const actor = { scope: "full" as const, device: "confirm-entry-test" };
const parallel = "confirm-entry";
const batchBody = "- [文章一](https://doi.org/10.1234/one)\n- [文章二](https://doi.org/10.1234/two)";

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

function scripted(personalQuery: PersonalQuery): SemanticProvider & { calls: SemanticProviderCall[] } {
  const calls: SemanticProviderCall[] = [];
  return {
    id: "confirm-entry-scripted",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call);
      return { output: understanding({ personalQuery }), model: "scripted" };
    },
  };
}

function reportTask(title: string, body: string) {
  const task = createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel } });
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
      parallel,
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

function tokenOf(text: string): string {
  const match = /\/confirm\s+([a-f0-9]{32})\b/i.exec(text);
  expect(match?.[1]).toBeTruthy();
  return match![1]!.toLowerCase();
}

async function collectPreview(context: string): Promise<{ token: string; calls: SemanticProviderCall[] }> {
  const provider = scripted(query({ hostAction: { kind: "collect" } }));
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
  const result = await intakeMessage("collect the links from the previous report", { context, parallel }, actor);
  expect(result.answer).toBeDefined();
  expect(result.answer!.text).toContain("Pending confirmation");
  expect(db().savedSources()).toHaveLength(0);
  return { token: tokenOf(result.answer!.text), calls: provider.calls };
}

describe("explicit host-action confirmation entry", () => {
  test("actual intake delivers the preview and /confirm executes it once without a model", async () => {
    const { task } = reportTask("previous report", batchBody);
    const { token, calls } = await collectPreview(task.id);
    expect(calls).toHaveLength(1);

    const confirmed = await intakeMessage(`/confirm ${token}`, { context: task.id, parallel }, actor);
    expect(confirmed.answer).toBeDefined();
    expect(confirmed.answer!.text).toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
    expect(db().savedSources().every((source) => source.taskId === task.id)).toBeTrue();
    expect(db().savedSources().every((source) => source.doi?.startsWith("10.1234/"))).toBeTrue();
    // The explicit command never asks the model again.
    expect(calls).toHaveLength(1);

    const repeated = await intakeMessage(`/confirm ${token}`, { context: task.id, parallel }, actor);
    expect(repeated.answer!.text).not.toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
    expect(calls).toHaveLength(1);

    const usage = await intakeMessage("/confirm", { context: task.id, parallel }, actor);
    expect(usage.answer!.text).toContain("/confirm <");
    expect(db().savedSources()).toHaveLength(2);
    expect(calls).toHaveLength(1);
  });

  test("actual intake select binds to the visible snapshot and dispatches once", async () => {
    const first = article("Cell 教育成就与遗传", "研究分析了超罕见遗传变异与教育成就的关联。");
    article("Cell 脑图谱研究", "研究绘制了多个脑区的高精度分子图谱。");
    const shown = hostAction({ kind: "show", subject: "Cell" }, { context: first.id, parallel }, actor).snapshot!;
    expect(shown).toBeTruthy();
    const provider = scripted(query({ scope: "previous", hostAction: { kind: "select", ordinal: 1 } }));
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
    const prepared = await intakeMessage("open the first result", { context: first.id, parallel }, actor);
    expect(prepared.answer!.text).toContain("Pending confirmation");
    const token = tokenOf(prepared.answer!.text);

    const before = db().tasks().length;
    const confirmed = await intakeMessage(`/confirm ${token}`, { context: first.id, parallel }, actor);
    expect(confirmed.task).toBeDefined();
    expect(confirmed.task!.meta.continuityBrief).toContain("Cell");
    expect(db().tasks()).toHaveLength(before + 1);

    const repeated = await intakeMessage(`/confirm ${token}`, { context: first.id, parallel }, actor);
    expect(repeated.task).toBeUndefined();
    expect(db().tasks()).toHaveLength(before + 1);
    expect(provider.calls).toHaveLength(1);
  });

  test("planMessage and a bare preview do not register a token; only delivered intake does", async () => {
    const { task } = reportTask("previous report", batchBody);
    const provider = scripted(query({ hostAction: { kind: "collect" } }));
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
    const prepared = await planMessage("collect the links from the previous report", { context: task.id, parallel }, actor);
    const preview = (prepared as HostActionAnswerPlan).hostActionPreview!;
    expect(preview).toBeDefined();
    const plannedToken = tokenOf(preview.text);

    const denied = await intakeMessage(`/confirm ${plannedToken}`, { context: task.id, parallel }, actor);
    expect(denied.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);

    const bare = previewHostAction(
      query({ hostAction: { kind: "collect" } }),
      { answerTaskId: task.id, language: "en" },
      { context: task.id, parallel },
      actor,
    )!;
    const bareDenied = await intakeMessage(`/confirm ${bare.token}`, { context: task.id, parallel }, actor);
    expect(bareDenied.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);

    // The registry seam itself only opens after explicit registration, which production calls after intake.
    expect(registerHostActionPreview(bare, { context: task.id, parallel }, actor)).toBeTrue();
    const accepted = await intakeMessage(`/confirm ${bare.token}`, { context: task.id, parallel }, actor);
    expect(accepted.answer!.text).toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
  });

  test("cross-scope, cross-device, cross-parallel and cross-context confirmations are refused", async () => {
    const { task } = reportTask("previous report", batchBody);
    const other = reportTask("another report", batchBody).task;
    let preview = await collectPreview(task.id);

    const wrongScope = await intakeMessage(`/confirm ${preview.token}`, { context: task.id, parallel }, { ...actor, scope: "standard" });
    expect(wrongScope.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);
    const wrongDevice = await intakeMessage(`/confirm ${preview.token}`, { context: task.id, parallel }, { ...actor, device: "another-device" });
    expect(wrongDevice.answer!.text).toContain("失效");
    const wrongParallel = await intakeMessage(`/confirm ${preview.token}`, { context: task.id, parallel: "different-parallel" }, actor);
    expect(wrongParallel.answer!.text).toContain("失效");
    const wrongContext = await intakeMessage(`/confirm ${preview.token}`, { context: other.id, parallel }, actor);
    expect(wrongContext.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);

    // A refused attempt does not burn the original person's token.
    const accepted = await intakeMessage(`/confirm ${preview.token}`, { context: task.id, parallel }, actor);
    expect(accepted.answer!.text).toContain("2 条");
    expect(db().savedSources()).toHaveLength(2);
    for (const source of db().savedSources()) db().deleteSavedSource(source.id);
    db().db.exec("DELETE FROM answer_action");

    preview = await collectPreview(task.id);
    const notify = await intakeMessage(`/confirm ${preview.token}`, { context: task.id, parallel }, { ...actor, scope: "notify" });
    expect(notify.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);

    const acceptedAgain = await intakeMessage(`/confirm ${preview.token}`, { context: task.id, parallel }, actor);
    expect(acceptedAgain.answer!.text).toContain("2 条");
  });

  test("expired, tampered and changed visible data are refused", async () => {
    const { task } = reportTask("previous report", batchBody);
    const expired = await collectPreview(task.id);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + HOST_ACTION_CONFIRM_TTL_MS + 1;
      const stale = await intakeMessage(`/confirm ${expired.token}`, { context: task.id, parallel }, actor);
      expect(stale.answer!.text).toContain("失效");
      expect(db().savedSources()).toHaveLength(0);
    } finally {
      Date.now = realNow;
    }

    const tampered = await collectPreview(task.id);
    const badToken = tampered.token.slice(0, -1) + (tampered.token.endsWith("0") ? "1" : "0");
    const refused = await intakeMessage(`/confirm ${badToken}`, { context: task.id, parallel }, actor);
    expect(refused.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);

    const changed = await collectPreview(task.id);
    db().db.query("UPDATE thread SET text = ? WHERE author = 'host' AND kind = 'report'").run("- [changed](https://doi.org/10.9999/changed)");
    const changedResult = await intakeMessage(`/confirm ${changed.token}`, { context: task.id, parallel }, actor);
    expect(changedResult.answer!.text).toContain("失效");
    expect(db().savedSources()).toHaveLength(0);
  });

  test("a changed source invalidates a select preview and a one-use token cannot dispatch twice", () => {
    const first = article("Cell 教育成就与遗传", "研究分析了超罕见遗传变异与教育成就的关联。");
    article("Cell 脑图谱研究", "研究绘制了多个脑区的高精度分子图谱。");
    const shown = hostAction({ kind: "show", subject: "Cell" }, { context: first.id, parallel }, actor).snapshot!;
    expect(shown).toBeTruthy();
    const preview = previewHostAction(
      query({ scope: "previous", hostAction: { kind: "select", ordinal: 1 } }),
      { answerTaskId: null, previousPersonalViews: [shown], language: "en" },
      { context: first.id, parallel },
      actor,
    )!;
    expect(registerHostActionPreview(preview, { context: first.id, parallel }, actor)).toBeTrue();
    db().deleteSavedSource(db().savedSource(first.meta.articleSourceId!)!.id);
    const refused = confirmHostAction(preview.token, { context: first.id, parallel }, actor);
    expect(refused.task).toBeUndefined();
    expect(refused.confirmed).toBeFalse();
    expect(db().tasks().some((task) => task.goal.includes("扩展回答"))).toBeFalse();
  });

  test("the server-held registry is bounded", () => {
    const { task } = reportTask("previous report", batchBody);
    const context = { context: task.id, parallel };
    const tokens: string[] = [];
    for (let index = 0; index < HOST_ACTION_PREVIEW_LIMIT + 1; index += 1) {
      const preview = previewHostAction(
        query({ hostAction: { kind: "collect" } }),
        { answerTaskId: task.id, language: "en" },
        context,
        actor,
      )!;
      expect(registerHostActionPreview(preview, context, actor)).toBeTrue();
      tokens.push(preview.token);
    }
    const evicted = confirmHostAction(tokens[0]!, context, actor);
    expect(evicted.confirmed).toBeFalse();
    expect(db().savedSources()).toHaveLength(0);
    const newest = confirmHostAction(tokens.at(-1)!, context, actor);
    expect(newest.confirmed).toBeTrue();
    expect(db().savedSources()).toHaveLength(2);
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { articleUnderstandingContract, persistArticleUnderstanding } from "../src/article-understanding";
import { makeArticleEvidence } from "../src/article-store";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { harnesses, loadHarnesses, setHarnesses } from "../src/harness/registry";
import { saveSource } from "../src/library";
import { db, newId, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * A reading's structured JSON is the deliverable. These tests script the harness end to end:
 * one passing reading, one bounded repair, a rejected repair and the unchanged generic verdict path.
 * No network, no user library and no OCR: the saved source is synthetic.
 */

const actor = { device: "test", scope: "full" as const };
let home: string;
let previousHome: string | undefined;
let previousMemory: string | undefined;
let restoreHarness: (() => void) | null = null;

beforeAll(async () => {
  await loadHarnesses();
});

afterAll(() => {
  if (restoreHarness) restoreHarness();
});

beforeEach(() => {
  previousHome = process.env.VICBOT_HOME;
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-article-repair-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (restoreHarness) restoreHarness();
  restoreHarness = null;
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(home, { recursive: true, force: true });
});

interface ScriptedRun {
  prompts: string[];
  restore: () => void;
}

/** Every installed harness answers from the same queue, so the test follows the engine's calls. */
function script(outputs: string[], onSpawn?: (index: number) => void): ScriptedRun {
  const saved = harnesses();
  const prompts: string[] = [];
  setHarnesses(saved.map((installed) => ({
    ...installed,
    adapter: {
      ...installed.adapter,
      spawn(spec) {
        const index = prompts.length;
        prompts.push(spec.prompt);
        onSpawn?.(index);
        const text = outputs[index] ?? "";
        return {
          events: (async function* () {
            if (text) yield { kind: "text" as const, text };
            yield { kind: "exit" as const, code: 0 };
          })(),
          kill() {},
          sessionId: () => null,
        };
      },
    },
  })));
  const restore = () => setHarnesses(saved);
  restoreHarness = restore;
  return { prompts, restore };
}

function readingFixture(
  language: "zh" | "en" = "zh",
  phase: "analysis" | "question" = "question",
  key = "default",
): { task: Task; sourceId: string; evidenceIds: string[] } {
  const url = `https://mp.weixin.qq.com/s/article-repair-${key}`;
  const source = saveSource({
    url,
    articleUrl: url,
    title: "修复测试文章",
    articleEvidence: makeArticleEvidence([{ section: "body", text: "文章明确记载：样本量为 12，研究持续 4 周。没有提供对照组信息。" }], url)
      .map((item, index) => ({ ...item, id: `wechat-e${index + 1}` })),
  }).item;
  const requestId = "reading-request-1";
  const task = createTask({
    goal: "阅读并回答追问",
    title: "阅读并回答追问",
    route: "explore",
    effort: "quick",
    shape: "single",
    web: true,
    meta: {
      articleReading: "1",
      articleLanguage: language,
      articleSourceId: source.id,
      articleUnderstanding: source.id,
      articleRequestId: requestId,
      capabilityRequestId: requestId,
      capability: "article-reading",
      capabilityPrepared: "1",
      articlePrepared: "1",
      readingPhase: phase,
      articleDelivery: "summarize",
      articleRequest: "这篇文章说了什么？",
      contentPrimary: "general",
      actorDevice: actor.device,
      actorScope: actor.scope,
    },
    contract: articleUnderstandingContract(language),
  });
  return { task, sourceId: source.id, evidenceIds: (source.articleEvidence ?? []).map((item) => item.id) };
}

function validReading(evidenceIds: string[], summary: string): string {
  return JSON.stringify({
    contentPrimary: "general",
    summary,
    summaryEvidenceIds: [evidenceIds[0]],
    conclusions: [{ text: "文章给出了样本量和研究时长。", evidenceIds: [evidenceIds[0]] }],
    evidenceIds,
    gaps: ["缺少对照组信息"],
    language: "zh",
  });
}

function invalidReading(evidenceIds: string[]): string {
  return JSON.stringify({
    contentPrimary: "general",
    summary: "FIRST_INVALID_SUMMARY",
    summaryEvidenceIds: ["e_not_saved"],
    evidenceIds,
    gaps: [],
    language: "zh",
  });
}

async function ask(taskId: string, text: string): Promise<void> {
  const note = db().putNote({
    id: newId("n_"),
    taskId,
    text,
    mode: "push",
    status: "queued",
    device: actor.device,
    createdAt: Date.now(),
    readAt: null,
  });
  db().enqueue(taskId, "note", { noteId: note.id, initiator: "person" }, `note:${note.id}`, null);
  await wake(taskId, db().claimInbox(taskId));
}

test("a valid structured reading passes on the first run without a model follow-up", async () => {
  const { task, sourceId, evidenceIds } = readingFixture();
  const runs = script([validReading(evidenceIds, "FIRST_PASS_SUMMARY")]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  expect(runs.prompts[0]).toContain("只返回一个有效的结构化解读 JSON 对象");
  expect(runs.prompts[0]).not.toContain("End your final message with a <verdict>");
  const finished = db().task(task.id)!;
  expect(finished.status).toBe("done");
  expect(finished.result).toContain("FIRST_PASS_SUMMARY");
  expect(db().runs(task.id)).toHaveLength(1);
  expect(db().runs(task.id)[0]).toMatchObject({ purpose: "continue", outcome: "pass" });
  expect(db().savedSource(sourceId)?.articleUnderstanding?.summary).toBe("FIRST_PASS_SUMMARY");
});

test("initial analysis and question prompts require JSON only in a read-only workspace", async () => {
  for (const phase of ["analysis", "question"] as const) {
    const { task, evidenceIds } = readingFixture("zh", phase, `prompt-${phase}`);
    expect(db().claimJob(task.id, "test-reader", 60_000, task.cwd, { readerParentId: "test-parent" })).toBe(true);
    const runs = script([validReading(evidenceIds, `PROMPT_${phase.toUpperCase()}`)]);
    await ask(task.id, "这篇文章说了什么？");

    const prompt = runs.prompts[0]!;
    expect(prompt).toContain("忽略前面任何要求提交 verdict 的说明");
    expect(prompt).toContain("只返回一个有效的结构化解读 JSON 对象");
    expect(prompt).not.toContain("This read-only job shares a workspace");
    expect(prompt).not.toContain("End your final message with a <verdict>");
    expect(db().task(task.id)?.status).toBe("done");
    runs.restore();
  }
});

test("one bounded repair reworks the evidence error and delivers the repaired reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture();
  expect(db().claimJob(task.id, "test-reader", 60_000, task.cwd, { readerParentId: "test-parent" })).toBe(true);
  const passTag = '\n<verdict>{"decision":"pass","reason":"looks valid"}</verdict>';
  const runs = script([invalidReading(evidenceIds) + passTag, validReading(evidenceIds, "REPAIRED_SUMMARY")]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  // The repair prompt names the safe failure and the only legitimate ids, and it does not ask for
  // a generic verdict on top of the structured JSON.
  expect(runs.prompts[1]).toContain("结构化解读修复");
  expect(runs.prompts[1]).toContain("引用了未提供的证据编号");
  expect(runs.prompts[1]).toContain(evidenceIds[0]!);
  expect(runs.prompts[1]).toContain("不要猜测、补造或盲填证据编号");
  expect(runs.prompts[1]).toContain("样本量为 12");
  expect(runs.prompts[1]).toContain("只返回一个有效的结构化解读 JSON 对象");
  expect(runs.prompts[1]).not.toContain("This read-only job shares a workspace");
  expect(runs.prompts[1]).not.toContain("Do not redo the work. File the verdict");
  const stoppedErrors = db().events(task.id).flatMap((entry) =>
    entry.event.kind === "error" && /停止|stopped/i.test(entry.event.text) ? [entry.event.text] : []);
  expect(stoppedErrors).toEqual([]);

  const finished = db().task(task.id)!;
  expect(finished.status).toBe("done");
  expect(finished.result).toContain("REPAIRED_SUMMARY");
  expect(finished.result).not.toContain("FIRST_INVALID_SUMMARY");
  expect(db().runs(task.id).map((run) => run.purpose)).toEqual(["continue", "rework"]);
  expect(db().runs(task.id)[1]).toMatchObject({ outcome: "pass" });
  expect(db().runs(task.id)[0]?.attemptId).toBe(db().runs(task.id)[1]?.attemptId);
  expect(db().runs(task.id)[1]?.final).toContain("REPAIRED_SUMMARY");
  expect(db().savedSource(sourceId)?.articleUnderstanding?.summary).toBe("REPAIRED_SUMMARY");
});

test("a failed repair is rejected with a safe, localized reason while diagnostics stay internal", async () => {
  const { task, sourceId, evidenceIds } = readingFixture();
  const passTag = '\n<verdict>{"decision":"pass","reason":"looks valid"}</verdict>';
  const runs = script([invalidReading(evidenceIds), invalidReading(evidenceIds) + passTag]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  expect(db().runs(task.id).map((run) => run.purpose)).toEqual(["continue", "rework"]);
  const finished = db().task(task.id)!;
  expect(finished.status).toBe("failed");
  expect(finished.statusReason).toContain("结构化解读");
  expect(finished.statusReason).toContain("已停止");
  expect(finished.statusReason).not.toContain("e_not_saved");
  expect(finished.statusReason).not.toContain("summaryEvidenceIds");
  expect(finished.statusReason).not.toContain("FIRST_INVALID_SUMMARY");
  expect(finished.result ?? "").not.toContain("FIRST_INVALID_SUMMARY");
  expect(db().savedSource(sourceId)?.articleUnderstanding?.status).toBe("unavailable");

  const report = db().thread().find((row) => row.taskId === task.id && row.author === "host" && row.kind === "report");
  expect(report?.text).toContain("未完成");
  expect(report?.text).toContain(finished.statusReason!);
  expect(report?.text).not.toContain("summaryEvidenceIds");

  const diagnostics = db().ledgerRows(task.id).filter((row) => row.action === "article.reading.evidence-failed");
  expect(diagnostics.some((row) => JSON.stringify(row.detail).includes("unknown evidence id"))).toBe(true);
  const errors = db().events(task.id).flatMap((entry) => entry.event.kind === "error" ? [entry.event] : []);
  expect(errors.every((event) => !event.text.includes("summaryEvidenceIds"))).toBe(true);
});

test("an explicit fail verdict on an invalid reading is not repaired into success", async () => {
  const { task, evidenceIds } = readingFixture("zh", "question", "fail-verdict");
  const failTag = '\n<verdict>{"decision":"fail","reason":"the evidence does not support a reading"}</verdict>';
  const runs = script([invalidReading(evidenceIds) + failTag, validReading(evidenceIds, "SHOULD_NOT_RUN")]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  expect(db().runs(task.id)).toHaveLength(1);
  expect(db().task(task.id)?.status).toBe("failed");
  expect(db().task(task.id)?.result ?? "").not.toContain("SHOULD_NOT_RUN");
});

test("an explicit human verdict on an invalid reading parks instead of repairing", async () => {
  const { task, evidenceIds } = readingFixture("zh", "question", "human-verdict");
  const humanTag = '\n<verdict>{"decision":"human","reason":"needs a person","ask":"Please review"}</verdict>';
  const runs = script([invalidReading(evidenceIds) + humanTag, validReading(evidenceIds, "SHOULD_NOT_RUN")]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  expect(db().runs(task.id)).toHaveLength(1);
  expect(db().task(task.id)?.status).toBe("waiting_input");
  expect(db().task(task.id)?.result ?? "").not.toContain("SHOULD_NOT_RUN");
});

test("an English reading failure is reported in English without internal detail", async () => {
  const { task, evidenceIds } = readingFixture("en");
  script([invalidReading(evidenceIds), invalidReading(evidenceIds)]);
  await ask(task.id, "What does this article say?");

  const finished = db().task(task.id)!;
  expect(finished.status).toBe("failed");
  expect(finished.statusReason).toContain("structured reading");
  expect(finished.statusReason).toContain("stopped");
  expect(finished.statusReason).not.toContain("summaryEvidenceIds");
  const report = db().thread().find((row) => row.taskId === task.id && row.author === "host" && row.kind === "report");
  expect(report?.text).toContain("Not finished");
  expect(report?.text).toContain(finished.statusReason!);
});

test("a failed follow-up does not erase an earlier usable reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture();
  persistArticleUnderstanding(sourceId, validReading(evidenceIds, "PRIOR_SUMMARY"), "zh");
  script([invalidReading(evidenceIds), invalidReading(evidenceIds)]);
  await ask(task.id, "这篇文章说了什么？");

  expect(db().task(task.id)?.status).toBe("failed");
  expect(db().savedSource(sourceId)?.articleUnderstanding?.summary).toBe("PRIOR_SUMMARY");
});

test("a replaced reading request is not repaired or delivered", async () => {
  const { task, evidenceIds } = readingFixture();
  const runs = script([invalidReading(evidenceIds)], (index) => {
    if (index !== 0) return;
    const current = db().task(task.id)!;
    db().patchTask(task.id, { meta: { ...current.meta, articleRequestId: "reading-request-2", capabilityRequestId: "reading-request-2" } });
  });
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  const runsAfter = db().runs(task.id);
  expect(runsAfter).toHaveLength(1);
  expect(runsAfter[0]?.outcome).toBe("replaced");
  expect(db().task(task.id)?.status).not.toBe("done");
  expect(db().task(task.id)?.result).toBeNull();
});

test("a replacement during the repair run discards the repaired reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("zh", "question", "repair-replace");
  const runs = script([invalidReading(evidenceIds), validReading(evidenceIds, "STALE_REPAIR")], (index) => {
    if (index !== 1) return;
    const current = db().task(task.id)!;
    db().patchTask(task.id, {
      meta: { ...current.meta, articleRequestId: "reading-request-2", capabilityRequestId: "reading-request-2" },
    });
  });
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  expect(db().task(task.id)?.status).not.toBe("done");
  expect(db().task(task.id)?.result).toBeNull();
  expect(db().savedSource(sourceId)?.articleUnderstanding).toBeUndefined();
  expect(db().runs(task.id).at(-1)?.outcome).toBe("replaced");
});

test("a cancellation during the repair run discards the repaired reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("zh", "question", "repair-cancel");
  const runs = script([invalidReading(evidenceIds), validReading(evidenceIds, "STALE_CANCEL")], (index) => {
    if (index !== 1) return;
    const cancelled = db().transition(task.id, ["working"], "cancelled", {}, "test cancel");
    if (!cancelled) throw new Error("the repair run was not working when the cancellation arrived");
  });
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  expect(db().task(task.id)?.status).toBe("cancelled");
  expect(db().task(task.id)?.result).toBeNull();
  expect(db().savedSource(sourceId)?.articleUnderstanding).toBeUndefined();
  expect(db().runs(task.id).at(-1)?.outcome).toBe("cancelled");
});

test("a missing structured output is rejected without a repair call", async () => {
  const { task } = readingFixture();
  const runs = script([""]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  expect(db().runs(task.id)).toHaveLength(1);
  expect(db().task(task.id)?.status).toBe("failed");
  expect(db().task(task.id)?.statusReason).toContain("没有返回结构化解读");
});

test("an ordinary task keeps the generic verdict follow-up", async () => {
  const task = createTask({ goal: "Answer a normal question", route: "explore", effort: "quick", shape: "single" });
  db().enqueue(task.id, "start", { initiator: "person" });
  const runs = script([
    "A plain answer.",
    '<verdict>{"decision":"pass","reason":"answered"}</verdict>',
  ]);
  await wake(task.id, db().claimInbox(task.id));

  expect(runs.prompts).toHaveLength(2);
  expect(runs.prompts[1]).toContain("Do not redo the work. File the verdict");
  expect(db().runs(task.id).map((run) => run.purpose)).toEqual(["work", "verdict"]);
  expect(db().task(task.id)?.status).toBe("done");
  expect(db().task(task.id)?.result).toBe("A plain answer.");
});

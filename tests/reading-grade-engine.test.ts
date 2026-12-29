import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as articleUnderstanding from "../src/article-understanding";
import { articleUnderstandingContract, persistArticleUnderstanding } from "../src/article-understanding";
import { makeArticleEvidence } from "../src/article-store";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { harnesses, loadHarnesses, setHarnesses } from "../src/harness/registry";
import { saveSource } from "../src/library";
import { db, newId, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { ArticleUnderstanding, Task } from "../src/types";

/**
 * The reading engine's contract with field-level grading: a usable core is delivered on the first
 * call even when optional entity/author fields are invalid; an unusable core gets exactly one
 * targeted repair, which may fall back to a validated summary-only reading; and no repair behaviour
 * may weaken evidence coverage, source identity, cancellation, replacement or explicit verdicts.
 * The harness is scripted end to end, with a synthetic saved source and no network or OCR.
 */

const actor = { device: "test", scope: "full" as const };
const hasGrading = typeof (articleUnderstanding as unknown as { gradeArticleUnderstanding?: unknown }).gradeArticleUnderstanding === "function";
/** These cases exercise the grader another worker lands in `article-understanding.ts`. */
const gradedTest = hasGrading ? test : test.skip;
type GradedUnderstanding = ArticleUnderstanding & { deliveryLevel?: string; omittedFields?: string[] };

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
  home = mkdtempSync(join(tmpdir(), "vicbot-reading-grade-engine-"));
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

function readingFixture(key: string, language: "zh" | "en" = "zh"): { task: Task; sourceId: string; evidenceIds: string[] } {
  const url = `https://mp.weixin.qq.com/s/reading-grade-engine-${key}`;
  const source = saveSource({
    url,
    articleUrl: url,
    title: "分级解读测试文章",
    articleEvidence: makeArticleEvidence([
      { section: "body", text: "文章明确记载：样本量为 12，研究持续 4 周，未提供对照组信息。" },
      { section: "paper", text: "研究采用随机分组，并记录主要终点，随访持续到研究结束。" },
      { section: "paper", text: "作者指出样本量较小，结论需要谨慎解释，未来研究应扩大样本。" },
    ], url).map((item, index) => ({ ...item, id: `e${index + 1}` })),
  }).item;
  const requestId = `reading-grade-request-${key}`;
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
      readingPhase: "question",
      articleDelivery: "summarize",
      articleRequest: language === "zh" ? "这篇文章说了什么？" : "What does this article say?",
      contentPrimary: "general",
      actorDevice: actor.device,
      actorScope: actor.scope,
    },
    contract: articleUnderstandingContract(language),
  });
  return { task, sourceId: source.id, evidenceIds: (source.articleEvidence ?? []).map((item) => item.id) };
}

function completeReading(ids: string[], summary: string): string {
  return JSON.stringify({
    contentPrimary: "general",
    summary,
    summaryEvidenceIds: [ids[0]],
    conclusions: [{ text: "研究持续 4 周。", evidenceIds: [ids[0]] }],
    methods: [{ text: "研究采用随机分组。", evidenceIds: [ids[1]] }],
    findings: [{ text: "研究记录了主要终点。", evidenceIds: [ids[1]] }],
    evidenceIds: ids,
    gaps: [],
    language: "zh",
  });
}

/** A usable core with an invalid optional entity and invalid author metadata. */
function partialWithInvalidOptional(ids: string[]): string {
  return JSON.stringify({
    contentPrimary: "general",
    summary: "OPTIONAL_CORE_SUMMARY：研究持续 4 周。",
    summaryEvidenceIds: [ids[0]],
    findings: [{ text: "研究记录了主要终点。", evidenceIds: [ids[1]] }],
    entities: [{ name: "某研究团队", kind: "organization", evidenceIds: [] }],
    firstAuthor: "某某",
    correspondingAuthors: ["某某"],
    firstAffiliation: "某大学",
    evidenceIds: ids,
    gaps: ["作者与单位未能核实"],
    language: "zh",
  });
}

/** Only an invalid summary: after grading there is no substantive core. */
function unusableCoreReading(ids: string[]): string {
  return JSON.stringify({
    contentPrimary: "general",
    summary: "UNSUPPORTED_SUMMARY",
    summaryEvidenceIds: ["e_not_saved"],
    evidenceIds: ids,
    gaps: [],
    language: "zh",
  });
}

function summaryOnlyReading(ids: string[], summary: string): string {
  return JSON.stringify({
    contentPrimary: "general",
    summary,
    summaryEvidenceIds: [ids[0]],
    evidenceIds: ids,
    gaps: ["研究方法与完整结果未核实"],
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

test("a valid complete reading is delivered on the first call and labels its delivery level", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("complete");
  const runs = script([completeReading(evidenceIds, "COMPLETE_SUMMARY：研究持续 4 周。")]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  const finished = db().task(task.id)!;
  expect(finished.status).toBe("done");
  expect(finished.result).toContain("COMPLETE_SUMMARY");
  expect(db().runs(task.id)).toHaveLength(1);
  const saved = db().savedSource(sourceId)?.articleUnderstanding as GradedUnderstanding | undefined;
  expect(saved?.summary).toBe("COMPLETE_SUMMARY：研究持续 4 周。");
  if (hasGrading) expect(finished.meta.readingDeliveryLevel).toBe("complete");
});

gradedTest("an invalid optional entity or author never costs a usable core a second call", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("optional");
  const runs = script([partialWithInvalidOptional(evidenceIds)]);
  await ask(task.id, "这篇文章说了什么？");

  // The first answer is usable: repairing an optional field would ask the model to redo work the
  // engine can simply drop, and would consume a second call for no user benefit.
  expect(runs.prompts).toHaveLength(1);
  const finished = db().task(task.id)!;
  expect(finished.status).toBe("done");
  expect(finished.result).toContain("OPTIONAL_CORE_SUMMARY");
  expect(finished.result).not.toContain("某研究团队");
  expect(db().runs(task.id).map((run) => run.purpose)).toEqual(["continue"]);
  expect(db().runs(task.id)[0]?.outcome).toBe("pass");

  const saved = db().savedSource(sourceId)?.articleUnderstanding as GradedUnderstanding | undefined;
  expect(saved?.summary).toContain("OPTIONAL_CORE_SUMMARY");
  expect(saved?.entities).toEqual([]);
  expect(saved?.firstAuthor).toBeNull();
  expect(saved?.gaps).toContain("作者与单位未能核实");
  expect(finished.meta.readingDeliveryLevel).toBe("partial");
  const omitted = JSON.parse(finished.meta.readingOmittedFields ?? "[]") as string[];
  expect(omitted).toContain("entities");
  expect(omitted).toContain("firstAuthor");
  expect(omitted).toContain("authorEvidenceIds");
});

gradedTest("an unusable core gets one repair and a validated summary-only fallback", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("summary-only");
  const runs = script([
    unusableCoreReading(evidenceIds),
    summaryOnlyReading(evidenceIds, "LIMITED_SUMMARY：仅能确认研究持续 4 周。"),
  ]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  expect(runs.prompts[1]).toContain("结构化解读修复");
  // The repair explicitly permits a smaller, supported answer instead of demanding invented detail.
  expect(runs.prompts[1]).toContain("返回一个只包含有证据支持内容的最小 JSON");
  expect(runs.prompts[1]).toContain("不要为了补全覆盖");
  expect(runs.prompts[1]).toContain(evidenceIds[0]!);

  const finished = db().task(task.id)!;
  expect(finished.status).toBe("done");
  expect(finished.result).toContain("LIMITED_SUMMARY");
  expect(finished.result).not.toContain("UNSUPPORTED_SUMMARY");
  expect(db().runs(task.id).map((run) => run.purpose)).toEqual(["continue", "rework"]);
  expect(db().runs(task.id)[1]?.outcome).toBe("pass");

  const saved = db().savedSource(sourceId)?.articleUnderstanding as GradedUnderstanding | undefined;
  expect(saved?.summary).toContain("LIMITED_SUMMARY");
  expect(saved?.findings).toEqual([]);
  expect(saved?.gaps).toContain("研究方法与完整结果未核实");
  expect(finished.meta.readingDeliveryLevel).toBe("summary_only");
});

gradedTest("a foreign evidence id in the repair is never accepted as a limited reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("foreign-repair");
  const foreign = JSON.stringify({
    contentPrimary: "general",
    summary: "FOREIGN_REPAIR_SUMMARY",
    summaryEvidenceIds: ["e_foreign"],
    evidenceIds,
    gaps: ["研究结果未核实"],
    language: "zh",
  });
  const runs = script([unusableCoreReading(evidenceIds), foreign]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  const finished = db().task(task.id)!;
  expect(finished.status).toBe("failed");
  expect(finished.result ?? "").not.toContain("FOREIGN_REPAIR_SUMMARY");
  expect(db().savedSource(sourceId)?.articleUnderstanding?.status).toBe("unavailable");
  expect(finished.meta.articleReadingFailure).toBe("unknown-evidence-id");
});

gradedTest("a repair with no trustworthy core fails with a localized reason and no fake reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("empty-repair");
  const gapsOnly = JSON.stringify({
    contentPrimary: "general",
    summary: null,
    summaryEvidenceIds: [],
    evidenceIds,
    gaps: ["资料未说明研究结果"],
    language: "zh",
  });
  const runs = script([unusableCoreReading(evidenceIds), gapsOnly]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  const finished = db().task(task.id)!;
  expect(finished.status).toBe("failed");
  expect(finished.statusReason).toContain("结构化解读");
  expect(finished.statusReason).toContain("已停止");
  expect(finished.statusReason).toContain("可信摘要");
  expect(finished.statusReason).not.toContain("e_not_saved");
  expect(finished.result ?? "").not.toContain("UNSUPPORTED_SUMMARY");
  expect(db().savedSource(sourceId)?.articleUnderstanding?.status).toBe("unavailable");
  expect(finished.meta.readingDeliveryLevel).toBe("unavailable");
  expect(finished.meta.articleReadingFailure).toBe("empty-reading");

  const report = db().thread().find((row) => row.taskId === task.id && row.author === "host" && row.kind === "report");
  expect(report?.text).toContain("未完成");
  expect(report?.text).toContain(finished.statusReason!);
});

test("an uncited excerpt is not accepted as coverage and gets one repair", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("coverage");
  const incomplete = JSON.stringify({
    contentPrimary: "general",
    summary: "COVERAGE_PARTIAL_SUMMARY",
    summaryEvidenceIds: [evidenceIds[0]],
    evidenceIds: [evidenceIds[0], evidenceIds[1]],
    gaps: ["完整结果未核实"],
    language: "zh",
  });
  const runs = script([
    incomplete,
    summaryOnlyReading(evidenceIds, "COVERAGE_REPAIRED_SUMMARY"),
  ]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  expect(runs.prompts[1]).toContain("没有列出全部已提供的证据编号");
  const finished = db().task(task.id)!;
  expect(finished.status).toBe("done");
  expect(finished.result).toContain("COVERAGE_REPAIRED_SUMMARY");
  expect(finished.result).not.toContain("COVERAGE_PARTIAL_SUMMARY");
  const saved = db().savedSource(sourceId)?.articleUnderstanding as GradedUnderstanding | undefined;
  expect(saved?.summary).toBe("COVERAGE_REPAIRED_SUMMARY");
  expect(saved?.evidenceIds).toEqual(expect.arrayContaining(evidenceIds));
});

test("a failed repair preserves an earlier partial reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("preserve-partial");
  const prior = JSON.stringify({
    contentPrimary: "general",
    summary: "PRIOR_PARTIAL_SUMMARY",
    summaryEvidenceIds: [evidenceIds[0]],
    findings: [{ text: "研究记录了主要终点。", evidenceIds: [evidenceIds[1]] }],
    evidenceIds,
    gaps: ["完整结果未核实"],
    language: "zh",
  });
  persistArticleUnderstanding(sourceId, prior, "zh");
  script([unusableCoreReading(evidenceIds), "not a structured reading JSON object"]);
  await ask(task.id, "这篇文章说了什么？");

  expect(db().task(task.id)?.status).toBe("failed");
  const saved = db().savedSource(sourceId)?.articleUnderstanding;
  expect(saved?.summary).toBe("PRIOR_PARTIAL_SUMMARY");
  expect(saved?.status).toBe("partial");
});

test("explicit fail and human verdicts still outrank a graded reading", async () => {
  for (const decision of ["fail", "human"] as const) {
    const { task, sourceId, evidenceIds } = readingFixture(`verdict-${decision}`);
    const tag = `\n<verdict>{"decision":"${decision}","reason":"person decision","ask":"Please review"}</verdict>`;
    const runs = script([partialWithInvalidOptional(evidenceIds) + tag, completeReading(evidenceIds, "SHOULD_NOT_RUN")]);
    await ask(task.id, "这篇文章说了什么？");

    expect(runs.prompts).toHaveLength(1);
    expect(db().runs(task.id)).toHaveLength(1);
    expect(db().savedSource(sourceId)?.articleUnderstanding).toBeUndefined();
    expect(db().task(task.id)?.result ?? "").not.toContain("SHOULD_NOT_RUN");
    if (decision === "fail") expect(db().task(task.id)?.status).toBe("failed");
    else expect(db().task(task.id)?.status).toBe("waiting_input");
    runs.restore();
  }
});

test("a cancellation during the fallback repair discards the repaired reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("cancel");
  const runs = script([
    unusableCoreReading(evidenceIds),
    summaryOnlyReading(evidenceIds, "STALE_CANCEL_SUMMARY"),
  ], (index) => {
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

test("a replacement during the fallback repair discards the repaired reading", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("replace");
  const runs = script([
    unusableCoreReading(evidenceIds),
    summaryOnlyReading(evidenceIds, "STALE_REPAIR_SUMMARY"),
  ], (index) => {
    if (index !== 1) return;
    const current = db().task(task.id)!;
    db().patchTask(task.id, {
      meta: { ...current.meta, articleRequestId: "reading-grade-request-2", capabilityRequestId: "reading-grade-request-2" },
    });
  });
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(2);
  expect(db().task(task.id)?.status).not.toBe("done");
  expect(db().task(task.id)?.result).toBeNull();
  expect(db().savedSource(sourceId)?.articleUnderstanding).toBeUndefined();
  expect(db().runs(task.id).at(-1)?.outcome).toBe("replaced");
});

test("a changed excerpt under the same source and evidence ids cannot validate an old reading", async () => {
  const fixture = readingFixture("source-edited");
  const runs = script([completeReading(fixture.evidenceIds, "STALE_SUMMARY")], () => {
    const source = db().savedSource(fixture.sourceId)!;
    db().putSavedSource({ ...source, articleEvidence: source.articleEvidence!.map(e => ({ ...e, text: "different text" })) });
  });
  await ask(fixture.task.id, "这篇文章说了什么？");
  expect(runs.prompts).toHaveLength(1);
  const finished = db().task(fixture.task.id)!;
  expect(finished.meta.articleReadingFailure).toBe("source-changed");
  expect(finished.result ?? "").not.toContain("STALE_SUMMARY");
  expect(db().savedSource(fixture.sourceId)?.articleUnderstanding).toBeUndefined();
});

test("a source replaced while the reading runs is never overwritten by the old answer", async () => {
  const fixture = readingFixture("source-replaced");
  const replacement = saveSource({
    url: "https://mp.weixin.qq.com/s/reading-grade-engine-replacement",
    articleUrl: "https://mp.weixin.qq.com/s/reading-grade-engine-replacement",
    title: "替换后的文章",
    articleEvidence: makeArticleEvidence([{ section: "body", text: "替换后的文章提到了完全不同的一组结果，并给出了另一组样本量。" }],
      "https://mp.weixin.qq.com/s/reading-grade-engine-replacement"),
  }).item;
  const runs = script([completeReading(fixture.evidenceIds, "OLD_SOURCE_SUMMARY")], (index) => {
    if (index !== 0) return;
    const current = db().task(fixture.task.id)!;
    db().patchTask(fixture.task.id, {
      meta: { ...current.meta, articleSourceId: replacement.id, articleUnderstanding: replacement.id },
    });
  });
  await ask(fixture.task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  const finished = db().task(fixture.task.id)!;
  expect(finished.status).toBe("failed");
  expect(finished.statusReason).toContain("来源已更换");
  expect(finished.result ?? "").not.toContain("OLD_SOURCE_SUMMARY");
  expect(db().savedSource(replacement.id)?.articleUnderstanding).toBeUndefined();
  expect(db().savedSource(fixture.sourceId)?.articleUnderstanding).toBeUndefined();
  expect(finished.meta.articleReadingFailure).toBe("source-changed");
});

test("a conflicting understanding and source id is rejected before anything is persisted", async () => {
  const { task, sourceId, evidenceIds } = readingFixture("source-conflict");
  const other = saveSource({
    url: "https://mp.weixin.qq.com/s/reading-grade-engine-conflict",
    articleUrl: "https://mp.weixin.qq.com/s/reading-grade-engine-conflict",
    title: "另一篇文章",
    articleEvidence: makeArticleEvidence([{ section: "body", text: "另一篇文章的证据内容是另一组独立研究的样本与结果。" }],
      "https://mp.weixin.qq.com/s/reading-grade-engine-conflict"),
  }).item;
  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, articleSourceId: other.id } });
  const runs = script([completeReading(evidenceIds, "CONFLICT_SUMMARY")]);
  await ask(task.id, "这篇文章说了什么？");

  expect(runs.prompts).toHaveLength(1);
  expect(db().task(task.id)?.status).toBe("failed");
  expect(db().task(task.id)?.result ?? "").not.toContain("CONFLICT_SUMMARY");
  expect(db().savedSource(sourceId)?.articleUnderstanding).toBeUndefined();
  expect(db().savedSource(other.id)?.articleUnderstanding).toBeUndefined();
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

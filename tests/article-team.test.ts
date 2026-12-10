import { beforeEach, expect, test } from "bun:test";
import { articleReadingMeta } from "../src/article-reading";
import { createTask } from "../src/engine/create";
import { team } from "../src/engine/team";
import { saveSource } from "../src/library";
import { intake } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";

const url = "https://mp.weixin.qq.com/s/team-test";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function articleTask(over: Partial<Parameters<typeof createTask>[0]> = {}) {
  return createTask({
    goal: `阅读并记忆「${url}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url, language: "zh", delivery: "read-and-remember", text: url }), actorDevice: "test", actorScope: "full" },
    ...over,
  });
}

test("article boards show four Chinese synthetic stages, progress and verified memory", () => {
  const task = articleTask();
  const source = saveSource({
    url, articleEvidence: [{ id: "e1", section: "结论", text: "结构化证据支持这条结论。", sourceUrl: url }],
    articleUnderstanding: {
      status: "complete", researchQuestion: "问题", researchQuestionEvidenceIds: ["e1"], conclusions: [{ text: "结论", evidenceIds: ["e1"] }],
      methods: [], data: [], findings: [], limitations: [], keywords: [], evidenceIds: ["e1"], gaps: [], generatedAt: Date.now(),
    },
    articleMemory: { status: "verified", key: "article-test", updatedAt: Date.now(), verifiedAt: Date.now(), queries: [], error: null },
  }).item;
  db().patchTask(task.id, { status: "done", result: "- **结论**　已核实的速览。", meta: { ...task.meta, articleSourceId: source.id, articleUnderstanding: source.id, articlePrepared: "1" } });
  db().addCheck({ taskId: task.id, runId: null, checkId: "article-memory", kind: "article-brief", ok: true, detail: "recall verified", attempt: 1 });
  db().addCheck({ taskId: task.id, runId: null, checkId: "article-delivery", kind: "article-brief", ok: true, detail: "brief delivered", attempt: 1 });
  const view = team(task.id);
  expect(view.board).toMatchObject({ kind: "article", language: "zh", progress: { done: 4, total: 4, percent: 100 }, capabilityMemory: "verified" });
  expect(view.board.parts.map((part) => [part.title, part.status, part.synthetic])).toEqual([
    ["读取正文", "done", true], ["核对论文与数据", "done", true], ["发送速览", "done", true], ["保存并验证记忆", "done", true],
  ]);
  expect(view.discussion.at(-1)).toMatchObject({ from: "VicBot", markdown: true, text: "- **结论**　已核实的速览。" });
});

test("a blocked reading shows the failure once and leaves later steps queued", () => {
  const task = articleTask();
  db().patchTask(task.id, { status: "blocked", statusReason: "论文 PDF 暂时无法读取" });
  const view = team(task.id);
  expect(view.board.progress).toEqual({ done: 0, total: 4, percent: 0 });
  expect(view.board.parts.map((part) => part.status)).toEqual(["blocked", "queued", "queued", "queued"]);
  expect(view.board.parts.filter((part) => part.statusReason)).toHaveLength(1);
  expect(view.board.parts[0]?.statusReason).toBe("论文 PDF 暂时无法读取");
});

test("article discussions keep later user follow-ups and meaningful checks", () => {
  const task = articleTask();
  db().event(task.id, null, { kind: "user", text: task.meta.articleRequest!, via: "test" });
  db().event(task.id, null, { kind: "user", text: "那 4 名婴儿分别用了多少分钟？", via: "test" });
  db().event(task.id, null, { kind: "check", checkId: "article-memory", check: "article-brief", ok: true, detail: "6 queries verified" });
  db().event(task.id, null, { kind: "user", text: "链接收到了吗？", via: "test" });
  const view = team(task.id);
  expect(view.discussion.some((say) => say.from === "You" && say.text === task.meta.articleRequest)).toBe(true);
  expect(view.discussion.some((say) => say.from === "You" && say.text === "那 4 名婴儿分别用了多少分钟？")).toBe(true);
  expect(view.discussion.some((say) => say.from === "You" && say.text === "链接收到了吗？")).toBe(true);
  expect(view.discussion.some((say) => say.from === "VicBot checks" && say.text.includes("召回"))).toBe(true);
  expect(view.discussion.some((say) => say.from === "You" && say.text.includes("论文 PDF"))).toBe(false);
});

test("a replaced reading starts a clean board without the previous request's checks", () => {
  const task = articleTask();
  db().patchTask(task.id, { status: "done", result: "Previous answer" });
  db().addCheck({ taskId: task.id, runId: null, checkId: "article-delivery", kind: "article-brief", ok: true, detail: "old brief", attempt: 1 });
  db().event(task.id, null, { kind: "user", text: "Previous request", via: "test" });
  db().event(task.id, null, { kind: "notice", text: "Article evidence and provenance are saved." });
  intake("https://mp.weixin.qq.com/s/new-team-reading", { taskId: task.id }, { device: "test", scope: "full" });
  const view = team(task.id);
  expect(view.board.parts.map((part) => part.status)).toEqual(["working", "queued", "queued", "queued"]);
  expect(view.board.parts.every((part) => part.attempts === 0)).toBe(true);
  expect(view.discussion.some((say) => say.text === "Previous request")).toBe(false);
  expect(view.discussion.some((say) => say.from === "You" && say.text === "https://mp.weixin.qq.com/s/new-team-reading")).toBe(true);
});

import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { hostAction } from "../src/answer/host-actions";
import { saveSource } from "../src/library";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { pauseReading, routeReading } from "../src/reading-flow";
import { lookupPapers, arxivStudies } from "../src/lookup";
import { findReadingAbstract } from "../src/reading-abstract";
import { emptyArticleRecord } from "../src/article-store";
const actor = { scope: "standard" as const, device: "wecom-kf:alice" };
const opts = { parallel: "kf:a" };
const previous = process.env.VICBOT_MEMORY_DIR;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memory-turn-"));
  process.env.VICBOT_MEMORY_DIR = dir;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});
afterEach(() => {
  if (previous) process.env.VICBOT_MEMORY_DIR = previous;
  else delete process.env.VICBOT_MEMORY_DIR;
  rmSync(dir, { recursive: true, force: true });
});
function thread(title: string, body: string, parallel = "kf:a") {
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
      ...opts,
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
test("only a confirmed visible report can supply a batch, even with two choices", () => {
  const list = thread("文章列表", "- [文章一](https://doi.org/10.1234/one)\n- [文章二](https://doi.org/10.1234/two)");
  thread("今天检索到的文章", "- https://doi.org/10.5678/three\n- https://doi.org/10.5678/four");
  const action = {kind:"collect" as const, confirmedRow:list.row.id};
  hostAction({...action,confirmedRow:0},opts,actor);
  hostAction(action,opts,{...actor,scope:"notify"});
  hostAction(action,{parallel:"kf:b"},{...actor,device:"wecom-kf:bob"});
  expect(db().savedSources()).toHaveLength(0);
  expect(hostAction(action,opts,actor).text).toContain("2 条");
  expect(db().savedSources()).toHaveLength(2);
  expect(db().savedSources().every(s=>s.doi?.startsWith("10.1234/") && s.taskId === list.task.id)).toBeTrue();
});

test("a clue stays within the sender's sources and a snapshot cannot be replayed by another sender", () => {
  const a = article("Cell 教育成就与遗传", "研究分析了超罕见遗传变异与教育成就的关联。");
  article("Cell 脑图谱研究", "研究绘制了多个脑区的高精度分子图谱。");
  thread("Cell 私人文章", "不应出现在候选中", "kf:b");
  const ask = hostAction({kind:"show",subject:"Cell"},opts,actor);
  expect(ask.text).toContain("教育成就");
  expect(ask.text).toContain("脑图谱");
  expect(ask.text).not.toContain("私人文章");
  const select = {kind:"select" as const,snapshot:ask.snapshot!,ordinal:1};
  expect(hostAction(select,{parallel:"kf:b"},{...actor,device:"wecom-kf:bob"}).task).toBeUndefined();
  expect(hostAction(select,opts,{...actor,scope:"notify"}).task).toBeUndefined();
  expect(hostAction(select,opts,actor).task?.meta.continuityBrief).toContain(ask.text.split("\n")[0]!.slice(3));
  const clue = hostAction({kind:"show",subject:"遗传"},opts,actor);
  expect(hostAction({...select,snapshot:clue.snapshot!},opts,actor).task?.meta.memorySources).toContain(a.id);
  expect(hostAction({kind:"show",subject:"unrelated"},opts,actor).snapshot).toBeUndefined();
});

const atom =
  "<feed><entry><id>http://arxiv.org/abs/1706.03762v7</id><title>Attention Is All You Need</title><author><name>A. Author</name></author><published>2017-06-12T00:00:00Z</published><summary>We propose a new simple network architecture.</summary></entry></feed>";
const deps = {
  lookupHost: async () => [{ address: "1.1.1.1" }],
  request: async (url: string) => new Response(new URL(url).hostname === "export.arxiv.org" ? atom : "{}"),
};
test("arXiv direct lookup, title fallback, wrong id rejection, and public abstract", async () => {
  const hit = await lookupPapers("arXiv:1706.03762", deps);
  expect(hit.candidates[0]?.provider).toBe("arxiv");
  expect(hit.candidates[0]?.year).toBe(2017);
  expect(await arxivStudies("arXiv:2301.12345", deps)).toHaveLength(0);
  const byTitle = await lookupPapers("title:Attention Is All You Need", deps);
  expect(byTitle.candidates[0]?.url).toContain("1706.03762v7");
  const r = emptyArticleRecord();
  r.evidence = [
    {
      id: "e1",
      section: "body",
      sourceUrl: "https://mp.weixin.qq.com/s/one",
      text: "这篇研究介绍了机器学习里的注意力机制，论文 arXiv:1706.03762",
    },
  ];
  expect((await findReadingAbstract(r, deps))?.provider).toBe("arXiv");
});

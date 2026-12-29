import { beforeEach, expect, test } from "bun:test";
import { db, Store, useStore } from "../src/store";
import { queueWechatReading } from "../src/wechat-reading";
import { prepareArticleReading } from "../src/article-intake";
import { articleReadingCapability } from "../src/capabilities/article-reading";
import { wake } from "../src/engine/loop";
import { busy, idle, startWorker, stopWorker, tick } from "../src/wake/worker";
import { articleNetwork } from "../src/content-pool";
import { cancel, intake } from "../src/engine/tasks";
import { loadHarnesses } from "../src/harness/registry";
import { LIMITS } from "../src/config";
import { seedTemplates } from "../src/templates";

const actor = { device: "test", scope: "standard" as const };
function reading(key = "poster") {
  const { id } = queueWechatReading(`https://mp.weixin.qq.com/s/${key}`, "活动报名通知", actor, "wechat:test");
  // Legacy in-flight tasks resume their original one-phase contract. New tasks are covered by reading-flow.
  const task = db().task(id)!;
  return db().patchTask(id, {meta: {...task.meta, readingPhase: ""}})!;
}
const poster = '<html><head><title>活动报名通知</title></head><body><div id="js_content"><img data-src="https://mmbiz.qpic.cn/a"><img data-src="https://mmbiz.qpic.cn/b"></div></body></html>';
const page = async (url: string) => ({ url, finalUrl: url, status: 200, contentType: "text/html", bytes: poster.length, text: null, html: poster, error: null, blocked: false });
const body = "活动报名从下周开始，参加活动的同学请在本周五之前填写登记表，现场出示报名凭证。".repeat(3);
beforeEach(() => { useStore(new Store(":memory:")); seedTemplates(); });

test("partial image recovery keeps vision attribution and survives a claimed start at restart", async () => {
  const task = reading();
  const batch = db().claimInbox(task.id);
  const prepared = await prepareArticleReading(task, { page, image: async url => {
    if (url.endsWith("/b")) throw new Error("bad image");
    return new Uint8Array([1]);
  }, vision: async images => images.map(() => body) });
  expect(prepared.context.text).toContain("图片识别");
  expect(db().savedSource(task.meta.articleSourceId!)!.articleEvidence![0]!.section).toBe("wechat:image 1 (vision)");
  expect(db().requeueClaimed()).toBe(batch.length);
  expect(articleReadingCapability.restoreContext!(db().task(task.id)!).text).toContain(body);
  const repeated = await prepareArticleReading(db().task(task.id)!, { page: async () => { throw new Error("refetch"); } });
  expect(repeated.task.meta.previewRowId).toBeTruthy();
  expect(repeated.task.meta.previewRowId).toBe(prepared.task.meta.previewRowId);
});

test("a long WeChat body still includes the first ten images in original order", async () => {
  const task = reading("long-body");
  const html = poster.replace(/<img.*<\/div>/, body.repeat(4) + Array.from({ length: 12 }, (_, i) => '<img data-src="https://mmbiz.qpic.cn/p/' + (i+1) + '">').join("") + "</div>");
  const seen: number[] = [];
  const prepared = await prepareArticleReading(task, { page: async url => ({ ...await page(url), html }),
    image: async url => { const i = Number(url.split("/").at(-1)); seen.push(i); return new Uint8Array([i]); },
    vision: async batch => batch.map(b => "门票价格表第" + b[0] + "期"),
  });
  expect(seen).toEqual([1,2,3,4,5,6,7,8,9,10]);
  expect(prepared.context.text).toContain("门票价格表第10期");
  expect(prepared.context.text).toContain("现场出示报名凭证");
});

test("replacement during vision cannot write evidence or preview", async () => {
  const task = reading();
  await expect(prepareArticleReading(task, { page, image: async () => new Uint8Array([1]), vision: async () => {
    db().patchTask(task.id, { meta: { ...task.meta, articleRequestId: "replacement" } });
    return [body];
  } })).rejects.toThrow(/replaced|cancelled/);
  expect(db().savedSource(task.meta.articleSourceId!)!.articleEvidence?.length ?? 0).toBe(0);
  expect(db().task(task.id)!.meta.previewRowId).toBeUndefined();
});

test("yield reuses the original trace and cannot resurrect cancelled claims", async () => {
  const task = reading();
  await prepareArticleReading(task, { page, image: async () => new Uint8Array([1]), vision: async images => images.map(() => body) });
  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, articlePrepared: "0", capabilityPrepared: "0" } });
  const batch = db().claimInbox(task.id);
  let yielded = false;
  await wake(task.id, batch, () => { yielded = true; });
  expect(yielded).toBe(true);
  expect(db().runs(task.id)).toHaveLength(0);
  expect(db().task(task.id)!.meta.articleAwaitingModel).toBe(task.meta.articleRequestId);
  const ids = batch.map(e => e.id);
  db().yieldInbox(task.id, ids);
  expect(db().claimInbox(task.id)).toEqual(batch);
  db().finishInboxFor(task.id);
  db().yieldInbox(task.id, ids);
  expect(db().claimInbox(task.id)).toEqual([]);
});

test("the worker resumes a prepared claim once and releases the workspace lease", async () => {
  await loadHarnesses();
  const task = reading();
  await prepareArticleReading(task, { page, image: async () => new Uint8Array([1]), vision: async images => images.map(() => body) });
  const saved = db().task(task.id)!;
  db().patchTask(task.id, { meta: { ...saved.meta, articlePrepared: "0", capabilityPrepared: "0" } });
  startWorker();
  try {
    await idle();
    const current = db().task(task.id)!;
    expect(current.meta.articleAwaitingModel).toBe("");
    expect(current.meta.previewRowId).toBe(saved.meta.previewRowId);
    expect(db().runs(task.id).length).toBeGreaterThan(0);
    expect(db().activeJobs()).toHaveLength(0);
    // Triage dispatch and escalation can enqueue their own starts after the model runs.
    const starts = db().inbox(task.id).filter(event => event.kind === "start");
    expect(starts.filter(event => event.dedupe === `start:${task.id}`)).toHaveLength(1);
    expect(starts.every(event => event.status === "done")).toBe(true);
  } finally { stopWorker(); }
});

test("four stalled acquisitions leave one live slot, with at most five jobs", async () => {
  await loadHarnesses();
  let release!: () => void;
  const barrier = new Promise<void>(r => { release = r; });
  const holds = Array.from({ length: articleNetwork.limit }, () => articleNetwork.run(() => barrier));
  const tasks = Array.from({ length: 5 }, (_, i) => reading(`post-${i}`));
  const previous = LIMITS.concurrency;
  Object.assign(LIMITS, { concurrency: 5 });
  startWorker();
  try {
    tick();
    expect(busy()).toBe(4);
    const chat = intake("what time is it?", { parallel: "client", route: "explore", effort: "quick" }, actor).task!;
    tick();
    expect(busy()).toBe(5);
    for (let i = 0; i < 150 && db().task(chat.id)?.status !== "done"; i++) await Bun.sleep(10);
    expect(db().task(chat.id)?.status).toBe("done");
    expect(busy()).toBeLessThanOrEqual(4);
  } finally {
    for (const task of tasks) cancel(task.id, actor);
    release();
    await Promise.all(holds);
    Object.assign(LIMITS, { concurrency: previous });
    await idle();
    stopWorker();
  }
});

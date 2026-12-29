import { afterEach, beforeEach, expect, test } from "bun:test";
import { academicStatus, clearAcademic, setAcademicEngine, setAcademicTargets, closeAcademic } from "../src/academic-browser";
import { verifyAcademicPaper } from "../src/academic-paper";
import { academicTarget, academicUrlAllowed } from "../src/academic-target";
import { pdfFixture } from "./fixtures/pdf";
import { refreshReadingAccessCards } from "../src/reading-flow";
import { intake } from "../src/engine/tasks";
import { articleReadingCapability } from "../src/capabilities/article-reading";
import { articleBriefCheck } from "../src/article-understanding";

const { db, Store, useStore } = await import("../src/store");
const { seedTemplates } = await import("../src/templates");
const { queueWechatReading } = await import("../src/wechat-reading");
const { updateArticleSource } = await import("../src/library");
const { pauseReading, routeReading, answerReading, readingInstitutionAvailable, readingOptionsForTask } = await import("../src/reading-flow");
const { prepareArticleReading } = await import("../src/article-intake");

const url = "https://mp.weixin.qq.com/s/institution";
const title = "Institutional access to a verified paper";
const doi = "10.1126/science.aei5158";
const landing = "https://1.1.1.1/doi/" + doi;
const results = "Institutional access returned the full results. We collected the observations in two different seasons and compared the outcomes across the two sites. ".repeat(12);
const article = `<meta name="citation_doi" content="${doi}"><meta name="citation_title" content="${title}"><article><h2>Results</h2><p>${results}</p><h2>Discussion</h2><p>${results}</p><form><input value="secret"></form></article>`;
let html = article;
let reads = 0;
let visits = 0;
const wechat = { device: "wechat:original", scope: "standard" as const };
const local = { device: "local", scope: "full" as const };
const offline = { lookupHost: async () => [{ address: "1.1.1.1" }], request: async () => Response.json({}, { status: 404 }) };

beforeEach(async () => {
  useStore(new Store(":memory:")); seedTemplates();
  await clearAcademic();
  visits = reads = 0;
  html = article;
  setAcademicTargets({ target: d => d === doi ? landing : null, allowed: (d, url) => d === doi && url === landing });
  setAcademicEngine({ async open() { return {
    async close() {},
    page: {
      async goto(url) { visits++; return { status: 200, url }; },
      async inspect() { reads++; return { html, loginWall: false, title, pdfUrl: null }; },
      async fetchPdf() { throw Error("No PDF link"); },
    },
  }; } });
});
afterEach(async () => { await clearAcademic(); setAcademicEngine(null); setAcademicTargets(null); });

function setup(actor = wechat) {
  const { id } = queueWechatReading(url, "研究解读", actor);
  const task = db().task(id)!;
  updateArticleSource(task.meta.articleSourceId!, {
    articlePaper: { title, doi, url: `https://doi.org/${doi}`, authors: [], year: 2026, venue: "Nature", type: "article",
      pmid: null, arxiv: null, firstAuthor: null, firstAffiliation: null, affiliations: [], correspondingAuthors: [], volume: null, issue: null, pages: null },
    articleEvidence: [{ id: "w1", section: "body", sourceUrl: url, text: "公众号讨论了这篇论文的机构订阅获取问题。" }],
  });
  return db().task(id)!;
}

test("an eligible failed card appends institution after the existing numbered options", () => {
  const task = setup();
  expect(readingInstitutionAvailable(task)).toBe(true);
  pauseReading(task, "failed");
  const card = db().cards({ open: true })[0]!;
  expect(card.options.map(o => o.id)).toEqual(["retry", "upload", "stop", "institution"]);
  expect(card.options.map(o => o.label)).toEqual(["继续搜索", "自己上传论文", "停止", "机构登录获取全文"]);
  expect(readingOptionsForTask(db().task(task.id)!).map(o => String(o.id))).toEqual(card.options.map(o => o.id));
});

test("institution queues the phase, starts one bound manual login and pauses into the login card", async () => {
  const task = setup();
  pauseReading(task, "failed");
  routeReading("4", local, () => true);
  const queued = db().task(task.id)!;
  expect(queued.status).toBe("queued");
  expect(queued.meta.readingPhase).toBe("institution");
  expect(queued.meta.articleRequestId).not.toBe(task.meta.articleRequestId);
  expect(queued.meta.actorDevice).toBe(wechat.device);
  expect(queued.meta.actorScope).toBe(wechat.scope);
  const loginRequest = queued.meta.articleRequestId!;
  const next = await prepareArticleReading(queued, { lookup: offline, page: async () => { throw new Error("unexpected fetch"); } });
  expect(visits).toBe(1);
  expect(reads).toBe(0);
  expect(next.task.status).toBe("waiting_input");
  expect(next.task.meta.readingPhase).toBe("login");
  expect(next.task.meta.academicLoginRequest).toBe(loginRequest);
  const card = db().cards({ open: true })[0]!;
  expect(card.data?.readingLoginRequest).toBe(loginRequest);
  expect(card.options.map(o => o.id)).toEqual(["confirmed", "cancel-login"]);
});

test("login confirmation is card-only, keeps the original login request and reuses the authorized full text", async () => {
  const task = setup();
  pauseReading(task, "failed");
  routeReading("4", local, () => true);
  const loginRequest = db().task(task.id)!.meta.articleRequestId!;
  await prepareArticleReading(db().task(task.id)!, { lookup: offline });
  const loginCard = db().cards({ open: true })[0]!;
  expect(routeReading("1", local, () => true)?.reply).toContain("卡片");
  expect(db().task(task.id)!.meta.readingPhase).toBe("login");
  answerReading(loginCard, "confirmed", local);
  const queued = db().task(task.id)!;
  expect(queued.meta.readingPhase).toBe("deep");
  expect(queued.meta.articleRequestId).not.toBe(loginRequest);
  expect(queued.meta.academicLoginRequest).toBe(loginRequest);
  expect(queued.meta.actorDevice).toBe(wechat.device);
  expect(queued.meta.actorScope).toBe(wechat.scope);
  const done = await prepareArticleReading(queued, { lookup: offline });
  expect(reads).toBe(1);
  expect(academicStatus().publishers).toHaveLength(1);
  expect(academicStatus().busy).toBe(false);
  expect(done.context.text).not.toContain("secret");
  expect(done.task.meta.readingPhase).toBe("analysis");
  expect(done.task.meta.academicLoginRequest).toBe("");
  const source = db().savedSource(task.meta.articleSourceId!)!;
  expect(source.articleEvidence?.some(e => e.section.includes("Results") && e.text.includes("Institutional access"))).toBe(true);
  expect(done.task.meta.contentCoverage).toBe("paper-excerpts");
  const evidenceIds = source.articleEvidence!.filter(e => e.section === "paper:Results").map(e => e.id);
  const claim = {text:"研究比较了不同地点与季节的观测资料。", evidenceIds};
  const answer = JSON.stringify({ researchQuestion:"季节和地点有何影响？", researchQuestionEvidenceIds:evidenceIds,
    conclusions:[claim],methods:[],data:[],findings:[claim],limitations:[],keywords:["观测"],
    evidenceIds:source.articleEvidence!.map(e=>e.id),gaps:["未验证其他地点"],wechatCommentary:[],vicbotCommentary:[] });
  const report = articleReadingCapability.deliver!(done.task, answer, {proposeMemory:()=>["review"]} as any);
  expect(report.result).toContain("**结论**");
  expect(articleBriefCheck(done.task).ok).toBe(true);
});

test("login cancellation returns to failed and is bound to the exact request", async () => {
  const task = setup();
  pauseReading(task, "failed");
  routeReading("4", local, () => true);
  const loginRequest = db().task(task.id)!.meta.articleRequestId!;
  await prepareArticleReading(db().task(task.id)!, { lookup: offline });
  const loginCard = db().cards({ open: true })[0]!;
  answerReading(loginCard, "cancel-login", local);
  await Bun.sleep(0);
  expect(reads).toBe(0);
  expect(academicStatus().busy).toBe(false);
  const failed = db().task(task.id)!;
  expect(failed.status).toBe("waiting_input");
  expect(failed.meta.readingPhase).toBe("failed");
  expect(failed.meta.academicLoginRequest).toBe("");
  expect(db().cards({ open: true })[0]!.options.map(o => o.id)).toContain("institution");
});

test("a completed stop can start institution from exact text while preserving its original actor", () => {
  const task = setup(wechat);
  db().transition(task.id, ["queued"], "done", { meta: { ...task.meta, readingPhase: "stop", articleStage: "done" } }, "已停止");
  expect(routeReading("机构登录", { device: "wechat:another", scope: "standard" }, () => true, task.id)).toBeNull();
  const reply = routeReading("机构登录", wechat, () => true, task.id);
  expect(reply?.id).toBe(task.id);
  const queued = db().task(task.id)!;
  expect(queued.meta.readingPhase).toBe("institution");
  expect(queued.meta.actorDevice).toBe(wechat.device);
  expect(queued.meta.actorScope).toBe(wechat.scope);
});

test("the second explicit institution phrase is accepted from a completed task", () => {
  const task = setup(wechat);
  db().transition(task.id, ["queued"], "done", { meta: { ...task.meta, readingPhase: "remember", articleStage: "done" } }, "已记住");
  const reply = intake("通过机构登录获取全文", { context: task.id }, local);
  expect(reply.answer?.text).toContain("机构登录");
  expect(db().task(task.id)!.meta.readingPhase).toBe("institution");
});

test("a stale login card cannot confirm a requeued request", async () => {
  const task = setup();
  pauseReading(task, "failed");
  routeReading("4", local, () => true);
  const loginRequest = db().task(task.id)!.meta.articleRequestId!;
  await prepareArticleReading(db().task(task.id)!, { lookup: offline });
  const loginCard = db().cards({ open: true })[0]!;
  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, articleRequestId: "replacement", academicLoginRequest: "replacement" } });
  expect(() => answerReading(loginCard, "confirmed", local)).toThrow("失效");
  expect(db().task(task.id)!.meta.readingPhase).toBe("login");
  expect(loginRequest).not.toBe("replacement");
});

test("publisher URLs are built from the DOI and read only on the expected article", () => {
  const url = academicTarget(doi)!;
  expect(url).toBe("https://www.science.org/doi/" + doi);
  expect(academicUrlAllowed(doi, url.replace("/doi/", "/doi/pdf/"))).toBe(true);
  for (const other of [url + "9", url.replace("science.org", "science.org.example.org"), url.replace("https:", "http:"), "https://login.example.edu/signin"]) expect(academicUrlAllowed(doi, other)).toBe(false);
  for (const invalid of [doi + "?query", doi + "/../login", "10.0000/test", "https://127.0.0.1/"]) expect(academicTarget(invalid)).toBeNull();
});

test("a DOI or title mismatch and an abstract alone never approve access, while matching PDF text does", async () => {
  const task = setup();
  const paper = db().savedSource(task.meta.articleSourceId!)!.articlePaper!;
  for (const bad of [article.replace(doi, doi + "9"), article.replace(title, "Different title"), article.split("<h2>")[0] + "<h2>Abstract</h2><p>" + results + "</p>"]) {
    expect(await verifyAcademicPaper(paper, {html: bad})).toBeNull();
  }
  // The PDF fixture draws one line per page. Keep each line within the page margins.
  const text = title + " DOI: " + doi + " Results " + results.slice(0, 200) + " Discussion " + results.slice(200, 400);
  const pdf = (line: string) => new TextEncoder().encode(new TextDecoder().decode(pdfFixture(line, 8)).replaceAll("/F1 24 Tf", "/F1 01 Tf"));
  expect((await verifyAcademicPaper(paper, { html: "", pdf: pdf(text) }))?.text).toContain(title);
  expect(await verifyAcademicPaper(paper, { html: "", pdf: pdf(text.replace(doi, doi + "2")) })).toBeNull();
});

test("a denied login or a restart returns the user to the same article without a model turn", async () => {
  const task = setup();
  pauseReading(task, "failed");
  for (const restart of [false, true]) {
    routeReading("机构登录", wechat, () => true);
    await prepareArticleReading(db().task(task.id)!, {lookup:offline});
    const login = db().cards({open:true})[0]!;
    expect(() => answerReading(login, "confirmed", wechat)).toThrow();
    expect(() => answerReading(login, "confirmed", {device:"d_phone",scope:"standard"})).toThrow();
    if (restart) {
      await closeAcademic();
      refreshReadingAccessCards();
      expect(db().task(task.id)?.meta.readingPhase).toBe("failed");
      expect(db().card(login.id)?.options.some(o => o.id === "institution")).toBe(true);
      expect(() => answerReading(login,"confirmed",local)).toThrow();
      continue;
    }
    html = "<h2>Abstract</h2><p>Institutional login</p>";
    answerReading(login, "confirmed", local);
    const result = await prepareArticleReading(db().task(task.id)!, {lookup:offline});
    expect(result.task.meta.readingPhase).toBe("failed");
    expect(result.task.meta.academicLoginRequest).toBe("");
    expect(academicStatus().publishers).toEqual([]);
    expect(academicStatus().busy).toBe(false);
  }
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { articleMemoryCandidate, articleRecallQueries, rememberArticle, verifyArticleMemory } from "../src/article-memory";
import { renderArticleBrief } from "../src/article-brief";
import { createTask } from "../src/engine/create";
import { libraryView, saveSource } from "../src/library";
import { db, Store, useStore } from "../src/store";
import type { ArticleEvidence, SavedSource } from "../src/types";
import { buildBundle } from "../src/context/bundle";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory, longNotes, searchMemory } from "../src/wake/memory";
import { controlMemory } from "../src/memory-commit";

let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  process.env.VICBOT_MEMORY_DIR = mkdtempSync(join(tmpdir(), "vicbot-article-memory-"));
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
});

const evidence: ArticleEvidence[] = [
  { id: "paper-p1", section: "paper:Sample", text: "Six infants aged 5-12 weeks underwent 3 T and 7 T multi-echo fMRI during natural sleep.", sourceUrl: "https://www.nature.com/articles/s41467-026-79367-y.pdf" },
  { id: "paper-p2", section: "paper:Results", text: "Four infants entered the stability comparison. About 3-8 min of 7 T data reached each infant's 10 min 3 T map stability.", sourceUrl: "https://www.nature.com/articles/s41467-026-79367-y.pdf" },
  { id: "wechat-e1", section: "wechat:Discussion", text: "公众号评论指出固定扫描顺序和不同采集参数限制了对磁场强度收益的独立估计。", sourceUrl: "https://mp.weixin.qq.com/s/memory-test" },
];

test("a reading is written and verified by title, DOI, sample and conclusion recall", () => {
  const task = createTask({ goal: "阅读并记忆论文", route: "explore", effort: "standard" });
  const source = saveSource({
    url: "https://mp.weixin.qq.com/s/memory-test",
    articleUrl: "https://mp.weixin.qq.com/s/memory-test",
    title: "婴儿脑功能图谱，7 T 能看得更细吗？",
    articlePaper: {
      doi: "10.1038/s41467-026-79367-y", pmid: null, arxiv: null,
      title: "Precision functional imaging in infants using multi-echo fMRI at 7T", authors: ["Julia Moser"],
      year: 2026, venue: "Nature Communications", type: "article", url: "https://www.nature.com/articles/s41467-026-79367-y",
      volume: null, issue: null, pages: null, firstAuthor: "Julia Moser", correspondingAuthors: ["Julia Moser"],
      affiliations: ["Masonic Institute for the Developing Brain, University of Minnesota"], firstAffiliation: "Masonic Institute for the Developing Brain, University of Minnesota",
    },
    articleEvidence: evidence,
    articleUnderstanding: {
      status: "complete", researchQuestion: "7 T 多回波 fMRI 能否提高婴儿脑功能图谱的精细度和稳定性？", researchQuestionEvidenceIds: ["paper-p1"],
      conclusions: [{ text: "7 T 方案可获得更精细的婴儿脑功能图谱。", evidenceIds: ["paper-p2"] }],
      methods: [{ text: "同一批婴儿在自然睡眠中接受 3 T 和 7 T 多回波 fMRI。", evidenceIds: ["paper-p1"] }],
      data: [{ name: "婴儿多回波 fMRI 数据", source: "本研究", sample: "6 名 5–12 周龄婴儿，其中 4 名进入稳定性比较", variables: ["场强", "数据时长", "图谱稳定性"], availability: null, evidenceIds: ["paper-p1", "paper-p2"] }],
      findings: [{ text: "4 名婴儿约 3–8 分钟的 7 T 数据达到各自 10 分钟 3 T 数据的图谱稳定性。", evidenceIds: ["paper-p2"] }],
      limitations: [{ text: "固定扫描顺序和不同采集参数限制结论推广。", evidenceIds: ["wechat-e1"] }],
      wechatCommentary: [{ text: "公众号作者肯定空间精细度和数据效率收益，同时强调小样本和固定顺序。", evidenceIds: ["wechat-e1"] }],
      vicbotCommentary: [{ text: "同人比较减少个体差异，但参数差异仍使磁场强度的独立收益难以估计。", evidenceIds: ["wechat-e1"] }],
      firstAuthor: "Julia Moser", correspondingAuthors: ["Julia Moser"], affiliations: ["Masonic Institute for the Developing Brain, University of Minnesota"],
      firstAffiliation: "Masonic Institute for the Developing Brain, University of Minnesota", authorEvidenceIds: ["paper-p1"],
      language: "zh", briefText: null, briefGeneratedAt: null, keywords: ["7T", "infants", "fMRI"], evidenceIds: evidence.map((item) => item.id), gaps: [], generatedAt: Date.now(),
    },
  }).item;
  const memory = rememberArticle(source.id, task.id, "zh");
  expect(memory.status).toBe("verified");
  expect(memory.queries.length).toBeGreaterThanOrEqual(4);
  expect(articleRecallQueries(source)).toContain("10.1038/s41467-026-79367-y");
  const query = "上次那篇 7 T 婴儿影像论文，有几名婴儿进入稳定性比较？";
  const hit = searchMemory(query, { limit: 8 }).find((item) => item.note.key === memory.key);
  expect(hit).toBeDefined();
  expect(`${hit!.note.text}\n${hit!.excerpt}`).toContain("4 名");
  expect(`${hit!.note.text}\n${hit!.excerpt}`).toContain("10.1038/s41467-026-79367-y");
  const next = createTask({ goal: query, route: "explore", effort: "quick" });
  const bundle = buildBundle({ task: next, template: pick("explore"), kind: "bundle", ask: query });
  expect(bundle.memory).toContain("4 名");
  expect(bundle.memory).toContain("10.1038/s41467-026-79367-y");
  const saved = db().savedSource(source.id)!;
  expect(renderArticleBrief(saved, "zh")).toContain("已记忆");
  expect(saved.articleUnderstanding?.briefText).toBe(renderArticleBrief(saved, "zh"));
  expect(saved.articleUnderstanding?.briefText).toContain("\n- **结论**");
});

test("library search indexes authors, conclusions and DOI and tolerates legacy records", () => {
  const source = saveSource({
    url: "https://example.org/paper", title: "Legacy structured reading", doi: "10.1234/legacy",
    authors: ["Ada Lovelace"],
  }).item;
  const legacy = {
    ...source,
    articleUnderstanding: {
      status: "complete", researchQuestion: "问题", researchQuestionEvidenceIds: [],
      conclusions: [{ text: "结构化记忆改善了证据召回。", evidenceIds: [] }], methods: [], data: [], findings: [], limitations: [],
      keywords: [], evidenceIds: [], gaps: [], generatedAt: Date.now(),
    },
  } as unknown as SavedSource;
  db().putSavedSource(legacy);
  saveSource({ url: "https://example.org/old", title: "Old record" });
  expect(libraryView("Lovelace").items.map((item) => item.id)).toEqual([source.id]);
  expect(libraryView("10.1234/legacy").items.map((item) => item.id)).toEqual([source.id]);
  expect(libraryView("证据召回").items.map((item) => item.id)).toEqual([source.id]);
  expect(libraryView().total).toBe(2);
});

test("a long article keeps the DOI with the recalled sample passage", () => {
  const task = createTask({ goal: "阅读并记忆论文", route: "explore", effort: "standard" });
  const source = saveSource({
    url: "https://mp.weixin.qq.com/s/long-memory",
    articlePaper: {
      doi: "10.1234/long-memory", pmid: null, arxiv: null, title: "A long structured reading",
      authors: [], year: 2026, venue: "Tests", type: "article", url: "https://doi.org/10.1234/long-memory",
      volume: null, issue: null, pages: null, firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    },
    articleEvidence: [{ id: "paper-p1", section: "paper:Results", text: "Four infants entered the stability comparison in this sufficiently long evidence excerpt.", sourceUrl: "https://doi.org/10.1234/long-memory" }],
    articleUnderstanding: {
      status: "complete", researchQuestion: "Does this long reading remain recallable?", researchQuestionEvidenceIds: ["paper-p1"],
      conclusions: [{ text: "A sufficiently long conclusion about precision imaging and reproducible functional maps in infants.", evidenceIds: ["paper-p1"] }],
      methods: [{ text: "A sufficiently detailed method describing paired multi-echo fMRI acquisition and stability analysis.", evidenceIds: ["paper-p1"] }],
      data: [{ name: "Infant imaging data", source: "本研究", sample: "6 名婴儿，其中 4 名进入稳定性比较", variables: ["场强", "数据时长"], availability: null, evidenceIds: ["paper-p1"] }],
      findings: [{ text: "4 名婴儿的 7 T 数据达到了各自的 3 T 图谱稳定性。", evidenceIds: ["paper-p1"] }],
      limitations: [], wechatCommentary: [], vicbotCommentary: [], firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null,
      authorEvidenceIds: [], language: "zh", briefText: null, briefGeneratedAt: null, keywords: ["7T", "infants"], evidenceIds: ["paper-p1"], gaps: [], generatedAt: Date.now(),
    },
  }).item;
  expect(rememberArticle(source.id, task.id, "zh").status).toBe("verified");
  const query = "上次那篇婴儿影像论文，有几名进入稳定性比较？";
  const next = createTask({ goal: query, route: "explore", effort: "quick" });
  const bundle = buildBundle({ task: next, template: pick("explore"), kind: "bundle", ask: query });
  expect(bundle.memory).toContain("4 名");
  expect(bundle.memory).toContain("10.1234/long-memory");
});

test("article candidates carry plugin provenance and disabling recall updates the brief", () => {
  const task = createTask({ goal: "阅读并记忆论文", route: "explore", effort: "standard" });
  const source = saveSource({
    url: "https://mp.weixin.qq.com/s/memory-control-test",
    title: "A structured reading",
    articleEvidence: [{ id: "paper-p1", section: "paper:Results", text: "Four infants entered the stability comparison.", sourceUrl: "https://example.org/paper" }],
    articleUnderstanding: {
      status: "complete", researchQuestion: "How many infants entered the stability comparison?", researchQuestionEvidenceIds: ["paper-p1"],
      conclusions: [{ text: "Four infants entered the stability comparison.", evidenceIds: ["paper-p1"] }],
      methods: [{ text: "Paired 3 T and 7 T scans were compared.", evidenceIds: ["paper-p1"] }],
      data: [{ name: "Infant fMRI", source: "本研究", sample: "4 名婴儿进入稳定性比较", variables: ["场强"], availability: null, evidenceIds: ["paper-p1"] }],
      findings: [{ text: "The stability comparison included four infants.", evidenceIds: ["paper-p1"] }],
      limitations: [], wechatCommentary: [], vicbotCommentary: [], firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null,
      authorEvidenceIds: [], language: "zh", briefText: null, briefGeneratedAt: null, keywords: ["7T"], evidenceIds: ["paper-p1"], gaps: [], generatedAt: Date.now(),
    },
  }).item;
  const candidate = articleMemoryCandidate(source, "zh");
  expect(candidate).toMatchObject({ scope: "long", area: "research", origin: "plugin", sourceRef: `library:${source.id}`, recall: true });
  expect(rememberArticle(source.id, task.id, "zh").status).toBe("verified");
  const noteId = longNotes().find((note) => note.key === candidate.key)!.id;
  controlMemory(noteId, { recall: false }, { device: "test", scope: "full" });
  expect(db().savedSource(source.id)?.articleMemory?.status).toBe("disabled");
  expect(db().savedSource(source.id)?.articleUnderstanding?.briefText).toContain("已停止用于召回");
  expect(searchMemory(candidate.key)).toEqual([]);
  const failed = verifyArticleMemory(source.id, "zh", candidate.key);
  expect(failed.status).toBe("failed");
  expect(db().savedSource(source.id)?.articleUnderstanding?.briefText).toContain("记忆失败");
  expect(db().savedSource(source.id)?.articleUnderstanding?.briefText).not.toContain("已记忆");
  controlMemory(noteId, { recall: true }, { device: "test", scope: "full" });
  expect(db().savedSource(source.id)?.articleMemory?.status).toBe("saved");
  expect(db().savedSource(source.id)?.articleUnderstanding?.briefText).toContain("已保存到长期记忆");
});

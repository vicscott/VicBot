import { beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import { saveSource, updateSource } from "../src/library";
import { emptyArticleRecord, storeArticleContent } from "../src/article-store";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { grantForContext, grantForTask, narrowGrant } from "../src/context/scope";
import { retrieve } from "../src/knowledge/retrieve";
import { readPersonalHistory } from "../src/answer/history";
import { researchSource, searchResearchSources } from "../src/knowledge/source-service";
import { personalScope } from "../src/recent-topic";
import type { SavedSource } from "../src/types";

/**
 * Synthetic only, offline only. The fixture is the anonymized case the Evidence Service exists for:
 * a paper title that never says 泛基因组, a WeChat body that does (with a broken line), a PiggyBac
 * insertion and 453 samples, an independent PubMed abstract row from the previous day, and a saved
 * source with no rootId of its own.
 */

const WECHAT = "https://mp.weixin.qq.com/s/source-service-case";
const DOI = "10.1234/pangenome.case.2026";
const PMID = "12345678";
const ABSTRACT = "Pangenome graph construction reveals a PiggyBac insertion at the 453-sample locus.";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

interface Fixture {
  source: SavedSource;
  taskId: string;
  abstractRow: number;
  quickRow: number;
  personRow: number;
  grant: ReturnType<typeof grantForContext>;
}

function fixture(): Fixture {
  const task = createTask({
    title: "图结构插入元件讨论",
    goal: "整理一篇公众号文章和相关摘要。",
    route: "explore",
    effort: "quick",
  });
  const saved = saveSource({
    url: WECHAT,
    title: "一个图结构插入元件的研究",
    note: "公众号文章，待核对原论文。",
    tags: ["genome-graph"],
    origin: "observed",
    articleMetadata: {
      title: "一个图结构插入元件的研究",
      accountName: "测试公众号",
      accountAlias: null,
      author: "作者甲",
      description: "图结构泛 基因组相关的公众号解读。",
      publishedAt: "2026-01-02T00:00:00.000Z",
      coverImage: null,
      articleType: "post",
      copyright: null,
      source: "page",
      affiliations: [],
    },
    articlePaper: {
      doi: DOI,
      pmid: null,
      arxiv: null,
      title: "A graph-based mobilome survey of insertion elements",
      authors: ["Ada Lovelace", "Grace Hopper"],
      year: 2026,
      venue: "Journal of Synthetic Tests",
      type: "article",
      url: `https://doi.org/${DOI}`,
      volume: null,
      issue: null,
      pages: null,
      firstAuthor: "Ada Lovelace",
      correspondingAuthors: ["Grace Hopper"],
      affiliations: [],
      firstAffiliation: null,
    },
    articleEvidence: [
      {
        id: "e1",
        section: "wechat:body",
        sourceUrl: WECHAT,
        text: "图结构泛 基因组\n数据来自 PiggyBac 载体，共 453 个样本。",
      },
    ],
    articleUnderstanding: {
      ...emptyArticleRecord().understanding,
      status: "complete",
      researchQuestion: "图结构泛基因组如何组织插入元件？",
      researchQuestionEvidenceIds: ["e1"],
      conclusions: [{ text: "PiggyBac 插入在 453 个样本中常见。", evidenceIds: ["e1"] }],
      keywords: ["genome graph", "PiggyBac"],
      evidenceIds: ["e1"],
      generatedAt: Date.now(),
    },
  }).item;
  // The source deliberately has no rootId. Its provenance is the article_message binding below.
  expect(saved.rootId).toBeNull();
  const artifacts = storeArticleContent(
    saved.id,
    "图结构泛 基因组\n数据来自 PiggyBac 载体，共 453 个样本。文末补充：作者讨论了插入元件的群体频率。",
    "",
    WECHAT,
  );
  const source = updateSource(saved.id, { articleContentPath: artifacts.textPath });
  // An independent PubMed abstract from the previous day, bound to the same source.
  const abstractRow = hostSay(
    `论文原文摘要 · PubMed\nA graph-based mobilome survey of insertion elements\n\n${ABSTRACT}\n\nhttps://pubmed.ncbi.nlm.nih.gov/${PMID}/`,
    task.id,
    "say",
    source.id,
  );
  const quickRow = hostSay("公众号速览 · 测试公众号 · 2026-01-02\n\n• 图结构泛基因组与 PiggyBac 插入有关。", task.id, "say", source.id);
  const personRow = db().addThread({
    author: "person",
    kind: "say",
    text: `补充：${DOI} 的补充图里还有 453 个样本。`,
    taskId: task.id,
    cardId: null,
    pointer: `task:${task.id}`,
    delivery: "sent",
  });
  const yesterday = Date.now() - 24 * 3_600_000;
  db().db.query("UPDATE thread SET ts=? WHERE id IN (?,?)").run(yesterday, abstractRow.id, quickRow.id);
  return { source, taskId: task.id, abstractRow: abstractRow.id, quickRow: quickRow.id, personRow: personRow.id, grant: grantForContext(task.id, "full") };
}

test("the body, title, DOI, abstract and quick view stay distinct kinds", () => {
  const world = fixture();
  const read = researchSource(world.source.id, world.grant);
  expect(read.ok).toBe(true);
  expect(read.status).toBe("available");
  const view = read.source!;
  expect(view.title).not.toContain("泛基因组");
  expect(view.identity).toEqual({ kind: "doi", value: DOI, verified: true });
  expect(view.catalog.title).toBe("A graph-based mobilome survey of insertion elements");
  expect(view.catalog.doi).toBe(DOI);
  expect(view.catalog.articleTitle).toBe("一个图结构插入元件的研究");

  const kinds = view.materials.map((material) => material.kind);
  expect(kinds).toContain("bibliographic");
  expect(kinds).toContain("wechat-body");
  expect(kinds).toContain("author-abstract");
  expect(kinds.filter((kind) => kind === "author-abstract")).toHaveLength(1);
  const body = view.materials.filter((material) => material.kind === "wechat-body").map((material) => material.text).join("\n");
  expect(body).toContain("图结构泛基因组");
  expect(body).toContain("PiggyBac");
  expect(body).toContain("453");
  const abstract = view.materials.find((material) => material.kind === "author-abstract")!;
  expect(abstract.text).toContain(ABSTRACT);
  expect(abstract.locator.row).toBe(world.abstractRow);
  expect(abstract.locator.material).toBe("author-abstract");
  // The quick view is a host summary, never promoted into the article body.
  expect(view.derived.some((entry) => entry.kind === "quick-view" && entry.authority === "host-summary")).toBe(true);
  expect(view.derived.find((entry) => entry.kind === "quick-view")!.caveat).toContain("not the article body");
  expect(view.derived.some((entry) => entry.kind === "library-note" && entry.authority === "person-note")).toBe(true);
  // Understanding is a model reading with cited evidence ids, not a fifth material kind.
  expect(view.reading?.status).toBe("complete");
  expect(view.reading?.claims.find((claim) => claim.field === "conclusion")?.quotedEvidenceIds).toEqual(["e1"]);
  expect(view.derived.some((entry) => entry.kind === "understanding" && entry.authority === "model-reading")).toBe(true);
  expect(view.availability.local).toBe("content");
  expect(view.availability.recall).toBe("enabled");
  expect(view.version).toBe(String(world.source.updatedAt || world.source.createdAt));
});

test("cross-day search finds the source by body, DOI and a broken Han line, without a root id", () => {
  const world = fixture();
  const bodyHit = searchResearchSources("泛基因组", world.grant);
  expect(bodyHit.status).toBe("complete");
  expect(bodyHit.hits).toHaveLength(1);
  expect(bodyHit.hits[0]!.sourceId).toBe(world.source.id);
  expect(bodyHit.hits[0]!.snippet).toContain("图结构泛基因组");
  expect(bodyHit.hits[0]!.snippet).not.toMatch(/^https?:\/\//);
  expect(bodyHit.hits[0]!.material).toBe("wechat-body");

  const piggy = searchResearchSources("PiggyBac", world.grant);
  expect(piggy.hits[0]!.sourceId).toBe(world.source.id);
  expect(piggy.hits[0]!.snippet).toContain("PiggyBac");

  const number = searchResearchSources("453", world.grant);
  expect(number.hits[0]!.sourceId).toBe(world.source.id);
  expect(number.hits[0]!.snippet).toContain("453");

  const doi = searchResearchSources(DOI, world.grant);
  expect(doi.hits[0]!.sourceId).toBe(world.source.id);
  expect(doi.hits[0]!.material).toBe("bibliographic");
  expect(doi.hits[0]!.snippet).toContain(DOI);

  // The author abstract and the local content artifact are separate readable materials.
  const abstract = searchResearchSources("construction reveals", world.grant);
  expect(abstract.hits[0]!.sourceId).toBe(world.source.id);
  expect(abstract.hits[0]!.material).toBe("author-abstract");
  expect(abstract.hits[0]!.snippet).toContain("Pangenome graph");
  const artifact = searchResearchSources("群体频率", world.grant);
  expect(artifact.hits[0]!.sourceId).toBe(world.source.id);
  expect(artifact.hits[0]!.snippet).toContain("群体频率");

  // The source has no rootId, so a conversation grant must reach it through its binding.
  const task = db().task(world.taskId)!;
  const limited = narrowGrant(grantForTask(task), { scopes: [`conv:${task.rootId || task.id}`] });
  const scoped = searchResearchSources("泛基因组", limited);
  expect(scoped.hits.map((hit) => hit.sourceId)).toEqual([world.source.id]);
});

test("history answers from the body and the cross-day abstract, not only the title", () => {
  const world = fixture();
  const read = readPersonalHistory("泛基因组", grantForContext(null, "full"));
  const item = read.items.find((candidate) => candidate.title === "A graph-based mobilome survey of insertion elements");
  expect(item).toBeDefined();
  expect(item!.activities.some((activity) => activity.row === world.abstractRow && activity.coverage === "abstract")).toBe(true);
  expect(item!.activities.some((activity) => activity.row === world.quickRow)).toBe(true);
  expect(item!.activities.some((activity) => activity.row === world.personRow)).toBe(true);
  expect(item!.fields?.abstract?.value).toContain("Pangenome graph");
  // The paper title and DOI are recovered even though the title never names the asked subject.
  expect(item!.identity).toEqual({ kind: "doi", value: DOI, verified: true });
});

test("a saved DOI survives the planner short-circuit and reaches the Host evidence section", async () => {
  const world = fixture();
  const { associativeRecall, renderAssociativeContext } = await import("../src/knowledge/associative");
  const previous = process.env.VICBOT_ASSOCIATIVE_RECALL;
  try {
    process.env.VICBOT_ASSOCIATIVE_RECALL = "1";
    const result = await associativeRecall({ query: DOI + " 这篇文章是什么？", grant: world.grant, allowModel: false });
    expect(result.shortCircuit).toBe("bibliographic");
    expect(result.used.calls).toBe(0);
    expect(result.hits.some(hit => hit.id === "source:" + world.source.id)).toBeTrue();
    expect(renderAssociativeContext(result)).toContain("A graph-based mobilome survey");
  } finally {
    if (previous === undefined) delete process.env.VICBOT_ASSOCIATIVE_RECALL;
    else process.env.VICBOT_ASSOCIATIVE_RECALL = previous;
  }
});

test("retrieval returns the matched body passage, not the URL", () => {
  const world = fixture();
  const result = retrieve("泛基因组", "paper", world.grant);
  const source = result.hits.find((hit) => hit.kind === "source" && hit.id === `source:${world.source.id}`);
  expect(source).toBeDefined();
  expect(source!.title).toBe("A graph-based mobilome survey of insertion elements");
  expect(source!.snippet).toContain("图结构泛基因组");
  expect(source!.snippet).toContain("PiggyBac");
  expect(source!.snippet).not.toMatch(/^https?:\/\//);
  expect(source!.why).toContain("泛基");
});

test("historical local evidence is associated without writing a binding or a memory", () => {
  const world = fixture();
  const read = researchSource(world.source.id, world.grant);
  const rows = read.source!.activities.map((activity) => activity.row).filter((row): row is number => row != null);
  expect(rows).toContain(world.abstractRow);
  expect(rows).toContain(world.quickRow);
  expect(rows).toContain(world.personRow);
  expect(read.source!.activities.find((activity) => activity.row === world.abstractRow)!.kind).toBe("abstract-read");
  expect(read.source!.activities.find((activity) => activity.row === world.quickRow)!.kind).toBe("preview");
  // No article_message row was created by the read and no long-term note appeared.
  const bindings = db().db.query("SELECT COUNT(*) AS n FROM article_message WHERE source_id=?").get(world.source.id) as { n: number };
  expect(bindings.n).toBe(2);
  expect((db().db.query("SELECT COUNT(*) AS n FROM memory_candidates").get() as { n: number }).n).toBe(0);
});

test("an unbound abstract row from an earlier day is associated by its title", () => {
  const world = fixture();
  db().db.query("DELETE FROM article_message WHERE row_id=?").run(world.abstractRow);
  const read = researchSource(world.source.id, world.grant);
  const abstract = read.source!.materials.find((material) => material.kind === "author-abstract");
  expect(abstract?.text).toContain("Pangenome graph construction");
  expect(abstract?.locator.row).toBe(world.abstractRow);
  expect(read.source!.activities.some((activity) => activity.row === world.abstractRow && activity.kind === "abstract-read")).toBe(true);
  const search = searchResearchSources("construction reveals", world.grant);
  expect(search.hits[0]!.sourceId).toBe(world.source.id);
  expect(search.hits[0]!.material).toBe("author-abstract");
});

test("a disabled source is refused, not silently empty", () => {
  const world = fixture();
  updateSource(world.source.id, {
    articleMemory: { status: "disabled", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null },
  });
  const read = researchSource(world.source.id, world.grant);
  expect(read.ok).toBe(false);
  expect(read.status).toBe("disabled");
  expect(read.source).toBeNull();
  const search = searchResearchSources("泛基因组", world.grant);
  expect(search.hits).toHaveLength(0);
  expect(search.status).toBe("partial");
  expect(search.gaps.join(" ")).toContain("recall disabled");
  expect(retrieve("泛基因组", "paper", world.grant).hits.some((hit) => hit.kind === "source")).toBe(false);
});

test("a source outside the grant is denied and another conversation grant cannot reach it", () => {
  const world = fixture();
  const other = grantForContext(null, "full");
  const otherTask = createTask({ title: "另一个对话", goal: "无关任务", route: "explore", effort: "quick" });
  const limited = narrowGrant(other, { scopes: [`conv:${otherTask.id}`] });
  const read = researchSource(world.source.id, limited);
  expect(read.ok).toBe(false);
  expect(read.status).toBe("denied");
  const search = searchResearchSources("泛基因组", limited);
  expect(search.hits).toHaveLength(0);
  expect(search.status).toBe("denied");
  expect(search.refused.join(" ")).toContain("no saved source");
});

test("a changed row is reported by version, and the old locator is not returned", () => {
  const world = fixture();
  const before = researchSource(world.source.id, world.grant).source!;
  const updated = updateSource(world.source.id, { title: "更新后的标题" });
  expect(String(updated.updatedAt || updated.createdAt)).not.toBe(before.version);
  const after = researchSource(world.source.id, world.grant).source!;
  expect(after.version).toBe(String(updated.updatedAt || updated.createdAt));
  expect(after.title).toBe("A graph-based mobilome survey of insertion elements");
  expect(before.version).not.toBe(after.version);
  expect(before.fingerprint).not.toBe(after.fingerprint);
});

test("a withdrawn abstract row is no longer material", () => {
  const world = fixture();
  db().db.query("UPDATE thread SET delivery='suppressed' WHERE id=?").run(world.abstractRow);
  const read = researchSource(world.source.id, world.grant);
  expect(read.source!.materials.some((material) => material.kind === "author-abstract")).toBe(false);
  expect(read.source!.activities.some((activity) => activity.row === world.abstractRow)).toBe(false);
});

test("the personal scope sees an unbound source, and a conversation grant does not", () => {
  const source = saveSource({ url: "https://example.org/personal-only", title: "Personal only" }).item;
  const personal = grantForContext(null, "full");
  expect(personal.scopes).toContain(personalScope(personal.userId));
  expect(researchSource(source.id, personal).ok).toBe(true);
  const task = createTask({ title: "对话", goal: "无关", route: "explore", effort: "quick" });
  const limited = narrowGrant(grantForTask(task), { scopes: [`conv:${task.rootId || task.id}`] });
  expect(researchSource(source.id, limited).ok).toBe(false);
});

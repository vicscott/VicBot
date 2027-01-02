import { beforeEach, expect, test } from "bun:test";
import { parseArticleContent, parseWechatMetadata, extractJsonObject } from "../src/article-parser";
import { ARTICLE_LIMITS, articleParagraphs, articleTextSections, emptyArticleRecord, makeArticleEvidence, readArticleArtifact, storeArticleContent } from "../src/article-store";
import { HOME } from "../src/config";
import { Store, useStore } from "../src/store";

const url = "https://mp.weixin.qq.com/s/article-test";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

test("extracts structured article metadata, academic metadata and bounded evidence", () => {
  const html = `<!doctype html><html><head>
    <title>微信页面标题</title>
    <meta property="og:title" content="公众号文章标题">
    <meta name="description" content="文章摘要">
    <meta name="citation_title" content="A real academic paper">
    <meta name="citation_author" content="Ada Lovelace">
    <meta name="citation_author" content="Grace Hopper">
    <meta name="citation_doi" content="10.1234/example.2026">
    <meta name="citation_pmid" content="12345678">
    <meta name="citation_publication_date" content="2026-01-02">
    <meta name="citation_journal_title" content="Journal of Tests">
    <meta name="citation_volume" content="12">
    <meta name="citation_issue" content="3">
    <meta name="citation_firstpage" content="40">
    <meta name="citation_lastpage" content="49">
    <script>var ct = "1767312000"; var nickname = "测试公众号"; var msg_author = "文章作者";</script>
    </head><body><div id="js_content">
    <h1>研究问题</h1><p>我们研究检索证据如何改善回答，并验证召回质量是否影响结论。</p>
    <h1>方法</h1><p>研究使用一个公开数据集，对每个问题比较两种检索方法，并报告准确率。</p>
    <h1>结果</h1><p>新方法在相同数据上将准确率从百分之六十提高到百分之七十五。</p>
    <h1>结论</h1><p>证据选择是影响检索质量的重要因素，研究结果仍需外部验证。</p>
    <h1>局限性</h1><p>研究仅使用英文数据，尚未覆盖中文和专业领域。</p>
    <p>点击关注，编辑：小明，审核：小红</p>
    </div></body></html>`;
  const parsed = parseArticleContent(html, url);
  expect(parsed.record.metadata).toMatchObject({
    title: "公众号文章标题",
    accountName: "测试公众号",
    author: "文章作者",
    description: "文章摘要",
    publishedAt: new Date(1_767_312_000_000).toISOString(),
    articleType: "post",
  });
  expect(parsed.record.paper).toMatchObject({
    title: "A real academic paper",
    authors: ["Ada Lovelace", "Grace Hopper"],
    doi: "10.1234/example.2026",
    pmid: "12345678",
    year: 2026,
    venue: "Journal of Tests",
    volume: "12",
    issue: "3",
    pages: "40",
  });
  expect(parsed.record.evidence.length).toBeGreaterThanOrEqual(5);
  expect(parsed.record.evidence.map((item) => item.id)).toEqual(parsed.record.evidence.map((_, index) => `e${index + 1}`));
  expect(parsed.record.evidence.some((item) => item.section.includes("结论"))).toBe(true);
  expect(parsed.record.evidence.some((item) => item.section.includes("局限"))).toBe(true);
  expect(parsed.text).toContain("准确率");
  expect(parsed.text).not.toContain("点击关注");
  expect(parsed.text).not.toContain("编辑：小明");
});

test("a WeChat title is never promoted to an academic title, and scripts remain data", () => {
  const html = `<html><head><meta property="og:title" content="WeChat commentary"><meta property="og:description" content="Summary"></head>
    <body><div id="js_content"><script>globalThis.__articleExecuted = true; throw new Error("must not run")</script><p>${"证据内容".repeat(60)}</p></div></body></html>`;
  const parsed = parseArticleContent(html, url);
  expect(parsed.record.metadata.title).toBe("WeChat commentary");
  expect(parsed.record.paper).toBeNull();
  expect((globalThis as unknown as { __articleExecuted?: boolean }).__articleExecuted).toBeUndefined();
  expect(parsed.text).not.toContain("must not run");
  expect(parsed.record.evidence).toHaveLength(1);
});

test("article bylines and publication dates do not become academic-paper metadata", () => {
  const parsed = parseArticleContent(`<html><head>
    <meta property="og:title" content="WeChat commentary">
    <meta name="author" content="Article author">
    <meta name="byl" content="Article byline">
    <meta property="article:published_time" content="2026-02-03">
    </head><body><div id="js_content"><p>${"公众号正文没有论文元数据".repeat(40)}</p></div></body></html>`, url);
  expect(parsed.record.metadata.author).toBe("Article author");
  expect(parsed.record.paper).toBeNull();
});

test("academic publication dates do not become article publication dates", () => {
  const parsed = parseArticleContent(`<html><head>
    <meta property="og:title" content="WeChat commentary">
    <meta name="citation_publication_date" content="2020-01-02">
    </head><body><div id="js_content"><p>${"公众号正文没有标注自己的发布时间。".repeat(30)}</p></div></body></html>`, url);
  expect(parsed.record.paper).toBeNull();
  expect(parsed.record.metadata.publishedAt).toBeNull();
});

test("error pages, empty pages and forwarded-card fallback stay bounded", () => {
  expect(parseArticleContent("", url, "Title: 卡片标题\n一段中文描述").record.metadata.title).toBe("卡片标题");
  const stub = parseArticleContent(`<html><head><title>参数错误</title></head><body><div id="js_content"><p>参数错误</p></div></body></html>`, url);
  expect(stub.record.evidence).toEqual([]);
  expect(() => parseArticleContent("", "file:///tmp/x")).not.toThrow();
});

test("evidence keeps bounded section coverage and artifact paths stay inside the source directory", () => {
  const sections = Array.from({ length: 30 }, (_, index) => ({ section: `section-${index}`, text: `section-${index}-${"x".repeat(ARTICLE_LIMITS.evidenceChars + 10)}` }));
  const evidence = makeArticleEvidence(sections, url);
  expect(evidence).toHaveLength(ARTICLE_LIMITS.maxEvidence);
  expect(new Set(evidence.map((item) => item.section)).size).toBe(16);
  const artifacts = storeArticleContent("lib_abcdef1234", "saved text", "<p>saved html</p>", url);
  expect(artifacts.textPath.startsWith("/")).toBe(false);
  expect(readArticleArtifact("lib_abcdef1234", artifacts.textPath)).toContain("saved text");
  expect(() => readArticleArtifact("lib_abcdef1234", `${HOME}/outside.txt`)).toThrow("invalid article artifact path");
});

test("structured JSON extraction tolerates tags, fences and verdicts without swallowing them", () => {
  const answer = JSON.stringify({ researchQuestion: "问题", conclusions: [], nested: { text: "brace } in text" } });
  expect(extractJsonObject(`<article-understanding>${answer}</article-understanding><verdict>{"decision":"pass"}</verdict>`)).toMatchObject({ researchQuestion: "问题" });
  expect(extractJsonObject(`\`\`\`json\n${answer}\n\`\`\`\n<verdict>{"decision":"pass"}</verdict>`)).toMatchObject({ researchQuestion: "问题" });
  expect(extractJsonObject(`Here is the reading:\n${answer}\n<verdict>{"decision":"pass"}</verdict>`)).toMatchObject({ researchQuestion: "问题" });
  expect(() => extractJsonObject(`{"unfinished":`)).toThrow("incomplete JSON");
});

test('code and article markup inside a JSON string stay in the outer response', () => {
  const result = { candidateReply: '```ts\nfunction merge() { return []; }\n```\n```json\n{"web":true}\n```\n<verdict>literal</verdict><article-understanding>{}</article-understanding>', execution: { web: false } };
  const json = JSON.stringify(result);
  for (const raw of [json, `${json}\n<verdict>{"decision":"pass"}</verdict>`, '```json\n' + json + '\n```']) {
    expect(extractJsonObject(raw)).toEqual(result);
  }
  expect(() => extractJsonObject(json.slice(0,-1))).toThrow('incomplete JSON');
});

test("metadata parser handles absent optional values without crashing", () => {
  const metadata = parseWechatMetadata("<html><head></head><body></body></html>");
  expect(metadata.title).toBeNull();
  expect(metadata.articleType).toBe("unknown");
  expect(emptyArticleRecord().understanding.status).toBe("pending");
});

test("academic bodies, corresponding authors and institutions are parsed separately", () => {
  const parsed = parseArticleContent(`<html><head>
    <meta name="citation_title" content="Precision functional imaging in infants">
    <meta name="citation_author" content="Julia Moser">
    <meta name="citation_author" content="Grace Hopper">
    <meta name="citation_author_institution" content="Masonic Institute for the Developing Brain, University of Minnesota">
    <meta name="citation_publication_date" content="2026-12-08">
    </head><body><div class="c-article-body"><section><h2>Abstract</h2>
    <p>We compared infant functional mapping at 3 T and 7 T in six participants during natural sleep.</p>
    </section><section><h2>Results</h2><p>Four infants entered the stability comparison and reached comparable map stability.</p>
    </section></div><p id="corresponding-author-list"><a href="mailto:test@example.org">Julia Moser</a></p></body></html>`, "https://www.nature.com/articles/test");
  expect(parsed.record.metadata.title).toBe("Precision functional imaging in infants");
  expect(parsed.record.paper).toMatchObject({
    firstAuthor: "Julia Moser",
    correspondingAuthors: ["Julia Moser"],
    firstAffiliation: "Masonic Institute for the Developing Brain, University of Minnesota",
    year: 2026,
  });
  expect(parsed.record.evidence.some((item) => item.section.includes("Results") && item.text.includes("Four infants"))).toBe(true);
});

test("WeChat object properties provide account, author and publication metadata without UI labels", () => {
  const parsed = parseArticleContent(`<html><head><meta property="og:title" content="WeChat commentary"></head><body>
    <a id="js_name">脑知社</a><span id="js_author_name">点击蓝字关注👉</span>
    <script>const item = { title: 'WeChat commentary', create_time: '2026-12-07 08:00', cdn_url: 'https://example.org/cover.jpg', alias: 'gh_test', author: '点击蓝字关注👉', summary: '文章摘要' };</script>
    <div id="js_content"><p>${"公众号正文介绍了研究问题、方法和数据。".repeat(30)}</p></div></body></html>`, url);
  expect(parsed.record.metadata).toMatchObject({ title: "WeChat commentary", accountName: "脑知社", accountAlias: "gh_test", description: "文章摘要", articleType: "post" });
  expect(parsed.record.metadata.author).toBeNull();
  expect(parsed.record.metadata.publishedAt).not.toBeNull();
});

test("long PDF evidence preserves samples, limitations and quantitative results", () => {
  const sections = [
    { name: "Abstract", text: "We compare precision mapping and functional connectivity in infants using multi-echo fMRI at 3 T and 7 T." },
    { name: "Introduction", text: "Infant imaging is limited by small brains, motion during sleep and the need for repeatable functional maps." },
    { name: "Methods", text: "We studied six infants aged 5-12 weeks old during natural sleep. All infants were always scanned in a fixed order, with 3 T first and 7 T second. The acquisition parameters differed between field strengths." },
    { name: "Results", text: "Four infants (PB016, PB020, PB021 and PB022) entered the stability comparison. For PB022, 4 min of 7 T data was sufficient. Across these infants, about 3-8 min of 7 T data reached the stability of each infant's 10 min 3 T data." },
    { name: "Discussion", text: "The within-infant comparison reduces between-subject variance, but the fixed order and different parameters confound attribution to field strength alone. The small sample cannot establish rare safety outcomes." },
    ...Array.from({ length: 24 }, (_, index) => ({ name: `Methods ${index + 1}`, text: `Additional protocol detail ${index + 1}: ${"acquisition and analysis parameters were recorded for reproducibility. ".repeat(5)}` })),
  ];
  const text = sections.map((section) => `${section.name}\n${section.text}`).join("\n\n");
  expect(articleTextSections(text).map((section) => section.name)).toContain("Results");
  expect(articleParagraphs(text).length).toBeGreaterThan(5);
  const evidence = makeArticleEvidence(sections.map((section) => ({ section: section.name, text: section.text })), "https://example.org/paper.pdf");
  const all = evidence.map((item) => item.text).join("\n");
  expect(all).toContain("six infants aged 5-12 weeks old");
  expect(all).toContain("always scanned in a fixed order");
  expect(all).toContain("Four infants (PB016, PB020, PB021 and PB022)");
  expect(all).toContain("3-8 min");
  expect(all).toContain("4 min");
  expect(all).toContain("confound attribution");
});

test("long PDF evidence keeps subject-level comparison criteria and minute-level stability results", () => {
  const results = "We compared PB016, PB020, PB021 and PB022, which were the subjects with more than 20 min of low motion data in both acquisitions. The stability achieved with 10 minutes of 3 T data was reached with only 3-8 min of 7 T data.";
  const sections = [
    { name: "Introduction", text: "Precision functional mapping compares network layout within one person rather than across unrelated participants." },
    { name: "Methods", text: "Six infants underwent multi-echo fMRI at 3 T and 7 T during natural sleep." },
    { name: "Results", text: results },
    { name: "Discussion", text: "The fixed scan order and different acquisition parameters confound attribution to field strength alone." },
    ...Array.from({ length: 30 }, (_, index) => ({ name: `Protocol ${index + 1}`, text: `${"Acquisition and preprocessing parameters were recorded for reproducibility. ".repeat(8)} Detail ${index + 1}.` })),
  ];
  const text = sections.map((section) => `${section.name}\n${section.text}`).join("\n\n");
  const evidence = makeArticleEvidence(sections.map((section) => ({ section: section.name, text: section.text })), "https://example.org/paper.pdf");
  const all = evidence.map((item) => item.text).join("\n");
  expect(all).toContain("PB016, PB020, PB021 and PB022");
  expect(all).toContain("more than 20 min");
  expect(all).toContain("3-8 min");
  expect(all).toContain("Six infants");
  expect(all).toContain("fixed scan order");
});

test("a DOI stops where its token stops, not where the escaped markup begins", () => {
  // WeChat serves links JS-escaped, so the bytes after a DOI are markup to the page and plain text to
  // a regex. A DOI that swallows them resolves to nothing.
  const html = `<html><head><title>一篇公众号文章</title></head><body><div id="js_content">
    <p>原文链接：Nature Reviews Neuroscience，DOI 10.1038/s41583-026-01093-7\\x3c/span\\x3e\\x3c/p\\x3e\\x3cp
    这篇综述重新审视了经典环路模型，并讨论了连接组学证据带来的修正。</p>
    </div></body></html>`;
  const parsed = parseArticleContent(html, url);
  expect(parsed.record.paper?.doi).toBe("10.1038/s41583-026-01093-7");
});

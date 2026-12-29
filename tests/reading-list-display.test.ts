import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { longView, looksLikeReadingList, readingListSections } from "../ui/longview";

/**
 * A reading-history or Library answer is a list, not an essay.
 *
 * The abstract path treated a list as one paragraph whose "leading sentence" is its first item, so the
 * chat showed `1. first title (另 N 项)` — the titles, the answer's own numbers and the sources, which
 * are the content of the answer, were exactly what it hid. These fixtures are the lines
 * `renderHistory`/`renderLibrary`/`renderSnapshotList` produce, so the reader is tested against the
 * shape the engine actually writes rather than against a convenient one.
 *
 * No DOM here: the decision (which shape an answer opens as, and what each row carries) is the part
 * worth pinning down, and it is pure. The row renderer and its bounded scroll box are checked where
 * they live, in `ui/features/thread/answer.ts` and `ui/features/thread/thread.css`.
 */

const HISTORY = [
  "我找到 2 项与你问的主题直接相关的记录：",
  "1. 精神疾病多基因风险与脑结构异常（Cell, 2024） — 你保存过（资料库 s_1）；VicBot 获取过（资料库 s_1），全文",
  "2. 精神疾病脑图谱研究 — 你讨论过（消息 #42）",
  "",
  "另有背景或间接相关的记录：",
  "3. 精神疾病脑回路综述 — VicBot 在回答中提过（消息 #51）",
  "",
  "上次的推荐（推荐不等于你读过）：",
  "4. Smith et al., Cell 2023：精神疾病遗传风险（消息 #61）",
  "",
  "依据：消息 #42、消息 #51",
].join("\n");

const LIBRARY = [
  "资料库共 13 条：",
  ...Array.from({ length: 13 }, (_, i) => `${i + 1}. 已保存文献 ${i + 1}（Cell, 2024） — 资料库 s_${i + 1} · https://example.org/paper-${i + 1}`),
  "",
  "回复「这 13 条是哪些」查看全部 13 条。",
].join("\n");

// A procedure is a numbered list too. It has no locators and no record count, so the old
// `topic:memory` pointer must not turn it into a list of records.
const PROCEDURE = [
  "结论：按三步走，顺序不能交换。",
  "",
  "## 步骤",
  "1. 先读一遍原始记录，标出所有与结论有关的句子和表格",
  "2. 再标一遍，这一次只看与第一步不同的地方",
  "3. 最后复核，把差异逐条对照原始记录",
  "",
  "## 备注",
  "这套流程把判断推到最后一步，前两步只做记录，两个人独立做完之后可以逐条比较。".repeat(4),
].join("\n");

describe("what a list answer is made of", () => {
  test("every numbered record keeps its own number, title and source", () => {
    const sections = readingListSections(HISTORY);
    expect(sections.map((section) => section.heading)).toEqual([
      "我找到 2 项与你问的主题直接相关的记录：",
      "另有背景或间接相关的记录：",
      "上次的推荐（推荐不等于你读过）：",
    ]);
    expect(sections.flatMap((section) => section.entries)).toEqual([
      { number: 1, title: "精神疾病多基因风险与脑结构异常（Cell, 2024）", source: "你保存过（资料库 s_1）；VicBot 获取过（资料库 s_1），全文" },
      { number: 2, title: "精神疾病脑图谱研究", source: "你讨论过（消息 #42）" },
      { number: 3, title: "精神疾病脑回路综述", source: "VicBot 在回答中提过（消息 #51）" },
      { number: 4, title: "Smith et al., Cell 2023：精神疾病遗传风险", source: "消息 #61" },
    ]);
  });

  test("a Library row splits title from the saved id and URL", () => {
    const [section] = readingListSections(LIBRARY);
    expect(section!.entries).toHaveLength(13);
    expect(section!.entries[0]).toEqual({
      number: 1,
      title: "已保存文献 1（Cell, 2024）",
      source: "资料库 s_1 · https://example.org/paper-1",
    });
    expect(section!.entries.map((entry) => entry.number)).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
  });

  test("recommendations stay a separate run, because a recommendation is not a reading", () => {
    const sections = readingListSections(HISTORY);
    expect(sections.at(-1)!.heading).toContain("推荐不等于你读过");
    expect(sections.at(-1)!.entries[0]!.number).toBe(4);
  });
});

describe("how a list answer opens", () => {
  test("a history answer opens row by row instead of as first item (+N more)", () => {
    const sections = readingListSections(HISTORY);
    for (const width of [390, 1440]) {
      // Without the marker this is the old regression: an abstract that hides every title but one.
      expect(longView(HISTORY, width, "zh").kind).toBe("glance");
      const view = longView(HISTORY, width, "zh", { readingList: sections });
      expect(view.kind).toBe("reading-list");
      expect(view.digest).toBeNull();
      expect(view.sections.flatMap((section) => section.entries).map((entry) => entry.title)).toEqual([
        "精神疾病多基因风险与脑结构异常（Cell, 2024）",
        "精神疾病脑图谱研究",
        "精神疾病脑回路综述",
        "Smith et al., Cell 2023：精神疾病遗传风险",
      ]);
      // The number and the locator are what a follow-up ("open source 3") resolves against.
      expect(view.sections.flatMap((section) => section.entries).map((entry) => entry.number)).toEqual([1, 2, 3, 4]);
      expect(view.sections.flatMap((section) => section.entries).every((entry) => entry.source.length > 0)).toBe(true);
    }
  });

  test("a 13-item Library list shows all 13 titles and source ids", () => {
    const view = longView(LIBRARY, 390, "zh", { readingList: readingListSections(LIBRARY) });
    expect(view.kind).toBe("reading-list");
    const entries = view.sections.flatMap((section) => section.entries);
    expect(entries).toHaveLength(13);
    for (const [index, entry] of entries.entries()) expect(entry.source).toContain(`资料库 s_${index + 1}`);
    expect(view.whole).toBe(LIBRARY);
  });

  test("a long list retains the search limitation immediately after its final entry", () => {
    const warning = "本次仅完成部分检索。";
    expect(readingListSections(LIBRARY + "\n" + warning).at(-1)?.footer).toContain(warning);
  });

  test("a short list that already fits is printed whole, with no control", () => {
    const short = "资料库共 2 条：\n1. 第一篇 — 资料库 s_1\n2. 第二篇 — 资料库 s_2";
    const view = longView(short, 1440, "zh", { readingList: readingListSections(short) });
    expect(view.kind).toBe("full");
    expect(view.whole).toBe(short);
  });

  test("an ordinary long report keeps its abstract and its preview", () => {
    const report = [
      "**Conclusion:** ABCD and Generation R are both workable; start with ABCD.",
      "",
      "## ABCD Study",
      "ABCD follows 11,880 children from age nine with MRI every two years, and access goes through the NIH data archive after a signed data use certificate, which usually takes four to six weeks. ".repeat(3),
      "",
      "## Generation R",
      "Generation R is a Rotterdam birth cohort with imaging at 6, 10 and 13, and it asks for a one-page proposal and a Dutch collaborator before the management team approves the request. ".repeat(3),
      "",
      "Overall, apply to ABCD now and talk to Generation R in parallel.",
    ].join("\n");
    expect(longView(report, 390, "en").kind).toBe("glance");
    const prose = "The comparison turned on three things that are easy to miss when the papers are read quickly. ".repeat(8);
    expect(longView(prose, 390, "en").kind).toBe("preview");
  });

  test("an extremely long list stays one bounded, scrollable run", () => {
    const long = [
      "资料库共 400 条：",
      ...Array.from({ length: 400 }, (_, i) => `${i + 1}. 已保存文献 ${i + 1} — 资料库 s_${i + 1}`),
    ].join("\n");
    const view = longView(long, 390, "zh", { readingList: readingListSections(long) });
    expect(view.kind).toBe("reading-list");
    expect(view.sections.flatMap((section) => section.entries)).toHaveLength(400);
    // Every row is present in the list; the stylesheet bounds the box so it does not become the page.
    const style = readFileSync(join(import.meta.dir, "..", "ui", "features/thread/thread.css"), "utf8");
    const rule = style.slice(style.indexOf(".records {"), style.indexOf("}", style.indexOf(".records {")));
    expect(rule).toContain("max-height");
    expect(rule).toContain("overflow-y: auto");
  });
});

describe("the topic:memory history this must keep working", () => {
  test("a historical reading list is recognised, even without the new marker", () => {
    expect(looksLikeReadingList(HISTORY)).toBe(true);
    expect(looksLikeReadingList(LIBRARY)).toBe(true);
  });

  test("a remembered procedure is not mistaken for a list of sources", () => {
    expect(looksLikeReadingList(PROCEDURE)).toBe(false);
    expect(readingListSections(PROCEDURE).flatMap((section) => section.entries).some((entry) => entry.source)).toBe(false);
  });

  test("a one-record history still counts, while a memory choice list does not", () => {
    const single = "我找到 1 项与你问的主题直接相关的记录：\n1. 唯一一篇（Cell, 2024） — 你保存过（资料库 s_9）";
    expect(looksLikeReadingList(single)).toBe(true);
    // A memory-turn choice list numbers conversations but names no source.
    const choice = ["你指的是哪一条？", "1. 精神疾病脑图谱研究 · 2025-01-02", "2. 精神疾病脑回路综述 · 2024-12-01"].join("\n");
    expect(looksLikeReadingList(choice)).toBe(false);
  });
});

describe("the interface wiring", () => {
  const source = readFileSync(join(import.meta.dir, "..", "ui", "features/thread/answer.ts"), "utf8");

  test("current and historic lists are recognised and rendered as records", () => {
    expect(source).toContain('topic === "topic:reading-list"');
    expect(source).toContain('topic === "topic:memory" && looksLikeReadingList(text)');
    expect(source).toContain('view.kind === "reading-list" ? records(view.sections)');
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { ATTACHMENTS, asksToReadPage, findSection, promptsForTurn, sectionAsks } from "../src/attachments";
import { ATTACHMENT_DIR } from "../src/config";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
});

afterEach(() => {
  ATTACHMENTS.maxSectionChars = 900;
  ATTACHMENTS.maxSectionsPerTurn = 2;
});

/** A file claimed by a conversation, with the page text it would have been given. */
function claim(id: string, rootId: string, pages: string[], at: number): string {
  const text = pages.join("\n\n");
  db().putAttachment({
    id,
    sha256: (id + "-digest").padEnd(64, "0").slice(0, 64),
    name: id + ".pdf",
    mime: "application/pdf",
    bytes: 10,
    device: "local",
    status: "ready",
    pages: pages.length,
    text,
    textChars: text.length,
    textTruncated: false,
    error: null,
    taskId: "t_" + id,
    rootId,
    createdAt: at,
    updatedAt: at,
  });
  db().finishAttachment(id, { status: "ready", pages: pages.length, text, textChars: text.length, textTruncated: false, error: null, pageText: pages });
  return id;
}

const ALPHA = [
  "ALPHA-TITLE\nAbstract\nWe studied two cohorts.\n",
  "ALPHA-INTRO\nBackground text about the question.\n",
  "2 Methods\nWe used TUKEY correction with n=118.\nArtefacts 017 were kept.\n",
  "3 Results\nTable one reports the primary outcome.\n",
];
/** A journal PDF whose first page has no "摘要" line: title, authors, then body text. */
const NO_HEADING = [
  "Placental genomic risk scores and early neurodevelopmental outcomes\nPlaceholder Author, Second Author, Third Author\nDepartment of Obstetrics, Example University\nWe analyzed two cohorts of pregnancies to test whether placental genomic\npredictors help to detect early risk for neurodevelopmental disorders.\n",
  "NO-HEADING-CONTINUED\nThe rest of the report, with no abstract line anywhere.\n",
];
const BRAVO = [
  "BRAVO-TITLE\nAbstract\nA validation report.\n",
  "BRAVO-INTRO\nWhy we repeated it.\n",
  "Methods\nWe applied BONFERRONI correction with n=205.\nThree cases were excluded.\n",
];

describe("sectionAsks", () => {
  test("a document and a section have to be named together", () => {
    expect(sectionAsks("这两篇论文的方法和昨天定的方案有何区别？").map((a) => a.key)).toEqual(["methods"]);
    expect(sectionAsks("第 2 份论文的摘要写了什么").map((a) => a.key)).toEqual(["abstract"]);
    // No document is being talked about: this is a question about our own work.
    expect(sectionAsks("昨天的方案和我们用的方法有什么区别")).toEqual([]);
    expect(sectionAsks("把这个方法记下来")).toEqual([]);
  });
});

describe("asksToReadPage", () => {
  test("a page tied to a file, or a page whose content is asked for, is a read", () => {
    expect(asksToReadPage("比较第 1 份第 3 页与第 2 份第 4 页")).toBe(true);
    expect(asksToReadPage("第 4 页讲了什么？")).toBe(true);
    expect(asksToReadPage("第 4 页的表格说明了什么")).toBe(true);
  });

  test("a memory question that mentions a page is not a read", () => {
    expect(asksToReadPage("昨天第 4 页讨论后定了什么方案？")).toBe(false);
    expect(asksToReadPage("第 4 页那次讨论最后决定了什么")).toBe(false);
  });
});

describe("findSection", () => {
  test("the section is found by its own heading, with the page it starts on", () => {
    const { found } = findSection(ALPHA, { key: "methods", label: "方法" });
    expect(found?.page).toBe(3);
    expect(found?.pageEnd).toBe(3);
    expect(found?.text).toContain("TUKEY correction with n=118");
    // The next heading stops the section, so the result is not read as the whole paper.
    expect(found?.text).not.toContain("Table one");
  });

  test("a table-of-contents entry is not a section", () => {
    const toc = ["Contents\n2 Methods .... 3\n3 Results .... 4\n", "Body text with no heading.\n"];
    const { found, tocOnly } = findSection(toc, { key: "methods", label: "方法" });
    expect(found).toBeNull();
    expect(tocOnly).toBe(true);
  });

  test("a sentence that mentions methods is not a heading", () => {
    const prose = ["Abstract\nWe report one cohort.\n", "The methods were described in an earlier paper.\n"];
    expect(findSection(prose, { key: "methods", label: "方法" }).found).toBeNull();
  });

  test("the abstract is found where it has a heading", () => {
    const { found } = findSection(ALPHA, { key: "abstract", label: "摘要" });
    expect(found?.page).toBe(1);
    expect(found?.text).toContain("We studied two cohorts");
  });

  test("a paper with no abstract line has none, even though page 1 opens it", () => {
    // Two of the sampled journal PDFs print no "摘要" heading at all. Guessing page 1 would be
    // inventing a section the paper does not label, so nothing is returned.
    const { found, tocOnly } = findSection(NO_HEADING, { key: "abstract", label: "摘要" });
    expect(found).toBeNull();
    expect(tocOnly).toBe(false);
  });
});

describe("promptsForTurn with a section request", () => {
  test("both papers' methods are read, each from its own pages", () => {
    claim("paper-alpha", "r_sec", ALPHA, 1_000);
    claim("paper-bravo", "r_sec", BRAVO, 2_000);
    const turn = promptsForTurn("r_sec", "这两篇论文的方法和昨天定的方案有何区别？");
    expect(turn.pages.map((p) => [p.fileIndex, p.section, p.page, p.pageEnd])).toEqual([
      [1, "方法", 3, 3],
      [2, "方法", 3, 3],
    ]);
    expect(turn.pages[0]!.text).toContain("TUKEY");
    expect(turn.pages[0]!.text).not.toContain("BONFERRONI");
    expect(turn.pages[1]!.text).toContain("BONFERRONI");
    expect(turn.pages[0]!.version).not.toBe(turn.pages[1]!.version);
    expect(turn.pageNotes).toEqual([]);
  });

  test("an abstract-only file is a gap, not the opening of the other paper", () => {
    claim("paper-alpha", "r_only", ALPHA, 1_000);
    claim("abstract-only", "r_only", ["SHORT PAPER\nAbstract\nOnly the abstract is available.\n"], 2_000);
    const turn = promptsForTurn("r_only", "这两篇论文的方法有何区别？");
    expect(turn.pages.map((p) => p.fileIndex)).toEqual([1]);
    const gap = turn.pageNotes.join(" ");
    expect(gap).toContain("[2] abstract-only.pdf");
    expect(gap).toContain("只有摘要");
    expect(turn.pages[0]!.text).not.toContain("Only the abstract");
  });

  test("an abstract request on a paper without one is a named gap, not page 1", () => {
    claim("no-heading", "r_abs", NO_HEADING, 1_000);
    const turn = promptsForTurn("r_abs", "这篇论文的摘要说了什么？");
    expect(turn.pages).toEqual([]);
    const gap = turn.pageNotes.join(" ");
    expect(gap).toContain("没有找到「摘要」");
    expect(gap).toContain("没有用开头或别的文件代替");
  });

  test("an explicit file number narrows the read to that file", () => {
    claim("paper-alpha", "r_one", ALPHA, 1_000);
    claim("paper-bravo", "r_one", BRAVO, 2_000);
    const turn = promptsForTurn("r_one", "第 2 份论文的方法是什么？");
    expect(turn.pages.map((p) => [p.fileIndex, p.page])).toEqual([[2, 3]]);
  });

  test("a page number wins over a section name", () => {
    claim("paper-alpha", "r_both", ALPHA, 1_000);
    const turn = promptsForTurn("r_both", "第 2 页的方法写了什么？");
    expect(turn.pages.map((p) => [p.page, p.section ?? null])).toEqual([[2, null]]);
    expect(turn.pages[0]!.text).toContain("Background text");
  });

  test("a section request on a file whose heading is only in the contents says so", () => {
    claim("toc-only", "r_toc", ["Contents\n1 Methods .... 3\n", "Body with no heading.\n"], 1_000);
    const turn = promptsForTurn("r_toc", "这篇论文的方法是什么？");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes.join(" ")).toContain("目录里的「方法」条目");
  });
});

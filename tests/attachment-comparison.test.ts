import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { ATTACHMENTS, pageAsks, promptsForTurn, uploadAttachment } from "../src/attachments";
import { ATTACHMENT_DIR } from "../src/config";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { pdfFixture } from "./fixtures/pdf";

const actor = { device: "local", scope: "full" as const };

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
});

afterEach(() => {
  ATTACHMENTS.maxPageChars = 1800;
  ATTACHMENTS.maxPagesPerTurn = 2;
});

/** A file already claimed by a conversation, with the page map and digest it would have been given. */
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

/** Two papers with different methods and different denominators, on different pages. */
const ALPHA = ["ALPHA p1 引言", "ALPHA p2 数据", "ALPHA p3 方法：BH 校正，n=118，伪影 017 保留", "ALPHA p4 结果", "ALPHA p5 讨论", "ALPHA p6 附录"];
const BRAVO = ["BRAVO p1 摘要", "BRAVO p2 样本", "BRAVO p3 测量", "BRAVO p4 方法：Bonferroni 校正，n=205，三例剔除", "BRAVO p5 结果", "BRAVO p6 表格", "BRAVO p7 敏感性", "BRAVO p8 讨论", "BRAVO p9 附录"];

describe("pageAsks", () => {
  test("a file number binds only inside its own clause", () => {
    expect(pageAsks("比较第 1 份第 3 页与第 2 份第 4 页的方法").map((a) => [a.ordinal, a.page])).toEqual([
      [1, 3],
      [2, 4],
    ]);
    expect(pageAsks("file 2 page 4").map((a) => [a.ordinal, a.page])).toEqual([[2, 4]]);
    expect(pageAsks("第 4 页的方法").map((a) => [a.ordinal, a.page])).toEqual([[null, 4]]);
  });
});

describe("two files, two pages", () => {
  beforeEach(() => {
    claim("paper-alpha", "r_pair", ALPHA, 1_000);
    claim("paper-bravo", "r_pair", BRAVO, 2_000);
  });

  test("an explicit pair reads each file's own page and keeps them apart", () => {
    const turn = promptsForTurn("r_pair", "比较第 1 份第 3 页与第 2 份第 4 页的方法，和昨天的方案有何区别？");
    expect(turn.pages.map((p) => [p.fileIndex, p.page, p.pageCount])).toEqual([
      [1, 3, 6],
      [2, 4, 9],
    ]);
    const [alpha, bravo] = turn.pages;
    expect(alpha!.text).toContain("BH 校正，n=118");
    expect(alpha!.text).not.toContain("Bonferroni");
    expect(bravo!.text).toContain("Bonferroni 校正，n=205");
    expect(bravo!.text).not.toContain("BH 校正");
    expect(alpha!.text).not.toContain("ALPHA p4");
    expect(alpha!.id).not.toBe(bravo!.id);
    expect(alpha!.version).not.toBe(bravo!.version);
    expect(turn.pageNotes).toEqual([]);
  });

  test("\"各自第 4 页\" is one page of each file", () => {
    const turn = promptsForTurn("r_pair", "对比这两篇论文各自第 4 页");
    expect(turn.pages.map((p) => [p.fileIndex, p.page])).toEqual([
      [1, 4],
      [2, 4],
    ]);
    expect(turn.pages[0]!.text).toContain("ALPHA p4");
    expect(turn.pages[1]!.text).toContain("BRAVO p4");
  });

  test("one side missing is a gap about that side, and the other side still arrives", () => {
    const turn = promptsForTurn("r_pair", "比较第 1 份第 9 页与第 2 份第 4 页的方法");
    expect(turn.pages.map((p) => [p.fileIndex, p.page])).toEqual([[2, 4]]);
    expect(turn.pageNotes.join(" ")).toContain("[1] paper-alpha.pdf");
    expect(turn.pageNotes.join(" ")).toContain("只有 6 页");
    // The missing side is never filled from the other file or from a neighbouring page.
    expect(turn.pages[0]!.text).not.toContain("ALPHA");
  });

  test("two pages share the budget fairly instead of one taking the ceiling", () => {
    useStore(new Store(":memory:"));
    claim("long-a", "r_fair", ["A".repeat(3000), "A2"], 1_000);
    claim("long-b", "r_fair", ["B".repeat(3000), "B2"], 2_000);
    const turn = promptsForTurn("r_fair", "比较第 1 份第 1 页与第 2 份第 1 页");
    expect(turn.pages.map((p) => [p.text.length, p.limit, p.truncated, p.pageChars])).toEqual([
      [1500, 1500, true, 3000],
      [1500, 1500, true, 3000],
    ]);
    expect(turn.pages.reduce((sum, p) => sum + p.text.length, 0)).toBeLessThanOrEqual(3000);
  });

  test("a third file that is not a PDF is named as the missing side", () => {
    db().putAttachment({
      id: "notes-md",
      sha256: "n".repeat(64),
      name: "notes-md.md",
      mime: "text/markdown",
      bytes: 10,
      device: "local",
      status: "ready",
      pages: null,
      text: "notes",
      textChars: 5,
      textTruncated: false,
      error: null,
      taskId: "t_notes",
      rootId: "r_pair",
      createdAt: 3_000,
      updatedAt: 3_000,
    });
    const turn = promptsForTurn("r_pair", "第 3 份第 1 页写了什么？");
    expect(turn.pages).toEqual([]);
    // Only the PDFs can be read by page, so the third file is not a page target at all.
    expect(turn.pageNotes.join(" ")).toContain("没有第 3 份");
  });

  test("a bare page with two files still asks instead of picking", () => {
    const turn = promptsForTurn("r_pair", "第 4 页讲了什么？");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes.join(" ")).toContain("[1] paper-alpha.pdf");
    expect(turn.pageNotes.join(" ")).toContain("[2] paper-bravo.pdf");
  });

  test("a recollection that names a page opens no file and asks no question", () => {
    // "昨天第 4 页讨论后定了什么方案" is about our own discussion. Reading page 4 would invent a
    // task, and even the ambiguity note ("which file?") answers something nobody asked.
    const turn = promptsForTurn("r_pair", "昨天第 4 页讨论后定了什么方案？");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes).toEqual([]);
    // A read question about the same page is still served by the page path, not suppressed.
    expect(promptsForTurn("r_pair", "第 4 页写了什么？").pageNotes.join(" ")).toContain("没有指明哪一份");
  });
});

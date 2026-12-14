import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { ATTACHMENTS, promptsForTurn, pagesRequested, uploadAttachment } from "../src/attachments";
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

async function uploadPdf(name: string, pages: number): Promise<string> {
  const a = await uploadAttachment(
    new Request("http://127.0.0.1:7420/v1/attachments", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", "content-type": "application/pdf", "x-vicbot-name": encodeURIComponent(name) },
      body: pdfFixture("page text", pages) as unknown as BodyInit,
    }),
    actor,
  );
  return a.id;
}

/** A file already attached to a conversation, with the page map it would have been given. */
function seedClaimed(id: string, rootId: string, pages: string[], at = Date.now()): string {
  const text = pages.join("\n\n");
  db().putAttachment({
    id,
    sha256: id.padEnd(64, "0"),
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

describe("pagesRequested", () => {
  test("reads a page only when the person writes one", () => {
    expect(pagesRequested("第 4 页的方法部分写了什么？")).toEqual([4]);
    expect(pagesRequested("Please summarise page 3 of the paper")).toEqual([3]);
    expect(pagesRequested("see p. 12")).toEqual([12]);
    expect(pagesRequested("这篇论文讲了什么？")).toEqual([]);
    expect(pagesRequested("样本量 n=44 的那个方案")).toEqual([]);
  });

  test("an explicit range is capped instead of expanded without limit", () => {
    expect(pagesRequested("第 4–6 页")).toEqual([4, 5]);
    expect(pagesRequested("pages 2-5")).toEqual([2, 3]);
    ATTACHMENTS.maxPagesPerTurn = 1;
    expect(pagesRequested("第 4 页和第 5 页")).toEqual([4]);
  });

  test("numbers outside a page are not page numbers", () => {
    expect(pagesRequested("第 9999 页")).toEqual([]);
    expect(pagesRequested("第 0 页")).toEqual([]);
    expect(pagesRequested("24 papers were included")).toEqual([]);
  });
});

describe("promptsForTurn", () => {
  test("a named page comes from the file's own page map", async () => {
    const uploaded = await uploadPdf("three.pdf", 3);
    expect(db().attachmentPageText(uploaded).length).toBe(3);
    expect(db().attachmentPageText(uploaded)[1]).toContain("page 2");
    expect(promptsForTurn("r_none", "第 2 页的方法").pages).toEqual([]);
    seedClaimed("paper-alpha", "r_scope", ["first page", "second page", "third page"]);
    const turn = promptsForTurn("r_scope", "第 2 页的方法写了什么？");
    expect(turn.pages.map((p) => p.page)).toEqual([2]);
    expect(turn.pages[0]!.text).toContain("second page");
    expect(turn.pages[0]!.text).not.toContain("third page");
    expect(turn.pages[0]!.pageCount).toBe(3);
    expect(turn.pages[0]!.fileIndex).toBe(1);
    expect(turn.pages[0]!.truncated).toBe(false);
  });

  test("without a page word the turn is unchanged", () => {
    seedClaimed("a1", "r_plain", ["only page"]);
    const turn = promptsForTurn("r_plain", "这篇论文的主要结论是什么？");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes).toEqual([]);
    expect(turn.excerpts.length).toBe(1);
  });

  test("another conversation's file is never read", () => {
    seedClaimed("a2", "r_mine", ["mine page one", "mine page two"]);
    seedClaimed("b2", "r_other", ["other page one", "other page two"]);
    const turn = promptsForTurn("r_mine", "第 2 页");
    expect(turn.pages.map((p) => p.id)).toEqual(["a2"]);
    expect(JSON.stringify(turn.pages)).not.toContain("other");
  });

  test("two files and a bare page number is a question, not a guess", () => {
    seedClaimed("paper-alpha", "r_two", ["alpha one", "alpha two"], 1_000);
    seedClaimed("paper-beta", "r_two", ["beta one", "beta two"], 2_000);
    const turn = promptsForTurn("r_two", "第 2 页的方法是什么？");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes.join(" ")).toContain("2 份文件");
    expect(turn.pageNotes.join(" ")).toContain("paper-alpha.pdf");
    expect(turn.pageNotes.join(" ")).toContain("paper-beta.pdf");
  });

  test("the person's own numbering selects one file", () => {
    seedClaimed("paper-alpha", "r_num", ["alpha one", "alpha two"], 1_000);
    seedClaimed("paper-beta", "r_num", ["beta one", "beta two"], 2_000);
    const second = promptsForTurn("r_num", "第 2 份文件第 2 页的方法是什么？");
    expect(second.pages.map((p) => [p.id, p.fileIndex, p.text])).toEqual([["paper-beta", 2, "beta two"]]);
    const first = promptsForTurn("r_num", "file 1 page 1");
    expect(first.pages.map((p) => [p.id, p.fileIndex])).toEqual([["paper-alpha", 1]]);
    const missing = promptsForTurn("r_num", "第 9 份文件第 1 页");
    expect(missing.pages).toEqual([]);
    expect(missing.pageNotes.join(" ")).toContain("没有第 9 份");
  });

  test("a distinctive name selects one file", () => {
    seedClaimed("placenta-genome", "r_name", ["one", "two"], 1_000);
    seedClaimed("method-notes-2024", "r_name", ["alpha", "beta"], 2_000);
    const turn = promptsForTurn("r_name", "method-notes-2024 第 2 页写了什么？");
    expect(turn.pages.map((p) => [p.id, p.page])).toEqual([["method-notes-2024", 2]]);
  });

  test("a page past the end is reported, not guessed", () => {
    seedClaimed("a3", "r_short", ["one", "two"]);
    const turn = promptsForTurn("r_short", "第 9 页的表格");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes.join(" ")).toContain("只有 2 页");
    expect(turn.pageNotes.join(" ")).toContain("没有第 9 页");
  });

  test("a blank last page still exists", () => {
    seedClaimed("a5", "r_blank", ["one", "two", ""]);
    const turn = promptsForTurn("r_blank", "第 3 页");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes.join(" ")).toContain("第 3 页没有可提取的文字");
    expect(turn.pageNotes.join(" ")).not.toContain("只有 2 页");
  });

  test("a page longer than the ceiling is marked as truncated", () => {
    ATTACHMENTS.maxPageChars = 100;
    seedClaimed("a6", "r_cut", ["x".repeat(500), "y".repeat(500)]);
    const turn = promptsForTurn("r_cut", "第 1 页");
    expect(turn.pages[0]!.text.length).toBe(100);
    expect(turn.pages[0]!.truncated).toBe(true);
  });

  test("pages from a file stored before page text existed say so", () => {
    const now = Date.now();
    db().putAttachment({
      id: "old1",
      sha256: "o".repeat(64),
      name: "old.pdf",
      mime: "application/pdf",
      bytes: 10,
      device: "local",
      status: "ready",
      pages: 5,
      text: "legacy text",
      textChars: 11,
      textTruncated: false,
      error: null,
      taskId: "t_old",
      rootId: "r_old",
      createdAt: now,
      updatedAt: now,
    });
    const turn = promptsForTurn("r_old", "第 2 页");
    expect(turn.pages).toEqual([]);
    expect(turn.pageNotes.join(" ")).toContain("旧附件");
  });

  test("two named pages fit in the turn's budget", () => {
    const long = "x".repeat(1500);
    seedClaimed("a4", "r_budget", [long, long, long]);
    const turn = promptsForTurn("r_budget", "第 1 页和第 2 页");
    const total = turn.pages.reduce((sum, p) => sum + p.text.length, 0);
    expect(turn.pages.length).toBe(2);
    expect(total).toBeLessThanOrEqual(3600);
  });
});

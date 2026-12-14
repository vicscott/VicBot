import { beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { ATTACHMENTS, attachmentPage, orderedFiles, uploadAttachment } from "../src/attachments";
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

async function upload(name: string, bytes: Uint8Array, type = "application/pdf") {
  return uploadAttachment(
    new Request("http://127.0.0.1:7420/v1/attachments", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", "content-type": type, "x-vicbot-name": encodeURIComponent(name) },
      body: bytes as unknown as BodyInit,
    }),
    actor,
  );
}

describe("attachmentPage", () => {
  test("returns the page asked for, with its own page count", async () => {
    const a = await upload("bravo.pdf", pdfFixture("BRAVO-DOC", 5));
    const view = attachmentPage(a.id, "4");
    expect(view.page).toBe(4);
    expect(view.pageCount).toBe(5);
    expect(view.text).toContain("BRAVO-DOC");
    expect(view.text).toContain("page 4");
    expect(view.text).not.toContain("page 5");
    expect(view.truncated).toBe(false);
    expect(view.chars).toBeGreaterThan(0);
    expect(view.note).toBeNull();
  });

  test("a page past the end is a 404, not a nearby page", async () => {
    const a = await upload("short.pdf", pdfFixture("SHORT", 2));
    expect(() => attachmentPage(a.id, "9")).toThrow(/has 2 pages/);
  });

  test("a missing or deleted file never answers with another file's page", async () => {
    const a = await upload("gone.pdf", pdfFixture("GONE", 3));
    const b = await upload("kept.pdf", pdfFixture("KEPT", 3));
    db().deleteAttachment(a.id);
    expect(() => attachmentPage(a.id, "1")).toThrow(/no such file/);
    expect(attachmentPage(b.id, "1").text).toContain("KEPT");
  });

  test("a file that is not a PDF says so", async () => {
    const a = await upload("notes.md", new TextEncoder().encode("# notes"), "text/markdown");
    expect(() => attachmentPage(a.id, "1")).toThrow(/not a PDF/);
  });

  test("a page longer than the display ceiling says what was kept back", async () => {
    const before = ATTACHMENTS.maxPageViewChars;
    ATTACHMENTS.maxPageViewChars = 20;
    try {
      const a = await upload("long.pdf", pdfFixture("LONGFORM DOCUMENT", 1));
      const view = attachmentPage(a.id, "1");
      expect(view.chars).toBeGreaterThan(20);
      expect(view.shown).toBe(20);
      expect(view.truncated).toBe(true);
      expect(view.note).toContain("完整内容请下载原件");
    } finally {
      ATTACHMENTS.maxPageViewChars = before;
    }
  });

  test("the reader may read further down a page than the model is given", async () => {
    // A section named by heading can start halfway down a page. If the reader stopped where the
    // model's excerpt stops, the answer could quote words the person cannot find in the file.
    expect(ATTACHMENTS.maxPageViewChars).toBeGreaterThan(ATTACHMENTS.maxPageChars);
  });

  test("an invalid page number is refused", async () => {
    const a = await upload("ok.pdf", pdfFixture("OK", 2));
    expect(() => attachmentPage(a.id, "0")).toThrow(/whole number/);
    expect(() => attachmentPage(a.id, "two")).toThrow(/whole number/);
  });
});

describe("orderedFiles", () => {
  test("arrival order decides the number, whatever the list came back as", () => {
    const base = { mime: "application/pdf", bytes: 1, device: "local", status: "ready" as const, pages: 1, text: "", textChars: 1, textTruncated: false, error: null, taskId: null, rootId: "r", updatedAt: 0 };
    const first = { ...base, id: "b", name: "second-uploaded", createdAt: 200 } as never;
    const second = { ...base, id: "a", name: "first-uploaded", createdAt: 100 } as never;
    expect(orderedFiles([first, second]).map((a) => a.name)).toEqual(["first-uploaded", "second-uploaded"]);
  });
});

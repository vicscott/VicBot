import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SavedSource } from "../src/types";
import { getLang, setLang } from "../ui/i18n";
import { canRead, citation, fileState, labelsOf, linkText, lookupText, noteOf, originText, pageProblem, pageText, searchNote, sourceStatus, split, titleOf } from "../ui/features/library/words";

const before = getLang();
beforeAll(() => setLang("en"));
afterAll(() => setLang(before));

const url = "https://mp.weixin.qq.com/s/abc";
const source = (over: Partial<SavedSource>) => ({ url, title: null, note: "", ...over }) as SavedSource;

test("a note shows what the person wrote, without the intake's own lines or page text", () => {
  const note = `Title: Spatial atlas\n\nWeChat article: ${url}\nread before Friday\n\nask Lin about the slides\n\nArticle excerpt (page text, unverified):\nfirst words of the page`;
  expect(noteOf(note, "Spatial atlas", url)).toBe("read before Friday\n\nask Lin about the slides");
  expect(noteOf(`链接：${url}`, "", url)).toBe("");
  // A label in front of anything that is not already on the page is the person's own.
  expect(noteOf("Title: a better name", "Spatial atlas", url)).toBe("Title: a better name");
});

test("a source is named by its paper, then by the person, then by its address", () => {
  expect(titleOf(source({ title: "WeChat article", articlePaper: { title: "Harmony" } as never }))).toBe("Harmony");
  expect(titleOf(source({ title: "公众号文章", note: `链接：${url}\n单细胞入门` }))).toBe("单细胞入门");
  expect(titleOf(source({ title: "Untitled paper — draft" }))).toBe(url);
  expect(titleOf(source({ note: "x".repeat(200) }))).toHaveLength(120);
});

test("a topic made from a tag appears once, and lists split on either comma", () => {
  expect(labelsOf(["rna"], ["RNA", "Batch"])).toEqual([{ label: "rna", tag: true }, { label: "Batch", tag: false }]);
  expect(split(" a，b, ,c ", /[,，]/)).toEqual(["a", "b", "c"]);
  expect(citation({ authors: ["A", "B", "C", "D"], year: 2018, venue: null })).toBe("A, B, C et al. · 2018");
});

test("where a source came from reads in both languages", () => {
  const from = { origin: "manual", originDetail: "Found via Crossref lookup" } as const;
  expect(originText(from)).toBe("Saved by you · Found via Crossref lookup");
  expect(originText({ origin: "cited", originDetail: "cited in an answer" })).toBe("Cited in an answer");
  setLang("zh");
  expect(originText(from)).toBe("手动保存 · 来自 Crossref 检索");
  setLang("en");
});

test("a lookup says how it was read, and never calls a guess certain", () => {
  const hit = {} as never;
  expect(lookupText({ parsed: { kind: "doi", doi: "10.1/x" }, exact: true, candidates: [hit] })).toBe("DOI 10.1/x · exact match");
  expect(lookupText({ parsed: { kind: "keywords", keywords: "batch", author: "Lin", year: 2020 }, exact: false, candidates: [hit, hit] })).toBe("Keywords: batch · by Lin · 2020 · possible matches, please check before saving");
  expect(lookupText({ parsed: { kind: "title", title: "T" }, exact: false, candidates: [] })).toBe("Title “T”");
});

test("only unread links and failed readings can be picked, and a refusal says why", () => {
  expect((["unread", "retryable", "reading", "read", "incomplete", "unsupported", "blocked"] as const).filter((status) => canRead({ status }))).toEqual(["unread", "retryable"]);
  expect(linkText({ kind: "x", status: "blocked", reason: "Reading an X post needs a full-access device." })).toContain("full-access");
  expect(linkText({ kind: "web", status: "blocked", reason: "Content reading is disabled in Settings." })).toContain("Settings");
});

test("states of links and files keep their limits", () => {
  expect(sourceStatus({ status: "failed", httpStatus: 404 })).toEqual(["bad", "Failed (404)"]);
  const file = { mime: "application/pdf", status: "ready", pages: 12, textChars: 34567, textTruncated: true } as const;
  expect(fileState(file)[1]).toBe("12 pages · 34,567 characters, cut short");
  expect(fileState({ ...file, mime: "image/png", status: "empty" })[1]).toContain("not read yet");
  expect(searchNote("Chinese, Japanese and Korean text is matched as whole runs and prefixes; a middle fragment may not match. Only the first 8 of 11 terms are matched.")).toContain("first 8 words");
  expect(searchNote("something new")).toBe("something new");
});

test("the reader names what is missing instead of guessing", () => {
  expect(pageProblem(404, "my file has 3 pages; there is no page 9.pdf has 12 pages; there is no page 40")).toMatchObject({ pages: 12 });
  expect(pageProblem(404, "no such file")).not.toHaveProperty("pages");
  expect(pageProblem(409, "a.csv is not a PDF, so it has no pages to read")?.text).toContain("Not a PDF");
  // An older host without this address, or a lost connection, is not a missing file.
  expect(pageProblem(404, "Not Found")).toBeNull();
  expect(pageProblem(500, "no such file")).toBeNull();
  const page = { page: 2, pageCount: 9, chars: 5000, shown: 3000, truncated: true };
  expect(pageText(page)).toBe("Page 2 of 9. It has 5,000 characters and only the first 3,000 are shown; download the file for the rest.");
  expect(pageText({ ...page, chars: 0, shown: 0, truncated: false })).toContain("blank or scanned");
});

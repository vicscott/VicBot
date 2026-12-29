import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractCitations, parseBibtex, validateCitations } from "../src/professional/citations";
import { compareDocumentFiles, compareDocuments, unifiedDiff } from "../src/professional/document-diff";

const dirs: string[] = [];

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vicbot-docs-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BIB = `@article{alpha,
  author = {Ada Author},
  title = {A {Nested} Title},
  journal = {Journal of Tests},
  year = {2024}
}

@book{beta,
  author = {Bob Writer},
  title = {A Book},
  publisher = {Press},
  year = {2020}
}

@misc{gamma,
  title = {Uncited Note},
  year = {2023},
  doi = {10.1234/example}
}
`;

test("BibTeX parsing keeps nested braces, line numbers and duplicate-key errors", () => {
  const parsed = parseBibtex(BIB);
  expect(parsed.entries).toHaveLength(3);
  expect(parsed.entries[0]).toMatchObject({ type: "article", key: "alpha", line: 1 });
  expect(parsed.entries[0]!.fields.title).toBe("A {Nested} Title");
  expect(parsed.issues).toHaveLength(0);

  const duplicate = parseBibtex("@misc{x, title={One}}\n@misc{x, title={Two}}\n");
  expect(duplicate.issues.some((issue) => issue.code === "duplicate-key" && issue.severity === "error")).toBe(true);
  const broken = parseBibtex("@article{x, title = {unterminated\n");
  expect(broken.issues.some((issue) => issue.code === "unterminated-entry")).toBe(true);
  const percent = parseBibtex("@misc{url, title={T}, url={https://example.org/a%20b}}");
  expect(percent.entries[0]!.fields.url).toBe("https://example.org/a%20b");
});

test("citation extraction ignores comments and handles optional arguments and wildcards", () => {
  const text = [
    "\\cite{alpha}",
    "% \\cite{commented}",
    "\\citep[see][p.~3]{alpha, beta}",
    "\\nocite{gamma}",
    "text with \\% literal percent and \\cite{beta}",
  ].join("\n");
  const extracted = extractCitations(text);
  expect(extracted.citations.map((citation) => `${citation.command}:${citation.key}`)).toEqual([
    "cite:alpha",
    "citep:alpha",
    "citep:beta",
    "nocite:gamma",
    "cite:beta",
  ]);
  expect(extracted.citations[1]!.line).toBe(3);
  const wildcard = extractCitations("\\nocite{*}");
  expect(wildcard.wildcard).toBe(true);
  expect(wildcard.citations).toHaveLength(0);
  const multi = extractCitations("\\cites{alpha}{beta}");
  expect(multi.citations.map((citation) => citation.key)).toEqual(["alpha", "beta"]);
});

test("citation validation reports missing keys, unused entries and required fields", () => {
  const report = validateCitations("\\cite{alpha,missing}\n\\citep{beta}\n", BIB, { strict: true, documentPath: "paper.tex", bibliographyPath: "refs.bib" });
  expect(report.ok).toBe(false);
  expect(report.missing).toEqual(["missing"]);
  expect(report.unused).toEqual(["gamma"]);
  expect(report.counts.errors).toBe(1);
  expect(report.issues.some((issue) => issue.code === "missing-entry" && issue.file === "paper.tex" && issue.line === 1)).toBe(true);
  expect(report.issues.some((issue) => issue.code === "unused-entries")).toBe(true);

  const strict = validateCitations("\\cite{incomplete}", "@article{incomplete, title={T}, year={not-a-year}}", { strict: true });
  expect(strict.ok).toBe(false);
  expect(strict.issues.filter((issue) => issue.code === "missing-field").length).toBeGreaterThanOrEqual(2);
  expect(strict.issues.some((issue) => issue.code === "suspicious-year")).toBe(true);
});

test("a wildcard nocite marks every entry used and a missing bibliography is an explicit warning", () => {
  const used = validateCitations("\\nocite{*}\n", BIB);
  expect(used.unused).toEqual([]);
  expect(used.bibliography).toMatchObject({ entries: 3, used: 3, unused: 0 });

  const noBib = validateCitations("\\cite{alpha}");
  expect(noBib.ok).toBe(true);
  expect(noBib.bibliography).toBeNull();
  expect(noBib.issues.some((issue) => issue.code === "no-bibliography" && issue.severity === "warning")).toBe(true);
});

test("document comparison reports line changes, hunks and citation changes", () => {
  const oldText = "\\section{One}\nThe result is alpha \\cite{alpha}.\nSecond line.\n";
  const newText = "\\section{One}\nThe result is beta \\cite{beta}.\nSecond line.\nA new paragraph.\\cite{gamma}\n";
  const comparison = compareDocuments(oldText, newText, { oldLabel: "a/paper.tex", newLabel: "b/paper.tex" });
  expect(comparison.identical).toBe(false);
  expect(comparison.summary.added).toBe(2);
  expect(comparison.summary.removed).toBe(1);
  expect(comparison.hunks).toHaveLength(1);
  expect(comparison.unified).toContain("--- a/paper.tex");
  expect(comparison.unified).toContain("-The result is alpha");
  expect(comparison.unified).toContain("+The result is beta");
  expect(comparison.citations).toEqual({ added: ["beta", "gamma"], removed: ["alpha"] });
});

test("identical documents compare without hunks and the file wrapper is read-only", () => {
  const same = compareDocuments("a\nb\n", "a\nb\n");
  expect(same.identical).toBe(true);
  expect(same.hunks).toHaveLength(0);
  expect(same.unified).toBe("--- old\n+++ new\n");
  expect(same.summary.similarity).toBe(1);
  expect(unifiedDiff("a\nb\n", "a\nB\n")).toContain("-b");

  const dir = tempDir();
  const oldPath = join(dir, "old.tex");
  const newPath = join(dir, "new.tex");
  writeFileSync(oldPath, "old line\n");
  writeFileSync(newPath, "new line\n");
  const fileComparison = compareDocumentFiles(oldPath, newPath);
  expect(fileComparison.oldPath).toBe(oldPath);
  expect(fileComparison.unified).toContain("-old line");
  expect(readFileSync(oldPath, "utf8")).toBe("old line\n");
  expect(readFileSync(newPath, "utf8")).toBe("new line\n");
});

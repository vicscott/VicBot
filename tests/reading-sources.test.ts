import { expect, test } from "bun:test";
import { emptyArticleRecord } from "../src/article-store";
import { investigateReadingSources, readingSourceNames } from "../src/reading-sources";
import type { ArticleRecord } from "../src/types";

function recordWith(...texts: string[]): ArticleRecord {
  const record = emptyArticleRecord();
  record.evidence = texts.map((text, index) => ({ id: `e${index + 1}`, section: "body", sourceUrl: "https://article.example/read", text }));
  return record;
}
const body = (title: string, content: string) => ({ url: "https://unused.example", finalUrl: "https://source.example/page", status: 200, contentType: "text/html", bytes: content.length, text: content, title, error: null, blocked: false });

test("extracts and deduplicates several DOI, validated ISBN, explicit sources and videos from read evidence", async () => {
  const record = recordWith(
    "The trial is reported in doi:10.1000/ABC.1 and book ISBN 978-0-306-40615-7. See https://publisher.example/paper?private_token=secret and https://youtu.be/abc123.",
    "DOI 10.1000/abc.1; ISBN 9780306406157; another DOI 10.5555/xyz.2.",
  );
  const seen: string[] = [];
  const result = await investigateReadingSources(record, {
    active: () => true,
    language: "en",
    read: async (url) => { seen.push(url); return body("page title", `Full body of ${url}. ${"Evidence paragraph. ".repeat(8)}`); },
  });
  expect(result.sources.filter((source) => source.kind === "doi").map((source) => source.key)).toEqual(["doi:10.1000/abc.1", "doi:10.5555/xyz.2"]);
  expect(result.sources.filter((source) => source.kind === "isbn").map((source) => source.key)).toEqual(["isbn:9780306406157"]);
  expect(result.sources.filter((source) => source.kind === "video")).toHaveLength(1);
  expect(result.sources.filter((source) => source.kind === "cited-link")).toHaveLength(1);
  expect(seen.every((url) => !url.includes("private_token") && !url.includes("secret"))).toBe(true);
  expect(result.receipts.every((receipt) => receipt.status === "read" && !!receipt.text)).toBe(true);
  expect(result.text).toContain("Body excerpt");
});

test("keeps same-name people/institutions as source labels without identity merging", async () => {
  const record = recordWith("Researcher One from North Lab is mentioned, and Researcher One from South Lab is separately mentioned.");
  record.understanding.entities = [
    { name: "Researcher One", kind: "person", evidenceIds: ["e1"] },
    { name: "North Lab", kind: "organization", evidenceIds: ["e1"] },
    { name: "Researcher One", kind: "person", evidenceIds: ["e1"] },
  ];
  record.understanding.affiliations = ["South Lab"];
  record.understanding.authorEvidenceIds = ["e1"];
  const result = await investigateReadingSources(record, { active: () => true, language: "zh", read: async () => { throw new Error("no public source to read"); } });
  expect(readingSourceNames(record)).toEqual(["Researcher One", "North Lab", "South Lab"]);
  expect(result.text).toContain("未作同名合并");
  expect(result.receipts).toHaveLength(0);
});

test("does not treat page description or title as body evidence", async () => {
  const result = await investigateReadingSources(recordWith("DOI 10.1234/brief"), {
    active: () => true, language: "zh",
    read: async () => ({ ...body("Only a metadata title", ""), text: null, metadata: { title: "Description is not body", authors: [], description: "abstract snippet", publishedAt: null, doi: null, journal: null, volume: null, issue: null, pages: null } }),
  });
  expect(result.receipts[0]?.status).toBe("partial");
  expect(result.text).toContain("未按摘要或描述核实");
  expect(result.text).not.toContain("abstract snippet");
});

test("isolates per-source errors and stops before each read when inactive", async () => {
  const record = recordWith("DOI 10.1111/a and DOI 10.2222/b");
  let active = true;
  let count = 0;
  const result = await investigateReadingSources(record, {
    active: () => active, language: "en",
    read: async () => {
      count += 1;
      if (count === 1) throw new Error("source unavailable");
      return body("not used", "A complete source body. ".repeat(8));
    },
    onReceipt: (receipt) => { if (receipt.status === "failed") active = false; },
  });
  expect(count).toBe(1);
  expect(result.receipts).toHaveLength(1);
  expect(result.receipts[0]?.status).toBe("failed");
  expect(result.text).toContain("Remaining sources were not read");
});

test("returns empty text when article evidence contains no reading clues", async () => {
  const result = await investigateReadingSources(recordWith("A plain statement with no identifier or cited URL."), { active: () => true, language: "en", read: async () => { throw new Error("unexpected read"); } });
  expect(result.text).toBe("");
  expect(result.sources).toEqual([]);
});

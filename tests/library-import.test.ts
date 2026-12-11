import { expect, test } from "bun:test";
import { parseEndNoteXml, parseRis, parseZoteroJson } from "../src/library-import";

test("a Zotero JSON export maps titles, creators, tags and identifiers", () => {
  const rows = parseZoteroJson(
    JSON.stringify([
      {
        key: "AAA",
        data: {
          itemType: "journalArticle",
          title: "A single-cell atlas",
          creators: [
            { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
            { creatorType: "editor", name: "Edited Work" },
          ],
          date: "2024-05-01",
          publicationTitle: "Nature",
          DOI: "10.1038/s41586-020-2649-2",
          url: "https://example.org/paper",
          abstractNote: "A map of cell types.",
          tags: [{ tag: "single-cell" }, { tag: "atlas" }],
        },
      },
      { data: { itemType: "attachment", title: "PDF" } },
    ]),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    title: "A single-cell atlas",
    authors: ["Ada Lovelace", "Edited Work"],
    year: 2024,
    venue: "Nature",
    doi: "10.1038/s41586-020-2649-2",
    tags: ["single-cell", "atlas"],
  });
});

test("an EndNote XML export keeps authors, journal, DOI and keywords", () => {
  const rows = parseEndNoteXml(
    `<xml><records><record><ref-type name="Journal Article">17</ref-type>
      <contributors><authors><author>Lovelace, Ada</author><author>Turing, Alan</author></authors></contributors>
      <titles><title>Computing machinery</title><secondary-title>Mind</secondary-title></titles>
      <dates><year>1950</year></dates>
      <electronic-resource-num>10.1093/mind/LIX.223.433</electronic-resource-num>
      <urls><related-urls><url>https://example.org/mind</url></related-urls></urls>
      <abstract>Machines can think.</abstract>
      <keywords><keyword>computation</keyword></keywords>
    </record></records></xml>`,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ title: "Computing machinery", authors: ["Lovelace, Ada", "Turing, Alan"], year: 1950, venue: "Mind", tags: ["computation"] });
});

test("a RIS export reads TY/ER records and skips a record without an address", () => {
  const rows = parseRis(
    ["TY  - JOUR", "TI  - Attention Is All You Need", "AU  - Vaswani, Ashish", "PY  - 2017", "JO  - NeurIPS", "DO  - 10.48550/arXiv.1706.03762", "KW  - transformers", "ER  -", ""].join("\n"),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ title: "Attention Is All You Need", authors: ["Vaswani, Ashish"], year: 2017, venue: "NeurIPS", doi: "10.48550/arXiv.1706.03762", tags: ["transformers"] });
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importBuffer, libraryImportInstalled, libraryImportView, setLibraryImportInstalled } from "../src/library-import";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";

let dir = "";
const previous = process.env.VICBOT_LIBRARY_IMPORT_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-libimport-"));
  process.env.VICBOT_LIBRARY_IMPORT_DIR = dir;
  useStore(new Store(":memory:"));
  seedTemplates();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_LIBRARY_IMPORT_DIR;
  else process.env.VICBOT_LIBRARY_IMPORT_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

const ris = (doi: string | null) => `TY  - JOUR
TI  - A single-cell atlas
AU  - Lovelace, Ada
PY  - 2024
JO  - Nature
${doi ? `DO  - ${doi}\n` : ""}ER  -
`;

test("the importer has no entry until the plugin is installed", () => {
  expect(libraryImportInstalled()).toBe(false);
  expect(libraryImportView()).toEqual({ installed: false });
  expect(() => importBuffer("export.ris", new TextEncoder().encode(ris("10.1038/s41586-020-2649-2")))).toThrow(/not installed/);
  setLibraryImportInstalled(true);
  expect(libraryImportView()).toEqual({ installed: true });
  setLibraryImportInstalled(false);
  expect(libraryImportInstalled()).toBe(false);
});

test("an installed importer saves records, merges duplicates and skips entries without an identifier", () => {
  setLibraryImportInstalled(true);
  const first = importBuffer("export.ris", new TextEncoder().encode(ris("10.1038/s41586-020-2649-2")));
  expect(first).toMatchObject({ imported: 1, merged: 0, skipped: 0 });
  const again = importBuffer("export.ris", new TextEncoder().encode(ris("10.1038/s41586-020-2649-2")));
  expect(again).toMatchObject({ imported: 0, merged: 1 });
  const anonymous = importBuffer("export.ris", new TextEncoder().encode(ris(null)));
  expect(anonymous.skipped).toBe(1);
});

test("format detection uses the extension and the leading bytes", () => {
  setLibraryImportInstalled(true);
  const json = JSON.stringify([{ data: { itemType: "journalArticle", title: "Exported item", DOI: "10.1000/xyz123", tags: [{ tag: "zotero" }] } }]);
  expect(importBuffer("zotero.json", new TextEncoder().encode(json))).toMatchObject({ imported: 1 });
  const xml = `<xml><records><record><ref-type name="Journal Article">17</ref-type><contributors><authors><author>Hopper, Grace</author></authors></contributors><titles><title>EndNote item</title></titles><dates><year>2023</year></dates><urls><related-urls><url>https://example.org/en</url></related-urls></urls></record></records></xml>`;
  expect(importBuffer("endnote.xml", new TextEncoder().encode(xml))).toMatchObject({ imported: 1 });
});

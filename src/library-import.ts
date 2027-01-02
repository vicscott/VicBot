import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { saveSource } from "./library";

/**
 * Bulk importers for reference managers.
 *
 * Zotero: reads a local `zotero.sqlite` (read-only) or a Zotero JSON export. EndNote: reads an XML
 * or RIS export; EndNote's `.enl` data file is proprietary and is not parsed. Every record becomes a
 * normal saved source through the same validation as a hand-saved one, so DOI/URL deduplication,
 * tag limits and metadata rules still apply.
 */

export interface ImportRecord {
  title: string;
  authors: string[];
  year: number | null;
  venue: string | null;
  doi: string | null;
  url: string | null;
  abstract: string | null;
  tags: string[];
}

export interface ImportResult {
  imported: number;
  merged: number;
  skipped: number;
  errors: string[];
}

const decode = (value: string | null | undefined): string =>
  (value ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const yearOf = (raw: string | null | undefined): number | null => {
  const match = raw?.match(/\b(1[5-9]\d{2}|20\d{2})\b/);
  return match ? Number(match[1]) : null;
};

const doiOf = (raw: string | null | undefined): string | null => {
  const value = raw?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "").trim();
  return value && /^10\.\d{4,9}\/\S+$/.test(value) ? value : null;
};

/** Zotero JSON export: an array of items, each with a `data` object (or flat fields). */
export function parseZoteroJson(text: string): ImportRecord[] {
  const parsed = JSON.parse(text) as unknown;
  const items = Array.isArray(parsed) ? parsed : typeof parsed === "object" && parsed && Array.isArray((parsed as { items?: unknown[] }).items) ? (parsed as { items: unknown[] }).items : [];
  const out: ImportRecord[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const data = (item.data && typeof item.data === "object" ? item.data : item) as Record<string, unknown>;
    const type = String(data.itemType ?? "");
    if (/^(attachment|note|annotation)$/.test(type)) continue;
    const creators = Array.isArray(data.creators) ? data.creators : [];
    const authors = creators
      .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>) : {}))
      .filter((c) => c.creatorType === "author" || c.creatorType === "editor" || !c.creatorType)
      .map((c) => (typeof c.name === "string" && c.name ? c.name : [c.firstName, c.lastName].filter((v) => typeof v === "string" && v).join(" ")))
      .filter((name) => !!name);
    const tags = Array.isArray(data.tags) ? data.tags.map((t) => (t && typeof t === "object" ? String((t as { tag?: unknown }).tag ?? "") : String(t))).filter(Boolean) : [];
    out.push({
      title: decode(typeof data.title === "string" ? data.title : null),
      authors,
      year: yearOf(typeof data.date === "string" ? data.date : null),
      venue: decode([data.publicationTitle, data.bookTitle, data.conferenceName, data.repository, data.publisher].find((v) => typeof v === "string") as string | undefined) || null,
      doi: doiOf(typeof data.DOI === "string" ? data.DOI : null),
      url: typeof data.url === "string" ? data.url.trim() : null,
      abstract: decode(typeof data.abstractNote === "string" ? data.abstractNote : null) || null,
      tags,
    });
  }
  return out;
}

/** A read-only view of a local Zotero library. Zotero may keep it open; SQLite allows concurrent readers. */
export function parseZoteroSqlite(path: string): ImportRecord[] {
  const db = new Database(path, { readonly: true });
  try {
    const types = new Set(["journalArticle", "book", "bookSection", "conferencePaper", "thesis", "report", "preprint", "manuscript", "webpage", "magazineArticle", "newspaperArticle"]);
    const rows = db
      .query(
        `SELECT i.itemID AS itemID, it.typeName AS typeName, f.fieldName AS fieldName, v.value AS value
         FROM items i
         JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
         LEFT JOIN itemData d ON d.itemID = i.itemID
         LEFT JOIN fields f ON f.fieldID = d.fieldID
         LEFT JOIN itemDataValues v ON v.valueID = d.valueID
         WHERE i.itemID NOT IN (SELECT itemID FROM deletedItems)`,
      )
      .all() as { itemID: number; typeName: string; fieldName: string | null; value: string | null }[];
    const fields = new Map<number, Record<string, string>>();
    const typeOf = new Map<number, string>();
    for (const row of rows) {
      if (!types.has(row.typeName)) continue;
      typeOf.set(row.itemID, row.typeName);
      if (!row.fieldName || row.value === null) continue;
      const map = fields.get(row.itemID) ?? {};
      map[row.fieldName] = row.value;
      fields.set(row.itemID, map);
    }
    const authors = new Map<number, string[]>();
    for (const row of db
      .query(
        `SELECT ic.itemID AS itemID, c.firstName AS firstName, c.lastName AS lastName, c.fieldMode AS fieldMode
         FROM itemCreators ic JOIN creators c ON c.creatorID = ic.creatorID
         ORDER BY ic.itemID, ic.orderIndex`,
      )
      .all() as { itemID: number; firstName: string | null; lastName: string | null; fieldMode: number | null }[]) {
      if (!fields.has(row.itemID) && !typeOf.has(row.itemID)) continue;
      const name = row.fieldMode === 1 ? (row.lastName ?? "") : [row.firstName, row.lastName].filter(Boolean).join(" ");
      if (!name.trim()) continue;
      const list = authors.get(row.itemID) ?? [];
      list.push(name.trim());
      authors.set(row.itemID, list);
    }
    const tags = new Map<number, string[]>();
    for (const row of db
      .query(`SELECT it.itemID AS itemID, t.name AS name FROM itemTags it JOIN tags t ON t.tagID = it.tagID ORDER BY it.itemID`)
      .all() as { itemID: number; name: string }[]) {
      const list = tags.get(row.itemID) ?? [];
      list.push(row.name);
      tags.set(row.itemID, list);
    }
    const out: ImportRecord[] = [];
    for (const [itemID, field] of fields) {
      out.push({
        title: decode(field.title),
        authors: authors.get(itemID) ?? [],
        year: yearOf(field.date),
        venue: decode(field.publicationTitle ?? field.bookTitle ?? field.conferenceName ?? field.repository ?? field.publisher) || null,
        doi: doiOf(field.DOI),
        url: field.url?.trim() || null,
        abstract: decode(field.abstractNote) || null,
        tags: tags.get(itemID) ?? [],
      });
    }
    return out;
  } finally {
    db.close();
  }
}

function xmlValues(block: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "gi");
  for (const match of block.matchAll(re)) out.push(decode(match[1] ?? ""));
  return out.filter(Boolean);
}

/** EndNote XML export (`File → Export → XML`). */
export function parseEndNoteXml(text: string): ImportRecord[] {
  const out: ImportRecord[] = [];
  for (const match of text.matchAll(/<record\b[^>]*>([\s\S]*?)<\/record>/gi)) {
    const block = match[1] ?? "";
    const title = xmlValues(block, "title")[0] ?? "";
    const authors = [...xmlValues(block, "author"), ...xmlValues(block, "editor")];
    const venue = xmlValues(block, "secondary-title")[0] ?? xmlValues(block, "full-title")[0] ?? xmlValues(block, "publisher")[0] ?? null;
    const doi = doiOf(xmlValues(block, "electronic-resource-num")[0] ?? xmlValues(block, "doi")[0]);
    const url = xmlValues(block, "url")[0] ?? null;
    const abstract = xmlValues(block, "abstract")[0] ?? null;
    const tags = [...new Set([...xmlValues(block, "keyword"), ...xmlValues(block, "keywords")])];
    out.push({ title, authors, year: yearOf(xmlValues(block, "year")[0]), venue, doi, url, abstract, tags });
  }
  return out;
}

/** RIS export (`TY  - JOUR` … `ER  -`). */
export function parseRis(text: string): ImportRecord[] {
  const out: ImportRecord[] = [];
  let current: Record<string, string[]> = {};
  const push = (tag: string, value: string) => {
    if (!tag) return;
    const key = tag.toUpperCase();
    (current[key] ??= []).push(value.trim());
  };
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9])\s{2}-\s?(.*)$/.exec(line);
    if (match) {
      const tag = match[1]!;
      if (tag === "TY") current = {};
      else if (tag === "ER") {
        const title = (current.TI ?? current.T1 ?? [""])[0]!;
        const doi = doiOf((current.DO ?? [""])[0]);
        out.push({
          title,
          authors: [...(current.AU ?? []), ...(current.A1 ?? [])],
          year: yearOf((current.PY ?? current.Y1 ?? [""])[0]),
          venue: (current.JO ?? current.JF ?? current.T2 ?? [""])[0] || null,
          doi,
          url: (current.UR ?? [""])[0] || null,
          abstract: (current.AB ?? [""])[0] || null,
          tags: current.KW ?? [],
        });
        current = {};
      } else push(tag, match[2] ?? "");
      continue;
    }
    if (line.startsWith(" ") && Object.keys(current).length) {
      const keys = Object.keys(current);
      const last = keys.at(-1);
      if (last) current[last]![current[last]!.length - 1] += ` ${line.trim()}`;
    }
  }
  return out;
}

export function parseZotero(path: string): ImportRecord[] {
  if (/\.sqlite$/i.test(path)) return parseZoteroSqlite(path);
  return parseZoteroJson(readFileSync(path, "utf8"));
}

export function parseEndNote(path: string): ImportRecord[] {
  const text = readFileSync(path, "utf8");
  return /<record\b/i.test(text) ? parseEndNoteXml(text) : parseRis(text);
}

/** Saves every record through the normal library rules; records without a URL or DOI cannot be saved. */
export function importRecords(records: ImportRecord[], originDetail: string): ImportResult {
  const result: ImportResult = { imported: 0, merged: 0, skipped: 0, errors: [] };
  for (const record of records) {
    const url = record.url || (record.doi ? `https://doi.org/${record.doi}` : "");
    if (!url) {
      result.skipped += 1;
      continue;
    }
    try {
      const saved = saveSource({
        url,
        title: record.title,
        authors: record.authors,
        year: record.year ?? undefined,
        venue: record.venue ?? undefined,
        doi: record.doi ?? undefined,
        tags: record.tags,
        note: record.abstract ? `Abstract: ${record.abstract}` : undefined,
        origin: "manual",
        originDetail,
      });
      if (saved.created) result.imported += 1;
      else result.merged += 1;
    } catch (error) {
      result.skipped += 1;
      if (result.errors.length < 5) result.errors.push((error as Error).message);
    }
  }
  return result;
}

export function importZotero(path: string): ImportResult {
  return importRecords(parseZotero(path), `Imported from Zotero: ${path.replace(/^.*\//, "")}`);
}

export function importEndNote(path: string): ImportResult {
  return importRecords(parseEndNote(path), `Imported from EndNote: ${path.replace(/^.*\//, "")}`);
}


/* ── plugin: install state and the shared entry gate ─────────────────────── */

/**
 * Library import is an optional plugin. Nothing in the UI or CLI parses a reference-manager export
 * until the person installs it from the plugin market; installing only writes a marker, so an
 * uninstall never touches already saved sources.
 */

const HOME = process.env.VICBOT_HOME?.trim() || join(homedir(), ".vicbot");

const pluginDir = (): string => process.env.VICBOT_LIBRARY_IMPORT_DIR?.trim() || join(HOME, "library-import");
const installedPath = (): string => join(pluginDir(), "installed");

/** A reference export is a file, not a message: the upload bound is on the bytes, not on JSON. */
export const LIBRARY_IMPORT_MAX_BYTES = 64 * 1024 * 1024;

export class LibraryImportError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "LibraryImportError";
    this.status = status;
  }
}

export function libraryImportInstalled(): boolean {
  return existsSync(installedPath());
}

export function setLibraryImportInstalled(installed: boolean): void {
  if (!installed) {
    rmSync(installedPath(), { force: true });
    return;
  }
  mkdirSync(pluginDir(), { recursive: true, mode: 0o700 });
  writeFileSync(installedPath(), "", { mode: 0o600 });
}

export function libraryImportView(): { installed: boolean } {
  return { installed: libraryImportInstalled() };
}

export function requireLibraryImport(): void {
  if (!libraryImportInstalled()) {
    throw new LibraryImportError("the Library import plugin is not installed. Choose Settings → Connections and extensions → Import references first", 403);
  }
}

/** Imports an upload by sniffing the format, so a browser picker needs no extra trust. */
export function importBuffer(name: string, data: Uint8Array): ImportResult {
  requireLibraryImport();
  const label = name.replace(/^.*[\\/]/, "");
  const header = new TextDecoder().decode(data.subarray(0, 16));
  if (/\.sqlite$/i.test(name) || header.startsWith("SQLite format 3")) {
    const file = join(tmpdir(), `vicbot-import-${randomUUID()}.sqlite`);
    writeFileSync(file, data);
    try {
      return importRecords(parseZoteroSqlite(file), `Imported from Zotero: ${label}`);
    } finally {
      rmSync(file, { force: true });
    }
  }
  const text = new TextDecoder().decode(data);
  const first = text.trimStart().slice(0, 1);
  if (/\.json$/i.test(name) || first === "[" || first === "{") {
    return importRecords(parseZoteroJson(text), `Imported from Zotero: ${label}`);
  }
  if (/<record\b/i.test(text)) {
    return importRecords(parseEndNoteXml(text), `Imported from EndNote: ${label}`);
  }
  return importRecords(parseRis(text), `Imported from EndNote: ${label}`);
}

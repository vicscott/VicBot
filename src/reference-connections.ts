import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { connectorDir, ensureConnectorDir, readJson, writeJson } from "./connector-store";
import { extractPdf } from "./attachments";

export const referenceIds = ["zotero", "endnote"] as const;
export type ReferenceId = (typeof referenceIds)[number];
type Grant = { file: string; version: string; identity: string };
function identity(file: string) {
  const stat = statSync(file);
  if (!stat.isFile() || realpathSync(file) !== file) throw Error("Library missing");
  return `${stat.dev}:${stat.ino}`;
}
const folder = () => connectorDir("references", "VICBOT_REFERENCES_DIR");
const grantFile = (id: ReferenceId) => join(folder(), `${id}.json`);
const grant = (id: ReferenceId) => readJson<Grant | null>(grantFile(id), null);

// The client selects a host-discovered file by fingerprint, never by path.
function candidates(id: ReferenceId) {
  const override = id === "zotero" ? process.env.VICBOT_ZOTERO_DB : process.env.VICBOT_ENDNOTE_DB;
  if (override) return [override];
  if (id === "zotero") return [join(homedir(), "Zotero", "zotero.sqlite")];
  const dir = join(homedir(), "Documents");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.enl$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(dir, name));
}
function inspect(id: ReferenceId, file: string) {
  const key = identity(file);
  withLibrary(id, file, () => undefined);
  const token = createHash("sha256")
    .update(JSON.stringify([id, file, key]))
    .digest("hex");
  return { name: basename(file), token };
}
function discover(id: ReferenceId) {
  try {
    return candidates(id).flatMap((file) => {
      try {
        const resolved = realpathSync(file);
        if (basename(resolved) !== basename(file) || dirname(resolved) !== realpathSync(dirname(file))) return [];
        return [{ file: resolved, ...inspect(id, resolved) }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}
function withLibrary<T>(id: ReferenceId, file: string, read: (sql: Database) => T) {
  const sql = new Database(file, { readonly: true, create: false });
  try {
    sql.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500");
    sql
      .query(
        id === "zotero"
          ? `SELECT i.itemID, i.key, a.path, a.parentItemID, a.itemID, d.itemID, v.fieldID, v.itemID, v.valueID, t.valueID, t.value, f.fieldID, f.fieldName, c.creatorID, c.firstName, c.lastName, ic.creatorID, ic.itemID
         FROM items i, itemAttachments a, deletedItems d, itemData v, itemDataValues t, fields f, creators c, itemCreators ic LIMIT 0`
          : "SELECT id, title, author, year, trash_state FROM refs LIMIT 0",
      )
      .all();
    return read(sql);
  } finally {
    sql.close();
  }
}
export function referenceConnections() {
  return {
    sources: referenceIds.map((id) => {
      const saved = grant(id);
      if (!saved) {
        const choices = discover(id).map(({ name, token }) => ({ name, token }));
        return { id, name: choices.length === 1 ? choices[0]!.name : undefined, available: choices.length > 0, connected: false, choices };
      }
      let available = false;
      try {
        if (identity(saved.file) === saved.identity) {
          inspect(id, saved.file);
          available = true;
        }
      } catch {
        /* Keep the disconnect action available for missing files. */
      }
      return { id, name: basename(saved.file), available, connected: true, choices: [], revision: saved.version };
    }),
  };
}
export function setReferenceConnection(id: ReferenceId, connected: boolean, token?: string) {
  if (!referenceIds.includes(id) || typeof connected !== "boolean") throw Error("Invalid reference connection");
  const previous = grant(id);
  let next: Grant | null = null;
  if (connected) {
    const files = discover(id);
    const match = token === undefined && files.length === 1 ? files[0] : files.find((f) => f.token === token);
    if (previous || !match) throw Error("Library selection changed");
    next = { file: match.file, version: randomUUID(), identity: identity(match.file) };
  } else if (token !== undefined && previous?.version !== token) throw Error("Library selection changed");
  ensureConnectorDir(folder());
  writeJson(grantFile(id), next);
  return referenceConnections();
}
export function referenceOffers() {
  return referenceIds.flatMap((plugin) => {
    const saved = grant(plugin);
    try {
      if (!saved || identity(saved.file) !== saved.identity) return [];
    } catch {
      return [];
    }
    return [
      {
        plugin,
        version: saved.version,
        action: "search",
        web: false,
        args: ["<query>"],
        description: "Search live references by title, author, year or DOI",
      },
      {
        plugin,
        version: saved.version,
        action: "read",
        web: false,
        args: ["<id>", "[PDF page]"],
        description: "Read metadata or a page of the stored PDF",
      },
    ];
  });
}
type Row = { id: number; title: string; author: string; year: string; doi: string; abstract: string; attachment: string | null };
function records(sql: Database, id: ReferenceId, key: number, query: string) {
  const columns =
    id === "endnote" ? new Set((sql.query("PRAGMA table_info(refs)").all() as { name: string }[]).map((r) => r.name)) : new Set();
  const field = (name: string) => (columns.has(name) ? name : "NULL");
  const source =
    id === "endnote"
      ? `SELECT id,title,author,year,${field("electronic_resource_number")} AS doi,
    ${field("abstract")} AS abstract, ${field("link_to_pdf")} AS attachment FROM refs WHERE trash_state=0 AND (?=0 OR id=?)`
      : `SELECT i.itemID AS id, max(CASE WHEN f.fieldName='title' THEN v.value END) AS title,
      max(CASE WHEN f.fieldName='date' THEN v.value END) AS year,
      max(CASE WHEN f.fieldName='DOI' THEN v.value END) AS doi,
      max(CASE WHEN f.fieldName='abstractNote' THEN v.value END) AS abstract,
      (SELECT group_concat(trim(coalesce(c.firstName,'')||' '||c.lastName), ', ') FROM creators c JOIN itemCreators ic ON c.creatorID=ic.creatorID WHERE ic.itemID=i.itemID) AS author,
      (SELECT a.key||'/'||substr(t.path,9) FROM itemAttachments t JOIN items a ON a.itemID=t.itemID WHERE t.parentItemID=i.itemID AND t.path LIKE 'storage:%.pdf' AND a.itemID NOT IN (SELECT itemID FROM deletedItems) ORDER BY a.itemID LIMIT 1) AS attachment
      FROM items i JOIN itemData d ON i.itemID=d.itemID JOIN fields f ON f.fieldID=d.fieldID JOIN itemDataValues v ON v.valueID=d.valueID
      WHERE (?=0 OR i.itemID=?) AND i.itemID NOT IN (SELECT itemID FROM deletedItems UNION SELECT itemID FROM itemAttachments) GROUP BY i.itemID`;
  return sql
    .query(
      `WITH refs_view AS (${source}) SELECT * FROM refs_view WHERE title IS NOT NULL AND
    instr(lower(title||' '||coalesce(author,'')||' '||coalesce(year,'')||' '||coalesce(doi,'')),lower(?))>0 ORDER BY id DESC LIMIT 11`,
    )
    .all(key, key, query) as Row[];
}
function pdfFile(file: string, id: ReferenceId, raw: string | null) {
  if (!raw) return null;
  const root = id === "zotero" ? join(dirname(file), "storage") : join(file.replace(/\.enl$/i, "") + ".Data", "PDF");
  const path = raw.split(/[\r\n]/)[0]!.replace(/^internal-pdf:\/\//i, "");
  if (!/\.pdf$/i.test(path) || path.includes("\\") || path.split("/").some((s) => !s || s === "." || s === ".." || s.includes(":")))
    return null;
  const target = join(root, path);
  try {
    if (!existsSync(target) || realpathSync(target) !== target || !target.startsWith(root + sep)) return null;
    const stat = statSync(target);
    return stat.isFile() && stat.size <= 64 * 1024 * 1024 ? target : null;
  } catch {
    return null;
  }
}
export async function queryReferences(id: ReferenceId, version: string, action: string, args: string[]) {
  if (!referenceIds.includes(id)) throw Error("Invalid reference connection");
  const saved = grant(id);
  if (!saved || saved.version !== version || identity(saved.file) !== saved.identity) throw Error("Reference permission changed");
  const read = action === "read";
  const key = read ? Number(args[0]) : 0;
  const page = args[1] === undefined ? null : Number(args[1]);
  if (
    read
      ? !Number.isSafeInteger(key) ||
        key < 1 ||
        args.length > 2 ||
        (page !== null && (!Number.isSafeInteger(page) || page < 1 || page > 300))
      : action !== "search" || args.length !== 1 || !args[0]?.trim() || args[0].length > 300
  )
    throw Error("Invalid reference arguments");
  const rows = withLibrary(id, saved.file, (sql) => records(sql, id, key, read ? "" : args[0]!));
  const items = rows.slice(0, 10).map((r) => ({
    id: r.id,
    title: String(r.title).slice(0, 400),
    author: String(r.author ?? "").slice(0, 300),
    year: r.year,
    doi: r.doi,
    pdf: !!pdfFile(saved.file, id, r.attachment),
    ...(read ? { abstract: String(r.abstract ?? "").slice(0, 4000) } : {}),
  }));
  if (page === null) return { items, more: rows.length > 10 };
  const file = pdfFile(saved.file, id, rows[0]?.attachment ?? null);
  if (!file) throw Error("PDF unavailable");
  const pdf = await extractPdf(file);
  if (
    grant(id)?.version !== version ||
    identity(saved.file) !== saved.identity ||
    pdfFile(saved.file, id, rows[0]?.attachment ?? null) !== file
  )
    throw Error("Reference permission changed");
  const text = pdf.pageText[page - 1];
  if (!text?.trim()) throw Error("PDF page unavailable");
  return { items, page, pages: pdf.pages, text: text.slice(0, 9000), truncated: text.length > 9000 };
}

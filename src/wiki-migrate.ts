import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { db } from "./store";
import { longNotes } from "./wake/memory";
import { ensureWikiSchema, listPages, readPage, slugFor, wikiDir, writePage, type WikiKind, type WikiSource } from "./wiki";

/**
 * Moving the existing long-term notes into the wiki.
 *
 * A migration is a plan first. The plan is checkable without writing anything: which records, how
 * many, what conflicts, what cannot be moved, and a checksum over the whole thing. Applying it is
 * idempotent by the old key, so running it twice does not create two pages, and the old files are
 * left exactly where they are — the wiki learns from them, it does not consume them.
 */

export interface MigrationItem {
  /** The old record's identity: note key plus source. Stable across runs. */
  key: string;
  kind: WikiKind;
  title: string;
  project: string;
  slug: string;
  scope: string;
  body: string;
  sources: WikiSource[];
  /** A page already exists with a hand edit: a person must decide. */
  conflict: string | null;
  /** Why this record cannot be migrated, when it cannot. */
  unmigratable: string | null;
}

export interface MigrationPlan {
  items: MigrationItem[];
  counts: { total: number; migratable: number; conflicts: number; unmigratable: number };
  checksum: string;
  existingPages: number;
}

export function planWikiMigration(): MigrationPlan {
  const notes = longNotes();
  const pages = listPages();
  const items: MigrationItem[] = [];
  for (const note of notes) {
    if (!note.recall) continue;
    const key = `note:${note.key}:${note.source || "none"}`;
    const slugTitle = note.subject || note.title || note.key;
    const kind: WikiKind = note.area === "life" ? "me" : "topics";
    // A note filed under a project becomes that project's page; a global note has no project. The
    // slug carries the project, so two projects with a "用哪个数据集" note stay two pages.
    const project = note.visibility === "global" ? "" : note.project && note.project !== "general" && note.project !== "global" ? note.project : "";
    const scope = project ? `proj:${project}` : "personal:local";
    const sources: WikiSource[] = note.source ? [{ id: note.source, kind: "task", version: String(note.version) }] : [];
    // A page that a person edited is a person's page. The migration names the conflict and stops;
    // overwriting it would silently replace the one kind of content nobody can regenerate.
    const slug = slugFor(slugTitle, project);
    const existing = readPage(kind, slug) ?? pages.find((page) => page.slug === slug) ?? null;
    const conflict = existing?.edited ? "a person edited this page; re-read and merge" : null;
    const unmigratable = sources.length === 0 ? "the note records no source, so no page can cite it" : null;
    items.push({
      key,
      kind,
      title: slugTitle,
      project,
      slug,
      scope,
      body: `## ${slugTitle}\n\n${note.text.trim()}\n\n_Origin: ${note.origin}; updated ${note.updated.slice(0, 10)}._`,
      sources,
      conflict,
      unmigratable,
    });
  }
  const conflicts = items.filter((item) => item.conflict).length;
  const unmigratable = items.filter((item) => item.unmigratable).length;
  const checksum = createHash("sha256").update(items.map((item) => `${item.key}|${item.title}|${item.body.length}`).sort().join("\n")).digest("hex").slice(0, 16);
  return { items, counts: { total: items.length, migratable: items.length - unmigratable, conflicts, unmigratable }, checksum, existingPages: pages.length };
}

export interface MigrationReport {
  applied: number;
  conflicts: number;
  skipped: number;
  alreadyPresent: number;
  checksum: string;
}

/**
 * Applies a plan. Without `commit` it only counts what it would do, which is what makes "dry run
 * first" a real instruction rather than a suggestion.
 */
export function applyWikiMigration(plan: MigrationPlan, options: { commit?: boolean; now?: number } = {}): MigrationReport {
  const report: MigrationReport = { applied: 0, conflicts: 0, skipped: 0, alreadyPresent: 0, checksum: plan.checksum };
  const existing = new Set(listPages().map((page) => page.id));
  const applied = appliedMigrations();
  for (const item of plan.items) {
    if (item.unmigratable) {
      report.skipped += 1;
      continue;
    }
    if (item.conflict) {
      report.conflicts += 1;
      continue;
    }
    // Idempotent by the old record's own key, not by title and not by page: two projects may share a
    // title, and a page that was reverted by hand still answers for its record. A page that disappeared
    // after the run is migrated again, which is what makes restore-from-backup a real recovery.
    const landed = applied.get(item.key);
    if (landed && landed.pageId && existing.has(landed.pageId)) {
      report.alreadyPresent += 1;
      continue;
    }
    if (!options.commit) {
      report.applied += 1;
      continue;
    }
    const result = writePage({ kind: item.kind, title: item.title, project: item.project, body: item.body, scope: item.scope, sources: item.sources, origin: "migrate", now: options.now ?? Date.now() });
    if (result.page) {
      existing.add(result.page.id);
      recordMigration(item.key, result.page.id, options.now ?? Date.now());
    }
    if (result.problem) {
      if (result.problem.includes("edited by hand") || result.problem.includes("page changed")) report.conflicts += 1;
      else report.skipped += 1;
      continue;
    }
    report.applied += 1;
  }
  return report;
}

const BACKUP_MANIFEST = "vicbot-backup.json";

export interface BackupReport {
  dir: string;
  files: number;
  bytes: number;
  checksum: string;
}

/**
 * A backup of the knowledge directory: every note, every page, byte for byte.
 *
 * The manifest is a checksum per file rather than one number for the tree, because a restore drill has
 * to answer "which file came back wrong", not "something differs".
 */
export function backupKnowledge(dest: string, root = knowledgeRoot()): BackupReport {
  const manifest: Record<string, string> = {};
  let bytes = 0;
  let files = 0;
  const walk = (dir: string, prefix: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const from = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(from, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      const body = readFileSync(from);
      const to = join(dest, rel);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      writeFileSync(to, body, { mode: 0o600 });
      manifest[rel] = createHash("sha256").update(body).digest("hex");
      bytes += body.length;
      files += 1;
    }
  };
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  walk(root, "");
  const sorted = Object.keys(manifest).sort();
  const checksum = createHash("sha256").update(sorted.map((key) => `${key} ${manifest[key]}`).join("\n")).digest("hex").slice(0, 16);
  // Named apart from `memory/manifest.json`, which lives in the tree being copied: a backup manifest
  // that shares a file name with a file it copies cannot verify itself.
  writeFileSync(join(dest, BACKUP_MANIFEST), JSON.stringify({ root, checksum, files, bytes, manifest }, null, 2), { mode: 0o600 });
  return { dir: dest, files, bytes, checksum };
}

/** Re-hashes a backup against its own manifest. A restore is only as good as this answer. */
export function verifyKnowledgeBackup(dir: string): { ok: boolean; missing: string[]; changed: string[] } {
  const manifestPath = join(dir, BACKUP_MANIFEST);
  if (!existsSync(manifestPath)) return { ok: false, missing: [BACKUP_MANIFEST], changed: [] };
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { manifest: Record<string, string> };
  const missing: string[] = [];
  const changed: string[] = [];
  for (const [rel, hash] of Object.entries(parsed.manifest)) {
    const path = join(dir, rel);
    if (!existsSync(path)) {
      missing.push(rel);
      continue;
    }
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== hash) changed.push(rel);
  }
  return { ok: missing.length === 0 && changed.length === 0, missing, changed };
}

/**
 * Writes a backup back over the knowledge directory.
 *
 * Deliberately blunt: it is for a drill on an isolated copy, and it says nothing about the new
 * user edits made after the backup was taken. Those are a person's decision, not a restore's.
 */
export function restoreKnowledge(dir: string, root = knowledgeRoot()): { files: number } {
  const manifestPath = join(dir, BACKUP_MANIFEST);
  if (!existsSync(manifestPath)) return { files: 0 };
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { manifest: Record<string, string> };
  let files = 0;
  for (const rel of Object.keys(parsed.manifest)) {
    const from = join(dir, rel);
    if (!existsSync(from)) continue;
    const to = join(root, rel);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    writeFileSync(to, readFileSync(from), { mode: 0o600 });
    files += 1;
  }
  return { files };
}

/** Everything the wiki and the old notes live in, so a backup covers both halves of a migration. */
export function knowledgeRoot(): string {
  return dirname(wikiDir());
}

function migrationJobId(key: string): string {
  return `migrate:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/** The ledger: one applied row per old record, so a second run can say "already there" and mean it. */
function appliedMigrations(): Map<string, { pageId: string }> {
  ensureWikiSchema();
  const rows = db().db.query("SELECT payload FROM wiki_job WHERE reason = 'migrate' AND status = 'applied'").all() as { payload: string }[];
  const out = new Map<string, { pageId: string }>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload) as { key?: string; pageId?: string };
      if (parsed.key) out.set(parsed.key, { pageId: parsed.pageId ?? "" });
    } catch {
      // A row nobody can read is not a claim that a record was migrated.
    }
  }
  return out;
}

function recordMigration(key: string, pageIdValue: string, at: number): void {
  db().db
    .query("INSERT OR REPLACE INTO wiki_job (id, page_id, reason, payload, status, attempts, created_at, updated_at, problem) VALUES (?, ?, 'migrate', ?, 'applied', 1, ?, ?, NULL)")
    .run(migrationJobId(key), pageIdValue, JSON.stringify({ key, pageId: pageIdValue }), at, at);
}

/** What the ledger says, for a report or an operator: which old record went to which page. */
export function migrationLedger(): { key: string; pageId: string }[] {
  return [...appliedMigrations().entries()].map(([key, value]) => ({ key, pageId: value.pageId }));
}

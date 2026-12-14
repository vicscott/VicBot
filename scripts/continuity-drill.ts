/**
 * The upgrade, migration and rollback drill.
 *
 * Run it before a release and after a schema change:
 *
 *   bun scripts/continuity-drill.ts                      # copies ~/.vicbot into a fresh temp directory
 *   bun scripts/continuity-drill.ts --home /tmp/fixture  # uses that home as the source
 *   bun scripts/continuity-drill.ts --work /tmp/drill    # a new or empty destination
 *
 * Safety rules, because this script deletes pages to test a restore:
 *
 * - The source is never modified. There is no `--in-place`: a destructive drill on the only copy of a
 *   person's record is not a drill.
 * - The destination may not be the source, may not be inside it, may not contain it, and may not be a
 *   symlink alias of it. A path that already has content is refused rather than emptied.
 * - A backup that does not verify stops the run before anything is deleted.
 *
 * Every step prints one line of JSON, so a caller can read a single field. The exit code is 0 only
 * when every check passed.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const args = new Map<string, string>();
const argv = process.argv.slice(2);
// `--home=/tmp/x` and `--home /tmp/x` are both in the usage text at the top of this file, so both have to
// work: a drill that refuses because of its own documentation is a drill nobody runs.
for (let i = 0; i < argv.length; i++) {
  const raw = argv[i]!;
  if (!raw.startsWith("--")) continue;
  const [key, value] = raw.replace(/^--/, "").split("=");
  if (!key) continue;
  if (value !== undefined) args.set(key, value);
  else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) args.set(key, argv[++i]!);
  else args.set(key, "true");
}

function refuse(reason: string): never {
  console.error(`refused: ${reason}`);
  process.exit(2);
}

if (args.has("in-place")) refuse("this drill deletes pages to test a restore; run it on a copy, which is the default");
const source = args.get("home") || process.env.VICBOT_HOME || join(homedir(), ".vicbot");
if (!existsSync(source)) refuse(`the source home does not exist: ${source}`);
if (!statSync(source).isDirectory()) refuse(`the source is not a directory: ${source}`);
const sourceReal = realpathSync(source);
const real = join(homedir(), ".vicbot");
const workArg = args.get("work");

/**
 * The canonical form of a path, whether or not it exists yet.
 *
 * On macOS `/var` is a symlink to `/private/var`, so comparing the strings a person typed is not enough
 * to notice that a destination is the source: both spellings have to be resolved to one.
 */
function canonical(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(canonical(parent), absolute.slice(parent.length + 1));
}

/** True when `a` is `b` or lives inside it. */
function overlaps(a: string, b: string): boolean {
  const left = a.endsWith(sep) ? a : a + sep;
  const right = b.endsWith(sep) ? b : b + sep;
  return a === b || left.startsWith(right) || right.startsWith(left);
}

const work = workArg ? resolve(workArg) : mkdtempSync(join(tmpdir(), "vicbot-drill-"));
const workReal = canonical(work);
if (workArg && overlaps(work, resolve(source))) refuse(`the destination ${work} overlaps the source ${resolve(source)}; a drill must not write into either`);
if (workArg && workReal === sourceReal) refuse(`the destination is the source through a symlink: ${work} → ${sourceReal}`);
if (overlaps(workReal, sourceReal)) refuse(`the destination ${workReal} overlaps the source ${sourceReal}; a drill must not write into either`);
if (overlaps(workReal, canonical(real))) refuse(`the destination ${workReal} overlaps the real home ${real}; use a temporary directory`);
if (existsSync(work)) {
  if (!statSync(work).isDirectory()) refuse(`the destination exists and is not a directory: ${work}`);
  const entries = readdirSync(work);
  if (entries.length) refuse(`the destination is not empty (${entries.length} entries): ${work}; use a new directory`);
}
mkdirSync(work, { recursive: true, mode: 0o700 });
if (overlaps(canonical(work), sourceReal)) refuse("the destination resolves inside the source");

const home = work;
cpSync(sourceReal, home, { recursive: true, dereference: false });
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = join(home, "memory");
const backupDir = mkdtempSync(join(tmpdir(), "vicbot-drill-backup-"));

const { Store, useStore, db } = await import("../src/store");
const { applyWikiMigration, backupKnowledge, knowledgeRoot, migrationLedger, planWikiMigration, restoreKnowledge, verifyKnowledgeBackup } = await import("../src/wiki-migrate");
const { listPages, pageId, wikiDir } = await import("../src/wiki");
const { longNotes } = await import("../src/wake/memory");
const { flag } = await import("../src/flags");

const dbFile = [join(home, "vicbot-v1.db"), join(home, "vicbot.db")].find((path) => existsSync(path) && statSync(path).size > 0);
const store = new Store(dbFile ?? join(home, "vicbot.db"));
useStore(store);

const failures: string[] = [];
function line(label: string, value: unknown): void {
  console.log(`${label} ${JSON.stringify(value)}`);
}

/** Every page, by id, with a digest of its body: a set comparison, not a count. */
function inventory(): Map<string, string> {
  return new Map(listPages().map((page) => [page.id, createHash("sha256").update(page.body).digest("hex").slice(0, 16)]));
}

function sameInventory(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, hash] of a) if (b.get(id) !== hash) return false;
  return true;
}

function counts() {
  const tables = (db().db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
  const count = (sql: string) => (db().db.query(sql).get() as { c: number }).c;
  return { tables, tasks: count("SELECT COUNT(*) AS c FROM tasks"), thread: count("SELECT COUNT(*) AS c FROM thread"), notes: longNotes().length, pages: listPages().length };
}

const before = counts();
const beforePages = inventory();
line("before", { db: dbFile ?? null, tables: before.tables.length, tasks: before.tasks, thread: before.thread, notes: before.notes, pages: before.pages });

const plan = planWikiMigration();
line("plan", { items: plan.items.length, ...plan.counts, checksum: plan.checksum, existingPages: plan.existingPages });
if (plan.items.length !== plan.counts.total) failures.push("the plan does not cover every record");
if (plan.counts.total !== before.notes) failures.push(`the plan covers ${plan.counts.total} of ${before.notes} notes`);

// A dry run must not change the store. Counting pages would be satisfied by a run that rewrote two
// pages and added none, so the comparison is the full inventory.
const dry = applyWikiMigration(plan);
line("dry", { ...dry, pages: listPages().length });
if (!sameInventory(beforePages, inventory())) failures.push("a dry run changed the wiki");

const applied = applyWikiMigration(plan, { commit: true });
line("apply", applied);
const afterApply = inventory();
// Two notes can legitimately become one page (a shared subject in one project), so the check is that
// every record's page exists, not that the counts are equal.
const expectedPages = new Set(plan.items.filter((item) => !item.unmigratable && !item.conflict).map((item) => pageId(item.kind, item.slug)));
const missingPages = [...expectedPages].filter((id) => !afterApply.has(id));
line("pages", { expected: expectedPages.size, present: afterApply.size, missing: missingPages.length });
if (missingPages.length) failures.push(`${missingPages.length} record(s) have no page after the migration`);
// A home that already has pages applies nothing and recognises everything. What has to hold is that
// every record is accounted for: written now, already there, or reported as unmigratable.
if (applied.applied + applied.alreadyPresent + applied.skipped + applied.conflicts !== plan.counts.total) {
  failures.push(`the apply phase accounted for ${applied.applied + applied.alreadyPresent + applied.skipped + applied.conflicts} of ${plan.counts.total} records`);
}
if (plan.counts.migratable > 0 && applied.applied === 0 && plan.existingPages === 0) failures.push("nothing was written although the wiki started empty");

// A second run on a home that already has pages must be a no-op, not a failure. The old check wanted
// zero pages before the dry run and counted "already present" against the first run's additions.
const second = planWikiMigration();
const again = applyWikiMigration(second, { commit: true });
line("again", { ...again, existingPagesBefore: second.existingPages });
if (!sameInventory(afterApply, inventory())) failures.push("the second migration changed the wiki");
if (again.applied !== 0) failures.push("a second migration added pages");
if (again.alreadyPresent !== second.counts.migratable) failures.push(`the second run recognised ${again.alreadyPresent} of ${second.counts.migratable} records`);

const ledger = migrationLedger();
const landed = ledger.filter((row) => listPages().some((page) => page.id === row.pageId)).length;
line("ledger", { rows: ledger.length, landed });
if (landed !== ledger.length) failures.push("an old record has no page");

const backup = backupKnowledge(backupDir);
const verified = verifyKnowledgeBackup(backup.dir);
line("backup", { files: backup.files, bytes: backup.bytes, checksum: backup.checksum, verify: verified });
if (!verified.ok) {
  // Stop here. The phases below delete pages, and deleting them without a backup that verified is how
  // a drill becomes the incident.
  line("result", { ok: false, failures: ["the backup did not verify; the destructive phases did not run"] });
  process.exit(3);
}

// The manifest is the record of what should come back: every file, with its digest.
const manifest = JSON.parse(readFileSync(join(backup.dir, "vicbot-backup.json"), "utf8")) as { manifest: Record<string, string>; files: number };
const pagesBeforeDamage = inventory();
const notesBefore = longNotes().map((note) => note.id).sort();
rmSync(wikiDir(), { recursive: true, force: true });
line("damaged", { pages: listPages().length });
if (listPages().length !== 0) failures.push("the damage phase did not clear the wiki");

const restored = restoreKnowledge(backup.dir);
const pagesAfterRestore = inventory();
line("restore", { files: restored.files, samePages: sameInventory(pagesBeforeDamage, pagesAfterRestore), sameNotes: JSON.stringify(longNotes().map((note) => note.id).sort()) === JSON.stringify(notesBefore) });
if (!sameInventory(pagesBeforeDamage, pagesAfterRestore)) failures.push("the restore did not bring the pages back byte for byte");
if (JSON.stringify(longNotes().map((note) => note.id).sort()) !== JSON.stringify(notesBefore)) failures.push("the restore changed the notes");
// Every file the backup claims, by digest, on disk.
let mismatched = 0;
for (const [rel, hash] of Object.entries(manifest.manifest)) {
  const path = join(home, "memory", rel);
  if (!existsSync(path)) {
    mismatched += 1;
    continue;
  }
  if (createHash("sha256").update(readFileSync(path)).digest("hex") !== hash) mismatched += 1;
}
line("restoreFiles", { expected: Object.keys(manifest.manifest).length, mismatched });
if (mismatched) failures.push(`${mismatched} restored file(s) do not match the backup`);

line("afterRestoreMigration", applyWikiMigration(planWikiMigration(), { commit: true }));

const after = counts();
const addedTables = after.tables.filter((name) => !before.tables.includes(name));
const removed = before.tables.filter((name) => !after.tables.includes(name));
line("schema", { added: addedTables, removed });
if (removed.length) failures.push(`tables disappeared: ${removed.join(", ")}`);
if (before.tasks !== after.tasks || before.thread !== after.thread) failures.push("the migration changed task or thread counts");
if (before.notes !== after.notes) failures.push("the migration changed the note count");

const legacy = db().db.query("SELECT id, data FROM tasks LIMIT 3").all() as { id: string; data: string }[];
const readable = legacy.every((row) => JSON.parse(row.data).id === row.id);
line("legacyRead", { rows: legacy.length, readable });
if (legacy.length && !readable) failures.push("an old task row cannot be read through its own columns");

process.env.VICBOT_FLAG_CONTINUITY_RECALL = "0";
process.env.VICBOT_FLAG_WIKI_READ = "0";
line("flagsOff", { recall: flag("continuity.recall"), wikiRead: flag("wiki.read"), resolver: flag("execution.resolver") });
if (flag("continuity.recall") || flag("wiki.read")) failures.push("a flag override did not take effect");

line("backupManifest", { bytes: JSON.stringify(manifest).length, perFile: Object.keys(manifest.manifest).length });
line("result", { ok: failures.length === 0, failures, source: sourceReal, work, knowledgeRoot: knowledgeRoot() });
process.exit(failures.length ? 1 : 0);

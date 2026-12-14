import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { longNotes, projectIdForLabel, remember } from "../src/wake/memory";
import { listPages, readablePages, readPage, wikiDir, writePage } from "../src/wiki";
import {
  applyWikiMigration,
  backupKnowledge,
  knowledgeRoot,
  migrationLedger,
  planWikiMigration,
  restoreKnowledge,
  verifyKnowledgeBackup,
} from "../src/wiki-migrate";
import { grantForTask } from "../src/context/scope";
import type { Task } from "../src/types";

let home = "";
// The suite shares one process: a memory root left pointing at a deleted temp directory makes the
// next file fail for a reason that has nothing to do with what it tests.
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-migrate-"));
  process.env.VICBOT_HOME = home;
  // `config.ts` freezes MEMORY_DIR at import, so the memory root is pointed at the same directory
  // through the variable that is read on every call. Without this, a test writes into the real home.
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
});

/** A note written the way the product writes one: through `remember`, on disk, with its metadata. */
function note(input: { task: string; key: string; subject: string; text: string; project?: string; global?: boolean; area?: "life" | "research" | "general" }) {
  const path = remember(input.task, {
    key: input.key,
    subject: input.subject,
    text: input.text,
    scope: "long",
    visibility: input.global ? "global" : "project",
    project: input.project,
    area: input.area ?? "research",
    origin: "person",
  });
  expect(existsSync(path)).toBe(true);
}

function seed(): void {
  // A project note, and the same subject in a second project: two pages, not one.
  note({ task: "t-alpha", key: "dataset", subject: "用哪个数据集", text: "用内部集，理由是 2021 随访字段齐全。", project: "p1" });
  note({ task: "t-beta", key: "dataset", subject: "用哪个数据集", text: "用公开集，理由是内部集无法共享。", project: "p2" });
  note({ task: "t-gamma", key: "diet", subject: "长期作息", text: "晚上十一点前睡，早上七点起。", global: true, area: "life" });
  // A note that predates provenance: a hand-written file with no source.
  const legacy = join(knowledgeRoot(), "long", "notes", "legacy-x1.md");
  writeFileSync(
    legacy,
    "---\nid: legacy-x1\nkey: 老笔记\ntitle: 老笔记\nsubject: 老笔记\nproject: general\nprojectLabel: General\nvisibility: global\narea: general\norigin: legacy\nsourceRef: \nrecall: true\ncorrects: \nversion: 1\nupdated: 2024-03-02T00:00:00.000Z\nsource: \n---\n这是一条没有来源的老笔记。\n",
    { mode: 0o600 },
  );
}

test("the plan covers every old record and writes nothing", () => {
  seed();
  const notes = longNotes();
  const plan = planWikiMigration();
  expect(notes.length).toBe(4);
  expect(plan.items.length).toBe(notes.length);
  expect(plan.counts.total).toBe(4);
  // One legacy note has no source, so it cannot be cited and is reported rather than invented.
  expect(plan.counts.unmigratable).toBe(1);
  expect(plan.counts.migratable).toBe(3);
  expect(plan.existingPages).toBe(0);
  expect(plan.checksum).toMatch(/^[0-9a-f]{16}$/);
  // Same input, same checksum: the plan is a value an operator can compare across runs.
  expect(planWikiMigration().checksum).toBe(plan.checksum);
  expect(listPages()).toHaveLength(0);
});

test("a dry run counts what it would do and does not write", () => {
  seed();
  const report = applyWikiMigration(planWikiMigration());
  expect(report.applied).toBe(3);
  expect(report.skipped).toBe(1);
  expect(listPages()).toHaveLength(0);
  expect(existsSync(wikiDir())).toBe(false);
});

test("the same subject in two projects stays two pages, each in its own scope", () => {
  seed();
  const report = applyWikiMigration(planWikiMigration(), { commit: true });
  expect(report.applied).toBe(3);
  const pages = listPages();
  expect(pages).toHaveLength(3);
  const dataset = pages.filter((item) => item.title === "用哪个数据集");
  expect(dataset).toHaveLength(2);
  expect(dataset.map((item) => item.scope).sort()).toEqual([`proj:${projectIdForLabel("p1").id}`, `proj:${projectIdForLabel("p2").id}`].sort());
  // A global life note lands under "me", with no project of its own.
  const life = pages.find((item) => item.title === "长期作息")!;
  expect(life.kind).toBe("me");
  expect(life.project).toBe("");
  expect(life.scope).toBe("personal:local");
  // Old files are left exactly where they were: the wiki learns from them, it does not consume them.
  expect(longNotes()).toHaveLength(4);
});

test("a second run adds nothing and says so", () => {
  seed();
  applyWikiMigration(planWikiMigration(), { commit: true });
  const before = listPages().length;
  const again = applyWikiMigration(planWikiMigration(), { commit: true });
  expect(again.applied).toBe(0);
  expect(again.alreadyPresent).toBe(3);
  expect(again.skipped).toBe(1);
  expect(listPages()).toHaveLength(before);
  // The ledger maps each old record to its page, so every old id has a destination.
  const ledger = migrationLedger();
  expect(ledger).toHaveLength(3);
  expect(ledger.every((row) => listPages().some((page) => page.id === row.pageId))).toBe(true);
});

test("a hand edit is a conflict the migration will not overwrite", () => {
  seed();
  applyWikiMigration(planWikiMigration(), { commit: true });
  const page = listPages().find((item) => item.title === "用哪个数据集" && item.project === projectIdForLabel("p1").id)!;
  writePage({ kind: page.kind, title: page.title, project: page.project, body: "用内部集，但由我亲自确认。", scope: page.scope, sources: [{ id: "t-alpha", kind: "task", version: "1" }], origin: "person" });
  // The person's page now outranks the migration, so the next plan reports a conflict.
  const plan = planWikiMigration();
  const conflicted = plan.items.filter((item) => item.conflict);
  expect(conflicted).toHaveLength(1);
  expect(plan.counts.conflicts).toBe(1);
  const report = applyWikiMigration(plan, { commit: true });
  expect(report.conflicts).toBe(1);
  expect(readPage(page.kind, page.slug)!.body).toContain("由我亲自确认");
});

test("a page that vanished after the run is migrated again", () => {
  seed();
  applyWikiMigration(planWikiMigration(), { commit: true });
  expect(listPages()).toHaveLength(3);
  // Someone deleted the wiki directory; the notes are untouched, so the wiki can be rebuilt from them.
  rmSync(wikiDir(), { recursive: true, force: true });
  expect(listPages()).toHaveLength(0);
  const rebuilt = applyWikiMigration(planWikiMigration(), { commit: true });
  expect(rebuilt.applied).toBe(3);
  expect(listPages()).toHaveLength(3);
});

test("a backup can be verified, and a restore drill puts the pages back byte for byte", () => {
  seed();
  applyWikiMigration(planWikiMigration(), { commit: true });
  const before = listPages().map((page) => `${page.id}|${page.version}|${page.body}`).sort();
  const notesBefore = longNotes().map((item) => `${item.id}|${item.text}`).sort();
  const backup = backupKnowledge(join(home, "backup-1"));
  expect(backup.files).toBeGreaterThan(3);
  expect(verifyKnowledgeBackup(backup.dir)).toEqual({ ok: true, missing: [], changed: [] });

  rmSync(join(knowledgeRoot(), "wiki"), { recursive: true, force: true });
  expect(listPages()).toHaveLength(0);
  const restored = restoreKnowledge(backup.dir);
  expect(restored.files).toBe(backup.files);
  expect(listPages().map((page) => `${page.id}|${page.version}|${page.body}`).sort()).toEqual(before);
  // The old notes come back with the pages, so a restore is not a half-restore.
  expect(longNotes().map((item) => `${item.id}|${item.text}`).sort()).toEqual(notesBefore);
  // And a restore does not make the next migration think it has work to do.
  expect(applyWikiMigration(planWikiMigration(), { commit: true }).applied).toBe(0);
});

test("a corrupted backup is reported, not trusted", () => {
  seed();
  applyWikiMigration(planWikiMigration(), { commit: true });
  const backup = backupKnowledge(join(home, "backup-2"));
  const one = listPages()[0]!;
  writeFileSync(join(backup.dir, "wiki", one.kind, `${one.slug}.md`), "tampered\n", { mode: 0o600 });
  const check = verifyKnowledgeBackup(backup.dir);
  expect(check.ok).toBe(false);
  expect(check.changed).toContain(`wiki/${one.kind}/${one.slug}.md`);
});

test("migrated pages obey scope: a project page is not readable from another project", () => {
  seed();
  applyWikiMigration(planWikiMigration(), { commit: true });
  // The note's project is the id `remember` allocated for the label "p1", which is what a grant holds.
  const project = listPages().find((page) => page.project && page.title === "用哪个数据集")!.project;
  const p1 = grantForTask({ id: "t9", title: "t", goal: "g", role: "explore", rootId: "t9", meta: { project } } as unknown as Task);
  const titles = readablePages(p1).map((page) => `${page.project}:${page.title}`);
  expect(titles).toContain(`${project}:用哪个数据集`);
  // The other project's page with the identical title is not visible and its title is not leaked.
  expect(titles.filter((title) => title.endsWith(":用哪个数据集"))).toHaveLength(1);
  // A coder may not read organized knowledge at all, whatever the page says.
  const coder = grantForTask({ id: "t10", title: "t", goal: "g", role: "build", rootId: "t10", meta: {} } as unknown as Task);
  expect(readablePages(coder)).toHaveLength(0);
});

test("a note edited since the last run does not silently rewrite its page", () => {
  seed();
  applyWikiMigration(planWikiMigration(), { commit: true });
  note({ task: "t-gamma", key: "diet", subject: "长期作息", text: "晚上十点半睡，早上六点半起。", global: true, area: "life" });
  const report = applyWikiMigration(planWikiMigration(), { commit: true });
  // The old key already landed, so nothing is rewritten: a changed note is a new decision, and it
  // reaches the wiki through the reviewed queue where the difference can be seen, not by re-migration.
  expect(report.alreadyPresent).toBeGreaterThanOrEqual(3);
  const life = listPages().find((page) => page.title === "长期作息")!;
  expect(life.body).toContain("十一点前睡");
  expect(readFileSync(join(wikiDir(), "me", `${life.slug}.md`), "utf8")).toContain("十一点前睡");
});

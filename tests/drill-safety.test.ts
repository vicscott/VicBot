import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { ensureMemory, remember } from "../src/wake/memory";

/**
 * The drill script is the one piece of this system that deletes pages on purpose. Its guards are
 * therefore tested the way a person would use it: run it as a subprocess, look at the exit code and at
 * the JSON it prints, and check that the source is untouched.
 */

const script = join(import.meta.dir, "..", "scripts", "continuity-drill.ts");

function run(args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, VICBOT_HARNESSES: "null", ...env },
  });
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  const field = (label: string): Record<string, unknown> | null => {
    const row = stdout.split("\n").find((entry) => entry.startsWith(`${label} `));
    return row ? (JSON.parse(row.slice(label.length + 1)) as Record<string, unknown>) : null;
  };
  return { code: result.exitCode ?? -1, stdout, stderr, field };
}

/** A source home with two project notes, in two new destinations. */
function fixtureHome(): string {
  const root = mkdtempSync(join(tmpdir(), "vicbot-drill-test-"));
  const home = join(root, "source");
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  for (const project of ["alpha", "beta"]) {
    remember(project, { scope: "long", visibility: "project", origin: "person", area: "research", project, key: "dataset", subject: "Dataset", text: `Research material for ${project}` });
  }
  return home;
}

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  process.env.VICBOT_HOME = ORIGINAL_HOME;
  process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

// A fixture home is a temporary directory that this file is done with. Leaving it in the environment
// pointed every later file at a deleted directory, which is how nine memory tests in another file came
// to fail only when this one ran first.
afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

test("a destination that overlaps the source is refused before anything is deleted", () => {
  const home = fixtureHome();
  for (const work of [home, join(home, "inside"), join(home, "..")]) {
    const result = run([`--home=${home}`, `--work=${work}`]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("overlap");
  }
  // The source still has its notes.
  const notes = join(home, "memory", "long", "notes");
  expect(readdirSync(notes).length).toBeGreaterThan(0);
});

test("the space form of --home and --work works, because that is what the usage text shows", () => {
  const home = fixtureHome();
  const work = join(home, "..", "spaced");
  const result = run(["--home", home, "--work", work]);
  expect(result.stderr).not.toContain("the source home does not exist");
  expect(result.code).toBe(0);
  expect(result.field("result")).toMatchObject({ ok: true, failures: [] });
});

test("a destination that is a symlink to the source is refused", () => {
  const home = fixtureHome();
  const alias = join(home, "..", "alias");
  symlinkSync(home, alias);
  const result = run([`--home=${home}`, `--work=${alias}`]);
  expect(result.code).toBe(2);
  expect(result.stderr.toLowerCase()).toContain("symlink");
});

test("a destination that already has content is refused rather than emptied", () => {
  const home = fixtureHome();
  const work = join(home, "..", "busy");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "keep.txt"), "not yours to delete");
  const result = run([`--home=${home}`, `--work=${work}`]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("not empty");
  expect(readdirSync(work)).toEqual(["keep.txt"]);
});

test("--in-place is refused: a destructive drill on the only copy is not a drill", () => {
  const home = fixtureHome();
  const result = run([`--home=${home}`, "--in-place"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("copy");
});

test("a first drill migrates, and a second drill on the result is a no-op that still passes", () => {
  const home = fixtureHome();
  const root = join(home, "..");
  const first = run([`--home=${home}`, `--work=${join(root, "first")}`]);
  expect(first.code).toBe(0);
  expect(first.field("apply")).toMatchObject({ applied: 2 });
  expect(first.field("result")).toMatchObject({ ok: true, failures: [] });
  expect(first.field("dry")).toMatchObject({ applied: 2 });

  // The second run starts from a home that already has both pages. It must exit 0, apply nothing and
  // recognise both records: the first version of this script exited 1 here.
  const second = run([`--home=${join(root, "first")}`, `--work=${join(root, "second")}`]);
  expect(second.code).toBe(0);
  expect(second.field("before")).toMatchObject({ pages: 2 });
  expect(second.field("apply")).toMatchObject({ applied: 0 });
  expect(second.field("again")).toMatchObject({ applied: 0, alreadyPresent: 2 });
  expect(second.field("result")).toMatchObject({ ok: true, failures: [] });
});

test("a dry run leaves the wiki exactly as it was, byte for byte", () => {
  const home = fixtureHome();
  const result = run([`--home=${home}`, `--work=${join(home, "..", "dry")}`]);
  expect(result.code).toBe(0);
  // The script asserts this internally with a digest per page; the line it prints is the evidence.
  expect(result.field("dry")).toMatchObject({ pages: 0 });
  expect(result.field("result")).toMatchObject({ ok: true });
});

test("the restore phase checks every file against the backup manifest", () => {
  const home = fixtureHome();
  const result = run([`--home=${home}`, `--work=${join(home, "..", "restore")}`]);
  expect(result.code).toBe(0);
  const restore = result.field("restoreFiles") as { expected: number; mismatched: number };
  expect(restore.expected).toBeGreaterThan(2);
  expect(restore.mismatched).toBe(0);
});

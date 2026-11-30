import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installHarness, planHarnessInstall, planHarnessRemove, removeHarness } from "../src/harness/install";
import { loadHarnesses, setHarnesses } from "../src/harness/registry";

const ROOT = resolve(import.meta.dir, "..");
const EXAMPLE = join(ROOT, "examples/harness-echo");

afterEach(() => setHarnesses([]));

function userDir(): string {
  return mkdtempSync(join(tmpdir(), "vicbot-user-harness-"));
}

function sourceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  cpSync(EXAMPLE, dir, { recursive: true });
  return dir;
}

/** The bundled example is test-only; a real install drops that flag. */
function realExample(): string {
  const dir = sourceDir();
  const path = join(dir, "harness.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  delete manifest.test;
  writeFileSync(path, JSON.stringify(manifest, null, 2));
  return dir;
}

function manifest(dir: string, raw: Record<string, unknown>): string {
  const path = join(dir, "harness.json");
  writeFileSync(path, JSON.stringify({ name: "Plugin", protocol: "1.0", probe: [], routes: ["explore"], roles: ["worker"], ...raw }));
  return path;
}

function stdio(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "demo", entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] }, ...over };
}

/** A minimal valid folder plugin. */
function plugin(id: string): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  manifest(dir, stdio({ id }));
  writeFileSync(join(dir, "main.ts"), "// plugin\n");
  return dir;
}

function flatManifest(dir: string, id: string): string {
  const path = join(dir, `${id}.json`);
  writeFileSync(path, JSON.stringify({ id, name: id, protocol: "1.0", entry: { kind: "stdio", cmd: [process.execPath, "--version"] }, probe: ["--version"], routes: ["explore"], roles: ["worker"] }));
  return path;
}

/** The test preload pins VICBOT_HARNESSES=null; a scan of a user directory must lift it. */
async function scan(dir: string) {
  const previous = process.env.VICBOT_HARNESSES;
  delete process.env.VICBOT_HARNESSES;
  try {
    return await loadHarnesses([dir]);
  } finally {
    process.env.VICBOT_HARNESSES = previous;
  }
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o7777;
}

test("a plugin folder installs with its files and loads from the user directory", async () => {
  const dir = userDir();
  const src = realExample();
  const plan = planHarnessInstall(src, { dir });
  expect(plan.problems).toEqual([]);
  expect(plan).toMatchObject({ kind: "folder", id: "echo", existing: false, destination: join(dir, "echo") });
  expect(plan.files).toBeGreaterThan(0);
  // A preview writes nothing.
  expect(existsSync(plan.destination)).toBe(false);

  const r = installHarness(src, { dir });
  expect(r).toMatchObject({ id: "echo", replaced: false });
  expect(existsSync(join(dir, "echo", "harness.json"))).toBe(true);
  expect(existsSync(join(dir, "echo", "main.ts"))).toBe(true);
  const loaded = await scan(dir);
  expect(loaded.map((h) => h.manifest.id)).toEqual(["echo"]);
  expect(loaded[0]!.available).toBe(true);
  expect(loaded[0]!.manifest.entry.cmd).toEqual(["bun", "run", join(dir, "echo", "main.ts")]);
});

test("an existing id needs force, and a replacement keeps the rest of the tree", () => {
  const dir = userDir();
  const src = realExample();
  installHarness(src, { dir });
  writeFileSync(join(src, "extra.txt"), "second version");
  expect(() => installHarness(src, { dir })).toThrow("already installed");
  const r = installHarness(src, { dir, force: true });
  expect(r.replaced).toBe(true);
  expect(readFileSync(join(dir, "echo", "extra.txt"), "utf8")).toBe("second version");
  expect(existsSync(join(dir, "echo", "main.ts"))).toBe(true);
});

test("a folder with a broken or escaping command fails before installation", () => {
  const dir = userDir();
  const missing = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  manifest(missing, stdio());
  expect(planHarnessInstall(missing, { dir }).problems.join(" ")).toContain("is not in the plugin folder");

  const escaping = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  manifest(escaping, stdio({ entry: { kind: "stdio", cmd: [process.execPath, "../outside.ts"] } }));
  expect(planHarnessInstall(escaping, { dir }).problems.join(" ")).toContain("points outside the plugin folder");
  expect(existsSync(join(dir, "demo"))).toBe(false);
});

test("a single-file manifest works with PATH commands but not relative ones", () => {
  const dir = userDir();
  const flat = mkdtempSync(join(tmpdir(), "vicbot-flat-"));
  const path = flatManifest(flat, "demo");
  const plan = planHarnessInstall(path, { dir });
  expect(plan.problems).toEqual([]);
  expect(plan.destination).toBe(join(dir, "demo.json"));
  installHarness(path, { dir });
  expect(JSON.parse(readFileSync(join(dir, "demo.json"), "utf8"))).toMatchObject({ id: "demo" });

  const relative = join(flat, "relative.json");
  writeFileSync(relative, JSON.stringify({ id: "relative", protocol: "1.0", entry: { kind: "stdio", cmd: ["bun", "run", "./main.ts"] }, routes: ["explore"] }));
  expect(planHarnessInstall(relative, { dir }).problems.join(" ")).toContain("single-file manifest cannot carry");
});

test("in-process modules, built-in ids and symlinks are refused", () => {
  const dir = userDir();
  const inproc = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  manifest(inproc, { id: "mine", entry: { kind: "in-process", module: "null", cmd: ["null"] } });
  expect(planHarnessInstall(inproc, { dir }).problems.join(" ")).toContain("must use a stdio entry");

  const builtin = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  manifest(builtin, stdio({ id: "pi" }));
  expect(planHarnessInstall(builtin, { dir }).problems.join(" ")).toContain("built-in harness id");

  const linked = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  manifest(linked, stdio());
  writeFileSync(join(linked, "main.ts"), "// plugin\n");
  symlinkSync("/etc/hosts", join(linked, "hosts"));
  expect(planHarnessInstall(linked, { dir }).problems.join(" ")).toContain("symlink");
  expect(existsSync(join(dir, "demo"))).toBe(false);
});

test("the bundled example warns that it is test-only", () => {
  const dir = userDir();
  const warnings = planHarnessInstall(sourceDir(), { dir }).warnings.join(" ");
  expect(warnings).toContain("test-only");
});

test("a symlinked harness.json is refused before it is read", () => {
  if (process.platform === "win32") return;
  const src = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  writeFileSync(join(src, "main.ts"), "// plugin\n");
  symlinkSync("/etc/hosts", join(src, "harness.json"));
  expect(planHarnessInstall(src, { dir: userDir() }).problems.join(" ")).toContain("harness.json is a symlink");
});

test("a FIFO harness.json is refused instead of blocking the preview", () => {
  if (process.platform === "win32") return;
  const mkfifo = Bun.which("mkfifo");
  if (!mkfifo) return;
  const src = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  if (Bun.spawnSync([mkfifo, join(src, "harness.json")]).exitCode !== 0) return;
  const started = Date.now();
  const plan = planHarnessInstall(src, { dir: userDir() });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(plan.problems.join(" ")).toContain("not a regular file");
});

test("oversized manifests are refused before parsing", () => {
  const dir = userDir();
  const folder = mkdtempSync(join(tmpdir(), "vicbot-src-harness-"));
  writeFileSync(join(folder, "harness.json"), " ".repeat(2 * 1024 * 1024));
  expect(planHarnessInstall(folder, { dir }).problems.join(" ")).toContain("larger than 1024 KiB");

  const flat = join(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "big.json");
  writeFileSync(flat, " ".repeat(2 * 1024 * 1024));
  expect(planHarnessInstall(flat, { dir }).problems.join(" ")).toContain("larger than 1024 KiB");
});

test("a harness directory inside the plugin is refused, not copied into itself", () => {
  const src = plugin("demo");
  const inner = join(src, ".vicbot", "harness");
  expect(planHarnessInstall(src, { dir: inner }).problems.join(" ")).toContain("inside the plugin folder");
  expect(() => installHarness(src, { dir: inner, force: true })).toThrow("inside the plugin folder");
  expect(existsSync(inner)).toBe(false);
});

test("a harness directory containing '..' is refused", () => {
  const src = plugin("demo");
  const dir = `${userDir()}/x/../harness`;
  expect(planHarnessInstall(src, { dir }).problems.join(" ")).toContain("may not contain a '..' segment");
  expect(() => installHarness(src, { dir })).toThrow("may not contain a '..' segment");
});

test("a symlink at the destination is foreign, never followed or replaced", () => {
  if (process.platform === "win32") return;
  const dir = userDir();
  const src = plugin("demo");
  mkdirSync(join(dir, "real-target"));
  symlinkSync(join(dir, "real-target"), join(dir, "demo"));
  expect(planHarnessInstall(src, { dir }).problems.join(" ")).toContain("not an installed harness");
  expect(() => installHarness(src, { dir, force: true })).toThrow("not an installed harness");
  expect(lstatSync(join(dir, "demo")).isSymbolicLink()).toBe(true);
});

test("--force never deletes something that is not an installed harness", () => {
  const dir = userDir();
  const src = plugin("demo");

  mkdirSync(join(dir, "demo"));
  writeFileSync(join(dir, "demo", "budget.txt"), "keep");
  expect(planHarnessInstall(src, { dir }).problems.join(" ")).toContain("not an installed harness");
  expect(() => installHarness(src, { dir, force: true })).toThrow("not an installed harness");
  expect(readFileSync(join(dir, "demo", "budget.txt"), "utf8")).toBe("keep");

  const flatSrc = flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo");
  mkdirSync(join(dir, "demo.json"));
  writeFileSync(join(dir, "demo.json", "keep.txt"), "keep");
  expect(planHarnessInstall(flatSrc, { dir }).problems.join(" ")).toContain("not an installed harness");
  expect(() => installHarness(flatSrc, { dir, force: true })).toThrow("not an installed harness");
  expect(readFileSync(join(dir, "demo.json", "keep.txt"), "utf8")).toBe("keep");

  const fileDir = userDir();
  writeFileSync(join(fileDir, "demo"), "keep");
  expect(planHarnessInstall(src, { dir: fileDir }).problems.join(" ")).toContain("not an installed harness");
});

test("the same id cannot be installed in both folder and flat form", () => {
  const dir = userDir();
  const flat = flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo");
  installHarness(flat, { dir });
  expect(planHarnessInstall(plugin("demo"), { dir }).problems.join(" ")).toContain("already installed as");

  const folderDir = userDir();
  installHarness(plugin("demo"), { dir: folderDir });
  expect(planHarnessInstall(flat, { dir: folderDir }).problems.join(" ")).toContain("already installed as");

  if (process.platform !== "win32") {
    const aliasDir = userDir();
    symlinkSync(flat, join(aliasDir, "demo.json"));
    expect(planHarnessInstall(plugin("demo"), { dir: aliasDir }).problems.join(" ")).toContain("move it aside");
    expect(() => installHarness(plugin("demo"), { dir: aliasDir })).toThrow("move it aside");
  }
});

test("a force replace restores the previous copy when the other form appears at the seam", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  const flat = flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo");
  expect(() =>
    installHarness(plugin("demo"), {
      dir,
      force: true,
      __beforeReplace: () => cpSync(flat, join(dir, "demo.json")),
    }),
  ).toThrow("already installed as");
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
  expect(existsSync(join(dir, "demo.json"))).toBe(true);
});

test("a foreign entry created at the destination during a force replace is preserved", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  expect(() =>
    installHarness(plugin("demo"), {
      dir,
      force: true,
      __beforePublish: () => mkdirSync(join(dir, "demo")),
    }),
  ).toThrow("previous copy is preserved");
  expect(lstatSync(join(dir, "demo")).isDirectory()).toBe(true);
  expect(readdirSync(join(dir, "demo"))).toEqual([]);
  const staging = readdirSync(dir).find((name) => name.startsWith(".install-"));
  expect(staging).toBeTruthy();
  expect(existsSync(join(dir, staging!, "previous", "harness.json"))).toBe(true);
});

test("a foreign flat manifest created during a force replace is preserved", () => {
  const dir = userDir();
  installHarness(flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo"), { dir });
  const next = flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo");
  expect(() =>
    installHarness(next, {
      dir,
      force: true,
      __beforePublish: () => writeFileSync(join(dir, "demo.json"), "foreign"),
    }),
  ).toThrow("previous copy is preserved");
  expect(readFileSync(join(dir, "demo.json"), "utf8")).toBe("foreign");
  const staging = readdirSync(dir).find((name) => name.startsWith(".install-"));
  expect(staging).toBeTruthy();
  expect(existsSync(join(dir, staging!, "previous"))).toBe(true);
});

test("a throw before publishing restores the previous copy", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  expect(() =>
    installHarness(plugin("demo"), {
      dir,
      force: true,
      __beforePublish: () => {
        throw new Error("seam failure");
      },
    }),
  ).toThrow("seam failure");
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
  expect(readdirSync(dir).filter((name) => name.startsWith(".install-"))).toEqual([]);
});

test("the other form appearing before publish restores and fails", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  const flat = flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo");
  expect(() =>
    installHarness(plugin("demo"), {
      dir,
      force: true,
      __beforePublish: () => cpSync(flat, join(dir, "demo.json")),
    }),
  ).toThrow("already installed as");
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
  expect(existsSync(join(dir, "demo.json"))).toBe(true);
});

test("a lock that has not recorded its owner yet is not stolen", () => {
  const dir = userDir();
  writeFileSync(join(dir, ".lock"), "");
  expect(() => installHarness(plugin("demo"), { dir })).toThrow("in progress");
  expect(existsSync(join(dir, ".lock"))).toBe(true);
});

test("a live owner's lock is never stale, even when the file is old", () => {
  const dir = userDir();
  const lock = join(dir, ".lock");
  writeFileSync(lock, `${process.pid}\n`);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(lock, old, old);
  expect(() => installHarness(plugin("demo"), { dir })).toThrow("in progress");
});

test("a lock that cannot be inspected is not stolen", () => {
  if (process.platform === "win32") return;
  const dir = userDir();
  const lock = join(dir, ".lock");
  writeFileSync(lock, `${process.pid}\n`);
  chmodSync(lock, 0o000);
  try {
    expect(() => installHarness(plugin("demo"), { dir })).toThrow(/could not be inspected|in progress/);
  } finally {
    chmodSync(lock, 0o600);
  }
});

test("release leaves a lock that was replaced during the operation", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  installHarness(plugin("demo"), {
    dir,
    force: true,
    __beforeReplace: () => writeFileSync(join(dir, ".lock"), "someone-else\n"),
  });
  expect(readFileSync(join(dir, ".lock"), "utf8")).toBe("someone-else\n");
});

test("a special or symlinked lock is refused instead of blocking", () => {
  if (process.platform === "win32") return;
  const dir = userDir();
  symlinkSync("/etc/hosts", join(dir, ".lock"));
  expect(() => installHarness(plugin("demo"), { dir })).toThrow("not a lock file");

  const fifoDir = userDir();
  const mkfifo = Bun.which("mkfifo");
  if (!mkfifo) return;
  if (Bun.spawnSync([mkfifo, join(fifoDir, ".lock")]).exitCode !== 0) return;
  const started = Date.now();
  expect(() => installHarness(plugin("demo"), { dir: fifoDir })).toThrow("not a lock file");
  expect(Date.now() - started).toBeLessThan(1000);
});

test("an interrupted publish claim is recovered on the next install", async () => {
  const dir = userDir();
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  mkdirSync(join(dir, "demo"));
  writeFileSync(join(dir, ".claim-demo"), `${child.pid}\n`);
  installHarness(plugin("demo"), { dir });
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
  expect(existsSync(join(dir, ".claim-demo"))).toBe(false);
});

test("a live install claim blocks instead of being reclaimed", () => {
  const dir = userDir();
  mkdirSync(join(dir, "demo"));
  writeFileSync(join(dir, ".claim-demo"), `${process.pid}\n`);
  const plan = planHarnessInstall(plugin("demo"), { dir });
  expect(plan.problems.join(" ")).toContain("exists but is not an installed harness");
  expect(() => installHarness(plugin("demo"), { dir })).toThrow("exists but is not an installed harness");
});

test("a completed publish clears its claim, and a stale sidecar is ignored", async () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  expect(existsSync(join(dir, ".claim-demo"))).toBe(false);
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  writeFileSync(join(dir, ".claim-demo"), `${child.pid}\n`);
  installHarness(plugin("demo"), { dir, force: true });
  expect(existsSync(join(dir, ".claim-demo"))).toBe(false);
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
});

test("an absolute command into the plugin is refused through a symlinked ancestor", () => {
  if (process.platform === "win32") return;
  const real = mkdtempSync(join(tmpdir(), "vicbot-real-"));
  const src = join(real, "demo");
  cpSync(plugin("demo"), src, { recursive: true });
  const aliasParent = mkdtempSync(join(tmpdir(), "vicbot-alias-"));
  symlinkSync(real, join(aliasParent, "alias"));
  manifest(src, stdio({ entry: { kind: "stdio", cmd: [process.execPath, join(real, "demo", "main.ts")] } }));
  expect(planHarnessInstall(join(aliasParent, "alias", "demo"), { dir: userDir() }).problems.join(" ")).toContain("points inside the plugin folder");
});

test("a flat install is blocked by any entry under the folder name", () => {
  const dir = userDir();
  mkdirSync(join(dir, "demo"));
  const flat = flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo");
  expect(planHarnessInstall(flat, { dir }).problems.join(" ")).toContain("move it aside");
  expect(() => installHarness(flat, { dir })).toThrow("move it aside");
});

test("a live lock blocks a second operation, and a dead process's lock is reclaimed", async () => {
  const dir = userDir();
  writeFileSync(join(dir, ".lock"), `${process.pid}\n`);
  expect(() => installHarness(plugin("demo"), { dir })).toThrow("in progress");
  expect(existsSync(join(dir, ".lock"))).toBe(true);

  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  writeFileSync(join(dir, ".lock"), `${child.pid}\n`);
  installHarness(plugin("demo"), { dir });
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
  expect(existsSync(join(dir, ".lock"))).toBe(false);
});

test("an entry command under a path the installer skips is refused", () => {
  const dir = userDir();
  const src = plugin("demo");
  mkdirSync(join(src, ".git", "hooks"), { recursive: true });
  writeFileSync(join(src, ".git", "hooks", "run.sh"), "#!/bin/sh\n");
  manifest(src, stdio({ entry: { kind: "stdio", cmd: [process.execPath, "./.git/hooks/run.sh"] } }));
  expect(planHarnessInstall(src, { dir }).problems.join(" ")).toContain("skips (.git");
  expect(() => installHarness(src, { dir })).toThrow("skips (.git");
});

test("a case-variant path cannot smuggle a skipped entry past the copy", () => {
  const dir = userDir();
  const src = plugin("demo");
  mkdirSync(join(src, ".git", "hooks"), { recursive: true });
  writeFileSync(join(src, ".git", "hooks", "run.sh"), "#!/bin/sh\n");
  manifest(src, stdio({ entry: { kind: "stdio", cmd: [process.execPath, "./.GIT/hooks/run.sh"] } }));
  const plan = planHarnessInstall(src, { dir });
  expect(plan.problems.length).toBeGreaterThan(0);
  expect(() => installHarness(src, { dir })).toThrow();
});

test("a path whose '..' resolves out of a skipped directory is allowed", () => {
  const dir = userDir();
  const src = plugin("demo");
  mkdirSync(join(src, ".git"));
  manifest(src, stdio({ entry: { kind: "stdio", cmd: [process.execPath, "./.git/../main.ts"] } }));
  expect(planHarnessInstall(src, { dir }).problems).toEqual([]);
  installHarness(src, { dir });
  expect(existsSync(join(dir, "demo", "main.ts"))).toBe(true);
});

test("an absolute command into the source folder is refused as not self-contained", () => {
  const dir = userDir();
  const src = plugin("demo");
  manifest(src, stdio({ entry: { kind: "stdio", cmd: [process.execPath, join(src, "main.ts")] } }));
  expect(planHarnessInstall(src, { dir }).problems.join(" ")).toContain("points inside the plugin folder");
  expect(() => installHarness(src, { dir })).toThrow("points inside the plugin folder");
});

test("--force restores a foreign directory swapped in after the destination check", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  const original = join(dir, "demo-original");
  const foreign = mkdtempSync(join(tmpdir(), "vicbot-foreign-"));
  writeFileSync(join(foreign, "valuable.txt"), "keep");
  expect(() =>
    installHarness(plugin("demo"), {
      dir,
      force: true,
      __beforeReplace: () => {
        renameSync(join(dir, "demo"), original);
        renameSync(foreign, join(dir, "demo"));
      },
    }),
  ).toThrow("changed while it was being replaced");
  expect(readFileSync(join(dir, "demo", "valuable.txt"), "utf8")).toBe("keep");
  expect(existsSync(join(original, "harness.json"))).toBe(true);
});

test("a copied plugin keeps private directories private and loses write/setuid bits", () => {
  const dir = userDir();
  const src = plugin("demo");
  mkdirSync(join(src, "private"), { mode: 0o700 });
  writeFileSync(join(src, "private", "token.txt"), "secret");
  writeFileSync(join(src, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(src, "run.sh"), 0o777);
  writeFileSync(join(src, "setuid.sh"), "#!/bin/sh\n");
  chmodSync(join(src, "setuid.sh"), 0o4755);

  installHarness(src, { dir });
  expect(modeOf(join(dir, "demo", "private")) & 0o077).toBe(0);
  expect(modeOf(join(dir, "demo", "run.sh")) & 0o022).toBe(0);
  expect(modeOf(join(dir, "demo", "setuid.sh")) & 0o7000).toBe(0);
});

test("dot-prefixed staging and archive leftovers are not scanned as plugins", async () => {
  const dir = userDir();
  installHarness(realExample(), { dir });
  for (const name of [".install-echo-999-1", ".backup-echo-999-1", ".removed/999-echo"]) {
    const path = join(dir, name);
    mkdirSync(path, { recursive: true });
    cpSync(join(dir, "echo"), path, { recursive: true });
  }
  const loaded = await scan(dir);
  expect(loaded.map((h) => h.manifest.id)).toEqual(["echo"]);
  expect(loaded[0]!.manifest.entry.cmd).toEqual(["bun", "run", join(dir, "echo", "main.ts")]);
});

test("remove archives the plugin and refuses built-ins, invalid ids and unknown ids", async () => {
  const dir = userDir();
  installHarness(realExample(), { dir });
  const plan = planHarnessRemove("echo", { dir });
  expect(plan.targets).toEqual([join(dir, "echo")]);
  const r = removeHarness("echo", { dir });
  expect(r.removed).toEqual([join(dir, "echo")]);
  expect(existsSync(join(dir, "echo"))).toBe(false);
  expect(existsSync(join(r.archiveTo, "echo", "harness.json"))).toBe(true);
  expect(await scan(dir)).toEqual([]);

  expect(() => removeHarness("echo", { dir })).toThrow("no user-installed harness");
  expect(() => planHarnessRemove("pi", { dir })).toThrow("built-in");
  expect(() => planHarnessRemove("../escape", { dir })).toThrow("not a valid harness id");
});

test("removal archives into an exclusively claimed directory", () => {
  const dir = userDir();
  installHarness(realExample(), { dir });
  const stamp = 1_700_000_000_000;
  const root = join(dir, ".removed");
  mkdirSync(join(root, `${stamp}-echo`), { recursive: true });
  writeFileSync(join(root, `${stamp}-echo`, "keep.txt"), "keep");
  const realNow = Date.now;
  Date.now = () => stamp;
  try {
    const r = removeHarness("echo", { dir });
    expect(r.archiveTo).toBe(join(root, `${stamp}-echo-1`));
    expect(existsSync(join(r.archiveTo, "echo", "harness.json"))).toBe(true);
    expect(readFileSync(join(root, `${stamp}-echo`, "keep.txt"), "utf8")).toBe("keep");
  } finally {
    Date.now = realNow;
  }
});

test("a failed removal rolls back both targets and leaves another archive untouched", () => {
  const dir = userDir();
  installHarness(realExample(), { dir });
  flatManifest(dir, "echo");
  const stamp = 1_700_000_000_001;
  const root = join(dir, ".removed");
  mkdirSync(join(root, `${stamp}-echo`), { recursive: true });
  writeFileSync(join(root, `${stamp}-echo`, "keep.txt"), "keep");
  const realNow = Date.now;
  Date.now = () => stamp;
  try {
    expect(() =>
      removeHarness("echo", {
        dir,
        __beforeMove: (target) => {
          if (target.endsWith("echo.json")) throw new Error("injected failure");
        },
      }),
    ).toThrow("injected failure");
    expect(existsSync(join(dir, "echo", "harness.json"))).toBe(true);
    expect(existsSync(join(dir, "echo.json"))).toBe(true);
    expect(readFileSync(join(root, `${stamp}-echo`, "keep.txt"), "utf8")).toBe("keep");
    expect(existsSync(join(root, `${stamp}-echo-1`))).toBe(false);
  } finally {
    Date.now = realNow;
  }
});

test("a symlinked plugin folder is left in place, not archived", () => {
  if (process.platform === "win32") return;
  const dir = userDir();
  installHarness(flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo"), { dir });
  const real = mkdtempSync(join(tmpdir(), "vicbot-real-"));
  symlinkSync(real, join(dir, "demo"));
  const plan = planHarnessRemove("demo", { dir });
  expect(plan.targets).toEqual([join(dir, "demo.json")]);
  expect(plan.left).toEqual([join(dir, "demo")]);
  removeHarness("demo", { dir });
  expect(lstatSync(join(dir, "demo")).isSymbolicLink()).toBe(true);
});

test("an unsearchable plugin folder is refused with a recovery hint", () => {
  if (process.platform === "win32") return;
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  chmodSync(join(dir, "demo"), 0o000);
  try {
    expect(() => planHarnessRemove("demo", { dir })).toThrow("restore owner access");
    expect(() => removeHarness("demo", { dir })).toThrow("restore owner access");
    expect(existsSync(join(dir, "demo"))).toBe(true);
  } finally {
    chmodSync(join(dir, "demo"), 0o700);
  }
  const r = removeHarness("demo", { dir });
  expect(existsSync(join(r.archiveTo, "demo", "harness.json"))).toBe(true);
});

test("a corrupt manifest is still archivable", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  writeFileSync(join(dir, "demo", "harness.json"), "{not json");
  const r = removeHarness("demo", { dir });
  expect(existsSync(join(r.archiveTo, "demo", "harness.json"))).toBe(true);
});

test("a target replaced before the move is not archived", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  expect(() =>
    removeHarness("demo", {
      dir,
      __beforeMove: () => {
        renameSync(join(dir, "demo"), join(dir, "demo-old"));
        mkdirSync(join(dir, "demo"));
        writeFileSync(join(dir, "demo", "valuable.txt"), "keep");
        manifest(join(dir, "demo"), stdio({ id: "demo" }));
      },
    }),
  ).toThrow("changed while it was being removed");
  expect(readFileSync(join(dir, "demo", "valuable.txt"), "utf8")).toBe("keep");
  expect(existsSync(join(dir, "demo-old", "harness.json"))).toBe(true);
});

test("rollback leaves a foreign entry and keeps the archived copy", () => {
  const dir = userDir();
  installHarness(realExample(), { dir });
  flatManifest(dir, "echo");
  expect(() =>
    removeHarness("echo", {
      dir,
      __beforeMove: (target) => {
        if (target.endsWith("echo.json")) {
          writeFileSync(join(dir, "echo"), "foreign");
          throw new Error("injected failure");
        }
      },
    }),
  ).toThrow("some files remain archived");
  expect(readFileSync(join(dir, "echo"), "utf8")).toBe("foreign");
  const root = join(dir, ".removed");
  const archive = readdirSync(root).find((name) => name.includes("echo"));
  expect(archive).toBeTruthy();
  expect(existsSync(join(root, archive!, "echo", "harness.json"))).toBe(true);
});

test("an archive root equal to the harness directory is refused", () => {
  const base = mkdtempSync(join(tmpdir(), "vicbot-dot-"));
  const dir = join(base, ".harness");
  mkdirSync(dir);
  installHarness(plugin("demo"), { dir });
  expect(() => removeHarness("demo", { dir, archiveRoot: dir })).toThrow("harness directory itself");
});

test("remove archives the owned form and leaves a foreign other-form entry", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  cpSync(flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "other"), join(dir, "demo.json"));
  const plan = planHarnessRemove("demo", { dir });
  expect(plan.targets).toEqual([join(dir, "demo")]);
  expect(plan.left).toEqual([join(dir, "demo.json")]);
  removeHarness("demo", { dir });
  expect(existsSync(join(dir, "demo"))).toBe(false);
  expect(existsSync(join(dir, "demo.json"))).toBe(true);

  const flatDir = userDir();
  installHarness(flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo"), { dir: flatDir });
  cpSync(plugin("other"), join(flatDir, "demo"), { recursive: true });
  const plan2 = planHarnessRemove("demo", { dir: flatDir });
  expect(plan2.targets).toEqual([join(flatDir, "demo.json")]);
  expect(plan2.left).toEqual([join(flatDir, "demo")]);
  removeHarness("demo", { dir: flatDir });
  expect(existsSync(join(flatDir, "demo.json"))).toBe(false);
  expect(existsSync(join(flatDir, "demo", "harness.json"))).toBe(true);
});

test("the archive root cannot be a symlink into another plugin", () => {
  if (process.platform === "win32") return;
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  installHarness(plugin("other"), { dir });
  symlinkSync(join(dir, "other"), join(dir, ".removed"));
  expect(() => removeHarness("demo", { dir })).toThrow("dot-prefixed");
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
  expect(existsSync(join(dir, "other", "harness.json"))).toBe(true);
});

test("an archive root inside the removed plugin or a visible folder is refused", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  expect(() => removeHarness("demo", { dir, archiveRoot: join(dir, "demo", "sub") })).toThrow("is inside");
  expect(existsSync(join(dir, "demo", "sub"))).toBe(false);
  expect(() => removeHarness("demo", { dir, archiveRoot: join(dir, "backups") })).toThrow("dot-prefixed");
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
});

test("an archive directory outside the harness directory is allowed", () => {
  const dir = userDir();
  installHarness(plugin("demo"), { dir });
  const outside = mkdtempSync(join(tmpdir(), "vicbot-archive-"));
  const r = removeHarness("demo", { dir, archiveRoot: outside });
  expect(r.archiveRoot).toBe(outside);
  expect(existsSync(join(r.archiveTo, "demo", "harness.json"))).toBe(true);
});

test("remove handles the flat form, both forms, and refuses a foreign .json", () => {
  const dir = userDir();
  const flat = flatManifest(mkdtempSync(join(tmpdir(), "vicbot-flat-")), "demo");
  installHarness(flat, { dir });
  const one = removeHarness("demo", { dir });
  expect(one.targets).toEqual([join(dir, "demo.json")]);
  expect(existsSync(join(dir, "demo.json"))).toBe(false);

  installHarness(plugin("demo"), { dir });
  flatManifest(dir, "demo");
  const both = removeHarness("demo", { dir });
  expect(both.removed.length).toBe(2);
  expect(existsSync(join(dir, "demo"))).toBe(false);
  expect(existsSync(join(dir, "demo.json"))).toBe(false);

  writeFileSync(join(dir, "notes.json"), "not a harness");
  expect(() => planHarnessRemove("notes", { dir })).toThrow("not a notes harness manifest");
  expect(existsSync(join(dir, "notes.json"))).toBe(true);
});

test("remove refuses a folder whose own manifest names another id", () => {
  const dir = userDir();
  cpSync(plugin("other"), join(dir, "demo"), { recursive: true });
  expect(() => planHarnessRemove("demo", { dir })).toThrow('holds harness "other"');
  expect(existsSync(join(dir, "demo", "harness.json"))).toBe(true);
});

test("remove ignores a stray folder that is not a plugin", () => {
  const dir = userDir();
  mkdirSync(join(dir, "not-a-plugin"));
  expect(() => planHarnessRemove("not-a-plugin", { dir })).toThrow("no user-installed harness");
});

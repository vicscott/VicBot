import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHarness } from "../src/harness/check";
import { parseManifest } from "../src/harness/manifest";
import { scaffoldHarness, type HarnessScaffoldFs } from "../src/harness/scaffold";

const roots: string[] = [];
const pythonCommand = process.platform === "win32" ? "python" : "python3";
const python = Bun.which(pythonCommand);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-scaffold-"));
  roots.push(dir);
  return dir;
}

test("init creates a valid starter that passes conformance", async () => {
  const parent = root();
  const destination = join(parent, "demo-plugin");
  const r = scaffoldHarness(destination, { id: "demo-plugin", name: "Demo plugin" });
  expect(r).toMatchObject({ destination, id: "demo-plugin", name: "Demo plugin", files: ["harness.json", "main.ts", "README.md"] });

  const manifest = parseManifest(JSON.parse(readFileSync(join(destination, "harness.json"), "utf8")));
  expect(manifest).toMatchObject({
    id: "demo-plugin",
    name: "Demo plugin",
    protocol: "1.3",
    routes: ["explore", "build", "operate"],
    roles: ["worker"],
    rank: 900,
    cost: "free",
    test: false,
  });
  const source = readFileSync(join(destination, "main.ts"), "utf8");
  expect(source).toContain('const ID = "demo-plugin"');
  expect(source).toContain("files no verdict");
  const readme = readFileSync(join(destination, "README.md"), "utf8");
  expect(readme).toContain("@demo-plugin");
  expect(readme).toContain("fails closed");
  expect(readme).toContain("https://github.com/vicscott/VicBot/blob/main/docs/harness-plugins.md");

  const check = await checkHarness(destination, { timeoutMs: 5000 });
  expect(check.ok).toBe(true);
  expect(check.steps.map((s) => s.name)).toContain("tolerance");
  expect(check.steps.find((s) => s.name === "tolerance")).toMatchObject({ ok: true });
}, 15_000);

test.skipIf(!python)("init creates a Python starter that passes conformance", async () => {
  const parent = root();
  const destination = join(parent, "py-plugin");
  const r = scaffoldHarness(destination, { id: "py-plugin", name: "Python plugin", lang: "python" });
  expect(r).toMatchObject({ destination, id: "py-plugin", name: "Python plugin", files: ["harness.json", "main.py", "README.md"] });

  const manifest = parseManifest(JSON.parse(readFileSync(join(destination, "harness.json"), "utf8")));
  expect(manifest).toMatchObject({ id: "py-plugin", name: "Python plugin", protocol: "1.3", cost: "free" });
  expect(manifest.entry).toEqual({ kind: "stdio", cmd: [pythonCommand, "./main.py"] });

  const source = readFileSync(join(destination, "main.py"), "utf8");
  expect(source).toContain("import json");
  expect(source).toContain("flush=True");
  expect(source).toContain("turn prompt must be a string");
  expect(source).toContain("files no verdict");
  const readme = readFileSync(join(destination, "README.md"), "utf8");
  expect(readme).toContain("Python 3");
  expect(readme).toContain(pythonCommand);
  expect(readme).toContain("main.py");
  expect(readme).toContain("does not\ninstall Python");

  const check = await checkHarness(destination, { timeoutMs: 5000 });
  expect(check.ok).toBe(true);
  expect(check.steps.find((s) => s.name === "entry")?.detail).toContain(pythonCommand);
}, 15_000);

test("init refuses an unknown language before creating anything", () => {
  const parent = root();
  const destination = join(parent, "ruby-plugin");
  expect(() => scaffoldHarness(destination, { lang: "ruby" as never })).toThrow(/lang must be "bun" or "python"/);
  expect(existsSync(destination)).toBe(false);
});

test("init derives a valid id from the folder and quotes a path with spaces", () => {
  const parent = root();
  const destination = join(parent, "my plugin");
  const r = scaffoldHarness(destination, { id: "my-plugin" });
  expect(r.id).toBe("my-plugin");
  const readme = readFileSync(join(destination, "README.md"), "utf8");
  const quoted = `'${destination}'`;
  expect(readme).toContain(`vic harness check ${quoted}`);
  expect(readme).toContain(`vic harness add ${quoted} --yes`);
});

test("init never overwrites an existing destination", () => {
  const parent = root();
  const destination = join(parent, "taken");
  mkdirSync(destination);
  writeFileSync(join(destination, "keep.txt"), "keep\n");
  expect(() => scaffoldHarness(destination, {})).toThrow(/already exists/);
  expect(readFileSync(join(destination, "keep.txt"), "utf8")).toBe("keep\n");
  expect(existsSync(join(destination, "harness.json"))).toBe(false);

  const file = join(parent, "a-file");
  writeFileSync(file, "keep\n");
  expect(() => scaffoldHarness(file, {})).toThrow(/already exists/);
  expect(readFileSync(file, "utf8")).toBe("keep\n");

  const broken = join(parent, "broken-link");
  symlinkSync(join(parent, "missing-target"), broken);
  expect(lstatSync(broken).isSymbolicLink()).toBe(true);
  expect(() => scaffoldHarness(broken, {})).toThrow(/already exists/);
});

test("init validates the destination and id before creating anything", () => {
  const parent = root();
  const invalid = join(parent, "Bad Name");
  expect(() => scaffoldHarness(invalid, {})).toThrow(/--id/);
  expect(existsSync(invalid)).toBe(false);

  const missingParent = join(parent, "missing", "plugin");
  expect(() => scaffoldHarness(missingParent, { id: "plugin" })).toThrow(/parent directory/);
  expect(existsSync(join(parent, "missing"))).toBe(false);

  const parentFile = join(parent, "plain-file");
  writeFileSync(parentFile, "x\n");
  expect(() => scaffoldHarness(join(parentFile, "plugin"), { id: "plugin" })).toThrow(/not a directory/);
});

test("init rejects an unsafe name without leaving a directory", () => {
  const parent = root();
  const destination = join(parent, "safe-id");
  expect(() => scaffoldHarness(destination, { id: "safe-id", name: "bad\nname" })).toThrow(/control characters/);
  expect(existsSync(destination)).toBe(false);
  expect(() => scaffoldHarness(destination, { id: "safe-id", name: "   " })).toThrow(/must not be empty/);
  expect(existsSync(destination)).toBe(false);
});

test("the README quotes a destination containing a single quote", () => {
  const parent = root();
  const destination = join(parent, "it's here");
  scaffoldHarness(destination, { id: "quote-demo" });
  const readme = readFileSync(join(destination, "README.md"), "utf8");
  expect(readme).toContain("it'\\''s here");
  expect(readme).toContain("vic harness check '");
});

test("a partial write removes only the files this call created", () => {
  const destination = "/tmp/vicbot-scaffold-fake";
  const written: string[] = [];
  const unlinked: string[] = [];
  let removed = false;
  let writes = 0;
  const fs: HarnessScaffoldFs = {
    lstat: () => {
      throw new Error("missing");
    },
    stat: () => ({ isDirectory: () => true }),
    mkdir: () => {},
    write: (path) => {
      writes += 1;
      if (writes === 2) throw new Error("disk full");
      written.push(path);
    },
    unlink: (path) => {
      unlinked.push(path);
    },
    rmdir: () => {
      removed = true;
    },
  };
  expect(() => scaffoldHarness(destination, { id: "fake" }, fs)).toThrow(/could not write the scaffold: disk full/);
  expect(written).toHaveLength(1);
  expect(unlinked).toEqual(written);
  expect(unlinked[0]?.endsWith("harness.json")).toBe(true);
  expect(removed).toBe(true);
});

test("a destination created during the run is refused without cleanup", () => {
  let writes = 0;
  let unlinks = 0;
  let rmdirs = 0;
  const fs: HarnessScaffoldFs = {
    lstat: () => {
      throw new Error("missing");
    },
    stat: () => ({ isDirectory: () => true }),
    mkdir: () => {
      throw Object.assign(new Error("exists"), { code: "EEXIST" });
    },
    write: () => {
      writes += 1;
    },
    unlink: () => {
      unlinks += 1;
    },
    rmdir: () => {
      rmdirs += 1;
    },
  };
  expect(() => scaffoldHarness("/tmp/vicbot-scaffold-race", { id: "race" }, fs)).toThrow(/already exists/);
  expect({ writes, unlinks, rmdirs }).toEqual({ writes: 0, unlinks: 0, rmdirs: 0 });
});

test("a concurrent file inside the new directory is left untouched and named", () => {
  const destination = "/tmp/vicbot-scaffold-race-file";
  const foreign = join(destination, "README.md");
  const written: string[] = [];
  const unlinked: string[] = [];
  let rmdirTried = false;
  const fs: HarnessScaffoldFs = {
    lstat: () => {
      throw new Error("missing");
    },
    stat: () => ({ isDirectory: () => true }),
    mkdir: () => {},
    write: (path) => {
      if (path === foreign) throw Object.assign(new Error("exists"), { code: "EEXIST", path });
      written.push(path);
    },
    unlink: (path) => {
      unlinked.push(path);
    },
    rmdir: () => {
      rmdirTried = true;
      throw Object.assign(new Error("not empty"), { code: "ENOTEMPTY" });
    },
  };
  expect(() => scaffoldHarness(destination, { id: "race-file" }, fs)).toThrow(/README\.md already exists; another process may be writing/);
  expect(written).toHaveLength(2);
  expect(unlinked).toEqual(written);
  expect(unlinked).not.toContain(foreign);
  expect(rmdirTried).toBe(true);
});

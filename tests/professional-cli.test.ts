import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProfessionalPluginInstalled } from "../src/professional/install";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");
const dirs: string[] = [];

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, stdout, stderr };
}

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vicbot-pro-cli-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  setProfessionalPluginInstalled("documents", false);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("vic pro lists the three opt-in plugins without installing them", async () => {
  setProfessionalPluginInstalled("documents", false);
  const result = await run(["pro", "list", "--json"]);
  expect(result.code).toBe(0);
  const plugins = JSON.parse(result.stdout) as { id: string; status: { installed: boolean } }[];
  expect(plugins.map((plugin) => plugin.id).sort()).toEqual(["conference", "documents", "latex"]);
  expect(plugins.find((plugin) => plugin.id === "documents")!.status.installed).toBe(false);
});

test("vic pro enables a plugin and runs a read-only document comparison", async () => {
  const dir = tempDir();
  const oldPath = join(dir, "old.tex");
  const newPath = join(dir, "new.tex");
  writeFileSync(oldPath, "alpha \\cite{one}\n");
  writeFileSync(newPath, "beta \\cite{two}\n");
  const enabled = await run(["pro", "enable", "documents", "--json"]);
  expect(enabled.code).toBe(0);
  expect(JSON.parse(enabled.stdout)).toMatchObject({ plugin: "documents", installed: true });

  const compared = await run(["pro", "documents", "compare", oldPath, newPath, "--json"]);
  expect(compared.code).toBe(0);
  const receipt = JSON.parse(compared.stdout) as { ok: boolean; plugin: string; action: string; data: { summary: { added: number; removed: number } } };
  expect(receipt).toMatchObject({ ok: true, plugin: "documents", action: "compare" });
  expect(receipt.data.summary).toMatchObject({ added: 1, removed: 1 });

  const disabled = await run(["pro", "disable", "documents", "--json"]);
  expect(disabled.code).toBe(0);
  const blocked = await run(["pro", "documents", "compare", oldPath, newPath, "--json"]);
  expect(blocked.code).toBe(1);
  const blockedReceipt = JSON.parse(blocked.stdout) as { ok: boolean; text: string };
  expect(blockedReceipt.ok).toBe(false);
  expect(blockedReceipt.text).toContain("not installed");
});

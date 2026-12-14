import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The freeze: the comparison's inputs are hashed before anything runs, and the hash is checked
 * afterwards.
 *
 * A task set that can be edited after seeing the results is not a task set. `--check` is what an
 * acceptance run quotes: it either matches the manifest committed before the run, or it fails.
 *
 *   bun evals/m15/freeze.ts --write   write the manifest (only when inputs change deliberately)
 *   bun evals/m15/freeze.ts --check   verify every file against the manifest (default)
 */

export const FROZEN_DIR = join(import.meta.dir, "freeze");
export const FROZEN_FILES = ["cases.json", "sources.json", "scoring.json", "budget.json"] as const;

export interface Manifest {
  version: number;
  frozenAt: string;
  seed: number;
  files: Record<string, string>;
}

export function hashOf(name: string, dir = FROZEN_DIR): string {
  return createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
}

export function manifestPath(): string {
  return join(FROZEN_DIR, "MANIFEST.json");
}

export function readManifest(dir = FROZEN_DIR): Manifest | null {
  try {
    return JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8")) as Manifest;
  } catch {
    return null;
  }
}

/** Every frozen file and its digest, in a stable order. */
export function digests(dir = FROZEN_DIR): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FROZEN_FILES) out[name] = hashOf(name, dir);
  return out;
}

export interface Verification {
  ok: boolean;
  problems: string[];
  digests: Record<string, string>;
}

/** Compares the files with the manifest. A missing file, an extra one or a changed byte fails. */
export function verify(dir = FROZEN_DIR): Verification {
  const manifest = readManifest(dir);
  const problems: string[] = [];
  const actual = digests(dir);
  if (!manifest) return { ok: false, problems: ["no MANIFEST.json: the inputs were never frozen"], digests: actual };
  const named = Object.keys(manifest.files).sort();
  const present = Object.keys(actual).sort();
  for (const name of named) if (!(name in actual)) problems.push(`${name} is in the manifest but not on disk`);
  for (const name of present) if (!(name in manifest.files)) problems.push(`${name} is on disk but not in the manifest`);
  for (const name of present) {
    if (name in manifest.files && manifest.files[name] !== actual[name]) {
      problems.push(`${name} changed: manifest ${manifest.files[name]!.slice(0, 12)}… disk ${actual[name]!.slice(0, 12)}…`);
    }
  }
  return { ok: problems.length === 0, problems, digests: actual };
}

if (import.meta.main) {
  const write = process.argv.includes("--write");
  if (write) {
    const manifest: Manifest = { version: 1, frozenAt: "2026-02-19", seed: 1519, files: digests() };
    writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`frozen ${Object.keys(manifest.files).length} file(s)`);
  }
  const result = verify();
  for (const [name, digest] of Object.entries(result.digests)) console.log(`${digest}  ${name}`);
  if (!result.ok) {
    for (const problem of result.problems) console.error(`freeze: ${problem}`);
    console.error("freeze: FAILED");
    process.exit(1);
  }
  console.log("freeze: OK");
}

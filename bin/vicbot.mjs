#!/usr/bin/env node
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const args = process.argv.slice(2);

const PLATFORM_PACKAGES = {
  "linux-x64": { pkg: "@vicbot/cli-linux-x64", bin: "bin/vicbot" },
  "linux-arm64": { pkg: "@vicbot/cli-linux-arm64", bin: "bin/vicbot" },
  "darwin-arm64": { pkg: "@vicbot/cli-darwin-arm64", bin: "bin/vicbot" },
  "darwin-x64": { pkg: "@vicbot/cli-darwin-x64", bin: "bin/vicbot" },
  "win32-x64": { pkg: "@vicbot/cli-win32-x64", bin: "bin/vicbot.exe" },
};

function run(cmd, argv) {
  const result = spawnSync(cmd, argv, { stdio: "inherit" });
  if (result.error) return null;
  process.exit(result.status ?? (result.signal ? 1 : 0));
}

// 1. Prefer the prebuilt native platform binary shipped via optionalDependencies (works on Node & Bun without compiling).
const key = `${process.platform}-${process.arch}`;
const target = PLATFORM_PACKAGES[key];
if (target) {
  try {
    const req = createRequire(import.meta.url);
    const binPath = req.resolve(`${target.pkg}/${target.bin}`);
    if (existsSync(binPath)) run(binPath, args);
  } catch {
    // Optional platform package not installed; fall back to local binary or Bun source execution.
  }
}

// 2. Check for a compiled binary placed beside this package (e.g. local build).
const localBin = join(pkgRoot, "dist", process.platform === "win32" ? "vicbot.exe" : "vicbot");
if (existsSync(localBin)) {
  run(localBin, args);
}

// 3. Source install via `bun add -g github:vicscott/VicBot` or `npm install -g vicscott/VicBot`: execute `src/cli.ts` with Bun.
const cliTs = join(pkgRoot, "src", "cli.ts");
if (existsSync(cliTs)) {
  const bunExec = typeof process.versions?.bun === "string" ? process.execPath : "bun";
  run(bunExec, [cliTs, ...args]);
}

console.error(
  [
    `VicBot could not find a prebuilt binary for ${key} and 'bun' is not available on PATH.`,
    "",
    "Install options:",
    "  1. Linux / macOS standalone binary (no Bun or Node required):",
    "     curl -fsSL https://raw.githubusercontent.com/vicscott/VicBot/main/scripts/install.sh | sh",
    "  2. Or install Bun (https://bun.sh) and retry: bun add -g github:vicscott/VicBot",
  ].join("\n"),
);
process.exit(1);

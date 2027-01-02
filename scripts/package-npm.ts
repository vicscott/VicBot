#!/usr/bin/env bun
/**
 * Stages publish-ready npm registry packages under `dist/npm/`:
 *   - `@vicbot/cli-linux-x64`
 *   - `@vicbot/cli-linux-arm64`
 *   - `@vicbot/cli-darwin-arm64`
 *   - `@vicbot/cli-darwin-x64`
 *   - `@vicbot/cli-win32-x64`
 *   - `vicbot` (meta-package with `bin/vicbot.mjs` + `optionalDependencies`)
 *
 * Usage:
 *   bun scripts/package-npm.ts [--from-dir=dist/release] [--pack] [--targets=linux-x64,darwin-arm64]
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  version: string;
  description: string;
  license: string;
};
const VERSION = rootPkg.version;

interface PlatformSpec {
  id: string;
  pkgName: string;
  os: string;
  cpu: string;
  bunTarget: string;
  releaseAsset: string;
  binName: string;
}

const PLATFORMS: PlatformSpec[] = [
  { id: "linux-x64", pkgName: "@vicbot/cli-linux-x64", os: "linux", cpu: "x64", bunTarget: "bun-linux-x64", releaseAsset: "vicbot-linux-x64", binName: "vicbot" },
  { id: "linux-arm64", pkgName: "@vicbot/cli-linux-arm64", os: "linux", cpu: "arm64", bunTarget: "bun-linux-arm64", releaseAsset: "vicbot-linux-arm64", binName: "vicbot" },
  { id: "darwin-arm64", pkgName: "@vicbot/cli-darwin-arm64", os: "darwin", cpu: "arm64", bunTarget: "bun-darwin-arm64", releaseAsset: "vicbot-darwin-arm64", binName: "vicbot" },
  { id: "darwin-x64", pkgName: "@vicbot/cli-darwin-x64", os: "darwin", cpu: "x64", bunTarget: "bun-darwin-x64", releaseAsset: "vicbot-darwin-x64", binName: "vicbot" },
  { id: "win32-x64", pkgName: "@vicbot/cli-win32-x64", os: "win32", cpu: "x64", bunTarget: "bun-windows-x64", releaseAsset: "vicbot-win32-x64.exe", binName: "vicbot.exe" },
];

const fromDirArg = process.argv.find((a) => a.startsWith("--from-dir="))?.split("=")[1];
const targetsArg = process.argv.find((a) => a.startsWith("--targets="))?.split("=")[1];
const shouldPack = process.argv.includes("--pack");
const selectedIds = targetsArg ? new Set(targetsArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const activePlatforms = selectedIds ? PLATFORMS.filter((p) => selectedIds.has(p.id)) : PLATFORMS;

const OUT_DIR = join(ROOT, "dist", "npm");
const TARBALL_DIR = join(OUT_DIR, "tarballs");
rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });
if (shouldPack) mkdirSync(TARBALL_DIR, { recursive: true });

function run(cmd: string[], cwd = ROOT): void {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`);
  }
}

for (const spec of activePlatforms) {
  const pkgDir = join(OUT_DIR, `cli-${spec.id}`);
  const binDir = join(pkgDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const outBin = join(binDir, spec.binName);

  const prebuilt = fromDirArg ? join(resolve(ROOT, fromDirArg), spec.releaseAsset) : null;
  if (prebuilt && existsSync(prebuilt)) {
    copyFileSync(prebuilt, outBin);
  } else {
    console.log(`==> Compiling ${spec.pkgName} (${spec.bunTarget})...`);
    run([
      "bun",
      "build",
      "--compile",
      "--minify",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      `--target=${spec.bunTarget}`,
      join(ROOT, "src", "cli.ts"),
      join(ROOT, "src", "harness", "codemode-worker.ts"),
      "--outfile",
      outBin,
    ]);
  }
  if (spec.os !== "win32") chmodSync(outBin, 0o755);

  writeFileSync(
    join(pkgDir, "package.json"),
    `${JSON.stringify(
      {
        name: spec.pkgName,
        version: VERSION,
        description: `Prebuilt VicBot binary for ${spec.os}-${spec.cpu} (with embedded Pi SDK).`,
        license: rootPkg.license,
        os: [spec.os],
        cpu: [spec.cpu],
        files: ["bin"],
        repository: { type: "git", url: "https://github.com/vicscott/VicBot.git" },
        publishConfig: { access: "public" },
      },
      null,
      2,
    )}\n`,
  );
  copyFileSync(join(ROOT, "LICENSE"), join(pkgDir, "LICENSE"));
  if (shouldPack) {
    run(["npm", "pack", "--pack-destination", TARBALL_DIR], pkgDir);
  }
}

// Stage the main meta-package `vicbot`.
const mainDir = join(OUT_DIR, "vicbot");
mkdirSync(join(mainDir, "bin"), { recursive: true });
copyFileSync(join(ROOT, "bin", "vicbot.mjs"), join(mainDir, "bin", "vicbot.mjs"));
chmodSync(join(mainDir, "bin", "vicbot.mjs"), 0o755);
copyFileSync(join(ROOT, "README.md"), join(mainDir, "README.md"));
copyFileSync(join(ROOT, "LICENSE"), join(mainDir, "LICENSE"));

const optionalDependencies = Object.fromEntries(PLATFORMS.map((p) => [p.pkgName, VERSION]));
writeFileSync(
  join(mainDir, "package.json"),
  `${JSON.stringify(
    {
      name: "vicbot",
      version: VERSION,
      description: rootPkg.description,
      license: rootPkg.license,
      type: "module",
      bin: {
        vic: "bin/vicbot.mjs",
        vicbot: "bin/vicbot.mjs",
      },
      files: ["bin", "README.md", "LICENSE"],
      engines: { node: ">=18.0.0" },
      optionalDependencies,
      repository: { type: "git", url: "https://github.com/vicscott/VicBot.git" },
      homepage: "https://github.com/vicscott/VicBot",
      publishConfig: { access: "public" },
    },
    null,
    2,
  )}\n`,
);
if (shouldPack) {
  run(["npm", "pack", "--pack-destination", TARBALL_DIR], mainDir);
}

console.log(`✓ Staged npm packages (${activePlatforms.length} platform package(s) + vicbot) in ${OUT_DIR}`);

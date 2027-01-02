#!/usr/bin/env bun
/**
 * Builds the standalone Electron desktop client (`desktop/`) with the bundled
 * VicBot Core single-file binary (including embedded Pi SDK).
 *
 * Usage:
 *   bun scripts/package-desktop.ts [--platform=mac|win|linux] [--arch=arm64|x64] [--dir-only] [--prep-only]
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const DESKTOP = join(ROOT, "desktop");
const RESOURCES = join(DESKTOP, "resources");
const BIN_DIR = join(RESOURCES, "bin");

const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const VERSION = rootPkg.version;

const platformArg = process.argv.find((a) => a.startsWith("--platform="))?.split("=")[1];
const archArg = process.argv.find((a) => a.startsWith("--arch="))?.split("=")[1];
const dirOnly = process.argv.includes("--dir-only");
const prepOnly = process.argv.includes("--prep-only");

const PLATFORM =
  platformArg === "mac" || platformArg === "win" || platformArg === "linux"
    ? platformArg
    : process.platform === "darwin"
      ? "mac"
      : process.platform === "win32"
        ? "win"
        : "linux";

const ARCH = archArg === "arm64" || archArg === "x64" ? archArg : process.arch === "arm64" ? "arm64" : "x64";

const BUN_TARGETS: Record<string, string> = {
  "mac-arm64": "bun-darwin-arm64",
  "mac-x64": "bun-darwin-x64",
  "win-x64": "bun-windows-x64",
  "linux-x64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
};

const targetKey = `${PLATFORM}-${ARCH}`;
const bunTarget = BUN_TARGETS[targetKey];
if (!bunTarget) {
  throw new Error(`Unsupported desktop target: ${targetKey}`);
}

function run(cmd: string[], cwd = ROOT): void {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`);
  }
}

function buildIcoFromPngs(pngs: { size: number; data: Uint8Array }[]): Uint8Array {
  const count = pngs.length;
  const headerSize = 6 + count * 16;
  const totalBytes = headerSize + pngs.reduce((sum, p) => sum + p.data.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, count, true);
  let offset = headerSize;
  for (let i = 0; i < count; i++) {
    const p = pngs[i]!;
    const entry = 6 + i * 16;
    out[entry + 0] = p.size >= 256 ? 0 : p.size;
    out[entry + 1] = p.size >= 256 ? 0 : p.size;
    view.setUint16(entry + 4, 1, true);
    view.setUint16(entry + 6, 32, true);
    view.setUint32(entry + 8, p.data.byteLength, true);
    view.setUint32(entry + 12, offset, true);
    out.set(p.data, offset);
    offset += p.data.byteLength;
  }
  return out;
}

console.log(`==> Preparing VicBot Desktop ${VERSION} (${targetKey})...`);
mkdirSync(BIN_DIR, { recursive: true });

// 1. Sync desktop/package.json version with root package.json.
const desktopPkgPath = join(DESKTOP, "package.json");
const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, "utf8")) as Record<string, unknown>;
if (desktopPkg.version !== VERSION) {
  desktopPkg.version = VERSION;
  writeFileSync(desktopPkgPath, `${JSON.stringify(desktopPkg, null, 2)}\n`);
}

// 2. Stage desktop app icons from ui/icons/.
const icon512 = join(ROOT, "ui", "icons", "icon-512.png");
const icon192 = join(ROOT, "ui", "icons", "icon-192.png");
if (existsSync(icon512)) copyFileSync(icon512, join(RESOURCES, "icon.png"));
if (existsSync(icon192)) {
  writeFileSync(join(RESOURCES, "icon.ico"), buildIcoFromPngs([{ size: 192, data: readFileSync(icon192) }]));
}
if (PLATFORM === "mac" && process.platform === "darwin" && existsSync(icon512)) {
  const iconset = join(RESOURCES, "icon.iconset");
  rmSync(iconset, { recursive: true, force: true });
  mkdirSync(iconset, { recursive: true });
  const sizes: [string, number][] = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 512],
  ];
  for (const [name, px] of sizes) {
    const out = join(iconset, name);
    if (px === 512) copyFileSync(icon512, out);
    else run(["/usr/bin/sips", "-z", String(px), String(px), icon512, "--out", out]);
  }
  run(["/usr/bin/iconutil", "-c", "icns", iconset, "-o", join(RESOURCES, "icon.icns")]);
  rmSync(iconset, { recursive: true, force: true });
}

// 3. Compile the standalone VicBot Core binary into desktop/resources/bin/.
const binName = PLATFORM === "win" ? "vic.exe" : "vic";
const outBin = join(BIN_DIR, binName);
console.log(`==> Compiling bundled Core binary (${bunTarget}) -> ${outBin}`);
run([
  "bun",
  "build",
  "--compile",
  "--minify",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  `--target=${bunTarget}`,
  join(ROOT, "src", "cli.ts"),
  join(ROOT, "src", "harness", "codemode-worker.ts"),
  "--outfile",
  outBin,
]);
if (PLATFORM !== "win") chmodSync(outBin, 0o755);

if (prepOnly) {
  console.log(`✓ Prepared desktop resources and bundled Core binary at ${RESOURCES}`);
  process.exit(0);
}

// 4. Install desktop dependencies if missing and run electron-builder.
if (!existsSync(join(DESKTOP, "node_modules", "electron"))) {
  run(["bun", "install"], DESKTOP);
}

const builderArgs = [
  join(DESKTOP, "node_modules", ".bin", "electron-builder"),
  "--config",
  "electron-builder.yml",
  "--publish",
  "never",
  dirOnly ? "--dir" : PLATFORM === "mac" ? "--mac" : PLATFORM === "win" ? "--win" : "--linux",
  `--${ARCH}`,
];
run(builderArgs, DESKTOP);
console.log(`✓ Built VicBot Desktop (${targetKey}) in ${join(ROOT, "dist", "desktop")}`);

#!/usr/bin/env bun
/**
 * Builds a native macOS VicBot.app bundle and drag-to-Applications .dmg installer.
 * Usage:
 *   bun scripts/package-macos.ts [--arch=arm64|x64]
 */

import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const VERSION = pkg.version;

const archArg = process.argv.find((a) => a.startsWith("--arch="))?.split("=")[1];
const ARCH = archArg === "x64" || archArg === "arm64" ? archArg : process.arch === "arm64" ? "arm64" : "x64";
const TARGET = ARCH === "arm64" ? "bun-darwin-arm64" : "bun-darwin-x64";

const RELEASE_DIR = join(ROOT, "dist", "release");
const STAGE_DIR = join(RELEASE_DIR, `macos-stage-${ARCH}`);
const APP_DIR = join(STAGE_DIR, "VicBot.app");
const CONTENTS = join(APP_DIR, "Contents");
const MACOS_DIR = join(CONTENTS, "MacOS");
const RESOURCES_DIR = join(CONTENTS, "Resources");
const ICONSET_DIR = join(STAGE_DIR, "AppIcon.iconset");
const DMG_PATH = join(RELEASE_DIR, `VicBot-${VERSION}-macOS-${ARCH}.dmg`);

function run(cmd: string[], cwd = ROOT): void {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`);
  }
}

console.log(`==> Packaging VicBot ${VERSION} for macOS (${ARCH})...`);
rmSync(STAGE_DIR, { recursive: true, force: true });
mkdirSync(MACOS_DIR, { recursive: true });
mkdirSync(RESOURCES_DIR, { recursive: true });

// 1. Compile single-file `vic` executable with bundled UI & templates.
const vicBin = join(MACOS_DIR, "vic");
run(["bun", "build", "--compile", "--minify", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", `--target=${TARGET}`, join(ROOT, "src", "cli.ts"), join(ROOT, "src", "harness", "codemode-worker.ts"), "--outfile", vicBin]);
chmodSync(vicBin, 0o755);

// 2. Write Finder/Spotlight launcher script that starts the daemon if needed and opens VicBot UI.
const launcher = `#!/bin/sh
set -e
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NODE="$(ls -1 "$HOME/.nvm/versions/node" | sort -V | tail -n 1)"
  [ -n "$LATEST_NODE" ] && export PATH="$HOME/.nvm/versions/node/$LATEST_NODE/bin:$PATH"
fi

PORT="\${VICBOT_PORT:-7420}"
URL="http://127.0.0.1:$PORT"
"$APP_DIR/vic" start
open "$URL"
`;
const launcherPath = join(MACOS_DIR, "VicBot");
writeFileSync(launcherPath, launcher);
chmodSync(launcherPath, 0o755);

// 3. Build native AppIcon.icns from ui/icons/icon-512.png using macOS sips + iconutil.
const srcIcon = join(ROOT, "ui", "icons", "icon-512.png");
if (process.platform === "darwin" && existsSync(srcIcon)) {
  mkdirSync(ICONSET_DIR, { recursive: true });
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
    const out = join(ICONSET_DIR, name);
    if (px === 512) copyFileSync(srcIcon, out);
    else run(["/usr/bin/sips", "-z", String(px), String(px), srcIcon, "--out", out]);
  }
  run(["/usr/bin/iconutil", "-c", "icns", ICONSET_DIR, "-o", join(RESOURCES_DIR, "AppIcon.icns")]);
  rmSync(ICONSET_DIR, { recursive: true, force: true });
}

// 4. Write Info.plist.
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>VicBot</string>
  <key>CFBundleExecutable</key>
  <string>VicBot</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.vicbot.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>VicBot</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
writeFileSync(join(CONTENTS, "Info.plist"), plist);

// 5. Add /Applications symlink & README inside DMG staging folder.
const dmgContent = join(STAGE_DIR, "dmg");
mkdirSync(dmgContent, { recursive: true });
run(["cp", "-R", APP_DIR, join(dmgContent, "VicBot.app")]);
symlinkSync("/Applications", join(dmgContent, "Applications"));
writeFileSync(
  join(dmgContent, "使用说明.txt"),
  [
    `VicBot ${VERSION} (macOS ${ARCH})`,
    "",
    "1. 将 VicBot.app 拖入 Applications 文件夹。",
    "2. 双击 VicBot.app 启动本地后台服务并自动打开浏览器页面 (http://127.0.0.1:7420)。",
    "3. 若 macOS 提示来自未识别开发者，请在「系统设置 → 隐私与安全性」中点击「仍要打开」。",
    "4. 手机连接电脑上的 VicBot：",
    "   - 电脑终端执行：/Applications/VicBot.app/Contents/MacOS/vic pair",
    "   - 如需局域网访问，以 VICBOT_HOST=0.0.0.0 VICBOT_ALLOW_PUBLIC=1 启动服务。",
    "   - 手机 App 点击「主机连接」，填入电脑局域网 IP:7420 与配对码即可。",
    "5. 命令行可用 /Applications/VicBot.app/Contents/MacOS/vic start、status、stop、help。",
    "",
  ].join("\n"),
);

// 6. Size the uncompressed volume from logical bytes. Allocated blocks on the
// staging disk can undercount cloned or compressed files. Never follow the
// Applications link into the runner's installed applications.
const mib = 1024 * 1024;
function payloadSize(directory: string): number {
  let bytes = 0;
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const entry = lstatSync(path);
    if (entry.isDirectory()) bytes += payloadSize(path);
    else if (entry.isFile()) bytes += entry.size;
  }
  return bytes;
}
const payloadBytes = payloadSize(dmgContent);
const volumeMiB = Math.ceil(payloadBytes / mib * 1.2) + 64;
console.log(`DMG payload: ${payloadBytes} bytes, volume: ${volumeMiB} MiB`);
if (existsSync(DMG_PATH)) rmSync(DMG_PATH, { force: true });
run([
  "/usr/bin/hdiutil",
  "create",
  "-fs", "HFS+",
  "-size", `${volumeMiB}m`,
  "-volname",
  `VicBot ${VERSION}`,
  "-srcfolder",
  dmgContent,
  "-ov",
  "-format",
  "UDZO",
  DMG_PATH,
]);

// Keep a clean copy of VicBot.app and remove temp staging.
rmSync(STAGE_DIR, { recursive: true, force: true });
console.log(`✓ Built macOS installer: ${DMG_PATH}`);

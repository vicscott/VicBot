#!/usr/bin/env bun
/**
 * Builds Windows x64 standalone bundle (vic.exe + silent launcher + icon + zip)
 * ready for direct portable use or NSIS installer compilation (`packaging/windows/vicbot.nsi`).
 * Works both natively on Windows and cross-compiled on macOS/Linux.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const VERSION = pkg.version;

const RELEASE_DIR = join(ROOT, "dist", "release");
const STAGE_DIR = join(RELEASE_DIR, "windows-x64");
const ZIP_PATH = join(RELEASE_DIR, `VicBot-${VERSION}-Windows-x64.zip`);

function run(cmd: string[], cwd = ROOT): void {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`);
  }
}

/**
 * Encodes one or more PNG buffers into a valid Windows .ico file (PNG-in-ICO format supported
 * by Windows Vista/7/10/11 and NSIS). Zero external tools needed.
 */
function buildIcoFromPngs(pngs: { size: number; data: Uint8Array }[]): Uint8Array {
  const count = pngs.length;
  const headerSize = 6 + count * 16;
  const totalBytes = headerSize + pngs.reduce((sum, p) => sum + p.data.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // type = icon
  view.setUint16(4, count, true);
  let offset = headerSize;
  for (let i = 0; i < count; i++) {
    const p = pngs[i]!;
    const entry = 6 + i * 16;
    out[entry + 0] = p.size >= 256 ? 0 : p.size; // 0 represents 256
    out[entry + 1] = p.size >= 256 ? 0 : p.size;
    out[entry + 2] = 0; // color palette
    out[entry + 3] = 0; // reserved
    view.setUint16(entry + 4, 1, true); // color planes
    view.setUint16(entry + 6, 32, true); // bits per pixel
    view.setUint32(entry + 8, p.data.byteLength, true);
    view.setUint32(entry + 12, offset, true);
    out.set(p.data, offset);
    offset += p.data.byteLength;
  }
  return out;
}

console.log(`==> Packaging VicBot ${VERSION} for Windows (x64)...`);
rmSync(STAGE_DIR, { recursive: true, force: true });
mkdirSync(STAGE_DIR, { recursive: true });

// 1. Cross-compile / compile standalone Windows x64 binary.
const exePath = join(STAGE_DIR, "vic.exe");
run(["bun", "build", "--compile", "--target=bun-windows-x64", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", join(ROOT, "src", "cli.ts"), join(ROOT, "src", "harness", "codemode-worker.ts"), "--outfile", exePath]);

// 2. Build Windows AppIcon.ico from existing PNG icons.
const png192 = readFileSync(join(ROOT, "ui", "icons", "icon-192.png"));
writeFileSync(join(STAGE_DIR, "AppIcon.ico"), buildIcoFromPngs([{ size: 192, data: png192 }]));

// 3. Silent VBS launcher (starts daemon via `vic.exe start` and opens the dynamically resolved machine URL).
const vbs = [
  'Set sh = CreateObject("WScript.Shell")',
  'Set fso = CreateObject("Scripting.FileSystemObject")',
  'dir = fso.GetParentFolderName(WScript.ScriptFullName)',
  'exe = dir & "\\vic.exe"',
  'sh.Run """" & exe & """ start", 0, True',
  'url = "http://127.0.0.1:7420"',
  'On Error Resume Next',
  'Set execObj = sh.Exec("""" & exe & """ url")',
  'If Err.Number = 0 Then',
  '  out = Trim(execObj.StdOut.ReadLine())',
  '  If Left(out, 7) = "http://" Or Left(out, 8) = "https://" Then url = out',
  'End If',
  'Err.Clear',
  'sh.Run url, 1, False',
  "",
].join("\r\n");
writeFileSync(join(STAGE_DIR, "VicBot.vbs"), vbs);
writeFileSync(join(STAGE_DIR, "vicbot.cmd"), '@echo off\r\n"%~dp0vic.exe" %*\r\n');

// 4. Console helper batch file (for logs or running `vic pair`).
const bat = [
  "@echo off",
  "chcp 65001 >nul",
  "title VicBot Daemon",
  'cd /d "%~dp0"',
  "echo Starting VicBot on http://127.0.0.1:7420 ...",
  '"%~dp0vic.exe" serve',
  "pause",
  "",
].join("\r\n");
writeFileSync(join(STAGE_DIR, "VicBot-Console.bat"), bat);

const pairBat = [
  "@echo off",
  "chcp 65001 >nul",
  "title VicBot Pair Device",
  'cd /d "%~dp0"',
  '"%~dp0vic.exe" pair',
  "pause",
  "",
].join("\r\n");
writeFileSync(join(STAGE_DIR, "VicBot-Pair.bat"), pairBat);

writeFileSync(
  join(STAGE_DIR, "README-Windows.txt"),
  [
    `VicBot ${VERSION} (Windows x64)`,
    "",
    "快速启动：",
    "1. 双击 VicBot.vbs（静默在后台启动服务并自动打开本机局域网地址，可在「设置 → 设备与连接」修改监听地址与端口）。",
    "2. 或双击 VicBot-Console.bat 查看实时运行日志。",
    "   在安装目录的命令提示符可运行 vicbot start、status、stop、url、help。",
    "3. 手机连接此电脑：打开 VicBot 页面「设置 → 设备与连接」即可直接扫码连接（默认已自动识别本机局域网 IP，也支持一键开启官方中继跨网访问）。",
    "4. 首次使用模型：在「设置 → 模型」填写 API Key 即可使用内置 Pi SDK，无需单独下载 Pi agent。",
    "",
  ].join("\r\n"),
);

// 5. Build portable ZIP archive.
if (existsSync(ZIP_PATH)) rmSync(ZIP_PATH, { force: true });
if (process.platform === "win32") {
  run(["powershell", "-NoProfile", "-Command", `Compress-Archive -Path '${STAGE_DIR}\\*' -DestinationPath '${ZIP_PATH}' -Force`]);
} else {
  run(["/usr/bin/zip", "-rq", ZIP_PATH, "."], STAGE_DIR);
}

console.log(`✓ Built Windows portable bundle: ${ZIP_PATH}`);
console.log(`  Stage directory (ready for makensis): ${STAGE_DIR}`);

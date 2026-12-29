import { expect, test } from "bun:test";
import { clientPlatform, clientReleaseAsset, hostClientPlatform, hostDownloadAsset, hostInstallAsset, releaseNoteLines } from "../ui/update-asset";

const assets = [
  { name: "VicBot-1.5.0-macOS-arm64.dmg", url: "https://example.test/mac-arm.dmg" },
  { name: "VicBot-1.5.0-macOS-x64.dmg", url: "https://example.test/mac-x64.dmg" },
  { name: "VicBot-1.5.0-Windows-x64-Setup.exe", url: "https://example.test/win.exe" },
  { name: "VicBot-1.5.0-Android.apk", url: "https://example.test/android.apk" },
  { name: "VicBot-1.5.0-iOS-unsigned.ipa", url: "https://example.test/ios.ipa" },
  { name: "VicBot-1.5.0-linux-x64.tar.gz", url: "https://example.test/linux.tar.gz" },
];

test("each client gets its own platform installer from the same release push", () => {
  expect(clientReleaseAsset(assets, "android")?.url).toContain("android.apk");
  expect(clientReleaseAsset(assets, "ios")?.url).toContain("ios.ipa");
  expect(clientReleaseAsset(assets, "windows")?.url).toContain("win.exe");
  expect(clientReleaseAsset(assets, "linux")?.url).toContain("linux.tar.gz");
  // Safari hides the Mac CPU, so an architecture-specific pair is left to the release page.
  expect(clientReleaseAsset(assets, "macos")).toBeNull();
});

test("a universal Mac build is preferred, and a missing platform has no wrong-arch fallback", () => {
  expect(clientReleaseAsset([...assets, { name: "VicBot-universal.dmg", url: "https://example.test/mac.dmg" }], "macos")?.url).toContain("mac.dmg");
  expect(clientReleaseAsset(assets.filter((a) => a.name.includes("Windows")), "android")).toBeNull();
});

test("platform detection recognises native shells and common user agents", () => {
  expect(clientPlatform("Mozilla/5.0 (Linux; Android 14)", "Linux armv8l")).toBe("android");
  expect(clientPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", "iPhone")).toBe("ios");
  expect(clientPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32")).toBe("windows");
  expect(clientPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "MacIntel")).toBe("macos");
});

test("a release body is reduced to the few lines a banner can carry", () => {
  const body = [
    "## VicBot v1.5.0 — 全平台安装包",
    "",
    "### 下载与安装指南",
    "",
    "- **macOS**：\`VicBot-1.5.0-macOS-arm64.dmg\`",
    "- **Android**：\`VicBot-1.5.0-Android.apk\`",
    "- 见 [发布页](https://example.test/r)",
    "- **更快**：图谱重建从 4 秒降到 0.6 秒。",
    "- 安装前校验 \`SHA256SUMS\`。",
    "---",
    "- 第六行放不下。",
  ].join("\n");
  const lines = releaseNoteLines(body, { version: "v1.5.0", limit: 3 });
  // Marks come off, the title the banner already states is gone, the install guide sinks.
  expect(lines).toEqual(["见 发布页", "更快：图谱重建从 4 秒降到 0.6 秒。", "安装前校验 SHA256SUMS。"]);
  expect(releaseNoteLines(body).length).toBe(4);
});

test("notes survive a body with nothing in it, and long lines are clipped", () => {
  expect(releaseNoteLines(null)).toEqual([]);
  expect(releaseNoteLines("")).toEqual([]);
  expect(releaseNoteLines("---\n\n  \n")).toEqual([]);
  const long = releaseNoteLines("x".repeat(400), { maxChars: 40 });
  expect(long[0]).toHaveLength(40);
  expect(long[0]!.endsWith("…")).toBe(true);
  // A repeated line is one line.
  expect(releaseNoteLines("Same line\nSame line")).toEqual(["Same line"]);
});

test("an install guide is not news: the banner drops it rather than quoting a fragment", () => {
  const guide = [
    "## VicBot v1.5.0 — 全平台安装包",
    "",
    "### 下载与安装指南",
    "",
    "- **macOS (Apple Silicon / Intel)**：`VicBot-1.5.0-macOS-arm64.dmg` / `x64.dmg`",
    "  拖入「应用程序」后双击启动，自动拉起本地后台。",
    "- **命令行 / 服务器（macOS、Linux）**：`vicbot-darwin-arm64`、`vicbot-linux-x64`",
    "  下载后 `chmod +x` 即可 `vic serve`。",
    "- **Android**：`VicBot-1.5.0-Android.apk`",
    "  手机直接下载安装。",
    "",
    "### 手机连接电脑主机配置",
    "```bash",
    "VICBOT_HOST=0.0.0.0 vic serve",
    "vic pair",
    "```",
    "然后在手机 App 的「主机连接」弹窗中输入地址。",
  ].join("\n");
  // Nothing here is a change, so the banner shows the version and its buttons, not a stray sentence.
  expect(releaseNoteLines(guide, { version: "v1.5.0" })).toEqual([]);
});

test("a changelog above the guide survives, and the guide below it does not", () => {
  const body = [
    "## VicBot v1.5.0",
    "",
    "### 本版变化",
    "",
    "- 更新横幅可以直接安装并重启。",
    "- 概念页新增时间线。",
    "",
    "### 下载与安装指南",
    "",
    "- **Windows (x64)**：`VicBot-1.5.0-Windows-x64-Setup.exe`",
    "  双击 `VicBot` 快捷方式。",
  ].join("\n");
  expect(releaseNoteLines(body, { version: "v1.5.0" })).toEqual([
    "更新横幅可以直接安装并重启。",
    "概念页新增时间线。",
  ]);
});

test("the install button is only offered when the release has a file for this host", () => {
  const host = { kind: "binary" as const, platform: "darwin", binaryAsset: "vicbot-darwin-arm64" };
  expect(hostInstallAsset([{ name: "vicbot-darwin-arm64", url: "u" }], host)).toBe("vicbot-darwin-arm64");
  // A release with only desktop installers has nothing a compiled daemon can replace itself with: the
  // asset name is a contract with the release workflow, so a near miss is still a miss.
  expect(hostInstallAsset(assets, host)).toBeNull();
  expect(hostInstallAsset([{ name: "vicbot-linux-x64", url: "u" }], host)).toBeNull();
  expect(hostInstallAsset([{ name: "vicbot-darwin-arm64.before-1.4.1", url: "u" }], host)).toBeNull();
  // No published name for this platform means there is nothing to look for.
  expect(hostInstallAsset(assets, { ...host, binaryAsset: null })).toBeNull();
  expect(hostInstallAsset(assets, null)).toBeNull();
});

test("an installer host looks for its own kind of installer, not another platform's", () => {
  const mac = { kind: "installer" as const, platform: "darwin", binaryAsset: null };
  expect(hostInstallAsset(assets, mac)).toBe("VicBot-1.5.0-macOS-arm64.dmg");
  expect(hostInstallAsset(assets.filter((a) => a.name.endsWith(".exe")), mac)).toBeNull();
  const win = { ...mac, platform: "win32" };
  expect(hostInstallAsset(assets, win)).toBe("VicBot-1.5.0-Windows-x64-Setup.exe");
  // A tarball is a download for a person to unpack, not something an OS installer can open.
  const linux = { ...mac, platform: "linux" };
  expect(hostInstallAsset(assets, linux)).toBeNull();
  expect(hostInstallAsset([{ name: "VicBot-1.5.0-x86_64.AppImage", url: "u" }], linux)).toBe("VicBot-1.5.0-x86_64.AppImage");
});

test("a host with a known CPU is offered the exact installer, and never the other CPU's", () => {
  const arm = { kind: "installer" as const, platform: "darwin", binaryAsset: null, arch: "arm64" };
  const intel = { ...arm, arch: "x64" };
  expect(hostInstallAsset(assets, arm)).toBe("VicBot-1.5.0-macOS-arm64.dmg");
  expect(hostInstallAsset(assets, intel)).toBe("VicBot-1.5.0-macOS-x64.dmg");
  // The direct download URL is the same file the daemon will verify and open, not the release page.
  expect(hostDownloadAsset(assets, intel)?.url).toBe("https://example.test/mac-x64.dmg");
  // A release with only the other architecture has nothing this host can run.
  expect(hostInstallAsset(assets.filter((a) => a.name.includes("arm64")), intel)).toBeNull();
  expect(hostInstallAsset(assets.filter((a) => a.name.includes("x64") && !a.name.includes("Windows")), arm)).toBeNull();
  // A universal image runs on either CPU, and is used when no exact image is published.
  const universal = { name: "VicBot-universal.dmg", url: "https://example.test/universal.dmg" };
  expect(hostInstallAsset([universal], intel)).toBe("VicBot-universal.dmg");
  // The exact CPU image wins over a universal one: it is the smaller, native build.
  expect(hostInstallAsset([universal, ...assets], intel)).toBe("VicBot-1.5.0-macOS-x64.dmg");
});

test("host platforms map to the client platform the banner chooses downloads for", () => {
  expect(hostClientPlatform("darwin")).toBe("macos");
  expect(hostClientPlatform("win32")).toBe("windows");
  expect(hostClientPlatform("linux")).toBe("linux");
  expect(hostClientPlatform("freebsd")).toBe("unknown");
});


test("a host that cannot self-install asks for nothing", () => {
  expect(hostInstallAsset(assets, { kind: "none", platform: "darwin", binaryAsset: null })).toBeNull();
});

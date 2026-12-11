import { expect, test } from "bun:test";
import { clientPlatform, clientReleaseAsset } from "../ui/update-asset";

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

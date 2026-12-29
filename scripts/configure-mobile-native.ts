#!/usr/bin/env bun
/**
 * Patches generated Capacitor Android & iOS native projects with:
 * - Cleartext / LAN network permissions (so phones can reach `http://<lan-ip>:7420`)
 * - VicBot app icons
 * - Version syncing from root `package.json`
 * - Android release signing hook (uses CI keystore env vars when set, falls back to debug signing so the APK is always installable)
 * - Android update hand-off (REQUEST_INSTALL_PACKAGES, a cache-only FileProvider and the installer bridge)
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const MOBILE_DIR = join(ROOT, "mobile");
const platform = process.argv[2];
if (platform && platform !== "android" && platform !== "ios") throw new Error("Choose android or ios");
const nativeDir = join(MOBILE_DIR, "native");
const appId = (JSON.parse(readFileSync(join(MOBILE_DIR, "capacitor.config.json"), "utf8")) as { appId: string }).appId;
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const VERSION = pkg.version;
const [maj = 1, min = 0, pat = 0] = VERSION.split(".").map((n) => Number.parseInt(n, 10) || 0);
const VERSION_CODE = maj * 10000 + min * 100 + pat;

const ICON_512 = join(ROOT, "ui", "icons", "icon-512.png");
const ICON_192 = join(ROOT, "ui", "icons", "icon-192.png");

// ── Android ───────────────────────────────────────────────────────────────

const androidDir = join(MOBILE_DIR, "android");
if (platform !== "ios" && existsSync(androidDir)) {
  console.log(`==> Configuring Android native project (v${VERSION}, code ${VERSION_CODE})...`);

  // 1. Network security config allowing LAN HTTP connections to user's local VicBot host.
  const xmlDir = join(androidDir, "app", "src", "main", "res", "xml");
  mkdirSync(xmlDir, { recursive: true });
  writeFileSync(
    join(xmlDir, "network_security_config.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
</network-security-config>
`,
  );
  // The downloaded APK is handed to the Android package installer through a content:// URI. Only the
  // cache folder this plugin writes to is exposed, and only for that hand-off.
  writeFileSync(
    join(xmlDir, "vicbot_file_paths.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<paths>
  <cache-path name="vicbot_updates" path="updates/" />
</paths>
`,
  );

  // 2. Patch AndroidManifest.xml with usesCleartextTraffic & networkSecurityConfig.
  const manifestPath = join(androidDir, "app", "src", "main", "AndroidManifest.xml");
  if (existsSync(manifestPath)) {
    let manifest = readFileSync(manifestPath, "utf8");
    if (!manifest.includes("android:usesCleartextTraffic")) {
      manifest = manifest.replace(
        "<application",
        '<application\n        android:usesCleartextTraffic="true"\n        android:networkSecurityConfig="@xml/network_security_config"',
      );
    }
    if (!manifest.includes('android:name="android.intent.action.SEND"')) {
      const filters = ["SEND", "SEND_MULTIPLE"].map((action) => `
            <intent-filter>
                <action android:name="android.intent.action.${action}" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/*" />
                <data android:mimeType="application/zip" />
                <data android:mimeType="application/x-zip-compressed" />
                <data android:mimeType="application/octet-stream" />
                <data android:mimeType="application/pdf" />
                <data android:mimeType="application/json" />
            </intent-filter>`).join("\n");
      if (!manifest.includes("</activity>")) throw new Error("Could not find the Capacitor Android activity");
      manifest = manifest.replace("        </activity>", `${filters}\n        </activity>`);
    }
    if (!manifest.includes('android:scheme="vicbot"')) {
      manifest = manifest.replace("        </activity>", `            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="vicbot" android:host="connect" />
            </intent-filter>
        </activity>`);
    }
    if (!manifest.includes("android.permission.CAMERA")) {
      manifest = manifest.replace("</manifest>", `    <uses-permission android:name="android.permission.CAMERA" />
    <uses-feature android:name="android.hardware.camera" android:required="false" />
</manifest>`);
    }
    if (!manifest.includes("android.permission.REQUEST_INSTALL_PACKAGES")) {
      manifest = manifest.replace("</manifest>", `    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />
</manifest>`);
    }
    if (!manifest.includes("vicbot.fileprovider")) {
      const provider = `        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.vicbot.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/vicbot_file_paths" />
        </provider>
`;
      if (manifest.includes("    </application>")) manifest = manifest.replace("    </application>", `${provider}    </application>`);
      else manifest = manifest.replace("</application>", `${provider}</application>`);
    }
    writeFileSync(manifestPath, manifest);
    const javaDir = join(androidDir, "app", "src", "main", "java", ...appId.split("."));
    mkdirSync(javaDir, { recursive: true });
    for (const name of ["MainActivity.java", "VicBotSharePlugin.java", "VicBotInstallerPlugin.java"]) {
      const template = readFileSync(join(nativeDir, "android", name), "utf8");
      writeFileSync(join(javaDir, name), template.replace("package com.vicbot.app;", `package ${appId};`));
    }
  }

  // 3. Copy VicBot launcher icons across mipmap densities.
  const resDir = join(androidDir, "app", "src", "main", "res");
  for (const density of ["mipmap-mdpi", "mipmap-hdpi", "mipmap-xhdpi", "mipmap-xxhdpi", "mipmap-xxxhdpi"]) {
    const dir = join(resDir, density);
    if (!existsSync(dir)) continue;
    const src = density === "mipmap-xxxhdpi" || density === "mipmap-xxhdpi" ? ICON_512 : ICON_192;
    for (const name of ["ic_launcher.png", "ic_launcher_round.png", "ic_launcher_foreground.png"]) {
      const dst = join(dir, name);
      if (existsSync(dst)) copyFileSync(src, dst);
    }
  }

  // 4. Patch app/build.gradle versionName, versionCode, and release signing config.
  const gradlePath = join(androidDir, "app", "build.gradle");
  if (existsSync(gradlePath)) {
    let gradle = readFileSync(gradlePath, "utf8");
    gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${VERSION_CODE}`);
    gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${VERSION}"`);
    if (!gradle.includes("VICBOT_KEYSTORE_PATH")) {
      const signingBlock = `    signingConfigs {
        release {
            def ksPath = System.getenv("VICBOT_KEYSTORE_PATH")
            if (ksPath != null && !ksPath.isEmpty()) {
                storeFile file(ksPath)
                storePassword System.getenv("VICBOT_KEYSTORE_PASSWORD")
                keyAlias System.getenv("VICBOT_KEY_ALIAS")
                keyPassword System.getenv("VICBOT_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            signingConfig (System.getenv("VICBOT_KEYSTORE_PATH") ? signingConfigs.release : signingConfigs.debug)
`;
      gradle = gradle.replace(/    buildTypes \{\s*release \{\r?\n/, signingBlock);
    }
    writeFileSync(gradlePath, gradle);
  }
  console.log("✓ Android native project configured.");
}

// ── iOS ───────────────────────────────────────────────────────────────────

const iosDir = join(MOBILE_DIR, "ios");
if (platform !== "android" && existsSync(iosDir)) {
  console.log(`==> Configuring iOS native project (v${VERSION})...`);

  // 1. Patch Info.plist with ATS & Local Network usage description + version.
  const plistPath = join(iosDir, "App", "App", "Info.plist");
  if (existsSync(plistPath)) {
    let plist = readFileSync(plistPath, "utf8");
    if (!plist.includes("NSAppTransportSecurity")) {
      const ats = `	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSAllowsArbitraryLoads</key>
		<true/>
		<key>NSAllowsLocalNetworking</key>
		<true/>
	</dict>
	<key>NSLocalNetworkUsageDescription</key>
	<string>VicBot connects to your self-hosted VicBot daemon on your local network.</string>
</dict>`;
      plist = plist.replace(/<\/dict>\s*<\/plist>\s*$/, `${ats}\n</plist>\n`);
    }
    plist = plist.replace(
      /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/,
      `$1${VERSION}$2`,
    );
    plist = plist.replace(
      /(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/,
      `$1${VERSION_CODE}$2`,
    );
    if (!plist.includes("VicBotShareGroup")) {
      plist = plist.replace(/<\/dict>\s*<\/plist>\s*$/, `\t<key>VicBotShareGroup</key>\n\t<string>$(VICBOT_SHARE_GROUP)</string>\n</dict>\n</plist>\n`);
    }
    if (!plist.includes("NSCameraUsageDescription")) {
      plist = plist.replace(/<\/dict>\s*<\/plist>\s*$/, `\t<key>NSCameraUsageDescription</key>
	<string>Scan a VicBot pairing code. 扫描 VicBot 配对二维码。</string>
</dict>
</plist>
`);
    }
    if (!plist.includes("<string>vicbot</string>")) {
      const scheme = `<dict><key>CFBundleURLSchemes</key><array><string>vicbot</string></array></dict>`;
      plist = plist.includes("CFBundleURLTypes")
        ? plist.replace(/(<key>CFBundleURLTypes<\/key>\s*<array>)/, `$1\n\t\t${scheme}`)
        : plist.replace(/<\/dict>\s*<\/plist>\s*$/, `\t<key>CFBundleURLTypes</key>\n\t<array>${scheme}</array>\n</dict>\n</plist>\n`);
    }
    writeFileSync(plistPath, plist);
  }

  const xcodeDir = join(iosDir, "App");
  const shareDir = join(xcodeDir, "Share");
  mkdirSync(shareDir, { recursive: true });
  for (const name of ["ShareInbox.swift", "ShareViewController.swift", "Share-Info.plist", "Share.entitlements"]) {
    copyFileSync(join(nativeDir, "ios", name), join(shareDir, name));
  }
  copyFileSync(join(nativeDir, "ios", "VicBotBridgeViewController.swift"), join(xcodeDir, "App", "VicBotBridgeViewController.swift"));
  const storyboardPath = join(xcodeDir, "App", "Base.lproj", "Main.storyboard");
  const storyboard = readFileSync(storyboardPath, "utf8").replace(
    'customClass="CAPBridgeViewController" customModule="Capacitor"',
    'customClass="VicBotBridgeViewController" customModule="App" customModuleProvider="target"',
  );
  if (!storyboard.includes('customClass="VicBotBridgeViewController"')) throw new Error("Could not find the Capacitor iOS view controller");
  writeFileSync(storyboardPath, storyboard);
  const group = process.env.VICBOT_IOS_SHARE_GROUP || `group.${appId}`;
  const generated = Bun.spawnSync([
    "ruby", join(ROOT, "scripts", "configure-ios-share.rb"), join(xcodeDir, "App.xcodeproj"),
    appId, group, VERSION, String(VERSION_CODE),
  ], { stdout: "inherit", stderr: "inherit" });
  if (generated.exitCode !== 0) throw new Error("Could not configure the iOS share target. Ensure the xcodeproj Ruby gem is installed.");

  // 2. Install VicBot 1024x1024 icon into AppIcon.appiconset if on macOS with sips, or copy 512px PNG.
  const iconSetDir = join(iosDir, "App", "App", "Assets.xcassets", "AppIcon.appiconset");
  const iosIcon = join(iconSetDir, "AppIcon-512@2x.png");
  if (existsSync(iconSetDir) && existsSync(ICON_512)) {
    if (process.platform === "darwin" && existsSync("/usr/bin/sips")) {
      const res = Bun.spawnSync(["/usr/bin/sips", "-z", "1024", "1024", ICON_512, "--out", iosIcon]);
      if (res.exitCode !== 0) copyFileSync(ICON_512, iosIcon);
    } else {
      copyFileSync(ICON_512, iosIcon);
    }
  }
  console.log("✓ iOS native project configured.");
}

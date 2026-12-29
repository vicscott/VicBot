import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../src/config";
import { Store, useStore } from "../src/store";
import type { UpdateStatus } from "../src/update";
import { hostInstallAsset } from "../ui/update-asset";
import {
  INSTALL_MAX_BYTES,
  chooseInstallerAsset,
  daemonAssetName,
  installTargetFor,
  installUpdate,
  isDownloadable,
  parseSums,
  startInstall,
  swapBinary,
} from "../src/update-install";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

const VERSION_SCRIPT = "#!/bin/sh\necho \"VicBot 1.4.2 · bun 1.4.2 · darwin/arm64\"\n";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "vicbot-install-"));
}

/** A plausible installed program: an executable that answers `version` with the old number. */
function installedProgram(at: string, version = "1.4.1"): string {
  writeFileSync(at, `#!/bin/sh\necho "VicBot ${version} · bun 1.4.2 · darwin/arm64"\n`);
  chmodSync(at, 0o755);
  return at;
}

function sha(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface Feed {
  assetName?: string;
  assetBody?: string;
  sums?: string | null;
  declaredSize?: number | null;
  status?: Partial<UpdateStatus>;
}

/** A release feed and its files, served through a fetch that never touches the network. */
function releaseFeed(opts: Feed = {}) {
  const name = opts.assetName ?? `vicbot-darwin-${process.arch}`;
  const body = opts.assetBody ?? VERSION_SCRIPT;
  const digest = sha(body);
  const sums = opts.sums === undefined ? `${digest}  ${name}\n` : opts.sums;
  const calls: string[] = [];
  const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("SHA256SUMS")) {
      if (sums === null) return new Response("not found", { status: 404 });
      return new Response(sums, { status: 200, headers: { "content-length": String(sums.length) } });
    }
    if (url.endsWith(name)) {
      const headers: Record<string, string> = {};
      const declared = opts.declaredSize === undefined ? Buffer.byteLength(body) : opts.declaredSize;
      if (declared !== null) headers["content-length"] = String(declared);
      return new Response(body, { status: 200, headers });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  const status: UpdateStatus = {
    supported: true,
    channel: "release",
    problem: null,
    branch: null,
    upstream: "release",
    current: "v1.4.1",
    latest: "v1.4.2",
    behind: 1,
    ahead: 0,
    dirty: false,
    commits: [],
    releaseUrl: "https://github.com/vicscott/VicBot/releases/tag/v1.4.2",
    assetUrl: `https://github.com/vicscott/VicBot/releases/download/v1.4.2/${name}`,
    releaseNotes: null,
    assets: [
      { name, url: `https://github.com/vicscott/VicBot/releases/download/v1.4.2/${name}` },
      ...(sums === null ? [] : [{ name: "SHA256SUMS", url: "https://github.com/vicscott/VicBot/releases/download/v1.4.2/SHA256SUMS" }]),
    ],
    checkedAt: Date.now(),
    ...opts.status,
  };
  return { fetch: fetchImpl, status, calls, name, body, digest };
}

describe("which asset a host installs from", () => {
  test("a compiled daemon has one name per platform, and Windows has none", () => {
    expect(daemonAssetName("darwin", "arm64")).toBe("vicbot-darwin-arm64");
    expect(daemonAssetName("darwin", "x64")).toBe("vicbot-darwin-x64");
    expect(daemonAssetName("linux", "x64")).toBe("vicbot-linux-x64");
    expect(daemonAssetName("linux", "arm64")).toBe("vicbot-linux-arm64");
    // Windows publishes a setup executable, and a running .exe cannot be replaced in place.
    expect(daemonAssetName("win32", "x64")).toBeNull();
  });

  test("an installer is chosen for the platform and the architecture", () => {
    const assets = [
      { name: "VicBot-1.4.2-macOS-arm64.dmg", url: "https://example.test/arm64.dmg", sha256: "d".repeat(64) },
      { name: "VicBot-1.4.2-macOS-x64.dmg", url: "https://example.test/x64.dmg" },
    ];
    expect(chooseInstallerAsset(assets, "darwin", "arm64")?.name).toBe("VicBot-1.4.2-macOS-arm64.dmg");
    // The chosen installer carries its manifest digest through to the download check.
    expect(chooseInstallerAsset(assets, "darwin", "arm64")?.sha256).toBe("d".repeat(64));
    expect(chooseInstallerAsset(assets, "darwin", "x64")?.name).toBe("VicBot-1.4.2-macOS-x64.dmg");
    const windows = [
      { name: "VicBot-1.4.2-Windows-x64.zip", url: "https://example.test/win.zip" },
      { name: "VicBot-1.4.2-Windows-x64-Setup.exe", url: "https://example.test/setup.exe" },
    ];
    expect(chooseInstallerAsset(windows, "win32", "x64")?.name).toContain("Setup.exe");
    // A phone's package is not an installer for a desktop host.
    expect(chooseInstallerAsset([{ name: "VicBot-1.4.2-Android.apk", url: "https://example.test/a.apk" }], "darwin", "arm64")).toBeNull();
  });

  test("a macOS host never falls back to the other CPU's disk image", () => {
    const armOnly = [{ name: "VicBot-1.4.2-macOS-arm64.dmg", url: "https://example.test/arm64.dmg" }];
    const intelOnly = [{ name: "VicBot-1.4.2-macOS-x64.dmg", url: "https://example.test/x64.dmg" }];
    expect(chooseInstallerAsset(armOnly, "darwin", "x64")).toBeNull();
    expect(chooseInstallerAsset(intelOnly, "darwin", "arm64")).toBeNull();
    // A name that does not state a CPU is still a candidate, and a universal image serves both.
    expect(chooseInstallerAsset([{ name: "VicBot-1.4.2-macOS.dmg", url: "https://example.test/mac.dmg" }], "darwin", "x64")?.name).toBe("VicBot-1.4.2-macOS.dmg");
    expect(chooseInstallerAsset([{ name: "VicBot-1.4.2-universal.dmg", url: "https://example.test/u.dmg" }], "darwin", "arm64")?.name).toBe("VicBot-1.4.2-universal.dmg");
  });
});

describe("what this host can install into", () => {
  test("a plain executable beside its neighbours is a binary install", () => {
    const at = installedProgram(join(dir(), "vicbot"));
    const target = installTargetFor(at, "darwin");
    expect(target.kind).toBe("binary");
    expect(target.target).toBe("vicbot");
    expect(target.problem).toBeNull();
  });

  test("a program inside an app bundle belongs to the .dmg, not to the daemon", () => {
    const home = dir();
    const macos = join(home, "VicBot.app", "Contents", "MacOS");
    mkdirSync(macos, { recursive: true });
    const at = installedProgram(join(macos, "vicbot"));
    const target = installTargetFor(at, "darwin");
    expect(target.kind).toBe("installer");
    expect(target.target).toBe("VicBot.app");
  });

  test("a missing executable is not something to replace", () => {
    const target = installTargetFor(join(dir(), "gone"), "darwin");
    expect(target.kind).toBe("none");
    expect(target.problem).toContain("not a file on disk");
  });
});

describe("checksums", () => {
  test("sums are read in the forms sha256sum and shasum write them", () => {
    const digest = "a".repeat(64);
    const text = `${digest}  ./vicbot-darwin-arm64\n${"b".repeat(64)} *VicBot-1.4.2.dmg\r\nnot a line\n`;
    const sums = parseSums(text);
    expect(sums.get("vicbot-darwin-arm64")).toBe(digest);
    expect(sums.get("VicBot-1.4.2.dmg")).toBe("b".repeat(64));
    expect(sums.size).toBe(2);
  });

  test("only https, or plain http to this machine", () => {
    expect(isDownloadable("https://github.com/x/y.dmg")).toBe(true);
    expect(isDownloadable("http://127.0.0.1:8080/vicbot-darwin-arm64")).toBe(true);
    expect(isDownloadable("http://localhost:8080/vicbot")).toBe(true);
    // A public plain-http download would let anyone on the path replace the program.
    expect(isDownloadable("http://example.com/vicbot")).toBe(false);
    expect(isDownloadable("ftp://example.com/vicbot")).toBe(false);
    expect(isDownloadable("not a url")).toBe(false);
  });
});

describe("installing a release", () => {
  test("a verified download replaces the executable and keeps the old one", async () => {
    const at = installedProgram(join(dir(), "vicbot"), VERSION);
    const feed = releaseFeed();
    let restarted = "";
    const final = await installUpdate({
      status: feed.status,
      fetch: feed.fetch,
      exec: at,
      platform: "darwin",
      home: dir(),
      restart: (reason) => {
        restarted = reason;
        return true;
      },
    });

    expect(final.phase).toBe("restarting");
    expect(final.verified).toBe("sha256");
    expect(final.version).toBe("1.4.2");
    expect(restarted).toContain("1.4.2");
    // The new file is in place, runnable, and the previous one is still beside it.
    expect(readFileSync(at, "utf8")).toContain("1.4.2");
    expect(readFileSync(`${at}.before-${VERSION}`, "utf8")).toContain(VERSION);
    // Nothing staged is left behind in the install directory.
    expect(existsSync(join(at, "..", ".vicbot.new-1.4.2"))).toBe(false);
  });

  test("a feed digest verifies the download without fetching SHA256SUMS again", async () => {
    const at = installedProgram(join(dir(), "vicbot"), VERSION);
    const feed = releaseFeed({ sums: null });
    // The release feed already names the digest, which is what a phone or a daemon should use before
    // spending a second request on the checksum manifest.
    feed.status.assets = [{ name: feed.name, url: `https://github.com/vicscott/VicBot/releases/download/v1.4.2/${feed.name}`, sha256: feed.digest }];
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("restarting");
    expect(final.verified).toBe("sha256");
    expect(feed.calls.some((url) => url.endsWith("SHA256SUMS"))).toBe(false);
  });

  test("a wrong checksum deletes the download and touches nothing", async () => {
    const at = installedProgram(join(dir(), "vicbot"), "1.4.1");
    const feed = releaseFeed({ sums: `${"c".repeat(64)}  vicbot-darwin-${process.arch}\n` });
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("failed");
    expect(final.problem).toContain("does not match its published checksum");
    expect(readFileSync(at, "utf8")).toContain("1.4.1");
    expect(existsSync(`${at}.before-1.4.1`)).toBe(false);
  });

  test("no published checksum is refused unless the person says so, and then it says so", async () => {
    const refusedAt = installedProgram(join(dir(), "vicbot"));
    const refused = releaseFeed({ sums: null });
    const refusedFinal = await installUpdate({ status: refused.status, fetch: refused.fetch, exec: refusedAt, platform: "darwin", home: dir(), restart: () => true });
    expect(refusedFinal.phase).toBe("failed");
    expect(refusedFinal.problem).toContain("publishes no SHA256SUMS");
    expect(readFileSync(refusedAt, "utf8")).toContain("1.4.1");

    const allowedAt = installedProgram(join(dir(), "vicbot"));
    const allowed = releaseFeed({ sums: null });
    const allowedFinal = await installUpdate({
      status: allowed.status,
      fetch: allowed.fetch,
      exec: allowedAt,
      platform: "darwin",
      home: dir(),
      restart: () => true,
      allowUnverified: true,
    });
    expect(allowedFinal.phase).toBe("restarting");
    // The ledger and the page both record that nothing vouched for those bytes.
    expect(allowedFinal.verified).toBe("none");
    expect(readFileSync(allowedAt, "utf8")).toContain("1.4.2");
  });

  test("a download that does not run as the new version is rejected", async () => {
    const at = installedProgram(join(dir(), "vicbot"), "1.4.1");
    // Checksum-valid, but it answers with the old version: a truncated or mis-built asset.
    const feed = releaseFeed({ assetBody: "#!/bin/sh\necho \"VicBot 1.4.0\"\n" });
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("failed");
    expect(final.problem).toContain("reports version 1.4.0, not 1.4.2");
    expect(readFileSync(at, "utf8")).toContain("1.4.1");
  });

  test("an asset larger than the cap is refused before it is written", async () => {
    const at = installedProgram(join(dir(), "vicbot"));
    const feed = releaseFeed({ declaredSize: INSTALL_MAX_BYTES + 1 });
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("failed");
    expect(final.problem).toContain("over the");
  });

  test("a host with nothing published gets a reason, not an attempt", async () => {
    const at = installedProgram(join(dir(), "vicbot"));
    const feed = releaseFeed({ assetName: "vicbot-linux-x64", status: { current: "v1.4.1" } });
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("failed");
    expect(final.problem).toContain("no executable for darwin");
  });

  test("an already current host does not download anything", async () => {
    const at = installedProgram(join(dir(), "vicbot"));
    const feed = releaseFeed({ status: { behind: 0, latest: "v1.4.1" } });
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("failed");
    expect(final.problem).toContain("already runs");
    expect(feed.calls).toEqual([]);
  });

  test("a failed check says why, instead of claiming to be up to date", async () => {
    const at = installedProgram(join(dir(), "vicbot"));
    const feed = releaseFeed({ status: { behind: 0, latest: null, problem: "release check failed: HTTP 500", supported: true } });
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("failed");
    expect(final.problem).toContain("release check failed");
  });

  test("a git checkout is not replaced from a release", async () => {
    const at = installedProgram(join(dir(), "vicbot"));
    const feed = releaseFeed({ status: { channel: "git" } });
    const final = await installUpdate({ status: feed.status, fetch: feed.fetch, exec: at, platform: "darwin", home: dir(), restart: () => true });
    expect(final.phase).toBe("failed");
    expect(final.problem).toContain("git checkout");
  });

  test("cancelling leaves the installed program alone", async () => {
    const at = installedProgram(join(dir(), "vicbot"), "1.4.1");
    const feed = releaseFeed();
    const controller = new AbortController();
    controller.abort();
    const final = await installUpdate({
      status: feed.status,
      fetch: feed.fetch,
      exec: at,
      platform: "darwin",
      home: dir(),
      restart: () => true,
      signal: controller.signal,
    });
    expect(final.phase).toBe("cancelled");
    expect(readFileSync(at, "utf8")).toContain("1.4.1");
  });

  test("one install at a time", () => {
    const first = startInstall({ exec: process.execPath, platform: "darwin" });
    expect(first.phase).toBe("checking");
    expect(() => startInstall({ exec: process.execPath, platform: "darwin" })).toThrow(/already running/);
  });
});

describe("opening an installer after verifying it", () => {
  /** A release whose installer bytes are arbitrary: the OS installer, not the daemon, runs them. */
  function installerFeed(name: string, body: string, extra: { name: string; url: string }[] = []) {
    const feed = releaseFeed({ assetName: name, assetBody: body, status: { current: "v1.5.0", latest: "v1.5.1" } });
    for (const asset of extra) feed.status.assets?.push(asset);
    return feed;
  }

  test("macOS downloads the exact .dmg, verifies it, and opens it for the person to confirm", async () => {
    const home = dir();
    const macos = join(home, "VicBot.app", "Contents", "MacOS");
    mkdirSync(macos, { recursive: true });
    const at = installedProgram(join(macos, "vic"), VERSION);
    const feed = installerFeed("VicBot-1.5.1-macOS-arm64.dmg", "dmg-bytes");
    const opened: { file: string; platform: string }[] = [];
    const final = await installUpdate({
      status: feed.status,
      fetch: feed.fetch,
      exec: at,
      platform: "darwin",
      home,
      open: (file, platform) => {
        opened.push({ file, platform });
        return { ok: true, problem: null };
      },
    });
    expect(final.phase).toBe("staged");
    expect(final.kind).toBe("installer");
    expect(final.verified).toBe("sha256");
    // The version page and the checksum manifest were the only network calls: no release page.
    expect(feed.calls).toEqual([
      `https://github.com/vicscott/VicBot/releases/download/v1.4.2/${feed.name}`,
      "https://github.com/vicscott/VicBot/releases/download/v1.4.2/SHA256SUMS",
    ]);
    expect(opened).toEqual([{ file: join(home, "updates", "1.5.1", feed.name), platform: "darwin" }]);
    expect(readFileSync(opened[0]!.file, "utf8")).toBe("dmg-bytes");
  });

  test("Windows downloads the Setup.exe, ignores the portable zip, verifies it, and opens it", async () => {
    const home = dir();
    mkdirSync(join(home, "VicBot"), { recursive: true });
    const at = installedProgram(join(home, "VicBot", "vic.exe"), VERSION);
    const feed = installerFeed("VicBot-1.5.1-Windows-x64-Setup.exe", "setup-bytes", [
      { name: "VicBot-1.5.1-Windows-x64.zip", url: "https://github.com/vicscott/VicBot/releases/download/v1.4.2/VicBot-1.5.1-Windows-x64.zip" },
    ]);
    const opened: { file: string; platform: string }[] = [];
    const final = await installUpdate({
      status: feed.status,
      fetch: feed.fetch,
      exec: at,
      platform: "win32",
      home,
      open: (file, platform) => {
        opened.push({ file, platform });
        return { ok: true, problem: null };
      },
    });
    expect(final.phase).toBe("staged");
    expect(final.kind).toBe("installer");
    expect(final.asset).toBe("VicBot-1.5.1-Windows-x64-Setup.exe");
    expect(final.verified).toBe("sha256");
    expect(feed.calls).not.toContain("https://github.com/vicscott/VicBot/releases/download/v1.4.2/VicBot-1.5.1-Windows-x64.zip");
    expect(feed.calls).toEqual([
      `https://github.com/vicscott/VicBot/releases/download/v1.4.2/${feed.name}`,
      "https://github.com/vicscott/VicBot/releases/download/v1.4.2/SHA256SUMS",
    ]);
    expect(opened).toEqual([{ file: join(home, "updates", "1.5.1", feed.name), platform: "win32" }]);
    expect(readFileSync(opened[0]!.file, "utf8")).toBe("setup-bytes");
  });

  test("the Windows setup stops the daemon before it tries to replace the running vic.exe", () => {
    const script = readFileSync(join(import.meta.dir, "..", "packaging", "windows", "vicbot.nsi"), "utf8");
    const section = script.slice(script.indexOf('Section "VicBot Core"'), script.indexOf("SectionEnd"));
    expect(script).not.toContain('taskkill /IM vic.exe');
    expect(script).toContain('$$_.Path -eq $$env:VICBOT_INSTALL_TARGET');
    const stop = section.indexOf('!insertmacro StopInstalledVicBot');
    expect(stop).toBeGreaterThan(-1);
    // The kill has to happen before the first File write, or Windows refuses the running image.
    expect(stop).toBeLessThan(section.indexOf('File "${STAGE_DIR}\\vic.exe"'));
  });
});

describe("swapping the executable", () => {
  test("a failure puts the original back", () => {
    const at = installedProgram(join(dir(), "vicbot"), "1.4.1");
    const before = readFileSync(at, "utf8");
    // The staged file is missing, so the second rename cannot happen after the first one did.
    expect(() => swapBinary(at, join(dir(), "missing"), "1.4.1")).toThrow();
    expect(readFileSync(at, "utf8")).toBe(before);
  });
});

describe("what the banner promises before a download starts", () => {
  // The browser decides whether to show the install button; the daemon decides what to fetch. Both
  // answer the same question from the same asset names, so a release can never look installable in
  // one place and be empty in the other.
  test("the browser and the daemon agree on whether an installer was published", () => {
    const sets: { name: string; url: string }[][] = [
      [],
      [{ name: "VicBot-1.5.0-macOS-arm64.dmg", url: "u" }],
      [{ name: "VicBot-1.5.0-Windows-x64-Setup.exe", url: "u" }],
      [{ name: "VicBot-1.5.0-Windows-x64.zip", url: "u" }],
      [{ name: "VicBot-1.5.0-linux-x64.tar.gz", url: "u" }],
      [{ name: "VicBot-1.5.0-x86_64.AppImage", url: "u" }],
      [{ name: "vicbot-darwin-arm64", url: "u" }],
      [{ name: "VicBot-1.5.0-macOS.dmg", url: "u" }, { name: "notes.txt", url: "u" }],
    ];
    for (const set of sets) {
      const names = set.map((asset) => asset.name);
      for (const platform of ["darwin", "win32", "linux"]) {
        const offered = Boolean(hostInstallAsset(set, { kind: "installer", platform, binaryAsset: null, arch: "arm64" }));
        expect({ names, platform, offered }).toEqual({ names, platform, offered: Boolean(chooseInstallerAsset(set, platform, "arm64")) });
      }
    }
  });

  test("a compiled install needs the exact asset the release workflow names", () => {
    const wanted = daemonAssetName("darwin", "arm64")!;
    const host = { kind: "binary" as const, platform: "darwin", binaryAsset: wanted };
    expect(hostInstallAsset([{ name: wanted, url: "u" }], host)).toBe(wanted);
    expect(hostInstallAsset([{ name: "VicBot-1.5.0-macOS-arm64.dmg", url: "u" }], host)).toBeNull();
  });
});

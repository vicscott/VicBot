import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserContext, Frame, Page } from "playwright-core";
import { assertBrowserUrl, browserRequestAllowed, BrowserError } from "./browser-url";
import type { Driver, RawElement, RawFrame, RawSnapshot, RawStatus, RefTarget } from "./browser";
import { BROWSER, HOME } from "./config";
import { capture, type Captured } from "./browser-capture";

/**
 * The Playwright adapter. Playwright is imported lazily so the daemon and its tests never load a
 * browser engine unless a task actually asks for one. `playwright-core` ships no browser: we use an
 * installed Chrome, Chromium or Edge, or an executable named by VICBOT_BROWSER_EXECUTABLE.
 */

const CANDIDATE_PATHS = (): string[] => {
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
  }
  if (process.platform === "win32") {
    return [
      `${process.env.ProgramFiles ?? "C:\\Program Files"}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)"}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env.LOCALAPPDATA ?? ""}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)"}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env.ProgramFiles ?? "C:\\Program Files"}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ];
  }
  return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge"];
};

let core: typeof import("playwright-core") | null = null;

/**
 * Playwright is an optional engine: ego lite is the default, so a packaged build leaves this
 * dependency out and a source checkout resolves it normally. A compiled binary looks for a vendored
 * copy next to the data directory before it gives up with an actionable message.
 */
async function playwrightCore(): Promise<typeof import("playwright-core")> {
  if (core) return core;
  const attempts: (() => Promise<unknown>)[] = [() => import("playwright-core")];
  const dirs = [process.env.VICBOT_PLAYWRIGHT_DIR, join(HOME, "vendor", "node_modules", "playwright-core"), join(process.cwd(), "node_modules", "playwright-core")].filter((dir): dir is string => !!dir);
  for (const dir of dirs) {
    if (!existsSync(join(dir, "package.json"))) continue;
    attempts.push(() => import(pathToFileURL(createRequire(join(dir, "package.json")).resolve("playwright-core")).href));
  }
  for (const attempt of attempts) {
    try {
      core = (await attempt()) as typeof import("playwright-core");
      return core;
    } catch {
      // Try the next location; the final error names what to install.
    }
  }
  throw new BrowserError("the Playwright engine needs the playwright-core package. Use ego lite, or install it into ~/.vicbot/vendor with `bun add playwright-core`, or set VICBOT_PLAYWRIGHT_DIR.");
}

async function launch(profileDir: string, headful: boolean): Promise<BrowserContext> {
  const { chromium } = await playwrightCore();
  const common: Record<string, unknown> = {
    headless: !headful,
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    acceptDownloads: false,
    serviceWorkers: "block",
    args: ["--no-first-run", "--no-default-browser-check", ...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : [])],
    ...(BROWSER.proxy ? { proxy: { server: BROWSER.proxy } } : {}),
  };
  const attempts: Record<string, unknown>[] = [];
  if (BROWSER.executable) attempts.push({ executablePath: BROWSER.executable });
  for (const path of CANDIDATE_PATHS()) if (existsSync(path)) attempts.push({ executablePath: path });
  for (const channel of ["chrome", "msedge"]) attempts.push({ channel });
  let last: Error | null = null;
  for (const attempt of attempts) {
    try {
      return await chromium.launchPersistentContext(profileDir, { ...common, ...attempt } as Parameters<typeof chromium.launchPersistentContext>[1]);
    } catch (err) {
      last = err as Error;
      if (!/executable|not found|does not exist|channel|ENOENT|browserType\.launch/i.test(last.message)) throw last;
    }
  }
  try {
    return await chromium.launchPersistentContext(profileDir, common as Parameters<typeof chromium.launchPersistentContext>[1]);
  } catch (err) {
    last = err as Error;
  }
  const display = process.platform === "linux" ? " On a headless server, run with VICBOT_BROWSER_HEADFUL unset (headless) or provide a display." : "";
  throw new BrowserError(
    `no Chrome, Chromium or Edge browser could start. Install one, or set VICBOT_BROWSER_EXECUTABLE to its path.${display}${last ? ` Last error: ${last.message.split("\n")[0]}` : ""}`,
  );
}

export async function createPlaywrightDriver(opts: { profileDir: string; headful: boolean }): Promise<Driver> {
  const context = await launch(opts.profileDir, opts.headful);
  // Subresources get the same DNS check as a navigation. Cache the verdict per host so a page with
  // many assets does not pay a lookup each time; a page can host many subresource origins.
  const hostDecisions = new Map<string, { ok: boolean; at: number }>();
  const HOST_TTL = 60_000;
  const subresourceAllowed = async (url: string): Promise<boolean> => {
    let host: string;
    try {
      const parsed = new URL(url);
      // Inline data and page-created blobs are not network requests. Every other non-http scheme
      // (file:, filesystem:, extension pages) is refused.
      if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "about:") return true;
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      host = parsed.hostname;
    } catch {
      return false;
    }
    const hit = hostDecisions.get(host);
    if (hit && Date.now() - hit.at < HOST_TTL) return hit.ok;
    const ok = await browserRequestAllowed(url);
    hostDecisions.set(host, { ok, at: Date.now() });
    if (hostDecisions.size > 256) hostDecisions.clear();
    return ok;
  };
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    try {
      if (request.isNavigationRequest()) {
        if (url !== "about:blank") await assertBrowserUrl(url);
      } else if (!(await subresourceAllowed(url))) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    } catch {
      await route.abort("blockedbyclient").catch(() => {});
    }
  });
  let frames: Frame[] = [];
  const openPages = (): Page[] => context.pages().filter((page) => !page.isClosed());
  const first = openPages()[0] ?? (await context.newPage());
  let active: Page = first;
  const page = (): Page => {
    if (active.isClosed()) active = openPages()[0] ?? first;
    return active;
  };
  const settle = async (ms = 250): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  };
  const locatorFor = (ref: RefTarget) => {
    const frame = frames[ref.frame];
    if (!frame) throw new BrowserError("the page changed; take a snapshot for fresh refs");
    return frame.locator(`[data-vicbot-ref="e${ref.index}"]`).first();
  };

  return {
    async goto(url) {
      const response = await page().goto(url, { waitUntil: "domcontentloaded", timeout: BROWSER.actionMs });
      await page().waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
      await settle();
      return { status: response?.status() ?? null };
    },
    async snapshot() {
      const p = page();
      frames = p.frames();
      const captured: RawFrame[] = [];
      for (const frame of frames) {
        let data: Captured;
        try {
          data = (await frame.evaluate(capture as (arg: void) => Captured)) as Captured;
        } catch {
          continue;
        }
        if (!data.text.trim() && !data.elements.length) continue;
        captured.push({ url: frame.url(), text: data.text, elements: data.elements, truncated: data.truncated });
      }
      return { url: p.url(), title: await p.title().catch(() => ""), frames: captured };
    },
    async click(ref) {
      await locatorFor(ref).click({ timeout: BROWSER.actionMs });
      await settle(400);
    },
    async fill(ref, text) {
      await locatorFor(ref).fill(text, { timeout: BROWSER.actionMs });
      await settle(150);
    },
    async select(ref, value) {
      const locator = locatorFor(ref);
      try {
        await locator.selectOption(value, { timeout: BROWSER.actionMs });
      } catch {
        try {
          await locator.selectOption({ label: value }, { timeout: BROWSER.actionMs });
        } catch {
          // Case-insensitive exact or unique partial match on value/label (helps on country/institution lists).
          const matched = await locator.evaluate((el, raw) => {
            if (!(el instanceof HTMLSelectElement)) return null;
            const needle = raw.trim().toLowerCase();
            if (!needle) return null;
            const opts = Array.from(el.options).map((o) => ({ value: o.value, label: (o.textContent ?? o.label ?? "").trim() }));
            const exact = opts.find((o) => o.value.toLowerCase() === needle || o.label.toLowerCase() === needle);
            if (exact) return exact.value;
            const partial = opts.filter((o) => o.label.toLowerCase().includes(needle) || o.value.toLowerCase().includes(needle));
            return partial.length === 1 ? partial[0]!.value : null;
          }, value);
          if (matched === null) throw new BrowserError(`no option matching "${value}" in select ${ref.label}`);
          await locator.selectOption(matched, { timeout: BROWSER.actionMs });
        }
      }
      await settle(200);
    },
    async press(key, ref) {
      if (ref) await locatorFor(ref).press(key, { timeout: BROWSER.actionMs });
      else await page().keyboard.press(key);
      await settle(300);
    },
    async back() {
      const response = await page().goBack({ waitUntil: "domcontentloaded", timeout: BROWSER.actionMs }).catch(() => null);
      await settle(300);
      return response !== null;
    },
    async reload() {
      await page().reload({ waitUntil: "domcontentloaded", timeout: BROWSER.actionMs });
      await settle(400);
    },
    async waitForText(wanted, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (const frame of page().frames()) {
          const text = await frame.evaluate(() => document.body?.innerText ?? "").catch(() => "");
          if (text.includes(wanted)) return true;
        }
        await settle(250);
      }
      return false;
    },
    async screenshot(path, fullPage) {
      await page().screenshot({ path, fullPage, timeout: BROWSER.actionMs });
      const size = page().viewportSize();
      return { width: size?.width ?? 0, height: size?.height ?? 0 };
    },
    async status(): Promise<RawStatus> {
      const p = page();
      const pages = openPages();
      const listed = await Promise.all(
        pages.map(async (item, index) => ({ index, url: item.url(), title: await item.title().catch(() => ""), active: item === p })),
      );
      return { url: p.url(), title: await p.title().catch(() => ""), pages: listed };
    },
    async switchTo(index) {
      const pages = openPages();
      const target = pages[index];
      if (!target) throw new BrowserError(`no page ${index}; status lists the open pages`);
      active = target;
      await active.bringToFront().catch(() => {});
    },
    async close() {
      await context.close();
    },
  };
}

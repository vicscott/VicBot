import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Driver, RawFrame, RawSnapshot, RawStatus, RefTarget } from "./browser";
import { CAPTURE_SOURCE } from "./browser-capture";
import { assertBrowserUrl, BrowserError } from "./browser-url";
import { BROWSER } from "./config";

/**
 * The ego lite adapter.
 *
 * ego lite is a Chromium browser a person and their agents share. Agents drive it through the
 * `ego-browser` CLI: each call is a short Node.js program on stdin that resumes a named TaskSpace and
 * runs one Page operation. Spaces keep an agent's pages away from the person's own tabs, but they are
 * not separate logins when using the same profile. Capture is limited to same-origin frames.
 */

const MARK = "VICRESULT ";
const SPACE_PREFIX = "vicbot-";
const FIRST_PAGE = "p1";

/** The CLI installed by ego lite. An explicit VICBOT_EGO_BROWSER wins; otherwise PATH, then ~/.local/bin. */
export function egoBinary(): string | null {
  const executable = (path: string) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch { return false; }
  };
  const explicit = process.env.VICBOT_EGO_BROWSER?.trim();
  if (explicit) return executable(explicit) ? explicit : null;
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "ego-browser");
    if (executable(candidate)) return candidate;
  }
  const local = join(homedir(), ".local", "bin", "ego-browser");
  return executable(local) ? local : null;
}

export function egoAvailable(): boolean {
  return egoBinary() !== null;
}

interface Ran {
  result: Record<string, unknown>;
}

export function runEgo(bin: string, script: string, timeoutMs: number, privateErrors = false): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["nodejs"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new BrowserError(`ego lite did not answer within ${Math.round(timeoutMs / 1000)}s; check that the browser is running`)));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      err += chunk;
    });
    child.on("error", (error) => finish(() => reject(new BrowserError(`could not run ego-browser: ${error.message}`))));
    child.on("close", (code) => {
      finish(() => {
        // ego's Node runtime writes a piped script's console output to stderr, so accept either
        // stream rather than depending on how the CLI was started.
        const line = `${out}\n${err}`
          .split("\n")
          .reverse()
          .find((row) => row.startsWith(MARK));
        if (line) {
          try {
            resolve({ result: JSON.parse(line.slice(MARK.length)) as Record<string, unknown> });
            return;
          } catch {
            reject(new BrowserError("ego lite returned an unreadable result"));
            return;
          }
        }
        if (privateErrors) return reject(new BrowserError("Ego-Lite operation failed"));
        const detail = (err || out).trim().split("\n").slice(-3).join(" ");
        reject(new BrowserError(`ego lite failed${code ? ` (exit ${code})` : ""}: ${detail || "no output"}`));
      });
    });
    child.stdin.on("error", () => {}); // Spawn and exit handlers report failures.
    child.stdin.end(script);
  });
}

const quote = (value: string): string => JSON.stringify(value);

/** A ref selector that only matches the element capture just numbered. */
const refSelector = (index: number): string => `[data-vicbot-ref="e${index}"]`;

/**
 * Captures the main document and every same-origin frame in one page evaluation. Refs keep counting
 * across documents, so an action can use the attribute wherever it landed.
 */
const CAPTURE_ALL = `(() => {
  const captureFn = (${CAPTURE_SOURCE});
  const frames = [];
  let base = 0;
  const visit = (doc, url) => {
    let data;
    try { data = captureFn(doc, base); } catch { return; }
    base += data.elements.length;
    let href = url;
    if (!href) { try { href = doc.location.href; } catch { href = ""; } }
    frames.push({ url: String(href || ""), text: data.text, elements: data.elements, truncated: data.truncated });
  };
  visit(document, location.href);
  const walk = (doc, depth) => {
    if (depth > 4) return;
    for (const frame of Array.from(doc.querySelectorAll("iframe, frame"))) {
      let inner = null;
      try { inner = frame.contentDocument; } catch { inner = null; }
      if (!inner) continue;
      let url = "";
      try { url = inner.location.href; } catch { url = frame.getAttribute("src") || ""; }
      visit(inner, url);
      walk(inner, depth + 1);
    }
  };
  walk(document, 0);
  return frames;
})()`;

export async function createEgoDriver(opts: { taskId: string }, lookupHost?: Parameters<typeof assertBrowserUrl>[1]): Promise<Driver> {
  const bin = egoBinary();
  if (!bin) {
    throw new BrowserError("ego lite is not installed. Install ego lite and load its ego-browser CLI.");
  }
  const actionMs = BROWSER.actionMs;
  const callMs = actionMs + 20_000;
  const taskId = opts.taskId;
  let handedOff = false;
  const space = `${SPACE_PREFIX}${taskId.slice(0, 18)}-${randomUUID()}`;
  let createdSpace = false;
  let active = FIRST_PAGE;

  const script = (body: string): string =>
    [
      `const log = (value) => console.log(${quote(MARK)} + JSON.stringify(value));`,
      `const task = await ${createdSpace ? "useTaskSpace" : "createTaskSpace"}(${quote(space)});`,
      `const page = task.page(${quote(active)});`,
      body,
    ].join("\n");

  const runOp = async (body: string, ms = callMs): Promise<Record<string, unknown>> => {
    const { result } = await runEgo(bin, script(body), ms);
    return result;
  };

  // Create the Space before the first action so a browser that cannot start fails at
  // session time with the person's browser setup, not in the middle of a task. A Space whose first
  // page the person closed gets a fresh page instead of failing every later action.
  const created = await runOp(
    [
      `let info = null;`,
      `try { info = await page.info(); } catch {}`,
      `let fresh = null;`,
      `if (!info) fresh = await task.newPage();`,
      `const ready = fresh ? await fresh.info() : info;`,
      `log({ spaceId: task.spaceId, page: fresh ? fresh.label : page.label, url: ready.url, title: ready.title });`,
    ].join("\n"),
  );
  createdSpace = true;
  active = String(created.page ?? active);

  return {
    async goto(url) {
      const target = await assertBrowserUrl(url, lookupHost);
      await runOp(
        [
          `await page.goto(${quote(target.href)}, { timeout: ${actionMs}, waitUntil: "domcontentloaded" });`,
          `const info = await page.info();`,
          `log({ url: info.url, title: info.title });`,
        ].join("\n"),
      );
      return { status: null };
    },
    async snapshot() {
      const result = await runOp(
        [
          `const frames = await page.evaluate(${quote(CAPTURE_ALL)});`,
          `const info = await page.info();`,
          `log({ url: info.url, title: info.title, frames });`,
        ].join("\n"),
      );
      return {
        url: String(result.url ?? ""),
        title: String(result.title ?? ""),
        frames: (result.frames as RawFrame[] | undefined) ?? [],
      } as RawSnapshot;
    },
    async click(ref: RefTarget) {
      await runOp(
        [
          `await page.click(${quote(refSelector(ref.index))}, { timeout: ${actionMs} });`,
          `await page.waitForTimeout(400);`,
          `log({ ok: true });`,
        ].join("\n"),
      );
    },
    async fill(ref: RefTarget, text: string) {
      await runOp(
        [
          `await page.fill(${quote(refSelector(ref.index))}, ${quote(text)}, { timeout: ${actionMs}, clearFirst: true });`,
          `log({ ok: true });`,
        ].join("\n"),
      );
    },
    async select(ref: RefTarget, value: string) {
      const selector = quote(refSelector(ref.index));
      await runOp(
        [
          `try { await page.selectOption(${selector}, ${quote(value)}, { timeout: ${actionMs} }); }`,
          `catch { await page.selectOption(${selector}, { label: ${quote(value)} }, { timeout: ${actionMs} }); }`,
          `log({ ok: true });`,
        ].join("\n"),
      );
    },
    async press(key: string, ref?: RefTarget) {
      if (ref) {
        await runOp(
          [
            `await page.press(${quote(refSelector(ref.index))}, ${quote(key)}, { timeout: ${actionMs} });`,
            `log({ ok: true });`,
          ].join("\n"),
        );
      } else {
        await runOp([`await page.keyboard.press(${quote(key)});`, `log({ ok: true });`].join("\n"));
      }
    },
    async back() {
      await runOp(
        [
          `await page.evaluate(() => history.back());`,
          `await page.waitForTimeout(600);`,
          `log({ ok: true });`,
        ].join("\n"),
      );
      return true;
    },
    async reload() {
      await runOp([`await page.reload({ timeout: ${actionMs}, waitUntil: "domcontentloaded" });`, `log({ ok: true });`].join("\n"));
    },
    async waitForText(wanted, timeoutMs) {
      try {
        const result = await runOp(
          [
            `try {`,
            `  await page.waitForSelector(${quote(`text=${wanted}`)}, { timeout: ${Math.max(1, timeoutMs)}, state: "visible" });`,
            `  log({ found: true });`,
            `} catch {`,
            `  const seen = await page.evaluate((needle) => (document.body?.innerText ?? "").includes(needle), ${quote(wanted)}).catch(() => false);`,
            `  log({ found: seen === true });`,
            `}`,
          ].join("\n"),
          Math.max(callMs, timeoutMs + 15_000),
        );
        return result.found === true;
      } catch {
        return false;
      }
    },
    async screenshot(path, fullPage) {
      const result = await runOp(
        [
          `await page.screenshot({ path: ${quote(path)}, fullPage: ${fullPage ? "true" : "false"} });`,
          `const info = await page.info();`,
          `log({ width: info.w, height: info.h });`,
        ].join("\n"),
      );
      return { width: Number(result.width ?? 0), height: Number(result.height ?? 0) };
    },
    async status(): Promise<RawStatus> {
      const result = await runOp(
        [
          `const pages = await task.pages();`,
          `const listed = [];`,
          `for (let i = 0; i < pages.length; i++) {`,
          `  const item = pages[i];`,
          `  listed.push({ index: i, url: await item.url(), title: await item.title(), active: item.label === ${quote(active)} });`,
          `}`,
          `const info = await page.info();`,
          `log({ url: info.url, title: info.title, pages: listed });`,
        ].join("\n"),
      );
      return {
        url: String(result.url ?? ""),
        title: String(result.title ?? ""),
        pages: (result.pages as RawStatus["pages"] | undefined) ?? [],
      };
    },
    async switchTo(index: number) {
      const result = await runOp(
        [
          `const pages = await task.pages();`,
          `const target = pages[${Math.floor(index)}];`,
          `if (!target) throw new Error("no page ${Math.floor(index)}; status lists the open pages");`,
          `await target.cdp("Page.bringToFront").catch(() => {});`,
          `log({ label: target.label });`,
        ].join("\n"),
      );
      active = String(result.label ?? active);
    },
    async handOff() {
      await runEgo(bin, `const task = await useTaskSpace(${quote(space)}); await task.handOff(); console.log("VICRESULT {}");`, callMs, true);
      handedOff = true;
    },
    async resume() {
      if (!handedOff) return;
      await runEgo(bin, `await takeOverTaskSpace(${quote(space)}); console.log("VICRESULT {}");`, callMs, true);
      handedOff = false;
    },
    async close() {
      if (handedOff) return;
      // A Space the person already closed is not an error; the session is gone either way.
      await runEgo(bin, `const task = await useTaskSpace(${quote(space)}); await task.finish({ keep: [] }); console.log("VICRESULT {}");`, callMs, true).catch(() => {});
    },
  };
}

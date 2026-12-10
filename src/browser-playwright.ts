import { existsSync } from "node:fs";
import type { BrowserContext, Frame, Page } from "playwright-core";
import { assertBrowserUrl, browserRequestAllowed, BrowserError } from "./browser-url";
import type { Driver, RawElement, RawFrame, RawSnapshot, RawStatus, RefTarget } from "./browser";
import { BROWSER } from "./config";

/**
 * The Playwright adapter. Playwright is imported lazily so the daemon and its tests never load a
 * browser engine unless a task actually asks for one. `playwright-core` ships no browser: we use an
 * installed Chrome, Chromium or Edge, or an executable named by VICBOT_BROWSER_EXECUTABLE.
 */

interface Captured {
  text: string;
  elements: RawElement[];
  truncated: boolean;
}

/**
 * Runs inside the page. It marks interactive elements with `data-vicbot-ref`, which is what makes a
 * ref usable by the next action; the daemon renumbers them across frames. Values of password fields
 * are deliberately never read.
 */
function capture(): Captured {
  const SELECTOR = [
    "a[href]",
    "button",
    "input",
    "select",
    "textarea",
    "summary",
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
  ].join(",");
  const clean = (value: string | null | undefined, max = 120): string => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const labelOf = (el: Element): string => {
    const isChoice = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio");
    const ownLabel = (): string => {
      if (el.id) {
        const labelled = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (labelled) return clean(labelled.textContent);
      }
      const wrapped = el.closest("label");
      if (wrapped) return clean(wrapped.textContent);
      if (isChoice) {
        const next = el.nextElementSibling;
        if (next) {
          const t = clean(next.textContent);
          if (t) return t;
        }
        const parent = el.parentElement;
        if (parent) {
          const t = clean(parent.textContent);
          if (t && t.length <= 100) return t;
        }
      }
      return "";
    };
    const aria = clean(el.getAttribute("aria-label"));
    const by = el.getAttribute("aria-labelledby");
    const byText = by
      ? clean(
          by
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" "),
        )
      : "";
    if (isChoice) {
      // On survey/DUA platforms like REDCap, aria-labelledby often points to the shared question header
      // while the actual option text ("First application", "Renewal") lives in <label> or next sibling.
      // Put the option label first so truncation never hides which checkbox/radio is which.
      const choiceText = ownLabel();
      if (choiceText && byText && !byText.toLowerCase().includes(choiceText.toLowerCase())) {
        return clean(`${choiceText} — ${byText}`);
      }
      if (choiceText) return choiceText;
      if (aria) return aria;
      if (byText) return byText;
      return clean(el.getAttribute("value") || el.getAttribute("name") || "");
    }
    if (aria) return aria;
    if (byText) return byText;
    const explicit = ownLabel();
    if (explicit) return explicit;
    const own = clean((el as HTMLElement).innerText || el.textContent);
    if (own) return own;
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "");
  };
  const visible = (el: Element): boolean => {
    if (el.closest("[hidden]")) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05;
  };
  const PAYMENT = /(^|\s)cc-(number|name|csc|exp|exp-month|exp-year|type)(\s|$)|card ?number|cc[-_ ]?(num|number|no)\b|cvc\b|cvv\b|security code|expiry|expiration|billing zip/i;
  // The daemon never reads an input's value; it only records whether the field is filled. A password
  // or payment field is marked so the action layer can refuse to type into it.
  const sensitiveOf = (el: HTMLElement, input: HTMLInputElement | null): RawElement["sensitive"] => {
    if (input?.type === "password") return "password";
    const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
    const hint = `${el.getAttribute("name") ?? ""} ${el.id} ${el.getAttribute("placeholder") ?? ""}`;
    return PAYMENT.test(autocomplete) || PAYMENT.test(hint) ? "payment" : null;
  };
  const found = Array.from(document.querySelectorAll(SELECTOR)).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && visible(el) && !(el instanceof HTMLInputElement && el.type === "hidden"),
  );
  // Prioritize form controls and buttons over navigation links when a portal page has >120 controls
  // so submit buttons and required inputs at the bottom of long DUA/registration forms are never cut off.
  const isFormControl = (el: HTMLElement): boolean => {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button") return true;
    const role = el.getAttribute("role");
    return role === "button" || role === "checkbox" || role === "radio" || role === "switch";
  };
  let kept = found;
  if (found.length > 120) {
    const controls = found.filter(isFormControl);
    const others = found.filter((el) => !isFormControl(el));
    const budget = Math.max(0, 120 - controls.length);
    const picked = new Set<HTMLElement>([...controls.slice(0, 120), ...others.slice(0, budget)]);
    kept = found.filter((el) => picked.has(el));
  }
  kept.forEach((el, index) => el.setAttribute("data-vicbot-ref", `e${index}`));
  const elements: RawElement[] = kept.map((el, index) => {
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? el : null;
    const input = el instanceof HTMLInputElement ? el : null;
    const isChoice = input !== null && (input.type === "checkbox" || input.type === "radio");
    const select = el instanceof HTMLSelectElement ? el : null;
    const selectOptions = select
      ? Array.from(select.options)
          .map((o) => clean(o.textContent || o.label || o.value, 48))
          .filter(Boolean)
      : undefined;
    const selectedOption = select && select.selectedIndex >= 0 ? clean(select.options[select.selectedIndex]?.textContent || select.value, 60) || null : null;
    return {
      index,
      tag: el.tagName.toLowerCase(),
      type: field ? (el.getAttribute("type") || el.tagName.toLowerCase()) : null,
      label: labelOf(el),
      text: clean(el.innerText || el.textContent, 160),
      href: el instanceof HTMLAnchorElement ? el.getAttribute("href") : null,
      placeholder: field ? el.getAttribute("placeholder") : null,
      filled: field && !isChoice ? field.value.length > 0 : false,
      sensitive: sensitiveOf(el, input),
      disabled: (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true",
      checked: isChoice ? input.checked : null,
      required: field ? field.required || el.getAttribute("aria-required") === "true" : false,
      ...(select ? { selected: selectedOption, options: selectOptions?.slice(0, 12), optionCount: select.options.length } : {}),
    };
  });
  const bodyText = (document.body?.innerText || document.documentElement?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return { text: bodyText.slice(0, 40_000), elements, truncated: found.length > elements.length };
}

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

async function launch(profileDir: string, headful: boolean): Promise<BrowserContext> {
  const { chromium } = await import("playwright-core");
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
          data = (await frame.evaluate(capture)) as Captured;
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

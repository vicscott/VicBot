#!/usr/bin/env bun
/**
 * Click-through audit of the web shell's controls.
 *
 *   bun scripts/button-audit.mjs
 *
 * Starts a throwaway loopback daemon with the null harness, pairs a browser the same way a person
 * would, seeds real rows through the HTTP API, then clicks the static and dynamic buttons and
 * checks an observable effect for each. It records page errors, console errors and failed requests.
 *
 * This is deliberately outside `bun test`: it needs system Chrome. It uses a fresh temporary home
 * and a loopback port. It never touches an existing daemon.
 */
import { chromium } from "playwright-core";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PREFIX = "vicbot-button-audit-";

let child = null;
let browser = null;
let context = null;
let home = null;
let homeIdentity = null;
const daemonLog = [];
const results = [];
const pageErrors = [];
const consoleErrors = [];
const httpFailures = [];

function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port;
  probe.stop(true);
  return port;
}

function checkedRemove(path, identity) {
  if (!path) return false;
  try {
    const base = realpathSync(tmpdir());
    const target = resolve(path);
    const stat = lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (!identity || stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
    const real = realpathSync(target);
    if (!real.startsWith(`${base}${sep}`) || !basename(real).startsWith(PREFIX)) return false;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
    rmSync(real, { recursive: true, force: false });
    return true;
  } catch (err) {
    console.error(`could not remove ${path}: ${err.message}`);
    return false;
  }
}

function drain(stream, name) {
  if (!stream) return;
  (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const line of decoder.decode(value).split("\n")) {
          if (!line.trim()) continue;
          daemonLog.push(`${name}: ${line}`);
          if (daemonLog.length > 200) daemonLog.shift();
        }
      }
    } catch {}
  })();
}

async function stopChild() {
  if (!child) return;
  if (child.exitCode === null) child.kill("SIGTERM");
  const stopped = await Promise.race([child.exited.then(() => true), Bun.sleep(8_000).then(() => false)]);
  if (!stopped && child.exitCode === null) child.kill("SIGKILL");
  if (child.exitCode === null) await Promise.race([child.exited, Bun.sleep(3_000)]);
}

async function health(port, ms = 20_000) {
  const end = Date.now() + ms;
  let last = "no answer";
  while (Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return await res.json();
      last = `status ${res.status}`;
    } catch (err) {
      last = err.message;
    }
    await Bun.sleep(80);
  }
  throw new Error(`daemon on ${port} did not become healthy: ${last}`);
}

async function api(base, path, { method = "GET", body, token, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (token) h.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers: h, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let value = text;
  try {
    value = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status} ${text}`);
  return value;
}

function pairingCode(dataDir) {
  const result = Bun.spawnSync(
    [process.execPath, "-e", 'import { createPairCode } from "./src/auth.ts"; console.log(createPairCode("full").code);'],
    { cwd: ROOT, env: { ...process.env, VICBOT_HOME: dataDir, VICBOT_LOCAL_TRUST: "0" }, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) throw new Error(`could not create a pairing code: ${result.stderr.toString() || result.stdout.toString()}`);
  const code = result.stdout.toString().trim().split("\n").pop()?.trim() ?? "";
  if (!/^[A-Z2-9]{8}$/.test(code)) throw new Error(`unexpected pairing code output: ${JSON.stringify(code)}`);
  return code;
}

async function waitFor(fn, label, ms = 15_000, every = 80) {
  const end = Date.now() + ms;
  let last = "no answer";
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
      last = "condition was false";
    } catch (err) {
      last = err.message;
    }
    await Bun.sleep(every);
  }
  throw new Error(`timed out waiting for ${label}: ${last}`);
}

// ── page helpers ─────────────────────────────────────────────────────────

const page = () => context.pages()[0];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function check(name, fn) {
  if (process.env.AUDIT_ONLY && !new RegExp(process.env.AUDIT_ONLY).test(name)) {
    results.push({ name, ok: true, skipped: true });
    return;
  }
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`ok   ${name}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - started, error: err.message });
    console.log(`FAIL ${name} :: ${err.message}`);
    try {
      await page().evaluate(() => {
        for (const d of document.querySelectorAll("dialog[open]")) d.close();
      });
    } catch {}
  }
}

const p = () => page();

async function dialogOpen(id) {
  return p().evaluate((x) => document.getElementById(x)?.open === true, id);
}

async function waitDialog(id, open = true, timeout = 6_000) {
  await p().waitForFunction(
    ({ id, open }) => document.getElementById(id)?.open === open,
    { id, open },
    { timeout },
  );
}

async function closeDialog(id) {
  await p().evaluate((x) => {
    const d = document.getElementById(x);
    if (d?.open) d.close();
  }, id);
}

async function openSettings() {
  await p().locator("#settings-btn").click();
  await waitDialog("settings");
}

async function setInterfaceMode(mode) {
  await openSettings();
  await p().locator("#appearance-btn").click();
  await waitDialog("appearance");
  await p().locator(`#mode-seg button[data-mode="${mode}"]`).click();
  await p().waitForFunction((value) => document.documentElement.dataset.devMode === (value === "dev" ? "1" : "0"), mode);
  await p().locator("#appearance-close").click();
  await waitDialog("appearance", false);
}

async function bodyText() {
  return p().locator("body").innerText();
}

async function waitText(selector, regex, timeout = 8_000) {
  await p().waitForFunction(
    ({ selector, source }) => new RegExp(source).test(document.querySelector(selector)?.textContent ?? ""),
    { selector, source: regex.source },
    { timeout },
  );
}

async function clickButton(text, root = "body") {
  const b = p().locator(`${root} button`, { hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }).first();
  await b.click();
}

async function expectDownload(action, pattern, timeout = 6_000) {
  const [download] = await Promise.all([p().waitForEvent("download", { timeout }), action()]);
  const name = download.suggestedFilename();
  if (pattern && !pattern.test(name)) throw new Error(`unexpected download name ${name}`);
  await download.delete().catch(() => {});
  return name;
}

async function openLongDetail() {
  const pg = p();
  await pg.locator("#task-list li", { hasText: "audit long answer" }).first().click();
  await pg.waitForFunction(() => /audit long answer/.test(document.getElementById("head-title")?.textContent ?? ""));
  if (!(await pg.locator("#detail").isVisible().catch(() => false))) await pg.locator("#head-details").click();
  await pg.locator("#detail").waitFor({ state: "visible", timeout: 10_000 });
}

async function threadErrors() {
  return p().locator("#thread .error").allInnerTexts();
}

async function noNewThreadError(before) {
  const now = await threadErrors();
  const added = now.slice(before);
  assert(added.length === 0, `the action reported an error: ${added.join(" | ")}`);
}

async function errorCount() {
  return (await threadErrors()).length;
}

// ── seeding ──────────────────────────────────────────────────────────────

async function seed(base, token) {
  // Pin route and effort so intake runs the harness instead of stopping at the route card.
  const say = (text) => api(base, "/v1/events", { method: "POST", token, body: { type: "say", text, route: "explore", effort: "quick" } });
  await say("audit long answer #null:long");
  await waitFor(async () => (await api(base, "/v1/tasks", { token })).some((t) => t.title.includes("audit long answer") && t.status === "done"), "the long answer task");
  await say("audit cite answer #null:cite");
  await waitFor(async () => (await api(base, "/v1/tasks", { token })).some((t) => t.title.includes("audit cite answer") && t.status === "done"), "the cited answer task");
  await say("audit human ask #null:human");
  await waitFor(async () => (await api(base, "/v1/cards?open=1", { token })).some((c) => String(c.body).includes("Pick A or B")), "the human card");

  await api(base, "/v1/events", { method: "POST", token, body: { type: "decision-add", title: "Audit decision alpha", detail: "first audit decision", options: ["Yes", "No"] } });
  await api(base, "/v1/events", { method: "POST", token, body: { type: "decision-add", title: "Audit decision beta", detail: "second audit decision", options: [] } });
  await api(base, "/v1/events", { method: "POST", token, body: { type: "decision-add", title: "Audit decision gamma", detail: "third audit decision", options: ["One"] } });

  await api(base, "/v1/library", {
    method: "POST",
    token,
    body: {
      url: "https://example.com/audit-paper",
      title: "Audit paper",
      note: "why this audit paper was saved",
      tags: ["audit"],
      authors: ["A. Tester"],
      year: 2024,
      venue: "Audit Journal",
    },
  });
  await api(base, "/v1/watches", { method: "POST", token, body: { goal: "audit watch question", cadence: "daily", at: "23:59" } });
  const code = await api(base, "/v1/devices/code", { method: "POST", token, body: { scope: "standard" } });
  await api(base, "/v1/devices/pair", { method: "POST", body: { code: code.code, name: "audit phone" } });

  const unclaimed = await api(base, "/v1/attachments", {
    method: "POST",
    token,
    headers: { "x-vicbot-name": "audit-unclaimed.txt", "content-type": "text/plain; charset=utf-8" },
    raw: "an unclaimed audit file\n",
  });
  const humanCard = (await api(base, "/v1/cards?open=1", { token })).find((c) => String(c.body).includes("Pick A or B"));
  const longTask = (await api(base, "/v1/tasks", { token })).find((t) => t.title.includes("audit long answer"));
  return { humanCard, longTask, unclaimed: unclaimed.attachment };
}

// ── checks ───────────────────────────────────────────────────────────────

async function runChecks(base, token, seeded) {
  const page = p();

  // Pairing happened before these checks; record it explicitly.
  results.push({ name: "auth banner + Pair button + Pair dialog submit", ok: true, ms: 0 });
  console.log("ok   auth banner + Pair button + Pair dialog submit");

  await check("sidebar filters All / Active / Done", async () => {
    await page.locator('#filters button[data-filter="done"]').click();
    await page.waitForFunction(() => document.querySelectorAll("#task-list li.sel").length >= 0);
    const doneText = await page.locator("#task-list").innerText();
    assert(/audit long answer/.test(doneText), `Done filter did not show the finished task: ${doneText}`);
    assert(!/audit human ask/.test(doneText), "Done filter still shows the waiting-input task");
    await page.locator('#filters button[data-filter="active"]').click();
    const activeText = await page.locator("#task-list").innerText();
    assert(/audit human ask/.test(activeText), `Active filter did not show the waiting-input task: ${activeText}`);
    await page.locator('#filters button[data-filter="all"]').click();
    const allText = await page.locator("#task-list").innerText();
    assert(/audit long answer/.test(allText) && /audit human ask/.test(allText), "All filter did not restore both tasks");
  });

  await check("Status button opens system health, Refresh, Close", async () => {
    await openSettings();
    await page.locator("#status-btn").click();
    await waitDialog("system");
    await waitText("#system-body", /Storage/, 10_000);
    const text = await page.locator("#system-body").innerText();
    assert(/records/i.test(text) && /harness/i.test(text) && /spend today/i.test(text), `system view is incomplete: ${text}`);
    assert(/recent events/i.test(text), "full-scope system view has no recent-events section");
    await page.locator("#system-refresh").click();
    await waitText("#system-body", /Storage/, 10_000);
    await page.locator("#system-close").click();
    await waitDialog("system", false);
  });

  await check("About you opens, saves, closes", async () => {
    await openSettings();
    await page.locator("#profile-btn").click();
    await waitDialog("profile");
    await page.locator("#profile-text").fill("Audit profile text.");
    await page.locator("#profile-save").click();
    await waitText("#profile-msg", /Saved/);
    await waitFor(async () => (await api(base, "/v1/profile", { token })).text.includes("Audit profile text."), "the profile write");
    await page.locator('#profile button[value="close"]').click();
    await waitDialog("profile", false);
  });

  await check("Devices opens, New pairing code, Revoke, Close", async () => {
    await openSettings();
    await page.locator("#devices-btn").click();
    await waitDialog("devices");
    await page.locator("#new-code").click();
    await waitText("#code-out", /^[A-Z2-9]{8} \(until /);
    await waitDialog("devices");
    const before = await page.locator("#device-list").innerText();
    assert(/audit phone/.test(before), `paired device is missing from the list: ${before}`);
    await page.locator("#device-list button", { hasText: "Revoke" }).first().click();
    await page.waitForFunction(() => /revoked/.test(document.querySelector("#device-list")?.textContent ?? ""));
    await page.locator('#devices button[value="close"]').click();
    await waitDialog("devices", false);
  });

  await check("Appearance theme, language, mode, Reset, Close", async () => {
    await openSettings();
    await page.locator("#appearance-btn").click();
    await waitDialog("appearance");
    await page.locator('#theme-seg button[data-theme="dark"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    await openSettings();
    await page.locator("#appearance-btn").click();
    await waitDialog("appearance");
    await page.locator('#theme-seg button[data-theme="light"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await page.locator('#lang-seg button[data-lang="zh"]').click();
    await page.waitForFunction(() => document.querySelector("#appearance h3")?.textContent === "外观和语言");
    await page.waitForFunction(() => !!document.querySelector("#brand-home .logo") && document.querySelector("#brand-home .name")?.textContent === "VicBot");
    await page.locator('#lang-seg button[data-lang="en"]').click();
    await page.locator('#mode-seg button[data-mode="dev"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.devMode === "1");
    await page.locator('#mode-seg button[data-mode="simple"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.devMode === "0");
    await page.locator("#appearance-reset").click();
    await page.waitForFunction(() => !document.documentElement.dataset.theme);
    await page.locator("#appearance-close").click();
    await waitDialog("appearance", false);
  });

  await check("Search button, query, result opens the conversation, Close", async () => {
    await page.locator("#search-btn").click();
    await waitDialog("search");
    await page.locator("#search-q").fill("audit long");
    await page.locator("#search-q").press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("#search-results button").length > 0 ||
      /message|conversation/i.test(document.querySelector("#search-msg")?.textContent ?? ""));
    const hits = await page.locator("#search-results button").count();
    assert(hits > 0, `search returned no clickable result: ${await page.locator("#search-msg").innerText()}`);
    await page.locator("#search-results button").first().click();
    await waitDialog("search", false);
    await page.waitForFunction(() => /audit (long|human|cite)/.test(document.getElementById("head-title")?.textContent ?? "") || /In #/.test(document.getElementById("target")?.textContent ?? ""));
    await page.locator("#search-btn").click();
    await waitDialog("search");
    await page.locator("#search-close").click();
    await waitDialog("search", false);
  });

  await check("Conversation message Quote action, partial selection, quote clear", async () => {
    await page.locator("#task-list li", { hasText: "audit long answer" }).first().click();
    await page.waitForFunction(() => /audit long answer/.test(document.getElementById("head-title")?.textContent ?? ""));
    const quote = page.locator("#thread li button", { hasText: "Quote" }).first();
    await page.locator("#thread li", { hasText: "Quote" }).first().hover();
    await quote.click();
    await page.locator("#quote").waitFor({ state: "visible" });
    assert((await page.locator("#quote-text").innerText()).trim().length > 0, "quote chip is empty");
    await page.locator("#quote-clear").click();
    await page.locator("#quote").waitFor({ state: "hidden" });

    const wrap = page.locator("#thread li.person-wrap").first();
    if (await wrap.count()) {
      const text = wrap.locator(".p-text").first();
      const full = (await text.innerText()).trim();
      if (full.length > 12) {
        await text.evaluate((el) => {
          const node = el.firstChild;
          if (!node) return;
          const range = document.createRange();
          range.setStart(node, 0);
          range.setEnd(node, 6);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        });
        await wrap.hover();
        await wrap.locator("button", { hasText: "Quote" }).click();
        const quoted = (await page.locator("#quote-text").innerText()).trim();
        assert(quoted.length <= 12, `partial selection quoted the whole message: ${JSON.stringify(quoted)}`);
        assert(full.includes(quoted), `partial selection is not from the message: ${JSON.stringify(quoted)}`);
        await page.locator("#quote-clear").click();
        await page.locator("#quote").waitFor({ state: "hidden" });
      }
    }
  });

  await check("Digest Show full answer / Show summary toggle", async () => {
    await page.locator("#task-list li", { hasText: "audit long answer" }).first().click();
    await page.waitForFunction(() => /audit long answer/.test(document.getElementById("head-title")?.textContent ?? ""));
    const toggle = page.locator("#thread button", { hasText: /Show full answer/ }).first();
    await toggle.click();
    await page.waitForFunction(() => /Show (summary|less)/.test(document.querySelector("#thread .r-more")?.textContent ?? ""));
    await page.locator("#thread button", { hasText: /Show (summary|less)/ }).first().click();
    await page.waitForFunction(() => /Show full answer/.test(document.querySelector("#thread .r-more")?.textContent ?? ""));
  });

  await check("Home dashboard recent conversation opens its conversation", async () => {
    await page.locator("#nav-list li.home").click();
    await page.waitForFunction(() => document.getElementById("head-title")?.textContent === "Home");
    const row = page.locator("#thread .home-task-row", { hasText: "audit long answer" }).first();
    await row.click();
    await page.waitForFunction(() => /audit long answer/.test(document.getElementById("head-title")?.textContent ?? ""));
  });

  await check("Task row opens a conversation; Details shows the task panel", async () => {
    await page.locator("#task-list li", { hasText: "audit long answer" }).first().click();
    await page.waitForFunction(() => /audit long answer/.test(document.getElementById("head-title")?.textContent ?? ""));
    await page.locator("#head-details").click();
    await page.locator("#detail").waitFor({ state: "visible" });
    await waitText("#d-title", /audit long answer/);
  });

  await check("Detail Close button", async () => {
    await openLongDetail();
    await page.locator("#d-close").click();
    await page.locator("#detail").waitFor({ state: "hidden" });
  });

  await check("Detail Message this task", async () => {
    await setInterfaceMode("dev");
    await openLongDetail();
    await page.locator("#d-message").click();
    await page.waitForFunction(() => document.getElementById("composer")?.classList.contains("to-task"));
    assert(/Follow up here/.test(await page.locator("#input").getAttribute("placeholder") ?? ""), "composer did not switch to follow-up mode");
    await openLongDetail();
  });

  await check("Detail Grant more trust", async () => {
    const taskId = seeded.longTask.id;
    const before = await api(base, `/v1/tasks/${taskId}`, { token });
    assert(before.task.trust === "read", `unexpected starting trust ${before.task.trust}`);
    await page.locator("#d-trust").click();
    await waitFor(async () => (await api(base, `/v1/tasks/${taskId}`, { token })).task.trust === "workspace", "trust to rise");
  });

  await check("Detail Browser toggle", async () => {
    const taskId = seeded.longTask.id;
    const before = await api(base, `/v1/tasks/${taskId}`, { token });
    await page.locator("#d-browser").click();
    await waitFor(async () => (await api(base, `/v1/tasks/${taskId}`, { token })).task.meta.browser !== before.task.meta.browser, "browser flag to change");
    await page.locator("#d-browser").click();
  });

  await check("Detail tabs Discussion / Board / raw tabs / Raw log", async () => {
    await openLongDetail();
    await page.locator('#tabs button[data-tab="board"]').click();
    await waitText("#pane", /Goal/);
    const board = await page.locator("#pane").innerText();
    assert(/sources/i.test(board), `board has no sources section: ${board.slice(0, 400)}`);
    const queue = page.locator("#pane button", { hasText: "Open decision queue" });
    if (await queue.count()) {
      await queue.click();
      await waitDialog("decisions");
      await page.locator("#decisions-close").click();
      await waitDialog("decisions", false);
    }
    await page.locator("#raw-toggle").click();
    for (const tab of ["timeline", "runs", "checks", "contract", "notes"]) {
      await page.locator(`#tabs button[data-tab="${tab}"]`).click();
      await page.waitForFunction((name) => document.querySelector(`#tabs button[data-tab="${name}"]`)?.classList.contains("on"), tab);
    }
    await page.locator("#raw-toggle").click();
    await page.waitForFunction(() => document.getElementById("raw-toggle")?.textContent === "Raw log");
    await page.locator('#tabs button[data-tab="discussion"]').click();
    await waitText("#pane", /run record|Nobody has said/);
  });

  await check("Board Export .md / .json / Reading copy", async () => {
    await openLongDetail();
    await page.locator('#tabs button[data-tab="board"]').click();
    await waitText("#pane", /Sources/);
    for (const [label, pattern] of [
      ["Export .md", /\.md$/],
      ["Export .json", /\.json$/],
      ["Reading copy", /\.html$/],
    ]) {
      await expectDownload(() => page.locator("#pane button", { hasText: new RegExp(`^${label.replace(".", "\\.")}$`) }).click(), pattern);
    }
  });

  await check("Detail Stop cancels a waiting task", async () => {
    const before = await errorCount();
    await api(base, "/v1/events", { method: "POST", token, body: { type: "say", text: "audit cancel target #null:human", route: "explore", effort: "quick" } });
    const stopTask = await waitFor(async () => {
      const tasks = await api(base, "/v1/tasks", { token });
      return tasks.find((t) => t.title.includes("audit cancel target") && t.status === "waiting_input");
    }, "the cancel target task", 20_000, 50);
    await page.locator("#task-list li", { hasText: "audit cancel target" }).first().click();
    await page.locator("#head-details").click();
    await page.locator("#detail").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("#d-stop").click();
    await waitFor(async () => (await api(base, `/v1/tasks/${stopTask.id}`, { token })).task.status === "cancelled", "the task to be cancelled", 10_000);
    await noNewThreadError(before);
    await page.locator("#d-close").click();
  });

  await check("Card answer from the conversation", async () => {
    await page.locator("#task-list li", { hasText: "audit human ask" }).first().click();
    await page.waitForFunction(() => /audit human ask/.test(document.getElementById("head-title")?.textContent ?? ""));
    const card = page.locator(`#thread [data-card-row="${seeded.humanCard.id}"]`);
    await card.waitFor({ state: "visible" });
    await card.locator("input").fill("Audit answer from the card.");
    await card.locator("button", { hasText: "Answer" }).click();
    await waitFor(async () => (await api(base, "/v1/cards?open=1", { token })).every((c) => c.id !== seeded.humanCard.id), "the card to be answered");
  });

  await check("Decisions: star, reorder, add, answer, open, decide, dismiss, close", async () => {
    await api(base, "/v1/events", { method: "POST", token, body: { type: "say", text: "audit human two #null:human", route: "explore", effort: "quick" } });
    await waitFor(async () => (await api(base, "/v1/cards?open=1", { token })).some((c) => c.id !== seeded.humanCard.id && String(c.body).includes("Pick A or B")), "the second human card");
    await page.locator("#decisions-btn").click();
    await waitDialog("decisions");
    await page.waitForFunction(() => document.querySelectorAll("#decisions-list .dq-item").length >= 3);
    const openItem = page.locator("#decisions-list .dq-item", { hasText: "needs your answer" }).first();
    if (await openItem.count()) {
      await openItem.locator("button", { hasText: "Open" }).click();
      await waitDialog("decisions", false);
      await page.locator("#detail").waitFor({ state: "visible", timeout: 8_000 });
      await page.locator("#decisions-btn").click();
      await waitDialog("decisions");
    }
    const firstTitle = await page.locator("#decisions-list .dq-title").first().innerText();
    await page.locator("#decisions-list .dq-star").first().click();
    await page.waitForFunction(() => document.querySelector("#decisions-list .dq-item")?.classList.contains("important"));
    const afterStar = await page.locator("#decisions-list .dq-title").first().innerText();
    assert(afterStar === firstTitle, "starring changed the title at the top unexpectedly");

    const down = page.locator('#decisions-list button[aria-label^="Move"][aria-label$="down"]:not([disabled])').first();
    if (await down.count()) {
      await down.click();
      await page.waitForTimeout(300);
    }

    await page.locator("#decision-title").fill("Audit decision delta");
    await page.locator("#decision-detail").fill("added from the audit");
    await page.locator("#decision-options").fill("Alpha, Beta");
    await page.locator("#decision-add").click();
    await page.waitForFunction(() => /Audit decision delta/.test(document.querySelector("#decisions-list")?.textContent ?? ""), null, { timeout: 10_000 });

    const cardItem = page.locator("#decisions-list .dq-item", { hasText: "needs your answer" }).first();
    if (await cardItem.count()) {
      await cardItem.locator(".dq-answer input").fill("Audit queue answer.");
      await cardItem.locator(".dq-answer button", { hasText: "Answer" }).click();
      await page.waitForTimeout(400);
    }

    const manual = page.locator("#decisions-list .dq-item", { hasText: "Audit decision beta" }).first();
    await manual.locator(".dq-answer input").fill("Beta decided.");
    await manual.locator(".dq-answer button", { hasText: "Record decision" }).click();
    await page.waitForTimeout(400);

    const dismissible = page.locator("#decisions-list .dq-item", { hasText: "Audit decision gamma" }).first();
    await dismissible.locator("button", { hasText: "Dismiss" }).click();
    await page.waitForTimeout(400);
    await page.waitForFunction(() => /Recently closed by you/.test(document.querySelector("#decisions-body")?.textContent ?? ""));

    await page.locator("#decisions-close").click();
    await waitDialog("decisions", false);
  });

  await check("Watches: add, pause, resume, delete, Close", async () => {
    await openSettings();
    await page.locator("#watches-btn").click();
    await waitDialog("watches");
    await waitText("#watch-list", /audit watch question/);
    await page.locator("#watch-at").focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    assert(await dialogOpen("watches"), "Enter in the watch form closed the dialog");
    await page.locator("#watch-goal").fill("audit watch added from the dialog");
    await page.locator("#watch-cadence").selectOption("daily");
    await page.locator("#watch-at").fill("23:58");
    await page.locator("#watch-add").click();
    await waitText("#watch-list", /audit watch added from the dialog/);
    const row = page.locator("#watch-list li", { hasText: "audit watch added from the dialog" }).first();
    await row.locator("button", { hasText: "Pause" }).click();
    await page.waitForFunction(() => /paused/.test(document.querySelector("#watch-list")?.textContent ?? ""));
    const pausedRow = page.locator("#watch-list li", { hasText: "audit watch added from the dialog" }).first();
    await pausedRow.locator("button", { hasText: "Resume" }).click();
    await page.waitForFunction(() => /next /.test(document.querySelector("#watch-list")?.textContent ?? ""));
    const liveRow = page.locator("#watch-list li", { hasText: "audit watch added from the dialog" }).first();
    await liveRow.locator("button", { hasText: "Delete" }).click();
    await page.waitForFunction(() => !/audit watch added from the dialog/.test(document.querySelector("#watch-list")?.textContent ?? ""));
    await page.locator("#watch-close").click();
    await waitDialog("watches", false);
  });

  await check("Market: search, tag, discipline, install, disable, enable, remove, Close", async () => {
    await openSettings();
    await page.locator("#market-btn").click();
    await waitDialog("market");
    await page.waitForFunction(() => document.querySelectorAll("#market-list .market-item").length > 0, null, { timeout: 10_000 });
    await page.locator("#market-q").fill("bio");
    await page.locator("#market-search").click();
    await page.waitForFunction(() => /biostatistics|brain-mri/.test(document.querySelector("#market-list")?.textContent ?? ""));
    const tag = page.locator("#market-list .market-tags button").first();
    if (await tag.count()) {
      const tagText = await tag.innerText();
      await tag.click();
      await page.waitForFunction((t) => document.getElementById("market-q")?.value === t, tagText);
    }
    const chip = page.locator("#market-disciplines button").first();
    if (await chip.count()) await chip.click();
    await page.locator("#market-q").fill("");
    await page.locator("#market-search").click();
    const item = page.locator("#market-list .market-item", { hasText: "Biostatistics" }).first();
    await item.waitFor({ state: "visible", timeout: 10_000 });
    await item.locator("button", { hasText: "Install" }).click();
    await page.waitForFunction(() => /Biostatistics[\s\S]*enabled/.test(document.querySelector("#market-list")?.textContent ?? ""), null, { timeout: 10_000 });
    const installed = page.locator("#market-list .market-item", { hasText: "Biostatistics" }).first();
    await installed.locator("button", { hasText: "Disable" }).click();
    await page.waitForFunction(() => /Biostatistics[\s\S]*disabled/.test(document.querySelector("#market-list")?.textContent ?? ""));
    const disabled = page.locator("#market-list .market-item", { hasText: "Biostatistics" }).first();
    await disabled.locator("button", { hasText: "Enable" }).click();
    await page.waitForFunction(() => /Biostatistics[\s\S]*enabled/.test(document.querySelector("#market-list")?.textContent ?? ""));
    const enabled = page.locator("#market-list .market-item", { hasText: "Biostatistics" }).first();
    await enabled.locator("button", { hasText: "Remove" }).click();
    await page.waitForFunction(() => /Biostatistics[\s\S]*not installed/.test(document.querySelector("#market-list")?.textContent ?? ""));
    await page.locator('#market button[value="close"]').click();
    await waitDialog("market", false);
  });

  await check("Library: URL find, save candidate, tag filter, edit, save, check, exports, remove, Close", async () => {
    await page.locator("#library-btn").click();
    await waitDialog("library");
    await waitText("#library-list", /Audit paper/);
    await page.locator("#library-q").fill("https://example.com/audit-paper-two");
    await page.locator("#library-search").click();
    await page.waitForFunction(() => /Direct link/.test(document.querySelector("#library-candidates")?.textContent ?? ""), null, { timeout: 12_000 });
    await page.locator("#library-candidates button", { hasText: "Save to library" }).first().click();
    await waitText("#library-msg", /Saved|Already saved/);
    await page.locator("#library-q").fill("");
    await page.waitForTimeout(500);
    await page.locator("#library-tags button", { hasText: "#audit" }).first().click();
    await page.waitForFunction(() => /#audit ✕/.test(document.querySelector("#library-tags")?.textContent ?? ""));
    await page.locator("#library-tags button", { hasText: "#audit ✕" }).click();
    await page.waitForFunction(() => !/#audit ✕/.test(document.querySelector("#library-tags")?.textContent ?? ""));

    const row = page.locator("#library-list .lib-item", { hasText: "Audit paper" }).first();
    await row.locator("button", { hasText: "Edit" }).click();
    await page.locator("#library-title").fill("Audit paper edited");
    await page.locator("#library-save").click();
    await waitText("#library-msg", /Saved changes/);
    await waitText("#library-list", /Audit paper edited/);

    const edited = page.locator("#library-list .lib-item", { hasText: "Audit paper edited" }).first();
    const route = "**/v1/library/*/check";
    await page.route(route, async (r) => {
      const current = (await api(base, "/v1/library?q=Audit%20paper", { token })).items.find((x) => x.title === "Audit paper edited");
      await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...current, status: "reachable", checkedAt: Date.now(), httpStatus: 200, contentType: "text/html", bytes: 1234, checkError: null }) });
    });
    await edited.locator("button", { hasText: /^Check (link|again)$/ }).click();
    await waitText("#library-msg", /reachable/i);
    await page.unroute(route);

    await expectDownload(() => page.locator("#library-export-bib").click(), /\.bib$/, 8_000);
    await expectDownload(() => page.locator("#library-export-ris").click(), /\.ris$/, 8_000);

    const remove = page.locator("#library-list .lib-item", { hasText: "Audit paper edited" }).first();
    await remove.locator("button", { hasText: "Remove" }).click();
    await waitText("#library-msg", /Removed/);
    await page.waitForFunction(() => !/Audit paper edited/.test(document.querySelector("#library-list")?.textContent ?? ""));
    await page.locator("#library-close").click();
    await waitDialog("library", false);
  });

  await check("Paper inbox: Save only and Save & brief + Open briefing", async () => {
    await openSettings();
    await page.locator("#paper-btn").click();
    await waitDialog("paper");
    await page.locator("#paper-close").click();
    await waitDialog("paper", false);
    await openSettings();
    await page.locator("#paper-btn").click();
    await waitDialog("paper");
    await page.locator("#paper-text").fill("Audit saved post https://example.com/audit-post-one");
    await page.locator("#paper-save-only").click();
    await waitText("#paper-msg", /Saved|Already saved/, 12_000);
    await page.waitForFunction(() => /saved/.test(document.querySelector("#paper-result")?.textContent ?? ""));
    await page.locator("#paper-text").fill("Audit briefing post https://example.com/audit-briefing-post");
    await page.locator("#paper-brief").click();
    await page.waitForFunction(() => /Briefing .* started/.test(document.querySelector("#paper-result")?.textContent ?? ""), null, { timeout: 15_000 });
    const open = page.locator("#paper-result button", { hasText: "Open briefing" });
    if (await open.count()) {
      await open.click();
      await waitDialog("paper", false);
      await page.waitForFunction(() => /In #/.test(document.getElementById("target")?.textContent ?? ""));
    } else {
      await page.locator('#paper button[value="close"]').click();
    }
  });

  await check("Files: open, search, download, delete, Close", async () => {
    await openSettings();
    await page.locator("#files-btn").click();
    await waitDialog("files");
    await waitText("#files-list", /audit-unclaimed\.txt/);
    await page.locator("#files-q").fill("unclaimed");
    await page.locator("#files-search").click();
    await waitText("#files-list", /audit-unclaimed\.txt/);
    const row = page.locator("#files-list li", { hasText: "audit-unclaimed.txt" }).first();
    await expectDownload(() => row.locator("button", { hasText: "Download" }).click(), /audit-unclaimed\.txt/, 8_000);
    await row.locator("button", { hasText: "Delete" }).click();
    await page.waitForFunction(() => !/audit-unclaimed\.txt/.test(document.querySelector("#files-list")?.textContent ?? ""));
    await page.locator("#files-close").click();
    await waitDialog("files", false);
  });

  await check("Spend opens and closes", async () => {
    await openSettings();
    await page.locator("#usage-btn").click();
    await waitDialog("usage");
    await page.waitForFunction(() => {
      const t = document.getElementById("usage-body")?.textContent ?? "";
      return t.length > 0 && !/Loading/.test(t);
    }, null, { timeout: 10_000 });
    const text = await page.locator("#usage-body").innerText();
    assert(/Recorded|Today|No completed runs|usage/i.test(text), `unexpected usage text: ${text}`);
    await page.locator("#usage-close").click();
    await waitDialog("usage", false);
  });

  await check("Composer New conversation, route and effort segments, target clear", async () => {
    await page.locator("#task-list li", { hasText: "audit long answer" }).first().click();
    await page.waitForFunction(() => document.getElementById("composer")?.classList.contains("to-task"));
    await page.locator("#target-clear").click();
    await page.waitForFunction(() => document.getElementById("head-title")?.textContent === "New conversation");
    await page.locator("#params-btn").click();
    await page.locator("#params").waitFor({ state: "visible" });
    await page.locator('#route-seg button[data-route="explore"]').click();
    await page.waitForFunction(() => document.querySelector('#route-seg button[data-route="explore"]')?.classList.contains("on"));
    await page.locator('#effort-seg button[data-effort="quick"]').click();
    await page.waitForFunction(() => document.querySelector('#effort-seg button[data-effort="quick"]')?.classList.contains("on"));
    await page.locator("#params-btn").click();
    await page.locator("#nav-list li.home").click();
    await page.waitForFunction(() => document.getElementById("head-title")?.textContent === "Home");
  });

  await check("Composer attach button uploads a file chip; send creates a conversation", async () => {
    await page.locator("#nav-list li.new-conv:not(.home)").click();
    const chooser = await Promise.all([page.waitForEvent("filechooser"), page.locator("#attach-btn").click()]).then(([c]) => c);
    const notePath = join(home, "audit-attached.txt");
    writeFileSync(notePath, "an attached audit note\n");
    await chooser.setFiles(notePath);
    await page.waitForFunction(() => /audit-attached\.txt/.test(document.querySelector("#attach-pending")?.textContent ?? ""), null, { timeout: 12_000 });
    await page.locator("#input").fill("audit attached message");
    await page.locator("#send").click();
    await page.waitForFunction(() => /audit attached message/.test(document.querySelector("#thread")?.textContent ?? ""), null, { timeout: 15_000 });
    await page.waitForFunction(() => document.getElementById("composer")?.classList.contains("to-task"), null, { timeout: 15_000 });
  });

  await check("Task attachments Download and Remove in the Board", async () => {
    await page.locator("#head-details").click();
    await page.locator("#detail").waitFor({ state: "visible" });
    await page.locator('#tabs button[data-tab="board"]').click();
    await waitText("#pane", /Attachments/);
    const row = page.locator("#pane .att-item", { hasText: "audit-attached.txt" }).first();
    await row.waitFor({ state: "visible", timeout: 10_000 });
    await expectDownload(() => row.locator("button", { hasText: "Download" }).click(), /audit-attached\.txt/, 8_000);
    await row.locator("button", { hasText: "Remove" }).click();
    await page.waitForFunction(() => !/audit-attached\.txt/.test(document.querySelector("#pane")?.textContent ?? ""), null, { timeout: 10_000 });
    await page.locator('#tabs button[data-tab="discussion"]').click();
    await page.locator("#d-close").click();
  });

  await check("Offline banner Retry", async () => {
    await page.locator("#nav-list li.home").click();
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await page.locator("#offline-banner").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("#offline-retry").click();
    await page.locator("#offline-banner").waitFor({ state: "hidden", timeout: 15_000 });
  });

  await check("Outbox: offline queue, Discard, Retry", async () => {
    await page.locator("#nav-list li.home").click();
    await context.setOffline(true);
    try {
      await page.locator("#input").fill("audit offline discard probe");
      await page.locator("#send").click();
      await page.waitForFunction(() => /audit offline discard probe/.test(document.querySelector("#outbox-list")?.textContent ?? ""), null, { timeout: 10_000 }).catch(async (err) => {
        const seen = await page.locator("#outbox").innerText().catch(() => "<no outbox>");
        throw new Error(`discard probe never reached the outbox (${err.message.split("\n")[0]}); outbox=${JSON.stringify(seen)} input=${JSON.stringify(await page.locator("#input").inputValue())}`);
      });
      // The automatic offline attempt runs before the queue settles. Discard stays disabled until
      // it finishes, so wait for that instead of racing the disabled button.
      await page.waitForFunction(() => {
        const disc = [...document.querySelectorAll("#outbox-list button")].find((b) => b.textContent === "Discard");
        return !!disc && !disc.disabled && /Offline; not sent\./.test(document.querySelector("#outbox")?.textContent ?? "");
      }, null, { timeout: 15_000 });
      const discardRow = page.locator("#outbox-list li", { hasText: "audit offline discard probe" }).first();
      await discardRow.locator("button", { hasText: "Discard" }).click();
      // Success empties the queue and hides the section. The hidden list deliberately keeps its
      // last rows in the DOM, so the assertion is visibility, not text.
      await page.waitForFunction(() => document.querySelector("#outbox")?.checkVisibility() === false, null, { timeout: 12_000 });

      await page.locator("#input").fill("audit offline retry probe");
      await page.locator("#send").click();
      await page.waitForFunction(() => /audit offline retry probe/.test(document.querySelector("#outbox-list")?.textContent ?? "") && document.querySelector("#outbox")?.checkVisibility(), null, { timeout: 10_000 });
    } finally {
      await context.setOffline(false);
    }
    const retryRow = page.locator("#outbox-list li", { hasText: "audit offline retry probe" }).first();
    await retryRow.locator("button", { hasText: "Retry" }).click();
    await page.waitForFunction(() => document.querySelector("#outbox")?.checkVisibility() === false, null, { timeout: 20_000 });
    await waitFor(async () => (await api(base, "/v1/thread", { token })).some((r) => r.author === "person" && String(r.text).includes("audit offline retry probe")), "the retried message", 20_000);
  });

  await check("Outbox Copy text on a blocked message", async () => {
    await page.locator("#nav-list li.home").click();
    await page.locator("#input").fill("");
    // Seed the blocked state a cross-device identity mismatch produces, so the conditional
    // "Copy text" action is exercised rather than only counted.
    await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("vicbot-outbox", 1);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
      });
      const now = Date.now();
      const item = {
        version: 1, id: "audit_blocked_copy", revision: 0, createdAt: now, updatedAt: now,
        state: "blocked", payload: { type: "say", text: "audit blocked copy probe" },
        device: "another-device", attempted: true, target: "Home", attachmentNames: [],
        error: "This message belongs to a different device.",
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction("items", "readwrite");
        tx.objectStore("items").put(item);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => /audit blocked copy probe/.test(document.querySelector("#outbox-list")?.textContent ?? ""), null, { timeout: 15_000 });
    const row = page.locator("#outbox-list li", { hasText: "audit blocked copy probe" }).first();
    await row.locator("button", { hasText: "Copy text" }).click();
    await page.waitForFunction(() => document.querySelector("#input")?.value === "audit blocked copy probe", null, { timeout: 8_000 });
    await page.locator("#outbox-list li", { hasText: "audit blocked copy probe" }).locator("button", { hasText: "Discard" }).click();
    await page.waitForFunction(() => document.querySelector("#outbox")?.checkVisibility() === false, null, { timeout: 12_000 });
    await page.locator("#input").fill("");
  });

  await check("Stale banner Reload", async () => {
    await context.setOffline(false);
    const meta = await api(base, "/v1/meta", { token });
    const route = "**/v1/meta";
    await page.route(route, async (r) => {
      const copy = JSON.parse(JSON.stringify(meta));
      delete copy.capabilities.library;
      await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(copy) });
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#stale-banner").waitFor({ state: "visible", timeout: 10_000 });
    await page.unroute(route);
    await page.locator("#stale-reload").click();
    await page.locator("#input").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("#stale-banner").waitFor({ state: "hidden", timeout: 10_000 });
  });

  await check("Notify device hides write-only controls", async () => {
    await api(base, "/v1/events", { method: "POST", token, body: { type: "say", text: "audit notify task #null:human", route: "explore", effort: "quick" } });
    await waitFor(async () => (await api(base, "/v1/tasks", { token })).some((t) => t.title.includes("audit notify task") && t.status === "waiting_input"), "the notify audit task", 20_000);
    const code = await api(base, "/v1/devices/code", { method: "POST", token, body: { scope: "notify" } });
    const paired = await api(base, "/v1/devices/pair", { method: "POST", body: { code: code.code, name: "audit notify" } });
    const nc = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    await nc.addInitScript(({ t }) => {
      localStorage.setItem("vicbot.token", t);
      localStorage.setItem("vicbot.devMode", "1");
    }, { t: paired.token });
    const np = await nc.newPage();
    try {
      await np.goto(base, { waitUntil: "domcontentloaded" });
      await np.locator("#task-list li", { hasText: "audit notify task" }).first().waitFor({ state: "visible", timeout: 15_000 });
      await np.locator("#task-list li", { hasText: "audit notify task" }).first().click();
      await np.locator("#head-details").click();
      await np.locator("#detail").waitFor({ state: "visible", timeout: 10_000 });
      assert(await np.locator("#d-stop").isHidden(), "notify device was offered Stop/Cancel");
      assert(await np.locator("#d-trust").isHidden(), "notify device was offered Grant more trust");
      assert(await np.locator("#d-browser").isHidden(), "notify device was offered the Browser switch");
      await np.locator("#raw-toggle").click();
      await np.locator('#tabs button[data-tab="contract"]').waitFor({ state: "visible", timeout: 10_000 });
      await np.locator('#tabs button[data-tab="contract"]').click();
      await np.locator("#pane textarea.json").waitFor({ state: "visible", timeout: 15_000 });
      assert((await np.locator("#pane button", { hasText: "Save contract" }).count()) === 0, "notify device was offered Save contract");
      assert(!(await np.locator("#pane textarea.json").isEditable()), "notify device could edit the contract");
      await np.locator("#nav-list li.home").click();
      await np.waitForFunction(() => document.getElementById("head-title")?.textContent === "Home");
      assert((await np.locator("#thread .frame button").count()) === 0, "notify device was offered message-move buttons");
      assert((await np.locator('#thread li.activity .a-actions button', { hasText: /Stop|Cancel/ }).count()) === 0, "notify device was offered the activity Stop button");
    } finally {
      await nc.close();
    }
  });

  // Gated controls are listed explicitly rather than silently skipped.
  results.push({ name: "Install app (gated: browser must fire beforeinstallprompt)", ok: true, gated: true });
  results.push({ name: "Watch Sources (gated: needs a completed watch run)", ok: true, gated: true });
  results.push({ name: "Watch Telegram (gated: needs Telegram configured)", ok: true, gated: true });
  results.push({ name: "Board Export .bib/.ris (gated: needs a complete recorded source URL)", ok: true, gated: true });
  results.push({ name: "Snapshot Preview restore (gated: needs a captured run)", ok: true, gated: true });
}

// ── main ─────────────────────────────────────────────────────────────────

async function main() {
  home = mkdtempSync(join(tmpdir(), PREFIX));
  homeIdentity = lstatSync(home);
  mkdirSync(join(home, "logs"), { recursive: true });
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const seedCode = pairingCode(home);
  const uiCode = pairingCode(home);

  if (!(await Bun.file(CHROME).exists())) throw new Error(`Chrome not found at ${CHROME}; set CHROME_PATH to a Chromium executable`);

  child = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "serve"], {
    cwd: ROOT,
    env: {
      ...process.env,
      VICBOT_HOME: home,
      VICBOT_PORT: String(port),
      VICBOT_HOST: "127.0.0.1",
      VICBOT_LOCAL_TRUST: "0",
      VICBOT_HARNESSES: "null",
      VICBOT_NULL_DELAY_MS: "3500",
      VICBOT_SHUTDOWN_GRACE_MS: "1500",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  drain(child.stdout, "out");
  drain(child.stderr, "err");
  await health(port);

  const paired = await api(base, "/v1/devices/pair", { method: "POST", body: { code: seedCode, name: "audit seed" } });
  const token = paired.token;
  const seeded = await seed(base, token);

  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  let confirmCount = 0;
  context.on("page", (pg) => {
    pg.on("dialog", async (d) => {
      confirmCount += 1;
      await d.accept().catch(() => {});
    });
    pg.on("pageerror", (err) => pageErrors.push(String(err)));
    pg.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    pg.on("response", (res) => {
      if (res.status() >= 400 && !res.url().includes("/v1/stream")) httpFailures.push(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`);
    });
  });
  const pg = await context.newPage();
  await pg.on("dialog", async (d) => {
    confirmCount += 1;
    await d.accept().catch(() => {});
  });

  // Unpaired first: the auth banner and the automatic pair dialog must both be usable.
  await pg.goto(base, { waitUntil: "domcontentloaded" });
  await pg.locator("#auth-banner").waitFor({ state: "visible", timeout: 10_000 });
  const signInText = await pg.locator("#auth-banner").innerText();
  assert(/not paired/i.test(signInText), `unexpected auth banner: ${signInText}`);
  await pg.locator("#pair[open]").waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
  if (await pg.evaluate(() => document.getElementById("pair")?.open === true)) await pg.keyboard.press("Escape");
  await pg.locator("#auth-pair").click();
  await waitDialog("pair");
  await pg.locator("#pair-code").fill(uiCode);
  await pg.locator("#pair-name").fill("audit browser");
  await pg.locator("#pair-go").click();
  await openSettings();
  await pg.locator("#status-btn").waitFor({ state: "visible", timeout: 15_000 });
  await pg.locator("#settings-close").click();
  await waitDialog("settings", false);
  await waitDialog("pair", false);
  const browserToken = await pg.evaluate(() => localStorage.getItem("vicbot.token"));
  assert(browserToken, "pairing did not store a token");
  await pg.locator("#task-list").getByText("audit long answer").first().waitFor({ state: "visible", timeout: 15_000 });

  await runChecks(base, browserToken, seeded);

  const failed = results.filter((r) => !r.ok);
  const skipped = results.filter((r) => r.skipped);
  const gated = results.filter((r) => r.gated);
  console.log("\n── summary ──");
  console.log(`${results.filter((r) => !r.gated && !r.skipped).length} checks · ${failed.length} failed · ${gated.length} conditional (not exercised)${skipped.length ? ` · ${skipped.length} skipped` : ""}`);
  for (const r of gated) console.log(`conditional: ${r.name}`);
  if (confirmCount) console.log(`auto-accepted ${confirmCount} confirm dialog(s)`);
  if (pageErrors.length) console.log(`page errors (${pageErrors.length}):\n${pageErrors.slice(0, 10).join("\n")}`);
  if (consoleErrors.length) console.log(`console errors (${consoleErrors.length}):\n${consoleErrors.slice(0, 10).join("\n")}`);
  if (httpFailures.length) console.log(`HTTP failures (${httpFailures.length}):\n${[...new Set(httpFailures)].slice(0, 20).join("\n")}`);
  for (const r of failed) console.log(`FAIL ${r.name}: ${r.error}`);
  if (failed.length) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error(`button audit aborted: ${err.stack || err.message}`);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  await stopChild();
  if (daemonLog.length) console.error(`daemon log tail:\n${daemonLog.slice(-12).join("\n")}`);
  checkedRemove(home, homeIdentity);
}

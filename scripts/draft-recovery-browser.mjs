#!/usr/bin/env bun
/**
 * Browser probe for per-conversation composer recovery.
 *
 *   bun scripts/draft-recovery-browser.mjs
 *
 * Starts a throwaway loopback daemon with two real paired devices and system Chrome, then checks:
 * a Home draft survives reload, each conversation keeps its own text/quote/attachment, New keeps its
 * route, two tabs do not share drafts, Send clears the draft, a deleted staged file is reported both
 * live and when found on restore (or rejected into the outbox if Send races the check), a send that
 * finishes after a destination switch (including during a delayed outbox write) leaves the new
 * draft alone, a failed direct send returns to its origin draft, re-pairing to another device does
 * not expose the old drafts, a missing conversation warns instead of retargeting silently, and a
 * browser that refuses draft storage says so and stays usable.
 *
 * This is deliberately outside `bun test`: it needs a browser and is slower than the unit suite.
 * It uses a fresh temporary home and loopback only. It never touches an existing daemon.
 */
import { chromium } from "playwright-core";
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PREFIX = "vicbot-draft-probe-";
const DRAFT_KEY = "vicbot.drafts.v1";
let child = null;
let browser = null;
let home = null;
let homeIdentity = null;
const logs = [];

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
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      console.error(`refusing to remove ${target}: it is not a real directory`);
      return false;
    }
    if (!identity || stat.dev !== identity.dev || stat.ino !== identity.ino) {
      console.error(`refusing to remove ${target}: it is not the directory this probe created`);
      return false;
    }
    const real = realpathSync(target);
    if (!real.startsWith(`${base}${sep}`) || !basename(real).startsWith(PREFIX)) {
      console.error(`refusing to remove ${real}: it is outside the expected temporary prefix`);
      return false;
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      console.error(`refusing to remove ${real}: it is owned by another user`);
      return false;
    }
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
          logs.push(`${name}: ${line}`);
          if (logs.length > 200) logs.shift();
        }
      }
    } catch {}
  })();
}

async function stopChild() {
  if (!child) return true;
  if (child.exitCode === null) child.kill("SIGTERM");
  const stopped = await Promise.race([child.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
  if (stopped && child.exitCode !== null) return true;
  if (child.exitCode === null) child.kill("SIGKILL");
  const killed = await Promise.race([child.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
  return killed && child.exitCode !== null;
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
    await Bun.sleep(100);
  }
  throw new Error(`daemon on ${port} did not become healthy: ${last}`);
}

async function api(base, path, { method = "GET", body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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
    {
      cwd: ROOT,
      env: { ...process.env, VICBOT_HOME: dataDir, VICBOT_LOCAL_TRUST: "0" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) throw new Error(`could not create a pairing code: ${result.stderr.toString() || result.stdout.toString()}`);
  const code = result.stdout.toString().trim().split("\n").pop()?.trim() ?? "";
  if (!/^[A-Z2-9]{8}$/.test(code)) throw new Error(`unexpected pairing code output: ${JSON.stringify(code)}`);
  return code;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitInput(page, expected, ms = 10_000) {
  const end = Date.now() + ms;
  let last = "";
  while (Date.now() < end) {
    last = await page.locator("#input").inputValue().catch(() => "");
    if (last === expected) return;
    await Bun.sleep(80);
  }
  throw new Error(`composer did not become ${JSON.stringify(expected)}; saw ${JSON.stringify(last.slice(0, 200))}`);
}

async function ready(page, base) {
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.locator("#input").waitFor({ state: "visible" });
  await page.locator("#nav-list li.home").waitFor({ state: "visible" });
}

async function contextWithToken(token) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 1000 } });
  await context.addInitScript(({ value }) => {
    if (!localStorage.getItem("vicbot.token")) localStorage.setItem("vicbot.token", value);
  }, { value: token });
  return context;
}

async function personRows(base, token, text) {
  const rows = await api(base, "/v1/thread", { token });
  return rows.filter((row) => row.author === "person" && typeof row.text === "string" && row.text.includes(text));
}

async function waitForPeople(base, token, text, count, ms = 10_000) {
  const end = Date.now() + ms;
  let last = 0;
  while (Date.now() < end) {
    last = (await personRows(base, token, text)).length;
    if (last === count) return;
    await Bun.sleep(100);
  }
  throw new Error(`expected ${count} person row(s) containing ${JSON.stringify(text)}, saw ${last}`);
}

async function run(base, tokenA, tokenB, deviceA, taskId, title, note) {
  const context = await contextWithToken(tokenA);
  try {
    const page = await context.newPage();
    await ready(page, base);

    // 1. Home draft survives a reload.
    await page.locator("#input").fill("home draft text");
    await Bun.sleep(500);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitInput(page, "home draft text");
    console.log("ok  a Home draft survives a reload");

    // 2. Conversation draft preserves text, quote and an uploaded file through a reload.
    await page.goto(`${base}/?c=${taskId}`, { waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Quote" }).first().click();
    await page.locator("#quote").waitFor({ state: "visible" });
    await page.locator("#input").fill("conversation draft");
    await page.locator("#attach-file").setInputFiles(note);
    await page.locator(".attach-chip").first().waitFor({ state: "visible" });
    await Bun.sleep(700);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitInput(page, "conversation draft");
    assert(await page.locator("#quote").isVisible(), "the quote was not restored");
    assert(await page.locator(".attach-chip").first().isVisible(), "the attachment chip was not restored");
    assert(new URL(page.url()).searchParams.get("c") === taskId, "the conversation target was not preserved");
    console.log("ok  a conversation draft restores its text, quote, attachment and target");

    // 2b. A deletion seen on the live stream removes the staged chip and says so.
    const unclaimed = await api(base, "/v1/attachments", { token: tokenA });
    const fileId = unclaimed.items[0]?.id;
    assert(typeof fileId === "string", "the uploaded file was not found in the unclaimed store");
    await api(base, `/v1/attachments/${fileId}/delete`, { method: "POST", token: tokenA });
    const afterDelete = await api(base, "/v1/attachments", { token: tokenA });
    assert(!afterDelete.items.some((a) => a.id === fileId), "the probe could not delete the attachment");
    await page.waitForFunction(() => document.querySelector("#attach-msg")?.textContent?.includes("deleted and removed from the composer"));
    assert((await page.locator(".attach-chip").count()) === 0, "a deleted file stayed in the composer");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitInput(page, "conversation draft");
    assert((await page.locator(".attach-chip").count()) === 0, "a deleted file came back after a reload");
    console.log("ok  a deleted staged file is removed with a visible warning and does not come back");

    // 2c. A deletion missed while no event stream was connected is reported on restore.
    const quiet = await context.newPage();
    await quiet.addInitScript(() => {
      class SilentEventSource {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSED = 2;
        readyState = 0;
        onopen = null;
        onmessage = null;
        onerror = null;
        addEventListener() {}
        removeEventListener() {}
        close() {}
      }
      Object.defineProperty(window, "EventSource", { value: SilentEventSource, configurable: true });
    });
    try {
      await quiet.goto(`${base}/?c=${taskId}`, { waitUntil: "domcontentloaded" });
      await quiet.locator("#input").waitFor({ state: "visible" });
      await quiet.locator("#input").fill("offline draft");
      await quiet.locator("#attach-file").setInputFiles(note);
      await quiet.locator(".attach-chip").first().waitFor({ state: "visible" });
      await Bun.sleep(700);
      await quiet.reload({ waitUntil: "domcontentloaded" });
      await quiet.locator("#input").waitFor({ state: "visible" });
      await waitInput(quiet, "offline draft");
      await quiet.locator(".attach-chip").first().waitFor({ state: "visible" });
      const again = await api(base, "/v1/attachments", { token: tokenA });
      const missedId = again.items[0]?.id;
      assert(typeof missedId === "string", "the file for the missed-event check was not found");
      await api(base, `/v1/attachments/${missedId}/delete`, { method: "POST", token: tokenA });
      await quiet.reload({ waitUntil: "domcontentloaded" });
      await quiet.locator("#input").waitFor({ state: "visible" });
      await waitInput(quiet, "offline draft");
      await quiet.waitForFunction(() => document.querySelector("#attach-msg")?.textContent?.includes("no longer available"));
      assert((await quiet.locator(".attach-chip").count()) === 0, "a deleted file stayed in the restored draft");
      console.log("ok  a deletion missed while disconnected is reported when the draft is restored");

      // 2d. If the person sends before that check runs, the daemon must reject the dead file and
      // the message must stay in the outbox instead of vanishing with the composer.
      await quiet.locator("#attach-file").setInputFiles(note);
      await quiet.locator(".attach-chip").first().waitFor({ state: "visible" });
      await Bun.sleep(700);
      await quiet.reload({ waitUntil: "domcontentloaded" });
      await quiet.locator("#input").waitFor({ state: "visible" });
      await waitInput(quiet, "offline draft");
      await quiet.locator(".attach-chip").first().waitFor({ state: "visible" });
      const third = await api(base, "/v1/attachments", { token: tokenA });
      const rejectedId = [...third.items].reverse().find((a) => a.name === "note.md")?.id ?? third.items[0]?.id;
      assert(typeof rejectedId === "string", "the file for the rejected-send check was not found");
      await api(base, `/v1/attachments/${rejectedId}/delete`, { method: "POST", token: tokenA });
      await quiet.locator("#send").click();
      await quiet.waitForFunction(() => document.querySelector("#outbox")?.textContent?.includes("Not accepted"));
      assert((await quiet.locator("#outbox").innerText()).includes("offline draft"), "the rejected message was not kept in the outbox");
      assert((await personRows(base, tokenA, "offline draft")).length === 0, "the daemon accepted a deleted attachment");
      console.log("ok  a send with a deleted restored file is rejected and kept in the outbox");
    } finally {
      await quiet.close();
    }

    // 3. Destinations keep separate drafts; switching does not move text.
    await page.locator("#nav-list li.home").click();
    await waitInput(page, "home draft text");
    await page.locator("#task-list li").filter({ hasText: title }).first().click();
    await waitInput(page, "conversation draft");
    console.log("ok  Home and each conversation keep separate drafts");

    // 4. New conversation keeps its route and survives reload with ?new=1.
    await page.locator("#nav-list li.new-conv:not(.home)").click();
    await page.locator("#input").fill("new draft");
    await page.locator("#params-btn").click();
    await page.locator("#params").waitFor({ state: "visible" });
    await page.locator('#route-seg button[data-route="explore"]').click();
    await page.locator("#params-btn").click();
    await Bun.sleep(400);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitInput(page, "new draft");
    assert(new URL(page.url()).searchParams.get("new") === "1", "New conversation did not stay in the URL");
    assert(await page.locator('#route-seg button[data-route="explore"]').evaluate((el) => el.classList.contains("on")), "the route choice was not restored");
    console.log("ok  a New-conversation draft keeps its route and destination across reload");

    // 5. Two tabs have separate draft stores.
    const second = await context.newPage();
    await ready(second, base);
    await second.locator("#input").fill("second tab draft");
    await Bun.sleep(500);
    await second.reload({ waitUntil: "domcontentloaded" });
    await second.locator("#input").waitFor({ state: "visible" });
    await waitInput(second, "second tab draft");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitInput(page, "new draft");
    console.log("ok  two tabs do not share or overwrite drafts");

    // 6. Send takes ownership and clears the draft; a reload brings nothing back.
    await second.locator("#send").click();
    await waitForPeople(base, tokenA, "second tab draft", 1);
    await second.reload({ waitUntil: "domcontentloaded" });
    await second.locator("#input").waitFor({ state: "visible" });
    await waitInput(second, "");
    await second.locator("#nav-list li.home").click();
    await waitInput(second, "");
    console.log("ok  sending clears the stored draft instead of resurrecting it");

    // 6b. A send that finishes after the person switches destinations must not touch the new draft,
    // even when both destinations hold the same text, and must not resurrect the sent draft.
    await second.locator("#task-list li").filter({ hasText: title }).first().click();
    await waitInput(second, "");
    await second.locator("#input").fill("shared words");
    await Bun.sleep(400);
    let releaseSend;
    const gate = new Promise((resolve) => (releaseSend = resolve));
    let markStarted;
    const started = new Promise((resolve) => (markStarted = resolve));
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        releaseSend();
      }
    };
    await second.route("**/v1/events", async (route) => {
      const request = route.request();
      let body = null;
      try {
        body = request.postDataJSON();
      } catch {}
      if (request.method() === "POST" && body && body.type === "say") {
        markStarted();
        await gate;
      }
      await route.continue();
    });
    try {
      await second.locator("#send").click();
      await Promise.race([
        started,
        Bun.sleep(10_000).then(() => {
          throw new Error("the delayed send never reached the daemon request");
        }),
      ]);
      await second.locator("#nav-list li.home").click();
      await second.locator("#input").fill("shared words");
      await waitInput(second, "shared words");
      release();
      await waitForPeople(base, tokenA, "shared words", 1);
      await Bun.sleep(500);
      assert((await second.locator("#input").inputValue()) === "shared words", "a finishing send cleared the destination opened meanwhile");
      await second.reload({ waitUntil: "domcontentloaded" });
      await second.locator("#input").waitFor({ state: "visible" });
      await waitInput(second, "shared words");
      await second.locator("#task-list li").filter({ hasText: title }).first().click();
      await waitInput(second, "");
      console.log("ok  a send finishing after navigation keeps the new draft and does not resurrect the sent one");
    } finally {
      release();
      await second.unroute("**/v1/events");
    }

    // 6c. The same race while the durable outbox write itself is still running. Both destinations
    // hold identical text, and the old cleanup would have cleared the one opened meanwhile.
      await second.locator("#nav-list li.home").click();
    await second.locator("#input").fill("queue race text");
    await Bun.sleep(400);
    await second.locator("#task-list li").filter({ hasText: title }).first().click();
    await waitInput(second, "");
    await second.locator("#input").fill("queue race text");
    await Bun.sleep(400);
    await second.evaluate(() => {
      window.__delayOutboxComplete = true;
      const proto = IDBTransaction.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "oncomplete");
      if (!desc?.get || !desc?.set) return;
      Object.defineProperty(proto, "oncomplete", {
        configurable: true,
        enumerable: desc.enumerable,
        get() {
          return desc.get.call(this);
        },
        set(fn) {
          if (typeof fn !== "function") {
            desc.set.call(this, fn);
            return;
          }
          desc.set.call(this, function (event) {
            if (window.__delayOutboxComplete) setTimeout(() => fn.call(this, event), 1500);
            else fn.call(this, event);
          });
        },
      });
    });
    await second.locator("#send").click();
    await Bun.sleep(150);
    await second.locator("#nav-list li.home").click();
    await waitInput(second, "queue race text");
    await waitForPeople(base, tokenA, "queue race text", 1);
    await Bun.sleep(800);
    assert((await second.locator("#input").inputValue()) === "queue race text", "a delayed outbox write cleared the destination opened meanwhile");
    await second.reload({ waitUntil: "domcontentloaded" });
    await second.locator("#input").waitFor({ state: "visible" });
    await waitInput(second, "queue race text");
    await second.locator("#task-list li").filter({ hasText: title }).first().click();
    await waitInput(second, "");
    await second.evaluate(() => (window.__delayOutboxComplete = false));
    console.log("ok  a send that finishes while its outbox write was delayed keeps both destinations straight");

    // 7. A re-pair to another device drops the old tab's drafts instead of exposing them.
    await page.evaluate((value) => localStorage.setItem("vicbot.token", value), tokenB);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitInput(page, "");
    await page.waitForFunction(() => document.querySelector("#thread")?.textContent?.includes("previous pairing"));
    const leftover = await page.evaluate((key) => sessionStorage.getItem(key), DRAFT_KEY);
    assert(leftover === null || !leftover.includes("new draft"), "the old device's draft text remained in storage");
    console.log("ok  re-pairing does not restore or retain another device's drafts");
  } finally {
    await context.close();
  }

  // 7b. A direct send has no outbox copy. A failure after navigation must go back to its origin
  // draft, not into the destination opened meanwhile.
  const directContext = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await directContext.addInitScript(({ value }) => {
    localStorage.setItem("vicbot.token", value);
    IDBFactory.prototype.open = function open() {
      throw new Error("IndexedDB disabled by the draft recovery probe");
    };
  }, { value: tokenA });
  try {
    const page = await directContext.newPage();
    page.on("dialog", async (dialog) => {
      await dialog.accept();
    });
    await ready(page, base);
    await page.locator("#task-list li").filter({ hasText: title }).first().click();
    await waitInput(page, "");
    await page.locator("#input").fill("failure across navigation");
    await Bun.sleep(400);
    let releaseSend;
    const gate = new Promise((resolve) => (releaseSend = resolve));
    let markStarted;
    const started = new Promise((resolve) => (markStarted = resolve));
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        releaseSend();
      }
    };
    await page.route("**/v1/events", async (route) => {
      const request = route.request();
      let body = null;
      try {
        body = request.postDataJSON();
      } catch {}
      if (request.method() === "POST" && body && body.type === "say") {
        markStarted();
        await gate;
        await route.abort("failed");
        return;
      }
      await route.continue();
    });
    try {
      await page.locator("#send").click();
      await Promise.race([
        started,
        Bun.sleep(10_000).then(() => {
          throw new Error("the failing direct send never reached the daemon request");
        }),
      ]);
      await page.locator("#nav-list li.home").click();
      await page.locator("#input").fill("home after failure");
      await waitInput(page, "home after failure");
      release();
      await Bun.sleep(800);
      assert((await page.locator("#input").inputValue()) === "home after failure", "a failed send wrote into the destination opened meanwhile");
      await page.locator("#task-list li").filter({ hasText: title }).first().click();
      await waitInput(page, "failure across navigation");
      await page.locator("#nav-list li.home").click();
      await waitInput(page, "home after failure");
      assert((await personRows(base, tokenA, "failure across navigation")).length === 0, "the failed direct send reached the daemon");
      console.log("ok  a direct send that fails after navigation restores its origin draft only");
    } finally {
      release();
      await page.unroute("**/v1/events");
    }
  } finally {
    await directContext.close();
  }

  // 8. A missing conversation is a warning, not a silent move into Home.
  const missingContext = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await missingContext.addInitScript(({ value, device }) => {
    localStorage.setItem("vicbot.token", value);
    sessionStorage.setItem("vicbot.drafts.v1", JSON.stringify({
      v: 1,
      device,
      drafts: { "task:tdeadbeef00": { text: "orphan draft", quote: null, files: [], route: "", effort: "", cwd: "", browser: false, snapshot: false, updatedAt: Date.now() } },
    }));
  }, { value: tokenA, device: deviceA });
  try {
    const page = await missingContext.newPage();
    await page.goto(`${base}/?c=tdeadbeef00`, { waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelector("#thread")?.textContent?.includes("no longer available"));
    await waitInput(page, "");
    console.log("ok  a missing draft target warns instead of being retargeted silently");
  } finally {
    await missingContext.close();
  }

  // 9. Storage refusal is reported, leaves editing usable, and does not fake recovery.
  const blockedContext = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await blockedContext.addInitScript(({ key, value }) => {
    localStorage.setItem("vicbot.token", value);
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, item) {
      if (name === key) throw new DOMException("quota", "QuotaExceededError");
      return original.call(this, name, item);
    };
  }, { key: DRAFT_KEY, value: tokenA });
  try {
    const page = await blockedContext.newPage();
    await ready(page, base);
    await page.locator("#input").fill("cannot be saved");
    await page.waitForFunction(() => document.querySelector("#thread")?.textContent?.includes("cannot save drafts"));
    assert((await page.locator("#input").inputValue()) === "cannot be saved", "storage refusal cleared the editor");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitInput(page, "");
    console.log("ok  a browser that refuses draft storage says so and stays usable");
  } finally {
    await blockedContext.close();
  }
}

async function main() {
  home = mkdtempSync(join(tmpdir(), PREFIX));
  homeIdentity = lstatSync(home);
  const note = join(home, "draft-note.md");
  writeFileSync(note, "# Draft note\n\nRecovery probe text.\n");
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const code = pairingCode(home);
  child = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "serve"], {
    cwd: ROOT,
    env: {
      ...process.env,
      VICBOT_HOME: home,
      VICBOT_PORT: String(port),
      VICBOT_HOST: "127.0.0.1",
      VICBOT_LOCAL_TRUST: "0",
      VICBOT_HARNESSES: "null",
      VICBOT_SHUTDOWN_GRACE_MS: "1500",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  drain(child.stdout, "out");
  drain(child.stderr, "err");
  await health(port);

  const a = await api(base, "/v1/devices/pair", { method: "POST", body: { code, name: "draft probe A" } });
  const codeB = await api(base, "/v1/devices/code", { method: "POST", token: a.token, body: { scope: "full" } });
  const b = await api(base, "/v1/devices/pair", { method: "POST", body: { code: codeB.code, name: "draft probe B" } });

  const created = await api(base, "/v1/events", {
    method: "POST",
    token: a.token,
    body: { id: crypto.randomUUID(), type: "say", text: "seed question for draft recovery", fresh: true, route: "explore", effort: "quick" },
  });
  const task = created.task;
  if (!task?.id) throw new Error("the seed message did not create a task");
  const title = task.title;
  await waitForPeople(base, a.token, "seed question for draft recovery", 1);

  if (!(await Bun.file(CHROME).exists())) throw new Error(`Chrome not found at ${CHROME}; set CHROME_PATH to a Chromium executable`);
  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  await run(base, a.token, b.token, a.device.id, task.id, title, note);
  console.log("all draft recovery browser probes passed");
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  for (const line of logs.slice(-40)) console.error(line);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  const stopped = await stopChild();
  if (!stopped) console.error("warning: the probe daemon did not stop");
  if (!checkedRemove(home, homeIdentity)) process.exitCode = 1;
}

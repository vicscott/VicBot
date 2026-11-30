#!/usr/bin/env bun
/**
 * Reusable browser probe for the durable outbox.
 *
 *   bun scripts/outbox-browser.mjs
 *
 * It starts a throwaway loopback daemon with local trust disabled and real paired devices, then
 * drives system Chrome through the failure modes that unit tests cannot cover: offline queue,
 * lost-response uncertainty, offline retry of an uncertain item, re-pairing, a send/discard race,
 * IndexedDB unavailable, and concurrent queue insertion from two tabs.
 *
 * This is deliberately outside `bun test`: it needs a browser and is slower than the unit suite.
 * It uses fresh temporary homes and loopback only. It never touches an existing daemon.
 */
import { chromium } from "playwright-core";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PREFIX = "vicbot-outbox-browser-";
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

async function personRows(base, token, text) {
  const rows = await api(base, "/v1/thread", { token });
  return rows.filter((row) => row.author === "person" && typeof row.text === "string" && row.text.includes(text));
}

async function waitForPeople(base, token, text, count, ms = 8_000) {
  const end = Date.now() + ms;
  let last = 0;
  while (Date.now() < end) {
    last = (await personRows(base, token, text)).length;
    if (last === count) return;
    await Bun.sleep(100);
  }
  throw new Error(`expected ${count} person row(s) containing ${JSON.stringify(text)}, saw ${last}`);
}

async function boot(page, base) {
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.locator("#input").waitFor({ state: "visible" });
  await page.waitForFunction(() => !!document.querySelector("#send"));
}

async function send(page, text) {
  await page.locator("#input").fill(text);
  await page.locator("#send").click();
}

async function outboxText(page) {
  return page.locator("#outbox").innerText();
}

async function waitOutbox(page, matcher, ms = 8_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page.locator("#outbox").isVisible().catch(() => false)) {
      const text = await outboxText(page);
      if (matcher.test(text)) return text;
    }
    await Bun.sleep(80);
  }
  throw new Error(`outbox did not match ${matcher}: ${await outboxText(page).catch(() => "<not visible>")}`);
}

async function waitOutboxGone(page, ms = 10_000) {
  await page.locator("#outbox").waitFor({ state: "hidden", timeout: ms });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function newContext(tokens, initExtra = null) {
  const context = await browser.newContext({ viewport: { width: 980, height: 1000 } });
  if (initExtra) await context.addInitScript(initExtra);
  await context.addInitScript(({ token }) => {
    if (!localStorage.getItem("vicbot.token")) localStorage.setItem("vicbot.token", token);
  }, { token: tokens });
  return context;
}

async function testOfflineAndLost(base, token) {
  const context = await newContext(token);
  try {
    const page = await context.newPage();
    await boot(page, base);
    await page.evaluate(() =>
      Promise.race([
        navigator.serviceWorker?.ready.then(() => true) ?? Promise.resolve(false),
        new Promise((resolve) => setTimeout(() => resolve(false), 5_000)),
      ]),
    );
    // A first online reload lets the worker control this page and fill the shell cache.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });

    await context.setOffline(true);
    await send(page, "offline probe");
    await waitOutbox(page, /Not sent/i);
    assert((await page.locator("#input").inputValue()) === "", "composer was not cleared after the durable outbox write");
    assert((await personRows(base, token, "offline probe")).length === 0, "an offline message reached the daemon");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#input").waitFor({ state: "visible" });
    await waitOutbox(page, /Not sent/i);
    await context.setOffline(false);
    await page.locator("#outbox-list button", { hasText: "Retry" }).click();
    await waitOutboxGone(page);
    await waitForPeople(base, token, "offline probe", 1);

    let drop = true;
    const handler = async (route) => {
      const post = route.request().postData() ?? "";
      if (drop && post.includes('"type":"say"')) {
        drop = false;
        await route.fetch();
        await route.abort("failed");
        return;
      }
      await route.continue();
    };
    await page.route("**/v1/events", handler);
    await send(page, "lost response probe");
    await waitOutbox(page, /Delivery unknown/i);
    await waitForPeople(base, token, "lost response probe", 1);
    await page.unroute("**/v1/events", handler);

    await context.setOffline(true);
    await page.locator("#outbox-list button", { hasText: "Retry" }).click();
    await Bun.sleep(300);
    const offlineText = await outboxText(page);
    assert(/Delivery unknown/i.test(offlineText), `offline retry relabeled the uncertain item: ${offlineText}`);
    assert(!/Not sent/i.test(offlineText), `offline retry showed an attempted message as not sent: ${offlineText}`);
    await context.setOffline(false);
    await page.locator("#outbox-list button", { hasText: "Retry" }).click();
    await waitOutboxGone(page);
    await waitForPeople(base, token, "lost response probe", 1);

    let malformed = true;
    const malformedHandler = async (route) => {
      const post = route.request().postData() ?? "";
      if (malformed && post.includes('"type":"say"')) {
        malformed = false;
        await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        return;
      }
      await route.continue();
    };
    await page.route("**/v1/events", malformedHandler);
    await send(page, "malformed reply probe");
    await waitOutbox(page, /Delivery unknown/i);
    assert((await personRows(base, token, "malformed reply probe")).length === 0, "a malformed reply reached the daemon");
    await page.unroute("**/v1/events", malformedHandler);
    await page.locator("#outbox-list button", { hasText: "Retry" }).click();
    await waitOutboxGone(page);
    await waitForPeople(base, token, "malformed reply probe", 1);
    console.log("ok  offline queue, offline reload, lost response, malformed reply, uncertain offline retry");
  } finally {
    await context.close();
  }
}

async function testInFlightDiscard(base, token) {
  const context = await newContext(token);
  try {
    const page = await context.newPage();
    await boot(page, base);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const handler = async (route) => {
      const post = route.request().postData() ?? "";
      if (post.includes('"type":"say"')) {
        await gate;
      }
      await route.continue();
    };
    await page.route("**/v1/events", handler);
    await send(page, "discard race probe");
    await waitOutbox(page, /Sending/i);
    const discard = page.locator("#outbox-list button", { hasText: "Discard" });
    assert(await discard.isDisabled(), "Discard was enabled while this page was sending");

    const other = await context.newPage();
    await boot(other, base);
    await other.locator("#outbox").waitFor({ state: "visible" });
    const otherDiscard = other.locator("#outbox-list button", { hasText: "Discard" });
    assert(await otherDiscard.isDisabled(), "another tab could discard a row that was in flight");
    await other.close();

    release();
    await waitOutboxGone(page);
    await waitForPeople(base, token, "discard race probe", 1);
    await page.unroute("**/v1/events", handler);
    console.log("ok  discard is disabled during an in-flight send, including in another tab");
  } finally {
    await context.close();
  }
}

async function testCompletionCleanupConflict(base, token) {
  const context = await newContext(token);
  try {
    const page = await context.newPage();
    await boot(page, base);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const handler = async (route) => {
      const post = route.request().postData() ?? "";
      if (post.includes('"type":"say"')) await gate;
      await route.continue();
    };
    await page.route("**/v1/events", handler);
    await send(page, "cleanup conflict probe");
    await waitOutbox(page, /Sending/i);

    const rowId = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open("vicbot-outbox", 1);
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("items", "readwrite");
            const objects = tx.objectStore("items");
            const all = objects.getAll();
            all.onerror = () => reject(all.error);
            all.onsuccess = () => {
              const row = all.result[0];
              if (!row) return reject(new Error("no outbox row to advance"));
              objects.put({ ...row, revision: row.revision + 1, state: "uncertain", error: "newer tab state", updatedAt: Date.now() });
              tx.oncomplete = () => resolve(row.id);
              tx.onerror = () => reject(tx.error);
            };
          };
        }),
    );
    assert(typeof rowId === "string" && rowId.length > 0, "could not read the claimed outbox row");
    release();
    await waitForPeople(base, token, "cleanup conflict probe", 1);
    await waitOutbox(page, /newer tab state/i, 12_000);
    assert((await page.locator("#outbox").isVisible()), "the accepted send deleted a newer row from another tab");
    await page.unroute("**/v1/events", handler);
    console.log("ok  successful cleanup removes only its own revision and preserves a newer row");
  } finally {
    await context.close();
  }
}

async function testOrphanedSendingRecovery(base, token) {
  const context = await newContext(token);
  try {
    const first = await context.newPage();
    await boot(first, base);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const handler = async (route) => {
      const post = route.request().postData() ?? "";
      if (post.includes('"type":"say"')) await gate;
      await route.continue().catch(() => undefined);
    };
    await first.route("**/v1/events", handler);
    await send(first, "orphan recovery probe");
    await waitOutbox(first, /Sending/i);
    await first.close();
    release();
    await Bun.sleep(300);

    const second = await context.newPage();
    await boot(second, base);
    await waitOutbox(second, /Delivery unknown/i);
    await second.locator("#outbox-list button", { hasText: "Retry" }).click();
    await waitOutboxGone(second);
    await waitForPeople(base, token, "orphan recovery probe", 1);
    console.log("ok  a later page that owns the lock recovers a closed page's sending row as unknown");
  } finally {
    await context.close();
  }
}

async function testStorageUnavailable(base, token) {
  const context = await newContext(token, () => {
    IDBFactory.prototype.open = function open() {
      throw new Error("IndexedDB disabled by the outbox browser probe");
    };
  });
  try {
    const page = await context.newPage();
    let accept = false;
    let sayRequests = 0;
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const url = new URL(request.url());
      if (url.pathname !== "/v1/events") return;
      if ((request.postData() ?? "").includes('"type":"say"')) sayRequests++;
    });
    page.on("dialog", async (dialog) => {
      if (accept) await dialog.accept();
      else await dialog.dismiss();
    });
    await boot(page, base);
    await page.locator("#outbox-title", { hasText: "Outbox unavailable" }).waitFor();

    await send(page, "storage fallback probe");
    await page.getByText("Your message was not sent; it is still in the box.").waitFor();
    assert((await page.locator("#input").inputValue()) === "storage fallback probe", "declining the direct send lost the draft");
    assert((await personRows(base, token, "storage fallback probe")).length === 0, "declining the direct send still sent the message");
    assert(sayRequests === 0, `declining the direct send still issued ${sayRequests} say request(s)`);

    accept = true;
    await page.locator("#send").click();
    await waitForPeople(base, token, "storage fallback probe", 1);
    assert(sayRequests === 1, `accepted direct send issued ${sayRequests} say request(s)`);
    assert((await page.locator("#input").inputValue()) === "", "accepted direct send did not clear the composer");
    console.log("ok  storage failure stops first, then sends once only after explicit consent");
  } finally {
    await context.close();
  }
}

async function testRepair(base, tokenA, tokenB) {
  const context = await newContext(tokenA);
  try {
    const original = await context.newPage();
    await boot(original, base);
    await context.setOffline(true);
    await send(original, "repair probe");
    await waitOutbox(original, /Not sent/i);
    await context.setOffline(false);

    // The original tab stays open with its cached metadata. A second tab changes the shared token,
    // exactly as a re-pair would; the original tab must not replay the old item under the new device.
    const other = await context.newPage();
    await boot(other, base);
    await other.evaluate((token) => localStorage.setItem("vicbot.token", token), tokenB);
    await original.locator("#outbox-list button", { hasText: "Retry" }).click();
    await waitOutbox(original, /Needs attention/i);
    assert((await personRows(base, tokenA, "repair probe")).length === 0, "the original tab replayed the old device's message");
    assert((await personRows(base, tokenB, "repair probe")).length === 0, "the original tab replayed the old device's message under the new token");
    await other.close();
    console.log("ok  a second-tab re-pair blocks replay from the original tab instead of using the new device");
  } finally {
    await context.close();
  }
}

async function testSimultaneousRetry(base, token) {
  const context = await newContext(token);
  try {
    const one = await context.newPage();
    await boot(one, base);
    await context.setOffline(true);
    await send(one, "simultaneous retry probe");
    await waitOutbox(one, /Not sent/i);
    await context.setOffline(false);

    const two = await context.newPage();
    await boot(two, base);
    await waitOutbox(two, /Not sent/i);
    await Promise.all([
      one.locator("#outbox-list button", { hasText: "Retry" }).click().catch(() => undefined),
      two.locator("#outbox-list button", { hasText: "Retry" }).click().catch(() => undefined),
    ]);
    await waitForPeople(base, token, "simultaneous retry probe", 1);
    await Bun.sleep(600);
    assert((await personRows(base, token, "simultaneous retry probe")).length === 1, "simultaneous Retry created a second message");
    console.log("ok  two tabs racing Retry produce exactly one message");
  } finally {
    await context.close();
  }
}

async function testSimultaneousRetryWithoutLocks(base, token) {
  const context = await newContext(token, () => {
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
  });
  try {
    const one = await context.newPage();
    await boot(one, base);
    await context.setOffline(true);
    await send(one, "no-locks retry probe");
    await waitOutbox(one, /Not sent/i);
    await context.setOffline(false);

    const two = await context.newPage();
    await boot(two, base);
    await waitOutbox(two, /Not sent/i);
    await Promise.all([
      one.locator("#outbox-list button", { hasText: "Retry" }).click().catch(() => undefined),
      two.locator("#outbox-list button", { hasText: "Retry" }).click().catch(() => undefined),
    ]);
    await waitForPeople(base, token, "no-locks retry probe", 1);
    await Bun.sleep(600);
    assert((await personRows(base, token, "no-locks retry probe")).length === 1, "retry without Web Locks created a second message");
    console.log("ok  without Web Locks the IndexedDB revision claim still prevents a duplicate");
  } finally {
    await context.close();
  }
}

async function testCredentialPinning(base, tokenA, tokenB, deviceB) {
  const context = await newContext(tokenA);
  try {
    const page = await context.newPage();
    await boot(page, base);
    await context.setOffline(true);
    await send(page, "pinned credential probe");
    await waitOutbox(page, /Not sent/i);
    await context.setOffline(false);

    let intercepted;
    const seen = new Promise((resolve) => (intercepted = resolve));
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let sentAuthorization = null;
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const url = new URL(request.url());
      if (url.pathname !== "/v1/events") return;
      if ((request.postData() ?? "").includes('"type":"say"')) sentAuthorization = request.headers()["authorization"] ?? null;
    });
    const handler = async (route) => {
      const response = await route.fetch();
      intercepted();
      await gate;
      await route.fulfill({ response });
    };
    await page.route("**/v1/meta", handler);
    await page.locator("#outbox-list button", { hasText: "Retry" }).click();
    await seen;

    const other = await context.newPage();
    await boot(other, base);
    await other.evaluate((token) => localStorage.setItem("vicbot.token", token), tokenB);
    await api(base, `/v1/devices/${encodeURIComponent(deviceB)}/revoke`, { method: "POST", token: tokenA });
    release();

    await waitOutboxGone(page);
    await waitForPeople(base, tokenA, "pinned credential probe", 1);
    assert(sentAuthorization === `Bearer ${tokenA}`, `the POST used ${sentAuthorization ?? "no credential"} after the token changed`);
    const revoked = await fetch(`${base}/v1/meta`, { headers: { authorization: `Bearer ${tokenB}` } });
    assert(revoked.status === 401, `the revoked device token still worked: ${revoked.status}`);
    await other.close();
    await page.unroute("**/v1/meta", handler);
    console.log("ok  a token change after the identity response cannot redirect the send to the new device");
  } finally {
    await context.close();
  }
}

async function testComposerDuringWrite(base, token) {
  const context = await newContext(token, () => {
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
          if (window.__delayOutboxComplete) setTimeout(() => fn.call(this, event), 900);
          else fn.call(this, event);
        });
      },
    });
  });
  try {
    const page = await context.newPage();
    await boot(page, base);
    await page.evaluate(() => (window.__delayOutboxComplete = true));
    await context.setOffline(true);
    await send(page, "composer edit probe");
    await Bun.sleep(150);
    await page.locator("#input").fill("new draft survives");
    await waitOutbox(page, /Not sent/i);
    assert((await page.locator("#input").inputValue()) === "new draft survives", "the queued send erased a draft typed while IndexedDB was writing");
    await context.setOffline(false);
    await page.locator("#outbox-list button", { hasText: "Retry" }).click();
    await waitOutboxGone(page, 15_000);
    await waitForPeople(base, token, "composer edit probe", 1);
    assert((await page.locator("#input").inputValue()) === "new draft survives", "the completed send erased a newer draft");
    console.log("ok  a draft typed while the outbox write was delayed survives the send");
  } finally {
    await context.close();
  }
}

async function testConcurrentQueue(base, token) {
  const context = await newContext(token);
  try {
    const one = await context.newPage();
    const two = await context.newPage();
    await boot(one, base);
    await boot(two, base);
    await context.setOffline(true);
    const queueMany = async (page, prefix) => {
      for (let i = 0; i < 11; i++) {
        await page.locator("#input").fill(`${prefix} ${i}`);
        await page.locator("#send").click();
        await page.waitForFunction(() => !document.querySelector("#send").disabled, undefined, { timeout: 4_000 }).catch(() => undefined);
      }
    };
    await Promise.all([queueMany(one, "tab-a"), queueMany(two, "tab-b")]);
    const count = await one.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open("vicbot-outbox", 1);
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("items", "readonly");
            const all = tx.objectStore("items").getAll();
            all.onsuccess = () => resolve(all.result.length);
            all.onerror = () => reject(all.error);
          };
        }),
    );
    assert(count === 20, `two tabs inserted ${count} rows; the hard limit is 20`);
    console.log("ok  concurrent inserts from two tabs stop at the transactional queue limit");
  } finally {
    await context.close();
  }
}

async function main() {
  home = mkdtempSync(join(tmpdir(), PREFIX));
  homeIdentity = lstatSync(home);
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const codeA = pairingCode(home);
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

  const a = await api(base, "/v1/devices/pair", { method: "POST", body: { code: codeA, name: "outbox A" } });
  const tokenA = a.token;
  const codeB = await api(base, "/v1/devices/code", { method: "POST", token: tokenA, body: { scope: "full" } });
  const b = await api(base, "/v1/devices/pair", { method: "POST", body: { code: codeB.code, name: "outbox B" } });
  const tokenB = b.token;

  if (!(await Bun.file(CHROME).exists())) throw new Error(`Chrome not found at ${CHROME}; set CHROME_PATH to a Chromium executable`);
  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  await testOfflineAndLost(base, tokenA);
  await testSimultaneousRetry(base, tokenA);
  await testSimultaneousRetryWithoutLocks(base, tokenA);
  await testInFlightDiscard(base, tokenA);
  await testCompletionCleanupConflict(base, tokenA);
  await testOrphanedSendingRecovery(base, tokenA);
  await testStorageUnavailable(base, tokenA);
  await testRepair(base, tokenA, tokenB);
  await testCredentialPinning(base, tokenA, tokenB, b.device.id);
  await testComposerDuringWrite(base, tokenA);
  await testConcurrentQueue(base, tokenA);
  console.log("all outbox browser probes passed");
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  if (logs.length) console.error(`--- daemon output (last ${Math.min(logs.length, 30)}) ---\n${logs.slice(-30).join("\n")}`);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  const stopped = await stopChild();
  if (stopped) checkedRemove(home, homeIdentity);
  else console.error(`daemon ${child?.pid ?? "?"} is still alive; leaving ${home} in place`);
}

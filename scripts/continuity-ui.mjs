// Run from the checkout with `node scripts/continuity-ui.mjs [screenshot-directory]`.
// A private fixture daemon and a clean browser context keep real conversations out of the run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchEgo, runInEgo } from "./ego-qa.mjs";
import console from "node:console";
runInEgo(import.meta.url);

const output = process.argv[2];
if (output) await mkdir(output, { recursive: true });
const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
const url = `http://127.0.0.1:${port}`;
await new Promise(resolve => socket.close(resolve));
const home = await mkdtemp(join(tmpdir(), 'vic-ui-'));
const daemon = spawn('bun', ['src/cli.ts', 'serve'], {
  env: { PATH: process.env.PATH, HOME: home, VICBOT_HOME: home, VICBOT_PORT: String(port),
    VICBOT_HARNESSES: 'null', VICBOT_NULL_DELAY_MS: '1500', VICBOT_TELEMETRY: '0' },
  stdio: 'inherit',
});
let browser;
try {
  for (let i = 0; i < 100; i++) {
    const health = await fetch(url + '/healthz').then(r => r.json()).catch(() => null);
    if (health && health.pid === daemon.pid) break;
    assert(i < 99 && daemon.exitCode === null, 'Fixture did not start');
    await delay(100);
  }
  browser = await launchEgo();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const shot = async name => {
    if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  };
  await page.goto(url);
  await page.waitForSelector('.home-dashboard');
  await page.click('#nav-btn');
  await page.waitForSelector('#sidebar', { state: 'hidden' });
  await page.click('#nav-btn');
  await page.waitForSelector('#sidebar');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.fill('#input', '@null #null:long 比较三组队列的样本和数据来源');
  await page.click('#send');
  await page.click('#running-btn');
  const panel = await page.locator('#running-list').boundingBox();
  assert(panel && panel.y + panel.height <= 844 && panel.x >= 0, 'Task popover outside viewport');
  await shot('running');
  await page.keyboard.press('Escape');
  // A long answer opens as an abstract: the control is there, the table is not. Then it opens, closes and
  // opens again — a disclosure that cannot be closed is not one, and the rest of this run reads it open.
  const more = page.locator('#thread .r-more[aria-expanded="false"]').last();
  await more.waitFor({ state: 'visible' });
  assert.equal(await page.locator('#thread table:visible').count(), 0, 'the abstract must not show the table');
  await shot('summary');
  await more.click();
  await page.waitForSelector('#thread table');
  await page.waitForSelector('.kw-summary');
  assert.equal(await page.locator('#thread .r-more[aria-expanded="false"]:visible, .kw-custom:visible, #tabbar:visible, .activity.ended:visible').count(), 0);
  await page.locator('#thread .r-more[aria-expanded="true"]').last().click();
  await page.waitForSelector('#thread table', { state: 'detached' });
  assert.equal(await page.locator('#thread table').count(), 0, 'collapsing must put the abstract back');
  await more.click();
  await page.waitForSelector('#thread table');
  assert(!(await page.innerText('#thread')).includes('Started #'));
  const metrics = await page.evaluate(() => Object.fromEntries(['thread', 'composer', 'input'].map(id => [id, document.getElementById(id).getBoundingClientRect().height])));
  console.log('390×844', metrics);
  assert(metrics.composer <= 56 && metrics.thread >= 844 * .75);
  await page.locator('#thread').evaluate(thread => thread.scrollTop = 0);
  await page.waitForSelector('#jump-latest');
  await shot('reading');
  await page.click('#jump-latest');
  await page.waitForSelector('#jump-latest', { state: 'hidden' });
  await page.click('.kw-summary');
  await page.waitForSelector('.kw-custom');
  await page.fill('.kw-custom', '临床队列');
  await page.click('.kw-actions .primary');
  await page.waitForSelector('.kw-offer.settled');
  await page.fill('#input', '保留草稿');
  await page.press('#input', 'Shift+Enter');
  assert((await page.locator('#composer').boundingBox()).height > metrics.composer);
  await page.click('#nav-btn');
  await page.click('#nav-list .home');
  await page.waitForSelector('.home-task-row');
  assert.equal(await page.locator('#thread .home-task-row').count(), 1);
  await shot('home-mobile');
  await page.click('.home-task-row');
  assert.equal((await page.inputValue('#input')).trim(), '保留草稿');
  await page.fill('#input', '');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click('#brand-home');
  await page.waitForSelector('.home-task-row');
  await shot('home-desktop');
  await page.click('.home-task-row');
  await page.waitForSelector('#thread table');
  await shot('chat-desktop');
  // A fresh fixture origin has no drafts or cached conversation. Use a cohort question
  // for short-term recall. Explicit paper queries can route to historical synthesis.
  const second = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true,
    colorScheme: 'dark', reducedMotion: 'reduce', locale: 'zh-CN' });
  second.on('pageerror', err => errors.push(err.message));
  second.setDefaultTimeout(5000);
  await second.goto(url);
  await second.waitForSelector('.home-task-row');
  await second.fill('#input', '上次比较三组队列的样本和数据来源，结论是什么？');
  const accepted = second.waitForResponse(r => r.url().endsWith('/v1/events') && r.request().postDataJSON()?.type === 'say');
  // The paint stage is measured here, in a browser, because it is the one number the server cannot
  // know: when the answer became visible to the person who asked.
  const paintedAt = await second.evaluate(() => performance.now());
  await second.click('#send');
  const result = await (await accepted).json();
  assert(result.answer?.pointer?.startsWith('topic:'), 'Expected a direct short-term answer, got ' + JSON.stringify({ keys: Object.keys(result), pointer: result.answer?.pointer, queued: result.queued, route: result.task?.route, meta: Object.keys(result.task?.meta ?? {}), goal: result.task?.goal?.slice(0,90) }));
  await second.waitForSelector('.lw-src-chip');
  const paintedMs = Math.round((await second.evaluate(() => performance.now())) - paintedAt);
  console.log(`  painted ${paintedMs} ms after send`);
  assert((await second.innerText('#thread')).includes('ABCD'));
  if (output) await second.screenshot({ path: join(output, 'recall.png') });
  // The source chip is a real way back to the message the answer came from, not a label.
  await second.click('.lw-src-chip');
  await second.waitForSelector('#thread .hl');
  assert.deepEqual(errors, []);
  console.log('UI smoke passed');
} finally {
  await browser?.close();
  if (daemon.exitCode === null && daemon.signalCode === null) {
    const exit = once(daemon, 'exit');
    daemon.kill('SIGTERM');
    await exit;
  }
  await rm(home, { recursive: true, force: true });
}

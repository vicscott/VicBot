import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgoDriver } from "../src/browser-ego";
import { BrowserError } from "../src/browser-url";

/**
 * The ego adapter is exercised against a stand-in `ego-browser` executable: CI has no ego lite app,
 * and the interesting contract is the script it sends and how it reads the answer back. Real page
 * behavior is covered by the manual end-to-end check recorded in docs/browser.md.
 */

const STUB = `#!/usr/bin/env bun
const script = await new Response(Bun.stdin.stream()).text();
await Bun.write(process.env.STUB_LOG, script);
const out = (value) => process.stderr.write("VICRESULT " + JSON.stringify(value) + "\\n");
if (process.env.STUB_FAIL === "1") {
  process.stderr.write("error: ego lite is not running\\n");
  process.exit(3);
}
if (script.includes("const frames = await page.evaluate")) {
  out({ url: "https://example.com/", title: "Example", frames: [{ url: "https://example.com/", text: "Hi", elements: [], truncated: false }] });
} else if (script.includes("page.goto")) {
  out({ url: "https://example.com/", title: "Example" });
} else if (script.includes("spaceId: task.spaceId")) {
  out({ spaceId: 7, page: "p1", url: "chrome://new-tab-page/", title: "New Tab" });
} else if (script.includes("task.pages()")) {
  out({ url: "https://example.com/", title: "Example", pages: [{ index: 0, url: "https://example.com/", title: "Example", active: true }] });
} else if (script.includes("const info = await page.info();") && script.includes("screenshot")) {
  out({ width: 960, height: 865 });
} else {
  out({ ok: true, found: true, label: "p1" });
}
`;

let dir = "";
let stub = "";
let log = "";
let previous: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-ego-"));
  stub = join(dir, "ego-browser");
  log = join(dir, "last-script.txt");
  writeFileSync(stub, STUB);
  chmodSync(stub, 0o755);
  previous = process.env.VICBOT_EGO_BROWSER;
  process.env.VICBOT_EGO_BROWSER = stub;
  process.env.STUB_LOG = log;
  delete process.env.STUB_FAIL;
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_EGO_BROWSER;
  else process.env.VICBOT_EGO_BROWSER = previous;
  delete process.env.STUB_LOG;
  delete process.env.STUB_FAIL;
  rmSync(dir, { recursive: true, force: true });
});

test("ego drives one task Space through the CLI and reads its answer", async () => {
  const driver = await createEgoDriver({ taskId: "t123" }, async host => {
    expect(host).toBe('example.com');
    return [{address:'93.184.216.34'}];
  });
  expect(readFileSync(log, "utf8")).toContain('createTaskSpace("vicbot-t123-');
  await driver.goto("https://example.com/");
  const script = readFileSync(log, "utf8");
  expect(script).toContain('useTaskSpace("vicbot-t123-');
  expect(script).toContain('page.goto("https://example.com/"');

  const snapshot = await driver.snapshot();
  expect(snapshot.title).toBe("Example");
  expect(snapshot.frames).toHaveLength(1);

  await driver.fill({ frame: 0, index: 3, label: "email", sensitive: null }, 'a "quoted" value');
  const fill = readFileSync(log, "utf8");
  // The page script is a JS source string, so quotes are escaped inside it.
  expect(fill).toContain('data-vicbot-ref=\\"e3\\"');
  expect(fill).toContain('\\"quoted\\"');
  expect(fill).toContain("clearFirst: true");

  const status = await driver.status();
  expect(status.pages[0]?.url).toBe("https://example.com/");
  await driver.handOff?.();
  expect(readFileSync(log, "utf8")).toContain("task.handOff()");
  await driver.resume?.();
  expect(readFileSync(log, "utf8")).toContain("takeOverTaskSpace");
  await driver.close();
  expect(readFileSync(log, "utf8")).toContain("task.finish");
});

test('a mixed public and private DNS response stops navigation before the CLI', async () => {
  const driver = await createEgoDriver({taskId:'mixed'}, async () => [{address:'93.184.216.34'},{address:'192.168.1.3'}]);
  const before = readFileSync(log, 'utf8');
  await expect(driver.goto('https://example.com/')).rejects.toThrow('resolves to a private address');
  expect(readFileSync(log, 'utf8')).toBe(before);
  await driver.close();
});

test("an ego failure is a BrowserError a task can report", async () => {
  process.env.STUB_FAIL = "1";
  await expect(createEgoDriver({ taskId: "t9" })).rejects.toBeInstanceOf(BrowserError);
});

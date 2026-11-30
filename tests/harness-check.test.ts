import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_LINE_MAX_BYTES, checkHarness } from "../src/harness/check";

const ROOT = join(import.meta.dir, "..");
const EXAMPLE = join(ROOT, "examples/harness-echo");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function make(manifest: unknown, main?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-check-"));
  dirs.push(dir);
  writeFileSync(join(dir, "harness.json"), JSON.stringify(manifest));
  if (main !== undefined) writeFileSync(join(dir, "main.ts"), main);
  return dir;
}

function main(body: string, prefix = "", promptCheck = true): string {
  return `import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("test 1.0.0"); process.exit(0); }
const write = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\\n");
${prefix}
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  let m: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    m = parsed as Record<string, unknown>;
  } catch { continue; }
  ${promptCheck ? 'if (m.t === "turn" && typeof m.prompt !== "string") { write({ t: "error", message: "turn prompt must be a string" }); continue; }' : ""}
  ${body}
}
`;
}

function plugin(id: string, body: string, prefix = "", promptCheck = true): string {
  return make(
    {
      id,
      name: id,
      protocol: "1.0",
      entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] },
      probe: ["--version"],
      routes: ["explore"],
    },
    main(body, prefix, promptCheck),
  );
}

test("the example plugin passes a full conformance check", async () => {
  const r = await checkHarness(EXAMPLE, { timeoutMs: 5000 });
  expect(r).toMatchObject({ id: "echo", name: "Echo (example plugin)", ok: true });
  expect(r.steps.map((s) => s.name)).toEqual(["manifest", "entry", "probe", "tolerance", "ready", "order", "turn", "approval", "stdout", "errors", "exit", "cleanup"]);
  expect(r.steps.every((s) => s.ok)).toBe(true);
  expect(r.steps.find((s) => s.name === "turn")!.detail).toContain("answer chunk");
});

test("a check can stop after the probe without running the plugin", async () => {
  const r = await checkHarness(EXAMPLE, { run: false });
  expect(r.ok).toBe(true);
  expect(r.steps.map((s) => s.name)).toEqual(["manifest", "entry", "probe"]);
});

test("an invalid manifest is rejected before any process starts", async () => {
  const dir = make({ id: "Bad Id", name: "bad", protocol: "1.0", entry: { kind: "stdio", cmd: ["bun"] }, routes: ["explore"] });
  const r = await checkHarness(dir);
  expect(r.ok).toBe(false);
  expect(r.steps).toHaveLength(1);
  expect(r.steps[0]).toMatchObject({ name: "manifest", ok: false });
});

test("a third-party in-process entry is refused", async () => {
  const dir = make({ id: "fake", name: "fake", protocol: "1.0", entry: { kind: "in-process", module: "null", cmd: ["null"] }, routes: ["explore"] });
  const r = await checkHarness(dir, { run: false });
  expect(r.ok).toBe(false);
  expect(r.steps.at(-1)).toMatchObject({ name: "entry", ok: false });
});

test("a missing command fails the probe and skips the run", async () => {
  const dir = make({ id: "missing", name: "missing", protocol: "1.0", entry: { kind: "stdio", cmd: ["vicbot-no-such-command"] }, probe: ["--version"], routes: ["explore"] });
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.map((s) => s.name)).toEqual(["manifest", "entry", "probe"]);
  expect(r.steps.at(-1)).toMatchObject({ name: "probe", ok: false });
});

test("a plugin that exits without a ready message fails the turn", async () => {
  const dir = make(
    {
      id: "silent",
      name: "silent",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] },
      probe: ["--version"],
      routes: ["explore"],
    },
    `console.log("not a protocol message");\nprocess.exit(0);\n`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "ready", ok: false }),
      expect.objectContaining({ name: "turn", ok: false }),
      expect.objectContaining({ name: "stdout", ok: false }),
      expect.objectContaining({ name: "exit", ok: true }),
    ]),
  );
});

test("a clean exit without done is not a passing turn", async () => {
  const dir = plugin(
    "nodone",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") { write({ t: "text", d: "answer" }); process.exit(0); }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: false, detail: "no done message" });
  expect(r.steps.find((s) => s.name === "exit")).toMatchObject({ ok: true });
});

test("a ready without a session id fails the protocol", async () => {
  const dir = plugin("nosession", `if (m.t === "hello") write({ t: "ready", session: "  " });`);
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "ready")).toMatchObject({ ok: false, detail: "ready had no session id" });
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: false });
});

test("output before ready fails the ordering check", async () => {
  const dir = plugin(
    "early",
    `if (m.t === "hello") { write({ t: "text", d: "early" }); write({ t: "ready", session: "s-1" }); }
  else if (m.t === "turn") { write({ t: "text", d: "answer" }); write({ t: "done", text: "" }); }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "order")).toMatchObject({ ok: false, detail: "output arrived before ready" });
});

test("an error event fails the check even after text and done", async () => {
  const dir = plugin(
    "witherror",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") { write({ t: "text", d: "answer" }); write({ t: "error", message: "boom" }); write({ t: "done", text: "" }); }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: true });
  expect(r.steps.find((s) => s.name === "errors")).toMatchObject({ ok: false, detail: "boom" });
});

test("non-JSON stdout fails the protocol even when the turn finishes", async () => {
  const dir = plugin(
    "noisy",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") { process.stdout.write("plain log line\\n"); write({ t: "text", d: "answer" }); write({ t: "done", text: "" }); }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "stdout")).toMatchObject({ ok: false });
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: true });
});

test("a hanging plugin is killed and fails the bounded turn", async () => {
  const started = Date.now();
  const dir = plugin("hangs", `if (m.t === "hello") write({ t: "ready", session: "s-1" });`);
  const r = await checkHarness(dir, { timeoutMs: 1000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "ready")).toMatchObject({ ok: true });
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: false });
  expect(r.steps.find((s) => s.name === "exit")).toMatchObject({ ok: false, detail: "did not finish within 1000ms" });
  expect(Date.now() - started).toBeLessThan(5000);
});
function processState(pid: number): string | null {
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="]);
  if (result.exitCode !== 0) return null;
  const text = result.stdout.toString().trim();
  return text ? text.split("\n")[0]!.trim() : null;
}

test.skipIf(process.platform === "win32")("a check timeout kills a plugin's child process too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-check-tree-"));
  dirs.push(dir);
  const pidFile = join(dir, "pids");
  const prefix = `import { writeFileSync } from "node:fs";\nconst g = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });\nwriteFileSync(${JSON.stringify(pidFile)}, g.pid + "\\n");`;
  writeFileSync(join(dir, "harness.json"), JSON.stringify({
    id: "tree-hang",
    name: "tree-hang",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] },
    probe: ["--version"],
    routes: ["explore"],
  }));
  writeFileSync(join(dir, "main.ts"), main(`if (m.t === "hello") write({ t: "ready", session: "s-1" });`, prefix));
  const r = await checkHarness(dir, { timeoutMs: 1000 });
  expect(r.ok).toBe(false);
  expect(existsSync(pidFile)).toBe(true);
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const state = processState(grandchild);
    if (state === null || state.startsWith("Z")) return;
    await Bun.sleep(20);
  }
  throw new Error("the check left its plugin descendant running");
});


if (process.platform !== "win32") {
  test("a command that disappears after the probe is reported as a spawn failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vicbot-check-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "harness.json"),
      JSON.stringify({
        id: "vanishes",
        name: "vanishes",
        protocol: "1.0",
        entry: { kind: "stdio", cmd: ["./run.sh"] },
        probe: ["--version"],
        routes: ["explore"],
      }),
    );
    writeFileSync(join(dir, "run.sh"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "vanishes 1.0"; rm -- "$0"; exit 0; fi\nexit 1\n', { mode: 0o755 });
    const r = await checkHarness(dir, { timeoutMs: 2000 });
    expect(r.ok).toBe(false);
    expect(r.steps.find((s) => s.name === "spawn")).toMatchObject({ ok: false });
    expect(r.steps.some((s) => s.name === "ready")).toBe(false);
  });
}

test("done followed by a nonzero exit fails the exit check", async () => {
  const dir = plugin(
    "badcode",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") { write({ t: "text", d: "answer" }); write({ t: "done", text: "" }); process.exit(1); }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: true });
  expect(r.steps.find((s) => s.name === "exit")).toMatchObject({ ok: false, detail: "process exited 1 after done and stdin close" });
});

test("done.text alone counts as the answer chunk", async () => {
  const dir = plugin(
    "donetext",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") write({ t: "done", text: "answer" });`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(true);
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: true, detail: "1 non-empty answer chunk(s) and done" });
});

test("an approval request is denied and the plugin can finish after the decision", async () => {
  const dir = plugin(
    "approval",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") write({ t: "approval", id: "a1", tool: "shell" });
  else if (m.t === "decision") {
    if (m.id === "a1" && m.allow === false) { write({ t: "text", d: "continued after denial" }); write({ t: "done", text: "" }); }
    else write({ t: "error", message: "unexpected decision" });
  }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 3000 });
  expect(r.ok).toBe(true);
  expect(r.steps.find((s) => s.name === "approval")).toMatchObject({ ok: true, detail: "1 request(s) denied under read-only policy" });
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: true });
});

test("an approval without a usable id fails without waiting for the timeout", async () => {
  const dir = plugin(
    "badapproval",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") write({ t: "approval", tool: "shell" });`,
  );
  const started = Date.now();
  const r = await checkHarness(dir, { timeoutMs: 5000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "approval")).toMatchObject({ ok: false, detail: "approval request had no usable id" });
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: false });
  expect(Date.now() - started).toBeLessThan(3000);
});

test("an invalid turn prompt that produces an answer fails tolerance", async () => {
  const dir = make(
    {
      id: "fixtureanswer",
      name: "fixtureanswer",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] },
      probe: ["--version"],
      routes: ["explore"],
    },
    main(`if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") write({ t: "done", text: "answer" });`, "", false),
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "tolerance")).toMatchObject({ ok: false, detail: "invalid turn prompt: produced done" });
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: true });
});

test("an error for an unknown message type fails tolerance", async () => {
  const dir = plugin(
    "unknownerror",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") write({ t: "done", text: "answer" });
  else if (m.t === "future-event") write({ t: "error", message: "unknown message" });`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "tolerance")).toMatchObject({ ok: false, detail: "unknown type: produced error" });
});

test("a plugin that dies on malformed JSON fails tolerance", async () => {
  const raw = `import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("test 1.0.0"); process.exit(0); }
const write = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\\n");
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const m = JSON.parse(line) as Record<string, unknown>;
  if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") write({ t: "done", text: "answer" });
}
`;
  const dir = make(
    {
      id: "crashjson",
      name: "crashjson",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] },
      probe: ["--version"],
      routes: ["explore"],
    },
    raw,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  const tolerance = r.steps.find((s) => s.name === "tolerance");
  expect(tolerance).toMatchObject({ ok: false });
  expect(tolerance?.detail).toContain("invalid JSON: the process exited");
});

test("an oversized protocol line fails stdout within the bound", async () => {
  const huge = PROTOCOL_LINE_MAX_BYTES + 1;
  const dir = plugin(
    "bigline",
    `if (m.t === "hello") { write({ t: "ready", session: "s-1" }); process.stdout.write("x".repeat(${huge}) + "\\n"); }`,
  );
  const started = Date.now();
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "stdout")).toMatchObject({ ok: false, detail: `a protocol line exceeded ${PROTOCOL_LINE_MAX_BYTES} bytes` });
  expect(Date.now() - started).toBeLessThan(8000);
});

test("an unterminated oversized protocol line fails stdout within the bound", async () => {
  const huge = PROTOCOL_LINE_MAX_BYTES + 1;
  const dir = plugin(
    "bigunterminated",
    `if (m.t === "hello") { write({ t: "ready", session: "s-1" }); process.stdout.write("x".repeat(${huge})); }`,
  );
  const started = Date.now();
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "stdout")).toMatchObject({ ok: false, detail: `a protocol line exceeded ${PROTOCOL_LINE_MAX_BYTES} bytes` });
  expect(Date.now() - started).toBeLessThan(8000);
});

test("a valid protocol line split across stdout chunks is reassembled", async () => {
  const dir = plugin(
    "splitlines",
    `if (m.t === "hello") {
    process.stdout.write('{"t":"re');
    setTimeout(() => process.stdout.write('ady","session":"s-1"}\\n'), 15);
  } else if (m.t === "turn") {
    process.stdout.write('{"t":"text","d":"ans');
    setTimeout(() => { process.stdout.write('wer"}\\n'); process.stdout.write('{"t":"done","text":""}\\n'); }, 15);
  }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 3000 });
  expect(r.ok).toBe(true);
  expect(r.steps.find((s) => s.name === "turn")).toMatchObject({ ok: true, detail: "1 non-empty answer chunk(s) and done" });
  expect(r.steps.find((s) => s.name === "stdout")).toMatchObject({ ok: true });
});

test.skipIf(process.platform === "win32")("an oversized output line kills the plugin tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-check-line-tree-"));
  dirs.push(dir);
  const pidFile = join(dir, "pids");
  const huge = PROTOCOL_LINE_MAX_BYTES + 1;
  const body = `if (m.t === "hello") { write({ t: "ready", session: "s-1" }); process.stdout.write("x".repeat(${huge}) + "\\n"); }`;
  const prefix = `import { appendFileSync } from "node:fs";\nconst g = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });\nappendFileSync(${JSON.stringify(pidFile)}, g.pid + "\\n");`;
  writeFileSync(join(dir, "harness.json"), JSON.stringify({
    id: "bigtree",
    name: "bigtree",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] },
    probe: ["--version"],
    routes: ["explore"],
  }));
  writeFileSync(join(dir, "main.ts"), main(body, prefix));
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "stdout")).toMatchObject({ ok: false });
  const pids = readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).map(Number);
  expect(pids.length).toBeGreaterThan(0);
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const alive = pids.filter((pid) => {
      const state = processState(pid);
      return state !== null && !state.startsWith("Z");
    });
    if (!alive.length) return;
    await Bun.sleep(20);
  }
  throw new Error("the oversized-output check left a plugin descendant running");
});

test("a turn that only answers after stdin closes is caught as late output", async () => {
  const dir = plugin(
    "lateanswer",
    `if (m.t === "hello") write({ t: "ready", session: "s-1" });
  else if (m.t === "turn") {
    if (typeof m.prompt === "string") write({ t: "done", text: "" });
    else process.stdin.on("end", () => { write({ t: "done", text: "late" }); setTimeout(() => {}, 50); });
  }`,
    "",
    false,
  );
  const r = await checkHarness(dir, { timeoutMs: 4000 });
  const tolerance = r.steps.find((s) => s.name === "tolerance");
  expect(tolerance).toMatchObject({ ok: false });
  expect(tolerance?.detail).toContain("late output after the fixtures");
  expect(tolerance?.detail).toContain("produced done");
});

test("the protocol line bound counts UTF-8 bytes, not characters", async () => {
  const chars = Math.floor(PROTOCOL_LINE_MAX_BYTES / 3) + 1;
  expect(chars).toBeLessThan(PROTOCOL_LINE_MAX_BYTES);
  expect(Buffer.byteLength("€".repeat(chars), "utf8")).toBeGreaterThan(PROTOCOL_LINE_MAX_BYTES);
  const dir = plugin(
    "multibyte",
    `if (m.t === "hello") { write({ t: "ready", session: "s-1" }); process.stdout.write("€".repeat(${chars}) + "\\n"); }`,
  );
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  expect(r.ok).toBe(false);
  expect(r.steps.find((s) => s.name === "stdout")).toMatchObject({ ok: false, detail: `a protocol line exceeded ${PROTOCOL_LINE_MAX_BYTES} bytes` });
});

test("a fixture session that floods short lines is stopped at the aggregate bound", async () => {
  const dir = plugin(
    "spam",
    `if (m.t === "hello") {
    write({ t: "ready", session: "s-1" });
    for (let i = 0; i < 200; i++) write({ t: "error", message: "spam" });
  }`,
  );
  const started = Date.now();
  const r = await checkHarness(dir, { timeoutMs: 2000 });
  const tolerance = r.steps.find((s) => s.name === "tolerance");
  expect(tolerance).toMatchObject({ ok: false });
  expect(tolerance?.detail).toContain("fixture stdout exceeded");
  expect(Date.now() - started).toBeLessThan(8000);
});

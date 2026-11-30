import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readVerdict } from "../src/engine/verdict";
import { parseManifest } from "../src/harness/manifest";
import { loadHarnesses, resolveEntry, setHarnesses } from "../src/harness/registry";
import { create } from "../src/harness/stdio";
import type { HarnessPolicy } from "../src/harness/types";

const ROOT = resolve(import.meta.dir, "..");
const EXAMPLE = join(ROOT, "examples/harness-echo");

const policy: HarnessPolicy = {
  trust: "read",
  sandbox: "read-only",
  tools: "read",
  approvals: "never",
  thinking: "low",
  network: false,
  web: false,
  maxToolCalls: 10,
  maxMinutes: 1,
  maxCost: 1,
};

afterEach(() => setHarnesses([]));

function pluginDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-plugin-"));
  cpSync(EXAMPLE, dir, { recursive: true });
  return dir;
}

test("the example plugin completes a turn through the stdio protocol", async () => {
  const dir = pluginDir();
  const manifest = resolveEntry(parseManifest(JSON.parse(readFileSync(join(dir, "harness.json"), "utf8"))), dir);
  const run = create(manifest).spawn({ runId: "r1", cwd: dir, system: null, prompt: "hello plugin", policy, resume: null, sessionDir: dir });
  const kinds: string[] = [];
  const texts: string[] = [];
  for await (const event of run.events) {
    kinds.push(event.kind);
    if (event.kind === "text") texts.push(event.text);
  }
  expect(kinds).toContain("session");
  expect(texts.join(" ")).toContain("Echo: hello plugin");
  expect(readVerdict(dir, 0, texts.join(" ")).verdict).toMatchObject({ decision: "pass" });
});

test("the stdio adapter forwards harness-reported sources with validated fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-source-"));
  writeFileSync(
    join(dir, "main.ts"),
    `import { createInterface } from "node:readline";
const write = (m) => console.log(JSON.stringify(m));
let proto = "";
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const m = JSON.parse(line);
  if (m.t === "hello") {
    proto = String(m.protocol);
    write({ t: "ready", session: "src-1" });
  } else if (m.t === "turn") {
    write({ t: "text", d: "protocol " + proto });
    write({ t: "source", url: "https://example.com/paper#top", title: "  A   paper  ", span: "  quoted   span  ", accessedAt: 1700000000000, tool: "fetch" });
    write({ t: "source", url: "https://example.com/bad-time", accessedAt: 42 });
    write({ t: "source", url: "https://example.com/long", title: "x".repeat(400), span: "y".repeat(1200), accessedAt: Date.now() + 864000000 });
    write({ t: "source", title: "no url" });
    write({ t: "done", text: "" });
  }
}
`,
  );
  const manifest = parseManifest({
    id: "src",
    name: "source plugin",
    protocol: "1.3",
    entry: { kind: "stdio", cmd: [process.execPath, "run", join(dir, "main.ts")] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
  const run = create(manifest).spawn({ runId: "r_src", cwd: dir, system: null, prompt: "find a source", policy, resume: null, sessionDir: dir });
  const sources = [];
  const texts: string[] = [];
  for await (const event of run.events) {
    if (event.kind === "source") sources.push(event);
    if (event.kind === "text") texts.push(event.text);
  }

  expect(texts).toContain("protocol 1.3");
  expect(sources).toHaveLength(3);
  expect(sources[0]).toEqual({
    kind: "source",
    url: "https://example.com/paper#top",
    title: "A paper",
    span: "quoted span",
    accessedAt: 1700000000000,
    tool: "fetch",
  });
  expect(sources[1]!.url).toBe("https://example.com/bad-time");
  expect(sources[1]!.accessedAt).toBeUndefined();
  expect(sources[2]!.title).toHaveLength(300);
  expect(sources[2]!.span).toHaveLength(1000);
  expect(sources[2]!.accessedAt).toBeUndefined();
});

test("the stdio adapter never masks a malformed cost as unreported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cost-"));
  writeFileSync(
    join(dir, "main.ts"),
    `import { createInterface } from "node:readline";
const write = (m) => console.log(JSON.stringify(m));
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const m = JSON.parse(line);
  if (m.t === "hello") write({ t: "ready", session: "cost-1" });
  else if (m.t === "turn") {
    write({ t: "usage", in: 1, out: 2, cacheRead: 3, cost: "100" });
    write({ t: "usage", in: 4, out: 5, cacheRead: 6 });
    write({ t: "usage", in: 7, out: 8, cacheRead: 9, cost: 0.5, costReported: false });
    write({ t: "usage", in: 10, out: 11, cacheRead: 12, cost: 0.25 });
    write({ t: "done", text: "ok" });
  }
}
`,
  );
  const manifest = parseManifest({
    id: "cost",
    name: "cost plugin",
    protocol: "1.3",
    entry: { kind: "stdio", cmd: [process.execPath, "run", join(dir, "main.ts")] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
  const run = create(manifest).spawn({ runId: "r_cost", cwd: dir, system: null, prompt: "spend", policy, resume: null, sessionDir: dir });
  const seen = [];
  for await (const event of run.events) if (event.kind === "usage") seen.push(event);

  expect(seen).toHaveLength(4);
  // A present but non-numeric cost stays "reported" so validation can stop the run.
  expect(seen[0]!.costReported).toBe(true);
  expect(Number.isNaN(seen[0]!.cost)).toBe(true);
  // No cost field is unknown, not free.
  expect(seen[1]!.costReported).toBe(false);
  // An explicit opt-out wins even when a number is present.
  expect(seen[2]!.costReported).toBe(false);
  expect(seen[2]!.cost).toBe(0.5);
  expect(seen[3]!.costReported).toBe(true);
  expect(seen[3]!.cost).toBe(0.25);
});

test("loadHarnesses discovers the plugin, probes it, and resolves its relative command", async () => {
  const dir = pluginDir();
  const previous = process.env.VICBOT_HARNESSES;
  process.env.VICBOT_HARNESSES = "echo";
  try {
    const found = await loadHarnesses([dir]);
    expect(found.map((h) => h.manifest.id)).toEqual(["echo"]);
    expect(found[0]!.available).toBe(true);
    expect(found[0]!.manifest.entry.cmd[2]).toBe(join(dir, "main.ts"));
  } finally {
    if (previous === undefined) delete process.env.VICBOT_HARNESSES;
    else process.env.VICBOT_HARNESSES = previous;
  }
});

test("resolveEntry resolves paths but leaves code and URLs alone", () => {
  const code = 'require("node:fs").writeFileSync("/tmp/x", "1")';
  const codeManifest = parseManifest({
    id: "code",
    name: "code",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: [process.execPath, "-e", code] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
  expect(resolveEntry(codeManifest, "/tmp/plugin").entry.cmd[2]).toBe(code);

  const scriptManifest = parseManifest({
    id: "script",
    name: "script",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: ["bun", "run", "scripts/agent.ts"] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
  expect(resolveEntry(scriptManifest, "/tmp/plugin").entry.cmd[2]).toBe("/tmp/plugin/scripts/agent.ts");
});

test("the documented <name>/harness.json folder layout is discovered", async () => {
  const root = mkdtempSync(join(tmpdir(), "vicbot-harness-"));
  cpSync(EXAMPLE, join(root, "echo"), { recursive: true });
  const previous = process.env.VICBOT_HARNESSES;
  process.env.VICBOT_HARNESSES = "echo";
  try {
    const found = await loadHarnesses([root]);
    expect(found.map((h) => h.manifest.id)).toEqual(["echo"]);
    expect(found[0]!.available).toBe(true);
    expect(found[0]!.manifest.entry.cmd[2]).toBe(join(root, "echo", "main.ts"));
  } finally {
    if (previous === undefined) delete process.env.VICBOT_HARNESSES;
    else process.env.VICBOT_HARNESSES = previous;
  }
});

test("a user-directory in-process manifest is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-harness-"));
  writeFileSync(
    join(dir, "fake.json"),
    JSON.stringify({ id: "null", name: "fake", protocol: "1.0", entry: { kind: "in-process", module: "null", cmd: ["null"] }, routes: ["explore"], roles: ["worker"] }),
  );
  const previous = process.env.VICBOT_HARNESSES;
  process.env.VICBOT_HARNESSES = "null";
  try {
    expect(await loadHarnesses([dir])).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.VICBOT_HARNESSES;
    else process.env.VICBOT_HARNESSES = previous;
  }
});

test("a duplicate harness id loads once, from the first directory", async () => {
  const first = pluginDir();
  const second = pluginDir();
  const previous = process.env.VICBOT_HARNESSES;
  process.env.VICBOT_HARNESSES = "echo";
  try {
    const found = await loadHarnesses([first, second]);
    expect(found).toHaveLength(1);
    expect(found[0]!.manifest.entry.cmd[2]).toBe(join(first, "main.ts"));
  } finally {
    if (previous === undefined) delete process.env.VICBOT_HARNESSES;
    else process.env.VICBOT_HARNESSES = previous;
  }
});

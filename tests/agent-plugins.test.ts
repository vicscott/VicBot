import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installHarness, planHarnessInstall } from "../src/harness/install";
import { parseManifest } from "../src/harness/manifest";
import { create as stdioCreate } from "../src/harness/stdio";
import type { HarnessPolicy, Manifest, RunSpec } from "../src/harness/types";
import type { VEvent } from "../src/types";

const ROOT = resolve(import.meta.dir, "..");
const savedPath = process.env.PATH;
let root = "";
let bin = "";

const policy = (tools: HarnessPolicy["tools"]): HarnessPolicy => ({
  trust: "read",
  sandbox: "read-only",
  tools,
  approvals: "never",
  thinking: "low",
  network: false,
  web: false,
  maxToolCalls: tools === "none" ? 0 : 10,
  maxMinutes: 2,
  maxCost: 1,
});

function spec(tools: HarnessPolicy["tools"]): RunSpec {
  return { runId: "r1", cwd: join(root, "work"), system: null, prompt: "do it", policy: policy(tools), resume: null, sessionDir: join(root, "sessions") };
}

function plugin(id: "codex" | "deepseek"): { dir: string; manifest: Manifest } {
  const dir = join(ROOT, "plugins", "agents", id);
  const manifest = parseManifest(JSON.parse(readFileSync(join(dir, "harness.json"), "utf8")));
  // Use the test's Bun explicitly rather than requiring `bun` on PATH.
  return { dir, manifest: { ...manifest, entry: { kind: "stdio", cmd: [process.execPath, join(dir, "main.ts")] } } };
}

async function collect(handle: ReturnType<ReturnType<typeof stdioCreate>["spawn"]>, timeoutMs = 10_000): Promise<VEvent[]> {
  const events: VEvent[] = [];
  const timer = setTimeout(() => handle.kill(), timeoutMs);
  try {
    for await (const event of handle.events) events.push(event);
  } finally {
    clearTimeout(timer);
  }
  return events;
}

const fakeCodex = `#!/usr/bin/env bun
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
if (process.env.FAKE_CODEX_TOUCH) require("node:fs").writeFileSync(process.env.FAKE_CODEX_TOUCH, process.argv.slice(2).join(" "));
if (process.env.FAKE_CODEX_PROMPT) require("node:fs").writeFileSync(process.env.FAKE_CODEX_PROMPT, prompt);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "thread.started", thread_id: "thread-1" });
out({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "codex answer" } });
out({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 3, cached_input_tokens: 1 } });
process.exit(0);
`;
const fakeDsh = `#!/usr/bin/env bun
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
if (process.env.FAKE_DSH_TOUCH) require("node:fs").writeFileSync(process.env.FAKE_DSH_TOUCH, process.argv.slice(2).join(" "));
if (process.env.FAKE_DSH_PROMPT) require("node:fs").writeFileSync(process.env.FAKE_DSH_PROMPT, prompt);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "session", session: { sessionId: "ds-1" } });
out({ type: "text", text: "dsh answer" });
out({ type: "final", answer: "dsh answer" });
process.exit(0);
`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-agent-plugin-"));
  bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, "work"), { recursive: true });
  writeFileSync(join(bin, "codex"), fakeCodex);
  writeFileSync(join(bin, "dsh"), fakeDsh);
  chmodSync(join(bin, "codex"), 0o755);
  chmodSync(join(bin, "dsh"), 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
});

afterEach(() => {
  process.env.PATH = savedPath;
  delete process.env.FAKE_CODEX_TOUCH;
  delete process.env.FAKE_DSH_TOUCH;
  delete process.env.FAKE_CODEX_PROMPT;
  delete process.env.FAKE_DSH_PROMPT;
  rmSync(root, { recursive: true, force: true });
});

test('production registry excludes CLIs that always bring their own native tools',async()=>{
  const {nativeToolConflict}=await import('../src/harness/registry');
  for(const id of ['codex','deepseek'] as const)expect(nativeToolConflict(plugin(id).manifest)).toContain('Code Mode');
  expect(nativeToolConflict({id:'pi',entry:{kind:'in-process',module:'pi',cmd:[]}})).toBeNull();
});

test("both optional plugins install under their preserved ids", () => {
  const userDir = join(root, "user-harness");
  mkdirSync(userDir);
  for (const id of ["codex", "deepseek"] as const) {
    const { dir, manifest } = plugin(id);
    // Declaring host tools is what lets the executor offer a bounded project context on a run.
    expect(manifest.capabilities.hostTools).toBe(true);
    const plan = planHarnessInstall(dir, { dir: userDir });
    expect(plan.problems).toEqual([]);
    expect(plan.id).toBe(id);
    expect(installHarness(dir, { dir: userDir }).id).toBe(id);
  }
});

test("the Codex plugin drives codex exec and preserves its native thread cursor", async () => {
  const { manifest } = plugin("codex");
  const handle = stdioCreate(manifest).spawn(spec("read"));
  const events = await collect(handle);
  // The handshake has a generated id; Codex's thread.started replaces it with the resumable cursor.
  expect(events.filter((event) => event.kind === "session").map((event) => event.id).at(-1)).toBe("thread-1");
  expect(handle.sessionId()).toBe("thread-1");
  expect(events.find((event) => event.kind === "text")).toMatchObject({ kind: "text", text: "codex answer" });
  expect(events.find((event) => event.kind === "usage")).toMatchObject({ input: 10, output: 3, cacheRead: 1, costReported: false });
  // The stdio adapter terminates a plugin after `done`; the exit is observed, its signal is not a failure.
  expect(events.at(-1)?.kind).toBe("exit");
});

test("the DeepSeek plugin drives dsh and reports its native session", async () => {
  const { manifest } = plugin("deepseek");
  const events = await collect(stdioCreate(manifest).spawn(spec("read")));
  expect(events.filter((event) => event.kind === "session").map((event) => event.id).at(-1)).toBe("ds-1");
  expect(events.find((event) => event.kind === "text")).toMatchObject({ kind: "text", text: "dsh answer" });
  // The stdio adapter terminates a plugin after `done`; the exit is observed, its signal is not a failure.
  expect(events.at(-1)?.kind).toBe("exit");
});

test("both plugins ask for one bounded project context and pass it to the CLI", async () => {
  for (const id of ["codex", "deepseek"] as const) {
    const promptFile = join(root, `${id}-prompt`);
    process.env[id === "codex" ? "FAKE_CODEX_PROMPT" : "FAKE_DSH_PROMPT"] = promptFile;
    const calls: unknown[] = [];
    const hostTools = {
      names: ["memory_search", "project_context"],
      call(name: string, input: unknown) {
        calls.push({ name, input });
        return JSON.stringify({ ok: true, tool: name, level: "project", result: { label: "Alpha", decisions: [{ title: "keep the cohort scoped" }] } });
      },
    };
    const events = await collect(stdioCreate(plugin(id).manifest).spawn({ ...spec("read"), hostTools }));
    // Only project_context is requested: no note body, conversation row or personal memory tool.
    expect(calls).toEqual([{ name: "project_context", input: { limit: 5 } }]);
    const prompt = readFileSync(promptFile, "utf8");
    expect(prompt).toContain("Authorized project context from the host");
    expect(prompt).toContain("keep the cohort scoped");
    expect(prompt.endsWith("do it")).toBe(true);
    const trace=events.filter(event=>event.kind==='tool');
    expect(trace.map(event=>[event.name,event.phase])).toEqual([['codemode','start'],['project_context','start'],['project_context','end'],['codemode','end']]);
    expect(trace[1]?.parentToolCallId).toBe(trace[0]?.id);
  }
});

test("a denied or unavailable project context does not fail the run or reach the CLI", async () => {
  const promptFile = join(root, "denied-prompt");
  process.env.FAKE_CODEX_PROMPT = promptFile;
  const denied = { names: ["project_context"], call() { throw new Error("the permission to read organized knowledge was withdrawn"); } };
  const events = await collect(stdioCreate(plugin("codex").manifest).spawn({ ...spec("read"), hostTools: denied }));
  expect(readFileSync(promptFile, "utf8")).toBe("do it");
  expect(events.find((event) => event.kind === "text")).toMatchObject({ kind: "text", text: "codex answer" });
  // A host that advertises a different tool set gets no request invented on its behalf.
  const unrelated = { names: ["knowledge_query"], call() { throw new Error("must not be called"); } };
  const quiet = await collect(stdioCreate(plugin("codex").manifest).spawn({ ...spec("read"), hostTools: unrelated }));
  expect(quiet.some((event) => event.kind === "tool")).toBe(false);
});

test("a no-tools run never launches an optional agent CLI or requests a host tool", async () => {
  for (const id of ["codex", "deepseek"] as const) {
    const touch = join(root, `${id}-ran`);
    process.env[id === "codex" ? "FAKE_CODEX_TOUCH" : "FAKE_DSH_TOUCH"] = touch;
    const events = await collect(stdioCreate(plugin(id).manifest).spawn(spec("none")));
    expect(events.find((event) => event.kind === "error")).toMatchObject({ kind: "error" });
    expect(events.some((event) => event.kind === "text")).toBe(false);
    expect(events.some((event) => event.kind === "tool")).toBe(false);
    expect(existsSync(touch)).toBe(false);
  }
});

test("a knowledge-only run stays closed instead of exposing the CLI's own tools", async () => {
  for (const id of ["codex", "deepseek"] as const) {
    const touch = join(root, `${id}-knowledge-ran`);
    process.env[id === "codex" ? "FAKE_CODEX_TOUCH" : "FAKE_DSH_TOUCH"] = touch;
    let called = false;
    const hostTools = { names: ["project_context"], call() { called = true; return "{}"; } };
    const events = await collect(stdioCreate(plugin(id).manifest).spawn({ ...spec("knowledge"), hostTools }));
    expect(events.find((event) => event.kind === "error")).toMatchObject({ kind: "error", text: expect.stringContaining("knowledge-only") });
    expect(called).toBe(false);
    expect(existsSync(touch)).toBe(false);
  }
});

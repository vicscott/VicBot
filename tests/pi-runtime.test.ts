import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HOME } from "../src/config";
import { parseManifest } from "../src/harness/manifest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { create, piDriver, piSdkEnv, piSdkProbe, piWorkerCommand, PI_SDK_VERSION } from "../src/harness/pi";
import { line, parseWorkerLine, parseStart, wireSpec } from "../src/harness/pi-protocol";
import { spawnJsonl } from "../src/harness/proc";
import { piSdkEvents, promptCheck, summaryInPayload, chatCompactionSettings } from "../src/harness/pi-worker";

test('payload check inspects only the last user text and returns no content', () => {
  const secret='synthetic sensitive message';
  expect(promptCheck({messages:[{role:'user',content:secret},{role:'user',content:'other'}]},secret)).toBe('different');
  expect(promptCheck({input:[{role:'user',content:[{type:'input_text',text:secret}]}]},secret)).toBe('matched');
  expect(promptCheck({contents:[{role:'user',parts:[{text:secret},{text:'other'}]}]},secret)).toBe('unknown');
  expect(promptCheck({messages:[{role:'assistant',content:secret}]},secret)).toBe('unknown');
  expect(parseWorkerLine({t:'prompt_check',state:'matched',text:secret})).toEqual({t:'prompt_check',state:'matched'});
  expect(parseWorkerLine({t:'prompt_check',state:secret})).toBeNull();
});
import type { HarnessPolicy, RunSpec } from "../src/harness/types";
import type { VEvent } from "../src/types";

const ROOT = join(import.meta.dir, "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(ROOT, "harness", "pi.json"), "utf8")));
const savedWorker = process.env.VICBOT_PI_WORKER;
const savedDriver = process.env.VICBOT_PI_DRIVER;
const savedKey = process.env.OPENAI_API_KEY;
let root = "";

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

function spec(over: Partial<RunSpec> = {}): RunSpec {
  return { runId: "r1", cwd: join(root, "work"), system: "stable context", prompt: "do the task", policy: policy("read"), resume: null, sessionDir: join(root, "sessions"), ...over };
}

/** A worker that speaks the private protocol; it lets these tests pin the host side without a model. */
const fakeWorker = String.raw`
import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const mode = process.env.FAKE_PI_MODE || "steady";
let started = false;
let knowledge = false;
const input = createInterface({ input: process.stdin, terminal: false });
input.on("line", (raw) => {
  let m; try { m = JSON.parse(raw); } catch { return; }
  if (m.t === "start") {
    started = true;
    knowledge = m.spec.knowledge === true;
    const gateway=m.spec.gateway ? {...m.spec.gateway,callable:[]} : undefined;
    const tools=mode==='unexpected-tool'?['bash']:gateway?.readers.length?['codemode']:[];
    out({ t: 'ready',session:m.spec.resume || 'native-fake',resumed:!!m.spec.resume,tools,gateway });
    if (mode === "observe") {
      out({ t: "event", event: { kind: "notice", text: JSON.stringify({
        home: process.env.HOME, cwd: process.cwd(), agent: process.env.PI_CODING_AGENT_DIR,
        openai: process.env.OPENAI_API_KEY ?? null, modelToken: process.env.VICBOT_MODEL_TOKEN ?? null,
        dotted: process.env.LEAKED_FROM_TASK_DOTENV ?? null,
        task: process.env.VICBOT_TASK_ID ?? null, resume: m.spec.resume, knowledge: m.spec.knowledge,
        tools: m.spec.policy.tools } ) } });
    }

    if (mode === "abort") return;
    if (mode === "knowledge" && knowledge) {
      out({ t: "knowledge_request", id: "k1", query: "what is remembered?" });
      return;
    }
    out({ t: "event", event: { kind: "text", text: "answer" } });
    out({ t: "event", event: { kind: "usage", input: 10, output: 2, cacheRead: 1, cost: 0.01, costReported: true } });
    out({ t: "done", final: "answer" });
    setTimeout(() => process.exit(0), 5);
  } else if (m.t === "knowledge_result") {
    out({ t: "event", event: { kind: "text", text: "knowledge:" + (m.ok ? m.result : "error") } });
    out({ t: "done", final: "knowledge" });
    setTimeout(() => process.exit(0), 5);
  } else if (m.t === "abort") {
    out({ t: "done" });
    setTimeout(() => process.exit(0), 5);
  }
});
input.on("close", () => { if (!started) process.exit(0); });
`;

async function collect(handle: ReturnType<ReturnType<typeof create>["spawn"]>, timeoutMs = 10_000): Promise<VEvent[]> {
  const events: VEvent[] = [];
  const timer = setTimeout(() => handle.kill(), timeoutMs);
  try {
    for await (const event of handle.events) events.push(event);
  } finally {
    clearTimeout(timer);
  }
  return events;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-pi-runtime-"));
  mkdirSync(join(root, "work"), { recursive: true });
  writeFileSync(join(root, "work", ".env"), "LEAKED_FROM_TASK_DOTENV=should-not-be-read\n");
  const worker = join(root, "fake-pi-worker.ts");
  writeFileSync(worker, fakeWorker);
  process.env.VICBOT_PI_WORKER = worker;
  delete process.env.VICBOT_PI_DRIVER;
  delete process.env.OPENAI_API_KEY;
});

afterEach(() => {
  if (savedWorker === undefined) delete process.env.VICBOT_PI_WORKER;
  else process.env.VICBOT_PI_WORKER = savedWorker;
  if (savedDriver === undefined) delete process.env.VICBOT_PI_DRIVER;
  else process.env.VICBOT_PI_DRIVER = savedDriver;
  if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedKey;
  rmSync(root, { recursive: true, force: true });
});

test("the SDK is the default driver and the CLI is an explicit compatibility path", () => {
  expect(piDriver()).toBe("sdk");
  process.env.VICBOT_PI_DRIVER = "cli";
  expect(piDriver()).toBe("cli");
  process.env.VICBOT_PI_DRIVER = "sdk";
  expect(piDriver()).toBe("sdk");
  const probe = piSdkProbe();
  expect(probe.available).toBe(true);
  expect(probe.version).toContain(PI_SDK_VERSION);
  const dependency = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  expect(dependency.dependencies["@earendil-works/pi-coding-agent"]).toBe(PI_SDK_VERSION);
});

test("the worker env is isolated and task grants are the only additions", async () => {
  process.env.OPENAI_API_KEY = "host-secret-must-not-leak";
  const handle = create(manifest).spawn(spec({ env: { FAKE_PI_MODE: "observe", VICBOT_TASK_ID: "t1" } }));
  // The child environment is captured synchronously at spawn. Restore the test process immediately
  // so a concurrently running test file never observes this fixture key.
  if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedKey;
  const events = await collect(handle);
  const notice = events.find((event) => event.kind === "notice");
  expect(notice?.kind).toBe("notice");
  const observed = JSON.parse((notice as { text: string }).text) as Record<string, unknown>;
  expect(observed.openai).toBeNull();
  expect(observed.modelToken).toBeNull();
  expect(observed.dotted).toBeNull();
  expect(observed.task).toBe("t1");
  expect(typeof observed.home).toBe("string");
  expect(observed.home).not.toBe(homedir());
  // The child runs in its disposable HOME, not the task folder, so Bun cannot load a task .env or bunfig.
  expect(String(observed.cwd)).not.toBe(join(root, "work"));
  expect(String(observed.cwd)).toContain("vicbot-pi-home-");
  expect(String(observed.cwd).endsWith(String(observed.home).split("/").at(-1)!)).toBe(true);
  expect(String(observed.agent)).toStartWith(join(HOME, "pi", "agent"));
  expect(events.find((event) => event.kind === "session")).toMatchObject({ id: "native-fake", state: "live" });
  expect(events.at(-1)).toEqual({ kind: "exit", code: 0 });
});

test("a resumed native id is passed through and reported by the worker", async () => {
  const handle = create(manifest).spawn(spec({ resume: "native-existing", env: { FAKE_PI_MODE: "observe" } }));
  expect(handle.sessionId()).toBe("native-existing");
  const events = await collect(handle);
  expect(events.find((event) => event.kind === "session")).toMatchObject({ id: "native-existing", state: "live" });
  const notice = JSON.parse((events.find((event) => event.kind === "notice") as { text: string }).text) as Record<string, unknown>;
  expect(notice.resume).toBe("native-existing");
});

test("a no-tools run is sent as no tools and cannot carry a knowledge grant", async () => {
  const events = await collect(create(manifest).spawn(spec({ policy: policy("none"), knowledgeQuery: () => "note", env: { FAKE_PI_MODE: "observe" } })));
  const notice = JSON.parse((events.find((event) => event.kind === "notice") as { text: string }).text) as Record<string, unknown>;
  expect(notice.tools).toBe("none");
  expect(notice.knowledge).toBe(false);
});

test('the retired knowledge_request never calls a host callback outside Code Mode', async () => {
  const seen: string[] = [];
  const events = await collect(
    create(manifest).spawn(
      spec({
        knowledgeQuery: (query) => {
          seen.push(query);
          return "remembered evidence";
        },
        env: { FAKE_PI_MODE: "knowledge" },
      }),
    ),
  );
  expect(seen).toEqual([]);
  expect(events.filter((event) => event.kind === "text").map((event) => event.text)).toContain("knowledge:error");
});

test("a worker that enables a tool the policy did not grant is stopped before it reports a session", async () => {
  const events = await collect(create(manifest).spawn(spec({ policy: policy("none"), env: { FAKE_PI_MODE: "unexpected-tool" } })));
  expect(events.some((event) => event.kind === "session")).toBe(false);
  expect(events.find((event) => event.kind === "error")?.kind).toBe("error");
  expect((events.find((event) => event.kind === "error") as { text: string }).text).toContain("bash");
});

test("kill asks Pi to abort and still observes an exit", async () => {
  const handle = create(manifest).spawn(spec({ env: { FAKE_PI_MODE: "abort" } }));
  const iterator = handle.events[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first.value).toMatchObject({ kind: "session", id: "native-fake" });
  handle.kill();
  const rest: VEvent[] = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    rest.push(next.value);
  }
  expect(rest.at(-1)).toEqual({ kind: "exit", code: 0 });
});

test('a long resumed chat uses the native threshold and cannot reduce the safety reserve for small models',()=>{
  const chat={...wireSpec(spec({resume:'chat',compactChat:true}),false)};
  expect(parseStart({t:'start',spec:chat})?.compactChat).toBeTrue();
  expect(chatCompactionSettings(chat,128000)).toEqual({reserveTokens:128000-32768,keepRecentTokens:8192});
  for(const other of [{...chat,resume:null},{...chat,compactChat:false},{...chat,policy:{...chat.policy,trust:'workspace' as const}}])
    expect(chatCompactionSettings(other,128000)).toBeUndefined();
  for(const size of [32000,0,NaN,Infinity]) expect(chatCompactionSettings(chat,size)).toBeUndefined();
  expect(parseStart({t:'start',spec:{...chat,compactChat:'true'}})).toBeNull();
});

test('a summary is attributed only to an actual earlier context message, without copying text into the receipt',()=>{
  const secret='only in the earlier summary';
  const rendered=`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${secret}\n</summary>`;
  const rows=[{role:'user',content:[{type:'input_text',text:rendered}]},{role:'user',content:'new question'}];
  const digest=summaryInPayload({input:rows},secret,'new question');
  expect(digest).toBe(new Bun.CryptoHasher('sha256').update(secret).digest('hex'));
  for(const messages of [rows.slice(1),rows.slice().reverse(),[{role:'assistant',content:rendered},rows[1]],
    [{role:'user',content:'earlier user mentioned '+secret},rows[1]],
    [{role:'user',content:secret}],[rows[0],{role:'user',content:'other'}]])expect(summaryInPayload({messages},secret,'new question')).toBeUndefined();
  expect(parseWorkerLine({t:'prompt_check',state:'matched',summarySha256:digest,text:secret})).toEqual({t:'prompt_check',state:'matched',summarySha256:digest});
  expect(parseWorkerLine({t:'prompt_check',state:'matched',summarySha256:secret})).toBeNull();
  expect(parseWorkerLine({t:'prompt_check',state:'different',summarySha256:digest})).toBeNull();
});

test('native compaction usage is counted once without exposing its summary as an answer',()=>{
  const result={summary:'synthetic only',usage:{input:87,cacheRead:11,cacheWrite:7,output:14,cost:{total:0.02}}};
  expect(piSdkEvents({type:'compaction_end',result,aborted:false} as never)).toEqual([{kind:'usage',input:105,output:14,cacheRead:11,cost:0.02,costReported:true}]);
  expect(piSdkEvents({type:'compaction_end',aborted:true} as never)).toEqual([]);
  expect(piSdkEvents({type:'entry_appended',entry:{type:'compaction',...result}} as never)).toEqual([]);
});

test("SDK events map to one authoritative text, usage delta and tool lifecycle", () => {
  const events = piSdkEvents({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "final answer" },
        { type: "thinking", thinking: "why" },
      ],
      usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, cost: { total: 0.25 } },
      model: "anthropic/claude",
    },
  } as never);
  expect(events).toContainEqual({ kind: "text", text: "final answer" });
  expect(events).toContainEqual({ kind: "thinking", text: "why" });
  expect(events).toContainEqual({ kind: "usage", input: 115, output: 20, cacheRead: 10, cost: 0.25, costReported: true, model: "anthropic/claude" });
  expect(piSdkEvents({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "x" } } as never)).toEqual([
    { kind: "tool", id: "c1", name: "read", input: '{"path":"x"}', phase: "start" },
  ]);
  expect(piSdkEvents({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false } as never)).toEqual([
    { kind: "tool", id: "c1", name: "read", input: "", phase: "end", ok: true },
  ]);
});

test("protocol validation refuses a malformed start or ready line", () => {
  expect(parseStart({ t: "start", spec: { runId: "r", cwd: "/tmp", system: null, prompt: "p", policy: { tools: "none" }, resume: null, sessionDir: "/s", knowledge: true } })).toMatchObject({ knowledge: false });
  expect(parseStart({ t: "start", spec: { runId: "r", cwd: "/tmp", system: null, prompt: "p", policy: { tools: "read" }, resume: null, sessionDir: "/s", knowledge: true } })).toBeNull();
  expect(parseStart({ t: "start", spec: { runId: "r", cwd: "/tmp", system: null, prompt: "", policy: { tools: "read" }, resume: null, sessionDir: "/s" } })).toBeNull();
  expect(parseWorkerLine({ t: "ready", session: "s", resumed: true, tools: ["read"] })).toMatchObject({ tools: ["read"] });
  expect(parseWorkerLine({ t: "ready", session: "", resumed: true })).toBeNull();
});

describe("the real SDK worker", () => {
  test("starts in the isolated agent directory and fails closed without credentials", async () => {
    delete process.env.VICBOT_PI_WORKER;
    const events = await collect(create(manifest).spawn(spec({ policy: policy("none") })));
    expect(events.find((event) => event.kind === "session")).toMatchObject({ state: "live" });
    expect(events.some((event) => event.kind === "text")).toBe(false);
    expect(events.find((event) => event.kind === "error")).toBeTruthy();
    expect(events.at(-1)).toMatchObject({ kind: "exit", code: 1 });
    expect(existsSync(join(HOME, "pi", "agent"))).toBe(true);
  }, 30_000);

  test("enables exactly the tools the policy granted", async () => {
    delete process.env.VICBOT_PI_WORKER;
    const prepared = piSdkEnv(spec({ policy: policy("none") }));
    const proc = spawnJsonl(piWorkerCommand(), { cwd: prepared.home, keepStdin: true, env: prepared.env, exactEnv: true });
    try {
      proc.write(line({ t: "start", spec: wireSpec(spec({ policy: policy("none") }), false) }));
      let ready: { tools?: string[] } | null = null;
      for await (const raw of proc.lines) {
        const message = parseWorkerLine(raw);
        if (message?.t === "ready") {
          ready = message;
          break;
        }
      }
      expect(ready?.tools).toEqual([]);
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(prepared.home, { recursive: true, force: true });
    }
  }, 30_000);

  test("a knowledge policy exposes only codemode", async () => {
    delete process.env.VICBOT_PI_WORKER;
    const prepared = piSdkEnv(spec({ policy: policy("knowledge") }));
    const proc = spawnJsonl(piWorkerCommand(), { cwd: prepared.home, keepStdin: true, env: prepared.env, exactEnv: true });
    try {
      proc.write(line({ t: "start", spec: wireSpec(spec({ policy: policy("knowledge") }), true) }));
      let ready: { tools?: string[] } | null = null;
      for await (const raw of proc.lines) {
        const message = parseWorkerLine(raw);
        if (message?.t === "ready") {
          ready = message;
          break;
        }
      }
      expect(ready?.tools).toEqual(['codemode']);
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(prepared.home, { recursive: true, force: true });
    }
  }, 30_000);

  test("resumes exactly the named native session inside the task's directory", async () => {
    delete process.env.VICBOT_PI_WORKER;
    const cwd = join(root, "work");
    const sessionDir = join(root, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const manager = SessionManager.create(cwd, sessionDir);
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "earlier turn" }], timestamp: Date.now() } as never);
    const native = manager.getSessionId();
    expect(existsSync(manager.getSessionFile()!)).toBe(true);
    const events = await collect(create(manifest).spawn(spec({ resume: native, policy: policy("none") })));
    expect(events.find((event) => event.kind === "session")).toMatchObject({ id: native, state: "live" });
    expect(events.find((event) => event.kind === "session")).not.toHaveProperty("note");
  }, 30_000);

  test("a cursor from another task's session directory is not resumed", async () => {
    delete process.env.VICBOT_PI_WORKER;
    const cwd = join(root, "work");
    const otherDir = join(root, "other-sessions");
    mkdirSync(otherDir, { recursive: true });
    const manager = SessionManager.create(cwd, otherDir);
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "other task" }], timestamp: Date.now() } as never);
    const foreign = manager.getSessionId();
    const events = await collect(create(manifest).spawn(spec({ resume: foreign, policy: policy("none") })));
    const session = events.find((event) => event.kind === "session");
    expect(session).toMatchObject({ state: "live" });
    expect((session as { id: string }).id).not.toBe(foreign);
    expect((session as { note?: string }).note).toContain("missing from this task's session directory");
  }, 30_000);
});

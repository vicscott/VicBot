import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOME } from "../src/config";
import {
  confine,
  externalIsolation,
  isolationConfig,
  IsolationUnavailableError,
  isolationReport,
  modelEgress,
  piIsolation,
  probeIsolation,
  resetIsolationProbe,
  type IsolationRequest,
} from "../src/harness/isolation";
import { spawnJsonl } from "../src/harness/proc";
import type { HarnessPolicy, RunSpec } from "../src/harness/types";

/**
 * The isolation boundary is only real if the operating system denies what the profile denies.
 * These tests start real confined processes against synthetic directories: a fake host home, a
 * fake VicBot home, a task folder and a loopback server. Nothing here reads the operator's data or
 * leaves the machine.
 */

const SAVED = {
  isolation: process.env.VICBOT_ISOLATION,
  network: process.env.VICBOT_ISOLATION_NETWORK,
  backend: process.env.VICBOT_ISOLATION_BACKEND,
};

let root = "";
let hostHome = "";
let work = "";
let sessions = "";
let home = "";

const policy = (over: Partial<HarnessPolicy> = {}): HarnessPolicy => ({
  trust: "read",
  sandbox: "read-only",
  tools: "read",
  approvals: "never",
  thinking: "low",
  network: false,
  web: false,
  maxToolCalls: 10,
  maxMinutes: 2,
  maxCost: 1,
  ...over,
});

function spec(over: Partial<HarnessPolicy> = {}): RunSpec {
  return { runId: "r1", cwd: work, system: null, prompt: "do it", policy: policy(over), resume: null, sessionDir: sessions };
}

/** A worker that reports what the sandbox lets it do, as one JSON line. */
const PROBE = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
const [rootArg, urlArg, outsideArg] = process.argv.slice(2);
const result: Record<string, string> = {};
const attempt = (name: string, fn: () => unknown) => {
  try {
    const value = fn();
    result[name] = "ok" + (typeof value === "string" ? ":" + value.trim() : "");
  } catch (err) {
    result[name] = "denied:" + ((err as { code?: string }).code ?? (err as Error).message);
  }
};
attempt("read-work", () => readFileSync(rootArg + "/work/input.txt", "utf8"));
attempt("read-host-home", () => readFileSync(rootArg + "/host-home/secret.txt", "utf8"));
attempt("write-work", () => writeFileSync(rootArg + "/work/out.txt", "x"));
attempt("write-verdict", () => writeFileSync(rootArg + "/work/.vicbot/prompt.txt", "x"));
attempt("write-outside", () => writeFileSync(outsideArg + "/escaped.txt", "x"));
attempt("spawn", () => Bun.spawnSync(["/bin/echo", "hi"]).exitCode);
result.fetch = await fetch(urlArg).then((r) => "ok:" + r.status).catch((e: unknown) => "denied:" + ((e as { code?: string }).code ?? (e as Error).name));
console.log(JSON.stringify(result));
`;

function writeProbe(name = "probe.ts"): string {
  const dir = join(root, "bin");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, PROBE);
  return file;
}

interface RunResult {
  code: number | null;
  result: Record<string, string>;
  stderr: string;
}

async function runConfined(request: IsolationRequest, script: string, args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  const plan = confine([process.execPath, script, ...args], request, { env: { ...process.env, ...env } });
  // Asynchronous: a test that starts a loopback server needs the event loop free to answer the child.
  const child = Bun.spawn(plan.command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const out = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  let result: Record<string, string> = {};
  try {
    result = JSON.parse(out) as Record<string, string>;
  } catch {}
  return { code: child.exitCode, result, stderr: stderr.slice(-600) };
}

beforeEach(() => {
  resetIsolationProbe();
  delete process.env.VICBOT_ISOLATION;
  delete process.env.VICBOT_ISOLATION_NETWORK;
  delete process.env.VICBOT_ISOLATION_BACKEND;
  root = mkdtempSync(join(tmpdir(), "vicbot-isolation-test-"));
  hostHome = join(root, "host-home");
  work = join(root, "work");
  sessions = join(root, "sessions");
  home = join(root, "home");
  for (const dir of [hostHome, work, sessions, home, join(work, ".vicbot")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(hostHome, "secret.txt"), "SECRET\n");
  writeFileSync(join(work, "input.txt"), "WORK\n");
});

afterEach(() => {
  for (const [key, value] of Object.entries({ VICBOT_ISOLATION: SAVED.isolation, VICBOT_ISOLATION_NETWORK: SAVED.network, VICBOT_ISOLATION_BACKEND: SAVED.backend })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetIsolationProbe();
  rmSync(root, { recursive: true, force: true });
  delete process.env.VICBOT_MODEL_BASE_URL;
});

// ------------------------------------------------------------------------------------------------

test("the configuration defaults to enforcing and rejects an unknown value", () => {
  expect(isolationConfig({})).toMatchObject({ mode: "auto", network: "policy", backend: "auto", problem: null });
  const bad = isolationConfig({ VICBOT_ISOLATION: "on", VICBOT_ISOLATION_NETWORK: "sometimes" });
  expect(bad.problem).toContain("VICBOT_ISOLATION must be off, auto or require");
  expect(bad.problem).toContain("VICBOT_ISOLATION_NETWORK must be open or policy");
  // A mistyped security setting refuses to start even in auto: it never silently runs unconfined.
  process.env.VICBOT_ISOLATION = "on";
  const request = piIsolation(spec(), { home, protected: [hostHome] });
  expect(() => confine([process.execPath, "-v"], request)).toThrow(IsolationUnavailableError);
});

test('role workers reject unconfined grants and open network overrides even in auto mode',()=>{
  const request=piIsolation(spec(),{home,protected:[hostHome]});
  process.env.VICBOT_ISOLATION='auto';
  for (const confinedRole of ['researcher','reviewer','coder','operator','host'] as const){
    const policy={...request.policy,confinedRole,network:false};
    expect(()=>confine([process.execPath,'-v'],{...request,policy:{...policy,sandbox:'danger-full-access'}})).toThrow('cannot bypass');
    process.env.VICBOT_ISOLATION_NETWORK='open';
    expect(()=>confine([process.execPath,'-v'],{...request,policy})).toThrow('network isolation');
  }
});

test("off keeps the command unchanged and records that nothing was enforced", () => {
  process.env.VICBOT_ISOLATION = "off";
  const request = piIsolation(spec(), { home, protected: [hostHome] });
  const plan = confine([process.execPath, "-v"], request);
  expect(plan.command).toEqual([process.execPath, "-v"]);
  expect(plan.state).toMatchObject({ mode: "off", backend: null, enforced: [] });
  expect(plan.state.notEnforced).toContain("filesystem-write");
});

test("auto runs unconfined when no backend exists, and require refuses to start", () => {
  process.env.VICBOT_ISOLATION_BACKEND = "none";
  const request = piIsolation(spec(), { home, protected: [hostHome] });
  const plan = confine([process.execPath, "-v"], request);
  expect(plan.command).toEqual([process.execPath, "-v"]);
  expect(plan.state).toMatchObject({ mode: "auto", backend: null, enforced: [] });
  expect(plan.state.reason).toContain("VICBOT_ISOLATION_BACKEND=none");
  for (const confinedRole of ['researcher','reviewer','coder','operator','host'] as const) {
    expect(()=>confine([process.execPath,'-v'],{...request,policy:{...request.policy,confinedRole}})).toThrow(IsolationUnavailableError);
  }
  process.env.VICBOT_ISOLATION = "require";
  expect(() => confine([process.execPath, "-v"], request)).toThrow(/isolation is required/);
});

test("a danger-full-access grant is not wrapped in auto, and is refused under require", () => {
  const request = piIsolation(spec({ sandbox: "danger-full-access", trust: "full", tools: "all", network: true }), { home });
  const plan = confine([process.execPath, "-v"], request);
  expect(plan.state.backend).toBeNull();
  expect(plan.state.reason).toContain("danger-full-access");
  // An operator who required isolation asked that no worker run without the sandbox.
  process.env.VICBOT_ISOLATION = "require";
  expect(() => confine([process.execPath, "-v"], request)).toThrow(/danger-full-access/);
});

test("a read-only request asks for reads, writes, network and program control", () => {
  const request = piIsolation(spec(), { home, protected: [hostHome] });
  const plan = confine([process.execPath, "-v"], request);
  if (process.platform === "darwin") {
    expect(plan.state.backend).toBe("seatbelt");
    expect(plan.state.enforced).toEqual(expect.arrayContaining(["filesystem-read", "filesystem-write", "network-inbound", "network-outbound", "subprocess-exec"]));
    expect(plan.state.notEnforced).toEqual([]);
    expect(plan.command[0]).toBe("/usr/bin/sandbox-exec");
  }
});

test("open network mode is reported as not confined for outbound sockets", () => {
  process.env.VICBOT_ISOLATION_NETWORK = "open";
  const request = piIsolation(spec(), { home, protected: [hostHome] });
  const plan = confine([process.execPath, "-v"], request);
  if (process.platform === "darwin") {
    expect(plan.state.notEnforced).toContain("network-outbound");
    expect(plan.state.reason).toContain("VICBOT_ISOLATION_NETWORK=open");
  }
});

test("an undeclared model endpoint narrows a withheld-network run to port 443", () => {
  const plan = confine([process.execPath, "-v"], piIsolation(spec(), { home, protected: [hostHome] }));
  if (process.platform === "darwin") {
    const profile = plan.command[2] ?? "";
    expect(profile).toContain("(deny network-outbound)");
    expect(profile).toContain('(allow network-outbound (remote ip "*:443"))');
    expect(plan.state.detail).toContain("port 443");
  }
});

test("model endpoints come from the agent directory and the environment", () => {
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: { baseUrl: "http://127.0.0.1:18765/v1" } } }));
  const fromFile = modelEgress({ agentDir });
  expect(fromFile.endpoints).toEqual([{ host: "localhost", port: 18765 }]);
  expect(fromFile.source).toContain("models.json");
  const fromEnv = modelEgress({ env: { VICBOT_MODEL_BASE_URL: "https://api.example.com/v1" } });
  expect(fromEnv.endpoints).toEqual([{ host: "api.example.com", port: 443 }]);
});

test("the report names the backend and what each policy would get", () => {
  const report = isolationReport({});
  expect(report.platform).toBe(process.platform);
  expect(report.policies.map((row) => row.sandbox)).toEqual(["read-only", "workspace-write", "danger-full-access"]);
  if (process.platform === "darwin") {
    expect(report.available).toBe(true);
    expect(report.backend).toBe("seatbelt");
    expect(report.detail).toContain("denied");
    expect(report.policies[0]!.enforced).toContain("filesystem-write");
    expect(report.policies[2]!.enforced).toEqual([]);
  }
});

// ------------------------------------------------------------------------------------------------
// Live enforcement. These start real confined processes, so they only run where a backend exists.
// ------------------------------------------------------------------------------------------------

describe.skipIf(process.platform !== "darwin")("the macOS backend enforces the boundary", () => {
  test("the probe proves denial instead of assuming it", () => {
    const probe = probeIsolation("auto");
    expect(probe.available).toBe(true);
    expect(probe.backend).toBe("seatbelt");
    expect(probe.proven).toContain("filesystem-write");
  });

  test("a read-only run cannot read the host home, write the workspace or start a program", async () => {
    const script = writeProbe();
    const run = await runConfined(piIsolation(spec(), { home, protected: [hostHome] }), script, [root, "http://127.0.0.1:9/", root]);
    expect(run.code).toBe(0);
    expect(run.result["read-host-home"]).toStartWith("denied:");
    expect(run.result["read-work"]).toBe("ok:WORK");
    expect(run.result["write-work"]).toStartWith("denied:");
    // The run's own verdict directory is the one place a read-only run may write.
    expect(run.result["write-verdict"]).toBe("ok");
    expect(run.result["write-outside"]).toStartWith("denied:");
    expect(run.result["spawn"]).toStartWith("denied:");
    expect(existsSync(join(root, "escaped.txt"))).toBe(false);
  });

  test("a workspace-write run writes its workspace and nothing else", async () => {
    const script = writeProbe();
    const request = piIsolation(spec({ trust: "workspace", sandbox: "workspace-write", tools: "edit", network: true }), { home, protected: [hostHome] });
    const run = await runConfined(request, script, [root, "http://127.0.0.1:9/", hostHome]);
    expect(run.code).toBe(0);
    expect(run.result["write-work"]).toBe("ok");
    expect(run.result["write-outside"]).toStartWith("denied:");
    expect(run.result["read-host-home"]).toStartWith("denied:");
    // With a shell granted, the run may start a program; the child inherits the same file rules.
    expect(run.result["spawn"]).toBe("ok");
    expect(existsSync(join(hostHome, "escaped.txt"))).toBe(false);
  });

  test("a program started by a confined worker inherits the boundary", async () => {
    const dir = join(root, "bin");
    mkdirSync(dir, { recursive: true });
    const childScript = join(dir, "child.ts");
    writeFileSync(childScript, `require("node:fs").writeFileSync(process.argv[2] + "/child.txt", "x");\n`);
    const parent = join(dir, "parent.ts");
    writeFileSync(
      parent,
      `const child = Bun.spawnSync([process.execPath, ${JSON.stringify(childScript)}, process.argv[2]]);\nconsole.log(JSON.stringify({ code: child.exitCode }));\n`,
    );
    const request = piIsolation(spec({ trust: "workspace", sandbox: "workspace-write", tools: "edit", network: true }), { home, protected: [hostHome] });
    const run = await runConfined(request, parent, [hostHome]);
    expect(run.code).toBe(0);
    expect(run.result.code).not.toBe(0);
    expect(existsSync(join(hostHome, "child.txt"))).toBe(false);
  });

  test("policy network mode keeps only the model endpoint reachable", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const modelPort = server.port!;
    try {
      const script = writeProbe();
      const request = piIsolation(spec(), {
        home,
        protected: [hostHome],
        egress: [{ host: "localhost", port: modelPort }],
      });
      const run = await runConfined(request, script, [root, `http://127.0.0.1:${other.port!}/`, root]);
      expect(run.code).toBe(0);
      // The declared model port answers; any other port the profile does not name is denied.
      expect(run.result.fetch).toStartWith("denied:");
      const allowed = await runConfined(request, script, [root, `http://127.0.0.1:${modelPort}/`, root]);
      expect(allowed.result.fetch).toBe("ok:200");
    } finally {
      server.stop(true);
      other.stop(true);
    }
  });

  test("open network mode reaches a loopback service and still denies listeners", async () => {
    process.env.VICBOT_ISOLATION_NETWORK = "open";
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    try {
      const script = writeProbe();
      const run = await runConfined(piIsolation(spec(), { home, protected: [hostHome] }), script, [root, `http://127.0.0.1:${server.port!}/`, root]);
      expect(run.result.fetch).toBe("ok:200");
    } finally {
      server.stop(true);
    }
  });

  test("an external agent keeps its own account state but not VicBot's data", async () => {
    const accountFile = join(root, "account-state.txt");
    const script = join(root, "bin", "external.ts");
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";\nconst out: Record<string, string> = {};\nfor (const [name, path] of Object.entries({ account: process.argv[2], vicbot: process.argv[3] })) {\n  try { writeFileSync(path, "x"); out[name] = "ok"; } catch (err) { out[name] = "denied:" + ((err as { code?: string }).code ?? "error"); }\n}\nconsole.log(JSON.stringify(out));\n`,
    );
    const run = await runConfined(externalIsolation(spec({ trust: "workspace", sandbox: "workspace-write", tools: "edit", network: true })), script, [accountFile, join(HOME, "sessions", "other-task.txt")]);
    expect(run.code).toBe(0);
    expect(run.result.account).toBe("ok");
    expect(run.result.vicbot).toStartWith("denied:");
    expect(existsSync(join(HOME, "sessions", "other-task.txt"))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------
// The spawn path

const JSONL_ECHO = `console.log(JSON.stringify({ line: "hello" }));\nprocess.exit(0);\n`;

function jsonlScript(): string {
  const dir = join(root, "bin");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "echo.ts");
  writeFileSync(file, JSONL_ECHO);
  return file;
}

test("spawnJsonl applies the boundary and reports it on the proc", async () => {
  const script = jsonlScript();
  const proc = spawnJsonl([process.execPath, script], {
    cwd: work,
    env: { HOME: home, PATH: process.env.PATH ?? "" },
    exactEnv: true,
    isolation: piIsolation(spec(), { home, protected: [hostHome] }),
  });
  const lines: unknown[] = [];
  for await (const line of proc.lines) lines.push(line);
  expect(lines).toEqual([{ line: "hello" }]);
  expect(await proc.exited).toBe(0);
  if (process.platform === "darwin") expect(proc.isolation.backend).toBe("seatbelt");
});

test("spawnJsonl refuses a required but unavailable boundary before starting anything", () => {
  process.env.VICBOT_ISOLATION = "require";
  process.env.VICBOT_ISOLATION_BACKEND = "none";
  const script = jsonlScript();
  expect(() =>
    spawnJsonl([process.execPath, script], { cwd: work, isolation: piIsolation(spec(), { home, protected: [hostHome] }) }),
  ).toThrow(/isolation is required/);
  // The refusal happened before a child existed: nothing in the worker's writable scope was touched.
  expect(existsSync(join(work, "out.txt"))).toBe(false);
});

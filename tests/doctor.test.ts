import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctor, doctorTarget, formatDoctor, type DoctorOptions, type FetchLike } from "../src/doctor";
import { VERSION } from "../src/config";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vicbot-doctor-"));
  roots.push(root);
  const home = join(root, "data");
  const logs = join(home, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  chmodSync(logs, 0o700);
  writeFileSync(join(home, "vicbot-v1.db"), "db", { mode: 0o600 });
  writeFileSync(join(home, "daemon.lock.db"), "", { mode: 0o600 });
  writeFileSync(join(logs, "vicbot.jsonl"), "{}\n", { mode: 0o600 });
  const service = join(root, "vicbot.service");
  writeFileSync(service, "generated", { mode: 0o600 });
  return { root, home, service, harnessDirs: [join(home, "harness")] };
}

const MAPPING = Object.fromEntries(
  ["explore", "build", "operate"].flatMap((route) => ["quick", "standard", "deep"].map((effort) => [`${route}/${effort}`, "pi"])),
);

function harnessRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    available: true,
    probeAvailable: true,
    version: "1.0.0",
    problem: null,
    health: { state: "ok", failures: 0, problem: null, retryAt: null, retryInMs: 0 },
    routes: ["explore", "build", "operate"],
    roles: ["worker", "verify", "chair"],
    ...over,
  };
}

function daemon(over: { health?: Record<string, unknown>; meta?: Record<string, unknown> } = {}): FetchLike {
  return async (input) => {
    const path = new URL(input).pathname;
    if (path === "/healthz") {
      return Response.json({ ok: true, version: VERSION, pid: 4242, uptimeSec: 65, busy: 0, ...over.health });
    }
    if (path === "/v1/meta") {
      return Response.json({
        you: { device: "local", scope: "full" },
        harness: [harnessRow("pi"), harnessRow("codex")],
        mapping: MAPPING,
        ...over.meta,
      });
    }
    return new Response("not found", { status: 404 });
  };
}

async function healthyReport(fetchImpl: FetchLike = daemon(), extra: Partial<DoctorOptions> = {}) {
  const f = fixture();
  return doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: fetchImpl,
    ...extra,
  });
}

test("a healthy local daemon, auth, harness, data, lock, log and service all pass", async () => {
  const report = await healthyReport(daemon(), { token: "super-secret-token-value" });
  expect(report.summary.healthy).toBe(true);
  expect(report.summary.fail).toBe(0);
  expect(report.summary.warn).toBe(0);
  for (const id of ["runtime", "daemon", "auth", "harness", "data", "lock", "logs", "listener"]) {
    const check = report.checks.find((c) => c.id === id);
    expect(check?.status).toBe("ok");
  }
  expect(report.checks.find((c) => c.id === "service")?.status).toBe("info");
  expect(report.checks.find((c) => c.id === "service")?.summary).toContain("registration and supervision are not checked");
  expect(report.summary.info).toBe(1);
  expect(report.checks.find((c) => c.id === "auth")?.detail).toContain("VICBOT_TOKEN was not needed");
  expect(JSON.stringify(report)).not.toContain("super-secret-token-value");
  const text = formatDoctor(report);
  expect(text).toContain("All checks passed.");
  expect(text).toContain("· 1 info");
  expect(text).not.toContain("skipped");
});

test("the report keeps only allowlisted metadata fields", async () => {
  const report = await healthyReport(daemon({
    meta: {
      you: { device: "local", scope: "full", token: "must-not-appear" },
      harness: [harnessRow("pi", { secret: "must-not-appear", notes: "must-not-appear" })],
      mapping: MAPPING,
      secret: "must-not-appear",
    },
  }));
  const text = JSON.stringify(report);
  expect(text).not.toContain("must-not-appear");
  expect(text).not.toContain('"secret"');
});

test("an unreachable daemon fails, skips auth, and explains a lock and a possible wrong port", async () => {
  const f = fixture();
  const refused: FetchLike = async () => {
    const err = new TypeError("Unable to connect");
    Object.assign(err, { code: "ConnectionRefused" });
    throw err;
  };
  const report = await doctor({
    url: "http://127.0.0.1:1",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: refused,
  });
  const check = report.checks.find((c) => c.id === "daemon");
  expect(check?.status).toBe("fail");
  expect(check?.detail).toContain("connection refused");
  expect(check?.detail).toContain("data-directory lock");
  expect(check?.detail).toContain("another port");
  expect(report.checks.find((c) => c.id === "auth")?.status).toBe("info");
  expect(report.checks.find((c) => c.id === "harness")?.status).toBe("warn");
  expect(report.summary.healthy).toBe(false);
  expect(formatDoctor(report)).toContain("Some checks failed.");
});

test("a timeout is named rather than reported as a generic failure", async () => {
  const f = fixture();
  const timeout: FetchLike = async () => {
    throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
  };
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    timeoutMs: 25,
    fetch: timeout,
  });
  expect(report.checks.find((c) => c.id === "daemon")?.detail).toContain("no response within 25 ms");
});

test("a 401 is an authentication failure, not an outage, and never echoes the token", async () => {
  const f = fixture();
  const seen: string[] = [];
  const denied: FetchLike = async (input, init) => {
    const url = new URL(input);
    seen.push(`${url.pathname} ${new Headers(init?.headers).get("authorization") ?? ""}`);
    if (url.pathname === "/healthz") return Response.json({ ok: true, version: VERSION, pid: 1, uptimeSec: 1, busy: 0 });
    return Response.json({ error: "pair this device first" }, { status: 401 });
  };
  const report = await doctor({
    url: "http://10.0.0.2:7420",
    token: "super-secret-token-value",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    fetch: denied,
  });
  const auth = report.checks.find((c) => c.id === "auth");
  expect(auth?.status).toBe("fail");
  expect(auth?.summary).toBe("not authenticated");
  expect(auth?.detail).toContain("VICBOT_TOKEN was rejected");
  expect(seen).toEqual(["/healthz ", "/v1/meta Bearer super-secret-token-value"]);
  expect(JSON.stringify(report)).not.toContain("super-secret-token-value");
  expect(report.summary.healthy).toBe(false);
});

test("a 403 is distinguished from a 401", async () => {
  const f = fixture();
  const forbidden: FetchLike = async (input) => {
    if (new URL(input).pathname === "/healthz") return Response.json({ ok: true, version: VERSION, pid: 1, uptimeSec: 1, busy: 0 });
    return Response.json({ error: "denied" }, { status: 403 });
  };
  const report = await doctor({
    url: "http://10.0.0.2:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    fetch: forbidden,
  });
  const auth = report.checks.find((c) => c.id === "auth");
  expect(auth?.status).toBe("fail");
  expect(auth?.summary).toBe("access denied (HTTP 403)");
});

test("a malformed or non-VicBot health response is a daemon failure, not a pass", async () => {
  const f = fixture();
  const html: FetchLike = async () => new Response("<html>another app</html>", { status: 200, headers: { "content-type": "text/html" } });
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: html,
  });
  const daemon = report.checks.find((c) => c.id === "daemon");
  expect(daemon?.status).toBe("fail");
  expect(daemon?.summary).toContain("did not have the VicBot shape");
  expect(daemon?.detail).toContain("port conflict");
  expect(report.checks.find((c) => c.id === "auth")?.status).toBe("info");
});

test("a remote target skips this machine's data, lock, log, service and listener checks", async () => {
  const f = fixture();
  const remote = daemon({ meta: { you: { device: "device_abc", scope: "standard" } } });
  const report = await doctor({
    url: "http://10.0.0.2:7420",
    token: "paired-token",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    fetch: remote,
  });
  expect(report.target.scope).toBe("remote");
  expect(report.checks.some((c) => ["data", "lock", "logs", "service", "listener"].includes(c.id))).toBe(false);
  expect(report.checks.find((c) => c.id === "scope")?.status).toBe("info");
  expect(report.checks.find((c) => c.id === "auth")?.summary).toBe("paired device · standard scope");
  expect(report.summary.healthy).toBe(true);
});

test("URL credentials are removed before display and before a request", async () => {
  const f = fixture();
  const seen: string[] = [];
  const fake: FetchLike = async (input) => {
    seen.push(input);
    const path = new URL(input).pathname;
    if (path === "/healthz") return Response.json({ ok: true, version: VERSION, pid: 1, uptimeSec: 1, busy: 0 });
    return Response.json({ you: { device: "local", scope: "full" }, harness: [harnessRow("pi")], mapping: MAPPING });
  };
  const report = await doctor({
    url: "http://user:s3cr3t@127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: fake,
  });
  expect(report.target.url).toBe("http://127.0.0.1:7420");
  expect(seen.every((url) => !url.includes("s3cr3t") && !url.includes("user@"))).toBe(true);
  expect(JSON.stringify(report)).not.toContain("s3cr3t");
  expect(() => doctorTarget("ftp://example.org")).toThrow("http(s)");
});

test("a degraded harness is a warning; no available harness is a failure", async () => {
  const f = fixture();
  const degraded = daemon({
    meta: {
      harness: [
        harnessRow("pi"),
        harnessRow("omp", { available: false, probeAvailable: false, problem: "omp not found on PATH", health: { state: "blocked", failures: 3, problem: "spawn failed", retryAt: 1, retryInMs: 1000 } }),
      ],
      mapping: { ...MAPPING, "build/deep": null },
    },
  });
  const warned = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: degraded,
  });
  const check = warned.checks.find((c) => c.id === "harness");
  expect(check?.status).toBe("warn");
  expect(check?.summary).toContain("1/2 harness available");
  expect(check?.summary).toContain("paused");
  expect(check?.summary).toContain("1 route(s) unassigned");
  expect(check?.detail).toContain("omp not found on PATH");
  expect(warned.summary.healthy).toBe(true);
  expect(formatDoctor(warned)).toContain("No failures.");

  const none = daemon({ meta: { harness: [], mapping: {} } });
  const failed = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: none,
  });
  expect(failed.checks.find((c) => c.id === "harness")?.summary).toBe("no harness installed");
  expect(failed.summary.healthy).toBe(false);
});

test("a version mismatch is a warning and an old Bun is a failure", async () => {
  const mismatched = await healthyReport(daemon({ health: { version: "0.9.0" } }));
  expect(mismatched.checks.find((c) => c.id === "daemon")?.status).toBe("warn");
  expect(mismatched.summary.healthy).toBe(true);

  const old = await healthyReport(daemon(), { bunVersion: "1.2.9" });
  const runtime = old.checks.find((c) => c.id === "runtime");
  expect(runtime?.status).toBe("fail");
  expect(runtime?.summary).toContain("older than");
  expect(old.summary.healthy).toBe(false);
});

test("data, database and event-log permissions that expose them to other users are warnings", async () => {
  const f = fixture();
  chmodSync(f.home, 0o755);
  chmodSync(join(f.home, "vicbot-v1.db"), 0o644);
  chmodSync(join(f.home, "logs", "vicbot.jsonl"), 0o644);
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: daemon(),
  });
  const data = report.checks.find((c) => c.id === "data");
  expect(data?.status).toBe("warn");
  expect(data?.summary).toContain("other local users");
  expect(data?.detail).toContain("chmod 700");
  const logs = report.checks.find((c) => c.id === "logs");
  expect(logs?.status).toBe("warn");
  expect(logs?.detail).toContain("chmod 600");
  expect(report.summary.healthy).toBe(true);
});

test("a service definition that is a symlink is not trusted", async () => {
  const f = fixture();
  const target = join(f.root, "real.service");
  writeFileSync(target, "generated");
  const link = join(f.root, "linked.service");
  symlinkSync(target, link);
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: link,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: daemon(),
  });
  const service = report.checks.find((c) => c.id === "service");
  expect(service?.status).toBe("warn");
  expect(service?.summary).toContain("symbolic link");
});

test("a missing service definition warns while the daemon is reachable", async () => {
  const f = fixture();
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: join(f.root, "absent.service"),
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: daemon(),
  });
  const service = report.checks.find((c) => c.id === "service");
  expect(service?.status).toBe("warn");
  expect(service?.detail).toContain("vic service install --yes");
});

test("a listener beyond loopback is a warning", async () => {
  const report = await healthyReport(daemon(), { host: "0.0.0.0" });
  const listener = report.checks.find((c) => c.id === "listener");
  expect(listener?.status).toBe("warn");
  expect(listener?.summary).toContain("not loopback");
  expect(listener?.detail).toContain("private network");
});

test("a missing route mapping is a warning, not a clean pass", async () => {
  const f = fixture();
  const noMapping: FetchLike = async (input) => {
    const path = new URL(input).pathname;
    if (path === "/healthz") return Response.json({ ok: true, version: VERSION, pid: 1, uptimeSec: 1, busy: 0 });
    return Response.json({ you: { device: "local", scope: "full" }, harness: [harnessRow("pi")] });
  };
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: noMapping,
  });
  const check = report.checks.find((c) => c.id === "harness");
  expect(check?.status).toBe("warn");
  expect(check?.summary).toContain("route mapping not reported");
  expect(check?.detail).toContain("not reported by /v1/meta");
  expect(report.summary.healthy).toBe(true);
});

test("a VICBOT_HOME that is a file fails the data check", async () => {
  const root = mkdtempSync(join(tmpdir(), "vicbot-doctor-file-"));
  roots.push(root);
  const home = join(root, "data");
  writeFileSync(home, "not a directory");
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home,
    servicePath: join(root, "service"),
    harnessDirs: [join(root, "harness")],
    host: "127.0.0.1",
    fetch: daemon(),
  });
  const data = report.checks.find((c) => c.id === "data");
  expect(data?.status).toBe("fail");
  expect(data?.summary).toContain("is not a directory");
  expect(report.summary.healthy).toBe(false);
});

test("a redirect is not followed and cannot carry the bearer token elsewhere", async () => {
  const f = fixture();
  const seen: string[] = [];
  const redirect: FetchLike = async (input, init) => {
    seen.push(new URL(input).origin);
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    return new Response(null, { status: 302, headers: { location: "http://example.org/v1/meta" } });
  };
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    token: "super-secret-token-value",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: redirect,
  });
  expect(report.checks.find((c) => c.id === "daemon")?.summary).toBe("health endpoint returned HTTP 302");
  expect(seen).toEqual(["http://127.0.0.1:7420"]);
});

test("harness metadata is not trusted when the actor is missing", async () => {
  const f = fixture();
  const noActor: FetchLike = async (input) => {
    const path = new URL(input).pathname;
    if (path === "/healthz") return Response.json({ ok: true, version: VERSION, pid: 1, uptimeSec: 1, busy: 0 });
    return Response.json({ harness: [harnessRow("pi")], mapping: MAPPING });
  };
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: noActor,
  });
  expect(report.checks.find((c) => c.id === "auth")?.status).toBe("fail");
  expect(report.checks.find((c) => c.id === "harness")?.status).toBe("warn");
  expect(report.checks.find((c) => c.id === "harness")?.summary).toContain("without authentication");
  expect(report.summary.healthy).toBe(false);
});

test("loopback classification uses IP literals, not a hostname prefix", () => {
  expect(doctorTarget("http://127.0.0.1:7420").remote).toBe(false);
  expect(doctorTarget("http://127.0.0.2:7420").remote).toBe(false);
  expect(doctorTarget("http://localhost:7420").remote).toBe(false);
  expect(doctorTarget("http://[::1]:7420").remote).toBe(false);
  expect(doctorTarget("http://127.example.org:7420").remote).toBe(true);
  expect(doctorTarget("http://10.0.0.2:7420").remote).toBe(true);
});

test("a valid JSON prefix followed by oversized whitespace is rejected", async () => {
  const f = fixture();
  const body = JSON.stringify({ ok: true, version: VERSION, pid: 1, uptimeSec: 1, busy: 0 }) + " ".repeat(200_000);
  const huge: FetchLike = async (input) => {
    if (new URL(input).pathname === "/healthz") return new Response(body, { status: 200 });
    return new Response("{}", { status: 200 });
  };
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: huge,
  });
  const daemon = report.checks.find((c) => c.id === "daemon");
  expect(daemon?.status).toBe("fail");
  expect(daemon?.summary).toContain("larger than the 128.0 KiB limit");
  expect(report.checks.find((c) => c.id === "auth")?.status).toBe("info");
});

test("an interrupted health body is a failure even when its prefix is valid JSON", async () => {
  const f = fixture();
  const encoder = new TextEncoder();
  const broken: FetchLike = async (input) => {
    if (new URL(input).pathname !== "/healthz") return new Response("{}", { status: 200 });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ ok: true, version: VERSION, pid: 1, uptimeSec: 1, busy: 0 })));
        controller.error(new Error("connection dropped"));
      },
    });
    return new Response(stream, { status: 200 });
  };
  const report = await doctor({
    url: "http://127.0.0.1:7420",
    home: f.home,
    servicePath: f.service,
    harnessDirs: f.harnessDirs,
    host: "127.0.0.1",
    fetch: broken,
  });
  const daemon = report.checks.find((c) => c.id === "daemon");
  expect(daemon?.status).toBe("fail");
  expect(daemon?.summary).toContain("interrupted before it finished");
  expect(report.summary.healthy).toBe(false);
});

test("one populated route is not a complete mapping", async () => {
  const report = await healthyReport(daemon({ meta: { mapping: { "explore/quick": "pi" } } }));
  const check = report.checks.find((c) => c.id === "harness");
  expect(check?.status).toBe("warn");
  expect(check?.summary).toContain("8 route(s) unassigned");
  expect(check?.detail).toContain("route mapping: 1/9 routes assigned");
  expect(check?.detail).toContain("build/quick");
  expect(report.summary.healthy).toBe(true);
});

test("a mapping that names an unknown or unavailable harness warns", async () => {
  const unknown = await healthyReport(daemon({ meta: { mapping: { ...MAPPING, "build/deep": "ghost" } } }));
  expect(unknown.checks.find((c) => c.id === "harness")?.status).toBe("warn");
  expect(unknown.checks.find((c) => c.id === "harness")?.summary).toContain("1 unknown harness id(s)");
  expect(unknown.checks.find((c) => c.id === "harness")?.detail).toContain("unknown harness in mapping: ghost");

  const unavailable = await healthyReport(daemon({
    meta: {
      harness: [harnessRow("pi"), harnessRow("omp", { available: false, probeAvailable: false, problem: "omp not found on PATH" })],
      mapping: { ...MAPPING, "build/deep": "omp" },
    },
  }));
  const check = unavailable.checks.find((c) => c.id === "harness");
  expect(check?.status).toBe("warn");
  expect(check?.summary).toContain("1 mapped harness unavailable");
  expect(check?.detail).toContain("mapped but unavailable: omp");
});

test("an unreadable data path becomes findings instead of losing the report", async () => {
  const root = mkdtempSync(join(tmpdir(), "vicbot-doctor-locked-"));
  roots.push(root);
  const locked = join(root, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  const home = join(locked, "data");
  try {
    const report = await doctor({
      url: "http://127.0.0.1:7420",
      home,
      servicePath: join(root, "service"),
      harnessDirs: [join(root, "harness")],
      host: "127.0.0.1",
      fetch: daemon(),
    });
    expect(report.checks.find((c) => c.id === "data")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "data")?.summary).toContain("could not inspect");
    expect(report.checks.find((c) => c.id === "lock")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "logs")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "daemon")?.status).toBe("ok");
    expect(report.summary.healthy).toBe(false);
  } finally {
    chmodSync(locked, 0o700);
  }
});

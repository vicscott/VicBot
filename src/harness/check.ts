import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseManifest } from "./manifest";
import { readManifestFile } from "./read";
import { harnessDirs, probe, resolveEntry } from "./registry";
import type { HarnessPolicy, Manifest } from "./types";
import { killTree, spawnTree } from "../daemon/children";

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;
/** A single stdout protocol line. Larger output is a broken or hostile plugin, not a message. */
export const PROTOCOL_LINE_MAX_BYTES = 1024 * 1024;
const FIXTURE_QUIET_MS = 100;
const FIXTURE_EXIT_MS = 1000;
const FIXTURE_READY_MAX_MS = 5000;
/** Aggregate output kept from the fixture session; a few short lines are all a sound plugin needs. */
const FIXTURE_OUTPUT_MAX_LINES = 64;
const FIXTURE_OUTPUT_MAX_BYTES = 1024 * 1024;
const CHECK_PROMPT = "VicBot harness conformance check. Reply with one short sentence, then finish.";
const CHECK_POLICY: HarnessPolicy = {
  trust: "read",
  sandbox: "read-only",
  tools: "read",
  approvals: "never",
  thinking: "low",
  network: false,
  web: false,
  maxToolCalls: 1,
  maxMinutes: 1,
  maxCost: 0,
};

export interface HarnessCheckOptions {
  /** Run one synthetic turn after the manifest and probe pass. The default is true. */
  run?: boolean;
  /** Upper bound for the synthetic turn, clamped to 1–60 seconds. */
  timeoutMs?: number;
}

export interface HarnessCheckStep {
  name: string;
  ok: boolean;
  detail: string;
}

export interface HarnessCheckResult {
  target: string;
  manifestPath: string | null;
  id: string | null;
  name: string | null;
  steps: HarnessCheckStep[];
  ok: boolean;
}

/** A regular file, or null for a directory, FIFO, device or missing path. */
function regularFile(path: string): string | null {
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

/** A directory or harness.json for a plugin; otherwise try an installed harness id. */
function manifestFile(target: string): string | null {
  const direct = resolve(target);
  try {
    const stat = statSync(direct);
    if (stat.isDirectory()) return regularFile(join(direct, "harness.json"));
    return stat.isFile() ? direct : null;
  } catch {
    // Not a path: allow `vic harness check echo` for an installed plugin.
  }
  for (const dir of harnessDirs()) {
    for (const candidate of [join(dir, target, "harness.json"), join(dir, `${target}.json`)]) {
      const found = regularFile(candidate);
      if (found) return found;
    }
  }
  return null;
}

function timeoutFor(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(raw)));
}

class ProtocolLineError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

interface WireOutcome {
  ready: boolean;
  emptySession: boolean;
  outputBeforeReady: boolean;
  texts: number;
  done: boolean;
  error: string | null;
  /** Approval requests answered with a denial under the checker's read-only policy. */
  approvals: number;
  approvalError: string | null;
  malformedStdout: boolean;
  lineError: boolean;
  exited: boolean;
  exitCode: number | null;
  timedOut: boolean;
  spawnError: string | null;
  stderr: string;
}

function lineReader(stream: ReadableStream<Uint8Array>): { next: () => Promise<string | null>; cancel: () => void } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Count UTF-8 bytes separately: a string length is not a memory bound for non-ASCII output.
  let bufferedBytes = 0;
  const over = (): never => {
    throw new ProtocolLineError(`a protocol line exceeded ${PROTOCOL_LINE_MAX_BYTES} bytes`);
  };
  return {
    async next() {
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at >= 0) {
          const raw = buffer.slice(0, at);
          const consumed = buffer.slice(0, at + 1);
          buffer = buffer.slice(at + 1);
          bufferedBytes = Math.max(0, bufferedBytes - Buffer.byteLength(consumed, "utf8"));
          if (Buffer.byteLength(raw, "utf8") > PROTOCOL_LINE_MAX_BYTES) over();
          const line = raw.trim();
          if (line) return line;
          continue;
        }
        if (bufferedBytes > PROTOCOL_LINE_MAX_BYTES) over();
        const chunk = await reader.read();
        if (chunk.done) {
          if (Buffer.byteLength(buffer, "utf8") > PROTOCOL_LINE_MAX_BYTES) over();
          const last = buffer.trim();
          buffer = "";
          bufferedBytes = 0;
          return last || null;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        bufferedBytes += chunk.value.byteLength;
      }
    },
    cancel() {
      void reader.cancel().catch(() => {});
    },
  };
}

/** Collects a diagnostic tail; cancel() releases the pipe when a descendant keeps it open. */
function stderrTail(stream: ReadableStream<Uint8Array>): { text: () => string; done: Promise<void>; cancel: () => void } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  const done = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        tail = (tail + decoder.decode(chunk.value, { stream: true })).slice(-2000);
      }
    } catch {
      // A killed process may close stderr abruptly; the tail we have is enough for diagnostics.
    }
  })();
  return { text: () => tail, done, cancel: () => void reader.cancel().catch(() => {}) };
}

/** Resolves true when the promise settles within `ms`; the timer is cleared either way. */
function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * Drive the wire protocol directly rather than through the adapter: the adapter deliberately hides
 * `done`, tolerates non-JSON stdout and sends the turn on its own schedule. A strict checker needs to
 * see those details. This is a local, explicitly invoked run of third-party code, not a sandbox.
 */
async function strictTurn(manifest: Manifest, cwd: string, timeoutMs: number): Promise<WireOutcome> {
  const out: WireOutcome = {
    ready: false,
    emptySession: false,
    outputBeforeReady: false,
    texts: 0,
    done: false,
    error: null,
    approvals: 0,
    approvalError: null,
    malformedStdout: false,
    lineError: false,
    exited: false,
    exitCode: null,
    timedOut: false,
    spawnError: null,
    stderr: "",
  };
  if (manifest.entry.kind !== "stdio") {
    out.spawnError = "not a stdio harness";
    return out;
  }

  let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    child = spawnTree(manifest.entry.cmd, {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    }) as Bun.Subprocess<"pipe", "pipe", "pipe">;
  } catch (err) {
    out.spawnError = (err as Error).message;
    return out;
  }
  const stdout = lineReader(child.stdout);
  const stderr = stderrTail(child.stderr);
  const stdin = child.stdin;
  if (!stdin) {
    out.spawnError = "the process has no stdin";
    killTree(child, "SIGKILL");
    stdout.cancel();
    stderr.cancel();
    return out;
  }

  const write = (message: Record<string, unknown>): void => {
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      out.spawnError = (err as Error).message;
    }
  };
  const protocol = (async (): Promise<void> => {
    write({ t: "hello", protocol: "1.3", caps: {}, resume: null });
    let turnSent = false;
    for (;;) {
      let line: string | null;
      try {
        line = await stdout.next();
      } catch (err) {
        if (!out.timedOut) {
          out.error = (err as Error).message;
          if (err instanceof ProtocolLineError) {
            out.lineError = true;
            killTree(child, "SIGKILL");
          }
        }
        return;
      }
      if (line === null) return;
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          out.malformedStdout = true;
          continue;
        }
        message = parsed as Record<string, unknown>;
      } catch {
        out.malformedStdout = true;
        continue;
      }

      if (!out.ready) {
        if (message.t !== "ready") {
          out.outputBeforeReady = true;
          if (message.t === "error") out.error = typeof message.message === "string" ? message.message.trim() || "error event" : "error event";
          continue;
        }
        if (typeof message.session !== "string" || !message.session.trim()) {
          out.emptySession = true;
          return;
        }
        out.ready = true;
        if (!turnSent) {
          turnSent = true;
          write({ t: "turn", prompt: CHECK_PROMPT, tools: [], policy: CHECK_POLICY });
        }
        continue;
      }

      switch (message.t) {
        case "text":
          if (typeof message.d === "string" && message.d.trim()) out.texts += 1;
          break;
        case "done":
          out.done = true;
          if (typeof message.text === "string" && message.text.trim()) out.texts += 1;
          return;
        case "error":
          out.error = typeof message.message === "string" ? message.message.trim() || "error event" : "error event";
          break;
        case "approval": {
          // The checker runs read-only, so every request is denied. A plugin that waits for the
          // matching decision can then proceed; this proves the denial reached it, not that it
          // obeyed the denial in its own tool calls.
          const id = message.id;
          if (typeof id !== "string" || !id.trim()) {
            out.approvalError = "approval request had no usable id";
            return; // Do not wait for a decision the plugin cannot match.
          }
          if (id.length > 200) {
            out.approvalError = "approval id is longer than 200 characters";
            return;
          }
          out.approvals += 1;
          write({ t: "decision", id, allow: false });
          break;
        }
        default:
          // thinking, tool, source, usage and future message types are tolerated here.
          break;
      }
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolveTimeout) => {
    timer = setTimeout(() => {
      out.timedOut = true;
      killTree(child, "SIGKILL");
      stdout.cancel();
      resolveTimeout();
    }, timeoutMs);
  });
  try {
    await Promise.race([protocol, timeout]);
  } catch (err) {
    if (!out.timedOut) out.error = (err as Error).message;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      stdin.end();
    } catch {
      // It may already be closed.
    }
  }

  const code = await Promise.race([child.exited, Bun.sleep(1000).then(() => null)]);
  if (code === null) {
    killTree(child, "SIGKILL");
  } else {
    out.exited = true;
    out.exitCode = code;
  }
  stdout.cancel();
  if (!(await settlesWithin(stderr.done, 250))) stderr.cancel();
  out.stderr = stderr.text();
  return out;
}

interface FixtureOutcome {
  ok: boolean;
  detail: string;
}

const FIXTURE_INPUTS: { name: string; line: string; allowError: boolean }[] = [
  { name: "invalid JSON", line: "this is not a protocol message\n", allowError: false },
  { name: "null", line: "null\n", allowError: false },
  { name: "scalar", line: "42\n", allowError: false },
  { name: "array", line: "[]\n", allowError: false },
  { name: "missing type", line: `${JSON.stringify({ prompt: "ignored" })}\n`, allowError: false },
  { name: "unknown type", line: `${JSON.stringify({ t: "future-event", d: "ignored" })}\n`, allowError: false },
  // A known message with an invalid required field must not run as a turn. Ignoring it or reporting
  // an error are both acceptable; text, thinking, tool, usage or done are not.
  { name: "invalid turn prompt", line: `${JSON.stringify({ t: "turn", prompt: 42, tools: [], policy: {} })}\n`, allowError: true },
];

function readyLine(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) && value.t === "ready" && typeof value.session === "string" && !!value.session.trim();
  } catch {
    return false;
  }
}

/**
 * Send malformed lines and unknown messages in a separate short session, with a quiet window after
 * each one. This checks the immediate input reaction only: it does not prove a plugin that starts a
 * slow run on bad input is caught, and it says nothing about policy enforcement.
 */
async function runFixtures(manifest: Manifest, cwd: string, readyMs: number): Promise<FixtureOutcome> {
  if (manifest.entry.kind !== "stdio") return { ok: false, detail: "not a stdio harness" };
  let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    child = spawnTree(manifest.entry.cmd, {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    }) as Bun.Subprocess<"pipe", "pipe", "pipe">;
  } catch (err) {
    return { ok: false, detail: `could not start the fixture session: ${(err as Error).message}` };
  }
  const stdout = lineReader(child.stdout);
  const stderr = stderrTail(child.stderr);
  const stdin = child.stdin;
  if (!stdin) {
    killTree(child, "SIGKILL");
    stdout.cancel();
    stderr.cancel();
    return { ok: false, detail: "the fixture process has no stdin" };
  }

  const lines: string[] = [];
  let readError: string | null = null;
  let collectedBytes = 0;
  let exited = false;
  const collector = (async () => {
    try {
      for (;;) {
        const line = await stdout.next();
        if (line === null) return;
        collectedBytes += Buffer.byteLength(line, "utf8");
        lines.push(line);
        if (lines.length > FIXTURE_OUTPUT_MAX_LINES || collectedBytes > FIXTURE_OUTPUT_MAX_BYTES) {
          readError = `fixture stdout exceeded ${FIXTURE_OUTPUT_MAX_LINES} lines or ${FIXTURE_OUTPUT_MAX_BYTES} bytes during the fixtures`;
          killTree(child, "SIGKILL");
          stdout.cancel();
          return;
        }
      }
    } catch (err) {
      readError = (err as Error).message;
      // A line-limit breach or a broken pipe: stop the plugin now rather than after the exit wait.
      killTree(child, "SIGKILL");
    }
  })();
  const exitPromise = child.exited.then((code) => {
    exited = true;
    return code;
  });
  const failures: string[] = [];
  let lastFixtureFrom = 0;
  let ready = false;

  try {
    try {
      stdin.write(`${JSON.stringify({ t: "hello", protocol: "1.3", caps: {}, resume: null })}\n`);
    } catch (err) {
      failures.push(`stdin closed before the handshake: ${(err as Error).message}`);
    }
    const deadline = Date.now() + readyMs;
    while (Date.now() < deadline) {
      if (lines.some(readyLine)) {
        ready = true;
        break;
      }
      if (exited || readError) break;
      await Bun.sleep(10);
    }
    if (!ready) failures.push(readError ? `stdout failed before ready: ${readError}` : "no ready message before the fixtures");
    if (ready) {
      for (const fixture of FIXTURE_INPUTS) {
        const from = lines.length;
        lastFixtureFrom = from;
        if (readError) {
          failures.push(`${fixture.name}: ${readError}`);
          break;
        }
        if (exited) {
          failures.push(`${fixture.name}: the process exited`);
          break;
        }
        try {
          stdin.write(fixture.line);
        } catch {
          failures.push(readError ? `${fixture.name}: ${readError}` : `${fixture.name}: stdin was closed`);
          break;
        }
        await Bun.sleep(FIXTURE_QUIET_MS);
        // Report the output breach first: a breach kills the process, so both flags can be set,
        // and "the process exited" would hide the reason.
        if (readError) {
          failures.push(`${fixture.name}: ${readError}`);
          break;
        }
        if (exited) {
          failures.push(`${fixture.name}: the process exited`);
          break;
        }
        let bad: string | null = null;
        for (const line of lines.slice(from)) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            bad = "non-JSON stdout";
            break;
          }
          if (!isRecord(parsed)) {
            bad = "non-object stdout";
            break;
          }
          if (parsed.t === "error" && fixture.allowError) continue;
          bad = `produced ${typeof parsed.t === "string" ? parsed.t : "a message without a type"}`;
          break;
        }
        if (bad) {
          failures.push(`${fixture.name}: ${bad}`);
          break;
        }
      }
    }

    try {
      stdin.end();
    } catch {
      // It may already be closed.
    }

    const code = await Promise.race([exitPromise, Bun.sleep(FIXTURE_EXIT_MS).then(() => null)]);
    if (code === null) {
      killTree(child, "SIGKILL");
      failures.push(`did not exit within ${FIXTURE_EXIT_MS}ms after the fixtures and stdin close`);
      await Promise.race([exitPromise, Bun.sleep(1000).then(() => null)]);
    } else if (code !== 0) {
      failures.push(`exited ${code} after the fixtures and stdin close`);
    }
    // Output may arrive during stdin close or the exit wait. Let the collector drain it before
    // deciding, rather than inspecting only the lines seen during the quiet windows.
    if (!(await settlesWithin(collector, 250))) {
      stdout.cancel();
      await settlesWithin(collector, 250);
    }
    if (readError && !failures.length) failures.push(readError);
    if (ready && !failures.length && lastFixtureFrom > 0) {
      for (const line of lines.slice(lastFixtureFrom)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          failures.push("late output after the fixtures: non-JSON stdout");
          break;
        }
        if (!isRecord(parsed)) {
          failures.push("late output after the fixtures: non-object stdout");
          break;
        }
        if (parsed.t === "error" && FIXTURE_INPUTS.at(-1)?.allowError) continue;
        failures.push(`late output after the fixtures: produced ${typeof parsed.t === "string" ? parsed.t : "a message without a type"}`);
        break;
      }
    }

    if (!(await settlesWithin(stderr.done, 250))) stderr.cancel();
    const tail = stderr.text().trim().split("\n").at(-1);
    if (failures.length) return { ok: false, detail: `${failures[0]}${tail ? ` (stderr: ${tail})` : ""}` };
    return { ok: true, detail: `${FIXTURE_INPUTS.length} input fixtures drew no turn output` };
  } finally {
    // Cleanup is unconditional: an unexpected exception must not leave the plugin running or its
    // readers open.
    try {
      stdin.end();
    } catch {
      // It may already be closed.
    }
    if (!exited) killTree(child, "SIGKILL");
    stdout.cancel();
    stderr.cancel();
  }
}

/**
 * Validate a third-party stdio harness and, unless `run` is false, drive one synthetic turn through
 * a strict protocol reader. This executes the plugin as the current user with its environment; the
 * policy is advisory to the plugin and is not a sandbox. Passing proves basic wire shape, not trust
 * enforcement or behavior.
 */
export async function checkHarness(target: string, opts: HarnessCheckOptions = {}): Promise<HarnessCheckResult> {
  const steps: HarnessCheckStep[] = [];
  const result: HarnessCheckResult = { target, manifestPath: null, id: null, name: null, steps, ok: false };
  const finish = (): HarnessCheckResult => {
    result.ok = steps.every((step) => step.ok);
    return result;
  };

  const file = manifestFile(target);
  if (!file) {
    steps.push({ name: "manifest", ok: false, detail: `no harness.json found for ${target}` });
    return finish();
  }
  result.manifestPath = file;

  let manifest: Manifest;
  try {
    manifest = resolveEntry(parseManifest(JSON.parse(readManifestFile(file))), dirname(file));
  } catch (err) {
    steps.push({ name: "manifest", ok: false, detail: (err as Error).message });
    return finish();
  }
  result.id = manifest.id;
  result.name = manifest.name;
  steps.push({ name: "manifest", ok: true, detail: `${manifest.id} (${manifest.name}), protocol ${manifest.protocol}` });

  if (manifest.entry.kind !== "stdio") {
    steps.push({ name: "entry", ok: false, detail: "in-process entries are first-party only; third-party harnesses must use stdio" });
    return finish();
  }
  steps.push({ name: "entry", ok: true, detail: `stdio: ${manifest.entry.cmd.join(" ")}` });

  const probed = await probe(manifest);
  steps.push({ name: "probe", ok: probed.available, detail: probed.available ? probed.version || "available" : probed.problem || "unavailable" });
  if (!probed.available) return finish();
  if (opts.run === false) return finish();

  const timeoutMs = timeoutFor(opts.timeoutMs);
  let work: string;
  try {
    work = mkdtempSync(join(tmpdir(), "vicbot-harness-check-"));
  } catch (err) {
    steps.push({ name: "turn", ok: false, detail: `could not create a temporary working directory: ${(err as Error).message}` });
    return finish();
  }
  let outcome: WireOutcome | null = null;
  let turnError: string | null = null;
  let cleanupError: string | null = null;
  let fixtures: FixtureOutcome;
  try {
    fixtures = await runFixtures(manifest, work, Math.min(FIXTURE_READY_MAX_MS, timeoutMs));
  } catch (err) {
    fixtures = { ok: false, detail: `fixture check failed: ${(err as Error).message}` };
  }
  try {
    outcome = await strictTurn(manifest, work, timeoutMs);
  } catch (err) {
    turnError = (err as Error).message;
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch (err) {
      // A descendant may still hold the directory on Windows; retain the path in the report.
      cleanupError = (err as Error).message;
    }
  }
  const cleanup = (): HarnessCheckStep => ({
    name: "cleanup",
    ok: !cleanupError,
    detail: cleanupError ? `could not remove ${work}: ${cleanupError}` : "temporary working directory removed",
  });
  const tolerance: HarnessCheckStep = { name: "tolerance", ok: fixtures.ok, detail: fixtures.detail };
  if (!outcome) {
    steps.push(tolerance);
    steps.push({ name: "turn", ok: false, detail: `checker failed: ${turnError ?? "no result"}` });
    steps.push(cleanup());
    return finish();
  }

  if (outcome.spawnError) {
    steps.push(tolerance);
    steps.push({ name: "spawn", ok: false, detail: outcome.spawnError });
    steps.push(cleanup());
    return finish();
  }
  steps.push(tolerance);
  steps.push({ name: "ready", ok: outcome.ready, detail: outcome.emptySession ? "ready had no session id" : outcome.ready ? "received a session" : outcome.timedOut ? `no ready before ${timeoutMs}ms` : "no valid ready message" });
  steps.push({ name: "order", ok: !outcome.outputBeforeReady, detail: outcome.outputBeforeReady ? "output arrived before ready" : "ready preceded turn output" });
  steps.push({ name: "turn", ok: outcome.done && outcome.texts > 0, detail: outcome.done ? (outcome.texts ? `${outcome.texts} non-empty answer chunk(s) and done` : "done without a non-empty text event or done.text") : "no done message" });
  steps.push({
    name: "approval",
    ok: !outcome.approvalError,
    detail: outcome.approvalError ?? (outcome.approvals ? `${outcome.approvals} request(s) denied under read-only policy` : "no approval requested"),
  });
  steps.push({
    name: "stdout",
    ok: !outcome.malformedStdout && !outcome.lineError,
    detail: outcome.lineError
      ? `a protocol line exceeded ${PROTOCOL_LINE_MAX_BYTES} bytes`
      : outcome.malformedStdout
        ? "non-JSON or non-object line on stdout"
        : "stdout carried protocol JSON",
  });
  steps.push({ name: "errors", ok: !outcome.error, detail: outcome.error ?? (outcome.stderr.trim() ? `stderr: ${outcome.stderr.trim().split("\n").at(-1)}` : "none") });
  const exitOk = !outcome.timedOut && outcome.exited && outcome.exitCode === 0;
  const exitDetail = outcome.timedOut
    ? `did not finish within ${timeoutMs}ms`
    : !outcome.exited
      ? "process did not exit after done and stdin close"
      : outcome.exitCode === 0
        ? "process exited 0 after done and stdin close"
        : `process exited ${outcome.exitCode} after done and stdin close`;
  steps.push({ name: "exit", ok: exitOk, detail: exitDetail });
  steps.push(cleanup());
  return finish();
}

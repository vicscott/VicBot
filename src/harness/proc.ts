import { spawnTree, terminateTree } from "../daemon/children";
import type { VEvent } from "../types";
import { confine, noteIsolationGap, type IsolationRequest, type IsolationState } from "./isolation";

export interface Proc {
  lines: AsyncIterable<unknown>;
  write(line: string): void;
  stderr(): string;
  exited: Promise<number | null>;
  kill(): void;
  /** What the operating system is actually enforcing for this child; see isolation.ts. */
  isolation: IsolationState;
}

const UNREQUESTED: IsolationState = { mode: "off", backend: null, enforced: [], notEnforced: [], reason: "no isolation was requested for this run", detail: "" };

/**
 * Harness workers receive the environment but not bridge, speech-provider or Cloud model credentials.
 * A worker can run arbitrary repository code; those keys must not be one `env` read away. The
 * openai-compatible adapter runs in-process and reads VICBOT_MODEL_TOKEN directly, so filtering it
 * from child harnesses does not disable that adapter.
 */
export function harnessEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(?:VICBOT_(?:WECHAT|TELEGRAM)_|VICBOT_ASR_API_KEY$|VICBOT_MODEL_TOKEN$)/.test(key)) env[key] = value;
  }
  return extra ? { ...env, ...extra } : env;
}

/**
 * Spawns a JSON-lines process. Non-JSON stdout lines are skipped; stderr keeps a short tail.
 *
 * `isolation` puts the child behind the host's OS sandbox (isolation.ts). It is applied to the
 * wrapper command, so the worker and every descendant inherit the filesystem, network and program
 * boundary; a `require` setting refuses to start instead of running unconfined.
 */
export function spawnJsonl(
  cmd: string[],
  opts: { cwd: string; stdin?: string; keepStdin?: boolean; env?: Record<string, string>; exactEnv?: boolean; isolation?: IsolationRequest },
): Proc {
  // Most harnesses are CLIs that need the operator's environment (PATH, provider login). The Pi
  // SDK worker is different: its adapter builds a minimal, isolated environment and marks it
  // exact, so no inherited key can stand in for a credential the host did not grant.
  const env = opts.exactEnv ? { ...(opts.env ?? {}) } : harnessEnv(opts.env);
  const confinement = opts.isolation ? confine(cmd, opts.isolation, { env }) : null;
  if (confinement) noteIsolationGap(confinement.state);
  const child = spawnTree(confinement?.command ?? cmd, {
    cwd: opts.cwd,
    stdin: opts.stdin !== undefined || opts.keepStdin ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  if (opts.stdin !== undefined && child.stdin) {
    child.stdin.write(opts.stdin);
    if (!opts.keepStdin) child.stdin.end();
  }
  let tail = "";
  void (async () => {
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
      tail = (tail + new TextDecoder().decode(chunk)).slice(-4000);
    }
  })();
  async function* lines(): AsyncGenerator<unknown> {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          yield JSON.parse(line);
        } catch {}
      }
    }
    const last = buf.trim();
    if (last.startsWith("{")) {
      try {
        yield JSON.parse(last);
      } catch {}
    }
  }
  let killed = false;
  return {
    lines: lines(),
    isolation: confinement?.state ?? UNREQUESTED,
    write(line) {
      if (child.stdin && !killed) child.stdin.write(line.endsWith("\n") ? line : line + "\n");
    },
    stderr: () => tail,
    exited: child.exited.then((code) => code),
    kill() {
      if (killed) return;
      killed = true;
      // The harness may have started tools or MCP servers of its own. Signal the whole group so a
      // descendant cannot keep editing the task's folder after the run has been stopped. Escalation
      // is bounded to the direct child's lifetime: after it exits, the group id may be reused.
      terminateTree(child);
    },
  };
}

/** Drives a process to completion, mapping each JSON line through `map`, and always ends with an exit event. */
export async function* drive(proc: Proc, map: (line: Record<string, unknown>) => VEvent[]): AsyncGenerator<VEvent> {
  for await (const raw of proc.lines) {
    if (raw && typeof raw === "object") yield* map(raw as Record<string, unknown>);
  }
  const code = await proc.exited;
  if (code !== 0) {
    const err = proc.stderr().split("\n").filter((l) => l.trim() && !/extension/i.test(l)).slice(-6).join("\n");
    if (err) yield { kind: "error", text: err };
  }
  yield { kind: "exit", code };
}

export function summarize(input: unknown, max = 160): string {
  const s = typeof input === "string" ? input : JSON.stringify(input ?? "");
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

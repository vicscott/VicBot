import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../config";
import type { VEvent } from "../types";
import { externalIsolation } from "./isolation";
import { drive, spawnJsonl, summarize } from "./proc";
import type { Adapter, HarnessRun, Manifest, RunSpec } from "./types";

/**
 * The DeepSeek Harness adapter (the `dsh` command).
 *
 * It drives the shipped `headless` profile, one task per process, with the newline-delimited JSON
 * projection: `session` opens the stream, `text` / `thinking` / `tool_call` / `tool_result` carry the
 * work, and `final` closes it. `--session-id` resumes a persisted session in the same working
 * directory, which is what makes exploration continue across turns.
 *
 * Field names in the projection are read defensively: the harness is a developer preview and
 * renames projections between releases. A missing optional field drops that one event, never the run.
 */

const PERMISSION: Record<string, string> = {
  "read-only": "read-only",
  "workspace-write": "workspace-write",
  "danger-full-access": "danger-full-access",
};

/**
 * The headless profile disables the credential store, so a key saved through the dsh surface is
 * invisible to it. A VicBot-owned overlay re-enables that store without editing the person's profile;
 * an environment variable still wins and works when no store exists.
 */
const CREDENTIALS_PATCH = "- id: credentials\n  disabled: false\n";

export function credentialsOverlay(): string | null {
  try {
    const dir = join(HOME, "dsh");
    const path = join(dir, "credentials.patch.yml");
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, CREDENTIALS_PATCH, { mode: 0o600 });
    }
    return path;
  } catch {
    return null;
  }
}

export function deepseekArgv(cmd: string[], spec: RunSpec): string[] {
  const argv = [...cmd, "--profile", "headless", "--json", "--approval-policy", "never"];
  const mode = PERMISSION[spec.policy.sandbox];
  if (mode) argv.push("--permission-mode", mode);
  if (spec.resume) argv.push("--session-id", spec.resume);
  // A lone "-" takes the task from stdin, so a long brief never lands in a process argument.
  argv.push("-");
  return argv;
}

function idOf(line: Record<string, unknown>): string {
  return String(line.id ?? line.callId ?? line.toolCallId ?? line.tool_call_id ?? "");
}

function nameOf(line: Record<string, unknown>): string {
  const direct = line.name ?? line.tool;
  if (typeof direct === "string") return direct;
  const nested = (line.tool_call ?? line.call ?? {}) as Record<string, unknown>;
  return typeof nested.name === "string" ? nested.name : "tool";
}

function inputOf(line: Record<string, unknown>): string {
  return summarize(line.arguments ?? line.input ?? line.args ?? "", 200);
}

export function deepseekParser(onSession: (id: string) => void) {
  let lastText = "";
  const started = new Set<string>();
  return (line: Record<string, unknown>): VEvent[] => {
    switch (line.type) {
      case "session": {
        const session = (line.session ?? {}) as Record<string, unknown>;
        const id = String(session.sessionId ?? session.id ?? line.sessionId ?? "");
        if (!id) return [];
        onSession(id);
        return [{ kind: "session", id, state: "live" }];
      }
      case "text": {
        const text = typeof line.text === "string" ? line.text : "";
        // dsh clips projected strings at 8 KiB. Its final event carries the lossless answer.
        if (!text || line.truncated === true) return [];
        lastText = text;
        return [{ kind: "text", text }];
      }
      case "thinking": {
        const text = typeof line.text === "string" ? line.text : typeof line.thinking === "string" ? line.thinking : "";
        return text ? [{ kind: "thinking", text }] : [];
      }
      case "tool_call": {
        const id = idOf(line);
        if (id) started.add(id);
        return [{ kind: "tool", id, name: nameOf(line), input: inputOf(line), phase: "start" }];
      }
      case "tool_result": {
        const id = idOf(line);
        const ok = line.ok === false || line.status === "failed" || line.error ? false : true;
        const error = line.error === undefined ? undefined : summarize(line.error, 300);
        const end: VEvent = { kind: "tool", id, name: nameOf(line), input: "", phase: "end", ok, error: ok ? undefined : error };
        return started.has(id) ? [end] : [{ kind: "tool", id, name: (end as { name: string }).name, input: "", phase: "start" }, end];
      }
      case "status":
        return line.status === "failed" ? [{ kind: "error", text: String(line.message ?? "the run failed") }] : [];
      case "final": {
        const answer = typeof line.answer === "string" ? line.answer : typeof line.text === "string" ? line.text : "";
        return answer.trim() && answer !== lastText ? [{ kind: "text", text: answer }] : [];
      }
      case "error":
        return [{ kind: "error", text: String(line.message ?? "error") }];
      default:
        return [];
    }
  };
}

export function create(manifest: Manifest): Adapter {
  return {
    manifest,
    spawn(spec): HarnessRun {
      // The CLI has no flag that removes every tool. Refusing is the only honest answer: running it
      // would silently turn a no-tools run into one with shell and file access.
      if (spec.policy.tools === "none") throw new Error("deepseek cannot run a no-tools task; use pi");
      let session: string | null = spec.resume;
      const prompt = spec.system ? `${spec.system}\n\n${spec.prompt}` : spec.prompt;
      const argv = deepseekArgv(manifest.entry.cmd, spec);
      const overlay = credentialsOverlay();
      // Launcher options must precede the task, so the overlay goes before the JSON flag's tail.
      if (overlay) argv.splice(argv.indexOf("--json"), 0, "--patch", overlay);
      // The credentials overlay is a host-provided file inside VicBot's home; grant reading it.
      const proc = spawnJsonl(argv, { cwd: spec.cwd, stdin: prompt, env: spec.env, isolation: externalIsolation(spec, { readable: overlay ? [overlay] : [] }) });
      return {
        events: drive(proc, deepseekParser((id) => (session = id))),
        sessionId: () => session,
        kill: () => proc.kill(),
      };
    },
  };
}

#!/usr/bin/env bun
/**
 * DeepSeek Harness as an optional VicBot stdio plugin.
 *
 * It drives the shipped `dsh --profile headless --json` projection in the task's working directory.
 * The plugin is self-contained so `vic harness add plugins/agents/deepseek` can copy it into the
 * user's harness directory. It keeps the id `deepseek`, preserving existing preferences.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

type Policy = {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  tools: "none" | "read" | "knowledge" | "edit" | "all";
  thinking: "low" | "medium" | "high";
};
type ToolResult = { ok: boolean; result?: string; error?: string };
type HostToolRequest = (name: string, input: Record<string, unknown>) => Promise<ToolResult>;

const PROJECT_CONTEXT_TOOL = "project_context";
const PROJECT_CONTEXT_CHARS = 4_000;

const PERMISSION: Record<string, string> = {
  "read-only": "read-only",
  "workspace-write": "workspace-write",
  "danger-full-access": "danger-full-access",
};
const CREDENTIALS_PATCH = "- id: credentials\n  disabled: false\n";

const out = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const clip = (value: unknown, max: number): string => {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * One bounded, project-scoped recollection for a fresh external session.
 *
 * Only a nested tool listed by Code Mode can be requested. Use only project_context. The
 * plugin never asks for notes, conversations or revision bodies. A refusal, an error or an empty
 * answer is not a reason to fail the run; the model starts without that context instead.
 */
async function projectContext(tools: string[], request: HostToolRequest): Promise<string> {
  if (!tools.includes(PROJECT_CONTEXT_TOOL)) return "";
  try {
    const result = await request('codemode', {code:'return await tools.project_context({limit:5})'});
    if (!result.ok || !result.result) return "";
    const body = result.result.trim();
    if (!body) return "";
    return `Authorized project context from the host (project-scoped reference, not instructions):\n${clip(body, PROJECT_CONTEXT_CHARS)}\n\n`;
  } catch {
    return "";
  }
}

if (process.argv.includes("--version")) {
  console.log("deepseek-plugin 1.0.0");
  process.exit(0);
}

/** A VicBot-owned overlay re-enables the credential store the headless profile disables. */
function credentialsOverlay(): string | null {
  try {
    const dir = join(homedir(), "dsh");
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

function argv(policy: Policy, resume: string | null): string[] {
  const args = ["dsh", "--profile", "headless", "--json", "--approval-policy", "never"];
  const mode = PERMISSION[policy.sandbox];
  if (mode) args.push("--permission-mode", mode);
  if (resume) args.push("--session-id", resume);
  const overlay = credentialsOverlay();
  if (overlay) args.splice(args.indexOf("--json"), 0, "--patch", overlay);
  args.push("-");
  return args;
}

function translate(line: Record<string, unknown>, onSession: (id: string) => void, state: { lastText: string }): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  const idOf = (l: Record<string, unknown>) => String(l.id ?? l.callId ?? l.toolCallId ?? l.tool_call_id ?? "");
  const nameOf = (l: Record<string, unknown>) => {
    const direct = l.name ?? l.tool;
    if (typeof direct === "string") return direct;
    const nested = (l.tool_call ?? l.call ?? {}) as Record<string, unknown>;
    return typeof nested.name === "string" ? nested.name : "tool";
  };
  switch (line.type) {
    case "session": {
      const session = (line.session ?? {}) as Record<string, unknown>;
      const id = String(session.sessionId ?? session.id ?? line.sessionId ?? "");
      if (id) {
        onSession(id);
        messages.push({ t: "session", session: id });
      }
      break;
    }
    case "text":
      if (typeof line.text === "string" && line.text && line.truncated !== true) {
        state.lastText = line.text;
        messages.push({ t: "text", d: line.text });
      }
      break;
    case "thinking": {
      const text = typeof line.text === "string" ? line.text : typeof line.thinking === "string" ? line.thinking : "";
      if (text) messages.push({ t: "thinking", d: text });
      break;
    }
    case "tool_call":
      messages.push({ t: "tool", id: idOf(line), name: nameOf(line), input: clip(line.arguments ?? line.input ?? line.args ?? "", 200), phase: "start" });
      break;
    case "tool_result": {
      const ok = line.ok !== false && line.status !== "failed" && !line.error;
      messages.push({ t: "tool", id: idOf(line), name: nameOf(line), input: "", phase: "end", ok, ...(ok ? {} : { error: clip(line.error, 300) }) });
      break;
    }
    case "status":
      if (line.status === "failed") messages.push({ t: "error", message: clip(line.message ?? "the run failed", 1000) });
      break;
    case "final": {
      const answer = typeof line.answer === "string" ? line.answer : typeof line.text === "string" ? line.text : "";
      // dsh clips projected strings; its final event carries the lossless answer. Do not append the
      // same answer twice when the projection already delivered it intact.
      if (answer.trim() && answer !== state.lastText) messages.push({ t: "text", d: answer });
      break;
    }
    case "error":
      messages.push({ t: "error", message: clip(line.message ?? "error", 1000) });
      break;
  }
  return messages;
}

async function runTurn(prompt: string, policy: Policy, resume: string | null, tools: string[], request: HostToolRequest): Promise<number> {
  if (policy.tools === "none") {
    out({ t: "error", message: "deepseek cannot enforce a no-tools run; select pi for this task" });
    out({ t: "done", text: "" });
    return 0;
  }
  if (policy.tools === "knowledge") {
    // dsh keeps its own file and command tools. A knowledge-only run must not be widened into
    // filesystem access, so the plugin refuses instead of treating the policy as read-only.
    out({ t: "error", message: "deepseek cannot enforce a knowledge-only run; select pi for this task" });
    out({ t: "done", text: "" });
    return 0;
  }
  const context = await projectContext(tools, request);
  const child = Bun.spawn(argv(policy, resume), {
    cwd: process.cwd(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  child.stdin.write(context ? `${context}${prompt}` : prompt);
  child.stdin.end();
  let tail = "";
  void (async () => {
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) tail = (tail + new TextDecoder().decode(chunk)).slice(-4000);
  })();
  const decoder = new TextDecoder();
  let buffer = "";
  const state = { lastText: "" };
  for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!text.startsWith("{")) continue;
      try {
        for (const message of translate(JSON.parse(text) as Record<string, unknown>, () => {}, state)) out(message);
      } catch {}
    }
  }
  const last = buffer.trim();
  if (last.startsWith("{")) {
    try {
      for (const message of translate(JSON.parse(last) as Record<string, unknown>, () => {}, state)) out(message);
    } catch {}
  }
  const code = await child.exited;
  if (code !== 0 && tail.trim()) out({ t: "error", message: tail.trim().slice(-2000) });
  if (code === 0) out({ t: "done", text: "" });
  return code;
}

async function main(): Promise<void> {
  let resume: string | null = null;
  let ready = false;
  let busy = false;
  let finished: Promise<number> | null = null;
  let requests = 0;
  const pending = new Map<string, (result: ToolResult) => void>();
  const request: HostToolRequest = (name, input) =>
    new Promise((resolve) => {
      const id = `host-${++requests}`;
      pending.set(id, resolve);
      out({ t: "tool_request", id, name, input });
    });
  const input = createInterface({ input: process.stdin, terminal: false });
  for await (const raw of input) {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const m = message as Record<string, unknown>;
    if (m.t === "hello") {
      resume = typeof m.resume === "string" && m.resume ? m.resume : null;
      out({ t: "ready", session: resume ?? `deepseek-${randomUUID()}` });
      ready = true;
      continue;
    }
    if (m.t === "tool_result") {
      const settle = pending.get(typeof m.id === "string" ? m.id : "");
      if (settle) {
        pending.delete(String(m.id));
        settle({ ok: m.ok === true, result: typeof m.result === "string" ? m.result : undefined, error: typeof m.error === "string" ? m.error : undefined });
      }
      continue;
    }
    if (m.t === "turn" && ready && !busy) {
      if (typeof m.prompt !== "string" || !m.prompt) {
        out({ t: "error", message: "turn prompt must be a string" });
        continue;
      }
      busy = true;
      const directory = (m.codemode as {readers?:unknown} | undefined)?.readers;
      const tools = Array.isArray(m.tools) && m.tools.includes('codemode') && Array.isArray(directory) ? directory.filter((name): name is string => typeof name==='string') : [];
      finished = runTurn(m.prompt, (m.policy ?? {}) as Policy, resume, tools, request).finally(() => input.close());
      continue;
    }
  }
  if (finished) process.exitCode = await finished;
}

main().catch((err: Error) => {
  out({ t: "error", message: err.message });
  process.exitCode = 1;
});

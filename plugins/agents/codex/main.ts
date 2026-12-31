#!/usr/bin/env bun
/**
 * Codex as an optional VicBot stdio plugin.
 *
 * It runs `codex exec --json` in the task's working directory and translates the JSONL stream into
 * the VicBot harness protocol. The plugin is self-contained: `vic harness add plugins/agents/codex`
 * copies this file and its manifest into the user's harness directory, where no VicBot import
 * exists. Removing the plugin leaves Pi as the default runtime for every route and role.
 */
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

type Policy = {
  trust: "read" | "workspace" | "full";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  tools: "none" | "read" | "knowledge" | "edit" | "all";
  thinking: "low" | "medium" | "high";
  network: boolean;
  web: boolean;
  maxMinutes: number;
};

type Turn = { prompt: string; policy: Policy };
type ToolResult = { ok: boolean; result?: string; error?: string };
type HostToolRequest = (name: string, input: Record<string, unknown>) => Promise<ToolResult>;
type CodexEvent = (line: Record<string, unknown>, session: (id: string) => void) => Array<Record<string, unknown>>;

const PROJECT_CONTEXT_TOOL = "project_context";
const PROJECT_CONTEXT_CHARS = 4_000;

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
  console.log("codex-plugin 1.0.0");
  process.exit(0);
}

function argv(policy: Policy, resume: string | null, cwd: string): string[] {
  const effort = `model_reasoning_effort="${policy.thinking}"`;
  const web = policy.web ? ["-c", 'web_search="live"'] : [];
  if (resume) return ["codex", "exec", "resume", resume, "--json", "--skip-git-repo-check", "-c", `sandbox_mode="${policy.sandbox}"`, "-c", effort, ...web, "-"];
  return ["codex", "exec", "--json", "--skip-git-repo-check", "-s", policy.sandbox, "-c", effort, ...web, "-C", cwd, "-"];
}

/** The Codex projection, mapped to VicBot protocol messages instead of VEvents. */
const translate: CodexEvent = (line, onSession) => {
  const item = line.item as Record<string, unknown> | undefined;
  const messages: Array<Record<string, unknown>> = [];
  const tool = (it: Record<string, unknown>): { name: string; input: string } | null => {
    switch (it.type) {
      case "command_execution":
        return { name: "bash", input: clip(it.command, 160) };
      case "file_change":
        return { name: "edit", input: clip(((it.changes as { path?: string }[] | undefined) ?? []).map((c) => c.path).join(", "), 160) };
      case "mcp_tool_call":
        return { name: `${String(it.server)}.${String(it.tool)}`, input: clip(it.arguments, 160) };
      case "web_search":
        return { name: "web_search", input: clip(it.query, 160) };
      default:
        return null;
    }
  };
  switch (line.type) {
    case "thread.started":
      if (typeof line.thread_id === "string" && line.thread_id) {
        onSession(line.thread_id);
        messages.push({ t: "session", session: line.thread_id });
      }
      break;
    case "item.started": {
      const t = item && tool(item);
      if (item && t) messages.push({ t: "tool", id: String(item.id), name: t.name, input: t.input, phase: "start" });
      break;
    }
    case "item.completed": {
      if (!item) break;
      if (item.type === "agent_message" && typeof item.text === "string") messages.push({ t: "text", d: item.text });
      else if (item.type === "reasoning" && typeof item.text === "string") messages.push({ t: "thinking", d: item.text });
      else if (item.type === "error") messages.push({ t: "error", message: clip(item.message ?? "error", 1000) });
      else {
        const t = tool(item);
        if (t) {
          const ok = item.type === "command_execution" ? item.exit_code === 0 : item.status !== "failed";
          messages.push({ t: "tool", id: String(item.id), name: t.name, input: t.input, phase: "end", ok, ...(ok ? {} : { error: clip(item.aggregated_output ?? item.status, 300) }) });
        }
      }
      break;
    }
    case "turn.completed": {
      const u = (line.usage ?? {}) as Record<string, unknown>;
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      messages.push({ t: "usage", in: n(u.input_tokens), out: n(u.output_tokens), cacheRead: n(u.cached_input_tokens), costReported: false });
      break;
    }
    case "turn.failed":
      messages.push({ t: "error", message: clip((line.error as Record<string, unknown> | undefined)?.message ?? "turn failed", 1000) });
      break;
    case "error":
      messages.push({ t: "error", message: clip(line.message ?? "error", 1000) });
      break;
  }
  return messages;
};

async function runTurn(turn: Turn, resume: string | null, tools: string[], request: HostToolRequest): Promise<number> {
  if (turn.policy.tools === "none") {
    out({ t: "error", message: "codex cannot enforce a no-tools run; select pi for this task" });
    out({ t: "done", text: "" });
    return 0;
  }
  if (turn.policy.tools === "knowledge") {
    // Codex always carries its own shell and file tools. A knowledge-only run must not be widened
    // into filesystem access, so the plugin refuses instead of treating the policy as read-only.
    out({ t: "error", message: "codex cannot enforce a knowledge-only run; select pi for this task" });
    out({ t: "done", text: "" });
    return 0;
  }
  const context = await projectContext(tools, request);
  const child = Bun.spawn(argv(turn.policy, resume, process.cwd()), {
    cwd: process.cwd(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  child.stdin.write(context ? `${context}${turn.prompt}` : turn.prompt);
  child.stdin.end();
  let tail = "";
  void (async () => {
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) tail = (tail + new TextDecoder().decode(chunk)).slice(-4000);
  })();
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!text.startsWith("{")) continue;
      try {
        for (const message of translate(JSON.parse(text) as Record<string, unknown>, () => {})) out(message);
      } catch {
        // A non-JSON line or a projection from another Codex version is not a reason to fail the run.
      }
    }
  }
  const last = buffer.trim();
  if (last.startsWith("{")) {
    try {
      for (const message of translate(JSON.parse(last) as Record<string, unknown>, () => {})) out(message);
    } catch {}
  }
  const code = await child.exited;
  if (code !== 0 && tail.trim()) out({ t: "error", message: tail.trim().slice(-2000) });
  if (code === 0) out({ t: "done", text: "" });
  return code;
}

async function main(): Promise<void> {
  let sentReady = false;
  let resume: string | null = null;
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
      out({ t: "ready", session: resume ?? `codex-${randomUUID()}` });
      sentReady = true;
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
    if (m.t === "turn" && sentReady && !busy) {
      if (typeof m.prompt !== "string" || !m.prompt) {
        out({ t: "error", message: "turn prompt must be a string" });
        continue;
      }
      busy = true;
      const directory = (m.codemode as {readers?:unknown} | undefined)?.readers;
      const tools = Array.isArray(m.tools) && m.tools.includes('codemode') && Array.isArray(directory) ? directory.filter((name): name is string => typeof name==='string') : [];
      const policy = (m.policy ?? {}) as Policy;
      finished = runTurn({ prompt: m.prompt, policy }, resume, tools, request).finally(() => input.close());
      continue;
    }
  }
  if (finished) process.exitCode = await finished;
}

main().catch((err: Error) => {
  out({ t: "error", message: err.message });
  process.exitCode = 1;
});

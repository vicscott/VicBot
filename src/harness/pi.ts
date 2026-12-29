import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { piThinking } from "./pi-thinking";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPILED, CONTEXT_DIR, HOME, ROOT } from "../config";
import type { VEvent } from "../types";
import { externalEgress, externalIsolation, modelEgress, piIsolation } from "./isolation";
import { line as protocolLine, parseWorkerLine, wireSpec, piToolNames, PI_KNOWLEDGE_MAX_CHARS, PI_TOOL_RESULT_MAX_CHARS, PI_KNOWLEDGE_TOOL } from "./pi-protocol";
import { PiDispatch } from './pi-dispatch';
import { drive, spawnJsonl, summarize } from "./proc";
import type { Adapter, HarnessRun, Manifest, RunSpec } from "./types";

const READ_TOOLS = "read,ls,grep,find";
const EDIT_TOOLS = "read,bash,edit,write,ls,grep,find";

/** The SDK version this build embeds. Kept beside the dependency it describes. */
export const PI_SDK_VERSION = "1.10.0";

/** The CLI remains available as an explicit compatibility path; the SDK worker is the default. */
export function piDriver(): "sdk" | "cli" {
  const wanted = (process.env.VICBOT_PI_DRIVER ?? "").trim().toLowerCase();
  if (wanted === "cli") return "cli";
  if (wanted === "sdk") return "sdk";
  // The old env spelling is an explicit opt-in for a fake or installed `pi` binary.
  return process.env.VICBOT_PI_CLI === "1" ? "cli" : "sdk";
}

/** pi and omp share the same JSON event family. */
export function piFamilyParser(onSession: (id: string) => void) {
  return (line: Record<string, unknown>): VEvent[] => {
    switch (line.type) {
      case "session":
        if (typeof line.id === "string") {
          onSession(line.id);
          return [{ kind: "session", id: line.id, state: "live" }];
        }
        return [];
      case "message_end": {
        const msg = line.message as Record<string, unknown> | undefined;
        if (!msg || msg.role !== "assistant") return [];
        const out: VEvent[] = [];
        for (const block of (msg.content as Record<string, unknown>[] | undefined) ?? []) {
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) out.push({ kind: "text", text: block.text });
          if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) out.push({ kind: "thinking", text: block.thinking });
        }
        const u = msg.usage as Record<string, unknown> | undefined;
        if (u) {
          const n = (v: unknown) => (v === undefined || v === null ? 0 : typeof v === "number" ? v : Number.NaN);
          const cacheRead = n(u.cacheRead);
          const input = n(u.input) + cacheRead + n(u.cacheWrite);
          const total = (u.cost as Record<string, unknown> | undefined)?.total;
          // Present means reported even when malformed: validation must reject a string or NaN
          // rather than let it pass as "cost unknown".
          const costReported = total !== undefined && total !== null;
          const model = typeof msg.model === "string" && msg.model ? msg.model.slice(0, 80) : undefined;
          out.push({ kind: "usage", input, output: n(u.output), cacheRead, cost: n(total), costReported, ...(model ? { model } : {}) });
        }
        if (msg.stopReason === "error" && typeof msg.errorMessage === "string") out.push({ kind: "error", text: msg.errorMessage });
        return out;
      }
      case "tool_execution_start":
        return [{ kind: "tool", id: String(line.toolCallId), name: String(line.toolName), input: summarize(line.args), phase: "start" }];
      case "tool_execution_end": {
        const ok = line.isError !== true;
        return [{ kind: "tool", id: String(line.toolCallId), name: String(line.toolName), input: "", phase: "end", ok, error: ok ? undefined : summarize(line.result, 300) }];
      }
      default:
        return [];
    }
  };
}

export function systemFile(spec: RunSpec): string | null {
  if (!spec.system) return null;
  mkdirSync(CONTEXT_DIR, { recursive: true });
  const file = join(CONTEXT_DIR, `${spec.runId}.md`);
  writeFileSync(file, spec.system);
  return file;
}

export function piArgv(cmd: string[], spec: RunSpec, file: string | null): string[] {
  const model = spec.model
    ? [...(spec.model.provider ? ["--provider", spec.model.provider] : []), "--model", spec.model.id]
    : [];
  // A knowledge-only run on the CLI path cannot host the custom query tool, so it must fall back
  // to no tools. Falling back to the read set would let a plain question inspect the VicBot home
  // directory and its session store, which is the restriction this mode exists to enforce.
  if (spec.policy.tools === "none" || spec.policy.tools === "knowledge") {
    const argv = [
      ...cmd,
      "-p",
      "--mode",
      "json",
      "--session-dir",
      spec.sessionDir,
      ...model,
      "--thinking",
      piThinking(piAgentDir(), spec.model, "minimal"),
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
    ];
    if (spec.resume) argv.push("--session", spec.resume);
    if (file) argv.push("--system-prompt", file);
    argv.push(spec.prompt);
    return argv;
  }
  const argv = [...cmd, "-p", "--mode", "json", "--session-dir", spec.sessionDir, ...model, "--thinking", piThinking(piAgentDir(), spec.model, spec.policy.thinking)];
  if (spec.resume) argv.push("--session", spec.resume);
  if (spec.policy.tools !== "all") argv.push("--tools", spec.policy.tools === "read" ? READ_TOOLS : EDIT_TOOLS);
  if (file) argv.push("--append-system-prompt", file);
  argv.push(spec.prompt);
  return argv;
}

export function piSpawnEnv(overrides?: Record<string, string>): Record<string, string> {
  return { PI_CACHE_RETENTION: process.env.PI_CACHE_RETENTION || "long", ...(overrides ?? {}) };
}

/**
 * The deployment's Pi agent directory, not the operator's `~/.pi/agent`.
 *
 * Provider credentials and model configuration are read from here. `VICBOT_PI_AGENT_DIR` lets a
 * deployment put that directory somewhere else; an unset value keeps it under VicBot's own home so
 * a test, a fresh install or a hostile task cannot reach the user's personal Pi login.
 */
export function piAgentDir(): string {
  const explicit = process.env.VICBOT_PI_AGENT_DIR?.trim();
  return explicit ? explicit : join(HOME, "pi", "agent");
}

/** Passed through to Pi because they describe the machine, not the operator's credentials. */
const ENV_PASSTHROUGH = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SHELL",
  "USER",
  "LOGNAME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "WINDIR",
  "ProgramFiles",
  "ProgramData",
] as const;

export interface PiSdkEnv {
  env: Record<string, string>;
  /** The disposable HOME; the adapter removes it when the worker exits. */
  home: string;
}

/**
 * A worker gets a disposable HOME, a private temporary directory and VicBot's own agent directory.
 * It does not inherit provider keys, bridge tokens or the operator's Pi config. Task-scoped grants
 * (`spec.env`, for example a browser token) are passed, but cannot override the isolation keys.
 */
export function piSdkEnv(spec: RunSpec): PiSdkEnv {
  const home = mkdtempSync(join(tmpdir(), "vicbot-pi-home-"));
  const tmp = join(home, "tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const agentDir = piAgentDir();
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {};
  for (const key of ENV_PASSTHROUGH) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, spec.env ?? {});
  env.HOME = home;
  env.USERPROFILE = home;
  env.TMPDIR = tmp;
  env.TMP = tmp;
  env.TEMP = tmp;
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_CACHE_HOME = join(home, ".cache");
  env.XDG_DATA_HOME = join(home, ".local", "share");
  env.PI_CODING_AGENT_DIR = agentDir;
  env.PI_CACHE_RETENTION = process.env.PI_CACHE_RETENTION || "long";
  env.NO_COLOR = "1";
  return { env, home };
}

/** The command that starts the SDK worker: this executable in a compiled build, Bun in source. */
export function piWorkerCommand(): string[] {
  const override = process.env.VICBOT_PI_WORKER?.trim();
  if (override) return [process.execPath, "--no-env-file", override];
  if (COMPILED) return [process.execPath, "__pi-worker"];
  // `--no-env-file` is Bun-specific and stops a source run from reading a task's .env. The child is
  // also started in its disposable HOME, never in the task folder, so task bunfig/preload files stay out.
  return [process.execPath, "--no-env-file", join(ROOT, "src", "harness", "pi-worker.ts")];
}

/** Probe result for the SDK entry: the bundle is the runtime, so an external `pi` is not required. */
export function piSdkProbe(): { available: boolean; version: string | null; problem: string | null } {
  return { available: true, version: `pi-sdk ${PI_SDK_VERSION}`, problem: null };
}

/**
 * The SDK worker is one process per run. `kill()` first asks Pi to abort so a tool result can be
 * persisted and a partial answer accounted for; the process tree is terminated if it does not
 * settle within the grace period. A stop is not allowed to leave a descendant editing the folder.
 */
function sdkSpawn(spec: RunSpec): HarnessRun {
  const toolNames = spec.policy.tools === 'none' ? [] : spec.hostTools?.names ?? (spec.knowledgeQuery ? [PI_KNOWLEDGE_TOOL] : []);
  const wire=wireSpec(spec,spec.hostTools?toolNames:!!spec.knowledgeQuery);
  const prepared = piSdkEnv(spec);
  // The native session directory is this run's own writable root; creating it before the sandbox
  // profile is built lets the rule match the directory the kernel will see.
  mkdirSync(spec.sessionDir, { recursive: true });
  let proc: ReturnType<typeof spawnJsonl>;
  try {
    const agentDir = piAgentDir();
    proc = spawnJsonl(piWorkerCommand(), {
      cwd: prepared.home,
      keepStdin: true,
      env: prepared.env,
      exactEnv: true,
      isolation: piIsolation(spec, { home: prepared.home, agentDir, egress: modelEgress({ agentDir, env: prepared.env }).endpoints }),
    });
  } catch (err) {
    rmSync(prepared.home, { recursive: true, force: true });
    throw err;
  }
  void proc.exited.then(
    () => rmSync(prepared.home, { recursive: true, force: true }),
    () => rmSync(prepared.home, { recursive: true, force: true }),
  );
  const knowledge = toolNames.length > 0;
  /** A worker may already have exited; a failed control write must not become a second failure. */
  const send = (message: Parameters<typeof protocolLine>[0]): void => {
    try {
      proc.write(protocolLine(message));
    } catch {}
  };
  const gateway=wire.gateway ? new PiDispatch(wire,spec,()=>{stopping=true;proc.kill();}) : null;
  if(gateway) void proc.exited.then(()=>gateway.dispose(),()=>gateway.dispose());
  proc.write(protocolLine({ t: 'start', spec: wire }));
  let session: string | null = spec.resume;
  let stopping = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let accepted=false;
  async function* events(): AsyncGenerator<VEvent> {
    for await (const raw of proc.lines) {
      const message = parseWorkerLine(raw);
      if (!message) {
        if(gateway){ stopping=true;proc.kill();yield {kind:'error',text:'Invalid Pi gateway message'}; }
        continue;
      }
      if(gateway && !accepted && message.t!=='ready' && !(message.t==='event' && message.event.kind==='error')){
        stopping=true;proc.kill();yield {kind:'error',text:'Unnegotiated Pi gateway'};continue;
      }
      switch (message.t) {
        case "ready": {
          // The worker reports its active tools. The host refuses an unexpected one: a no-tools
          // authorisation is not negotiable, and an extension tool the policy never granted is the
          // same failure even when Pi loaded it by accident.
          const allowed = piToolNames(spec.policy.tools, toolNames);
          const unexpected = (message.tools ?? []).filter((name) => !allowed.includes(name));
          const missing = message.tools === undefined;
          if (accepted || (gateway ? !gateway.accept(message) : unexpected.length || missing)) {
            stopping=true;
            yield { kind: "error", text: `pi exposed tools the run did not grant: ${unexpected.length ? unexpected.join(", ") : "an unreported tool set"}` };
            proc.kill();
            break;
          }
          accepted=true;
          if(gateway && !stopping) send({t:'accepted'});
          session = message.session;
          yield { kind: "session", id: message.session, state: "live", ...(message.model ? { model: message.model } : {}), ...(message.recovered ? { note: message.recovered } : {}) };
          break;
        }
        case 'prompt_check':
          spec.onPromptCheck?.(message.state, message.summarySha256);
          break;
        case 'event': {
          const ev=message.event;
          if(stopping && ev.kind!=='usage' && ev.kind!=='error') break;
          if(gateway && ev.kind==='tool'){
            try {yield gateway.observe(ev);}
            catch {stopping=true;proc.kill();yield {kind:'error',text:'Pi tool receipt or budget mismatch'};}
          } else yield ev;
          break;
        }
        case "knowledge_request": {
          if (!accepted || gateway || !knowledge || stopping || !spec.knowledgeQuery) {
            send({ t: "knowledge_result", id: message.id, ok: false, error: "knowledge_query is not available for this run" });
            break;
          }
          try {
            const answer = spec.knowledgeQuery(message.query);
            const text = String(answer ?? "");
            const bounded = text.length > PI_KNOWLEDGE_MAX_CHARS ? `${text.slice(0, PI_KNOWLEDGE_MAX_CHARS - 1)}…` : text;
            send({ t: "knowledge_result", id: message.id, ok: true, result: bounded });
          } catch (err) {
            send({ t: "knowledge_result", id: message.id, ok: false, error: (err as Error).message || String(err) });
          }
          break;
        }
        case "tool_request": {
          if(gateway){
            try {
              const answer=await gateway.dispatch(message,()=>stopping);
              send({t:'tool_result',id:message.id,ok:true,...answer});
            } catch(err){
              send({t:'tool_result',id:message.id,ok:false,error:(err as Error).message || 'Tool unavailable'});
            }
            break;
          }
          if (!accepted || message.parent || !spec.hostTools || stopping || !toolNames.includes(message.name)) {
            send({ t: "tool_result", id: message.id, ok: false, error: `${message.name} is not available for this run` });
            break;
          }
          try {
            const answer = await spec.hostTools.call(message.name, message.input);
            const text = String(answer ?? "");
            const bounded = text.length > PI_TOOL_RESULT_MAX_CHARS ? `${text.slice(0, PI_TOOL_RESULT_MAX_CHARS - 1)}…` : text;
            send({ t: "tool_result", id: message.id, ok: true, result: bounded });
          } catch (err) {
            send({ t: "tool_result", id: message.id, ok: false, error: (err as Error).message || String(err) });
          }
          break;
        }
        case "done":
          break;
      }
    }
    if (forceTimer) clearTimeout(forceTimer);
    const code = await proc.exited;
    if (code !== 0) {
      const err = proc.stderr().split("\n").filter((l) => l.trim()).slice(-6).join("\n");
      if (err) yield { kind: "error", text: err.slice(-2000) };
    }
    yield { kind: "exit", code };
  }
  return {
    events: events(),
    steer(text) {
      if (!stopping) send({ t: "steer", text });
    },
    sessionId: () => session,
    kill() {
      if (stopping) return;
      stopping = true;
      send({ t: "abort" });
      forceTimer = setTimeout(() => proc.kill(), 2000);
      (forceTimer as unknown as { unref?: () => void }).unref?.();
    },
  };
}

export function create(manifest: Manifest): Adapter {
  return {
    manifest,
    spawn(spec): HarnessRun {
      if (piDriver() === "cli") {
        let session: string | null = spec.resume;
        mkdirSync(spec.sessionDir, { recursive: true });
        // pi's long prompt cache is safe with VicBot's stable system prefix and same-task resume only.
        // A daemon-wide or per-run setting still wins; default to the longer retention otherwise.
        const env = piSpawnEnv(spec.env);
        const file = systemFile(spec);
        // The CLI is an external binary: it keeps its own login and cache in the account's home, so
        // only VicBot's data is closed, the session store and prompt file are granted explicitly,
        // and its own process tree keeps exec.
        const isolation = externalIsolation(spec, {
          writable: [spec.sessionDir],
          readable: file ? [file] : [],
          egress: externalEgress(env),
        });
        const proc = spawnJsonl(piArgv(manifest.entry.cmd, spec, file), { cwd: spec.cwd, env, isolation });
        return {
          events: drive(proc, piFamilyParser((id) => (session = id))),
          sessionId: () => session,
          kill: () => proc.kill(),
        };
      }
      return sdkSpawn(spec);
    },
  };
}

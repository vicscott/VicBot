import { SCRIPT_NAME, SCRIPT_MAX_CHARS, validateReader } from './pi-contract';
import type { VEvent } from "../types";
import { externalIsolation } from "./isolation";
import { spawnJsonl, summarize } from "./proc";
import type { Adapter, HarnessRun, Manifest } from "./types";

const PROTOCOL = "1.4";

const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
const field = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\s+/g, " ").trim();
  return s ? clip(s, max) : undefined;
};
/** A reported access time must be plausible: ms since epoch, not before 2000, not far in the future. */
const accessTime = (v: unknown): number | undefined => {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  const t = Math.round(v);
  return t >= 946_684_800_000 && t <= Date.now() + 24 * 3_600_000 ? t : undefined;
};

/**
 * The JSON-lines loader for third-party harnesses: hello → ready, turn → text|thinking|tool|source|usage|approval|done.
 * Approvals are denied unless the run holds full trust, and the ledger sees each one through the event stream.
 * A source message is a harness claim (it fetched this URL); VicBot records it and verifies nothing.
 */
export function create(manifest: Manifest): Adapter {
  return {
    manifest,
    spawn(spec): HarnessRun {
      const stop = new AbortController();
      const readers = spec.policy.tools === 'none' ? [] : [...(spec.hostTools?.names ?? [])];
      let calls = 0;
      const budget = spec.policy.maxToolCalls ?? 15;
      const used = new Set<string>();
      let session: string | null = spec.resume;
      const proc = spawnJsonl(manifest.entry.cmd, { cwd: spec.cwd, keepStdin: true, env: spec.env, isolation: externalIsolation(spec) });
      proc.write(JSON.stringify({ t: "hello", protocol: PROTOCOL, caps: {}, resume: spec.resume }));
      async function* events(): AsyncGenerator<VEvent> {
        let sentTurn = false;
        let finished = false;
        for await (const raw of proc.lines) {
          const m = raw as Record<string, unknown>;
          switch (m.t) {
            case "ready":
              if (typeof m.session === "string") {
                session = m.session;
                yield { kind: "session", id: m.session, state: "live" };
              }
              if (!sentTurn) {
                sentTurn = true;
                const prompt = spec.system ? `${spec.system}\n\n${spec.prompt}` : spec.prompt;
                // No-widening rule: a run that was authorised with no tools is sent as no tools.
                const tools = readers.length ? [SCRIPT_NAME] : [];
                const instructions = readers.length ? `\nUse codemode with {code: string}. Inside the script use await api(name) and return await tools.NAME(args). Available: ${readers.join(', ')}.` : '';
                proc.write(JSON.stringify({ t:'turn',prompt,tools,...(readers.length ? {codemode:{readers,instructions}} : {}),policy:spec.policy,...(spec.model ? {model:spec.model} : {}) }));
              }
              break;
            case "session":
              // A plugin may learn its native cursor only after starting the work (Codex's
              // thread.started, DSH's session event). A later update is how the host records the
              // cursor it can actually resume, without inventing one during the handshake.
              if (typeof m.session === "string" && m.session && m.session !== session) {
                session = m.session;
                yield { kind: "session", id: m.session, state: "live" };
              }
              break;
            case "text":
              yield { kind: "text", text: String(m.d ?? "") };
              break;
            case "thinking":
              yield { kind: "thinking", text: String(m.d ?? "") };
              break;
            case "tool":
              yield { kind: "tool", id: String(m.id), name: String(m.name), input: summarize(m.input), phase: m.phase === "end" ? "end" : "start", ok: m.ok !== false };
              break;
            case "tool_request": {
              const id = typeof m.id === "string" && m.id.length <= 64 ? m.id : "";
              const name = typeof m.name === "string" && m.name.length <= 80 ? m.name : "";
              const input = m.input && typeof m.input === "object" && !Array.isArray(m.input) ? m.input : {};
              if (!id || !name) {
                proc.write(JSON.stringify({ t: "tool_result", id, ok: false, error: "invalid tool request" }));
                break;
              }
              const code = (input as {code?:unknown}).code;
              const allowed = sentTurn && name===SCRIPT_NAME && readers.length && !used.has(id) && ++calls<=budget && typeof code==='string' && code.length>0 && code.length<=SCRIPT_MAX_CHARS;
              yield { kind:'tool',id,name,input:'',phase:'start' };
              if (!allowed) {
                yield { kind: "tool", id, name, input: "", phase: "end", ok: false, error: `${name} is not available for this run` };
                proc.write(JSON.stringify({ t: "tool_result", id, ok: false, error: `${name} is not available for this run` }));
                break;
              }
              used.add(id);
              const trace: VEvent[]=[];
              try {
                const {codeTool}=await import('./pi-codemode');
                const tool=codeTool(readers,async()=>{},async(parent,child,args,signal)=>{
                  const current=()=>!signal.aborted && !stop.signal.aborted && (spec.piGateway?.current() ?? true);
                  if(!current() || !readers.includes(child) || ++calls>budget) throw Error('Unavailable tool');
                  validateReader(child,args,true);
                  const base={kind:'tool' as const,id:crypto.randomUUID(),parentToolCallId:parent,name:child,input:''};
                  trace.push({...base,phase:'start'});
                  let ok=false;
                  try {
                    const value=await spec.hostTools!.call(child,args,{script:true,current});
                    if(!current() || typeof value!=='string' || value.length>65536)throw Error('Unavailable result');
                    const parsed=JSON.parse(value);
                    ok=true;
                    return parsed;
                  } finally {trace.push({...base,phase:'end',ok});}
                });
                const answer=await tool.execute(id,{code},stop.signal,undefined,{} as never);
                const content=answer.content[0];
                if(content?.type!=='text')throw Error('Missing script result');
                yield* trace.splice(0);
                const bounded=content.text;
                yield { kind: "tool", id, name, input: "", phase: "end", ok: true };
                proc.write(JSON.stringify({ t: "tool_result", id, ok: true, result: bounded }));
              } catch (err) {
                yield* trace;
                const error = ((err as Error).message || String(err)).slice(0, 2000);
                yield { kind: "tool", id, name, input: "", phase: "end", ok: false, error };
                proc.write(JSON.stringify({ t: "tool_result", id, ok: false, error }));
              }
              break;
            }
            case "source": {
              const url = typeof m.url === "string" ? m.url.trim() : "";
              if (!url || url.length > 2000) break;
              yield { kind: "source", url, title: field(m.title, 300), span: field(m.span, 1000), accessedAt: accessTime(m.accessedAt), tool: field(m.tool, 64) };
              break;
            }
            case "usage": {
              // A missing token field means zero; a present field must already be a number. Never
              // coerce a string like "100" into a valid report. For cost, "reported" means the
              // plugin supplied a value, whatever its type: a string or object then reaches
              // validation as malformed instead of being mistaken for "cost unknown". Only an
              // explicit costReported:false suppresses dollars.
              const n = (v: unknown) => (v === undefined || v === null ? 0 : typeof v === "number" ? v : Number.NaN);
              const costPresent = m.cost !== undefined && m.cost !== null;
              const costReported = m.costReported === false ? false : costPresent || m.costReported === true;
              const model = field(m.model, 80);
              yield { kind: "usage", input: n(m.in), output: n(m.out), cacheRead: n(m.cacheRead), cost: costPresent ? n(m.cost) : Number.NaN, costReported, ...(model ? { model } : {}) };
              break;
            }
            case "approval": {
              const allow = spec.policy.trust === "full";
              proc.write(JSON.stringify({ t: "decision", id: m.id, allow }));
              yield { kind: "notice", text: `approval ${String(m.tool)}: ${allow ? "allowed (full trust)" : "denied (trust below full)"}` };
              break;
            }
            case "done":
              finished = true;
              if (typeof m.text === "string" && m.text) yield { kind: "text", text: m.text };
              proc.kill();
              break;
            case "error":
              yield { kind: "error", text: String(m.message ?? "error") };
              break;
          }
        }
        const code = await proc.exited;
        // A plugin that crashes before saying done is a failure; surface its stderr, not just the code.
        if (!finished && code !== 0 && code !== null) {
          const err = proc.stderr().split("\n").map((l) => l.trim()).filter(Boolean).slice(-6).join("\n");
          if (err) yield { kind: "error", text: err.slice(-1000) };
        }
        yield { kind: "exit", code };
      }
      return { events: events(), sessionId: () => session, kill: () => {stop.abort();proc.kill();} };
    },
  };
}

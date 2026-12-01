import type { VEvent } from "../types";
import { spawnJsonl, summarize } from "./proc";
import type { Adapter, HarnessRun, Manifest } from "./types";

const PROTOCOL = "1.3";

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
      let session: string | null = spec.resume;
      const proc = spawnJsonl(manifest.entry.cmd, { cwd: spec.cwd, keepStdin: true, env: spec.env });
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
                const policy = spec.policy.tools === "none" ? { ...spec.policy, tools: "read" as const } : spec.policy;
                proc.write(JSON.stringify({ t: "turn", prompt, tools: [], policy }));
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
      return { events: events(), sessionId: () => session, kill: () => proc.kill() };
    },
  };
}

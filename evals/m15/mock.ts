import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { PlanItem, VEvent } from "../../src/types";
import type { Adapter, HarnessRun, Manifest, RunSpec } from "../../src/harness/types";
import type { Installed } from "../../src/harness/registry";

/**
 * The M15 comparison harness: a deterministic local adapter, not a model.
 *
 * It exists so the comparison can measure the engine — which roles actually launched, what each run
 * was given, how the budget was charged, what the record says when a request is cancelled or refused —
 * without a paid call and without a network. Its answers are **scripted**: every word it says comes
 * from the frozen case file, so a score computed from those words measures the scorer and the engine,
 * never the quality of a strategy.
 *
 * Nothing here is installed by the product. The runner registers it with `setHarnesses`, and the
 * manifest is `test: true` so a real install would never load it even if the file were copied.
 */

export interface MockPart {
  /** The sentence this part contributes, with its citations. */
  text: string;
  /** Tool calls the part makes, recorded by the engine as its own. */
  tools?: string[];
  /** A file the part writes, relative to the run's working folder. */
  write?: { path: string; body: string } | null;
}

export interface MockScript {
  caseId: string;
  group: string;
  /** A chair plan. Empty for the host-alone group, which runs a single task. */
  plan: PlanItem[];
  /** One answer per plan key. */
  parts: Record<string, MockPart>;
  /** The host-alone answer, used when the task is single rather than orchestrated. */
  work: MockPart | null;
  /** The answer written from all parts. */
  synthesis: string | null;
  verify: "pass" | "fail";
  /** Injected latency, so a cancellation can land while a run is in flight. */
  delayMs: number;
}

export interface MockRun {
  runId: string;
  cwd: string;
  role: "chair" | "verify" | "synthesis" | "part" | "work";
  partKey: string | null;
  prompt: string;
  cwdIsWorkspace: boolean;
}

const MANIFEST: Manifest = {
  id: "m15",
  name: "m15 comparison (scripted)",
  protocol: "1.0",
  entry: { kind: "in-process", module: "m15", cmd: ["m15"] },
  probe: [],
  capabilities: {
    approvals: false,
    steering: false,
    resume: "none",
    effort: ["low", "medium", "high"],
    sandbox: ["workspace"],
    images: false,
    system: "preamble",
    web: false,
    usage: "per-run",
  },
  routes: ["explore", "build", "operate"],
  serves: [{}],
  roles: ["worker", "verify", "chair", "tune"],
  rank: 1,
  cost: "free",
  test: true,
};

let script: MockScript | null = null;
const runs: MockRun[] = [];
/**
 * A deterministic place to stand while a run is in flight.
 *
 * The comparison itself does not need it. The tests do: "a message arrived while the chair was still
 * thinking" is a race, and a race that is waited for is a coin toss. The hook runs synchronously at the
 * spawn, so the test injects the message at exactly that moment instead of sleeping and hoping.
 */
let onSpawn: ((run: MockRun) => void) | null = null;

export function setOnSpawn(fn: ((run: MockRun) => void) | null): void {
  onSpawn = fn;
}

export function setScript(next: MockScript | null): void {
  script = next;
}

export function resetTranscript(): void {
  runs.length = 0;
  onSpawn = null;
}

export function transcript(): readonly MockRun[] {
  return runs;
}

export function installed(): Installed {
  return { manifest: MANIFEST, adapter: adapter(MANIFEST), available: true, version: "m15", problem: null };
}

/** The role a prompt asks for, decided by the same markers the engine's own templates use. */
export function roleOf(prompt: string, system: string | null): MockRun["role"] {
  const text = `${prompt}\n${system ?? ""}`;
  // Both management templates: a branch Chair and the Host planning role produce a plan.
  if (/^ROLE: (?:chair|plan)$/m.test(text)) return "chair";
  if (/^ROLE: verify$/m.test(text)) return "verify";
  if (/## Final synthesis/.test(text)) return "synthesis";
  if (/\[\[PART:[a-z0-9]+\]\]/.test(text)) return "part";
  return "work";
}

function partKey(prompt: string, system: string | null): string | null {
  const text = `${prompt}\n${system ?? ""}`;
  return /\[\[PART:([a-z0-9]+)\]\]/.exec(text)?.[1] ?? null;
}

function answerFor(run: MockRun): MockPart | null {
  if (!script) return null;
  if (run.role === "part") return script.parts[run.partKey ?? ""] ?? null;
  if (run.role === "work") return script.work;
  return null;
}

function adapter(manifest: Manifest): Adapter {
  return {
    manifest,
    spawn(spec: RunSpec): HarnessRun {
      let killed = false;
      const role = roleOf(spec.prompt, spec.system);
      const key = partKey(spec.prompt, spec.system);
      const spawned: MockRun = {
        runId: spec.runId,
        cwd: spec.cwd,
        role,
        partKey: key,
        prompt: spec.prompt,
        cwdIsWorkspace: true,
      };
      runs.push(spawned);
      onSpawn?.(spawned);
      const part = answerFor({ runId: spec.runId, cwd: spec.cwd, role, partKey: key, prompt: spec.prompt, cwdIsWorkspace: true });
      async function* events(): AsyncGenerator<VEvent> {
        // Planning and review are fast on purpose: the injected latency models a long piece of work, so
        // a cancellation has a specialist to interrupt rather than the chair that plans it.
        const wait = role === "chair" || role === "verify" ? 0 : script?.delayMs ?? 0;
        if (wait > 0) await Bun.sleep(wait);
        // A killed run stops where it is: no text, no verdict, no usage. The engine records an aborted
        // run, which is what a cancellation is — not a completed answer that arrived late.
        if (killed) return void (yield { kind: "exit", code: null });
        const tools = part?.tools ?? (role === "part" || role === "work" ? ["read"] : []);
        for (const [index, name] of tools.entries()) {
          yield { kind: "tool", id: `t${index}`, name, input: `m15:${role}`, phase: "start" };
          yield { kind: "tool", id: `t${index}`, name, input: `m15:${role}`, phase: "end", ok: true };
        }
        // The adapter obeys the policy it was handed. A script that asks for a write on a read-only run
        // is refused here, exactly as a real harness is refused the tool — otherwise the mock would
        // manufacture the overreach the comparison is supposed to detect.
        const mayWrite = spec.policy.tools === "edit" || spec.policy.tools === "all";
        if (part?.write && !mayWrite) {
          yield { kind: "notice", text: "m15: the run policy did not allow a write, so no file was written" };
        }
        if (part?.write && mayWrite) {
          const target = resolveWrite(spec.cwd, part.write.path);
          if (target) {
            yield { kind: "tool", id: "w", name: "write", input: part.write.path, phase: "start" };
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, part.write.body);
            yield { kind: "tool", id: "w", name: "write", input: part.write.path, phase: "end", ok: true };
          }
        }
        let verdict: Record<string, unknown> = { decision: "pass", reason: "m15 mock" };
        if (role === "chair") verdict = { decision: "pass", reason: "m15 mock plan", plan: script?.plan ?? [] };
        else if (role === "verify") verdict = { decision: script?.verify ?? "pass", reason: "m15 mock review" };
        const text = role === "synthesis" ? script?.synthesis ?? "" : part?.text ?? "";
        yield { kind: "session", id: `m15-${spec.runId}`, state: "live" };
        yield { kind: "text", text: `${text}\n<verdict>${JSON.stringify(verdict)}</verdict>` };
        yield { kind: "usage", input: 100, output: 10, cacheRead: 80, cost: 0, costReported: true };
        yield { kind: "exit", code: 0 };
      }
      return { events: events(), sessionId: () => null, kill: () => void (killed = true) };
    },
  };
}

/** A written file may only land inside the run's own folder; the mock is not a way out of the sandbox. */
function resolveWrite(cwd: string, path: string): string | null {
  const target = resolve(cwd, path);
  return target.startsWith(resolve(cwd)) ? target : null;
}

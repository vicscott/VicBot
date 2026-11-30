import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { claimsForAnswer, isNoChangeClaim } from "../citations";
import { retrievalCheck, type PageFetcher } from "../retrieval";
import { LIMITS } from "../config";
import { drainStream, killTree, spawnTree } from "../daemon/children";
import type { Check, Task } from "../types";

export interface CheckOutcome {
  check: Check;
  ok: boolean;
  detail: string;
  /** The check could not run for an environmental reason; retrying the work will not help. */
  blocked?: boolean;
}

/** `cmd`/`test` checks run through the platform shell, so a Windows daemon can run them too. */
export function shellFor(cmd: string, platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", cmd] : ["/bin/sh", "-c", cmd];
}

export async function runCommand(cmd: string, cwd: string, timeoutSec = LIMITS.checkTimeoutSec): Promise<{ ok: boolean; detail: string }> {
  const child = spawnTree(shellFor(cmd), { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const deadline = Math.max(1, timeoutSec * 1000);
  // Drain continuously but retain only a diagnostic tail. A byte cap here would turn a verbose
  // successful command into a broken pipe; the operation deadline is the bound that matters.
  const out = drainStream(child.stdout);
  const err = drainStream(child.stderr);
  let timedOut = false;
  let expire!: (value: { timeout: true }) => void;
  const deadlineResult = new Promise<{ timeout: true }>((resolve) => {
    expire = resolve;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    // A shell command can start a build or test runner that outlives its parent. Signal the group,
    // not only the shell, at the check's deadline. `killTree` is a no-op once the shell has exited.
    killTree(child, "SIGKILL");
    expire({ timeout: true });
  }, deadline);
  let code: number | null = null;
  try {
    // Race the whole operation, not only pipe EOF: a child that closes its output and keeps
    // running must still return at the deadline, even if termination does not take effect.
    const result = await Promise.race([
      child.exited.then((exitCode) => ({ exitCode })),
      deadlineResult,
    ]);
    if ("timeout" in result) {
      timedOut = true;
      killTree(child, "SIGKILL");
    } else {
      code = result.exitCode;
      // A successful command is complete only when its output pipes are also closed. A descendant
      // that inherited a pipe and keeps it open still hits the same deadline; the timer is not
      // cleared until draining finishes.
      const drained = await Promise.race([
        Promise.all([out.done, err.done]).then(() => null),
        deadlineResult,
      ]);
      if (drained && "timeout" in drained) timedOut = true;
    }
  } finally {
    clearTimeout(timer);
    await Promise.allSettled([out.cancel(), err.cancel()]);
  }
  const tail = (out.tail() + (err.tail() ? `\n${err.tail()}` : "")).trim().slice(-1500);
  if (timedOut || code === null) {
    return { ok: false, detail: `timed out after ${timeoutSec}s\n${tail}` };
  }
  return { ok: code === 0, detail: `exit ${code}${tail ? `\n${tail}` : ""}` };
}

export interface DeterministicOptions {
  /** Test seam for the retrieval check; production uses the guarded public fetcher. */
  fetchPage?: PageFetcher;
}

export async function runDeterministic(task: Task, check: Check, opts: DeterministicOptions = {}): Promise<CheckOutcome | null> {
  switch (check.kind) {
    case "cmd":
    case "test": {
      const r = await runCommand(check.cmd, task.cwd, check.timeoutSec);
      return { check, ...r };
    }
    case "file": {
      const path = resolve(task.cwd, check.path);
      if (!existsSync(path)) return { check, ok: false, detail: `${check.path} does not exist` };
      if (check.contains && !readFileSync(path, "utf8").includes(check.contains)) return { check, ok: false, detail: `${check.path} does not contain "${check.contains}"` };
      return { check, ok: true, detail: `${check.path} ok` };
    }
    case "citations": {
      const found = claimsForAnswer(task.result ?? "", task.id);
      if (!found.claims.length) {
        if (check.allowEmpty) return { check, ok: true, detail: "no claim-like sentences were found; this check allows an empty answer" };
        return { check, ok: false, detail: "no claim-like sentences were found in the answer, so citation coverage cannot be checked" };
      }
      // Only contracts that allow an empty answer may discount a clearly labelled no-change sentence.
      const ignored = check.allowEmpty ? found.claims.filter((c) => !c.cited && isNoChangeClaim(c.text)) : [];
      const counted = found.claims.filter((c) => !ignored.includes(c));
      const cited = counted.filter((c) => c.cited).length;
      const min = Math.round(check.minCoverage * 100);
      if (!counted.length) {
        return { check, ok: false, detail: "the answer only says that nothing changed, but no sentence names and cites what was checked" };
      }
      const pct = Math.round((cited / counted.length) * 100);
      if (cited / counted.length + 1e-9 < check.minCoverage) {
        const uncited = counted
          .filter((c) => !c.cited)
          .slice(0, 3)
          .map((c) => `"${c.text.length > 120 ? `${c.text.slice(0, 119)}…` : c.text}"`)
          .join("; ");
        return { check, ok: false, detail: `${cited}/${counted.length} claims carry a citation (${pct}%), below the ${min}% minimum. Uncited: ${uncited}` };
      }
      const note = ignored.length ? `; ${ignored.length} no-change statement${ignored.length > 1 ? "s" : ""} did not need a citation` : "";
      return { check, ok: true, detail: `${cited}/${counted.length} claims carry a citation (${pct}% ≥ ${min}%)${note}` };
    }
    case "retrieval":
      return { check, ...(await retrievalCheck(task, check, opts.fetchPage)) };
    default:
      return null;
  }
}

export type ReviewerCheck = Extract<Check, { kind: "judge" | "support" }>;
export type Reviewer = (check: ReviewerCheck) => Promise<{ ok: boolean; detail: string; blocked?: boolean }>;

/**
 * Deterministic checks first; reviews only when they all pass, so a broken build never costs a review.
 * Judge reviews run before support, which fetches pages and calls a reviewer. Human checks are returned
 * for the gate to turn into a card.
 */
export async function verify(task: Task, review: Reviewer): Promise<{ outcomes: CheckOutcome[]; human: Extract<Check, { kind: "human" }>[] }> {
  const outcomes: CheckOutcome[] = [];
  for (const check of task.contract.acceptance) {
    const r = await runDeterministic(task, check);
    if (r) outcomes.push(r);
  }
  if (outcomes.some((o) => !o.ok)) return { outcomes, human: [] };
  for (const check of task.contract.acceptance) {
    if (check.kind !== "judge") continue;
    outcomes.push({ check, ...(await review(check)) });
    if (!outcomes.at(-1)!.ok) return { outcomes, human: [] };
  }
  for (const check of task.contract.acceptance) {
    if (check.kind !== "support") continue;
    outcomes.push({ check, ...(await review(check)) });
    if (!outcomes.at(-1)!.ok) return { outcomes, human: [] };
  }
  return { outcomes, human: task.contract.acceptance.filter((c): c is Extract<Check, { kind: "human" }> => c.kind === "human") };
}

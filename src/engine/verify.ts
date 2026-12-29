import { existsSync, readFileSync, statSync, lstatSync, realpathSync } from "node:fs";
import {scanWorkspaceFiles} from './workspace-index';
import {sep} from 'node:path';
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { claimsForAnswer, isNoChangeClaim } from "../citations";
import { retrievalCheck, type PageFetcher } from "../retrieval";
import { LIMITS } from "../config";
import { drainStream, killTree, spawnTree } from "../daemon/children";
import type { ArtifactReceipt, Check, CheckReceipt, Task } from "../types";
import { articleBriefCheck, articleEvidenceCheck } from "../article-understanding";
import { capabilityCheck } from "../capabilities/registry";
import { emptyResultProblem, outlineResultProblem, reviewedPlanDraft } from "./acceptance";

export interface CheckOutcome {
  check: Check;
  ok: boolean;
  detail: string;
  /** The check could not run for an environmental reason; retrying the work will not help. */
  blocked?: boolean;
  /** Requirement ids the reviewer did not establish as met, for a narrowed rework decision. */
  failedRequirements?: number[];
  verifiedGaps?: number[];
  /** Paths, hashes, commands and exit codes observed by this check. */
  receipt?: CheckReceipt;
}

/** A small RFC-4180-style reader; enough for sample sheets, with quoted commas and CRLF. */
function csvRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

export interface CommandResult {
  ok: boolean;
  detail: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

/** A deterministic file receipt. Hashing bytes is independent of what the model says about them. */
export function deliveryFiles(task:Task){
  if(task.meta.fileDelivery!=='1')return '';
  const root=realpathSync(task.cwd);let left=24000;
  const inputs=scanWorkspaceFiles(root,256).filter(name=>task.goal.includes(name)&&!task.contract.artifacts.includes(name)&&/\.(txt|tex|md|csv|bib|tsv)$/i.test(name));
  return [...task.contract.artifacts,...inputs].map(name=>{
    const file=resolve(root,name);
    if(!file.startsWith(root+sep)||lstatSync(file).isSymbolicLink()||realpathSync(file)!==file)throw Error('Invalid output path');
    const stat=statSync(file);if(!stat.isFile()||stat.size>8_000_000)throw Error('Unsupported output');
    const bytes=readFileSync(file);const digest=createHash('sha256').update(bytes).digest('hex');
    const text=bytes.includes(0)?'':bytes.toString('utf8').slice(0,left);left-=text.length;
    return `${inputs.includes(name)?'Input reference only, never an output':'Delivered file'} ${name} SHA256 ${digest}\n${text}`;
  }).join('\n');
}
export function fileReceipt(cwd: string, path: string): ArtifactReceipt {
  const full = resolve(cwd, path);
  if (!existsSync(full)) return { path, exists: false, sha256: null, bytes: null };
  try {
    const bytes = readFileSync(full);
    return { path, exists: true, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: statSync(full).size };
  } catch {
    return { path, exists: false, sha256: null, bytes: null };
  }
}

/** `cmd`/`test` checks run through the platform shell, so a Windows daemon can run them too. */
export function shellFor(cmd: string, platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", cmd] : ["/bin/sh", "-c", cmd];
}

export async function runCommand(
  cmd: string,
  cwd: string,
  timeoutSec = LIMITS.checkTimeoutSec,
  expectedExit = 0,
): Promise<CommandResult> {
  const started = Date.now();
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
  const durationMs = Date.now() - started;
  if (timedOut || code === null) {
    return { ok: false, detail: `timed out after ${timeoutSec}s\n${tail}`, exitCode: null, timedOut: true, durationMs };
  }
  const expected = expectedExit === 0 ? "" : ` (expected ${expectedExit})`;
  return { ok: code === expectedExit, detail: `exit ${code}${expected}${tail ? `\n${tail}` : ""}`, exitCode: code, timedOut: false, durationMs };
}

export interface DeterministicOptions {
  /** Test seam for the retrieval check; production uses the guarded public fetcher. */
  fetchPage?: PageFetcher;
}

export async function runDeterministic(task: Task, check: Check, opts: DeterministicOptions = {}): Promise<CheckOutcome | null> {
  switch (check.kind) {
    case "cmd":
    case "test": {
      const expected = check.expectExit ?? 0;
      // A preview/dry-run must be read-only. Hash the artifacts it could touch before and after;
      // a command that writes one is a failed preview even when it exits 0.
      const watched = check.readonly
        ? [...new Set([...task.contract.artifacts, ...task.contract.acceptance.flatMap((c) => (c.kind === "file" || c.kind === "artifact" || c.kind === "table" ? [c.path] : []))])]
        : [];
      const before = new Map(watched.map((path) => [path, fileReceipt(task.cwd, path).sha256]));
      const r = await runCommand(check.cmd, task.cwd, check.timeoutSec, expected);
      const changed = watched.filter((path) => before.get(path) !== fileReceipt(task.cwd, path).sha256);
      const receipt: CheckReceipt = { cmd: check.cmd, expectExit: expected, exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs, ...(changed.length ? { changed } : {}) };
      if (changed.length) {
        return { check, ok: false, detail: `${r.detail}\na read-only check changed: ${changed.join(", ")}`, receipt };
      }
      return { check, ...r, receipt };
    }
    case "file": {
      const receipt = fileReceipt(task.cwd, check.path);
      if (!receipt.exists) return { check, ok: false, detail: `${check.path} does not exist`, receipt };
      if (check.contains && !readFileSync(resolve(task.cwd, check.path), "utf8").includes(check.contains))
        return { check, ok: false, detail: `${check.path} does not contain "${check.contains}"`, receipt: { ...receipt, contains: false } };
      if (check.sha256 && receipt.sha256 !== check.sha256.toLowerCase())
        return { check, ok: false, detail: `${check.path} has SHA-256 ${receipt.sha256}, not the pinned ${check.sha256}`, receipt };
      return { check, ok: true, detail: `${check.path} ok${check.sha256 ? " (SHA-256 matched)" : ""}`, receipt: { ...receipt, contains: check.contains ? true : undefined } };
    }
    case "artifact": {
      const receipt = fileReceipt(task.cwd, check.path);
      if (!receipt.exists) return { check, ok: false, detail: `${check.path} does not exist`, receipt };
      if (check.minBytes !== undefined && (receipt.bytes ?? 0) < check.minBytes)
        return { check, ok: false, detail: `${check.path} has ${receipt.bytes ?? 0} bytes, below the required ${check.minBytes}`, receipt };
      if (check.sha256 && receipt.sha256 !== check.sha256.toLowerCase())
        return { check, ok: false, detail: `${check.path} has SHA-256 ${receipt.sha256}, not the pinned ${check.sha256}`, receipt };
      return { check, ok: true, detail: `${check.path} exists${receipt.bytes !== null ? ` (${receipt.bytes} bytes)` : ""}${check.sha256 ? ", SHA-256 matched" : ""}`, receipt };
    }
    case "table": {
      const receipt = fileReceipt(task.cwd, check.path);
      if (!receipt.exists) return { check, ok: false, detail: `${check.path} does not exist`, receipt };
      if ((receipt.bytes ?? 0) > 5_000_000) return { check, ok: false, detail: `${check.path} is larger than 5 MB; a table check is bounded`, receipt };
      const delimiter = check.delimiter === "tab" ? "\t" : (check.delimiter ?? ",");
      const rows = csvRows(readFileSync(resolve(task.cwd, check.path), "utf8"), delimiter);
      if (!rows.length) return { check, ok: false, detail: `${check.path} is empty`, receipt: { ...receipt, rows: 0 } };
      const columns = rows[0]!.map((cell) => cell.trim());
      const data = rows.slice(1);
      const duplicateHeader = columns.find((name, index) => name && columns.indexOf(name) !== index);
      const missing = (check.required ?? []).filter((name) => !columns.includes(name));
      const uniqueCounts: Record<string, number> = {};
      for (const [name, expected] of Object.entries(check.unique ?? {})) {
        const at = columns.indexOf(name);
        if (at < 0) {
          uniqueCounts[name] = 0;
          continue;
        }
        uniqueCounts[name] = new Set(data.map((row) => (row[at] ?? "").trim()).filter(Boolean)).size;
      }
      const problems: string[] = [];
      if (duplicateHeader) problems.push(`duplicate header "${duplicateHeader}"`);
      if (missing.length) problems.push(`missing required column(s): ${missing.join(", ")}`);
      if (check.rows !== undefined && data.length !== check.rows) problems.push(`${data.length} data row(s), expected ${check.rows}`);
      for (const [name, expected] of Object.entries(uniqueCounts)) {
        if (expected !== check.unique![name]) problems.push(`${name} has ${expected} distinct value(s), expected ${check.unique![name]}`);
      }
      const counts = Object.entries(uniqueCounts).map(([name, count]) => `${name}=${count}`).join(", ");
      const detail = problems.length
        ? `${check.path}: ${problems.join("; ")}`
        : `${check.path}: ${data.length} data row(s)${counts ? `; ${counts}` : ""}; required columns present`;
      return { check, ok: problems.length === 0, detail, receipt: { ...receipt, rows: data.length, columns, uniqueCounts, missing } };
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
    case "article-understanding":
      return { check, ...articleEvidenceCheck(task) };
    case "article-brief":
      return { check, ...(capabilityCheck(task, check.kind) ?? articleBriefCheck(task)) };
    case "capability":
      return { check, ...(capabilityCheck(task, check.check, check.check) ?? { ok: false, detail: "the task's capability cannot run this check" }) };
    default:
      return null;
  }
}

export type ReviewerCheck = Extract<Check, { kind: "judge" | "support" }>;
export type Reviewer = (check: ReviewerCheck) => Promise<{ ok: boolean; detail: string; blocked?: boolean; failedRequirements?: number[] }>;

/**
 * Deterministic checks first; reviews only when they all pass, so a broken build never costs a review.
 * Judge reviews run before support, which fetches pages and calls a reviewer. Human checks are returned
 * for the gate to turn into a card.
 */
export async function verify(
  task: Task,
  review: Reviewer,
): Promise<{ outcomes: CheckOutcome[]; human: Extract<Check, { kind: "human" }>[]; artifacts: ArtifactReceipt[] }> {
  const outcomes: CheckOutcome[] = [];
  const artifacts = task.contract.artifacts.map((path) => fileReceipt(task.cwd, path));
  // Only an explicit, evidenced request for a blank template may pass this structural gate.
  const empty = emptyResultProblem(task.result);
  const checksTemplate = task.meta.deliveryCoverage === '1' && !task.parentId && task.contract.acceptance.some(c=>c.kind==='judge');
  const outline = checksTemplate ? outlineResultProblem(task.result) : null;
  if (outline) {
    return {
      outcomes: [{ check: { id: "deliverable", kind: "judge", rubric: "The result must contain developed content, not only an outline." }, ok: false, detail: outline }],
      human: [],
      artifacts,
    };
  }
  if (empty && !checksTemplate && !reviewedPlanDraft(task)) {
    return {
      outcomes: [{ check: { id: "deliverable", kind: "judge", rubric: "The result must contain substantive content, not only a template." }, ok: false, detail: empty }],
      human: [],
      artifacts,
    };
  }
  if (checksTemplate && task.meta.fileDelivery === '1') {
    for (const artifact of artifacts) {
      const name = artifact.path;
      if (!/\.(pdf|json)$/iu.test(name)) continue;
      const check = {id:`open:${name}`,kind:'artifact' as const,path:name};
      try {
        const root = realpathSync(task.cwd);
        const path = resolve(root,name);
        if (!path.startsWith(root+sep) || realpathSync(path)!==path || !artifact.sha256 || !artifact.bytes || artifact.bytes>8_000_000) throw Error();
        if (/\.pdf$/iu.test(name)) {
          const {extractPdf}=await import('../attachments');
          if (!(await extractPdf(path)).pages) throw Error();
        } else JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(path)));
        if (fileReceipt(root,name).sha256!==artifact.sha256) throw Error();
        outcomes.push({check,ok:true,detail:`Opened and parsed ${name}`,receipt:artifact});
      } catch {
        outcomes.push({check,ok:false,detail:`Cannot verify that ${name} opens and parses at the submitted version.`,receipt:artifact});
      }
    }
    if (outcomes.some(o=>!o.ok)) return {outcomes,human:[],artifacts};
  }
  for (const check of task.contract.acceptance) {
    const r = await runDeterministic(task, check);
    if (r) outcomes.push(r);
  }
  if (outcomes.some((o) => !o.ok)) return { outcomes, human: [], artifacts };
  for (const check of task.contract.acceptance) {
    if (check.kind !== "judge") continue;
    outcomes.push({ check, ...(await review(check)) });
    if (!outcomes.at(-1)!.ok) return { outcomes, human: [], artifacts };
  }
  for (const check of task.contract.acceptance) {
    if (check.kind !== "support") continue;
    outcomes.push({ check, ...(await review(check)) });
    if (!outcomes.at(-1)!.ok) return { outcomes, human: [], artifacts };
  }
  return { outcomes, human: task.contract.acceptance.filter((c): c is Extract<Check, { kind: "human" }> => c.kind === "human"), artifacts };
}

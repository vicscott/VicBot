import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { db } from "../store";
import { withArtifacts } from "./contract";
import type { Task } from "../types";
import { handoffArtifacts, registerHandoffArtifacts, type HandoffRejection } from "../reviewer/handoff-record";

/**
 * The Host's acceptance of finished work.
 *
 * This is deliberately separate from a Reviewer record. A Reviewer writes a bounded observation of
 * what the record shows; only the Host may decide that a task is finished. The functions here make
 * that decision observable: they inspect the brief, the parent's own receipts and the handoff files a
 * completed child actually left, and they never promote a child's judge verdict into a parent pass.
 */

// Only formatting can establish structural emptiness. The Verifier evaluates the
// meaning of filled cells (including missing-value labels) against the actual goal.
function substantive(value: string): boolean {
  return value.replace(/<!--[\s\S]*?-->/g, '').replace(/[\s`*_~>|]/g, '').length > 0;
}

function tableCells(line: string): string[] {
  const clean = line.replace(/^\s*\|/, "").replace(/\|\s*$/, "");
  return clean.split("|").map((cell) => cell.trim());
}

/**
 * A document made only of headings and short list labels. This is an outline of a deliverable, not
 * the developed deliverable itself. It is structural (no topic vocabulary), and deliberately narrow:
 * one developed paragraph, a table row with data, or a long list item makes it not an outline.
 */
export function outlineResultProblem(result: string | null | undefined): string | null {
  const raw = (result ?? "").trim();
  if (!raw) return null;
  let headings = 0;
  let bullets = 0;
  let developed = 0;
  let tableRows = 0;
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line) || /^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      headings += 1;
      continue;
    }
    if (line.startsWith("|")) {
      tableRows += 1;
      continue;
    }
    const bullet = /^(?:[-*+•]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      bullets += 1;
      const body = bullet[1]!.trim();
      if (body.length > 220 || body.split(/\s+/).filter(Boolean).length > 28) developed += 1;
      continue;
    }
    developed += 1;
  }
  if (headings < 1 || bullets < 4 || developed > 0 || tableRows > 0) return null;
  return "the result is only an outline: headings and short list labels without developed content";
}

/**
 * A result containing only headings, separators and empty table cells.
 * A plain, short answer is not judged here; the shape has to be structural before "empty" is claimed.
 */
export function emptyResultProblem(result: string | null | undefined): string | null {
  const raw = (result ?? "").trim();
  if (!raw) return null;
  let structural = false;
  let hasContent = false;
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index]!;
    if (/^#{1,6}\s/.test(text) || /^(-{3,}|\*{3,}|_{3,})$/.test(text)) {
      structural = true;
      continue;
    }
    if (/^\|?[\s:|-]+\|?$/.test(text) && text.includes("-")) {
      structural = true;
      continue;
    }
    if (text.startsWith("|")) {
      structural = true;
      // The header row names the columns; it is part of the template, not the result. Only the rows
      // below the separator can carry data.
      const next = lines[index + 1] ?? "";
      const header = /^\|?[\s:|-]+\|?$/.test(next) && next.includes("-");
      if (!header && tableCells(text).some(substantive)) hasContent = true;
      continue;
    }
    const body = text.replace(/^(?:[-*+]|\d+[.)])\s+/, "");
    if (substantive(body)) hasContent = true;
  }
  if (!structural || hasContent) return null;
  return "the result is only a template: headings or empty table cells without data";
}

// A planned draft can itself be a blank form. The root must independently
// establish that the user requested the blank form before publishing it.
export function reviewedPlanDraft(task: Task): boolean {
  if (!task.parentId || !task.planKey) return false;
  const root = db().task(task.rootId);
  return !!root && !root.parentId && root.meta.deliveryCoverage === '1' &&
    root.contract.acceptance.some(check => check.kind === 'judge');
}

/** A stable hash of the exact accepted result; no text is copied into a ledger row. */
export function resultHash(result: string | null | undefined): string {
  return createHash("sha256").update(result ?? "").digest("hex");
}

export interface AcceptanceCheckState {
  id: string;
  kind: string;
  ok: boolean;
  runAtParent: true;
}

export interface AcceptanceRecord {
  version: 1;
  authority: "host";
  taskId: string;
  decision: "done" | "verify" | "blocked";
  reason: string | null;
  resultHash: string;
  briefRevision: number | null;
  checks: AcceptanceCheckState[];
  handoffArtifacts: string[];
  rejectedHandoff: HandoffRejection[];
  digest: string;
  at: number;
}

function latestChecks(taskId: string, after = 0, offset = 0): Map<string, { id: string; ok: boolean; kind: string }> {
  const latest = new Map<string, { id: string; ok: boolean; kind: string }>();
  const history = db().checks(taskId);
  const start = Number.isSafeInteger(offset) && offset >= 0 && offset <= history.length ? offset : 0;
  for (const check of history.slice(start)) if (check.id > after) latest.set(check.checkId, { id: check.checkId, ok: check.ok, kind: check.kind });
  return latest;
}

function briefRevision(taskId: string): number | null {
  try {
    const row = db().db.query("SELECT MAX(revision) n FROM task_brief_versions WHERE task_id=?").get(taskId) as { n: number | null } | null;
    return row?.n ?? null;
  } catch {
    return null;
  }
}

/** The completed children whose files may belong to this parent's delivery, planned or handed off. */
function completedChildren(taskId: string): Task[] {
  return db()
    .children(taskId)
    .filter((child) => child.status === "done")
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Register a completed child's real files and merge only those receipts into the parent's declared
 * artifacts. This is a Host bookkeeping action, not a child pass: it adds a path whose bytes were
 * observed, never a check result. A path that escapes the folder, is a symlink, is empty or changed
 * since the child recorded it is never added.
 */
export function registerCompletedHandoffs(parent: Task): { handoff: string[]; merged: string[]; rejected: HandoffRejection[]; stale: string[] } {
  const rejected: HandoffRejection[] = [];
  for (const child of completedChildren(parent.id)) {
    try {
      const registration = registerHandoffArtifacts(child, parent);
      if (registration.record) rejected.push(...registration.record.rejected);
    } catch {
      // Registration is bookkeeping. A failure must not turn the parent's status into a lie; the
      // goal review will see the missing receipt and report it.
    }
  }
  const registered = handoffArtifacts(db().db, parent.id);
  const handoff = registered.filter((artifact) => !artifact.stale).map((artifact) => artifact.path);
  const current = db().task(parent.id) ?? parent;
  const merged = withArtifacts(current.contract, handoff);
  if (merged !== current.contract) db().patchTask(parent.id, { contract: merged });
  const stale = registered.filter((artifact) => artifact.stale).map((artifact) => artifact.path);
  return { handoff, merged: merged.artifacts, rejected, stale };
}

export interface CompletionGate {
  action: "done" | "verify" | "blocked";
  reason: string | null;
  resultHash: string;
  checks: AcceptanceCheckState[];
  handoffArtifacts: string[];
  rejectedHandoff: HandoffRejection[];
}

/**
 * Whether a handoff parent may be reported done.
 *
 * The parent's own acceptance checks are the authority. If any of them has no passing record on the
 * parent, the completion is sent to the ordinary verify path (which runs the parent's reviewer and
 * records the parent's check rows). A child's pass is never substituted. Missing declared artifacts and
 * an empty template can be answered without another model call and block at once.
 */
export function handoffCompletionGate(parent: Task, result: string | null | undefined = parent.result): CompletionGate {
  const registered = registerCompletedHandoffs(parent);
  // No pre-existing pass can attest to a newly returned candidate, even with an identical check ID.
  const latest = latestChecks(parent.id, parent.status === 'waiting_child' ? Infinity : Number(parent.meta.handoffCheckFloor ?? 0));
  const checks: AcceptanceCheckState[] = parent.contract.acceptance.map((check) => ({
    id: check.id,
    kind: check.kind,
    ok: latest.get(check.id)?.kind === check.kind && latest.get(check.id)?.ok === true,
    runAtParent: true,
  }));
  const empty = emptyResultProblem(result) ?? (parent.meta.deliveryCoverage === '1' && !parent.parentId ? outlineResultProblem(result) : null);
  const cwd = resolve(parent.cwd);
  const outside = parent.contract.artifacts.filter((path) => {
    if (!path.trim() || isAbsolute(path)) return true;
    const absolute = resolve(cwd, path);
    return absolute === cwd || !absolute.startsWith(cwd + sep) || relative(cwd, absolute).startsWith("..");
  });
  const missing = parent.contract.artifacts.filter((path) => {
    try {
      const info = statSync(resolve(parent.cwd, path));
      return !info.isFile() || info.size === 0;
    } catch {
      return true;
    }
  });
  const base = { resultHash: resultHash(result), checks, handoffArtifacts: registered.handoff, rejectedHandoff: registered.rejected };
  if (empty) return { ...base, action: "blocked", reason: empty };
  if (outside.length) return { ...base, action: "blocked", reason: `declared artifact(s) are outside the working folder: ${outside.join(", ")}` };
  if (registered.stale.some((path) => parent.contract.artifacts.includes(path))) {
    return { ...base, action: "blocked", reason: "a handed-off file changed after the child recorded it; the old receipt is stale" };
  }
  const transfer = completedChildren(parent.id).filter(child => !child.planKey).at(-1);
  if (transfer) {
    const accepted = new Set(handoffArtifacts(db().db,parent.id)
      .filter(file => file.childTaskId === transfer.id && !file.stale).map(file => file.path));
    const absent = transfer.contract.artifacts.filter(path => !accepted.has(path));
    if (absent.length) return { ...base, action:'blocked', reason:`missing valid handoff receipt for ${absent.join(', ')}` };
  }
  if (missing.length) return { ...base, action: "blocked", reason: `declared artifact(s) are missing: ${missing.join(", ")}` };
  // A parent check with a passing row on the parent itself is already satisfied. A missing or failed
  // row means the parent has not run this acceptance; verify must be the next step.
  if (checks.some((check) => !check.ok)) return { ...base, action: "verify", reason: "the parent has not run every acceptance check on its own receipt" };
  return { ...base, action: "done", reason: null };
}

function acceptanceDigest(record: Omit<AcceptanceRecord, "digest" | "at">): string {
  return createHash("sha256")
    .update(JSON.stringify({
      version: record.version,
      authority: record.authority,
      taskId: record.taskId,
      decision: record.decision,
      reason: record.reason,
      resultHash: record.resultHash,
      briefRevision: record.briefRevision,
      checks: record.checks,
      handoffArtifacts: record.handoffArtifacts,
      rejectedHandoff: record.rejectedHandoff,
    }))
    .digest("hex");
}

/**
 * The Host's decision is a ledger row, appended and never rewritten. The Reviewer's batch in
 * `review_records` stays a separate record; this function does not touch it.
 */
export function recordHostAcceptance(
  task: Task,
  decision: AcceptanceRecord["decision"],
  reason: string | null,
  gate?: CompletionGate,
  result: string | null | undefined = task.result,
): AcceptanceRecord {
  // A Talk reuses its task for new questions. The scheduler's turn offset
  // counts that task's rows. The handoff floor above is a global row ID.
  const offset = task.role === 'chat' && !task.parentId ? Number(task.meta.turnCheckOffset ?? 0) : 0;
  const checks = gate?.checks ?? [...latestChecks(task.id, 0, offset).values()].map((check) => ({ ...check, runAtParent: true as const }));
  const handoff = gate?.handoffArtifacts ?? handoffArtifacts(db().db, task.id).filter((artifact) => !artifact.stale).map((artifact) => artifact.path);
  const base: Omit<AcceptanceRecord, "digest" | "at"> = {
    version: 1,
    authority: "host",
    taskId: task.id,
    decision,
    reason,
    resultHash: resultHash(result),
    briefRevision: briefRevision(task.id),
    checks,
    handoffArtifacts: handoff,
    rejectedHandoff: gate?.rejectedHandoff ?? [],
  };
  const digest = acceptanceDigest(base);
  const prior = db()
    .ledgerRows(task.id, 200)
    .find((row) => row.action === "acceptance.record" && (row.detail as { digest?: unknown }).digest === digest);
  if (prior) return prior.detail as unknown as AcceptanceRecord;
  const record: AcceptanceRecord = { ...base, digest, at: Date.now() };
  db().ledger({ taskId: task.id, runId: null, action: "acceptance.record", initiator: "host", device: null, detail: record as unknown as Record<string, unknown> });
  return record;
}

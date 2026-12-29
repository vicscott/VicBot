import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Database } from "bun:sqlite";
import { db } from "../store";
import type { Task } from "../types";

/**
 * The record a completed child leaves for its parent.
 *
 * A child may have written files in the shared working folder. The parent may show those files as
 * delivery evidence only when they are real, inside the parent's own working folder and unchanged
 * since the child recorded them. This module records receipts (path, size, SHA-256) and never copies
 * the child's answer, its judge verdict or a check's `ok` flag: a child passing its own review is not
 * the parent passing the parent goal.
 *
 * The record is an append-only ledger row. `handoffArtifacts` re-reads the current bytes and marks a
 * later change stale, so a removed or edited file cannot keep flowing back as the delivered version.
 */
export const HANDOFF_RECORD_VERSION = 1;
const MAX_ARTIFACTS = 30;
const MAX_BYTES = 16 * 1024 * 1024;

export type HandoffRejectionReason =
  | "outside"
  | "symlink"
  | "not-file"
  | "missing"
  | "empty"
  | "too-large"
  | "changed";

export interface HandoffRejection {
  path: string;
  reason: HandoffRejectionReason;
  detail?: string;
}

export interface HandoffArtifact {
  path: string;
  exists: true;
  sha256: string;
  bytes: number;
  childTaskId: string;
}

export interface HandoffRecord {
  version: typeof HANDOFF_RECORD_VERSION;
  parentTaskId: string;
  childTaskId: string;
  cwd: string;
  artifacts: HandoffArtifact[];
  rejected: HandoffRejection[];
  digest: string;
  at: number;
}

export interface HandoffRegistration {
  record: HandoffRecord | null;
  wrote: boolean;
  reason?: string;
}

export interface RegisteredHandoffArtifact extends HandoffArtifact {
  /** True when the bytes on disk no longer match this receipt. */
  stale: boolean;
  /** The activity sequence of the registration, when indexed. */
  seq: number | null;
}

interface Candidate {
  path: string;
  sha256: string | null;
  bytes: number | null;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function relativePath(path: string): string | null {
  const clean = path.trim();
  if (!clean || isAbsolute(clean) || clean.includes("\0")) return null;
  return clean;
}

/**
 * Inspect a path below `root` without following a symlink. Every component is checked, so a symlinked
 * parent cannot make a file outside the working folder look like a delivered artifact.
 */
function inspect(root: string, path: string): { ok: true; absolute: string } | { ok: false; reason: HandoffRejectionReason; detail?: string } | null {
  const rel = relativePath(path);
  if (!rel) return { ok: false, reason: "outside" };
  const base = resolve(root);
  const absolute = resolve(base, rel);
  if (absolute === base || !absolute.startsWith(base + sep)) return { ok: false, reason: "outside" };
  const parts = relative(base, absolute).split(sep);
  let current = base;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, reason: "missing" };
      return { ok: false, reason: "missing", detail: (error as Error).message };
    }
    if (info.isSymbolicLink()) return { ok: false, reason: "symlink", detail: part };
    const last = index === parts.length - 1;
    if (last && !info.isFile()) return { ok: false, reason: "not-file" };
    if (!last && !info.isDirectory()) return { ok: false, reason: "missing" };
  }
  return { ok: true, absolute };
}

/** Every path the child said it produced, with the hash it recorded when it did. */
function candidates(child: Task): Candidate[] {
  const found = new Map<string, Candidate>();
  const add = (path: unknown, sha256: unknown = null, bytes: unknown = null) => {
    if (typeof path !== "string" || !path.trim()) return;
    const normalized = path.trim();
    const current = found.get(normalized);
    const hash = typeof sha256 === "string" && /^[a-f0-9]{64}$/i.test(sha256) ? sha256.toLowerCase() : null;
    found.set(normalized, {
      path: normalized,
      sha256: hash ?? current?.sha256 ?? null,
      bytes: typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : current?.bytes ?? null,
    });
  };
  for (const path of child.contract.artifacts) add(path);
  const store = db();
  const artifactEvent = [...store.events(child.id)].reverse().find((row) => row.event.kind === "artifacts");
  if (artifactEvent?.event.kind === "artifacts") for (const artifact of artifactEvent.event.artifacts) add(artifact.path, artifact.sha256, artifact.bytes);
  for (const check of store.checks(child.id)) {
    const receipt = check.receipt;
    if (receipt && (check.kind === "file" || check.kind === "artifact" || check.kind === "table")) add(receipt.path, receipt.sha256, receipt.bytes);
  }
  return [...found.values()].slice(0, MAX_ARTIFACTS);
}

function recordDigest(record: Omit<HandoffRecord, "digest" | "at">): string {
  return digest({
    version: record.version,
    parentTaskId: record.parentTaskId,
    childTaskId: record.childTaskId,
    cwd: record.cwd,
    artifacts: record.artifacts.map((entry) => [entry.path, entry.sha256, entry.bytes]),
    rejected: record.rejected.map((entry) => [entry.path, entry.reason]),
  });
}

function parseRecord(value: unknown): HandoffRecord | null {
  const raw = typeof value === "string" ? JSON.parse(value) : value;
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Partial<HandoffRecord>;
  if (record.version !== HANDOFF_RECORD_VERSION || typeof record.parentTaskId !== "string" || typeof record.childTaskId !== "string") return null;
  if (typeof record.cwd !== "string" || typeof record.digest !== "string" || typeof record.at !== "number") return null;
  const artifacts = Array.isArray(record.artifacts)
    ? record.artifacts.flatMap((entry) => {
        const item = entry as Partial<HandoffArtifact>;
        return typeof item.path === "string" && typeof item.sha256 === "string" && typeof item.bytes === "number" && typeof item.childTaskId === "string"
          ? [{ path: item.path, exists: true as const, sha256: item.sha256, bytes: item.bytes, childTaskId: item.childTaskId }]
          : [];
      })
    : [];
  const rejected = Array.isArray(record.rejected)
    ? record.rejected.flatMap((entry) => {
        const item = entry as Partial<HandoffRejection>;
        return typeof item.path === "string" && typeof item.reason === "string"
          ? [{ path: item.path, reason: item.reason as HandoffRejectionReason, ...(typeof item.detail === "string" ? { detail: item.detail } : {}) }]
          : [];
      })
    : [];
  return { ...(record as HandoffRecord), artifacts, rejected };
}

/**
 * Record the files a completed child actually left in the shared folder.
 *
 * Nothing is accepted from the child's prose or verdict. A path is registered only when it is below
 * the parent's working folder, is a regular file, is not empty and still has the bytes the child's
 * receipt named. Rejected paths stay on the record with a reason; they never become evidence.
 */
export function registerHandoffArtifacts(child: Task, parent: Task): HandoffRegistration {
  if (child.parentId !== parent.id || child.status !== "done") return { record: null, wrote: false, reason: "only a completed child can hand files to its parent" };
  if (child.rootId !== parent.rootId || resolve(child.cwd) !== resolve(parent.cwd) ||
      (child.meta.project && child.meta.project !== parent.meta.project) || child.meta.mergedInto ||
      (child.meta.actorDevice && parent.meta.actorDevice && child.meta.actorDevice !== parent.meta.actorDevice))
    return { record:null, wrote:false, reason:'handoff identity or workspace mismatch' };
  const found = candidates(child);
  if (!found.length) return { record: null, wrote: false, reason: "the child declared no files" };
  const artifacts: HandoffArtifact[] = [];
  const rejected: HandoffRejection[] = [];
  // A registration is a versioned receipt. If the same child already registered a path, the bytes
  // must still match that receipt; re-registering a changed file would turn an edit into a new
  // delivery and hide the stale version.
  const prior = new Map(
    handoffRecords(db().db, parent.id)
      .filter((entry) => entry.childTaskId === child.id)
      .flatMap((entry) => entry.artifacts.map((artifact) => [artifact.path, artifact] as const)),
  );
  for (const candidate of found) {
    const inspected = inspect(parent.cwd, candidate.path);
    if (!inspected) {
      rejected.push({ path: candidate.path, reason: "outside" });
      continue;
    }
    if (!inspected.ok) {
      rejected.push({ path: candidate.path, reason: inspected.reason, ...(inspected.detail ? { detail: inspected.detail } : {}) });
      continue;
    }
    let info;
    try {
      info = lstatSync(inspected.absolute);
    } catch {
      rejected.push({ path: candidate.path, reason: "missing" });
      continue;
    }
    if (info.size <= 0) {
      rejected.push({ path: candidate.path, reason: "empty" });
      continue;
    }
    if (info.size > MAX_BYTES) {
      rejected.push({ path: candidate.path, reason: "too-large" });
      continue;
    }
    const bytes = readFileSync(inspected.absolute);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const expected = candidate.sha256 ?? prior.get(candidate.path)?.sha256 ?? null;
    if (expected && expected !== sha256) {
      rejected.push({ path: candidate.path, reason: "changed" });
      continue;
    }
    artifacts.push({ path: candidate.path, exists: true, sha256, bytes: bytes.length, childTaskId: child.id });
  }
  const base: Omit<HandoffRecord, "digest" | "at"> = {
    version: HANDOFF_RECORD_VERSION,
    parentTaskId: parent.id,
    childTaskId: child.id,
    cwd: parent.cwd,
    artifacts,
    rejected,
  };
  const value = recordDigest(base);
  const store = db();
  const already = store
    .ledgerRows(parent.id, 200)
    .find((row) => row.action === "handoff.register" && (row.detail as { digest?: unknown }).digest === value);
  if (already) return { record: parseRecord(already.detail), wrote: false };
  const record: HandoffRecord = { ...base, digest: value, at: Date.now() };
  store.ledger({ taskId: parent.id, runId: null, action: "handoff.register", initiator: "engine", device: null, detail: record as unknown as Record<string, unknown> });
  return { record, wrote: true };
}

/** Ledger sequence for a registration, when the activity index has seen it. */
function sequence(sql: Database, ledgerId: number): number | null {
  const row = sql.query("SELECT seq FROM conversation_activity WHERE source='ledger' AND ref=CAST(? AS TEXT) LIMIT 1").get(ledgerId) as { seq: number } | null;
  return row?.seq ?? null;
}

export interface HandoffWindow {
  /** The final activity sequence that may be read; a later registration is a newer claim. */
  endSeq?: number;
  endTs?: number;
}

/**
 * Every handoff registration for a parent, oldest first. `endSeq`/`endTs` keep a completion review
 * from seeing a file that was registered after the completion it is judging.
 */
export function handoffRecords(sql: Database, parentTaskId: string, window: HandoffWindow = {}): (HandoffRecord & { ledgerId: number; seq: number | null })[] {
  const rows = sql
    .query("SELECT id,ts,detail FROM ledger WHERE task_id=? AND action='handoff.register' ORDER BY id")
    .all(parentTaskId) as { id: number; ts: number; detail: string }[];
  const out: (HandoffRecord & { ledgerId: number; seq: number | null })[] = [];
  for (const row of rows) {
    const seq = sequence(sql, row.id);
    if (window.endSeq !== undefined && seq !== null && seq > window.endSeq) continue;
    if (window.endSeq !== undefined && seq === null && window.endTs !== undefined && row.ts > window.endTs) continue;
    try {
      const record = parseRecord(row.detail);
      if (record) out.push({ ...record, ledgerId: row.id, seq });
    } catch {
      // A malformed row is not evidence. It is also not an approval.
    }
  }
  return out;
}

function currentHash(absolute: string): string | null {
  try {
    const info = lstatSync(absolute);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_BYTES) return null;
    return createHash("sha256").update(readFileSync(absolute)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * The current set of registered artifacts for a parent. A later registration wins for the same path;
 * a later rejection retires it. An artifact whose bytes changed after the receipt is returned as stale
 * rather than silently counted as delivered.
 */
export function handoffArtifacts(sql: Database, parentTaskId: string, window: HandoffWindow = {}): RegisteredHandoffArtifact[] {
  const current = new Map<string, RegisteredHandoffArtifact>();
  for (const record of handoffRecords(sql, parentTaskId, window)) {
    for (const rejected of record.rejected) {
      // A changed file is the old receipt with new bytes: keep the old version visible as stale so
      // the parent's completion can refuse it. A path rejected for being outside or missing is not
      // evidence at all and is removed.
      if (rejected.reason === "changed" && current.has(rejected.path)) current.get(rejected.path)!.stale = true;
      else current.delete(rejected.path);
    }
    for (const artifact of record.artifacts) {
      const inspected = inspect(record.cwd, artifact.path);
      const absolute = inspected?.ok ? inspected.absolute : null;
      const now = absolute ? currentHash(absolute) : null;
      current.set(artifact.path, { ...artifact, stale: now !== artifact.sha256, seq: record.seq });
    }
  }
  return [...current.values()].sort((a, b) => a.path.localeCompare(b.path));
}

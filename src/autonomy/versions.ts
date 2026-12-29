/**
 * Which version of the work's input is current, and what the person decided about it.
 *
 * A correction is not a new task. It is the same subject delivered again with different content, and the
 * record has to say so without being asked: the version number, the digest that tells two deliveries
 * apart, where the version came from, and whether the person has accepted it yet.
 *
 * Two records live here, and they answer different questions:
 *
 * - **Versions** of a subject (in personal mode, the data a piece of work is computed from). v2, v3 and
 *   v4 of one table are three versions of one subject, and a version that has not been decided yet is
 *   `unconfirmed` — the person has not frozen it.
 * - **Results**: what each delivered step was computed *from*. A result stamped with input v2 stays
 *   that way; a newer input version makes the result stale, and that is a readable fact rather than a
 *   guess about the text.
 *
 * Both live on the root task's meta, because a subject is shared by every step under one piece of work.
 */
import { db } from "../store";
import type { Task } from "../types";

export type VersionDecision = "confirmed" | "unconfirmed" | "rejected";

export interface ResultVersion {
  /** 1-based, monotonic per subject. */
  version: number;
  /** Content digest of the delivered text. Two versions with one digest are one version. */
  digest: string;
  /** Where it came from: the request or task that delivered it. Never a model's own claim. */
  source: string;
  decision: VersionDecision;
  recordedAt: number;
  decidedAt: number | null;
  /** When a newer version of the same subject was recorded. The decision is history and is kept. */
  supersededAt: number | null;
}

export interface SubjectVersions {
  subject: string;
  versions: ResultVersion[];
}

export interface InputUse {
  subject: string;
  version: number;
}

/** One delivered step and the input version it was computed from. */
export interface ResultStamp {
  /** The step's position in the tree: `root`, or `<parentId>:<part name>`. */
  subject: string;
  taskId: string;
  /** Digest of the delivered text. The same text is the same delivery, so its input stamp holds. */
  digest: string;
  usedInput: InputUse | null;
  deliveredAt: number;
}

/** Task meta keys. Strings, like every other meta value. */
export const VERSIONS_META = "autonomyVersions";
export const RESULTS_META = "autonomyResults";
/** The subject every step of one piece of work is computed from, unless a caller names another. */
export const INPUT_SUBJECT = "input";
export const ROOT_SUBJECT = "root";

const MAX_SUBJECTS = 16;
const MAX_VERSIONS = 24;
const MAX_RESULTS = 48;
const DIGEST_CHARS = 16;
const DECISIONS: readonly VersionDecision[] = ["confirmed", "unconfirmed", "rejected"];

/** A stable short digest, the same construction the candidate identity uses. */
export function resultDigest(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, DIGEST_CHARS);
}

/** The part name without its round prefix: a re-planned part is still the same part. */
export function partOfKey(key: string | null): string | null {
  if (!key) return null;
  const cut = key.indexOf(":");
  return cut >= 0 ? key.slice(cut + 1) : key;
}

/**
 * The identity of a step's delivered result.
 *
 * The round prefix is dropped so that a part re-planned in a later round is the same subject — its new
 * delivery is a new result for the same part, not a different part. A root's own result is `root`.
 */
export function subjectOf(task: Pick<Task, "parentId" | "planKey">): string {
  if (!task.parentId || !task.planKey) return ROOT_SUBJECT;
  return `${task.parentId}:${partOfKey(task.planKey)}`;
}

/** The subject a dependency key names. `coordinate` maps keys the same way, round prefix included. */
export function dependencySubject(parentId: string, key: string): string {
  return `${parentId}:${partOfKey(key) ?? key}`;
}

function parseVersion(raw: unknown): ResultVersion | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const version = typeof v.version === "number" && Number.isInteger(v.version) && v.version > 0 ? v.version : null;
  const digest = typeof v.digest === "string" && v.digest.length === DIGEST_CHARS ? v.digest : null;
  const source = typeof v.source === "string" && v.source ? v.source : null;
  // A row written before `supersededAt` existed carried "superseded" as a decision. It meant confirmed
  // and later replaced, which is exactly `confirmed` plus a supersede time.
  const rawDecision = v.decision === "superseded" ? "confirmed" : v.decision;
  const decision = DECISIONS.includes(rawDecision as VersionDecision) ? (rawDecision as VersionDecision) : null;
  if (version === null || !digest || !source || !decision) return null;
  const supersededAt =
    typeof v.supersededAt === "number" ? v.supersededAt : v.decision === "superseded" ? (typeof v.recordedAt === "number" ? v.recordedAt : null) : null;
  return {
    version,
    digest,
    source,
    decision,
    recordedAt: typeof v.recordedAt === "number" ? v.recordedAt : 0,
    decidedAt: typeof v.decidedAt === "number" ? v.decidedAt : null,
    supersededAt,
  };
}

function parseStamp(raw: unknown): ResultStamp | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const subject = typeof v.subject === "string" && v.subject ? v.subject : null;
  const taskId = typeof v.taskId === "string" && v.taskId ? v.taskId : null;
  if (!subject || !taskId) return null;
  const used = v.usedInput as { subject?: unknown; version?: unknown } | null | undefined;
  const usedInput =
    used && typeof used.subject === "string" && typeof used.version === "number" && Number.isInteger(used.version) && used.version > 0
      ? { subject: used.subject, version: used.version }
      : null;
  return {
    subject,
    taskId,
    digest: typeof v.digest === "string" ? v.digest : "",
    usedInput,
    deliveredAt: typeof v.deliveredAt === "number" ? v.deliveredAt : 0,
  };
}

/**
 * The stored ledger, validated entry by entry. A malformed row is dropped rather than guessed at: a
 * version nobody can read must not become the current one.
 */
export function versionLedger(root: Pick<Task, "meta">): SubjectVersions[] {
  const raw = root.meta[VERSIONS_META];
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: SubjectVersions[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const subject = (entry as { subject?: unknown }).subject;
    const versions = (entry as { versions?: unknown }).versions;
    if (typeof subject !== "string" || !subject || !Array.isArray(versions)) continue;
    const parsedVersions = versions.map(parseVersion).filter((v): v is ResultVersion => v !== null);
    if (!parsedVersions.length) continue;
    parsedVersions.sort((a, b) => a.version - b.version);
    out.push({ subject, versions: parsedVersions });
  }
  return out;
}

export function readResults(root: Pick<Task, "meta">): ResultStamp[] {
  const raw = root.meta[RESULTS_META];
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map(parseStamp).filter((s): s is ResultStamp => s !== null);
}

export function subjectVersions(root: Pick<Task, "meta">, subject: string): ResultVersion[] {
  return versionLedger(root).find((entry) => entry.subject === subject)?.versions ?? [];
}

/** The newest recorded version, whatever its decision. Identity is what an approval is bound to. */
export function currentVersion(root: Pick<Task, "meta">, subject: string): ResultVersion | null {
  return subjectVersions(root, subject).at(-1) ?? null;
}

/** The newest version the person accepted. This is what work may run on without asking again. */
export function confirmedVersion(root: Pick<Task, "meta">, subject: string): ResultVersion | null {
  return subjectVersions(root, subject).filter((v) => v.decision === "confirmed").at(-1) ?? null;
}

/**
 * The version that was current at a moment.
 *
 * A step consumes what existed when it started, not what exists when it finishes: a correction that
 * arrives mid-run did not reach it, and recording the newer version as its input would hide a result
 * that still needs a re-run.
 */
export function versionAt(root: Pick<Task, "meta">, subject: string, at: number): ResultVersion | null {
  return subjectVersions(root, subject).filter((version) => version.recordedAt <= at).at(-1) ?? null;
}

export function versionLine(subject: string, version: ResultVersion): string {
  const tail = version.supersededAt ? `, superseded by a newer version` : "";
  return `${partLabel(subject)} v${version.version} (source ${version.source}, decision ${version.decision}${tail})`;
}

/** The part of a subject a person recognises, as a noun phrase. */
export function partLabel(subject: string): string {
  if (subject === ROOT_SUBJECT) return "the result";
  if (subject === INPUT_SUBJECT) return "the input";
  const name = subject.split(":").slice(1).join(":");
  return name ? `part ${name}` : subject;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Why a step is not running yet, in terms of the record the person can check. */
export function waitReasonFor(subject: string, current: ResultVersion, confirmed: ResultVersion | null): string {
  const head = sentence(`${partLabel(subject)} was corrected to v${current.version} (source ${current.source}, decision ${current.decision}).`);
  const last = confirmed ? ` The last version you confirmed is v${confirmed.version}.` : " You have not confirmed any version yet.";
  return `${head}${last} This step needs your decision before it runs on the newer one.`;
}

function writeLedger(rootId: string, subjects: SubjectVersions[]): void {
  const store = db();
  const root = store.task(rootId);
  if (!root) return;
  const bounded = subjects.filter((entry) => entry.versions.length).slice(-MAX_SUBJECTS);
  store.patchTask(rootId, { meta: { ...root.meta, [VERSIONS_META]: JSON.stringify(bounded) } });
}

function writeResults(rootId: string, stamps: ResultStamp[]): void {
  const store = db();
  const root = store.task(rootId);
  if (!root) return;
  const bySubject = new Map<string, ResultStamp>();
  for (const stamp of stamps) bySubject.set(stamp.subject, stamp);
  const bounded = [...bySubject.values()].slice(-MAX_RESULTS);
  store.patchTask(rootId, { meta: { ...root.meta, [RESULTS_META]: JSON.stringify(bounded) } });
}

function ledgerFor(subjects: SubjectVersions[], subject: string): SubjectVersions {
  const found = subjects.find((entry) => entry.subject === subject);
  if (found) return found;
  const created: SubjectVersions = { subject, versions: [] };
  subjects.push(created);
  return created;
}

export interface RecordedVersion {
  version: ResultVersion;
  /** True when this delivery added a version; false when the subject already carried this digest. */
  created: boolean;
}

/**
 * Records one delivery of a subject.
 *
 * The first delivery is confirmed: there is nothing to correct it against. Any later delivery with a
 * different digest is a correction and starts unconfirmed — the person has not frozen it, and a step
 * must not treat it as the new baseline on its own. A delivery with the digest already on record
 * changes nothing, so a repeated correction cannot invent a version.
 */
export function recordSubjectVersion(rootId: string, subject: string, source: string, text: string, now = Date.now()): RecordedVersion | null {
  const store = db();
  const written = store.tx((): RecordedVersion | null => {
    const root = store.task(rootId);
    if (!root) return null;
    const subjects = versionLedger(root);
    const entry = ledgerFor(subjects, subject);
    const digest = resultDigest(text);
    const last = entry.versions.at(-1) ?? null;
    if (last && last.digest === digest) return { version: last, created: false };
    // The decision each older version carried is history: the person's confirmation of v2 is still why
    // v2 may be used as a fallback. Only its supersede time changes.
    for (const older of entry.versions) older.supersededAt = older.supersededAt ?? now;
    const version: ResultVersion = {
      version: (last?.version ?? 0) + 1,
      digest,
      source,
      decision: last ? "unconfirmed" : "confirmed",
      recordedAt: now,
      decidedAt: last ? null : now,
      supersededAt: null,
    };
    entry.versions.push(version);
    if (entry.versions.length > MAX_VERSIONS) entry.versions.splice(0, entry.versions.length - MAX_VERSIONS);
    writeLedger(rootId, subjects);
    return { version, created: true };
  });
  if (written?.created) {
    store.ledger({
      taskId: rootId,
      runId: null,
      action: "autonomy.version",
      initiator: "engine",
      device: null,
      detail: { subject, version: written.version.version, digest: written.version.digest, decision: written.version.decision, source },
    });
  }
  return written;
}

export interface StatedRecord {
  created: boolean;
  version: ResultVersion | null;
  /** Why nothing was added: the number is already on record, or the statement is about an older one. */
  reason: "recorded" | "duplicate" | "stale";
}

/**
 * Records a version the person numbered themselves ("data v2", "corrected to v3").
 *
 * The stated number is the identity, not an inference: the person's own v2, v3, v4 are the versions,
 * so the record reads the way they talk about it. A number already on record is a duplicate rather than
 * a second version — the same version re-phrased is still v3 — and an older number is a reference to
 * history, which changes nothing.
 */
export function recordStatedVersion(rootId: string, subject: string, stated: number, source: string, text: string, now = Date.now()): StatedRecord | null {
  const store = db();
  const written = store.tx((): StatedRecord | null => {
    const root = store.task(rootId);
    if (!root) return null;
    const subjects = versionLedger(root);
    const entry = ledgerFor(subjects, subject);
    const last = entry.versions.at(-1) ?? null;
    if (last && stated < last.version) return { created: false, version: null, reason: "stale" };
    if (last && stated === last.version) return { created: false, version: last, reason: "duplicate" };
    for (const older of entry.versions) older.supersededAt = older.supersededAt ?? now;
    const version: ResultVersion = {
      version: stated,
      digest: resultDigest(text),
      source,
      decision: last ? "unconfirmed" : "confirmed",
      recordedAt: now,
      decidedAt: last ? null : now,
      supersededAt: null,
    };
    entry.versions.push(version);
    if (entry.versions.length > MAX_VERSIONS) entry.versions.splice(0, entry.versions.length - MAX_VERSIONS);
    writeLedger(rootId, subjects);
    return { created: true, version, reason: "recorded" };
  });
  if (written?.created) {
    store.ledger({
      taskId: rootId,
      runId: null,
      action: "autonomy.version",
      initiator: "person",
      device: null,
      detail: { subject, version: written.version!.version, digest: written.version!.digest, decision: written.version!.decision, source, stated: true },
    });
  }
  return written;
}

/**
 * The person's decision about one version. Confirming a version supersedes every older version of the
 * same subject that had not been rejected: they are no longer what the work runs on. Rejecting keeps
 * the version in the record — it is the answer to that conflict, and the reason not to ask again.
 */
export function decideVersion(rootId: string, subject: string, version: number, decision: "confirmed" | "rejected", now = Date.now()): ResultVersion | null {
  const store = db();
  const decided = store.tx((): ResultVersion | null => {
    const root = store.task(rootId);
    if (!root) return null;
    const subjects = versionLedger(root);
    const entry = subjects.find((candidate) => candidate.subject === subject);
    const target = entry?.versions.find((candidate) => candidate.version === version);
    if (!entry || !target) return null;
    target.decision = decision;
    target.decidedAt = now;
    writeLedger(rootId, subjects);
    return target;
  });
  if (decided) {
    store.ledger({
      taskId: rootId,
      runId: null,
      action: "autonomy.version.decide",
      initiator: "person",
      device: null,
      detail: { subject, version, decision },
    });
  }
  return decided;
}

/**
 * Records which input version a delivered step was computed from.
 *
 * A stamp is per step, and a step whose delivered text has not changed keeps its original stamp: the
 * same result was not recomputed, so a newer input does not retroactively change what it used.
 */
export function stampResult(rootId: string, stamp: ResultStamp): void {
  const store = db();
  store.tx(() => {
    const root = store.task(rootId);
    if (!root) return;
    const existing = readResults(root).find((entry) => entry.subject === stamp.subject);
    if (existing && existing.digest && existing.digest === stamp.digest) return;
    writeResults(rootId, [...readResults(root).filter((entry) => entry.subject !== stamp.subject), stamp]);
  });
}

export function resultStamp(root: Pick<Task, "meta">, subject: string): ResultStamp | null {
  return readResults(root).find((stamp) => stamp.subject === subject) ?? null;
}

export interface StaleResult {
  subject: string;
  taskId: string;
  usedInput: InputUse;
  current: ResultVersion;
}

/**
 * Delivered results that were computed from an input version older than the current one.
 *
 * This is the proactive finding: it is a comparison of two recorded facts — what the step used, and
 * what the input has become — not an inference about the text. A result with no recorded input is not
 * called stale, because there is nothing to compare it with.
 */
export function staleResults(root: Pick<Task, "meta">, subject = INPUT_SUBJECT): StaleResult[] {
  const current = currentVersion(root, subject);
  if (!current) return [];
  const out: StaleResult[] = [];
  for (const stamp of readResults(root)) {
    if (!stamp.usedInput || stamp.usedInput.subject !== subject) continue;
    if (stamp.usedInput.version >= current.version) continue;
    out.push({ subject: stamp.subject, taskId: stamp.taskId, usedInput: stamp.usedInput, current });
  }
  return out;
}

/**
 * What the record says about one subject right now.
 *
 * The negative answers are kept apart on purpose: a subject whose producing step is still running has
 * no version *yet* (unfinished), which is not the same as a subject that was never produced (missing).
 * Personal mode does not narrow a person's access to their own record, so no `denied` state is invented
 * here; a refused read must come from the grant layer and be reported as such by its caller.
 */
export type SubjectLookup =
  | { state: "found"; subject: string; current: ResultVersion; confirmed: ResultVersion | null }
  | { state: "missing"; subject: string }
  | { state: "unfinished"; subject: string; taskId: string; status: Task["status"] };

export function describeSubject(root: Task, subject: string, children?: readonly Task[]): SubjectLookup {
  const current = currentVersion(root, subject);
  if (current) return { state: "found", subject, current, confirmed: confirmedVersion(root, subject) };
  const tasks = children ?? db().children(root.id);
  const producing = tasks.find((task) => subjectOf(task) === subject);
  if (producing && !["done", "blocked", "failed", "cancelled"].includes(producing.status)) {
    return { state: "unfinished", subject, taskId: producing.id, status: producing.status };
  }
  return { state: "missing", subject };
}

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArticleUnderstanding, persistArticleUnderstanding } from "./article-understanding";
import { ARTICLE_DIR } from "./config";
import { articleRequestCurrent, briefHash } from "./engine/brief";
import { updateArticleSource } from "./library";
import { Store, useStore } from "./store";
import type { Actor } from "./engine/tasks";
import type { ArticleEvidence, ArticleUnderstanding, Run, SavedSource, Task } from "./types";

/**
 * Explicit recovery for a failed article-understanding task whose completed run already contains a
 * usable reading. The preflight is deliberately read-only and the write path is a second, explicit
 * call. Nothing here repairs or reshapes the model's JSON: `parseArticleUnderstanding` remains the
 * authority, so a parser defect cannot be bypassed by this tool.
 */
export const ARTICLE_READING_RECOVERY_ACTION = "article.reading.recovery";

const MAX_RUN_TEXT_CHARS = 200_000;
const MAX_RUNS = 200;
const VALID_SOURCE_ID = /^lib_[a-z0-9]+$/i;
const WECOM_KF_ACTOR = "wecom-kf:";
const EXTERNAL_ACTOR_PREFIXES = ["wecom-kf:", "wechat:", "telegram:", "feishu:", "mail:", "x:"];

export interface ArticleReadingRecoveryOptions {
  dbPath: string;
  taskId: string;
  /** Restrict recovery to one completed run. Required when more than one distinct reading parses. */
  runId?: string;
}

export interface ArticleReadingRecoveryCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface ArticleReadingRecoveryRefusal {
  code: string;
  detail: string;
}

export interface ArticleReadingRecoveryRun {
  runId: string;
  purpose: string;
  status: string;
  outcome: string | null;
  endedAt: number | null;
  eligible: boolean;
  reason: string | null;
  textChars: number;
  parsed: boolean;
}

export interface ArticleReadingRecoveryCandidate {
  runId: string;
  purpose: string;
  startedAt: number;
  endedAt: number;
  outcome: string | null;
  textChars: number;
  textDigest: string;
  understanding: {
    status: ArticleUnderstanding["status"];
    contentPrimary: ArticleUnderstanding["contentPrimary"] | null;
    generatedAt: number | null;
    claims: number;
    evidenceIds: number;
    gaps: number;
    summary: string | null;
  };
}

export interface ArticleReadingRecoveryExpected {
  taskId: string;
  sourceId: string;
  sourceVersion: string;
  historicalScope: "full" | "standard-wecom-kf";
  evidenceDigest: string;
  runId: string;
  textDigest: string;
  runStartedAt: number;
  evidenceAnchor: number;
  taskUpdatedAt: number;
  taskFailedAt: number;
}

export interface ArticleReadingRecoveryPreflight {
  status: "recoverable" | "refused";
  taskId: string;
  taskStatus: string | null;
  sourceId: string | null;
  request: { kind: "article-request" | "task"; id: string } | null;
  taskUpdatedAt: number | null;
  taskFailedAt: number | null;
  sourceVersion: string | null;
  historicalScope: "full" | "standard-wecom-kf" | null;
  evidence: { excerpts: number; digest: string | null; unchangedSinceTaskFailure: boolean; unchangedSinceModelContext: boolean | null } | null;
  checks: ArticleReadingRecoveryCheck[];
  refusals: ArticleReadingRecoveryRefusal[];
  runs: ArticleReadingRecoveryRun[];
  runErrors: { runId: string; error: string }[];
  candidate: ArticleReadingRecoveryCandidate | null;
  expected: ArticleReadingRecoveryExpected | null;
  confirmationToken: string | null;
}

export interface ArticleReadingRecoveryApplyOptions extends ArticleReadingRecoveryOptions {
  actor: Actor;
  confirmationToken: string;
  expectedSourceVersion: string;
  expectedEvidenceDigest: string;
}

export interface ArticleReadingRecoveryApplyResult {
  status: "recovered" | "refused";
  preflight: ArticleReadingRecoveryPreflight;
  reasons: string[];
  warnings: string[];
  recovery: {
    sourceId: string;
    runId: string;
    sourceVersionBefore: string;
    sourceVersionAfter: string;
    understandingPath: string;
    understandingStatus: ArticleUnderstanding["status"];
    briefChars: number;
    taskStatusBefore: string;
    taskStatusAfter: string;
    taskAuditPreserved: boolean;
    ledgerAction: string;
  } | null;
}

interface ParsedRun {
  run: Run;
  text: string;
  textDigest: string;
  understanding: ArticleUnderstanding;
}

interface EventRow {
  ts: number;
  data: string;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function parseRow<T>(raw: unknown): T | null {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function rowData<T>(connection: Database, table: string, idColumn: string, id: string): T | null {
  const row = connection.query(`SELECT data FROM ${table} WHERE ${idColumn} = ?`).get(id) as { data?: unknown } | null;
  return parseRow<T>(row?.data);
}

function hasTable(connection: Database, name: string): boolean {
  return !!connection.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function sourceIdOf(task: Task): string | null {
  const value = task.meta.articleUnderstanding ?? task.meta.articleSourceId ?? task.meta.readingSourceId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function failureTime(connection: Database, task: Task): number {
  if (!hasTable(connection, "events")) return task.updatedAt;
  const rows = connection.query("SELECT ts, data FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 200").all(task.id) as EventRow[];
  for (const row of rows) {
    const event = parseRow<{ kind?: string; to?: string }>(row.data);
    if (event?.kind === "status" && event.to === "failed") return row.ts;
  }
  return task.updatedAt;
}

function evidenceDigest(evidence: ArticleEvidence[]): string {
  return sha256(JSON.stringify(evidence.map((item) => ({
    id: item.id,
    section: item.section,
    text: item.text,
    sourceUrl: item.sourceUrl,
  }))));
}

function confirmationToken(expected: ArticleReadingRecoveryExpected): string {
  return sha256(JSON.stringify({
    version: 1,
    taskId: expected.taskId,
    sourceId: expected.sourceId,
    sourceVersion: expected.sourceVersion,
    historicalScope: expected.historicalScope,
    evidenceDigest: expected.evidenceDigest,
    runId: expected.runId,
    textDigest: expected.textDigest,
    runStartedAt: expected.runStartedAt,
    evidenceAnchor: expected.evidenceAnchor,
    taskUpdatedAt: expected.taskUpdatedAt,
    taskFailedAt: expected.taskFailedAt,
  }));
}

function refusal(code: string, detail: string): ArticleReadingRecoveryRefusal {
  return { code, detail };
}

function basePreflight(taskId: string): ArticleReadingRecoveryPreflight {
  return {
    status: "refused",
    taskId,
    taskStatus: null,
    sourceId: null,
    request: null,
    taskUpdatedAt: null,
    taskFailedAt: null,
    sourceVersion: null,
    historicalScope: null,
    evidence: null,
    checks: [],
    refusals: [],
    runs: [],
    runErrors: [],
    candidate: null,
    expected: null,
    confirmationToken: null,
  };
}

interface HistoricalPermission {
  ok: boolean;
  scope: "full" | "standard-wecom-kf" | null;
  detail: string;
}

function externalActor(actor: Actor): boolean {
  const device = actor.device.trim();
  return EXTERNAL_ACTOR_PREFIXES.some((prefix) => device.startsWith(prefix));
}

function historicalPermission(task: Task, requestId: string | null): HistoricalPermission {
  if (task.meta.actorScope === "full") {
    return { ok: true, scope: "full", detail: "the original request came from a full-scope device" };
  }
  if (task.meta.actorScope !== "standard") {
    return {
      ok: false,
      scope: null,
      detail: `the original request scope was ${task.meta.actorScope ?? "unrecorded"}; only a full-scope request or a validated standard-scope WeCom KF article can be recovered`,
    };
  }
  const device = task.meta.actorDevice?.trim() ?? "";
  const externalId = device.startsWith(WECOM_KF_ACTOR) ? device.slice(WECOM_KF_ACTOR.length).trim() : "";
  if (!externalId) {
    return { ok: false, scope: null, detail: "a standard-scope task is not a WeCom KF channel identity" };
  }
  const channel = task.meta.readingChannel?.trim() ?? "";
  const owner = task.meta.readingOwner?.trim() ?? "";
  if ((channel && channel !== "wecom-kf") || (owner && owner !== device)) {
    return { ok: false, scope: null, detail: "a standard-scope task has conflicting channel/device provenance" };
  }
  const channelBound = channel === "wecom-kf" && owner === device;
  const parallelBound = (task.meta.parallel ?? "").startsWith("kf:");
  if (!channelBound && !parallelBound) {
    return { ok: false, scope: null, detail: "a standard-scope WeCom KF task has no channel/device provenance" };
  }
  const requestUrl = task.meta.articleUrl?.trim() || task.meta.readingSourceUrl?.trim() || "";
  let urlOk = false;
  try {
    const parsed = new URL(requestUrl);
    urlOk = parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {}
  if (!requestId || task.meta.articleReading !== "1" || task.meta.capability !== "article-reading" || !urlOk) {
    return { ok: false, scope: null, detail: "a standard-scope WeCom KF task has no validated article request" };
  }
  return { ok: true, scope: "standard-wecom-kf", detail: "the original request is a validated standard-scope WeCom KF article" };
}

function runProblem(run: Run, task: Task): string | null {
  if (!run.brief) return "the run has no pinned brief";
  if (run.brief.hash !== briefHash(task.goal, task.contract)) return "the run's pinned goal or contract differs from the task";
  const requestId = task.meta.articleRequestId?.trim();
  if (requestId) {
    if (!run.brief.articleRequestId && !run.brief.capabilityRequestId) return "the run names no article request";
    if (!articleRequestCurrent(run.brief, task)) return "the run belongs to a different article request";
  } else if (run.brief.articleRequestId || run.brief.capabilityRequestId) {
    return "the task has no article request id, but the run names one";
  }
  return null;
}

function modelContextAnchor(task: Task, run: Run): number {
  const preparedAt = Number(task.meta.readingFinishedAt);
  if (task.meta.articleReading === "1" && Number.isFinite(preparedAt) && preparedAt > 0) {
    return Math.min(preparedAt, run.startedAt);
  }
  return Math.min(task.createdAt, run.startedAt);
}

function candidateOf(parsed: ParsedRun): ArticleReadingRecoveryCandidate {
  const understanding = parsed.understanding;
  return {
    runId: parsed.run.id,
    purpose: parsed.run.purpose,
    startedAt: parsed.run.startedAt,
    endedAt: parsed.run.endedAt ?? 0,
    outcome: parsed.run.outcome,
    textChars: parsed.text.length,
    textDigest: parsed.textDigest,
    understanding: {
      status: understanding.status,
      contentPrimary: understanding.contentPrimary ?? null,
      generatedAt: understanding.generatedAt,
      claims: understanding.conclusions.length + understanding.methods.length + understanding.findings.length
        + understanding.limitations.length + understanding.wechatCommentary.length + understanding.vicbotCommentary.length,
      evidenceIds: understanding.evidenceIds.length,
      gaps: understanding.gaps.length,
      summary: understanding.summary ? clip(understanding.summary, 240) : null,
    },
  };
}

function assess(connection: Database, options: ArticleReadingRecoveryOptions): ArticleReadingRecoveryPreflight {
  const result = basePreflight(options.taskId);
  const checks: ArticleReadingRecoveryCheck[] = [];
  const check = (id: string, ok: boolean, detail: string): boolean => {
    checks.push({ id, ok, detail });
    return ok;
  };

  const missing = ["tasks", "runs", "library"].filter((table) => !hasTable(connection, table));
  if (!check("database-schema", !missing.length, missing.length ? `not a VicBot database; missing table(s): ${missing.join(", ")}` : "tasks, runs and library tables are present")) {
    result.checks = checks;
    result.refusals = checks.filter((entry) => !entry.ok).map((entry) => refusal(entry.id, entry.detail));
    return result;
  }

  const task = rowData<Task>(connection, "tasks", "id", options.taskId);
  result.taskStatus = task?.status ?? null;
  result.taskUpdatedAt = task?.updatedAt ?? null;
  if (!check("task-exists", !!task, task ? `task ${task.id} exists` : `task ${options.taskId} does not exist`)) {
    result.checks = checks;
    result.refusals = checks.filter((entry) => !entry.ok).map((entry) => refusal(entry.id, entry.detail));
    return result;
  }

  check("task-failed", task!.status === "failed", task!.status === "failed" ? "the task is failed" : `the task is ${task!.status}; only a failed reading task can be recovered`);
  check("task-not-merged", !task!.meta.mergedInto, task!.meta.mergedInto ? `the task was merged into #${task!.meta.mergedInto}` : "the task was not merged or replaced");
  const requestId = task!.meta.articleRequestId?.trim() || null;
  const taskScoped = !requestId && !!task!.meta.articleUnderstanding;
  if (requestId) result.request = { kind: "article-request", id: requestId };
  else if (taskScoped) result.request = { kind: "task", id: task!.id };
  check("task-request", !!result.request, result.request
    ? result.request.kind === "article-request" ? `article request ${result.request.id}` : `dedicated understanding task ${task!.id}`
    : "the task has neither an article request id nor a dedicated understanding source");
  const permission = historicalPermission(task!, requestId);
  result.historicalScope = permission.scope;
  check("task-permission", permission.ok, permission.detail);

  const failedAt = failureTime(connection, task!);
  result.taskFailedAt = failedAt;
  const sourceId = sourceIdOf(task!);
  result.sourceId = sourceId;
  if (!check("source-id", !!sourceId, sourceId ? `source ${sourceId}` : "the task names no saved article source")) {
    result.checks = checks;
    result.refusals = checks.filter((entry) => !entry.ok).map((entry) => refusal(entry.id, entry.detail));
    return result;
  }

  const source = rowData<SavedSource>(connection, "library", "id", sourceId!);
  if (!check("source-exists", !!source, source ? `saved source ${source!.id} exists` : `saved source ${sourceId} does not exist`)) {
    result.checks = checks;
    result.refusals = checks.filter((entry) => !entry.ok).map((entry) => refusal(entry.id, entry.detail));
    return result;
  }

  const owned = source!.understandingTaskId === task!.id || source!.taskId === task!.id;
  check("source-ownership", owned, owned
    ? source!.understandingTaskId === task!.id
      ? "the source's understanding task is this task"
      : "the source was saved by this task"
    : `the source belongs to ${source!.understandingTaskId ?? source!.taskId ?? "no task"}, not ${task!.id}`);

  const evidence = Array.isArray(source!.articleEvidence) ? source!.articleEvidence : [];
  const ids = new Set(evidence.map((item) => item.id));
  const evidenceOk = evidence.length > 0 && ids.size === evidence.length && evidence.every((item) => item.id && item.text);
  check("source-evidence", evidenceOk, evidenceOk
    ? `${evidence.length} saved evidence excerpt(s) with unique ids`
    : evidence.length ? "the saved evidence has duplicate or empty entries" : "the saved source has no article evidence");

  const stored = source!.articleUnderstanding;
  const noStoredResult = !stored || (stored.status === "pending" || stored.status === "unavailable")
    && !stored.briefText && !stored.generatedAt;
  check("existing-result", noStoredResult, noStoredResult
    ? `no complete or partial reading is stored (status: ${stored?.status ?? "absent"})`
    : `a stored reading already exists (status: ${stored?.status ?? "unknown"}); recovery will not overwrite it`);

  const artifactPath = VALID_SOURCE_ID.test(source!.id)
    ? join(ARTICLE_DIR, source!.id, "understanding.json")
    : null;
  const artifactExists = !!artifactPath && existsSync(artifactPath);
  check("existing-artifact", !!artifactPath && !artifactExists, artifactExists
    ? `an understanding artifact already exists at ${artifactPath}; recovery will not overwrite it`
    : artifactPath ? "no understanding artifact exists" : `source id ${source!.id} is not a valid artifact key`);

  let duplicateRecovery: { task_id?: string; detail?: string } | null = null;
  if (hasTable(connection, "ledger")) {
    duplicateRecovery = connection.query(
      "SELECT task_id, detail FROM ledger WHERE task_id = ? AND action = ? LIMIT 1",
    ).get(task!.id, ARTICLE_READING_RECOVERY_ACTION) as { task_id?: string; detail?: string } | null;
  }
  check("recovery-ledger", !duplicateRecovery, duplicateRecovery
    ? `a prior recovery is recorded for this task (${duplicateRecovery.detail ?? "no detail"})`
    : "no prior recovery is recorded");

  const sourceVersion = String(source!.updatedAt || source!.createdAt);
  result.sourceVersion = sourceVersion;
  const match = evidenceOk ? evidenceDigest(evidence) : null;
  const unchanged = !!match && source!.updatedAt <= failedAt;
  result.evidence = { excerpts: evidence.length, digest: match, unchangedSinceTaskFailure: unchanged, unchangedSinceModelContext: null };
  check("evidence-version", unchanged, match
    ? unchanged
      ? `the source was last changed at ${source!.updatedAt}, at or before the task failed at ${failedAt}`
      : `the source was changed at ${source!.updatedAt}, after the task failed at ${failedAt}; the original evidence cannot be confirmed`
    : "the saved evidence has no digestable content");

  const canParse = checks.every((entry) => entry.ok);
  if (canParse) {
    const runs = (connection.query(
      "SELECT data FROM runs WHERE task_id = ? AND json_extract(data, '$.purpose') IN ('work', 'verdict') ORDER BY rowid DESC LIMIT ?",
    ).all(task!.id, MAX_RUNS) as { data?: unknown }[])
      .map((row) => parseRow<Run>(row.data))
      .filter((run): run is Run => !!run)
      .reverse();
    check("run-selection", runs.length > 0, runs.length
      ? `${runs.length} completed work/verdict run(s) are recorded for this task`
      : "no completed work/verdict run is recorded for this task");

    const parsedRuns: ParsedRun[] = [];
    for (const run of runs) {
      const summary: ArticleReadingRecoveryRun = {
        runId: run.id,
        purpose: run.purpose,
        status: run.status,
        outcome: run.outcome,
        endedAt: run.endedAt,
        eligible: false,
        reason: null,
        textChars: run.final?.length ?? 0,
        parsed: false,
      };
      const problem = runProblem(run, task!);
      if (problem) summary.reason = problem;
      else if (run.status !== "ended") summary.reason = `the run is ${run.status}`;
      else if (!run.final?.trim()) summary.reason = "the run has no completed final text";
      else if (run.final.length > MAX_RUN_TEXT_CHARS) summary.reason = "the run's final text is too large to inspect";
      else {
        summary.eligible = true;
        try {
          const understanding = parseArticleUnderstanding(run.final, evidence);
          // `persistArticleUnderstanding` performs this same durable check. Mirror it here so the
          // preflight cannot call a candidate recoverable that the existing write path would reject.
          const omitted = evidence.filter((item) => !understanding.evidenceIds.includes(item.id));
          if (omitted.length) throw new Error(`the parsed reading still omits saved evidence id(s): ${omitted.map((item) => item.id).join(", ")}`);
          const parsed: ParsedRun = { run, text: run.final, textDigest: sha256(run.final), understanding };
          summary.parsed = true;
          parsedRuns.push(parsed);
        } catch (error) {
          result.runErrors.push({ runId: run.id, error: (error as Error).message });
        }
      }
      result.runs.push(summary);
    }

    let parsed = parsedRuns;
    if (options.runId) {
      parsed = parsedRuns.filter((entry) => entry.run.id === options.runId);
      if (!parsed.length) {
        const error = result.runErrors.find((entry) => entry.runId === options.runId)?.error
          ?? result.runs.find((entry) => entry.runId === options.runId)?.reason
          ?? `run ${options.runId} has no usable completed reading`;
        check("candidate-parse", false, error);
      }
    } else {
      const byDigest = new Map<string, ParsedRun>();
      for (const entry of parsedRuns) byDigest.set(entry.textDigest, entry);
      parsed = [...byDigest.values()];
      check("candidate-parse", parsed.length > 0, parsed.length
        ? `${parsed.length} distinct completed reading(s) passed parseArticleUnderstanding`
        : result.runErrors.length
          ? `no completed reading passed parseArticleUnderstanding: ${result.runErrors[0]!.error}`
          : "no eligible completed reading was found");
      check("candidate-unambiguous", parsed.length <= 1, parsed.length <= 1
        ? parsed.length === 1 ? "one distinct reading can be recovered" : "no reading was selected"
        : `${parsed.length} different readings passed; choose one explicitly with --run`);
    }

    if (parsed.length === 1) {
      const selected = parsed[0]!;
      const anchor = modelContextAnchor(task!, selected.run);
      const runVersionOk = source!.updatedAt <= anchor;
      result.evidence.unchangedSinceModelContext = runVersionOk;
      check("run-evidence-version", runVersionOk, runVersionOk
        ? `the source was last changed at ${source!.updatedAt}, at or before the model context anchor at ${anchor}`
        : `the source was changed at ${source!.updatedAt}, after the model context anchor at ${anchor}; the reading cannot be tied to this evidence version`);
      if (runVersionOk) {
        result.candidate = candidateOf(selected);
        result.expected = {
          taskId: task!.id,
          sourceId: source!.id,
          sourceVersion,
          historicalScope: result.historicalScope!,
          evidenceDigest: match!,
          runId: selected.run.id,
          textDigest: selected.textDigest,
          runStartedAt: selected.run.startedAt,
          evidenceAnchor: anchor,
          taskUpdatedAt: task!.updatedAt,
          taskFailedAt: failedAt,
        };
        result.confirmationToken = confirmationToken(result.expected);
        check("candidate-selected", true, `selected run ${selected.run.id} (${selected.run.purpose})`);
      }
    }
  }

  result.checks = checks;
  result.refusals = checks.filter((entry) => !entry.ok).map((entry) => refusal(entry.id, entry.detail));
  if (!result.refusals.length) {
    if (result.candidate && result.expected && result.confirmationToken) result.status = "recoverable";
    else {
      result.checks.push({ id: "candidate-selected", ok: false, detail: "no recoverable candidate was selected" });
      result.refusals = result.checks.filter((entry) => !entry.ok).map((entry) => refusal(entry.id, entry.detail));
    }
  }
  return result;
}

function openReadOnly(dbPath: string): Database {
  if (!existsSync(dbPath) || !statSync(dbPath).isFile()) throw new Error(`the database file does not exist: ${dbPath}`);
  const connection = new Database(dbPath, { readonly: true, create: false, strict: true });
  connection.exec("PRAGMA busy_timeout = 5000");
  connection.exec("PRAGMA query_only = ON");
  return connection;
}

/**
 * Read-only assessment. No schema statement, migration, artifact or database write runs here; the
 * database is opened with SQLite's read-only and query-only flags. The returned token is the binding
 * that a later apply must present along with the exact source version and evidence digest.
 */
export function preflightArticleReadingRecovery(options: ArticleReadingRecoveryOptions): ArticleReadingRecoveryPreflight {
  if (!options.taskId?.trim()) throw new Error("a task id is required");
  let connection: Database | null = null;
  try {
    connection = openReadOnly(options.dbPath);
    return assess(connection, options);
  } catch (error) {
    const result = basePreflight(options.taskId);
    const detail = (error as Error).message;
    result.checks = [{ id: "database-readable", ok: false, detail }];
    result.refusals = [refusal("database-readable", detail)];
    return result;
  } finally {
    connection?.close();
  }
}

function refusedApply(preflight: ArticleReadingRecoveryPreflight, reason: string): ArticleReadingRecoveryApplyResult {
  return { status: "refused", preflight, reasons: [reason], warnings: [], recovery: null };
}

/**
 * The only write path. It requires an explicit full-scope local actor, a confirmation token produced
 * by the preflight, and the exact source version and evidence digest from that preflight. The failed
 * task is never edited: recovery replaces only the source's unavailable reading, records provenance
 * in the ledger, and leaves the task's failure status, reason and result intact.
 */
export function applyArticleReadingRecovery(options: ArticleReadingRecoveryApplyOptions): ArticleReadingRecoveryApplyResult {
  const preflight = preflightArticleReadingRecovery(options);
  if (options.actor.scope !== "full" || !options.actor.device.trim() || externalActor(options.actor)) {
    return refusedApply(preflight, "recovery is an explicit local operation and requires a full-scope local actor; external channel actors cannot apply it");
  }
  const lockPath = join(dirname(options.dbPath), "daemon.lock.db");
  if (existsSync(lockPath)) {
    return refusedApply(preflight, `the daemon lock exists at ${lockPath}; stop the daemon before applying recovery`);
  }
  if (preflight.status !== "recoverable" || !preflight.expected || !preflight.confirmationToken || !preflight.candidate) {
    return refusedApply(preflight, preflight.refusals[0]?.detail ?? "the preflight did not authorise recovery");
  }
  if (options.confirmationToken !== preflight.confirmationToken) {
    return refusedApply(preflight, "the confirmation token does not match this task's preflight");
  }
  if (options.expectedSourceVersion !== preflight.expected.sourceVersion) {
    return refusedApply(preflight, `the source version changed: expected ${options.expectedSourceVersion}, preflight found ${preflight.expected.sourceVersion}`);
  }
  if (options.expectedEvidenceDigest !== preflight.expected.evidenceDigest) {
    return refusedApply(preflight, "the evidence digest does not match this task's preflight");
  }
  if (!existsSync(options.dbPath)) return refusedApply(preflight, `the database file does not exist: ${options.dbPath}`);

  let store: Store;
  try {
    store = new Store(options.dbPath);
  } catch (error) {
    return refusedApply(preflight, `the writable store could not be opened: ${(error as Error).message}`);
  }
  let fresh: ArticleReadingRecoveryPreflight;
  try {
    fresh = assess(store.db, options);
  } catch (error) {
    store.close();
    return refusedApply(preflight, `the writable re-check failed: ${(error as Error).message}`);
  }
  if (fresh.status !== "recoverable" || !fresh.expected || !fresh.confirmationToken || !fresh.candidate) {
    store.close();
    return refusedApply(fresh, fresh.refusals[0]?.detail ?? "the recoverable state changed before the write");
  }
  if (options.confirmationToken !== fresh.confirmationToken
    || options.expectedSourceVersion !== fresh.expected.sourceVersion
    || options.expectedEvidenceDigest !== fresh.expected.evidenceDigest) {
    store.close();
    return refusedApply(fresh, "the task or source changed between preflight and apply; run the preflight again");
  }

  const task = store.task(options.taskId);
  const source = store.savedSource(fresh.expected.sourceId);
  const run = store.runs(options.taskId).find((entry) => entry.id === fresh.expected!.runId);
  if (!task || !source || !run?.final) {
    store.close();
    return refusedApply(fresh, "the task, source or selected run disappeared before the write");
  }
  if (sha256(run.final) !== fresh.expected.textDigest) {
    store.close();
    return refusedApply(fresh, "the selected run's final text changed between preflight and apply");
  }

  useStore(store);
  const beforeSourceVersion = String(source.updatedAt || source.createdAt);
  const warnings: string[] = [];
  try {
    const persisted = persistArticleUnderstanding(source.id, run.final);
    // `persistArticleUnderstanding` clears the retry link. Restore it so the failed task remains the
    // auditable provenance of this reading; the task's status, reason and result are never touched.
    try {
      updateArticleSource(source.id, { understandingTaskId: task.id });
    } catch (error) {
      warnings.push(`the brief was saved, but the source's understandingTaskId could not be restored: ${(error as Error).message}`);
    }
    const after = store.savedSource(source.id);
    const taskAfter = store.task(task.id);
    const recovered = after?.articleUnderstanding;
    if (!recovered?.briefText) {
      return refusedApply(fresh, "the reading was parsed but no durable brief was produced");
    }
    try {
      store.ledger({
        taskId: task.id,
        runId: run.id,
        action: ARTICLE_READING_RECOVERY_ACTION,
        initiator: "person",
        device: options.actor.device,
        detail: {
          sourceId: source.id,
          sourceVersionBefore: beforeSourceVersion,
          sourceVersionAfter: String(after!.updatedAt || after!.createdAt),
          evidenceDigest: fresh.expected.evidenceDigest,
          runId: run.id,
          textDigest: fresh.expected.textDigest,
          previousUnderstandingStatus: source.articleUnderstanding?.status ?? null,
          recoveredUnderstandingStatus: recovered.status,
          generatedAt: recovered.generatedAt,
          understandingPath: persisted.path,
          taskStatus: taskAfter?.status ?? null,
        },
      });
    } catch (error) {
      warnings.push(`the brief was saved, but the recovery ledger row failed: ${(error as Error).message}`);
    }
    return {
      status: "recovered",
      preflight: fresh,
      reasons: [],
      warnings,
      recovery: {
        sourceId: source.id,
        runId: run.id,
        sourceVersionBefore: beforeSourceVersion,
        sourceVersionAfter: String(after!.updatedAt || after!.createdAt),
        understandingPath: persisted.path,
        understandingStatus: recovered.status,
        briefChars: recovered.briefText.length,
        taskStatusBefore: task.status,
        taskStatusAfter: taskAfter?.status ?? "missing",
        taskAuditPreserved: taskAfter?.status === task.status
          && taskAfter?.statusReason === task.statusReason
          && taskAfter?.result === task.result,
        ledgerAction: ARTICLE_READING_RECOVERY_ACTION,
      },
    };
  } catch (error) {
    return refusedApply(fresh, `the recovery write failed: ${(error as Error).message}`);
  }
}

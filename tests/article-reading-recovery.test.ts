import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ArticleEvidence, Run, SavedSource, Task } from "../src/types";

const HOME = process.env.VICBOT_HOME ?? mkdtempSync(join(tmpdir(), "vicbot-article-recovery-"));
process.env.VICBOT_HOME = HOME;
process.env.VICBOT_MEMORY_DIR = join(HOME, "memory");

const { applyArticleReadingRecovery, preflightArticleReadingRecovery, ARTICLE_READING_RECOVERY_ACTION } = await import("../src/article-reading-recovery");
const { failArticleUnderstanding } = await import("../src/article-understanding");
const { ARTICLE_DIR } = await import("../src/config");
const { briefHash } = await import("../src/engine/brief");
const { createTask } = await import("../src/engine/create");
const { saveSource, updateArticleSource } = await import("../src/library");
const { Store, db, useStore } = await import("../src/store");

const evidence: ArticleEvidence[] = [
  { id: "e1", section: "摘要", text: "文章给出一个可复核的摘要。", sourceUrl: "https://example.org/article" },
  { id: "e2", section: "方法", text: "文章说明了一套可复核的方法。", sourceUrl: "https://example.org/article" },
  { id: "e3", section: "结论", text: "文章给出一个明确结论。", sourceUrl: "https://example.org/article" },
];

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function readingText(summary = "这是一份可恢复的结构化阅读。", evidenceIds = evidence.map((item) => item.id)): string {
  return JSON.stringify({
    contentPrimary: "tutorial",
    contentTags: ["resources"],
    summary,
    summaryEvidenceIds: ["e1"],
    entities: [],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [],
    methods: [],
    data: [],
    findings: [],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
    authorEvidenceIds: [],
    keywords: [],
    gaps: [],
    evidenceIds,
    language: "zh",
  });
}

/** A reading that no correct parser may accept: a nested claim names evidence the source never had. */
function invalidEvidenceText(): string {
  return JSON.stringify({
    contentPrimary: "tutorial",
    summary: "这是一份包含未知证据 ID 的阅读。",
    summaryEvidenceIds: ["e1"],
    entities: [],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [{ text: "结论引用了不存在的证据。", evidenceIds: ["e99"] }],
    methods: [],
    data: [],
    findings: [],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
    authorEvidenceIds: [],
    keywords: [],
    gaps: [],
    evidenceIds: ["e1", "e2"],
    language: "zh",
  });
}

let sequence = 0;

function newDbPath(label: string): string {
  sequence += 1;
  return join(HOME, `article-recovery-${label}-${sequence}.db`);
}

function runFor(
  task: Task,
  id: string,
  text: string,
  overrides: Partial<Run> = {},
): Run {
  const endedAt = Date.now();
  return {
    id,
    taskId: task.id,
    harness: "pi",
    sessionId: null,
    purpose: "work",
    effort: "standard",
    trust: "read",
    status: "ended",
    outcome: "pass",
    initiator: "engine",
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    usageReported: true,
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: text,
    brief: task.meta.capability
      ? {
          goal: task.goal,
          contract: task.contract,
          hash: briefHash(task.goal, task.contract),
          capability: task.meta.capability,
          capabilityRequestId: task.meta.capabilityRequestId || task.meta.articleRequestId || "",
        }
      : {
          goal: task.goal,
          contract: task.contract,
          hash: briefHash(task.goal, task.contract),
          ...(task.meta.articleRequestId ? { articleRequestId: task.meta.articleRequestId } : {}),
        },
    startedAt: endedAt - 1000,
    endedAt,
    ...overrides,
  } as Run;
}

interface Seeded {
  dbPath: string;
  taskId: string;
  sourceId: string;
  runId: string;
  task: Task;
  source: SavedSource;
}

function seed(
  label: string,
  options: {
    text?: string;
    actorScope?: string;
    taskStatus?: string;
    briefRequestId?: string | null;
    ownerTaskId?: string;
    secondText?: string;
    purpose?: Run["purpose"];
    failureEventAfterMs?: number;
    sourceUrl?: string;
    articleUrl?: string;
    actorDevice?: string;
    parallel?: string;
    capability?: string;
    capabilityRequestId?: string;
    readingChannel?: boolean;
    outcome?: string;
    verdict?: Run["verdict"];
  } = {},
): Seeded {
  const dbPath = newDbPath(label);
  const store = new Store(dbPath);
  useStore(store);
  const sourceUrl = options.sourceUrl ?? `https://example.org/${label}`;
  const item = saveSource({
    url: sourceUrl,
    title: label,
    articleEvidence: evidence.map((entry) => ({ ...entry, sourceUrl })),
  }).item;
  const actorDevice = options.actorDevice ?? "test-device";
  const task = createTask({
    goal: `阅读并记忆 ${label}`,
    title: label,
    route: "explore",
    effort: "standard",
    meta: {
      articleReading: "1",
      articleUnderstanding: item.id,
      articleSourceId: item.id,
      articleUrl: options.articleUrl ?? sourceUrl,
      articleRequestId: `req_${label}`,
      actorScope: options.actorScope ?? "full",
      actorDevice,
      ...(options.parallel ? { parallel: options.parallel } : {}),
      ...(options.capability ? { capability: options.capability, capabilityRequestId: options.capabilityRequestId ?? `cap_${label}` } : {}),
      ...(options.readingChannel ? { readingChannel: "wecom-kf", readingOwner: actorDevice } : {}),
      packs: "[]",
    },
  });
  updateArticleSource(item.id, { understandingTaskId: task.id });
  failArticleUnderstanding(item.id, task.id);
  const sourceAtFailure = store.savedSource(item.id)!;
  const prepared = store.task(task.id)!;
  store.patchTask(task.id, { meta: { ...prepared.meta, readingFinishedAt: String(sourceAtFailure.updatedAt) } });
  const status = options.taskStatus ?? "failed";
  store.patchTask(task.id, { status: status as Task["status"], statusReason: `${label} failed`, result: null });
  const failedEvent = store.event(task.id, null, { kind: "status", from: "queued", to: status as Task["status"], reason: `${label} failed` });
  if (options.failureEventAfterMs) {
    const sourceAtFailure = store.savedSource(item.id)!;
    store.db.query("UPDATE events SET ts = ? WHERE seq = ?").run(sourceAtFailure.updatedAt + options.failureEventAfterMs, failedEvent.seq);
  }

  const finalTask = store.task(task.id)!;
  const sourceForRun = store.savedSource(item.id)!;
  const runStart = sourceForRun.updatedAt + 1;
  const runEnd = Math.max(runStart + 1, finalTask.updatedAt + 1);
  const text = options.text ?? readingText();
  const run = runFor(finalTask, `r_${label}_a`, text, {
    purpose: options.purpose ?? "work",
    startedAt: runStart,
    endedAt: runEnd,
    outcome: options.outcome ?? "pass",
    verdict: options.verdict ?? null,
    brief: finalTask.meta.capability
      ? {
          goal: finalTask.goal,
          contract: finalTask.contract,
          hash: briefHash(finalTask.goal, finalTask.contract),
          capability: finalTask.meta.capability,
          capabilityRequestId: options.briefRequestId === null
            ? ""
            : (options.briefRequestId ?? finalTask.meta.capabilityRequestId ?? finalTask.meta.articleRequestId ?? ""),
        }
      : {
          goal: finalTask.goal,
          contract: finalTask.contract,
          hash: briefHash(finalTask.goal, finalTask.contract),
          ...(options.briefRequestId === null
            ? {}
            : { articleRequestId: options.briefRequestId ?? finalTask.meta.articleRequestId! }),
        },
  });
  store.putRun(run);
  if (options.secondText) {
    store.putRun(runFor(finalTask, `r_${label}_b`, options.secondText, {
      startedAt: runStart,
      endedAt: runEnd,
      brief: run.brief,
    }));
  }
  if (options.ownerTaskId) {
    const current = store.savedSource(item.id)!;
    store.putSavedSource({ ...current, understandingTaskId: options.ownerTaskId });
  }
  store.checkpoint();
  const taskBefore = store.task(task.id)!;
  const sourceBefore = store.savedSource(item.id)!;
  store.close();
  return { dbPath, taskId: task.id, sourceId: item.id, runId: run.id, task: taskBefore, source: sourceBefore };
}

afterEach(() => {
  try {
    db().close();
  } catch {}
  useStore(new Store(":memory:"));
});

test("the preflight opens a legacy database read-only and runs no migration", () => {
  const seeded = seed("legacy");
  const legacyPath = newDbPath("legacy-copy");
  const legacy = new Database(legacyPath, { create: true, strict: true });
  legacy.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL, root_id TEXT NOT NULL, parent_id TEXT, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE library (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, task_id TEXT, run_id TEXT, action TEXT NOT NULL, initiator TEXT NOT NULL, device TEXT, detail TEXT NOT NULL);
  `);
  legacy.query("INSERT INTO tasks (id, status, root_id, parent_id, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)").run(
    seeded.taskId, seeded.task.status, seeded.task.rootId, seeded.task.parentId, seeded.task.updatedAt, JSON.stringify(seeded.task),
  );
  const run = runFor(seeded.task, "r_legacy_a", readingText(), { startedAt: seeded.task.updatedAt, endedAt: seeded.task.updatedAt + 1 });
  legacy.query("INSERT INTO runs (id, task_id, status, data) VALUES (?, ?, ?, ?)").run(run.id, run.taskId, run.status, JSON.stringify(run));
  legacy.query("INSERT INTO library (id, url, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    seeded.source.id, seeded.source.url, JSON.stringify(seeded.source), seeded.source.createdAt, seeded.source.updatedAt,
  );
  legacy.close();

  const beforeFile = sha256(readFileSync(legacyPath).toString("base64"));
  const beforeEntries = readdirSync(dirname(legacyPath)).sort();
  const beforeSchema = (() => {
    const connection = new Database(legacyPath, { readonly: true });
    const rows = connection.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    connection.close();
    return JSON.stringify(rows);
  })();

  const preflight = preflightArticleReadingRecovery({ dbPath: legacyPath, taskId: seeded.taskId });
  expect(preflight.status).toBe("recoverable");
  expect(preflight.candidate?.runId).toBe("r_legacy_a");
  expect(preflight.confirmationToken).toHaveLength(64);

  const afterFile = sha256(readFileSync(legacyPath).toString("base64"));
  const afterEntries = readdirSync(dirname(legacyPath)).sort();
  const afterSchema = (() => {
    const connection = new Database(legacyPath, { readonly: true });
    const rows = connection.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    connection.close();
    return JSON.stringify(rows);
  })();
  expect(afterFile).toBe(beforeFile);
  expect(afterEntries).toEqual(beforeEntries);
  expect(afterSchema).toBe(beforeSchema);
});

test("an explicit apply recovers the reading, restores the source link and preserves the failed task audit", () => {
  const seeded = seed("success");
  const preflight = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(preflight.status).toBe("recoverable");
  expect(preflight.historicalScope).toBe("full");
  expect(preflight.expected?.sourceVersion).toBe(String(seeded.source.updatedAt));
  expect(preflight.expected?.evidenceDigest).toHaveLength(64);
  expect(preflight.candidate?.understanding.status).toBe("complete");

  const denied = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "test", scope: "standard" },
    confirmationToken: preflight.confirmationToken!,
    expectedSourceVersion: preflight.expected!.sourceVersion,
    expectedEvidenceDigest: preflight.expected!.evidenceDigest,
  });
  expect(denied.status).toBe("refused");
  expect(denied.reasons[0]).toContain("full-scope local actor");

  const wrongToken = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "test", scope: "full" },
    confirmationToken: "wrong",
    expectedSourceVersion: preflight.expected!.sourceVersion,
    expectedEvidenceDigest: preflight.expected!.evidenceDigest,
  });
  expect(wrongToken.status).toBe("refused");
  expect(wrongToken.reasons[0]).toContain("confirmation token");

  const applied = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "test-local", scope: "full" },
    confirmationToken: preflight.confirmationToken!,
    expectedSourceVersion: preflight.expected!.sourceVersion,
    expectedEvidenceDigest: preflight.expected!.evidenceDigest,
  });
  expect(applied.status).toBe("recovered");
  expect(applied.recovery?.taskAuditPreserved).toBe(true);
  expect(applied.recovery?.understandingStatus).toBe("complete");

  const source = db().savedSource(seeded.sourceId)!;
  expect(source.articleUnderstanding?.status).toBe("complete");
  expect(source.articleUnderstanding?.briefText?.length).toBeGreaterThan(0);
  expect(source.understandingTaskId).toBe(seeded.taskId);
  expect(existsSync(join(ARTICLE_DIR, seeded.sourceId, "understanding.json"))).toBe(true);

  const task = db().task(seeded.taskId)!;
  expect(task.status).toBe("failed");
  expect(task.statusReason).toBe("success failed");
  expect(task.result).toBeNull();
  expect(task.updatedAt).toBe(seeded.task.updatedAt);

  const ledger = db().ledgerRows(seeded.taskId).find((row) => row.action === ARTICLE_READING_RECOVERY_ACTION);
  expect(ledger).toBeDefined();
  expect(ledger?.device).toBe("test-local");

  const again = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(again.status).toBe("refused");
  expect(again.refusals.some((entry) => entry.code === "existing-result" || entry.code === "existing-artifact")).toBe(true);

  const duplicate = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "test-local", scope: "full" },
    confirmationToken: preflight.confirmationToken!,
    expectedSourceVersion: preflight.expected!.sourceVersion,
    expectedEvidenceDigest: preflight.expected!.evidenceDigest,
  });
  expect(duplicate.status).toBe("refused");
});

test("parseArticleUnderstanding stays the authority and invalid evidence is not hand-repaired", () => {
  // The reported top-level omission is owned by the parser change in the main tree. This test uses
  // an invariant invalid id, so it continues to prove that recovery never edits or bypasses the
  // parser after that change lands.
  const seeded = seed("parser-fault", { text: invalidEvidenceText() });
  const preflight = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(preflight.status).toBe("refused");
  expect(preflight.candidate).toBeNull();
  expect(preflight.confirmationToken).toBeNull();
  expect(preflight.runErrors.some((entry) => entry.error.includes("unknown evidence id"))).toBe(true);
  expect(preflight.refusals.some((entry) => entry.code === "candidate-parse")).toBe(true);

  const applied = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "test-local", scope: "full" },
    confirmationToken: "invalid-token",
    expectedSourceVersion: String(seeded.source.updatedAt),
    expectedEvidenceDigest: preflight.evidence?.digest ?? "",
  });
  expect(applied.status).toBe("refused");
  expect(existsSync(join(ARTICLE_DIR, seeded.sourceId, "understanding.json"))).toBe(false);

  const store = new Store(seeded.dbPath);
  expect(store.savedSource(seeded.sourceId)?.articleUnderstanding?.status).toBe("unavailable");
  store.close();
});

test("a source changed after the failed task cannot be recovered even with a preflight token", () => {
  const seeded = seed("changed");
  const store = new Store(seeded.dbPath);
  useStore(store);
  const current = store.savedSource(seeded.sourceId)!;
  store.putSavedSource({
    ...current,
    updatedAt: seeded.task.updatedAt + 10_000,
    articleEvidence: evidence.map((item) => item.id === "e1" ? { ...item, text: "被改写的证据正文。" } : item),
  });
  store.checkpoint();
  store.close();

  const preflight = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(preflight.status).toBe("refused");
  expect(preflight.evidence?.unchangedSinceTaskFailure).toBe(false);
  expect(preflight.refusals.some((entry) => entry.code === "evidence-version")).toBe(true);

  const applied = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "test-local", scope: "full" },
    confirmationToken: preflight.confirmationToken ?? "none",
    expectedSourceVersion: String(preflight.sourceVersion ?? ""),
    expectedEvidenceDigest: preflight.evidence?.digest ?? "",
  });
  expect(applied.status).toBe("refused");
});

test("a source changed after the selected run started but before the failure is refused", () => {
  const seeded = seed("run-version", { failureEventAfterMs: 1000 });
  const store = new Store(seeded.dbPath);
  useStore(store);
  const run = store.run(`r_run-version_a`)!;
  const current = store.savedSource(seeded.sourceId)!;
  store.putSavedSource({ ...current, updatedAt: run.startedAt + 1 });
  store.checkpoint();
  store.close();

  const preflight = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(preflight.status).toBe("refused");
  expect(preflight.evidence?.unchangedSinceTaskFailure).toBe(true);
  expect(preflight.evidence?.unchangedSinceModelContext).toBe(false);
  expect(preflight.candidate).toBeNull();
  expect(preflight.refusals.some((entry) => entry.code === "run-evidence-version")).toBe(true);
});

test("cancelled, foreign-source and different-request runs are not recovery candidates", () => {
  const cancelled = seed("cancelled", { taskStatus: "cancelled" });
  const cancelledPreflight = preflightArticleReadingRecovery({ dbPath: cancelled.dbPath, taskId: cancelled.taskId });
  expect(cancelledPreflight.status).toBe("refused");
  expect(cancelledPreflight.refusals.some((entry) => entry.code === "task-failed")).toBe(true);

  const foreign = seed("foreign", { ownerTaskId: "t_other" });
  const foreignPreflight = preflightArticleReadingRecovery({ dbPath: foreign.dbPath, taskId: foreign.taskId });
  expect(foreignPreflight.status).toBe("refused");
  expect(foreignPreflight.refusals.some((entry) => entry.code === "source-ownership")).toBe(true);

  const wrongRequest = seed("wrong-request", { briefRequestId: "req_other" });
  const wrongRequestPreflight = preflightArticleReadingRecovery({ dbPath: wrongRequest.dbPath, taskId: wrongRequest.taskId });
  expect(wrongRequestPreflight.status).toBe("refused");
  expect(wrongRequestPreflight.runs[0]?.reason).toContain("different article request");

  const standard = seed("standard", { actorScope: "standard" });
  const standardPreflight = preflightArticleReadingRecovery({ dbPath: standard.dbPath, taskId: standard.taskId });
  expect(standardPreflight.status).toBe("refused");
  expect(standardPreflight.refusals.some((entry) => entry.code === "task-permission")).toBe(true);
});

test("a validated standard-scope WeCom KF article is recoverable only through a local full-scope apply", () => {
  const wechatUrl = "https://mp.weixin.qq.com/s/wecom-kf-synthetic";
  const seeded = seed("wecom-kf", {
    sourceUrl: wechatUrl,
    articleUrl: wechatUrl,
    actorScope: "standard",
    actorDevice: "wecom-kf:wm_synthetic_user",
    parallel: "kf:synthetic-scene",
    capability: "article-reading",
    capabilityRequestId: "cap_wecom_synthetic",
  });
  const preflight = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(preflight.status).toBe("recoverable");
  expect(preflight.historicalScope).toBe("standard-wecom-kf");
  expect(preflight.checks.find((entry) => entry.id === "task-permission")?.ok).toBe(true);

  const external = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "wecom-kf:wm_synthetic_user", scope: "full" },
    confirmationToken: preflight.confirmationToken!,
    expectedSourceVersion: preflight.expected!.sourceVersion,
    expectedEvidenceDigest: preflight.expected!.evidenceDigest,
  });
  expect(external.status).toBe("refused");
  expect(external.reasons[0]).toContain("external channel actors");

  const applied = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    actor: { device: "local-owner", scope: "full" },
    confirmationToken: preflight.confirmationToken!,
    expectedSourceVersion: preflight.expected!.sourceVersion,
    expectedEvidenceDigest: preflight.expected!.evidenceDigest,
  });
  expect(applied.status).toBe("recovered");

  const channelBound = seed("wecom-channel", {
    actorScope: "standard",
    actorDevice: "wecom-kf:wm_channel_user",
    capability: "article-reading",
    capabilityRequestId: "cap_wecom_channel",
    readingChannel: true,
  });
  const channelPreflight = preflightArticleReadingRecovery({ dbPath: channelBound.dbPath, taskId: channelBound.taskId });
  expect(channelPreflight.status).toBe("recoverable");
  expect(channelPreflight.historicalScope).toBe("standard-wecom-kf");
});

test("standard scope without WeCom KF provenance, notify and unknown scopes remain denied", () => {
  const noProvenance = seed("wecom-no-provenance", {
    actorScope: "standard",
    actorDevice: "wecom-kf:wm_unbound_user",
    capability: "article-reading",
  });
  const noProvenancePreflight = preflightArticleReadingRecovery({ dbPath: noProvenance.dbPath, taskId: noProvenance.taskId });
  expect(noProvenancePreflight.status).toBe("refused");
  expect(noProvenancePreflight.refusals.some((entry) => entry.code === "task-permission")).toBe(true);

  const notify = seed("wecom-notify", {
    actorScope: "notify",
    actorDevice: "wecom-kf:wm_notify_user",
    parallel: "kf:notify-scene",
    capability: "article-reading",
  });
  const notifyPreflight = preflightArticleReadingRecovery({ dbPath: notify.dbPath, taskId: notify.taskId });
  expect(notifyPreflight.status).toBe("refused");
  expect(notifyPreflight.refusals.some((entry) => entry.code === "task-permission")).toBe(true);

  const unknown = seed("wecom-unknown", {
    actorScope: "unknown",
    actorDevice: "wecom-kf:wm_unknown_user",
    parallel: "kf:unknown-scene",
    capability: "article-reading",
  });
  const unknownPreflight = preflightArticleReadingRecovery({ dbPath: unknown.dbPath, taskId: unknown.taskId });
  expect(unknownPreflight.status).toBe("refused");
  expect(unknownPreflight.refusals.some((entry) => entry.code === "task-permission")).toBe(true);

  const foreign = seed("wecom-foreign", {
    actorScope: "standard",
    actorDevice: "wecom-kf:wm_foreign_user",
    parallel: "kf:foreign-scene",
    capability: "article-reading",
    ownerTaskId: "t_other",
  });
  const foreignPreflight = preflightArticleReadingRecovery({ dbPath: foreign.dbPath, taskId: foreign.taskId });
  expect(foreignPreflight.status).toBe("refused");
  expect(foreignPreflight.refusals.some((entry) => entry.code === "source-ownership")).toBe(true);

  const replaced = seed("wecom-replaced", {
    actorScope: "standard",
    actorDevice: "wecom-kf:wm_replaced_user",
    parallel: "kf:replaced-scene",
    capability: "article-reading",
    briefRequestId: "req_other",
  });
  const replacedPreflight = preflightArticleReadingRecovery({ dbPath: replaced.dbPath, taskId: replaced.taskId });
  expect(replacedPreflight.status).toBe("refused");
  expect(replacedPreflight.runs[0]?.reason).toContain("different article request");
});

test("work with no verdict and a failed verdict with final text stay eligible", () => {
  const noVerdict = seed("work-no-verdict", { purpose: "work", outcome: "no-verdict" });
  const noVerdictPreflight = preflightArticleReadingRecovery({ dbPath: noVerdict.dbPath, taskId: noVerdict.taskId });
  expect(noVerdictPreflight.status).toBe("recoverable");
  expect(noVerdictPreflight.candidate?.purpose).toBe("work");
  expect(noVerdictPreflight.candidate?.outcome).toBe("no-verdict");
  expect(noVerdictPreflight.expected?.runId).toBe("r_work-no-verdict_a");

  const failedVerdict = seed("verdict-fail", {
    purpose: "verdict",
    outcome: "fail",
    verdict: { decision: "fail", reason: "the structured reading was rejected" },
  });
  const failedVerdictPreflight = preflightArticleReadingRecovery({ dbPath: failedVerdict.dbPath, taskId: failedVerdict.taskId });
  expect(failedVerdictPreflight.status).toBe("recoverable");
  expect(failedVerdictPreflight.candidate?.purpose).toBe("verdict");
  expect(failedVerdictPreflight.candidate?.outcome).toBe("fail");

  const applied = applyArticleReadingRecovery({
    dbPath: failedVerdict.dbPath,
    taskId: failedVerdict.taskId,
    actor: { device: "local-owner", scope: "full" },
    confirmationToken: failedVerdictPreflight.confirmationToken!,
    expectedSourceVersion: failedVerdictPreflight.expected!.sourceVersion,
    expectedEvidenceDigest: failedVerdictPreflight.expected!.evidenceDigest,
  });
  expect(applied.status).toBe("recovered");
});

test("apply refuses while the daemon lock exists at the database location", () => {
  const seeded = seed("daemon-lock");
  const preflight = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(preflight.status).toBe("recoverable");
  const lockPath = join(dirname(seeded.dbPath), "daemon.lock.db");
  writeFileSync(lockPath, "test lock");
  try {
    const applied = applyArticleReadingRecovery({
      dbPath: seeded.dbPath,
      taskId: seeded.taskId,
      actor: { device: "local-owner", scope: "full" },
      confirmationToken: preflight.confirmationToken!,
      expectedSourceVersion: preflight.expected!.sourceVersion,
      expectedEvidenceDigest: preflight.expected!.evidenceDigest,
    });
    expect(applied.status).toBe("refused");
    expect(applied.reasons[0]).toContain("daemon lock");
  } finally {
    rmSync(lockPath, { force: true });
  }
});

test("multiple different readings stay unselected until one run is named explicitly", () => {
  const seeded = seed("ambiguous", {
    text: readingText("第一份阅读。"),
    secondText: readingText("第二份阅读。"),
  });
  const ambiguous = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId });
  expect(ambiguous.status).toBe("refused");
  expect(ambiguous.candidate).toBeNull();
  expect(ambiguous.refusals.some((entry) => entry.code === "candidate-unambiguous")).toBe(true);

  const named = preflightArticleReadingRecovery({ dbPath: seeded.dbPath, taskId: seeded.taskId, runId: "r_ambiguous_b" });
  expect(named.status).toBe("recoverable");
  expect(named.candidate?.runId).toBe("r_ambiguous_b");

  const applied = applyArticleReadingRecovery({
    dbPath: seeded.dbPath,
    taskId: seeded.taskId,
    runId: "r_ambiguous_b",
    actor: { device: "test-local", scope: "full" },
    confirmationToken: named.confirmationToken!,
    expectedSourceVersion: named.expected!.sourceVersion,
    expectedEvidenceDigest: named.expected!.evidenceDigest,
  });
  expect(applied.status).toBe("recovered");
  expect(db().savedSource(seeded.sourceId)?.articleUnderstanding?.summary).toBe("第二份阅读。");
});

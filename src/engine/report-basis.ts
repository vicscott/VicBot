import { db } from "../store";
import { hashText } from "../templates";
import type { Check, CheckResult, Contract, Run, Task } from "../types";
import { readRequirementState } from "./delivery-coverage";
import { requirementExtractionFailure } from "./requirement-error";
import { fileReceipt } from "./verify";

/**
 * The reusable basis of a Host report.
 *
 * A requirement is kept with the exact source and brief revision it came from, so a later reader can
 * tell an executable acceptance condition from a sentence in the chair's brief. Evidence keeps its
 * provenance as well: a check receipt is an observation, a run row is a record, and the task's own
 * result is an inference. Assumptions stay assumptions; constraints stay constraints. Nothing here
 * asks a model what happened and nothing is promoted by being printed.
 */
export const REPORT_BASIS_VERSION = 1 as const;

export type ReportSourceKind = "brief" | "contract" | "amendment" | "check" | "file" | "run" | "result" | "plugin" | "task";

export interface ReportSource {
  kind: ReportSourceKind;
  /** A stable locator; never the body that the locator points at. */
  ref: string;
  /** The brief revision this source belonged to, or null when the source is a receipt. */
  revision: number | null;
  /** SHA-256 for a file or check receipt, or the short source digest for a brief. */
  digest: string | null;
}

export type RequirementKind = "brief" | "acceptance" | "artifact" | "amendment";
export type RequirementStrength = "observed" | "computed" | "inferred" | "unknown";
export type AssumptionState = "unverified" | "confirmed" | "contradicted";

export interface SourceBoundRequirement {
  id: string;
  kind: RequirementKind;
  text: string;
  source: ReportSource;
}

export interface ReportAssumption {
  id: string;
  text: string;
  state: AssumptionState;
  source: ReportSource;
}

export interface ReportConstraint {
  id: string;
  text: string;
  source: ReportSource;
}

export interface ReportEvidence {
  text: string;
  strength: RequirementStrength;
  source: ReportSource;
}

export interface ReportBasis {
  version: typeof REPORT_BASIS_VERSION;
  taskId: string;
  revision: number;
  /** Digest of the brief row this basis was built from. */
  sourceDigest: string;
  /** Digest of the complete basis payload, so a forged edit is visible. */
  digest: string;
  goal: string;
  requirements: SourceBoundRequirement[];
  assumptions: ReportAssumption[];
  constraints: ReportConstraint[];
  evidence: ReportEvidence[];
}

export type HostReportOutcome =
  | "complete"
  | "in_progress"
  | "paused"
  | "missing_input"
  | "execution_failed"
  | "verification_blocked"
  | "cancelled";

export interface HostReportClassification {
  outcome: HostReportOutcome;
  reason: string;
  missingInputs: string[];
  evidence: ReportSource[];
}

export interface BuildReportBasisOptions {
  checks?: CheckResult[];
}

const MAX_TEXT = 2_000;
const MAX_ID = 512;
const MAX_ITEMS = 100;

const SOURCE_KINDS = new Set<ReportSourceKind>(["brief", "contract", "amendment", "check", "file", "run", "result", "plugin", "task"]);
const REQUIREMENT_KINDS = new Set<RequirementKind>(["brief", "acceptance", "artifact", "amendment"]);
const REQUIREMENT_SOURCE_KINDS = new Set<ReportSourceKind>(["brief", "contract", "amendment"]);
const STRENGTHS = new Set<RequirementStrength>(["observed", "computed", "inferred", "unknown"]);
const ASSUMPTION_STATES = new Set<AssumptionState>(["unverified", "confirmed", "contradicted"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  if (Object.getOwnPropertySymbols(value).length) return false;
  const actual = Object.getOwnPropertyNames(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function clean(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}

function text(value: unknown, max = MAX_TEXT): string {
  const parsed = clean(value, max);
  return parsed ?? "";
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const parsed = clean(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function latestBrief(taskId: string): { revision: number; body: string } | null {
  try {
    return db().db.query("SELECT revision,body FROM task_brief_versions WHERE task_id=? ORDER BY revision DESC LIMIT 1").get(taskId) as
      | { revision: number; body: string }
      | null;
  } catch {
    return null;
  }
}

function contractOf(value: unknown): Contract | null {
  if (!isRecord(value)) return null;
  const acceptance = Array.isArray(value.acceptance)
    ? value.acceptance.filter((item): item is Check => isRecord(item) && typeof item.id === "string" && typeof item.kind === "string")
    : [];
  return {
    acceptance,
    artifacts: strings(value.artifacts),
    constraints: strings(value.constraints),
  };
}

function descriptionOf(value: unknown): Record<string, unknown> | null {
  const parsed = parseJson(value);
  return isRecord(parsed) ? parsed : null;
}

function checkText(check: Check): string {
  if (check.kind === "file" || check.kind === "artifact" || check.kind === "table") {
    return `${check.id}: ${check.kind} ${typeof check.path === "string" ? check.path : ""}`.trim();
  }
  if (check.kind === "cmd" || check.kind === "test") {
    return `${check.id}: ${check.kind} ${typeof check.cmd === "string" ? check.cmd : ""}`.trim();
  }
  if (check.kind === "judge") return `${check.id}: judge ${typeof check.rubric === "string" ? check.rubric : ""}`.trim();
  return `${check.id}: ${check.kind}`;
}

function clip(value: string, max = MAX_TEXT): string {
  const cleanValue = value.replace(/\s+/g, " ").trim();
  return cleanValue.length > max ? `${cleanValue.slice(0, max - 1)}…` : cleanValue;
}

function source(
  kind: ReportSourceKind,
  ref: string,
  revision: number | null,
  digest: string | null = null,
): ReportSource {
  return { kind, ref: clip(ref, MAX_ID), revision, digest };
}

function basisPayload(basis: Omit<ReportBasis, "digest">): string {
  return JSON.stringify(basis);
}

function basisDigest(basis: Omit<ReportBasis, "digest">): string {
  return hashText(basisPayload(basis));
}

/**
 * Current evidence with the provenance of each row. A failed check is still an observation, not a
 * missing one; a result the model wrote stays an inference even when the task is marked done.
 */
export function buildReportEvidence(task: Task, checks: CheckResult[] = db().checks(task.id)): ReportEvidence[] {
  const evidence: ReportEvidence[] = [];
  const latest = new Map<string, CheckResult>();
  for (const check of checks) latest.set(check.checkId, check);
  for (const check of [...latest.values()].slice(-30)) {
    const sha = typeof check.receipt?.sha256 === "string" ? check.receipt.sha256 : null;
    evidence.push({
      text: clip(`${check.checkId} ${check.ok ? "passed" : "failed"}: ${check.detail}`),
      strength: "observed",
      source: source("check", `check:${check.id}`, null, sha),
    });
  }
  for (const path of task.contract.artifacts.slice(0, 30)) {
    const receipt = fileReceipt(task.cwd, path);
    evidence.push({
      text: `${path} ${receipt.exists ? "exists" : "is missing"}${receipt.bytes !== null ? ` (${receipt.bytes} bytes)` : ""}`,
      strength: receipt.exists ? "observed" : "unknown",
      source: source("file", path, null, receipt.sha256),
    });
  }
  for (const run of db().runs(task.id).slice(-20)) {
    evidence.push({
      text: clip(`${run.purpose} run ${run.status}${run.outcome ? `: ${run.outcome}` : ""}${run.harnessStarted === false ? " (never started)" : ""}`),
      strength: run.harnessStarted === false ? "unknown" : "observed",
      source: source("run", `run:${run.id}`, null),
    });
  }
  if (task.result?.trim()) {
    evidence.push({
      text: clip(task.result, 500),
      strength: "inferred",
      source: source("result", `task:${task.id}`, null),
    });
  }
  return evidence.slice(0, MAX_ITEMS);
}

/**
 * Build the validated basis for one task from its latest brief revision and current receipts.
 *
 * A malformed historical description is ignored rather than guessed at; the executable contract is
 * still an authoritative source. The returned object is the parser's canonical copy.
 */
export function buildReportBasis(task: Task, options: BuildReportBasisOptions = {}): ReportBasis {
  const brief = latestBrief(task.id);
  const body = brief ? parseJson(brief.body) : null;
  const record = isRecord(body) ? body : null;
  const revision = brief?.revision ?? 1;
  const parsedContract = contractOf(record?.contract);
  // When a brief row exists its snapshot is authoritative. Never mix a newer live meta/contract
  // into a basis that claims to describe an older revision; an unreadable row is simply empty.
  const contract = parsedContract ?? (brief ? { acceptance: [], artifacts: [], constraints: [] } : task.contract);
  const description = brief ? descriptionOf(record?.description) : descriptionOf(task.meta.hostBrief);
  const goal = text(description?.goal) || text(record?.goal) || task.goal;
  const sourceDigest = brief
    ? hashText(brief.body)
    : hashText(JSON.stringify({ goal: task.goal, contract: task.contract }));

  const briefSource = (): ReportSource => source("brief", `brief:${task.id}@v${revision}`, revision, sourceDigest);
  const contractSource = (ref: string): ReportSource => source("contract", `contract:${task.id}@v${revision}:${ref}`, revision, sourceDigest);
  const amendmentSource = (ref: string): ReportSource => source("amendment", `amendment:${task.id}:${ref}`, revision, sourceDigest);

  const requirements: SourceBoundRequirement[] = [];
  const seenRequirements = new Set<string>();
  const addRequirement = (kind: RequirementKind, textValue: string, locator: string, locatorOf: (ref: string) => ReportSource) => {
    const id = `requirement:${kind}:${requirements.length + 1}`;
    const value = clip(textValue);
    if (!value || seenRequirements.has(value.toLowerCase())) return;
    seenRequirements.add(value.toLowerCase());
    requirements.push({ id, kind, text: value, source: locatorOf(locator) });
  };

  const descriptionRequirements = strings(description?.requirements);
  for (let index = 0; index < descriptionRequirements.length; index += 1) {
    addRequirement("brief", descriptionRequirements[index]!, `requirement:${index + 1}`, briefSource);
  }
  for (const artifact of contract.artifacts) addRequirement("artifact", `produce ${artifact}`, `artifact:${artifact}`, contractSource);
  for (const check of contract.acceptance) addRequirement("acceptance", checkText(check), `acceptance:${check.id}`, contractSource);
  const descriptionDeliverables = strings(description?.deliverables);
  for (let index = 0; index < descriptionDeliverables.length; index += 1) {
    addRequirement("artifact", descriptionDeliverables[index]!, `deliverable:${index + 1}`, briefSource);
  }
  const descriptionAcceptance = strings(description?.acceptance);
  for (let index = 0; index < descriptionAcceptance.length; index += 1) {
    addRequirement("acceptance", descriptionAcceptance[index]!, `acceptance:${index + 1}`, briefSource);
  }
  const amendments = Array.isArray(record?.amendments) ? record.amendments : [];
  for (let index = 0; index < amendments.length; index += 1) {
    const amendment = amendments[index];
    if (!isRecord(amendment)) continue;
    const amendmentText = text(amendment.text);
    if (!amendmentText || text(amendment.state) === "cancelled") continue;
    const noteId = text(amendment.id) || String(index + 1);
    addRequirement("amendment", amendmentText, noteId, amendmentSource);
  }

  const assumptions: ReportAssumption[] = [];
  const assumptionTexts = strings(description?.assumptions);
  for (let index = 0; index < assumptionTexts.length; index += 1) {
    assumptions.push({
      id: `assumption:${index + 1}`,
      text: clip(assumptionTexts[index]!),
      state: "unverified",
      source: briefSource(),
    });
  }

  const constraints: ReportConstraint[] = [];
  const seenConstraints = new Set<string>();
  const addConstraint = (value: string, src: ReportSource, id: string) => {
    const cleanValue = clip(value);
    if (!cleanValue || seenConstraints.has(cleanValue.toLowerCase())) return;
    seenConstraints.add(cleanValue.toLowerCase());
    constraints.push({ id, text: cleanValue, source: src });
  };
  for (let index = 0; index < contract.constraints.length; index += 1) {
    addConstraint(contract.constraints[index]!, contractSource(`constraint:${index + 1}`), `constraint:contract:${index + 1}`);
  }
  const descriptionConstraints = strings(description?.constraints);
  for (let index = 0; index < descriptionConstraints.length; index += 1) {
    addConstraint(descriptionConstraints[index]!, briefSource(), `constraint:brief:${index + 1}`);
  }

  const base = {
    version: REPORT_BASIS_VERSION,
    taskId: task.id,
    revision,
    sourceDigest,
    goal: clip(goal),
    requirements,
    assumptions,
    constraints,
    evidence: buildReportEvidence(task, options.checks),
  };
  const basis: ReportBasis = { ...base, digest: basisDigest(base) };
  const validated = validateReportBasis(basis, task.id);
  if (!validated) throw new Error("Report basis is not valid");
  return validated;
}

function parseSource(raw: unknown, revision: number, requireRevision: boolean): ReportSource | null {
  if (!isRecord(raw) || !exactKeys(raw, ["kind", "ref", "revision", "digest"])) return null;
  const kind = text(raw.kind, 40) as ReportSourceKind;
  if (!SOURCE_KINDS.has(kind)) return null;
  const ref = clean(raw.ref, MAX_ID);
  if (ref === null) return null;
  if (raw.digest !== null && raw.digest !== undefined && typeof raw.digest !== "string") return null;
  const digest = typeof raw.digest === "string" && raw.digest.trim() ? raw.digest.trim() : null;
  if (raw.revision === null) {
    if (requireRevision) return null;
    return { kind, ref, revision: null, digest };
  }
  if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 1) return null;
  if (requireRevision && raw.revision !== revision) return null;
  return { kind, ref, revision: raw.revision, digest };
}

function parseRequirement(raw: unknown, revision: number, sourceDigest: string): SourceBoundRequirement | null {
  if (!isRecord(raw) || !exactKeys(raw, ["id", "kind", "text", "source"])) return null;
  const id = clean(raw.id, MAX_ID);
  const kind = text(raw.kind, 40) as RequirementKind;
  const value = clean(raw.text);
  if (!id || !REQUIREMENT_KINDS.has(kind) || !value) return null;
  const src = parseSource(raw.source, revision, true);
  if (!src || !REQUIREMENT_SOURCE_KINDS.has(src.kind) || src.digest !== sourceDigest) return null;
  return { id, kind, text: value, source: src };
}

function parseAssumption(raw: unknown, revision: number, sourceDigest: string): ReportAssumption | null {
  if (!isRecord(raw) || !exactKeys(raw, ["id", "text", "state", "source"])) return null;
  const id = clean(raw.id, MAX_ID);
  const value = clean(raw.text);
  const state = text(raw.state, 40) as AssumptionState;
  if (!id || !value || !ASSUMPTION_STATES.has(state)) return null;
  const src = parseSource(raw.source, revision, true);
  if (!src || !REQUIREMENT_SOURCE_KINDS.has(src.kind) || src.digest !== sourceDigest) return null;
  return { id, text: value, state, source: src };
}

function parseConstraint(raw: unknown, revision: number, sourceDigest: string): ReportConstraint | null {
  if (!isRecord(raw) || !exactKeys(raw, ["id", "text", "source"])) return null;
  const id = clean(raw.id, MAX_ID);
  const value = clean(raw.text);
  if (!id || !value) return null;
  const src = parseSource(raw.source, revision, true);
  if (!src || !REQUIREMENT_SOURCE_KINDS.has(src.kind) || src.digest !== sourceDigest) return null;
  return { id, text: value, source: src };
}

function parseEvidence(raw: unknown, revision: number): ReportEvidence | null {
  if (!isRecord(raw) || !exactKeys(raw, ["text", "strength", "source"])) return null;
  const value = clean(raw.text);
  const strength = text(raw.strength, 40) as RequirementStrength;
  if (!value || !STRENGTHS.has(strength)) return null;
  const src = parseSource(raw.source, revision, false);
  if (!src) return null;
  return { text: value, strength, source: src };
}

/** Validate an untrusted basis and return a canonical copy, or null when any link is broken. */
export function validateReportBasis(raw: unknown, taskId?: string): ReportBasis | null {
  try {
    return validateReportBasisValue(raw, taskId);
  } catch {
    return null;
  }
}

function validateReportBasisValue(raw: unknown, taskId?: string): ReportBasis | null {
  if (!isRecord(raw) || !exactKeys(raw, ["version", "taskId", "revision", "sourceDigest", "digest", "goal", "requirements", "assumptions", "constraints", "evidence"])) return null;
  if (raw.version !== REPORT_BASIS_VERSION) return null;
  const parsedTaskId = clean(raw.taskId, MAX_ID);
  if (!parsedTaskId || (taskId !== undefined && parsedTaskId !== taskId)) return null;
  if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 1) return null;
  const sourceDigest = clean(raw.sourceDigest, 128);
  const goal = clean(raw.goal);
  if (!sourceDigest || !goal) return null;
  // When the task is supplied, a stored brief revision is the source of truth. A forged basis can
  // recompute its own digest but cannot make the stored revision hash match a different body.
  if (taskId !== undefined) {
    try {
      const row = db().db.query("SELECT body FROM task_brief_versions WHERE task_id=? AND revision=?").get(taskId, raw.revision) as
        | { body: string }
        | null;
      if (row && hashText(row.body) !== sourceDigest) return null;
    } catch {
      // A missing or unreadable upgrade table must not turn validation into an exception.
    }
  }
  if (!Array.isArray(raw.requirements) || !Array.isArray(raw.assumptions) || !Array.isArray(raw.constraints) || !Array.isArray(raw.evidence)) return null;
  if (raw.requirements.length > MAX_ITEMS || raw.assumptions.length > MAX_ITEMS || raw.constraints.length > MAX_ITEMS || raw.evidence.length > MAX_ITEMS) return null;

  const requirements: SourceBoundRequirement[] = [];
  const ids = new Set<string>();
  for (const item of raw.requirements) {
    const parsed = parseRequirement(item, raw.revision, sourceDigest);
    if (!parsed || ids.has(parsed.id)) return null;
    ids.add(parsed.id);
    requirements.push(parsed);
  }
  const assumptions: ReportAssumption[] = [];
  for (const item of raw.assumptions) {
    const parsed = parseAssumption(item, raw.revision, sourceDigest);
    if (!parsed || ids.has(parsed.id)) return null;
    ids.add(parsed.id);
    assumptions.push(parsed);
  }
  const constraints: ReportConstraint[] = [];
  for (const item of raw.constraints) {
    const parsed = parseConstraint(item, raw.revision, sourceDigest);
    if (!parsed || ids.has(parsed.id)) return null;
    ids.add(parsed.id);
    constraints.push(parsed);
  }
  const evidence: ReportEvidence[] = [];
  for (const item of raw.evidence) {
    const parsed = parseEvidence(item, raw.revision);
    if (!parsed) return null;
    evidence.push(parsed);
  }

  const base = {
    version: REPORT_BASIS_VERSION,
    taskId: parsedTaskId,
    revision: raw.revision,
    sourceDigest,
    goal,
    requirements,
    assumptions,
    constraints,
    evidence,
  };
  if (typeof raw.digest !== "string" || raw.digest !== basisDigest(base)) return null;
  return { ...base, digest: raw.digest };
}

const VERIFICATION_REASON = /(?:verif|review|reviewer|coverage|receipt|judge|acceptance|check failed|constraint|candidate|empty result|template|blank|memory changed|source changed|evidence changed|workspace changed|复核|核验|审查|验收|覆盖|回执|验证|约束|空模板)/iu;
const EXPLICIT_INPUT_REASON = /(?:(?:missing|needs?|required)\s+(?:an?\s+)?(?:input|approval|authori[sz]ation|permission|route|credential)|budget|permission|authori[sz]ation|approval|route|credential|缺少|需要|授权|批准|预算|权限|输入|未提供|未配置)/iu;
const OUTPUT_REASON = /(?:artifact|file|output|product|产物|文件|输出)/iu;
const QUESTION_REASON = /[?？]\s*$/u;
const RUN_FAILURE = /(?:spawn|exit|stream|timeout|crash|refus|fail|harness|执行|运行|启动|崩溃|超时)/iu;

function latestChecks(checks: CheckResult[]): CheckResult[] {
  const latest = new Map<string, CheckResult>();
  for (const check of checks) latest.set(check.checkId, check);
  return [...latest.values()];
}

function sourceForCheck(check: CheckResult): ReportSource {
  return source("check", `check:${check.id}`, null, typeof check.receipt?.sha256 === "string" ? check.receipt.sha256 : null);
}

/**
 * Classify why a finished Host report is not a completed delivery.
 *
 * - `paused`: blocked without evidence that a person needs to supply anything;
 * - `missing_input`: the work is waiting for a person, a route, a credential or an approval;
 * - `execution_failed`: the run or the declared output failed before verification could judge it;
 * - `verification_blocked`: a candidate exists (or a check/review failed) and acceptance could not pass.
 *
 * The classification is derived from durable rows, never from the worker's prose.
 */
export function classifyHostReport(
  task: Task,
  checks: CheckResult[] = db().checks(task.id),
  runs: Run[] = db().runs(task.id),
): HostReportClassification {
  const reason = (task.statusReason ?? "").trim();
  const zh = /[\u3400-\u9fff]/u.test(`${task.goal}\n${task.title}\n${reason}`);
  const latest = latestChecks(checks);
  const failed = latest.filter((check) => !check.ok);
  const existingArtifacts = task.contract.artifacts.filter((path) => {
    try {
      return fileReceipt(task.cwd, path).exists;
    } catch {
      return false;
    }
  });
  const missingArtifacts = task.contract.artifacts.filter((path) => !existingArtifacts.includes(path));
  const failedRuns = runs.filter((run) => run.harnessStarted === false || (!!run.outcome && RUN_FAILURE.test(run.outcome)));
  const evidence: ReportSource[] = [];
  const addEvidence = (value: ReportSource) => {
    if (evidence.length < 12) evidence.push(value);
  };
  const statusEvidence = () => addEvidence(source("task", `task:${task.id}:status`, null));
  const checksEvidence = () => {
    for (const check of failed.slice(0, 8)) addEvidence(sourceForCheck(check));
  };
  const filesEvidence = () => {
    for (const path of missingArtifacts.slice(0, 8)) addEvidence(source("file", path, null, null));
  };
  const runsEvidence = () => {
    for (const run of failedRuns.slice(0, 8)) addEvidence(source("run", `run:${run.id}`, null));
  };
  const missingInputs = (english: string, chinese: string): string[] => [reason || (zh ? chinese : english)];

  if (task.status === "done") return { outcome: "complete", reason: "", missingInputs: [], evidence: [] };
  if (task.status === "cancelled") return { outcome: "cancelled", reason, missingInputs: [], evidence: [] };
  if (task.status === "waiting_input" || task.status === "waiting_approval" || task.status === "needs_route") {
    statusEvidence();
    return { outcome: "missing_input", reason, missingInputs: missingInputs("a required route, permission or person's answer is missing", "缺少必要的路线、权限或回答"), evidence };
  }
  if (task.status !== "blocked" && task.status !== "failed") {
    return { outcome: "in_progress", reason, missingInputs: [], evidence: [] };
  }

  // Extraction can stop before any run or check exists. Its own error code is the evidence.
  if (reason.startsWith('timeout: ')) {
    statusEvidence();
    runsEvidence();
    return { outcome: 'execution_failed', reason, missingInputs: [], evidence };
  }
  if (reason.startsWith('busy: ') || reason.startsWith('quota: ') || reason.startsWith('auth: ')) {
    statusEvidence();
    return {outcome:'paused',reason,missingInputs:[],evidence};
  }
  if (/^budget:\s*the run reached its \d+(?:\.\d+)?\s*min ceiling/iu.test(reason)) {
    statusEvidence();
    runsEvidence();
    return { outcome: "execution_failed", reason, missingInputs: [], evidence };
  }
  const extraction = requirementExtractionFailure(reason);
  if (extraction) {
    statusEvidence();
    return { outcome: extraction.outcome, reason, missingInputs: [], evidence };
  }
  const workExists = Boolean(task.result?.trim()) || existingArtifacts.length > 0;
  const verificationReason = VERIFICATION_REASON.test(reason);
  const executionReason = RUN_FAILURE.test(reason) && !verificationReason;
  const outputProblem = missingArtifacts.length > 0 && OUTPUT_REASON.test(reason);
  if (task.status === "failed") {
    if (!executionReason && (verificationReason || (failed.length > 0 && workExists))) {
      statusEvidence();
      checksEvidence();
      return { outcome: "verification_blocked", reason, missingInputs: [], evidence };
    }
    statusEvidence();
    runsEvidence();
    filesEvidence();
    return { outcome: "execution_failed", reason, missingInputs: [], evidence };
  }

  const clarification = readRequirementState(task)?.clarification;
  const inputReason = EXPLICIT_INPUT_REASON.test(reason) || QUESTION_REASON.test(reason);
  if (clarification?.question === reason || (inputReason && !outputProblem)) {
    statusEvidence();
    return { outcome: "missing_input", reason, missingInputs: missingInputs("a required input or decision is missing", "缺少必要的输入或决定"), evidence };
  }
  if (verificationReason && !outputProblem) {
    statusEvidence();
    checksEvidence();
    return { outcome: "verification_blocked", reason, missingInputs: [], evidence };
  }
  if (failedRuns.length > 0) {
    statusEvidence();
    runsEvidence();
    return { outcome: "execution_failed", reason, missingInputs: [], evidence };
  }
  if (failed.length > 0) {
    statusEvidence();
    checksEvidence();
    return { outcome: "verification_blocked", reason, missingInputs: [], evidence };
  }
  if (executionReason || outputProblem || missingArtifacts.length > 0) {
    statusEvidence();
    filesEvidence();
    return { outcome: "execution_failed", reason, missingInputs: [], evidence };
  }
  statusEvidence();
  return { outcome: "paused", reason, missingInputs: [], evidence };
}

/** The label a Host message uses for one report outcome. */
export function reportOutcomeLabel(outcome: HostReportOutcome, zh: boolean): string {
  switch (outcome) {
    case "complete":
      return zh ? "已完成" : "Complete";
    case "in_progress":
      return zh ? "进行中" : "In progress";
    case "paused":
      return zh ? "已暂停" : "Paused";
    case "missing_input":
      return zh ? "缺少输入" : "Missing input";
    case "execution_failed":
      return zh ? "执行失败" : "Execution failed";
    case "verification_blocked":
      return zh ? "验证受阻" : "Verification blocked";
    case "cancelled":
      return zh ? "已取消" : "Cancelled";
  }
}

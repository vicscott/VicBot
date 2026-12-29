import type { Database } from "bun:sqlite";
import type { Check, CheckReceipt, Contract } from "../types";
import { handoffArtifacts, type RegisteredHandoffArtifact } from "./handoff-record";

/**
 * The Reviewer's deterministic goal check. It does not ask a model whether work is complete:
 * it compares the brief revision that was in force when the work finished with the evidence the
 * task actually recorded, and it reports a requirement only when that evidence is absent or failed.
 *
 * The output is a finding, not an approval. A missing goal review is never read as a pass, and
 * constraints or human checks that cannot be observed from records stay `unverified`.
 */
export const GOAL_REVIEW_VERSION = 1;

export type GoalRequirementKind = "deliverable" | "check" | "constraint" | "amendment" | "brief";
export type GoalRequirementState = "covered" | "omitted" | "unverified";
export type GoalAction = "produce" | "run-check" | "confirm" | "wait-for-person";

export interface GoalEvidence {
  seq: number;
  source: string;
  ref: string;
  detail?: string;
}

export interface GoalRequirement {
  kind: GoalRequirementKind;
  id: string;
  text: string;
  state: GoalRequirementState;
  action: GoalAction;
  evidence: GoalEvidence[];
}

export interface GoalOmissionReview {
  version: typeof GOAL_REVIEW_VERSION;
  status: "open" | "unavailable" | "empty" | "covered" | "unverified" | "omitted";
  /** The goal as it stood in that brief revision; never inferred from the worker's final text. */
  goal: string | null;
  revision: number | null;
  latestRevision: number | null;
  superseded: boolean;
  final: { seq: number; source: string; ref: string; status: "done" | "pass"; ts: number } | null;
  requirements: number;
  covered: number;
  omitted: number;
  unverified: number;
  revoked: number;
  items: GoalRequirement[];
  truncated: boolean;
  text: string;
}

/** Structural shape shared with `activity.ts`; deliberately not the activity table's type. */
export interface GoalActivity {
  seq: number;
  taskId?: string | null;
  ts: number;
  source: string;
  ref: string;
  type: string;
  phase: string | null;
  ok: number | null;
}

interface Version {
  revision: number;
  createdAt: number;
  /** The activity row that indexed this version, when the task already had a conversation. */
  seq: number | null;
  goal: string;
  contract: Contract;
  description: {
    requirements: string[];
    deliverables: string[];
  };
  amendments: { id: string; text: string; state: string }[];
}

const MAX_ITEMS = 8;
const MAX_TEXT = 180;

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const value = clean(item);
        return value ? [value] : [];
      })
    : [];
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function text(value: unknown, max = MAX_TEXT): string {
  const s = clean(value).replace(/\s+/g, " ");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function contract(value: unknown): Contract {
  const raw = parseJson(value) as Record<string, unknown> | null;
  const artifacts = Array.isArray(raw?.artifacts)
    ? raw.artifacts.filter((item): item is string => typeof item === "string" && !!item.trim()).map((item) => item.trim())
    : [];
  const constraints = Array.isArray(raw?.constraints)
    ? raw.constraints.filter((item): item is string => typeof item === "string" && !!item.trim()).map((item) => item.trim())
    : [];
  const acceptance = Array.isArray(raw?.acceptance)
    ? (raw.acceptance as unknown[]).filter(
        (item): item is Check =>
          !!item &&
          typeof item === "object" &&
          typeof (item as { id?: unknown }).id === "string" &&
          typeof (item as { kind?: unknown }).kind === "string",
      )
    : [];
  return { acceptance, constraints, artifacts };
}

function versions(sql: Database, taskId: string): Version[] {
  const rows = sql
    .query(
      `SELECT b.revision,b.created_at createdAt,b.body,
       (SELECT a.seq FROM conversation_activity a WHERE a.source='task_brief_versions' AND a.ref=b.task_id||'/'||b.revision LIMIT 1) seq
       FROM task_brief_versions b WHERE b.task_id=? ORDER BY b.revision`,
    )
    .all(taskId) as { revision: number; createdAt: number; body: string; seq: number | null }[];
  const out: Version[] = [];
  for (const row of rows) {
    try {
      const data = JSON.parse(row.body) as Record<string, unknown>;
      const description = parseJson(data.description) as Record<string, unknown> | null;
      const amendments = (parseJson(data.amendments) as unknown[]) ?? [];
      out.push({
        revision: row.revision,
        createdAt: row.createdAt,
        seq: row.seq,
        goal: clean(description?.goal) || clean(data.goal),
        contract: contract(data.contract),
        description: {
          requirements: strings(description?.requirements),
          deliverables: strings(description?.deliverables),
        },
        amendments: Array.isArray(amendments)
          ? amendments.flatMap((item) => {
              const a = item as Record<string, unknown>;
              const id = clean(a.id);
              const textValue = clean(a.text);
              return id && textValue ? [{ id, text: textValue, state: clean(a.state) || "pending" }] : [];
            })
          : [],
      });
    } catch {
      // A malformed historical row is not evidence. It must not become a silent approval either.
    }
  }
  return out;
}

function at(versions: Version[], final: GoalActivity): Version | null {
  if (!versions.length) return null;
  // The indexed activity sequence is the exact boundary. Timestamps can tie when a contract is
  // edited immediately after a completion, and a revision written later must not rewrite that
  // completion's finding. Legacy tasks whose first version predates the conversation index fall
  // back to the version's creation time.
  return (
    versions
      .filter((version) => (version.seq !== null ? version.seq <= final.seq : version.createdAt <= final.ts))
      .at(-1) ?? null
  );
}

function finalEvent(batch: GoalActivity[]) {
  return (
    batch
      .filter(
        (event) =>
          (event.type === "status" && event.phase === "done") ||
          (event.type === "verdict" && event.phase === "pass"),
      )
      .at(-1) ?? null
  );
}

/** `seq: 0` marks the first version, written before the task had a conversation to index it. */
function briefEvidence(sql: Database, taskId: string, revision: number): GoalEvidence[] {
  const row = sql
    .query(
      "SELECT seq FROM conversation_activity WHERE task_id=? AND source='task_brief_versions' AND phase=? ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId, String(revision)) as { seq: number } | null;
  return [{
    seq: row?.seq ?? 0,
    source: "task_brief_versions",
    ref: `${taskId}/${revision}`,
    detail: `brief v${revision}${row ? "" : " (not indexed at the checkpoint)"}`,
  }];
}

interface ArtifactReceipt {
  path?: string;
  exists?: boolean;
  sha256?: string | null;
  bytes?: number | null;
}

interface CheckRow {
  id: number;
  seq: number | null;
  checkId: string;
  kind: string;
  ok: number;
  ts: number;
  receipt: CheckReceipt;
}

function evidenceForCheck(row: CheckRow): GoalEvidence {
  return {
    seq: row.seq ?? 0,
    source: "checks",
    ref: String(row.id),
    detail: `${row.checkId}: ${row.ok ? "passed" : "failed"}`,
  };
}

/** Files and checks that actually passed, read from receipts rather than from prose. */
function evidence(sql: Database, taskId: string, end: number, endTs: number) {
  const artifactEvents = sql
    .query(
      `SELECT a.seq, e.seq ref, e.data FROM conversation_activity a
       JOIN events e ON e.seq=CAST(a.ref AS INTEGER) AND e.task_id=a.task_id
       WHERE a.task_id=? AND a.source='events' AND a.type='artifacts' AND a.seq<=? ORDER BY a.seq`,
    )
    .all(taskId, end) as { seq: number; ref: number; data: string }[];
  const artifacts: { seq: number; ref: number; receipt: ArtifactReceipt }[] = [];
  for (const event of artifactEvents) {
    try {
      const data = JSON.parse(event.data) as { artifacts?: ArtifactReceipt[] };
      for (const receipt of data.artifacts ?? []) if (receipt && typeof receipt.path === "string") artifacts.push({ seq: event.seq, ref: event.ref, receipt });
    } catch {
      // The event is not usable evidence; leave it out instead of inferring success from it.
    }
  }
  const rows = sql
    .query(
      `SELECT c.id,c.check_id checkId,c.kind,c.ok,c.ts,c.receipt,
       (SELECT a.seq FROM conversation_activity a WHERE a.source='checks' AND a.ref=CAST(c.id AS TEXT) LIMIT 1) seq
       FROM checks c WHERE c.task_id=? ORDER BY c.id`,
    )
    .all(taskId) as { id: number; checkId: string; kind: string; ok: number; ts: number; receipt: string | null; seq: number | null }[];
  const checks: CheckRow[] = [];
  for (const row of rows) {
    if (row.seq !== null ? row.seq > end : row.ts > endTs) continue;
    let receipt: CheckReceipt = {};
    try {
      receipt = row.receipt ? (JSON.parse(row.receipt) as CheckReceipt) : {};
    } catch {
      receipt = {};
    }
    checks.push({ ...row, receipt });
  }
  // Only files a completed child actually left, and only registrations up to this completion, are
  // evidence. The child's check rows and verdict are deliberately absent: a child pass is not a
  // parent pass.
  const handoffs: RegisteredHandoffArtifact[] = handoffArtifacts(sql, taskId, { endSeq: end, endTs });
  return { artifacts, checks, handoffs };
}

function checkText(check: Check): string {
  if (check.kind === "file" || check.kind === "artifact" || check.kind === "table") return `${check.id} · ${check.path}`;
  if (check.kind === "cmd" || check.kind === "test") return `${check.id} · ${check.kind}`;
  return `${check.id} · ${check.kind}`;
}

function amendmentText(item: { text: string }): string {
  return text(item.text, 140);
}

function item(
  kind: GoalRequirementKind,
  id: string,
  label: string,
  state: GoalRequirementState,
  action: GoalAction,
  evidenceRows: GoalEvidence[],
): GoalRequirement {
  return { kind, id, text: text(label, MAX_TEXT), state, action, evidence: evidenceRows.slice(0, 6) };
}

function goalText(review: Pick<GoalOmissionReview, "revision" | "omitted" | "unverified" | "covered" | "revoked" | "items" | "superseded" | "latestRevision">): string {
  const prefix = review.revision === null ? "目标核对" : `目标核对（说明 v${review.revision}）`;
  const parts: string[] = [];
  if (review.omitted) {
    const names = review.items
      .filter((entry) => entry.state === "omitted")
      .slice(0, 3)
      .map((entry) => entry.text)
      .join("；");
    parts.push(`${review.omitted} 项要求在完成记录中没有证据${names ? `：${names}` : ""}。请补齐或修改说明后重新核验。`);
  }
  if (review.unverified) {
    const names = review.items
      .filter((entry) => entry.state === "unverified")
      .slice(0, 3)
      .map((entry) => entry.text)
      .join("；");
    parts.push(`${review.unverified} 项要求无法由记录自动核对${names ? `：${names}` : ""}，请由你确认或要求 Host 补充检查。`);
  }
  if (!review.omitted && !review.unverified && review.covered) {
    parts.push(`${review.covered} 项要求都有记录可查；这只说明证据齐全，不自动通过。`);
  }
  if (review.revoked) parts.push(`${review.revoked} 项已撤销的要求不参与核对。`);
  const textValue = parts.length ? `${prefix}：${parts.join(" ")}` : `${prefix}：没有可核对的交付物或验收要求。`;
  return review.superseded && review.latestRevision !== null
    ? `${textValue} 说明随后更新到 v${review.latestRevision}；本条只核对 v${review.revision}。`
    : textValue;
}

export function goalOmissionReview(sql: Database, taskId: string, batch: GoalActivity[]): GoalOmissionReview {
  const final = finalEvent(batch);
  const all = versions(sql, taskId);
  const latest = all.at(-1) ?? null;
  const base: GoalOmissionReview = {
    version: GOAL_REVIEW_VERSION,
    goal: null,
    revision: null as number | null,
    latestRevision: latest?.revision ?? null,
    superseded: false,
    final: null as GoalOmissionReview["final"],
    requirements: 0,
    covered: 0,
    omitted: 0,
    unverified: 0,
    revoked: 0,
    items: [] as GoalRequirement[],
    truncated: false,
    status: "open",
    text: "",
  };
  if (!all.length) {
    return {
      ...base,
      status: "unavailable",
      text: "目标核对：找不到任务说明版本，不能判断是否遗漏要求；这不等于通过。",
    };
  }
  if (!final) {
    return {
      ...base,
      revision: latest!.revision,
      status: "open",
      text: "目标核对：任务尚未完成，暂不判断遗漏。",
    };
  }
  const version = at(all, final);
  if (!version) {
    return { ...base, status: "unavailable", final: finalForActivity(final), text: "目标核对：找不到完成时的说明版本，不能判断是否遗漏要求；这不等于通过。" };
  }
  const locked = briefEvidence(sql, taskId, version.revision);
  const end = final.seq;
  const found = evidence(sql, taskId, end, final.ts);
  const latestForCheck = new Map<string, CheckRow>();
  for (const row of found.checks) latestForCheck.set(row.checkId, row);
  const items: GoalRequirement[] = [];
  const covered: GoalRequirement[] = [];
  const revoked = version.amendments.filter((item) => item.state === "cancelled").length;

  for (const path of version.contract.artifacts) {
    const matchingChecks = found.checks.filter((row) => {
      const receipt = row.receipt as { path?: string; exists?: boolean };
      return (row.kind === "artifact" || row.kind === "file" || row.kind === "table") && receipt.path === path;
    });
    const matchingEvents = found.artifacts.filter((entry) => entry.receipt.path === path);
    const matchingHandoffs = found.handoffs.filter((entry) => entry.path === path);
    const passed = [
      ...matchingChecks.map(row => ({ seq: row.seq ?? 0, ok: row.ok === 1 })),
      ...matchingEvents.map(entry => ({ seq: entry.seq, ok: entry.receipt.exists === true })),
      ...matchingHandoffs.map(entry => ({ seq: entry.seq ?? 0, ok: !entry.stale })),
    ].sort((a,b) => b.seq - a.seq)[0]?.ok === true;
    const evidenceRows = [
      ...locked,
      ...matchingChecks.map(evidenceForCheck),
      ...matchingEvents.map((entry) => ({ seq: entry.seq, source: "events", ref: String(entry.ref), detail: `${path}: ${entry.receipt.exists === false ? "missing" : "recorded"}` })),
      ...matchingHandoffs.map((entry) => ({
        seq: entry.seq ?? 0,
        source: "handoff",
        ref: entry.path,
        detail: `${path}: ${entry.stale ? "changed after the child recorded it" : "handed off by " + entry.childTaskId}`,
      })),
      finalForActivity(final),
    ];
    const entry = item("deliverable", path, path, passed ? "covered" : "omitted", "produce", evidenceRows);
    (passed ? covered : items).push(entry);
  }

  for (const check of version.contract.acceptance) {
    const row = latestForCheck.get(check.id);
    if (!row) {
      const entry =
        check.kind === "human"
          ? item("check", check.id, checkText(check), "unverified", "wait-for-person", [...locked, finalForActivity(final)])
          : item("check", check.id, checkText(check), "omitted", "run-check", [...locked, finalForActivity(final)]);
      items.push(entry);
      continue;
    }
    const evidenceRows = [evidenceForCheck(row), finalForActivity(final), ...locked];
    if (row.ok === 1 && check.kind !== "human") covered.push(item("check", check.id, checkText(check), "covered", "run-check", evidenceRows));
    else if (check.kind === "human") items.push(item("check", check.id, checkText(check), "unverified", "wait-for-person", evidenceRows));
    else items.push(item("check", check.id, checkText(check), "omitted", "run-check", evidenceRows));
  }

  for (const constraint of version.contract.constraints) {
    items.push(item("constraint", constraint, constraint, "unverified", "confirm", [...locked, finalForActivity(final)]));
  }

  for (const amendment of version.amendments) {
    if (amendment.state === "cancelled") continue;
    items.push(item("amendment", amendment.id, amendmentText(amendment), "unverified", "confirm", [...locked, finalForActivity(final)]));
  }

  // The chair's readable brief can name a requirement, deliverable or acceptance condition that
  // the executable contract never encoded. Those are real goal gaps, but no receipt can prove the
  // work omitted them, so they stay unverified and ask the Host or person to confirm.
  const known = new Set([...items, ...covered].map((entry) => entry.text.toLowerCase()));
  const briefItems = [
    ...version.description.requirements.map((textValue) => ({ kind: "brief" as const, id: `requirement:${textValue.slice(0, 80)}`, text: textValue })),
    ...version.description.deliverables.map((textValue) => ({ kind: "brief" as const, id: `deliverable:${textValue.slice(0, 80)}`, text: textValue })),
  ];
  for (const entry of briefItems) {
    if (known.has(entry.text.toLowerCase())) continue;
    known.add(entry.text.toLowerCase());
    items.push(item(entry.kind, entry.id, entry.text, "unverified", "confirm", [...locked, finalForActivity(final)]));
  }

  const omitted = items.filter((entry) => entry.state === "omitted").length;
  const unverified = items.filter((entry) => entry.state === "unverified").length;
  const requirements = covered.length + items.length;
  const status: GoalOmissionReview["status"] = omitted ? "omitted" : unverified ? "unverified" : requirements ? "covered" : "empty";
  const report: GoalOmissionReview = {
    ...base,
    status,
    goal: version.goal || null,
    revision: version.revision,
    latestRevision: latest?.revision ?? version.revision,
    superseded: (latest?.revision ?? version.revision) > version.revision,
    final: finalForActivity(final),
    requirements,
    covered: covered.length,
    omitted,
    unverified,
    revoked,
    items: items.slice(0, MAX_ITEMS),
    truncated: items.length > MAX_ITEMS,
    text: "",
  };
  report.text = goalText(report);
  return report;
}

function finalForActivity(final: GoalActivity): NonNullable<GoalOmissionReview["final"]> {
  const status = final.type === "status" ? "done" : "pass";
  return { seq: final.seq, source: final.source, ref: final.ref, status, ts: final.ts };
}

/**
 * Review the task's own indexed activity. This is the read the completion path uses after it has
 * settled `done`: it names the task, so a conversation that owns several readings cannot have one
 * reading's completion judged against another's evidence.
 */
export function goalOmissionForTask(sql: Database, taskId: string): GoalOmissionReview {
  const batch = sql
    .query(
      `SELECT seq,task_id taskId,ts,source,ref,type,phase,ok
       FROM conversation_activity WHERE task_id=? ORDER BY seq`,
    )
    .all(taskId) as GoalActivity[];
  return goalOmissionReview(sql, taskId, batch);
}

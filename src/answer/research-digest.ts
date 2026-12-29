/**
 * A local, deterministic research digest over records the person already authorized.
 *
 * This is deliberately not a background researcher. It never fetches a page, calls a model or sends
 * a message. A subscription only schedules a local "due" marker on the existing timer tick; the
 * report itself is generated on demand from the records the *current* grant can read. That split is
 * what lets every generated digest prove four things before it reads anything: the subscription's
 * project, its device, the current permission digest and the current grant/memory revision.
 *
 * Three boundaries are load-bearing:
 *
 * - The feature is off by default. No row exists until a trusted local caller previews and then
 *   confirms the exact subscription with its authorization digest.
 * - A digest is derived data, not a personal fact. It lives in its own table, marked `derived`, and
 *   is never written to notes, saved sources, the knowledge graph or the evidence ledger.
 * - Revocation is terminal. A revoked subscription is skipped by the timer, refused for generation
 *   and resume, and exposes management metadata only, so a report cannot continue from a grant that
 *   was withdrawn.
 *
 * The timer integration lives at the end of `watchTick` in `src/watch.ts`; the local entry points
 * are the `vic digest ...` commands in `src/cli.ts`. There is intentionally no HTTP route in this
 * change: a remote client has no way to prove the trusted-local condition, and the standalone
 * functions below are the seam a future route must call (see docs/research-digest.md).
 *
 * A generated row is also the audit trail: it stores the exact evidence ids, item keys and source
 * locators that produced the rendered text, scoped to the calendar window. Re-generating unchanged
 * output returns that row rather than writing a duplicate, including when two local callers race.
 */
import { allows, permissionDigest, type Grant } from "../context/scope";
import { authorizeResearchSource } from "../knowledge/source-service";
import { personalScope, projectScope } from "../recent-topic";
import { db } from "../store";
import type { Task } from "../types";
import type { AnswerLanguage, AnswerSourceStatus, SnapshotItem } from "./types";
import { configuredMemoryEpoch } from "./epoch";
import { collectPersonalHistory, taskVisible } from "./history";
import { collectPersonalEvidence, verifyPersonalEvidence, type PersonalEvidence } from "./personal-evidence";
import { buildPersonalInsights, type PersonalInsightFact, type PersonalInsightView } from "./personal-insights";
import { textTerms } from "./topic";

export const RESEARCH_DIGEST_SCHEMA_VERSION = 1;
export const RESEARCH_DIGEST_PERIODS = ["weekly", "monthly"] as const;
export type ResearchDigestPeriod = (typeof RESEARCH_DIGEST_PERIODS)[number];

export const RESEARCH_DIGEST_STATUSES = ["armed", "paused", "revoked"] as const;
export type ResearchDigestStatus = (typeof RESEARCH_DIGEST_STATUSES)[number];

export const RESEARCH_DIGEST_MAX_CHARS = 16_000;
const DAY_MS = 86_400_000;
const MAX_ITEMS = 40;
const MAX_EVIDENCE = 24;
const MAX_TERMS = 24;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS research_digest_subscription (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  device TEXT NOT NULL,
  project TEXT,
  context_task TEXT,
  period TEXT NOT NULL,
  at_minute INTEGER NOT NULL,
  weekday INTEGER,
  month_day INTEGER,
  language TEXT NOT NULL,
  status TEXT NOT NULL,
  permission TEXT NOT NULL,
  grant_revision INTEGER NOT NULL,
  memory_epoch TEXT NOT NULL,
  version INTEGER NOT NULL,
  authorization TEXT NOT NULL,
  next_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_digest_id INTEGER,
  last_due_period TEXT,
  last_due_at INTEGER,
  last_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS research_digest_subscription_active
  ON research_digest_subscription(owner, device, COALESCE(project, ''), period)
  WHERE status <> 'revoked';
CREATE TABLE IF NOT EXISTS research_digest (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL,
  period TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  generated_at INTEGER NOT NULL,
  input_digest TEXT NOT NULL,
  permission TEXT NOT NULL,
  grant_revision INTEGER NOT NULL,
  memory_epoch TEXT NOT NULL,
  language TEXT NOT NULL,
  basis TEXT NOT NULL,
  text TEXT NOT NULL,
  counts TEXT NOT NULL,
  sources TEXT NOT NULL,
  evidence_ids TEXT NOT NULL,
  item_keys TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(subscription_id, period_start, input_digest)
);
CREATE INDEX IF NOT EXISTS research_digest_recent
  ON research_digest(subscription_id, period_start DESC, id DESC);
`;

let ensured: unknown = null;

function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    ensured = h;
  }
  return h;
}

function digestText(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface ResearchDigestActor {
  device: string;
}

/**
 * The caller's already-authorized view. `trustedLocal` is a proof, not a preference: only a local
 * CLI or host entry point may set it, and this module never mints one for itself.
 */
export interface ResearchDigestAccess {
  grant: Grant;
  actor: ResearchDigestActor;
  /** The channel's own visibility rule, applied after the grant, never instead of it. */
  allowTask: (task: Task | null) => boolean;
  trustedLocal: boolean;
}

export interface NewResearchDigest {
  period: ResearchDigestPeriod;
  /** HH:MM in host-local time. */
  at: string;
  /** 0 = Sunday … 6 = Saturday. Weekly only; defaults to Monday. */
  weekday?: unknown;
  /** 1..28. Monthly only; defaults to 1. Kept inside 28 so every month has the day. */
  day?: unknown;
  /** A project scope the current grant already holds. Omit for a personal digest. */
  project?: string | null;
  language?: AnswerLanguage;
}

export interface ResearchDigestPreview {
  period: ResearchDigestPeriod;
  atMinute: number;
  weekday: number | null;
  monthDay: number | null;
  project: string | null;
  contextTask: string | null;
  language: AnswerLanguage;
  owner: string;
  device: string;
  permission: string;
  grantRevision: number;
  memoryEpoch: string;
  version: number;
  nextAt: number;
  authorization: string;
  /** A human-readable summary for the confirmation prompt. */
  summary: string;
}

export interface ResearchDigestSubscription {
  id: number;
  owner: string;
  device: string;
  project: string | null;
  contextTask: string | null;
  period: ResearchDigestPeriod;
  atMinute: number;
  weekday: number | null;
  monthDay: number | null;
  language: AnswerLanguage;
  status: ResearchDigestStatus;
  permission: string;
  grantRevision: number;
  memoryEpoch: string;
  version: number;
  authorization: string;
  nextAt: number;
  lastRunAt: number | null;
  lastDigestId: number | null;
  lastDuePeriod: string | null;
  lastDueAt: number | null;
  lastNote: string | null;
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

export interface ResearchDigestCounts {
  facts: number;
  contradicted: number;
  corrections: number;
  evidence: number;
  items: number;
  recommendations: number;
  gaps: number;
  status: Record<string, number>;
  category: Record<string, number>;
  activities: Record<string, number>;
}

export interface ResearchDigestRecord {
  id: number;
  subscriptionId: number;
  period: ResearchDigestPeriod;
  periodStart: number;
  periodEnd: number;
  generatedAt: number;
  inputDigest: string;
  permission: string;
  grantRevision: number;
  memoryEpoch: string;
  language: AnswerLanguage;
  /** Always `derived`: this record is a local reading aid, never a personal fact. */
  basis: "derived";
  text: string;
  counts: ResearchDigestCounts;
  sources: string[];
  evidenceIds: string[];
  itemKeys: string[];
}

export interface ResearchDigestAuthorizationState {
  state: "current" | "changed" | "paused" | "revoked";
  reason: string | null;
}

export interface ResearchDigestSubscriptionView {
  subscription: ResearchDigestSubscription;
  authorization: ResearchDigestAuthorizationState;
  due: boolean;
  lastDigest: ResearchDigestRecord | null;
}

export interface ResearchDigestRead {
  subscription: ResearchDigestSubscription;
  authorization: ResearchDigestAuthorizationState;
  digests: ResearchDigestRecord[];
}

export interface ResearchDigestGeneration {
  subscription: ResearchDigestSubscription;
  digest: ResearchDigestRecord;
  /** True when an identical generation for the same period already existed. */
  deduped: boolean;
}

interface SubscriptionRow {
  id: number;
  owner: string;
  device: string;
  project: string | null;
  context_task: string | null;
  period: string;
  at_minute: number;
  weekday: number | null;
  month_day: number | null;
  language: string;
  status: string;
  permission: string;
  grant_revision: number;
  memory_epoch: string;
  version: number;
  authorization: string;
  next_at: number;
  last_run_at: number | null;
  last_digest_id: number | null;
  last_due_period: string | null;
  last_due_at: number | null;
  last_note: string | null;
  created_at: number;
  updated_at: number;
  revoked_at: number | null;
}

interface DigestRow {
  id: number;
  subscription_id: number;
  period: string;
  period_start: number;
  period_end: number;
  generated_at: number;
  input_digest: string;
  permission: string;
  grant_revision: number;
  memory_epoch: string;
  language: string;
  basis: string;
  text: string;
  counts: string;
  sources: string;
  evidence_ids: string;
  item_keys: string;
}

function periodOf(raw: unknown): ResearchDigestPeriod {
  if (raw === "weekly" || raw === "monthly") return raw;
  throw new Error("period must be weekly or monthly");
}

function languageOf(raw: unknown): AnswerLanguage {
  return raw === "zh" ? "zh" : "en";
}

/** Accepts 9:05 and 09:05, returns minutes after midnight. */
export function parseDigestClock(raw: unknown): number {
  if (typeof raw !== "string") throw new Error("time must be HH:MM in 24-hour local time");
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
  if (!match) throw new Error("time must be HH:MM in 24-hour local time");
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatDigestClock(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function weekdayOf(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 1;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 6) return raw;
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase();
    if (/^[0-6]$/.test(value)) return Number(value);
    const names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    const index = names.findIndex((name) => name === value || name.slice(0, 3) === value);
    if (index >= 0) return index;
  }
  throw new Error("weekday must be 0..6 or a weekday name");
}

function dayOf(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 1;
  const value = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(value) || value < 1 || value > 28) throw new Error("day must be 1..28 for a monthly digest");
  return value;
}

function projectOf(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,79}$/u.test(value)) throw new Error("project must be a short scope id without spaces");
  return value;
}

/** The next local occurrence strictly after `now`. */
export function nextResearchDigestAt(now: number, period: ResearchDigestPeriod, atMinute: number, weekday: number | null, monthDay: number | null): number {
  const base = new Date(now);
  const hour = Math.floor(atMinute / 60);
  const minute = atMinute % 60;
  if (period === "weekly") {
    const target = weekday ?? 1;
    const delta = (target - base.getDay() + 7) % 7;
    const candidate = new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta, hour, minute, 0, 0);
    if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 7);
    return candidate.getTime();
  }
  const day = monthDay ?? 1;
  const candidate = new Date(base.getFullYear(), base.getMonth(), day, hour, minute, 0, 0);
  if (candidate.getTime() <= now) return new Date(base.getFullYear(), base.getMonth() + 1, day, hour, minute, 0, 0).getTime();
  return candidate.getTime();
}

/** The start of the calendar period a slot belongs to. Used as the digest's dedupe key. */
export function researchDigestPeriodStart(slot: number, period: ResearchDigestPeriod): number {
  const date = new Date(slot);
  if (period === "monthly") return new Date(date.getFullYear(), date.getMonth(), 1, 0, 0, 0, 0).getTime();
  const offset = (date.getDay() + 6) % 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - offset, 0, 0, 0, 0).getTime();
}

export function researchDigestPeriodEnd(slot: number, period: ResearchDigestPeriod): number {
  const date = new Date(slot);
  if (period === "monthly") {
    // The last millisecond of the local calendar month, before the next month starts. Using day 0
    // at midnight would silently exclude the final day (a digest generated on the 31st saw nothing).
    return new Date(date.getFullYear(), date.getMonth() + 1, 1, 0, 0, 0, 0).getTime() - 1;
  }
  const start = new Date(researchDigestPeriodStart(slot, period));
  // Add a calendar week, not 7 * 24h, so a DST change cannot move the boundary off local midnight.
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7, 0, 0, 0, 0).getTime() - 1;
}

function authorizationOf(input: {
  owner: string;
  device: string;
  project: string | null;
  contextTask: string | null;
  period: ResearchDigestPeriod;
  atMinute: number;
  weekday: number | null;
  monthDay: number | null;
  language: AnswerLanguage;
  permission: string;
  grantRevision: number;
  memoryEpoch: string;
  version: number;
}): string {
  return digestText({
    domain: "vicbot.research-digest.authorization",
    version: input.version,
    owner: input.owner,
    device: input.device,
    project: input.project,
    contextTask: input.contextTask,
    period: input.period,
    atMinute: input.atMinute,
    weekday: input.weekday,
    monthDay: input.monthDay,
    language: input.language,
    permission: input.permission,
    grantRevision: input.grantRevision,
    memoryEpoch: input.memoryEpoch,
  });
}

/** Refuse anything that did not come from a trusted local caller with a readable personal grant. */
function trustedDevice(access: ResearchDigestAccess): string {
  if (!access || access.trustedLocal !== true) {
    throw new Error("research digests require an explicit trusted local authorization");
  }
  const grant = access.grant;
  if (!grant || !grant.caps?.read || !grant.knowledge) {
    throw new Error("the current grant cannot read the personal record");
  }
  const device = (access.actor?.device ?? "").trim();
  if (!device) throw new Error("a digest subscription must be bound to a device");
  if (device !== grant.device) throw new Error("the acting device does not match the current grant");
  return device;
}

function assertReadableScope(grant: Grant, project: string | null): void {
  const scope = project ? projectScope(project) : personalScope(grant.userId);
  if (!grant.scopes.includes(scope)) throw new Error(`the current grant does not hold ${scope}`);
  if (!allows(grant, { scope, capability: "read", knowledge: true })) {
    throw new Error(`the current grant cannot read ${scope}`);
  }
}

function rowToSubscription(row: SubscriptionRow): ResearchDigestSubscription {
  const period = periodOf(row.period);
  const status = row.status === "paused" || row.status === "revoked" ? row.status : "armed";
  return {
    id: row.id,
    owner: row.owner,
    device: row.device,
    project: row.project,
    contextTask: row.context_task,
    period,
    atMinute: row.at_minute,
    weekday: row.weekday,
    monthDay: row.month_day,
    language: languageOf(row.language),
    status,
    permission: row.permission,
    grantRevision: row.grant_revision,
    memoryEpoch: row.memory_epoch,
    version: row.version,
    authorization: row.authorization,
    nextAt: row.next_at,
    lastRunAt: row.last_run_at,
    lastDigestId: row.last_digest_id,
    lastDuePeriod: row.last_due_period,
    lastDueAt: row.last_due_at,
    lastNote: row.last_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
  };
}

function parseList(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function parseCounts(raw: string): ResearchDigestCounts {
  try {
    return JSON.parse(raw) as ResearchDigestCounts;
  } catch {
    return {
      facts: 0,
      contradicted: 0,
      corrections: 0,
      evidence: 0,
      items: 0,
      recommendations: 0,
      gaps: 0,
      status: {},
      category: {},
      activities: {},
    };
  }
}

function rowToDigest(row: DigestRow): ResearchDigestRecord {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    period: periodOf(row.period),
    periodStart: row.period_start,
    periodEnd: row.period_end,
    generatedAt: row.generated_at,
    inputDigest: row.input_digest,
    permission: row.permission,
    grantRevision: row.grant_revision,
    memoryEpoch: row.memory_epoch,
    language: languageOf(row.language),
    basis: "derived",
    text: row.text,
    counts: parseCounts(row.counts),
    sources: parseList(row.sources),
    evidenceIds: parseList(row.evidence_ids),
    itemKeys: parseList(row.item_keys),
  };
}

function subscriptionRow(id: number): SubscriptionRow | null {
  return (handle().query("SELECT * FROM research_digest_subscription WHERE id = ?").get(id) as SubscriptionRow | null) ?? null;
}

function digestRowFor(subscriptionId: number, periodStart: number, inputDigest: string): DigestRow | null {
  return (handle()
    .query("SELECT * FROM research_digest WHERE subscription_id = ? AND period_start = ? AND input_digest = ? LIMIT 1")
    .get(subscriptionId, periodStart, inputDigest) as DigestRow | null) ?? null;
}

function latestDigest(subscriptionId: number): DigestRow | null {
  return (handle()
    .query("SELECT * FROM research_digest WHERE subscription_id = ? ORDER BY id DESC LIMIT 1")
    .get(subscriptionId) as DigestRow | null) ?? null;
}

function digestRows(subscriptionId: number, limit: number): DigestRow[] {
  return handle()
    .query("SELECT * FROM research_digest WHERE subscription_id = ? ORDER BY id DESC LIMIT ?")
    .all(subscriptionId, limit) as DigestRow[];
}

/** True when a subscription row still matches the authorization it was created with. */
function storedAuthorizationMatches(subscription: ResearchDigestSubscription): boolean {
  if (subscription.version !== RESEARCH_DIGEST_SCHEMA_VERSION) return false;
  return authorizationOf(subscription) === subscription.authorization;
}

function currentAuthorization(subscription: ResearchDigestSubscription, access: ResearchDigestAccess): ResearchDigestAuthorizationState {
  if (subscription.status === "revoked") return { state: "revoked", reason: "the subscription was revoked" };
  if (!storedAuthorizationMatches(subscription)) return { state: "changed", reason: "the stored authorization or schema version no longer matches" };
  const grant = access.grant;
  if (access.actor.device !== subscription.device) return { state: "changed", reason: "the acting device changed" };
  if (subscription.owner !== grant.userId) return { state: "changed", reason: "the owner changed" };
  if (permissionDigest(grant) !== subscription.permission) return { state: "changed", reason: "the current permission digest changed" };
  if (grant.revision !== subscription.grantRevision) return { state: "changed", reason: "the current grant revision changed" };
  if ((configuredMemoryEpoch() ?? "0") !== subscription.memoryEpoch) return { state: "changed", reason: "the memory revision changed" };
  if (subscription.project && !grant.scopes.includes(projectScope(subscription.project))) {
    return { state: "changed", reason: "the project scope is no longer held" };
  }
  // A subscription is bound to the conversation it was previewed from. A deleted, merged or
  // cancelled conversation is an authorization change even when the scope itself survived. The
  // channel's `allowTask` rule is applied by the collection path; this row-level check is about the
  // conversation still existing and still naming the subscribed project.
  if (subscription.contextTask) {
    const task = db().task(subscription.contextTask);
    if (!task || task.status === "cancelled" || task.meta.mergedInto) {
      return { state: "changed", reason: subscription.project ? "the project conversation is no longer readable" : "the context conversation is no longer readable" };
    }
    if (subscription.project && (task.meta.project ?? "").trim() !== subscription.project) {
      return { state: "changed", reason: "the project conversation is no longer readable" };
    }
  }
  // Paused is a management state, not a stale authorization. The grant checks above still decide
  // whether the subscription's existing derived records may be shown.
  if (subscription.status === "paused") return { state: "paused", reason: "the subscription is paused" };
  return { state: "current", reason: null };
}

/** A digest body is derived personal content, so only a current or paused-and-authorized grant sees it. */
function digestBodiesVisible(authorization: ResearchDigestAuthorizationState): boolean {
  return authorization.state === "current" || authorization.state === "paused";
}

/** A trusted caller previews the exact subscription; the returned digest is the only confirmation accepted. */
export function previewResearchDigest(input: NewResearchDigest, access: ResearchDigestAccess, now = Date.now()): ResearchDigestPreview {
  const device = trustedDevice(access);
  const period = periodOf(input.period);
  const atMinute = parseDigestClock(input.at);
  const weekday = period === "weekly" ? weekdayOf(input.weekday) : null;
  const monthDay = period === "monthly" ? dayOf(input.day) : null;
  const project = projectOf(input.project);
  const language = languageOf(input.language);
  const grant = access.grant;
  assertReadableScope(grant, project);
  const permission = permissionDigest(grant);
  const grantRevision = grant.revision;
  const memoryEpoch = configuredMemoryEpoch() ?? "0";
  const nextAt = nextResearchDigestAt(now, period, atMinute, weekday, monthDay);
  const preview: ResearchDigestPreview = {
    period,
    atMinute,
    weekday,
    monthDay,
    project,
    contextTask: grant.taskId,
    language,
    owner: grant.userId,
    device,
    permission,
    grantRevision,
    memoryEpoch,
    version: RESEARCH_DIGEST_SCHEMA_VERSION,
    nextAt,
    authorization: "",
    summary: "",
  };
  preview.authorization = authorizationOf(preview);
  const cadence = period === "weekly" ? `every ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][weekday ?? 1]} at ${formatDigestClock(atMinute)}` : `monthly on day ${monthDay} at ${formatDigestClock(atMinute)}`;
  preview.summary = `${cadence}; ${project ? `project ${project}` : "personal records"}; next ${new Date(nextAt).toLocaleString()}`;
  return preview;
}

/**
 * Create one local subscription after the caller confirms the exact preview.
 *
 * This is the only writer of the subscription table. It stores the grant's permission digest,
 * revision and memory epoch beside the project and device so every later run can recheck them.
 */
export function subscribeResearchDigest(input: NewResearchDigest, access: ResearchDigestAccess, authorization: string, now = Date.now()): ResearchDigestSubscription {
  trustedDevice(access);
  if (typeof authorization !== "string" || !/^[a-f0-9]{64}$/.test(authorization.trim().toLowerCase())) {
    throw new Error("subscribe needs the authorization digest printed by preview");
  }
  const preview = previewResearchDigest(input, access, now);
  if (authorization.trim().toLowerCase() !== preview.authorization) {
    throw new Error("the authorization digest does not match this preview; preview again");
  }
  const existing = handle()
    .query("SELECT id FROM research_digest_subscription WHERE owner = ? AND device = ? AND COALESCE(project, '') = COALESCE(?, '') AND period = ? AND status <> 'revoked' LIMIT 1")
    .get(preview.owner, preview.device, preview.project, preview.period) as { id: number } | null;
  if (existing) throw new Error(`digest subscription #${existing.id} already exists for this project, device and period`);
  const at = now;
  let inserted: { lastInsertRowid: number | bigint };
  try {
    inserted = handle()
      .query(
        `INSERT INTO research_digest_subscription
          (owner, device, project, context_task, period, at_minute, weekday, month_day, language, status,
           permission, grant_revision, memory_epoch, version, authorization, next_at,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'armed', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        preview.owner,
        preview.device,
        preview.project,
        preview.contextTask,
        preview.period,
        preview.atMinute,
        preview.weekday,
        preview.monthDay,
        preview.language,
        preview.permission,
        preview.grantRevision,
        preview.memoryEpoch,
        preview.version,
        preview.authorization,
        preview.nextAt,
        at,
        at,
      );
  } catch (error) {
    // The unique index is the final arbiter. A concurrent second subscribe must see the existing row
    // instead of a raw SQLite constraint error.
    const raced = handle()
      .query("SELECT id FROM research_digest_subscription WHERE owner = ? AND device = ? AND COALESCE(project, '') = COALESCE(?, '') AND period = ? AND status <> 'revoked' LIMIT 1")
      .get(preview.owner, preview.device, preview.project, preview.period) as { id: number } | null;
    if (raced) throw new Error(`digest subscription #${raced.id} already exists for this project, device and period`);
    throw error;
  }
  const id = Number(inserted.lastInsertRowid);
  db().ledger({
    taskId: null,
    runId: null,
    action: "research-digest.subscribe",
    initiator: "person",
    device: preview.device,
    detail: { subscription: id, period: preview.period, project: preview.project, nextAt: preview.nextAt },
  });
  const row = subscriptionRow(id);
  if (!row) throw new Error("the digest subscription could not be read back");
  return rowToSubscription(row);
}

function ownedSubscription(id: number, access: ResearchDigestAccess): ResearchDigestSubscription {
  trustedDevice(access);
  const row = subscriptionRow(id);
  if (!row) throw new Error("no such digest subscription");
  const subscription = rowToSubscription(row);
  if (subscription.owner !== access.grant.userId) throw new Error("the digest subscription belongs to another owner");
  if (subscription.device !== access.actor.device) throw new Error("the digest subscription belongs to another device");
  return subscription;
}

function viewOf(subscription: ResearchDigestSubscription, access: ResearchDigestAccess, now: number): ResearchDigestSubscriptionView {
  const authorization = currentAuthorization(subscription, access);
  const latest = digestBodiesVisible(authorization) ? latestDigest(subscription.id) : null;
  return {
    subscription,
    authorization,
    due: subscription.status === "armed" && authorization.state === "current" && subscription.nextAt <= now,
    lastDigest: latest ? rowToDigest(latest) : null,
  };
}

/** View this device's subscriptions. A subscription created by another device is not listed. */
export function listResearchDigests(access: ResearchDigestAccess, now = Date.now()): ResearchDigestSubscriptionView[] {
  trustedDevice(access);
  const rows = handle()
    .query("SELECT * FROM research_digest_subscription WHERE owner = ? AND device = ? ORDER BY id")
    .all(access.grant.userId, access.actor.device) as SubscriptionRow[];
  return rows.map((row) => viewOf(rowToSubscription(row), access, now));
}

/** One subscription and its recent local digests. A stale or revoked grant sees metadata only. */
export function readResearchDigest(id: number, access: ResearchDigestAccess, limit = 6, now = Date.now()): ResearchDigestRead {
  const subscription = ownedSubscription(id, access);
  const authorization = currentAuthorization(subscription, access);
  const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(24, Math.trunc(limit))) : 6;
  return {
    subscription,
    authorization,
    digests: digestBodiesVisible(authorization) ? digestRows(subscription.id, bounded).map(rowToDigest) : [],
  };
}

export function pauseResearchDigest(id: number, access: ResearchDigestAccess, now = Date.now()): ResearchDigestSubscription {
  const subscription = ownedSubscription(id, access);
  if (subscription.status === "revoked") throw new Error("a revoked digest subscription cannot be paused");
  if (subscription.status !== "paused") {
    handle()
      .query("UPDATE research_digest_subscription SET status = 'paused', last_note = ?, updated_at = ? WHERE id = ?")
      .run("paused; resume locally to re-enable reminders", now, id);
    db().ledger({ taskId: null, runId: null, action: "research-digest.pause", initiator: "person", device: access.actor.device, detail: { subscription: id } });
  }
  const row = subscriptionRow(id);
  return rowToSubscription(row!);
}

/** Resume only when the same project, device, permission digest and revision still hold. */
export function resumeResearchDigest(id: number, access: ResearchDigestAccess, now = Date.now()): ResearchDigestSubscription {
  const subscription = ownedSubscription(id, access);
  if (subscription.status === "revoked") throw new Error("a revoked digest subscription cannot be resumed");
  if (!storedAuthorizationMatches(subscription)) throw new Error("resume refused: the stored authorization or schema version changed; create a new subscription");
  const authorization = currentAuthorization({ ...subscription, status: "armed" }, access);
  if (authorization.state !== "current") throw new Error(`resume refused: ${authorization.reason ?? "the current authorization changed"}`);
  const nextAt = nextResearchDigestAt(now, subscription.period, subscription.atMinute, subscription.weekday, subscription.monthDay);
  handle()
    .query("UPDATE research_digest_subscription SET status = 'armed', next_at = ?, updated_at = ?, last_note = NULL WHERE id = ?")
    .run(nextAt, now, id);
  db().ledger({ taskId: null, runId: null, action: "research-digest.resume", initiator: "person", device: access.actor.device, detail: { subscription: id, nextAt } });
  const row = subscriptionRow(id);
  return rowToSubscription(row!);
}

/** Terminal. The timer skips revoked rows and generation refuses before reading any record. */
export function revokeResearchDigest(id: number, access: ResearchDigestAccess, now = Date.now()): ResearchDigestSubscription {
  const subscription = ownedSubscription(id, access);
  if (subscription.status !== "revoked") {
    handle()
      .query("UPDATE research_digest_subscription SET status = 'revoked', next_at = 0, updated_at = ?, revoked_at = ?, last_note = 'revoked' WHERE id = ?")
      .run(now, now, id);
    db().ledger({ taskId: null, runId: null, action: "research-digest.revoke", initiator: "person", device: access.actor.device, detail: { subscription: id } });
  }
  const row = subscriptionRow(id);
  return rowToSubscription(row!);
}

function assertGenerationAllowed(subscription: ResearchDigestSubscription, access: ResearchDigestAccess): void {
  if (subscription.status === "revoked") throw new Error("this digest subscription was revoked");
  if (subscription.status !== "armed") throw new Error("this digest subscription is paused");
  if (!storedAuthorizationMatches(subscription)) throw new Error("the stored authorization or schema version changed; create a new subscription");
  const authorization = currentAuthorization(subscription, access);
  if (authorization.state !== "current") throw new Error(`generation refused: ${authorization.reason ?? "the current authorization changed"}`);
  assertReadableScope(access.grant, subscription.project);
}

/** The one readable scope this subscription owns, with every non-reading capability removed. */
function readOnlyDigestGrant(grant: Grant, project: string | null): Grant {
  return {
    ...grant,
    scopes: [project ? projectScope(project) : personalScope(grant.userId)],
    caps: { ...grant.caps, write: false, network: false, external: false, handoff: false },
  };
}

/** Recheck the subscription after an await; a deleted row is a refusal, not permission to use the old copy. */
function currentGenerationSubscription(subscription: ResearchDigestSubscription, access: ResearchDigestAccess): ResearchDigestSubscription {
  trustedDevice(access);
  const row = subscriptionRow(subscription.id);
  if (!row) throw new Error("generation refused: the digest subscription no longer exists");
  const current = rowToSubscription(row);
  if (current.project !== subscription.project) throw new Error("generation refused: the digest subscription's project changed");
  assertGenerationAllowed(current, access);
  return current;
}

/** A snapshot item is publishable only while every source, message and conversation behind it still is. */
function assertCollectedItemCurrent(item: SnapshotItem, grant: Grant, allowTask: (task: Task | null) => boolean): void {
  if (item.state === "withdrawn") throw new Error("generation refused: an item read for this digest was withdrawn");
  const sourceVersions = new Set<string>();
  for (const activity of item.activities) {
    if (activity.sourceId) {
      const source = db().savedSource(activity.sourceId);
      if (!source) {
        throw new Error(`generation refused: source ${activity.sourceId} read for this digest was removed or is no longer readable`);
      }
      const currentVersion = String(source.updatedAt || source.createdAt);
      if (activity.sourceVersion !== undefined && activity.sourceVersion !== currentVersion) {
        throw new Error(`generation refused: source ${activity.sourceId} read for this digest changed`);
      }
      if (activity.url && source.url && activity.url !== source.url) {
        throw new Error(`generation refused: source ${activity.sourceId} read for this digest changed`);
      }
      sourceVersions.add(currentVersion);
      if (!authorizeResearchSource(source, grant, allowTask).allowed) {
        throw new Error(`generation refused: source ${activity.sourceId} read for this digest is no longer readable`);
      }
    }
    if (activity.taskId) {
      const task = db().task(activity.taskId);
      if (!taskVisible(task, grant, allowTask)) {
        throw new Error("generation refused: a conversation read for this digest is no longer readable");
      }
    }
    if (activity.row !== undefined && activity.row !== null) {
      const row = db().threadRow(activity.row);
      if (!row) throw new Error(`generation refused: message #${activity.row} read for this digest was removed, withdrawn or no longer exists`);
      if (row.delivery !== "sent" || db().withdrawnBeforeDelivery([row]).has(row.id)) {
        throw new Error(`generation refused: message #${activity.row} read for this digest was withdrawn`);
      }
      if (activity.taskId && row.taskId !== activity.taskId) {
        throw new Error(`generation refused: message #${activity.row} read for this digest moved`);
      }
      const binding = db().articleBinding(row.id);
      if (binding && (binding.sourceId !== activity.sourceId || binding.taskId !== row.taskId)) {
        throw new Error(`generation refused: message #${activity.row} binding read for this digest changed`);
      }
      if (row.taskId) {
        const task = db().task(row.taskId);
        if (!taskVisible(task, grant, allowTask)) {
          throw new Error("generation refused: a conversation read for this digest is no longer readable");
        }
      }
    }
  }
  // The item's own version is the source version the history reader used. When that source moved,
  // publishing the old title/identity would be a stale locator even if the activity row still exists.
  if (item.version && sourceVersions.size && !sourceVersions.has(item.version)) {
    throw new Error("generation refused: an item read for this digest changed");
  }
}

/** Evidence is re-read after the await, so a reader that raced the collection cannot publish a stale row. */
function revalidateCollectedEvidence(
  evidence: readonly PersonalEvidence[],
  grant: Grant,
  allowTask: (task: Task | null) => boolean,
  query: string,
  terms: readonly string[],
): PersonalEvidence[] {
  return evidence.map((entry) => {
    const checked = verifyPersonalEvidence(entry, { grant, allowTask, text: query, terms: [...terms] });
    if (!checked.ok || !checked.current) {
      throw new Error(`generation refused: ${checked.reason ?? "the collected evidence is no longer readable"}`);
    }
    return checked.current;
  });
}

function windowOf(now: number, subscription: ResearchDigestSubscription): { start: number; end: number; days: number } {
  const start = researchDigestPeriodStart(now, subscription.period);
  const end = Math.max(start, Math.min(now, researchDigestPeriodEnd(now, subscription.period)));
  const days = Math.max(1, Math.min(31, Math.ceil((end - start) / DAY_MS) + 1));
  return { start, end, days };
}

function activityCounts(items: readonly SnapshotItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    for (const activity of item.activities) {
      const key = `${activity.actor}:${activity.kind}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return counts;
}

function uniqueStrings(values: Iterable<string | null | undefined>, limit: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const text = (value ?? "").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function inWindow(value: number | null, start: number, end: number): boolean {
  return value !== null && value >= start && value <= end;
}

/** Reader availability is a limitation of this digest, not an absence of records. */
function readingWarnings(statuses: readonly AnswerSourceStatus[], language: AnswerLanguage): string[] {
  const labels: Record<AnswerSourceStatus["source"], string> = {
    messages: language === "zh" ? "消息" : "messages",
    library: language === "zh" ? "资料库" : "the library",
    wiki: language === "zh" ? "知识页面" : "wiki pages",
    notes: language === "zh" ? "笔记" : "notes",
    graph: language === "zh" ? "知识图谱" : "the knowledge graph",
    semantic: language === "zh" ? "语义检索" : "semantic retrieval",
  };
  const warnings: string[] = [];
  for (const status of statuses) {
    if (status.status !== "partial" && status.status !== "unavailable" && status.status !== "denied") continue;
    const detail = status.detail ? `: ${status.detail}` : "";
    warnings.push(
      language === "zh"
        ? `${labels[status.source]}读取${status.status}${detail}`
        : `${labels[status.source]} read was ${status.status}${detail}`,
    );
  }
  return uniqueStrings(warnings, 8).sort();
}

/** Locators a person or a later tool can reopen; a reader's internal name is not one. */
function activityLocators(activity: SnapshotItem["activities"][number]): string[] {
  if (activity.url) return [activity.url];
  if (activity.sourceId) return [activity.sourceId];
  if (activity.row !== undefined && activity.row !== null) return [`message #${activity.row}`];
  if (activity.taskId) return [`task ${activity.taskId}`];
  return activity.evidenceId ? [activity.evidenceId] : [];
}

function factLocators(fact: PersonalInsightFact): string[] {
  return [...fact.citations];
}

function digestTitle(language: AnswerLanguage, period: ResearchDigestPeriod): string {
  if (language === "zh") return period === "weekly" ? "# 本地研究周报" : "# 本地研究月报";
  return period === "weekly" ? "# Local research digest: week" : "# Local research digest: month";
}

function dateText(value: number): string {
  // Window and due-marker dates are local calendar days; `toISOString` would print the previous
  // day for every positive UTC offset and make the stored locator disagree with the host clock.
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * Render only what the authorized view already contains: exact excerpts, record metadata, counts and
 * the insight layer's own gap/recommendation reasons. No sentence is generated by a model.
 */
function renderDigest(
  subscription: ResearchDigestSubscription,
  view: PersonalInsightView,
  items: readonly SnapshotItem[],
  window: { start: number; end: number },
  warnings: readonly string[],
): { text: string; sources: string[] } {
  const zh = subscription.language === "zh";
  const facts = view.facts.filter((fact) => inWindow(fact.at, window.start, window.end));
  const openQuestions = view.openQuestions.filter((fact) => inWindow(fact.at, window.start, window.end));
  const lines: string[] = [];
  lines.push(digestTitle(subscription.language, subscription.period));
  lines.push("");
  lines.push(`${zh ? "范围" : "Window"}: ${dateText(window.start)} → ${dateText(window.end)}`);
  lines.push(`${zh ? "项目" : "Project"}: ${subscription.project ?? (zh ? "个人记录" : "personal records")}`);
  lines.push(`${zh ? "生成" : "Generated"}: ${new Date(view.generatedAt).toISOString()}`);
  lines.push(
    zh
      ? "这是根据当前授权可读的本地记录生成的派生阅读材料，不是记忆，也不是对事实的断言。"
      : "This is a derived reading aid generated from local records the current authorization can read. It is not a memory and not an assertion of fact.",
  );
  lines.push("");

  if (facts.length) {
    lines.push(zh ? "## 本期的个人记录" : "## Personal records in this period");
    for (const fact of facts) {
      const citations = fact.citations.length ? ` — ${fact.citations.join(", ")}` : "";
      lines.push(`- [${fact.status}] ${fact.text}${citations}`);
    }
    lines.push("");
  } else {
    lines.push(zh ? "## 本期的个人记录" : "## Personal records in this period");
    lines.push(
      zh
        ? "- 没有带日期的个人记录或本人活动落在本期。这不是“没有发生任何事”的证据，只表示窗口内没有可读的个人事实。"
        : "- No personal record or user activity is dated inside this period. This is not evidence that nothing happened; it means no dated personal fact is visible in the window.",
    );
    lines.push("");
  }

  if (items.length) {
    lines.push(zh ? "## 本期触及的来源（观察到的活动）" : "## Sources touched in this period (observed activity)");
    for (const item of items.slice(0, 20)) {
      const kinds = uniqueStrings(item.activities.map((activity) => `${activity.actor}:${activity.kind}`), 6);
      const citations = uniqueStrings(item.activities.flatMap(activityLocators), 3);
      const suffix = citations.length ? ` — ${citations.join(", ")}` : "";
      lines.push(`- ${item.title} — ${kinds.join(", ") || (zh ? "记录" : "record")}${suffix}`);
    }
    if (items.length > 20) lines.push(zh ? `- … 另有 ${items.length - 20} 条` : `- … ${items.length - 20} more`);
    lines.push("");
  }

  if (openQuestions.length) {
    lines.push(zh ? "## 待解决的问题" : "## Open questions");
    for (const question of openQuestions) lines.push(`- ${question.text}`);
    lines.push("");
  }

  if (view.recommendations.length) {
    lines.push(zh ? "## 建议（不是事实）" : "## Suggestions (not facts)");
    for (const recommendation of view.recommendations) {
      const reasons = uniqueStrings(recommendation.reasons.map((reason) => reason.kind), 4);
      lines.push(`- ${recommendation.title}${reasons.length ? ` — ${reasons.join(", ")}` : ""}`);
    }
    lines.push("");
  }

  if (view.gaps.length) {
    lines.push(zh ? "## 记录缺口" : "## Record gaps");
    for (const gap of view.gaps) lines.push(`- ${gap.kind}: ${gap.detail}`);
    lines.push("");
  }

  if (warnings.length) {
    lines.push(zh ? "## 读取限制" : "## Reading limits");
    for (const warning of warnings) lines.push(`- ${warning}`);
    lines.push("");
  }

  const sources = uniqueStrings(
    [
      ...facts.flatMap(factLocators),
      ...items.flatMap((item) => [
        ...(item.identity.kind !== "title" && item.identity.verified ? [item.identity.value] : []),
        ...item.activities.flatMap(activityLocators),
      ]),
    ],
    80,
  );
  if (sources.length) {
    lines.push(zh ? "## 来源定位" : "## Source locators");
    for (const source of sources) lines.push(`- ${source}`);
    lines.push("");
  }

  lines.push("---");
  lines.push(
    zh
      ? "本地生成，未发起网络请求，也未发送外部消息。该记录与笔记、保存来源和个人证据分开存放。"
      : "Generated locally. No network request was made and no external message was sent. This record is stored apart from notes, saved sources and personal evidence.",
  );
  const text = lines.join("\n");
  return { text: text.length > RESEARCH_DIGEST_MAX_CHARS ? `${text.slice(0, RESEARCH_DIGEST_MAX_CHARS)}\n…` : text, sources };
}

/**
 * A stable fingerprint of the rendered result, not of the clock.
 *
 * The window end and generation timestamp move on every run, so they are removed first: two local
 * calls over the same records in the same calendar period are one digest even when they happen on
 * different days. The stored locators and counts are included because they are part of what the row
 * claims. An older record outside the window cannot make a duplicate by changing on its own unless
 * a rendered suggestion or gap cites it.
 */
function inputDigestOf(
  subscription: ResearchDigestSubscription,
  periodStart: number,
  rendered: { text: string; sources: readonly string[] },
  counts: ResearchDigestCounts,
  evidenceIds: readonly string[],
  itemKeys: readonly string[],
  items: readonly SnapshotItem[],
  evidence: readonly PersonalEvidence[],
): string {
  const stableText = rendered.text
    .split("\n")
    .filter((line) => !/^(?:Generated|生成):/u.test(line) && !/^(?:Window|范围):/u.test(line))
    .join("\n");
  const citedEvidence = new Set(evidenceIds);
  return digestText({
    domain: "vicbot.research-digest.input",
    version: RESEARCH_DIGEST_SCHEMA_VERSION,
    subscription: subscription.id,
    period: subscription.period,
    periodStart,
    project: subscription.project,
    language: subscription.language,
    permission: subscription.permission,
    grantRevision: subscription.grantRevision,
    memoryEpoch: subscription.memoryEpoch,
    text: stableText,
    counts,
    evidenceIds: [...evidenceIds],
    itemKeys: [...itemKeys],
    items: items.map((item) => [
      item.key,
      item.version,
      item.activities.map((activity) => [activity.evidenceId, activity.actor, activity.kind, activity.at, activity.sourceVersion ?? "", activity.row ?? null]),
    ]),
    // Only evidence that the rendered facts, questions, recommendations or gaps cite can make a
    // new digest by changing. An old record outside this period is not part of this report.
    evidence: evidence
      .filter((entry) => citedEvidence.has(entry.id))
      .map((entry) => [entry.id, entry.version ?? "", entry.at ?? 0, entry.text.slice(0, 400)]),
    sources: [...rendered.sources],
  });
}

/**
 * Generate one local digest on demand.
 *
 * The current grant is rechecked before the read and again before the write. The read is narrowed to
 * this subscription's scope, so a project digest cannot see personal records even when the grant
 * itself also holds the personal scope. An identical input for the same calendar period returns the
 * existing row and writes nothing.
 */
export async function generateResearchDigest(id: number, access: ResearchDigestAccess, now = Date.now()): Promise<ResearchDigestGeneration> {
  const subscription = ownedSubscription(id, access);
  assertGenerationAllowed(subscription, access);
  const window = windowOf(now, subscription);
  const project = subscription.project;
  const narrowed = readOnlyDigestGrant(access.grant, project);
  const history = collectPersonalHistory("", narrowed, { now, allowTask: access.allowTask, language: subscription.language, limit: MAX_ITEMS }, { include: [] });
  const collectedItems = history.allItems
    .filter((item) => item.activities.some((activity) => inWindow(activity.at, window.start, window.end)))
    .slice(0, MAX_ITEMS);
  const items = collectedItems
    .map((item) => {
      const activities = item.activities.filter((activity) => inWindow(activity.at, window.start, window.end));
      return activities.length ? { ...item, activities } : null;
    })
    .filter((item): item is SnapshotItem => item !== null);
  const query = [project ?? "", ...items.map((item) => item.title)].join(" ").slice(0, 2000);
  const terms = uniqueStrings(
    textTerms([project ?? "", ...items.flatMap((item) => [item.title, ...item.aliases])].join("\n")),
    MAX_TERMS,
  );
  const warnings = readingWarnings(history.sourceStatus, subscription.language);
  let evidence: PersonalEvidence[] = [];
  if (terms.length) {
    try {
      evidence = (await collectPersonalEvidence(
        { text: query, grant: narrowed, allowTask: access.allowTask, terms, limit: MAX_EVIDENCE },
        { now },
      )).slice(0, MAX_EVIDENCE);
    } catch {
      warnings.push(
        subscription.language === "zh"
          ? "个人笔记与知识证据读取失败；本次摘要只覆盖阅读历史。"
          : "The personal note and knowledge readers failed; this digest covers reading history only.",
      );
    }
  }
  // The readers above awaited. Re-open the subscription and every row behind the collected view
  // before anything is rendered or written: a deleted subscription, a changed grant, a cancelled
  // conversation, a changed source or a withdrawn message must not be published under the old copy.
  const current = currentGenerationSubscription(subscription, access);
  const currentWindow = windowOf(now, current);
  const currentGrant = readOnlyDigestGrant(access.grant, current.project);
  const currentCollected = collectedItems.map((item) => {
    assertCollectedItemCurrent(item, currentGrant, access.allowTask);
    return item;
  });
  const currentItems = currentCollected
    .map((item) => {
      const activities = item.activities.filter((activity) => inWindow(activity.at, currentWindow.start, currentWindow.end));
      return activities.length ? { ...item, activities } : null;
    })
    .filter((item): item is SnapshotItem => item !== null);
  const currentEvidence = revalidateCollectedEvidence(evidence, currentGrant, access.allowTask, query, terms);
  const insight = buildPersonalInsights({
    mode: "recap",
    language: current.language,
    now,
    window: { from: currentWindow.start, to: currentWindow.end },
    evidence: currentEvidence,
    items: currentItems,
    limits: { windowDays: currentWindow.days, facts: 24, contradictions: 8, evidence: 20, items: 6, gaps: 12, briefChars: 6000 },
  });
  const periodFacts = insight.facts.filter((fact) => inWindow(fact.at, currentWindow.start, currentWindow.end));
  const periodQuestions = insight.openQuestions.filter((fact) => inWindow(fact.at, currentWindow.start, currentWindow.end));
  const periodContradicted = insight.contradicted.filter((fact) => inWindow(fact.at, currentWindow.start, currentWindow.end));
  const periodCorrections = insight.corrections.filter((fact) => inWindow(fact.at, currentWindow.start, currentWindow.end));
  const periodEvidenceIds = uniqueStrings(
    [
      ...periodFacts.flatMap((fact) => fact.evidenceIds),
      ...periodQuestions.flatMap((fact) => fact.evidenceIds),
      ...insight.recommendations.flatMap((recommendation) => recommendation.evidenceIds),
      ...insight.gaps.flatMap((gap) => gap.evidenceIds),
    ],
    MAX_EVIDENCE,
  );
  const itemKeys = uniqueStrings(currentItems.map((item) => item.key), MAX_ITEMS);
  const status: Record<string, number> = {};
  const category: Record<string, number> = {};
  for (const fact of periodFacts) {
    status[fact.status] = (status[fact.status] ?? 0) + 1;
    category[fact.category] = (category[fact.category] ?? 0) + 1;
  }
  const counts: ResearchDigestCounts = {
    facts: periodFacts.length,
    contradicted: periodContradicted.length,
    corrections: periodCorrections.length,
    evidence: periodEvidenceIds.length,
    items: currentItems.length,
    recommendations: insight.counts.recommendations,
    gaps: insight.gaps.length,
    status,
    category,
    activities: activityCounts(currentItems),
  };
  const rendered = renderDigest(current, insight, currentItems, currentWindow, warnings);
  const inputDigest = inputDigestOf(current, currentWindow.start, rendered, counts, periodEvidenceIds, itemKeys, currentItems, currentEvidence);
  const existing = digestRowFor(current.id, currentWindow.start, inputDigest);
  if (existing) return { subscription: current, digest: rowToDigest(existing), deduped: true };

  let digestId: number;
  try {
    const result = handle()
      .query(
        `INSERT INTO research_digest
          (subscription_id, period, period_start, period_end, generated_at, input_digest, permission,
           grant_revision, memory_epoch, language, basis, text, counts, sources, evidence_ids,
           item_keys, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'derived', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        current.id,
        current.period,
        currentWindow.start,
        currentWindow.end,
        now,
        inputDigest,
        current.permission,
        current.grantRevision,
        current.memoryEpoch,
        current.language,
        rendered.text,
        JSON.stringify(counts),
        JSON.stringify(rendered.sources),
        JSON.stringify(periodEvidenceIds),
        JSON.stringify(itemKeys),
        now,
      );
    digestId = Number(result.lastInsertRowid);
  } catch (error) {
    // Two local callers can pass the pre-insert lookup together. The unique index still permits one
    // row; the loser returns that row as a dedupe instead of surfacing a SQLite constraint error.
    const raced = digestRowFor(current.id, currentWindow.start, inputDigest);
    if (raced) {
      const latestRow = subscriptionRow(current.id);
      return {
        subscription: latestRow ? rowToSubscription(latestRow) : current,
        digest: rowToDigest(raced),
        deduped: true,
      };
    }
    throw error;
  }
  handle()
    .query("UPDATE research_digest_subscription SET last_run_at = ?, last_digest_id = ?, last_note = ?, updated_at = ? WHERE id = ?")
    .run(now, digestId, `digest #${digestId} generated locally`, now, current.id);
  db().ledger({
    taskId: null,
    runId: null,
    action: "research-digest.generate",
    initiator: "person",
    device: access.actor.device,
    detail: { subscription: current.id, digest: digestId, period: current.period, periodStart: currentWindow.start },
  });
  const row = (handle().query("SELECT * FROM research_digest WHERE id = ?").get(digestId) as DigestRow | null) ?? null;
  if (!row) throw new Error("the digest could not be read back");
  const updated = subscriptionRow(current.id);
  if (!updated) throw new Error("the digest subscription could not be read back");
  return { subscription: rowToSubscription(updated), digest: rowToDigest(row), deduped: false };
}

/**
 * A local reminder only.
 *
 * The timer runs on the daemon's existing tick. It claims the next occurrence, verifies the stored
 * authorization and schema version, and records at most one due marker per calendar period. It does
 * not read personal records, create a task, fetch a page or send a message; generation needs a
 * caller with a current grant. `watchTick` in `src/watch.ts` calls this function.
 */
export function researchDigestTick(now = Date.now()): number {
  let fired = 0;
  const store = db().db;
  const present = store.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'research_digest_subscription'").get();
  if (!present) return 0;
  let rows: SubscriptionRow[];
  try {
    rows = store
      .query("SELECT * FROM research_digest_subscription WHERE status = 'armed' AND next_at <= ? ORDER BY next_at, id")
      .all(now) as SubscriptionRow[];
  } catch (error) {
    console.error("research digest tick:", error);
    return 0;
  }
  for (const row of rows) {
    const subscription = rowToSubscription(row);
    const nextAt = nextResearchDigestAt(now, subscription.period, subscription.atMinute, subscription.weekday, subscription.monthDay);
    const claimed = handle()
      .query("UPDATE research_digest_subscription SET next_at = ?, updated_at = ? WHERE id = ? AND status = 'armed' AND next_at = ?")
      .run(nextAt, now, subscription.id, subscription.nextAt);
    if (claimed.changes === 0) continue;
    fired += 1;
    // Re-read after the claim. A pause, revoke or second claim that landed between the SELECT and
    // the UPDATE must not leave a due marker behind for a subscription that is no longer armed.
    const latestRow = subscriptionRow(subscription.id);
    if (!latestRow) continue;
    const latest = rowToSubscription(latestRow);
    if (latest.status !== "armed" || latest.nextAt !== nextAt) continue;
    if (!storedAuthorizationMatches(latest)) {
      handle()
        .query("UPDATE research_digest_subscription SET status = 'paused', last_note = ?, updated_at = ? WHERE id = ?")
        .run("paused: stored authorization or schema version changed", now, latest.id);
      db().ledger({ taskId: null, runId: null, action: "research-digest.stale", initiator: "daemon", device: null, detail: { subscription: latest.id } });
      continue;
    }
    // The timer has no caller grant, but it can still notice that the conversation the subscription
    // was created from no longer exists or no longer names the same project. Pausing here prevents a
    // due reminder for a digest that can no longer be generated.
    if (latest.contextTask) {
      const context = db().task(latest.contextTask);
      const contextChanged = !context || context.status === "cancelled" || context.meta.mergedInto ||
        (!!latest.project && (context.meta.project ?? "").trim() !== latest.project);
      if (contextChanged) {
        handle()
          .query("UPDATE research_digest_subscription SET status = 'paused', last_note = ?, updated_at = ? WHERE id = ?")
          .run("paused: context conversation is no longer readable", now, latest.id);
        db().ledger({ taskId: null, runId: null, action: "research-digest.stale", initiator: "daemon", device: null, detail: { subscription: latest.id, contextTask: latest.contextTask } });
        continue;
      }
    }
    const periodStart = researchDigestPeriodStart(subscription.nextAt, latest.period);
    const duePeriod = `${latest.period}:${periodStart}`;
    const existing = handle()
      .query("SELECT 1 FROM research_digest WHERE subscription_id = ? AND period_start = ? LIMIT 1")
      .get(latest.id, periodStart);
    if (existing || latest.lastDuePeriod === duePeriod) continue;
    const note = `digest due for ${dateText(periodStart)}; run \`vic digest generate ${latest.id}\` locally`;
    handle()
      .query("UPDATE research_digest_subscription SET last_due_period = ?, last_due_at = ?, last_note = ?, updated_at = ? WHERE id = ?")
      .run(duePeriod, now, note, now, latest.id);
    db().ledger({ taskId: null, runId: null, action: "research-digest.due", initiator: "daemon", device: null, detail: { subscription: latest.id, periodStart } });
  }
  return fired;
}

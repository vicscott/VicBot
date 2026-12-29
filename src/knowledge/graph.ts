import { createHash, randomBytes } from "node:crypto";
import { db } from "../store";
import { articleMessage } from "./article-index";
import { personalScope, projectScope } from "../recent-topic";
import { ownerId } from "../recent-topic";
import { talkAllowsRoot } from '../context/talk-history';
import type { Grant } from "../context/scope";
import { matchesSelectedProject, noteScope } from './note-scope';
import { longNotes } from "../wake/memory";
import { ensureWikiSchema, pageById, readablePages, reviewedReportState, revisionOrigin, retirePageEvidence } from "../wiki";
import { sourceVisibleByGrant } from './source-service';

/**
 * The local knowledge graph behind KAG.
 *
 * It is a derived index, like `kg.ts`, but with the governance fields the concept table never had:
 * a lifecycle status separate from verification and from access, a version on every object, and an
 * evidence row for every supported claim. The old `kg_node`/`kg_mention` rows are imported as
 * legacy-managed objects, so existing concept lists and the graph answer from the same vocabulary
 * instead of becoming two competing indexes.
 *
 * Two rules decide what a query may return.
 *
 * 1. Access is checked before scoring and again at every hop. A node that this grant may not read is
 *    not named, counted, put in a path or used to reach anything downstream. Unknown scope, expired
 *    permission, missing evidence and an unrecognised status all refuse.
 * 2. The lifecycle status is not a ranking hint. `disabled`, `revoked`, `deleted`, `invalid` and
 *    `pending_review` are outside ordinary recall; only a history request may see `superseded`, and
 *    it must say so.
 *
 * Every mutation writes a revision and bumps `memoryEpoch()`. The epoch is deliberately global: the
 * first version invalidates a session conservatively rather than trying to know precisely which
 * cached answer read which object. Precise dependency invalidation still happens here, through
 * `derivedFrom` and evidence sources.
 */

export type KnowledgeStatus = "active" | "disabled" | "superseded" | "revoked" | "deleted" | "invalid" | "pending_review";
export type KnowledgeVerification = "proposed" | "confirmed" | "inferred" | "disputed" | "rejected";
export type KnowledgeSensitivity = "normal" | "sensitive";
export type KnowledgeVisibility = "private" | "project" | "global";

/** Why a claim or event exists, independent of who may read it or whether it is true. */
export type KnowledgeClaimRole =
  | "decision"
  | "correction"
  | "activity"
  | "source_viewpoint"
  | "plan"
  | "question"
  | "observation";

/** Who the statement belongs to. A paper's view is not a user decision. */
export type KnowledgeAttribution = "user" | "host" | "source" | "plugin" | "model" | "inferred";

export type KnowledgeQualifier = string | number | boolean | null;

/**
 * The structured body of a Claim or Event. `label` is the sentence a reader sees; these fields keep
 * the parts a query and an audit need: who said it, what it is, when it holds, and under what limits.
 */
export interface KnowledgeStatement {
  subject: string;
  predicate: string;
  object?: string;
  role: KnowledgeClaimRole;
  attribution: KnowledgeAttribution;
  qualifiers: Record<string, KnowledgeQualifier>;
  occurredAt: number | null;
}

/** The relations the architecture names first. Unknown relation labels are kept, but score lower. */
export const KNOWLEDGE_RELATIONS = [
  "cites", "recorded-from", "corrects", "uses", "contains", "produces", "supports", "contradicts",
  "based-on", "supersedes", "prefers", "participates-in", "summarizes", "evidenced-by",
] as const;

export type KnowledgeRelation = (typeof KNOWLEDGE_RELATIONS)[number] | string;

export interface KnowledgeSourceRef {
  kind: "message" | "task" | "note" | "source" | "wiki" | "concept" | "external";
  id: string;
  version?: string;
}

export interface KnowledgeAccess {
  ownerId?: string;
  scope: string;
  visibility?: KnowledgeVisibility;
  permissionVersion?: number;
  sensitivity?: KnowledgeSensitivity;
  expiresAt?: number | null;
}

export interface KnowledgeNode {
  id: string;
  label: string;
  norm: string;
  kind: string;
  aliases: string[];
  status: KnowledgeStatus;
  verification: KnowledgeVerification;
  ownerId: string;
  scope: string;
  visibility: KnowledgeVisibility;
  permissionVersion: number;
  sensitivity: KnowledgeSensitivity;
  expiresAt: number | null;
  version: number;
  createdAt: number;
  updatedAt: number;
  validFrom: number | null;
  validTo: number | null;
  supersedes: string | null;
  corrects: string | null;
  derivedFrom: string[];
  sourceRefs: KnowledgeSourceRef[];
  /** Present on `kind: "claim"` and `kind: "event"` nodes. */
  statement: KnowledgeStatement | null;
  /** True while this object is a mirror of a `kg_node` row; a graph edit clears the flag. */
  legacyManaged: boolean;
}

export interface KnowledgeEdge {
  id: string;
  fromId: string;
  toId: string;
  relation: KnowledgeRelation;
  status: KnowledgeStatus;
  verification: KnowledgeVerification;
  ownerId: string;
  scope: string;
  visibility: KnowledgeVisibility;
  permissionVersion: number;
  sensitivity: KnowledgeSensitivity;
  expiresAt: number | null;
  version: number;
  createdAt: number;
  updatedAt: number;
  validFrom: number | null;
  validTo: number | null;
  supersedes: string | null;
  corrects: string | null;
  derivedFrom: string[];
  sourceRefs: KnowledgeSourceRef[];
}

export interface KnowledgeEvidence {
  id: string;
  nodeId: string | null;
  edgeId: string | null;
  sourceKind: KnowledgeSourceRef["kind"];
  sourceId: string;
  sourceVersion: string;
  locator: Record<string, unknown>;
  status: "active" | "invalid";
  legacy: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeActor {
  device: string;
  scope: "full" | "notify";
}

export interface KnowledgeWriteOptions {
  expectedVersion?: number;
  actor?: KnowledgeActor;
  now?: number;
}

export interface KnowledgeNodeInput {
  id?: string;
  label: string;
  kind?: string;
  aliases?: string[];
  access: KnowledgeAccess;
  status?: KnowledgeStatus;
  verification?: KnowledgeVerification;
  validFrom?: number | null;
  validTo?: number | null;
  supersedes?: string | null;
  corrects?: string | null;
  derivedFrom?: string[];
  sourceRefs?: KnowledgeSourceRef[];
  statement?: KnowledgeStatement | null;
}

export interface KnowledgeEdgeInput {
  id?: string;
  fromId: string;
  toId: string;
  relation: KnowledgeRelation;
  access: KnowledgeAccess;
  status?: KnowledgeStatus;
  verification?: KnowledgeVerification;
  validFrom?: number | null;
  validTo?: number | null;
  supersedes?: string | null;
  corrects?: string | null;
  derivedFrom?: string[];
  sourceRefs?: KnowledgeSourceRef[];
}

export interface KnowledgeEvidenceInput {
  nodeId?: string;
  edgeId?: string;
  sourceKind: KnowledgeSourceRef["kind"];
  sourceId: string;
  sourceVersion?: string;
  locator?: Record<string, unknown>;
  status?: "active" | "invalid";
}

export interface KnowledgeClaimInput extends Omit<KnowledgeNodeInput, "kind" | "statement"> {
  statement: Omit<KnowledgeStatement, "occurredAt" | "qualifiers"> & {
    qualifiers?: Record<string, KnowledgeQualifier>;
    occurredAt?: number | null;
  };
}

export interface KnowledgeEventInput extends Omit<KnowledgeNodeInput, "kind" | "statement"> {
  statement: Omit<KnowledgeStatement, "role" | "occurredAt" | "qualifiers"> & {
    role?: "activity" | "observation";
    qualifiers?: Record<string, KnowledgeQualifier>;
    occurredAt: number;
  };
}

export interface KnowledgeMergeInput {
  sourceId: string;
  targetId: string;
  /** A merge changes identity; callers must say so explicitly. */
  confirm: true;
  reason?: string;
  actor?: KnowledgeActor;
  now?: number;
}

export interface KnowledgeMergeRecord {
  id: string;
  sourceId: string;
  targetId: string;
  scope: string;
  ownerId: string;
  aliases: string[];
  status: "active" | "split";
  reason: string;
  actor: string;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeAliasInput {
  alias: string;
  actor?: KnowledgeActor;
  expectedVersion?: number;
  now?: number;
}

export interface KnowledgePathStep {
  fromId: string;
  toId: string;
  relation: KnowledgeRelation;
  direction: "out" | "in";
}

export interface KnowledgePath {
  node: KnowledgeNode;
  score: number;
  hops: number;
  why: string[];
  relations: KnowledgePathStep[];
}

export interface KnowledgeQueryInput {
  query: string;
  grant: Grant;
  terms?: string[];
  intent?: string;
  limit?: number;
  hops?: 1 | 2;
  candidates?: number;
  now?: number;
  /** Include the matched anchor objects as well as the neighbours. Retrieval itself wants only hops. */
  includeStarts?: boolean;
}

export interface KnowledgeQueryResult {
  available: boolean;
  starts: KnowledgePath[];
  paths: KnowledgePath[];
  incomplete: boolean;
  epoch: number;
}

export interface KnowledgeInvalidationInput {
  sourceKind: KnowledgeSourceRef["kind"];
  sourceId: string;
  /** A note migrated into a Wiki page still cites the note's task; that page is stale too. */
  relatedSources?: KnowledgeSourceRef[];
  reason?: string;
}

export interface KnowledgeInvalidationResult {
  evidence: number;
  nodes: number;
  edges: number;
  wikiPages: number;
  epoch: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kag_node (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  norm TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'entity',
  aliases TEXT NOT NULL DEFAULT '[]',
  statement TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  verification TEXT NOT NULL DEFAULT 'proposed',
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  permission_version INTEGER NOT NULL DEFAULT 1,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  expires_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  supersedes TEXT,
  corrects TEXT,
  derived_from TEXT NOT NULL DEFAULT '[]',
  source_refs TEXT NOT NULL DEFAULT '[]',
  legacy_managed INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS kag_node_scope_norm ON kag_node(scope, norm);
CREATE INDEX IF NOT EXISTS kag_node_status ON kag_node(status);
CREATE TABLE IF NOT EXISTS kag_edge (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  verification TEXT NOT NULL DEFAULT 'proposed',
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  permission_version INTEGER NOT NULL DEFAULT 1,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  expires_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  supersedes TEXT,
  corrects TEXT,
  derived_from TEXT NOT NULL DEFAULT '[]',
  source_refs TEXT NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX IF NOT EXISTS kag_edge_unique ON kag_edge(from_id, to_id, relation);
CREATE INDEX IF NOT EXISTS kag_edge_from ON kag_edge(from_id);
CREATE INDEX IF NOT EXISTS kag_edge_to ON kag_edge(to_id);
CREATE TABLE IF NOT EXISTS kag_evidence (
  id TEXT PRIMARY KEY,
  node_id TEXT,
  edge_id TEXT,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_version TEXT NOT NULL DEFAULT '',
  locator TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  legacy INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kag_evidence_node ON kag_evidence(node_id);
CREATE INDEX IF NOT EXISTS kag_evidence_edge ON kag_evidence(edge_id);
CREATE INDEX IF NOT EXISTS kag_evidence_source ON kag_evidence(source_kind, source_id);
CREATE TABLE IF NOT EXISTS kag_revision (
  id TEXT PRIMARY KEY,
  object_kind TEXT NOT NULL,
  object_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  before TEXT,
  after TEXT
);
CREATE INDEX IF NOT EXISTS kag_revision_object ON kag_revision(object_kind, object_id, version);
CREATE TABLE IF NOT EXISTS kag_merge (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  snapshot TEXT NOT NULL DEFAULT '{}',
  edges TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kag_merge_target ON kag_merge(target_id, status);
CREATE INDEX IF NOT EXISTS kag_merge_source ON kag_merge(source_id, status);
CREATE TABLE IF NOT EXISTS kag_ingest (
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_version TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'indexed',
  detail TEXT NOT NULL DEFAULT '{}',
  indexed_at INTEGER NOT NULL,
  PRIMARY KEY(source_kind, source_id)
);
CREATE TABLE IF NOT EXISTS kag_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

let ensured: unknown = null;
let unsupported: string | null = null;

function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    // Older stores already have `kag_node`; CREATE TABLE IF NOT EXISTS cannot add the column.
    const columns = new Set((h.query("PRAGMA table_info(kag_node)").all() as { name: string }[]).map((column) => column.name));
    if (!columns.has("statement")) h.exec("ALTER TABLE kag_node ADD COLUMN statement TEXT NOT NULL DEFAULT '{}'");
    ensured = h;
    unsupported = null;
  }
  return h;
}

/** True when graph tables are available in the current store. */
export function knowledgeGraphAvailable(): boolean {
  try {
    handle();
    return unsupported === null;
  } catch (error) {
    unsupported = error instanceof Error ? error.message : String(error);
    return false;
  }
}

function meta(key: string): string | null {
  const row = handle().query("SELECT value FROM kag_meta WHERE key = ?").get(key) as { value?: string } | null;
  return row?.value ?? null;
}

function setMeta(key: string, value: string): void {
  handle().query("INSERT INTO kag_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/**
 * The number a session compares before trusting a cached answer.
 *
 * Bumped on every edit, status change, evidence invalidation and permanent deletion. A read never
 * changes it, so a caller may poll it cheaply.
 */
export function memoryEpoch(): number {
  try {
    const value = Number(meta("epoch") ?? "1");
    return Number.isFinite(value) && value > 0 ? value : 1;
  } catch {
    return 0;
  }
}

let epochHold = 0;

/**
 * Indexing a new source is not an edit to old knowledge. Wrapping it in this hold keeps a task's own
 * ingestion from invalidating the session that is writing it; explicit edits and revocations still
 * bump the epoch through their own calls outside the hold.
 */
export function withoutKnowledgeEpoch<T>(work: () => T): T {
  epochHold += 1;
  try {
    return work();
  } finally {
    epochHold -= 1;
  }
}

function bumpEpoch(reason: string): number {
  if (epochHold > 0) return memoryEpoch();
  const next = memoryEpoch() + 1;
  setMeta("epoch", String(next));
  setMeta("epoch_at", String(Date.now()));
  setMeta("epoch_reason", reason.slice(0, 120));
  return next;
}

/** A mutation that is not a knowledge object (a memory correction, an external revocation). */
export function touchKnowledgeEpoch(reason: string): number {
  return bumpEpoch(reason);
}

function safeJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw) as T;
    return (value ?? fallback) as T;
  } catch {
    return fallback;
  }
}

import { forgottenInScope } from "../governance/tombstones";

export function forgottenEntity(label: string, scope: string): boolean {
  return forgottenInScope(normalizeLabel(cleanLabel(label)), scope);
}

export function relationFingerprint(fromId: string, relation: string, toId: string): string {
  return JSON.stringify([fromId, relation, toId]);
}

export function forgottenRelation(scope: string, fromId: string, relation: string, toId: string): boolean {
  return forgottenInScope(relationFingerprint(fromId, relation, toId), scope);
}

function normalizeLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/[_\-]+/g, " ")
    .replace(/[^\p{L}\p{N} ]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().slice(0, 160);
}

function cleanRelations(value: unknown): KnowledgeSourceRef[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(["message", "task", "note", "source", "wiki", "concept", "external"]);
  const out: KnowledgeSourceRef[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const ref = entry as Partial<KnowledgeSourceRef>;
    if (typeof ref.kind !== "string" || !allowed.has(ref.kind)) continue;
    if (typeof ref.id !== "string" || !ref.id.trim()) continue;
    out.push({ kind: ref.kind as KnowledgeSourceRef["kind"], id: ref.id.trim().slice(0, 200), ...(typeof ref.version === "string" ? { version: ref.version.slice(0, 80) } : {}) });
  }
  return out.slice(0, 32);
}

const CLAIM_ROLES = new Set<KnowledgeClaimRole>(["decision", "correction", "activity", "source_viewpoint", "plan", "question", "observation"]);
const ATTRIBUTIONS = new Set<KnowledgeAttribution>(["user", "host", "source", "plugin", "model", "inferred"]);

/** Only scalar qualifiers survive; an unbounded nested object would be a hidden content store. */
function cleanQualifiers(value: unknown): Record<string, KnowledgeQualifier> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, KnowledgeQualifier> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(key)) continue;
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") out[key] = typeof entry === "string" ? entry.slice(0, 160) : entry;
    else if (typeof entry === "number" && Number.isFinite(entry)) out[key] = entry;
    if (Object.keys(out).length >= 24) break;
  }
  return out;
}

function cleanStatement(value: unknown): KnowledgeStatement | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Partial<KnowledgeStatement>;
  const subject = typeof raw.subject === "string" ? cleanLabel(raw.subject) : "";
  const predicate = typeof raw.predicate === "string" ? cleanLabel(raw.predicate) : "";
  const object = typeof raw.object === "string" ? cleanLabel(raw.object) : "";
  const role = CLAIM_ROLES.has(raw.role as KnowledgeClaimRole) ? raw.role as KnowledgeClaimRole : null;
  const attribution = ATTRIBUTIONS.has(raw.attribution as KnowledgeAttribution) ? raw.attribution as KnowledgeAttribution : null;
  if (!subject || !predicate || !role || !attribution) return null;
  return {
    subject,
    predicate,
    ...(object ? { object } : {}),
    role,
    attribution,
    qualifiers: cleanQualifiers(raw.qualifiers),
    occurredAt: typeof raw.occurredAt === "number" && Number.isFinite(raw.occurredAt) ? raw.occurredAt : null,
  };
}

function cleanIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((entry): entry is string => typeof entry === "string" && !!entry.trim()).map((entry) => entry.trim()))].slice(0, 32) : [];
}

interface NodeRow {
  id: string;
  label: string;
  norm: string;
  kind: string;
  aliases: string;
  statement: string;
  status: string;
  verification: string;
  owner_id: string;
  scope: string;
  visibility: string;
  permission_version: number;
  sensitivity: string;
  expires_at: number | null;
  version: number;
  created_at: number;
  updated_at: number;
  valid_from: number | null;
  valid_to: number | null;
  supersedes: string | null;
  corrects: string | null;
  derived_from: string;
  source_refs: string;
  legacy_managed: number;
}

interface EdgeRow {
  id: string;
  from_id: string;
  to_id: string;
  relation: string;
  status: string;
  verification: string;
  owner_id: string;
  scope: string;
  visibility: string;
  permission_version: number;
  sensitivity: string;
  expires_at: number | null;
  version: number;
  created_at: number;
  updated_at: number;
  valid_from: number | null;
  valid_to: number | null;
  supersedes: string | null;
  corrects: string | null;
  derived_from: string;
  source_refs: string;
}

interface EvidenceRow {
  id: string;
  node_id: string | null;
  edge_id: string | null;
  source_kind: string;
  source_id: string;
  source_version: string;
  locator: string;
  status: string;
  legacy: number;
  created_at: number;
  updated_at: number;
}

function toNode(row: NodeRow): KnowledgeNode {
  return {
    id: row.id,
    label: row.label,
    norm: row.norm,
    kind: row.kind,
    aliases: safeJson<string[]>(row.aliases, []),
    statement: cleanStatement(safeJson<KnowledgeStatement | null>(row.statement, null)),
    status: row.status as KnowledgeStatus,
    verification: row.verification as KnowledgeVerification,
    ownerId: row.owner_id,
    scope: row.scope,
    visibility: row.visibility as KnowledgeVisibility,
    permissionVersion: row.permission_version,
    sensitivity: row.sensitivity as KnowledgeSensitivity,
    expiresAt: row.expires_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    supersedes: row.supersedes,
    corrects: row.corrects,
    derivedFrom: safeJson<string[]>(row.derived_from, []),
    sourceRefs: cleanRelations(safeJson<KnowledgeSourceRef[]>(row.source_refs, [])),
    legacyManaged: row.legacy_managed === 1,
  };
}

function toEdge(row: EdgeRow): KnowledgeEdge {
  return {
    id: row.id,
    fromId: row.from_id,
    toId: row.to_id,
    relation: row.relation,
    status: row.status as KnowledgeStatus,
    verification: row.verification as KnowledgeVerification,
    ownerId: row.owner_id,
    scope: row.scope,
    visibility: row.visibility as KnowledgeVisibility,
    permissionVersion: row.permission_version,
    sensitivity: row.sensitivity as KnowledgeSensitivity,
    expiresAt: row.expires_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    supersedes: row.supersedes,
    corrects: row.corrects,
    derivedFrom: safeJson<string[]>(row.derived_from, []),
    sourceRefs: cleanRelations(safeJson<KnowledgeSourceRef[]>(row.source_refs, [])),
  };
}

function toEvidence(row: EvidenceRow): KnowledgeEvidence {
  return {
    id: row.id,
    nodeId: row.node_id,
    edgeId: row.edge_id,
    sourceKind: row.source_kind as KnowledgeSourceRef["kind"],
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    locator: safeJson<Record<string, unknown>>(row.locator, {}),
    status: row.status === "active" ? "active" : "invalid",
    legacy: row.legacy === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function nodeById(id: string): KnowledgeNode | null {
  const row = handle().query("SELECT * FROM kag_node WHERE id = ?").get(id) as NodeRow | null;
  return row ? toNode(row) : null;
}

function edgeById(id: string): KnowledgeEdge | null {
  const row = handle().query("SELECT * FROM kag_edge WHERE id = ?").get(id) as EdgeRow | null;
  return row ? toEdge(row) : null;
}

function nodeByScopeNorm(scope: string, norm: string): KnowledgeNode | null {
  const row = handle().query("SELECT * FROM kag_node WHERE scope = ? AND norm = ?").get(scope, norm) as NodeRow | null;
  return row ? toNode(row) : null;
}

function accessOf(input: KnowledgeAccess): Required<Omit<KnowledgeAccess, "expiresAt">> & { expiresAt: number | null } {
  const scope = input.scope.trim();
  if (!scope) throw new Error("a knowledge object needs a scope");
  return {
    ownerId: input.ownerId?.trim() || ownerId(),
    scope,
    visibility: input.visibility ?? "private",
    permissionVersion: Math.max(1, Math.trunc(input.permissionVersion ?? 1)),
    sensitivity: input.sensitivity ?? "normal",
    expiresAt: typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) ? input.expiresAt : null,
  };
}

function writeRevision(
  kind: "node" | "edge",
  id: string,
  version: number,
  action: string,
  actor: KnowledgeActor | undefined,
  now: number,
  before: unknown,
  after: unknown,
): void {
  handle()
    .query("INSERT INTO kag_revision (id, object_kind, object_id, version, action, actor, at, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      `kr_${randomBytes(8).toString("hex")}`,
      kind,
      id,
      version,
      action,
      actor?.device ?? "system",
      now,
      before === undefined || before === null ? null : JSON.stringify(before).slice(0, 20_000),
      after === undefined || after === null ? null : JSON.stringify(after).slice(0, 20_000),
    );
}

function versionConflict(kind: string, id: string, expected: number, found: number): Error {
  return new Error(`the ${kind} ${id} changed (expected v${expected}, found v${found}); re-read before writing`);
}

/** The objects this source supports. Used when a note, message or page is corrected or withdrawn. */
function sourceToken(kind: KnowledgeSourceRef["kind"], id: string): string {
  return `${kind}:${id}`;
}

function bareId(kind: KnowledgeSourceRef["kind"], id: string): string {
  const value = id.trim();
  const prefix = kind === "message" ? ["message:", "thread:"] : [`${kind}:`];
  for (const entry of prefix) if (value.startsWith(entry)) return value.slice(entry.length);
  return value;
}

function taskScopes(taskId: string, grant: Grant): string[] {
  const task = db().task(taskId);
  if (!task || task.status === "cancelled" || task.meta.mergedInto) return [];
  const root = task.rootId && task.rootId !== task.id ? task.rootId : task.id;
  if (!talkAllowsRoot(grant,root)) return [];
  const scopes = [`conv:${root}`];
  const project = (db().task(root)?.meta.project ?? "").trim();
  if (project) scopes.push(projectScope(project));
  return scopes;
}

/** Whether an evidence source itself is inside this grant. An evidence id is not a permission. */
function evidenceSourceReadable(evidence: Pick<KnowledgeEvidence, "sourceKind" | "sourceId"> & { sourceVersion?: string }, grant: Grant): boolean {
  const id = bareId(evidence.sourceKind, evidence.sourceId);
  switch (evidence.sourceKind) {
    case "message": {
      const row = db().threadRow(Number(id));
      if (!row?.taskId || row.delivery !== "sent" || db().withdrawnBeforeDelivery([row]).has(row.id)) return false;
      return taskScopes(row.taskId,grant).some((scope) => grant.scopes.includes(scope));
    }
    case "task": {
      return taskScopes(id,grant).some((scope) => grant.scopes.includes(scope));
    }
    case "note": {
      const note = longNotes().find((entry) => entry.id === id);
      if (!note || !note.recall || (evidence.sourceVersion && String(note.version) !== evidence.sourceVersion)) return false;
      return matchesSelectedProject(note,grant) && grant.scopes.includes(noteScope(note,grant.userId));
    }
    case "source": {
      const source = db().savedSource(id);
      if (!source || source.articleMemory?.status === "disabled" || (evidence.sourceVersion && String(source.updatedAt) !== evidence.sourceVersion)) return false;
      if (grant.talkRecall !== undefined && !sourceVisibleByGrant(source,grant)) return false;
      if (!source.rootId) return grant.scopes.includes(personalScope(grant.userId));
      return taskScopes(source.rootId,grant).some((scope) => grant.scopes.includes(scope));
    }
    case "concept": {
      if (!grant.scopes.includes(personalScope(grant.userId))) return false;
      return !!handle().query("SELECT 1 FROM kg_node WHERE id=? AND hidden=0 AND confirmed=1").get(id);
    }
    case "wiki": {
      try {
        ensureWikiSchema();
        // Evidence is stored with `bareId`, while `wiki_page.id` keeps its `wiki:` prefix. Accept
        // both spellings so a page can support its own title and edges without a duplicate row.
        const bare = bareId("wiki", evidence.sourceId);
        const full = bare.startsWith("wiki:") ? bare : `wiki:${bare}`;
        const row = db().db.query("SELECT scope,version FROM wiki_page WHERE id IN (?, ?) AND partial=0").get(bare, full) as { scope: string; version: number } | null;
        if (!row || !grant.scopes.includes(row.scope) || (evidence.sourceVersion && evidence.sourceVersion !== String(row.version))) return false;
        if (grant.talkRecall !== undefined) return readablePages(grant).some(page =>
          page.id===full && page.scope===row.scope && page.version===row.version && !page.partial);
        if (revisionOrigin(full,row.version) !== 'reviewed-report') return true;
        const page = pageById(full);
        return !!page && page.scope === row.scope && page.version === row.version && reviewedReportState(page) === 'current';
      } catch {
        return false;
      }
    }
    case "external":
      return grant.knowledge || grant.caps.external;
    default:
      return false;
  }
}

function evidenceRowsFor(kind: "node" | "edge", id: string): KnowledgeEvidence[] {
  const column = kind === "node" ? "node_id" : "edge_id";
  return (handle().query(`SELECT * FROM kag_evidence WHERE ${column} = ? ORDER BY created_at, id`).all(id) as EvidenceRow[]).map(toEvidence);
}

// An inferred term is a pointer to one particular delivered round. Older rebuild mentions
// are not corroboration. Check the live binding again on every read, including evidence views.
function defaultReadable(nodeId: string, taskId: string, grant: Grant): boolean {
  const marker = handle().query(`SELECT d.thread_id, a.source_id, a.version, a.preview_id, a.abstract_id
    FROM kg_default_keyword d LEFT JOIN kg_article_index a ON a.thread_id=d.thread_id
    JOIN kg_mention m ON m.source='task' AND m.ref=d.task_id AND m.node_id=d.node_id AND m.origin='auto' AND m.weight>0
    WHERE d.node_id=? AND d.task_id=?`).get(nodeId, taskId) as {thread_id:number;source_id:string|null;version:number;preview_id:number|null;abstract_id:number|null}|null;
  if (!marker) return false;
  const task = db().task(taskId);
  if (!task || task.status === "cancelled" || task.meta.mergedInto || task.meta.actorScope === "notify") return false;
  const device = grant.device;
  if (/^(wechat|wecom-kf|telegram|mail|x|feishu):/.test(device) && task.meta.actorDevice !== device) return false;
  if (!talkAllowsRoot(grant,task.rootId || task.id)) return false;
  if (!taskScopes(taskId,grant).some(s => grant.scopes.includes(s)) && (task.meta.project || !grant.scopes.includes(personalScope(grant.userId)) || device !== "local")) return false;
  if (marker.source_id) {
    const source = db().savedSource(marker.source_id);
    if (!source || source.updatedAt !== marker.version || db().articleBinding(marker.thread_id)?.sourceId !== source.id) return false;
    return [marker.thread_id,marker.preview_id,marker.abstract_id].every(id => !id || !!articleMessage(task,source,id));
  }
  const row = db().threadRow(marker.thread_id);
  return !!row && row.taskId === taskId && row.delivery === "sent" && !db().withdrawnBeforeDelivery([row]).has(row.id) && !db().articleBinding(row.id);
}

function supported(kind: "node" | "edge", id: string, grant: Grant, now: number, parents = new Set<string>()): boolean {
  if (parents.has(id) || parents.size >= 16) return false;
  const object = kind === "node" ? nodeById(id) : edgeById(id);
  if (!object) return false;
  const rows = evidenceRowsFor(kind, id);
  // Independent legacy mentions support a vocabulary term. Composite claims require every input.
  if (kind === "node" && "legacyManaged" in object && object.legacyManaged) {
    return rows.some(row => row.status === "active" && (object.verification === "inferred"
      ? row.sourceKind === "task" && defaultReadable(id, row.sourceId, grant) : evidenceSourceReadable(row, grant)));
  }
  if (!rows.length && !object.sourceRefs.length) return false;
  const active = rows.filter((row) => row.status === "active");
  const liveSources = new Set(active.map((row) => `${row.sourceKind}:${row.sourceId}`));
  // An invalidated row from an older version of the same source is history; the active replacement
  // carries the current evidence. A different source that was withdrawn still blocks the object,
  // which is what keeps a composite claim from quietly losing one of its necessary inputs.
  if (rows.some((row) => row.status !== "active" && !liveSources.has(`${row.sourceKind}:${row.sourceId}`))) return false;
  if (!active.length && !object.sourceRefs.length) return false;
  if (!active.every(row => evidenceSourceReadable(row, grant))) return false;
  if (!object.sourceRefs.every(ref => evidenceSourceReadable({sourceKind:ref.kind, sourceId:ref.id, sourceVersion:ref.version}, grant))) return false;
  const chain = new Set(parents).add(id);
  return object.derivedFrom.every(key => {
    if (key === object.corrects || key === object.supersedes) return true;
    const node = readableNodeById(key, grant, now, false);
    return !!node && supported("node", key, grant, now, chain);
  });
}

function readableCommon(
  object: {
    status: KnowledgeStatus;
    verification: KnowledgeVerification;
    ownerId: string;
    scope: string;
    permissionVersion: number;
    expiresAt: number | null;
    validFrom: number | null;
    validTo: number | null;
  },
  grant: Grant,
  now: number,
  history: boolean,
): boolean {
  if (!grant.knowledge || !grant.caps.read) return false;
  if (object.verification !== "confirmed" && !(history && object.status === "superseded" && object.verification === "rejected")) return false;
  if (object.status === "active") {
    // ordinary recall
  } else if (object.status === "superseded" && history) {
    // history may see what it replaced
  } else {
    return false;
  }
  // A rejected claim is never a current fact. A history read may still show it, marked with the
  // lifecycle status it was given, because that is how a correction can be traced.
  if (object.verification === "rejected" && !history) return false;

  if (object.ownerId !== grant.userId) return false;
  if (!grant.scopes.includes(object.scope)) return false;
  if (object.permissionVersion > Math.max(1, grant.revision)) return false;
  if (object.expiresAt !== null && object.expiresAt <= now) return false;
  if (object.validFrom !== null && object.validFrom > now) return false;
  if (object.validTo !== null && object.validTo <= now) return false;
  return true;
}

function readableNode(node: KnowledgeNode, grant: Grant, now: number, history: boolean): boolean {
  // Only vocabulary backed by an unanswered picker may be used as an inferred search hint.
  // Inferred claims and edges remain outside ordinary recall.
  return readableCommon(node.legacyManaged && node.verification === "inferred" ? { ...node, verification: "confirmed" } : node, grant, now, history);
}

function readableEdge(edge: KnowledgeEdge, grant: Grant, now: number, history: boolean): boolean {
  return readableCommon(edge, grant, now, history);
}

function readableNodeById(id: string, grant: Grant, now: number, history: boolean): KnowledgeNode | null {
  const node = nodeById(id);
  return node && readableNode(node, grant, now, history) ? node : null;
}

/**
 * Metadata is part of the result. A provenance reference or a derived-object id that this grant
 * cannot read must not travel with an otherwise visible node, so public views carry only the
 * references whose own source is readable and no dependency ids at all.
 */
function publicNode(node: KnowledgeNode, grant: Grant): KnowledgeNode {
  return {
    ...node,
    derivedFrom: [],
    sourceRefs: node.sourceRefs.filter((ref) => evidenceSourceReadable({ sourceKind: ref.kind, sourceId: ref.id }, grant)),
  };
}

function publicEdge(edge: KnowledgeEdge, grant: Grant): KnowledgeEdge {
  return {
    ...edge,
    derivedFrom: [],
    sourceRefs: edge.sourceRefs.filter((ref) => evidenceSourceReadable({ sourceKind: ref.kind, sourceId: ref.id }, grant)),
  };
}

function suggestTerms(query: string): string[] {
  const out = new Set<string>();
  for (const word of query.toLowerCase().matchAll(/[a-z][a-z0-9+#]{2,}/g)) out.add(word[0]!);
  for (const run of query.matchAll(/[\p{Script=Han}]+/gu)) {
    const text = run[0]!;
    const chars = [...text];
    for (let i = 0; i + 2 <= chars.length; i += 1) out.add(chars.slice(i, i + 2).join(""));
  }
  for (const number of query.matchAll(/(?<![a-z0-9])\d[\d.,]{0,12}(?![a-z0-9])/gi)) {
    const clean = number[0]!.replace(/[.,]$/, "");
    if (clean) out.add(clean);
  }
  return [...out].slice(0, 32);
}

function matchTerms(node: KnowledgeNode, terms: string[]): { score: number; why: string[] } {
  if (!terms.length) return { score: 0, why: [] };
  const label = node.label.toLowerCase();
  const norm = node.norm;
  const aliases = node.aliases.map((alias) => alias.toLowerCase());
  let score = 0;
  const why: string[] = [];
  for (const raw of terms) {
    const term = raw.toLowerCase();
    if (!term) continue;
    if (norm === term || label === term) {
      score += 7;
      why.push(raw);
      continue;
    }
    if (aliases.includes(term)) {
      score += 5;
      why.push(raw);
      continue;
    }
    if (label.includes(term) || norm.includes(term)) {
      score += 3;
      why.push(raw);
      continue;
    }
    if (aliases.some((alias) => alias.includes(term))) {
      score += 2;
      why.push(raw);
    }
  }
  return { score, why: [...new Set(why)].slice(0, 6) };
}

function relationWeight(relation: string): number {
  if (relation === "corrects" || relation === "supersedes") return 0.7;
  if (relation === "supports" || relation === "contradicts" || relation === "based-on") return 0.5;
  if (relation === "cites" || relation === "evidenced-by" || relation === "summarizes") return 0.35;
  return 0.2;
}

function startCandidates(grant: Grant, now: number, history: boolean, candidates: number): KnowledgeNode[] {
  if (!grant.scopes.length) return [];
  const marks = grant.scopes.map(() => "?").join(", ");
  const rows = handle()
    .query(`SELECT * FROM kag_node WHERE scope IN (${marks}) AND status IN ('active','superseded') ORDER BY updated_at DESC, id ASC LIMIT ?`)
    .all(...grant.scopes, Math.max(20, Math.min(candidates * 4, 4000))) as NodeRow[];
  return rows.map(toNode).filter((node) => readableNode(node, grant, now, history));
}

function edgeRowsFor(nodeId: string, limit: number): { edge: KnowledgeEdge; direction: "out" | "in" }[] {
  const rows = handle()
    .query("SELECT * FROM kag_edge WHERE from_id = ? OR to_id = ? ORDER BY updated_at DESC, id ASC LIMIT ?")
    .all(nodeId, nodeId, Math.max(20, Math.min(limit, 400))) as EdgeRow[];
  return rows.map((row) => ({ edge: toEdge(row), direction: row.from_id === nodeId ? "out" as const : "in" as const }));
}

/**
 * A bounded local 1–2 hop query. The anchor nodes are ranked first, then each hop is checked against
 * the same grant and evidence rules before a target may be named or used to reach something else.
 */
export function knowledgeQuery(input: KnowledgeQueryInput): KnowledgeQueryResult {
  const now = input.now ?? Date.now();
  const history = input.intent === "history" || input.intent === "verbatim";
  let available = true;
  try {
    handle();
    syncLegacyConcepts();
  } catch {
    available = false;
  }
  if (!available) return { available: false, starts: [], paths: [], incomplete: true, epoch: memoryEpoch() };
  const terms = [...new Set((input.terms?.length ? input.terms : suggestTerms(input.query)).map((term) => term.toLowerCase()).filter(Boolean))].slice(0, 32);
  if (!terms.length || !input.grant.knowledge) return { available: true, starts: [], paths: [], incomplete: false, epoch: memoryEpoch() };
  const candidates = Math.max(10, Math.min(input.candidates ?? 120, 800));
  const limit = Math.max(1, Math.min(input.limit ?? 8, 50));
  const hops = input.hops === 1 ? 1 : 2;
  // One distinctive term is enough to anchor a relation question ("Alpha 用了什么"). Requiring two
  // would make the graph unreachable for exactly the shortest questions a graph is useful for; the
  // flat concept list still applies its own corroboration rule.
  const required = 1;
  const starts: KnowledgePath[] = [];
  for (const node of startCandidates(input.grant, now, history, candidates)) {
    const match = matchTerms(node, terms);
    if (match.score <= 0 || match.why.length < required) continue;
    if (node.verification === "inferred" && /^[\p{Script=Han}]{4,}$/u.test(input.query) && match.why.length < 2 && !match.why.includes(input.query)) continue;
    if (!supported("node", node.id, input.grant, now)) continue;
    starts.push({ node, score: match.score, hops: 0, why: match.why, relations: [] });
  }
  starts.sort((a, b) => b.score - a.score || a.node.label.localeCompare(b.node.label) || a.node.id.localeCompare(b.node.id));
  const anchors = starts.slice(0, Math.max(4, Math.min(candidates, 24)));
  const best = new Map<string, KnowledgePath>();
  for (const anchor of anchors) best.set(anchor.node.id, anchor);
  const reached = new Map<string, KnowledgePath>();
  let frontier = anchors;
  let incomplete = false;
  for (let hop = 1; hop <= hops; hop += 1) {
    if (!frontier.length) break;
    const next: KnowledgePath[] = [];
    for (const current of frontier) {
      if (reached.size >= candidates) {
        incomplete = true;
        break;
      }
      for (const { edge, direction } of edgeRowsFor(current.node.id, 80)) {
        if (!readableEdge(edge, input.grant, now, history)) continue;
        if (!supported("edge", edge.id, input.grant, now)) continue;
        const targetId = direction === "out" ? edge.toId : edge.fromId;
        const existing = best.get(targetId);
        const score = current.score * (hop === 1 ? 0.72 : 0.55) + relationWeight(edge.relation);
        if (existing && existing.score >= score) continue;
        const target = readableNodeById(targetId, input.grant, now, history);
        if (!target) continue;
        if (!supported("node", target.id, input.grant, now)) continue;
        const step: KnowledgePathStep = { fromId: current.node.id, toId: target.id, relation: edge.relation, direction };
        const why = [...current.why, `${direction === "out" ? "→" : "←"} ${edge.relation} ${current.node.label}`].slice(0, 8);
        const path: KnowledgePath = {
          node: target,
          score,
          hops: hop,
          why: [...new Set(why)],
          relations: [...current.relations, step],
        };
        best.set(target.id, path);
        reached.delete(target.id);
        reached.set(target.id, path);
        next.push(path);
      }
    }
    frontier = next;
  }
  const paths = [...reached.values()]
    .sort((a, b) => b.score - a.score || a.hops - b.hops || a.node.label.localeCompare(b.node.label) || a.node.id.localeCompare(b.node.id))
    .slice(0, limit);
  return {
    available: true,
    starts: input.includeStarts ? anchors.slice(0, limit).map((path) => ({ ...path, node: publicNode(path.node, input.grant) })) : [],
    paths: paths.map((path) => ({ ...path, node: publicNode(path.node, input.grant) })),
    incomplete: incomplete || reached.size > limit,
    epoch: memoryEpoch(),
  };
}

export interface KnowledgeRelationView {
  edge: KnowledgeEdge;
  direction: "out" | "in";
  node: KnowledgeNode;
}

/** A visible node, with provenance references that this grant could not read removed. */
export function knowledgeNode(id: string, grant: Grant, opts: { now?: number; history?: boolean } = {}): KnowledgeNode | null {
  try {
    handle();
    syncLegacyConcepts();
  } catch {
    return null;
  }
  const node = readableNodeById(id, grant, opts.now ?? Date.now(), opts.history ?? false);
  return node && supported("node", id, grant, opts.now ?? Date.now()) ? publicNode(node, grant) : null;
}

/**
 * The evidence behind one node or edge, filtered by the same source check used for traversal.
 * An evidence id is a locator, never a permission: a row whose source is unreadable is omitted,
 * so its snippet or locator cannot be used to infer a name or a path.
 */
export function knowledgeEvidence(kind: KnowledgeObjectKind, id: string, grant: Grant, opts: { now?: number; history?: boolean } = {}): KnowledgeEvidence[] {
  try {
    handle();
    syncLegacyConcepts();
  } catch {
    return [];
  }
  const now = opts.now ?? Date.now();
  const object = kind === "node" ? readableNodeById(id, grant, now, opts.history ?? false) : (() => {
    const edge = edgeById(id);
    return edge && readableEdge(edge, grant, now, opts.history ?? false) ? edge : null;
  })();
  if (!object || !supported(kind,id,grant,now)) return [];
  if ("fromId" in object && ![object.fromId,object.toId].every(key => readableNodeById(key,grant,now,!!opts.history) && supported("node",key,grant,now))) return [];
  return evidenceRowsFor(kind, id)
    .filter((row) => row.status === "active" && (object.verification === "inferred"
      ? row.sourceKind === "task" && defaultReadable(id,row.sourceId,grant) : evidenceSourceReadable(row,grant)))
    .map((row) => ({ ...row, locator: { ...row.locator } }));
}

/** The direct neighbours of one node, with the same per-hop visibility and evidence checks. */
export function knowledgeRelations(nodeId: string, grant: Grant, opts: { now?: number; limit?: number; history?: boolean } = {}): KnowledgeRelationView[] {
  const now = opts.now ?? Date.now();
  const history = opts.history ?? false;
  try {
    handle();
    syncLegacyConcepts();
  } catch {
    return [];
  }
  const anchor = readableNodeById(nodeId, grant, now, history);
  if (!anchor || !supported("node",nodeId,grant,now)) return [];
  const out: KnowledgeRelationView[] = [];
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  for (const { edge, direction } of edgeRowsFor(anchor.id, limit * 4)) {
    if (!readableEdge(edge, grant, now, history)) continue;
    if (!supported("edge", edge.id, grant, now)) continue;
    const targetId = direction === "out" ? edge.toId : edge.fromId;
    const node = readableNodeById(targetId, grant, now, history);
    if (!node || !supported("node", node.id, grant, now)) continue;
    out.push({ edge: publicEdge(edge, grant), direction, node: publicNode(node, grant) });
    if (out.length >= limit) break;
  }
  return out;
}

function recordInsert(input: {
  id: string;
  label: string;
  kind: string;
  aliases: string[];
  statement: KnowledgeStatement | null;
  access: ReturnType<typeof accessOf>;
  status: KnowledgeStatus;
  verification: KnowledgeVerification;
  now: number;
  validFrom: number | null;
  validTo: number | null;
  supersedes: string | null;
  corrects: string | null;
  derivedFrom: string[];
  sourceRefs: KnowledgeSourceRef[];
  legacyManaged?: boolean;
}): KnowledgeNode {
  const norm = normalizeLabel(input.label);
  if (!norm) throw new Error("a knowledge node needs a readable label");
  handle()
    .query(
      `INSERT INTO kag_node (id, label, norm, kind, aliases, statement, status, verification, owner_id, scope, visibility,
        permission_version, sensitivity, expires_at, version, created_at, updated_at, valid_from, valid_to,
        supersedes, corrects, derived_from, source_refs, legacy_managed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.label,
      norm,
      input.kind,
      JSON.stringify(input.aliases),
      input.statement ? JSON.stringify(input.statement) : "{}",
      input.status,
      input.verification,
      input.access.ownerId,
      input.access.scope,
      input.access.visibility,
      input.access.permissionVersion,
      input.access.sensitivity,
      input.access.expiresAt,
      input.now,
      input.now,
      input.validFrom,
      input.validTo,
      input.supersedes,
      input.corrects,
      JSON.stringify(input.derivedFrom),
      JSON.stringify(input.sourceRefs),
      input.legacyManaged ? 1 : 0,
    );
  return nodeById(input.id)!;
}

export function putKnowledgeNode(input: KnowledgeNodeInput, opts: KnowledgeWriteOptions = {}): KnowledgeNode {
  handle();
  const now = opts.now ?? Date.now();
  const label = cleanLabel(input.label);
  if (!label) throw new Error("a knowledge node needs a label");
  const norm = normalizeLabel(label);
  if (!norm) throw new Error("a knowledge node needs a readable label");
  const access = accessOf(input.access);
  const existing = input.id ? nodeById(input.id) : nodeByScopeNorm(access.scope, norm);
  if (existing) {
    if (opts.expectedVersion !== undefined && existing.version !== opts.expectedVersion) throw versionConflict("node", existing.id, opts.expectedVersion, existing.version);
    if (existing.scope !== access.scope && existing.legacyManaged !== true) {
      // Moving a node between scopes is a permission decision, not a repair. It needs its own call.
      throw new Error("changing a knowledge node's scope requires a correction, not an edit");
    }
    const clash = nodeByScopeNorm(access.scope, norm);
    if (clash && clash.id !== existing.id) throw new Error("a knowledge node with that name already exists in this scope");
    const aliases = input.aliases
      ? [...new Set([...input.aliases.map(cleanLabel).filter(Boolean), ...(existing.label !== label ? [existing.label] : [])])].slice(-32)
      : existing.aliases;
    const next: KnowledgeNode = {
      ...existing,
      label,
      norm,
      kind: input.kind ?? existing.kind,
      aliases,
      statement: input.statement === undefined ? existing.statement : cleanStatement(input.statement),
      status: input.status ?? existing.status,
      verification: input.verification ?? existing.verification,
      ownerId: access.ownerId,
      scope: access.scope,
      visibility: access.visibility,
      permissionVersion: access.permissionVersion,
      sensitivity: access.sensitivity,
      expiresAt: access.expiresAt,
      version: existing.version + 1,
      updatedAt: now,
      validFrom: input.validFrom === undefined ? existing.validFrom : input.validFrom,
      validTo: input.validTo === undefined ? existing.validTo : input.validTo,
      supersedes: input.supersedes === undefined ? existing.supersedes : input.supersedes,
      corrects: input.corrects === undefined ? existing.corrects : input.corrects,
      derivedFrom: input.derivedFrom ? cleanIds(input.derivedFrom) : existing.derivedFrom,
      sourceRefs: input.sourceRefs ? cleanRelations(input.sourceRefs) : existing.sourceRefs,
    };
    handle()
      .query(
        `UPDATE kag_node SET label = ?, norm = ?, kind = ?, aliases = ?, statement = ?, status = ?, verification = ?, owner_id = ?,
          scope = ?, visibility = ?, permission_version = ?, sensitivity = ?, expires_at = ?, version = ?, updated_at = ?,
          valid_from = ?, valid_to = ?, supersedes = ?, corrects = ?, derived_from = ?, source_refs = ?, legacy_managed = 0
         WHERE id = ?`,
      )
      .run(
        next.label, next.norm, next.kind, JSON.stringify(next.aliases), next.statement ? JSON.stringify(next.statement) : "{}", next.status, next.verification, next.ownerId,
        next.scope, next.visibility, next.permissionVersion, next.sensitivity, next.expiresAt, next.version, next.updatedAt,
        next.validFrom, next.validTo, next.supersedes, next.corrects, JSON.stringify(next.derivedFrom), JSON.stringify(next.sourceRefs),
        next.id,
      );
    writeRevision("node", next.id, next.version, "edit", opts.actor, now, existing, next);
    invalidateDependents(next.id, "edited", opts.actor, now);
    bumpEpoch("knowledge.node.edit");
    return next;
  }
  const id = input.id?.trim() || `kn_${randomBytes(6).toString("hex")}`;
  if (nodeById(id)) throw new Error("a knowledge node with that id already exists");
  const created = recordInsert({
    id,
    label,
    kind: input.kind?.trim() || "entity",
    aliases: input.aliases?.map(cleanLabel).filter(Boolean) ?? [label],
    statement: cleanStatement(input.statement),
    access,
    status: input.status ?? "active",
    verification: input.verification ?? "proposed",
    now,
    validFrom: input.validFrom ?? now,
    validTo: input.validTo ?? null,
    supersedes: input.supersedes ?? null,
    corrects: input.corrects ?? null,
    derivedFrom: cleanIds(input.derivedFrom),
    sourceRefs: cleanRelations(input.sourceRefs),
  });
  writeRevision("node", id, 1, "create", opts.actor, now, null, created);
  bumpEpoch("knowledge.node.create");
  return created;
}

export function putKnowledgeEdge(input: KnowledgeEdgeInput, opts: KnowledgeWriteOptions = {}): KnowledgeEdge {
  handle();
  const now = opts.now ?? Date.now();
  if (!input.fromId || !input.toId || input.fromId === input.toId) throw new Error("an edge needs two different nodes");
  if (!nodeById(input.fromId) || !nodeById(input.toId)) throw new Error("an edge needs two existing nodes");
  const access = accessOf(input.access);
  const relation = String(input.relation || "").trim().slice(0, 80);
  if (!relation) throw new Error("an edge needs a relation");
  const row = input.id
    ? (handle().query("SELECT * FROM kag_edge WHERE id = ?").get(input.id) as EdgeRow | null)
    : (handle().query("SELECT * FROM kag_edge WHERE from_id = ? AND to_id = ? AND relation = ?").get(input.fromId, input.toId, relation) as EdgeRow | null);
  const existing = row ? toEdge(row) : null;
  if (existing) {
    if (opts.expectedVersion !== undefined && existing.version !== opts.expectedVersion) throw versionConflict("edge", existing.id, opts.expectedVersion, existing.version);
    const next: KnowledgeEdge = {
      ...existing,
      relation,
      status: input.status ?? existing.status,
      verification: input.verification ?? existing.verification,
      ownerId: access.ownerId,
      scope: access.scope,
      visibility: access.visibility,
      permissionVersion: access.permissionVersion,
      sensitivity: access.sensitivity,
      expiresAt: access.expiresAt,
      version: existing.version + 1,
      updatedAt: now,
      validFrom: input.validFrom === undefined ? existing.validFrom : input.validFrom,
      validTo: input.validTo === undefined ? existing.validTo : input.validTo,
      supersedes: input.supersedes === undefined ? existing.supersedes : input.supersedes,
      corrects: input.corrects === undefined ? existing.corrects : input.corrects,
      derivedFrom: input.derivedFrom ? cleanIds(input.derivedFrom) : existing.derivedFrom,
      sourceRefs: input.sourceRefs ? cleanRelations(input.sourceRefs) : existing.sourceRefs,
    };
    handle()
      .query(
        `UPDATE kag_edge SET relation = ?, status = ?, verification = ?, owner_id = ?, scope = ?, visibility = ?,
          permission_version = ?, sensitivity = ?, expires_at = ?, version = ?, updated_at = ?, valid_from = ?, valid_to = ?,
          supersedes = ?, corrects = ?, derived_from = ?, source_refs = ? WHERE id = ?`,
      )
      .run(
        next.relation, next.status, next.verification, next.ownerId, next.scope, next.visibility, next.permissionVersion,
        next.sensitivity, next.expiresAt, next.version, next.updatedAt, next.validFrom, next.validTo, next.supersedes,
        next.corrects, JSON.stringify(next.derivedFrom), JSON.stringify(next.sourceRefs), next.id,
      );
    writeRevision("edge", next.id, next.version, "edit", opts.actor, now, existing, next);
    invalidateDependents(next.id, "edited", opts.actor, now);
    bumpEpoch("knowledge.edge.edit");
    return next;
  }
  const id = input.id?.trim() || `ke_${randomBytes(6).toString("hex")}`;
  handle()
    .query(
      `INSERT INTO kag_edge (id, from_id, to_id, relation, status, verification, owner_id, scope, visibility,
        permission_version, sensitivity, expires_at, version, created_at, updated_at, valid_from, valid_to,
        supersedes, corrects, derived_from, source_refs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, input.fromId, input.toId, relation, input.status ?? "active", input.verification ?? "proposed",
      access.ownerId, access.scope, access.visibility, access.permissionVersion, access.sensitivity, access.expiresAt,
      now, now, input.validFrom ?? now, input.validTo ?? null, input.supersedes ?? null, input.corrects ?? null,
      JSON.stringify(cleanIds(input.derivedFrom)), JSON.stringify(cleanRelations(input.sourceRefs)),
    );
  const created = edgeById(id)!;
  writeRevision("edge", id, 1, "create", opts.actor, now, null, created);
  bumpEpoch("knowledge.edge.create");
  return created;
}

/** A person's pause/revoke/delete and a correction outrank a later extraction pass. */
// Only a person's review can promote proposed statements. Ordinary reads still require confirmation.
function reviewable(kind: KnowledgeObjectKind, id: string, grant: Grant) {
  const value = objectOf(kind, id);
  const now = Date.now();
  if (!value || value.status !== "active" || value.verification !== "proposed" ||
      ("legacyManaged" in value && value.legacyManaged) ||
      !readableCommon({ ...value, verification: "confirmed" }, grant, now, false) || !supported(kind, id, grant, now)) return null;
  const from = "fromId" in value ? knowledgeNode(value.fromId, grant) : null;
  const to = "toId" in value ? knowledgeNode(value.toId, grant) : null;
  if ("fromId" in value && (!from || !to)) return null;
  return { kind, id, version: value.version, scope: value.scope,
    label: "label" in value ? value.label : [from!.label, value.relation, to!.label].join(" → "),
    evidence: evidenceRowsFor(kind, id).filter(row => row.status === "active").slice(0, 10) };
}

export function knowledgeCandidates(grant: Grant) {
  const result = [];
  for (const kind of ["node", "edge"] as const) {
    if (!grant.scopes.length) break;
    const table = kind === "node" ? "kag_node" : "kag_edge";
    const rows = handle().query(`SELECT id FROM ${table} WHERE status='active' AND verification='proposed'
      AND owner_id=? AND scope IN (${grant.scopes.map(() => "?").join(",")}) ORDER BY updated_at DESC`).all(grant.userId, ...grant.scopes) as {id: string}[];
    for (const row of rows) {
      const item = reviewable(kind, row.id, grant);
      if (item) result.push(item);
      if (result.length === 100) return result;
    }
  }
  return result;
}

export function reviewKnowledgeCandidate(kind: KnowledgeObjectKind, id: string, version: number, accept: boolean, grant: Grant, actor: KnowledgeActor) {
  if (actor.scope !== "full") throw new Error("full access required");
  return handle().transaction(() => {
    const item = reviewable(kind, id, grant);
    if (!item || version !== item.version) return null;
    const before = objectOf(kind, id)!;
    const table = kind === "node" ? "kag_node" : "kag_edge";
    const now = Date.now();
    handle().query(`UPDATE ${table} SET verification=?, status=?, version=version+1, updated_at=? WHERE id=? AND version=?`)
      .run(accept ? "confirmed" : "rejected", accept ? "active" : "disabled", now, id, version);
    const after = objectOf(kind, id)!;
    writeRevision(kind, id, after.version, accept ? "confirm" : "reject", actor, now, before, after);
    touchKnowledgeEpoch("candidate review");
    return { id, kind, version: after.version, verification: after.verification };
  })();
}

function lifecycleProtected(status: KnowledgeStatus): boolean {
  return status === "disabled" || status === "revoked" || status === "deleted" || status === "superseded";
}

/**
 * Idempotent insert for extracted objects. A repeat with the same fields returns the existing row and
 * writes no revision, so replaying a backfill cannot churn versions or invalidate sessions.
 */
export function ensureKnowledgeNode(input: KnowledgeNodeInput, opts: KnowledgeWriteOptions = {}): KnowledgeNode {
  const access = accessOf(input.access);
  const label = cleanLabel(input.label);
  const norm = normalizeLabel(label);
  if (!norm) throw new Error("a knowledge node needs a readable label");
  const byId = input.id ? nodeById(input.id) : null;
  const direct = byId ?? nodeByScopeNorm(access.scope, norm);
  if (!direct) {
    // An alias is a deliberate identity decision. Extraction must attach to the canonical node
    // instead of creating a second object with the alias as its label.
    const aliased = aliasKnowledgeNode(access.scope, norm);
    if (aliased && aliased.status !== "deleted" && aliased.status !== "revoked") return aliased;
    return putKnowledgeNode({ ...input, label }, opts);
  }
  const existing = direct;
  if (existing.verification === "confirmed" && input.verification === "proposed") return existing;
  if (lifecycleProtected(existing.status) && (input.status ?? "active") === "active") return existing;
  const aliases = input.aliases
    ? [...new Set([...existing.aliases, ...input.aliases.map(cleanLabel).filter(Boolean)])].slice(-32)
    : existing.aliases;
  const statement = input.statement === undefined ? existing.statement : cleanStatement(input.statement);
  const sourceRefs = input.sourceRefs === undefined ? existing.sourceRefs : cleanRelations(input.sourceRefs);
  const derivedFrom = input.derivedFrom === undefined ? existing.derivedFrom : cleanIds(input.derivedFrom);
  const same =
    existing.label === label && existing.kind === (input.kind ?? existing.kind) &&
    JSON.stringify(existing.aliases) === JSON.stringify(aliases) &&
    JSON.stringify(existing.statement) === JSON.stringify(statement) &&
    existing.status === (input.status ?? existing.status) &&
    existing.verification === (input.verification ?? existing.verification) &&
    existing.ownerId === access.ownerId && existing.scope === access.scope &&
    existing.visibility === access.visibility && existing.permissionVersion === access.permissionVersion &&
    existing.sensitivity === access.sensitivity && existing.expiresAt === access.expiresAt &&
    JSON.stringify(existing.sourceRefs) === JSON.stringify(sourceRefs) &&
    JSON.stringify(existing.derivedFrom) === JSON.stringify(derivedFrom) &&
    (input.validFrom === undefined || existing.validFrom === input.validFrom) &&
    (input.validTo === undefined || existing.validTo === input.validTo) &&
    (input.supersedes === undefined || existing.supersedes === input.supersedes) &&
    (input.corrects === undefined || existing.corrects === input.corrects);
  if (same) return existing;
  return putKnowledgeNode({ ...input, id: existing.id, label, aliases, statement, sourceRefs, derivedFrom }, opts);
}

/** Idempotent edge insert, keyed by its endpoints and relation in the same way as the table. */
export function ensureKnowledgeEdge(input: KnowledgeEdgeInput, opts: KnowledgeWriteOptions = {}): KnowledgeEdge {
  const access = accessOf(input.access);
  const relation = String(input.relation || "").trim().slice(0, 80);
  const existing = input.id
    ? edgeById(input.id)
    : (handle().query("SELECT * FROM kag_edge WHERE from_id = ? AND to_id = ? AND relation = ?").get(input.fromId, input.toId, relation) as EdgeRow | null);
  if (!existing) return putKnowledgeEdge(input, opts);
  const edge = "from_id" in existing ? toEdge(existing) : existing;
  if (edge.verification === "confirmed" && input.verification === "proposed") return edge;
  if (lifecycleProtected(edge.status) && (input.status ?? "active") === "active") return edge;
  const sourceRefs = input.sourceRefs === undefined ? edge.sourceRefs : cleanRelations(input.sourceRefs);
  const derivedFrom = input.derivedFrom === undefined ? edge.derivedFrom : cleanIds(input.derivedFrom);
  const same =
    edge.fromId === input.fromId && edge.toId === input.toId && edge.relation === relation &&
    edge.status === (input.status ?? edge.status) && edge.verification === (input.verification ?? edge.verification) &&
    edge.ownerId === access.ownerId && edge.scope === access.scope && edge.visibility === access.visibility &&
    edge.permissionVersion === access.permissionVersion && edge.sensitivity === access.sensitivity &&
    edge.expiresAt === access.expiresAt && JSON.stringify(edge.sourceRefs) === JSON.stringify(sourceRefs) &&
    JSON.stringify(edge.derivedFrom) === JSON.stringify(derivedFrom) &&
    (input.validFrom === undefined || edge.validFrom === input.validFrom) &&
    (input.validTo === undefined || edge.validTo === input.validTo) &&
    (input.supersedes === undefined || edge.supersedes === input.supersedes) &&
    (input.corrects === undefined || edge.corrects === input.corrects);
  if (same) return edge;
  return putKnowledgeEdge({ ...input, id: edge.id, relation, sourceRefs, derivedFrom }, opts);
}

/** A Claim is a node with a structured statement, not a second table with its own permission rules. */
export function putKnowledgeClaim(input: KnowledgeClaimInput, opts: KnowledgeWriteOptions = {}): KnowledgeNode {
  const statement = cleanStatement(input.statement);
  if (!statement) throw new Error("a claim needs a subject, predicate and attribution");
  return putKnowledgeNode({ ...input, kind: "claim", statement }, opts);
}

/** An Event records who did what and when; the time is also its validity start. */
export function putKnowledgeEvent(input: KnowledgeEventInput, opts: KnowledgeWriteOptions = {}): KnowledgeNode {
  const statement = cleanStatement({ ...input.statement, role: input.statement.role ?? "activity" });
  if (!statement) throw new Error("an event needs a subject, predicate and attribution");
  return putKnowledgeNode(
    { ...input, kind: "event", statement, validFrom: input.validFrom === undefined ? statement.occurredAt : input.validFrom },
    opts,
  );
}

function evidenceId(input: KnowledgeEvidenceInput): string {
  return `kx_${createHash("sha256")
    .update(`${input.nodeId ?? ""}\0${input.edgeId ?? ""}\0${input.sourceKind}\0${bareId(input.sourceKind, input.sourceId)}\0${input.sourceVersion ?? ""}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export function addKnowledgeEvidence(input: KnowledgeEvidenceInput, opts: Pick<KnowledgeWriteOptions, "now"> = {}): KnowledgeEvidence {
  handle();
  if (!input.nodeId && !input.edgeId) throw new Error("evidence needs a node or an edge");
  if (input.nodeId && !nodeById(input.nodeId)) throw new Error("evidence names a node that does not exist");
  if (input.edgeId && !edgeById(input.edgeId)) throw new Error("evidence names an edge that does not exist");
  const now = opts.now ?? Date.now();
  const id = evidenceId(input);
  const row = handle().query("SELECT * FROM kag_evidence WHERE id = ?").get(id) as EvidenceRow | null;
  const existing = row ? toEvidence(row) : null;
  const status = input.status ?? existing?.status ?? "active";
  if (existing) {
    handle()
      .query("UPDATE kag_evidence SET locator = ?, status = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(input.locator ?? existing.locator), status, now, id);
    if (existing.status !== status) bumpEpoch("knowledge.evidence.status");
    return toEvidence(handle().query("SELECT * FROM kag_evidence WHERE id = ?").get(id) as EvidenceRow);
  }
  handle()
    .query(
      "INSERT INTO kag_evidence (id, node_id, edge_id, source_kind, source_id, source_version, locator, status, legacy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    )
    .run(id, input.nodeId ?? null, input.edgeId ?? null, input.sourceKind, bareId(input.sourceKind, input.sourceId).trim().slice(0, 200), (input.sourceVersion ?? "").slice(0, 80), JSON.stringify(input.locator ?? {}), status, now, now);
  bumpEpoch("knowledge.evidence.add");
  return toEvidence(handle().query("SELECT * FROM kag_evidence WHERE id = ?").get(id) as EvidenceRow);
}

function activeNodeEvidenceRaw(nodeId: string): number {
  return (handle().query("SELECT COUNT(*) AS n FROM kag_evidence WHERE node_id = ? AND status = 'active'").get(nodeId) as { n: number }).n;
}

function activeEdgeEvidenceRaw(edgeId: string): number {
  return (handle().query("SELECT COUNT(*) AS n FROM kag_evidence WHERE edge_id = ? AND status = 'active'").get(edgeId) as { n: number }).n;
}

function invalidateDependents(objectId: string, action: string, actor: KnowledgeActor | undefined, now: number): number {
  let changed = 0;
  for (const row of handle().query("SELECT * FROM kag_node WHERE derived_from LIKE ? OR source_refs LIKE ?").all(`%${objectId}%`, `%${objectId}%`) as NodeRow[]) {
    const node = toNode(row);
    if (node.id === objectId) continue;
    if (!node.derivedFrom.includes(objectId) && !node.sourceRefs.some((ref) => ref.id === objectId)) continue;
    if (node.status === "invalid" || node.status === "deleted" || node.status === "revoked") continue;
    handle().query("UPDATE kag_node SET status = 'invalid', version = version + 1, updated_at = ? WHERE id = ?").run(now, node.id);
    writeRevision("node", node.id, node.version + 1, action, actor, now, node, { ...node, status: "invalid" });
    changed += 1;
  }
  for (const row of handle().query("SELECT * FROM kag_edge WHERE derived_from LIKE ? OR source_refs LIKE ?").all(`%${objectId}%`, `%${objectId}%`) as EdgeRow[]) {
    const edge = toEdge(row);
    if (edge.id === objectId) continue;
    if (!edge.derivedFrom.includes(objectId) && !edge.sourceRefs.some((ref) => ref.id === objectId)) continue;
    if (edge.status === "invalid" || edge.status === "deleted" || edge.status === "revoked") continue;
    handle().query("UPDATE kag_edge SET status = 'invalid', version = version + 1, updated_at = ? WHERE id = ?").run(now, edge.id);
    writeRevision("edge", edge.id, edge.version + 1, action, actor, now, edge, { ...edge, status: "invalid" });
    changed += 1;
  }
  return changed;
}

function syncLegacyVisibility(node: KnowledgeNode): void {
  if (!node.scope.startsWith("personal:")) return;
  const hidden = node.status === "disabled" || node.status === "revoked" || node.status === "deleted" || node.status === "invalid";
  try {
    handle().query("UPDATE kg_node SET hidden = ?, updated_at = ? WHERE id = ?").run(hidden ? 1 : 0, Date.now(), node.id);
  } catch {
    // The legacy table may not exist in a store that only uses the graph API.
  }
}

export type KnowledgeObjectKind = "node" | "edge";

function objectOf(kind: KnowledgeObjectKind, id: string): KnowledgeNode | KnowledgeEdge | null {
  return kind === "node" ? nodeById(id) : edgeById(id);
}

function setStatus(kind: KnowledgeObjectKind, id: string, status: KnowledgeStatus, opts: KnowledgeWriteOptions = {}, action = "status"): KnowledgeNode | KnowledgeEdge {
  handle();
  const now = opts.now ?? Date.now();
  const object = objectOf(kind, id);
  if (!object) throw new Error(`no such knowledge ${kind}`);
  if (opts.expectedVersion !== undefined && object.version !== opts.expectedVersion) throw versionConflict(kind, id, opts.expectedVersion, object.version);
  if (object.status === status) return object;
  const table = kind === "node" ? "kag_node" : "kag_edge";
  handle().query(`UPDATE ${table} SET status = ?, version = version + 1, updated_at = ? WHERE id = ?`).run(status, now, id);
  const next = objectOf(kind, id)!;
  writeRevision(kind, id, next.version, action, opts.actor, now, object, next);
  if (kind === "node") {
    if (status === "revoked" || status === "deleted" || status === "invalid" || status === "superseded") {
      for (const row of handle().query("SELECT * FROM kag_edge WHERE from_id = ? OR to_id = ?").all(id, id) as EdgeRow[]) {
        const edge = toEdge(row);
        if (edge.status !== "active") continue;
        handle().query("UPDATE kag_edge SET status = 'invalid', version = version + 1, updated_at = ? WHERE id = ?").run(now, edge.id);
        writeRevision("edge", edge.id, edge.version + 1, "invalidated", opts.actor, now, edge, { ...edge, status: "invalid" });
      }
      invalidateDependents(id, "invalidated", opts.actor, now);
    }
    syncLegacyVisibility(next as KnowledgeNode);
  }
  bumpEpoch(`knowledge.${kind}.${status}`);
  return next;
}

/** Pauses ordinary recall. The object and its evidence stay; enabling restores ordinary recall. */
export function disableKnowledge(kind: KnowledgeObjectKind, id: string, opts: KnowledgeWriteOptions = {}): KnowledgeNode | KnowledgeEdge {
  return setStatus(kind, id, "disabled", opts, "disable");
}

/** Withdraws the object. It remains visible only to a controlled recovery path, never ordinary recall. */
export function revokeKnowledge(kind: KnowledgeObjectKind, id: string, opts: KnowledgeWriteOptions = {}): KnowledgeNode | KnowledgeEdge {
  return setStatus(kind, id, "revoked", opts, "revoke");
}

/** A logical delete: content and audit stay, ordinary recall and traversal stop. */
export function deleteKnowledge(kind: KnowledgeObjectKind, id: string, opts: KnowledgeWriteOptions = {}): KnowledgeNode | KnowledgeEdge {
  return setStatus(kind, id, "deleted", opts, "delete");
}

/** Re-enables a disabled object only. A revoked or deleted object needs `restoreKnowledge`. */
export function enableKnowledge(kind: KnowledgeObjectKind, id: string, opts: KnowledgeWriteOptions = {}): KnowledgeNode | KnowledgeEdge {
  const object = objectOf(kind, id);
  if (!object) throw new Error(`no such knowledge ${kind}`);
  if (object.status !== "disabled") throw new Error("only a disabled object can be enabled; restore a revoked or deleted one");
  return setStatus(kind, id, "active", opts, "enable");
}

/**
 * Recovery. The source, evidence and version are checked again; old permissions are never restored
 * implicitly. A node with no active evidence cannot be restored — that is the difference between
 * "paused" and "lost its source".
 */
export function restoreKnowledge(kind: KnowledgeObjectKind, id: string, opts: KnowledgeWriteOptions = {}): KnowledgeNode | KnowledgeEdge {
  const object = objectOf(kind, id);
  if (!object) throw new Error(`no such knowledge ${kind}`);
  const evidence = kind === "node" ? activeNodeEvidenceRaw(id) : activeEdgeEvidenceRaw(id);
  if (!evidence && !object.sourceRefs.length) throw new Error("no active evidence supports this object; re-check its source before restoring it");
  const next = setStatus(kind, id, "active", opts, "restore");
  if (kind === "node") syncLegacyVisibility(next as KnowledgeNode);
  return next;
}


interface MergeRow {
  id: string;
  source_id: string;
  target_id: string;
  scope: string;
  owner_id: string;
  aliases: string;
  snapshot: string;
  edges: string;
  status: string;
  reason: string;
  actor: string;
  created_at: number;
  updated_at: number;
}

interface MergeEdgeSnapshot {
  id: string;
  fromId: string;
  toId: string;
  relation: string;
  status: KnowledgeStatus;
  collidedWith?: string;
  movedEvidence?: string[];
}

function mergeRow(id: string): MergeRow | null {
  return handle().query("SELECT * FROM kag_merge WHERE id = ?").get(id) as MergeRow | null;
}

function toMerge(row: MergeRow): KnowledgeMergeRecord {
  return {
    id: row.id,
    sourceId: row.source_id,
    targetId: row.target_id,
    scope: row.scope,
    ownerId: row.owner_id,
    aliases: safeJson<string[]>(row.aliases, []),
    status: row.status === "split" ? "split" : "active",
    reason: row.reason,
    actor: row.actor,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function aliasKnowledgeNode(scope: string, norm: string): KnowledgeNode | null {
  for (const row of handle().query("SELECT * FROM kag_node WHERE scope = ? ORDER BY updated_at DESC LIMIT 2000").all(scope) as NodeRow[]) {
    const node = toNode(row);
    if (node.aliases.some((alias) => normalizeLabel(alias) === norm)) return node;
  }
  return null;
}

/** Exact match on the normal form, then on a stored alias. Never fuzzy: a similar title is a candidate. */
export function resolveKnowledgeNode(label: string, scope: string): KnowledgeNode | null {
  handle();
  const norm = normalizeLabel(label);
  if (!norm) return null;
  const direct = nodeByScopeNorm(scope, norm);
  if (direct) {
    if (direct.status === "superseded" && direct.supersedes) return nodeById(direct.supersedes) ?? direct;
    if (direct.status !== "deleted" && direct.status !== "revoked") return direct;
  }
  return aliasKnowledgeNode(scope, norm);
}

/** Adds an alias only when it does not already name another node in the same scope. */
export function addKnowledgeAlias(id: string, input: KnowledgeAliasInput): KnowledgeNode {
  handle();
  const now = input.now ?? Date.now();
  const node = nodeById(id);
  if (!node) throw new Error("no such knowledge node");
  if (input.expectedVersion !== undefined && node.version !== input.expectedVersion) throw versionConflict("node", id, input.expectedVersion, node.version);
  const alias = cleanLabel(input.alias);
  if (!alias) throw new Error("an alias needs a readable label");
  const norm = normalizeLabel(alias);
  if (!norm) throw new Error("an alias needs a readable label");
  if (norm === node.norm) return node;
  const clash = nodeByScopeNorm(node.scope, norm);
  if (clash && clash.id !== id) throw new Error("that alias already names another node in this scope");
  for (const row of handle().query("SELECT * FROM kag_node WHERE scope = ? ORDER BY updated_at DESC LIMIT 2000").all(node.scope) as NodeRow[]) {
    const other = toNode(row);
    if (other.id !== id && other.aliases.some((entry) => normalizeLabel(entry) === norm)) throw new Error("that alias already names another node in this scope");
  }
  if (node.aliases.some((entry) => normalizeLabel(entry) === norm)) return node;
  const next: KnowledgeNode = { ...node, aliases: [...node.aliases, alias].slice(-32), version: node.version + 1, updatedAt: now };
  handle().query("UPDATE kag_node SET aliases = ?, version = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next.aliases), next.version, now, id);
  writeRevision("node", id, next.version, "alias", input.actor, now, node, next);
  bumpEpoch("knowledge.node.alias");
  return next;
}

/**
 * An explicit, reversible merge of two entities. The source stays as a superseded object with all
 * of its evidence; target aliases and moved edges are recorded so a wrong merge can be split again.
 * A project boundary is never crossed and similar titles are never inferred to be the same entity.
 */
export function mergeKnowledgeNodes(input: KnowledgeMergeInput): KnowledgeMergeRecord {
  handle();
  if (input.confirm !== true) throw new Error("merging two knowledge objects needs explicit confirmation");
  if (!input.sourceId || !input.targetId || input.sourceId === input.targetId) throw new Error("a merge needs two different objects");
  const source = nodeById(input.sourceId);
  const target = nodeById(input.targetId);
  if (!source || !target) throw new Error("both knowledge objects must exist");
  if (source.scope !== target.scope || source.ownerId !== target.ownerId) throw new Error("knowledge objects in different scopes cannot be merged");
  if (source.visibility !== target.visibility) throw new Error("knowledge objects with different visibility cannot be merged");
  if (source.status !== "active" || target.status !== "active") throw new Error("only active knowledge objects can be merged");
  if (source.permissionVersion !== target.permissionVersion || source.sensitivity !== target.sensitivity || source.expiresAt !== target.expiresAt) {
    throw new Error("knowledge objects with different access terms cannot be merged");
  }
  if (source.kind === "claim" || source.kind === "event" || target.kind === "claim" || target.kind === "event") {
    throw new Error("claims and events are merged by correction, not by entity merge");
  }
  const now = input.now ?? Date.now();
  const targetBefore = target;
  const targetAliases = [...new Set([...target.aliases, source.label, ...source.aliases])].slice(-32);
  const addedAliases = targetAliases.filter((alias) => !target.aliases.includes(alias));
  const nextTarget: KnowledgeNode = { ...target, aliases: targetAliases, version: target.version + 1, updatedAt: now };
  handle().query("UPDATE kag_node SET aliases = ?, version = ?, updated_at = ?, legacy_managed = 0 WHERE id = ?").run(JSON.stringify(targetAliases), nextTarget.version, now, target.id);
  writeRevision("node", target.id, nextTarget.version, "merge-target", input.actor, now, targetBefore, nextTarget);

  const edgeSnapshots: MergeEdgeSnapshot[] = [];
  for (const row of handle().query("SELECT * FROM kag_edge WHERE from_id = ? OR to_id = ?").all(source.id, source.id) as EdgeRow[]) {
    const edge = toEdge(row);
    const fromId = edge.fromId === source.id ? target.id : edge.fromId;
    const toId = edge.toId === source.id ? target.id : edge.toId;
    if (fromId === toId) continue;
    const collision = handle().query("SELECT * FROM kag_edge WHERE from_id = ? AND to_id = ? AND relation = ? AND id <> ?")
      .get(fromId, toId, edge.relation, edge.id) as EdgeRow | null;
    if (collision) {
      const survivor = toEdge(collision);
      const moved = (handle().query("SELECT id FROM kag_evidence WHERE edge_id = ? AND status = 'active'").all(edge.id) as { id: string }[]).map((entry) => entry.id);
      for (const evidence of moved) handle().query("UPDATE kag_evidence SET edge_id = ?, updated_at = ? WHERE id = ?").run(survivor.id, now, evidence);
      handle().query("UPDATE kag_edge SET status = 'superseded', version = version + 1, updated_at = ? WHERE id = ?").run(now, edge.id);
      edgeSnapshots.push({ id: edge.id, fromId: edge.fromId, toId: edge.toId, relation: edge.relation, status: edge.status, collidedWith: survivor.id, movedEvidence: moved });
    } else {
      handle().query("UPDATE kag_edge SET from_id = ?, to_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(fromId, toId, now, edge.id);
      edgeSnapshots.push({ id: edge.id, fromId: edge.fromId, toId: edge.toId, relation: edge.relation, status: edge.status });
    }
    writeRevision("edge", edge.id, edge.version + 1, "merge", input.actor, now, edge, { ...edge, fromId, toId });
  }
  const merged: KnowledgeNode = { ...source, status: "superseded", supersedes: target.id, version: source.version + 1, updatedAt: now };
  handle().query("UPDATE kag_node SET status = 'superseded', supersedes = ?, version = ?, updated_at = ? WHERE id = ?").run(target.id, merged.version, now, source.id);
  writeRevision("node", source.id, merged.version, "merge", input.actor, now, source, merged);
  const id = `km_${randomBytes(6).toString("hex")}`;
  handle()
    .query("INSERT INTO kag_merge (id, source_id, target_id, scope, owner_id, aliases, snapshot, edges, status, reason, actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)")
    .run(
      id, source.id, target.id, source.scope, source.ownerId,
      JSON.stringify(targetAliases), JSON.stringify({ source, targetAliases: target.aliases, addedAliases }),
      JSON.stringify(edgeSnapshots), (input.reason ?? "explicit entity merge").slice(0, 200), input.actor?.device ?? "system", now, now,
    );
  bumpEpoch("knowledge.node.merge");
  return toMerge(mergeRow(id)!);
}

/** Undo one explicit merge: restore the source object and the exact endpoint/evidence mapping. */
export function splitKnowledgeNode(mergeId: string, opts: KnowledgeWriteOptions = {}): KnowledgeMergeRecord {
  handle();
  const row = mergeRow(mergeId);
  if (!row || row.status !== "active") throw new Error("no active merge with that id");
  const now = opts.now ?? Date.now();
  const snapshot = safeJson<{ source: KnowledgeNode; targetAliases: string[]; addedAliases?: string[] }>(row.snapshot, { source: null as unknown as KnowledgeNode, targetAliases: [], addedAliases: [] });
  const source = snapshot.source;
  const target = nodeById(row.target_id);
  const currentSource = nodeById(row.source_id);
  if (!source || !target || !currentSource) throw new Error("the merged objects no longer exist");
  if (currentSource.status === "revoked" || currentSource.status === "deleted" || target.status === "revoked" || target.status === "deleted") {
    throw new Error("a revoked or deleted object cannot be restored by splitting a merge");
  }
  const edges = safeJson<MergeEdgeSnapshot[]>(row.edges, []);
  for (const edge of edges) {
    if (edge.collidedWith) {
      for (const evidence of edge.movedEvidence ?? []) handle().query("UPDATE kag_evidence SET edge_id = ?, updated_at = ? WHERE id = ? AND edge_id = ?").run(edge.id, now, evidence, edge.collidedWith);
      handle().query("UPDATE kag_edge SET status = ?, version = version + 1, updated_at = ? WHERE id = ?").run(edge.status, now, edge.id);
    } else {
      handle().query("UPDATE kag_edge SET from_id = ?, to_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(edge.fromId, edge.toId, now, edge.id);
    }
  }
  const restored: KnowledgeNode = { ...source, status: "active", supersedes: null, version: source.version + 1, updatedAt: now };
  handle()
    .query(`UPDATE kag_node SET label = ?, norm = ?, kind = ?, aliases = ?, statement = ?, status = 'active', verification = ?,
      owner_id = ?, scope = ?, visibility = ?, permission_version = ?, sensitivity = ?, expires_at = ?, version = ?, updated_at = ?,
      valid_from = ?, valid_to = ?, supersedes = NULL, corrects = ?, derived_from = ?, source_refs = ?, legacy_managed = ? WHERE id = ?`)
    .run(
      restored.label, restored.norm, restored.kind, JSON.stringify(restored.aliases), restored.statement ? JSON.stringify(restored.statement) : "{}",
      restored.verification, restored.ownerId, restored.scope, restored.visibility, restored.permissionVersion, restored.sensitivity,
      restored.expiresAt, restored.version, now, restored.validFrom, restored.validTo, restored.corrects,
      JSON.stringify(restored.derivedFrom), JSON.stringify(restored.sourceRefs), restored.legacyManaged ? 1 : 0, restored.id,
    );
  const added = new Set(snapshot.addedAliases ?? []);
  const nextAliases = target.aliases.filter((alias) => !added.has(alias));
  handle().query("UPDATE kag_node SET aliases = ?, version = version + 1, updated_at = ? WHERE id = ?").run(JSON.stringify(nextAliases), now, target.id);
  writeRevision("node", source.id, restored.version, "split", opts.actor, now, source, restored);
  handle().query("UPDATE kag_merge SET status = 'split', updated_at = ? WHERE id = ?").run(now, mergeId);
  bumpEpoch("knowledge.node.split");
  return toMerge(mergeRow(mergeId)!);
}

/** The merge ledger for one object, or every merge when no id is given. */
export function knowledgeMerges(nodeId?: string): KnowledgeMergeRecord[] {
  handle();
  const rows = nodeId
    ? handle().query("SELECT * FROM kag_merge WHERE source_id = ? OR target_id = ? ORDER BY created_at DESC LIMIT 100").all(nodeId, nodeId) as MergeRow[]
    : handle().query("SELECT * FROM kag_merge ORDER BY created_at DESC LIMIT 200").all() as MergeRow[];
  return rows.map(toMerge);
}

/**
 * Permanent forget. The object, its evidence and its incident edges are removed; the audit records
 * that it was purged, not what it said. Requires an explicit `permanent: true`.
 */
export function purgeKnowledge(kind: KnowledgeObjectKind, id: string, opts: KnowledgeWriteOptions & { permanent?: boolean } = {}): boolean {
  handle();
  const object = objectOf(kind, id);
  if (!object) return false;
  if (opts.permanent !== true) throw new Error("permanent deletion needs explicit confirmation");
  const now = opts.now ?? Date.now();
  // Permanent forget removes the old content from the audit too: the ledger keeps that something was
  // purged and by whom, never the label or body it held.
  handle().query("UPDATE kag_revision SET before = NULL, after = NULL WHERE object_kind = ? AND object_id = ?").run(kind, id);
  writeRevision(kind, id, object.version + 1, "purge", opts.actor, now, null, { id, purged: true });
  if (kind === "node") {
    handle().query("DELETE FROM kag_evidence WHERE node_id = ?").run(id);
    for (const row of handle().query("SELECT * FROM kag_edge WHERE from_id = ? OR to_id = ?").all(id, id) as EdgeRow[]) {
      handle().query("DELETE FROM kag_evidence WHERE edge_id = ?").run(row.id);
      handle().query("DELETE FROM kag_edge WHERE id = ?").run(row.id);
      handle().query("UPDATE kag_revision SET before = NULL, after = NULL WHERE object_kind = 'edge' AND object_id = ?").run(row.id);
    }
    handle().query("DELETE FROM kag_node WHERE id = ?").run(id);
    // A merge ledger holds a full snapshot of both labels and edges. Permanent forget must not keep
    // that copy after the objects themselves are gone.
    handle().query("UPDATE kag_merge SET aliases = '[]', snapshot = '{}', edges = '[]' WHERE source_id = ? OR target_id = ?").run(id, id);
    try {
      handle().query("DELETE FROM kg_mention WHERE node_id = ?").run(id);
      handle().query("DELETE FROM kg_node WHERE id = ?").run(id);
    } catch {}
    invalidateDependents(id, "purged", opts.actor, now);
  } else {
    handle().query("DELETE FROM kag_evidence WHERE edge_id = ?").run(id);
    handle().query("DELETE FROM kag_edge WHERE id = ?").run(id);
    handle().query("UPDATE kag_merge SET snapshot = '{}', edges = '[]' WHERE edges LIKE ?").run(`%${id}%`);
    invalidateDependents(id, "purged", opts.actor, now);
  }
  bumpEpoch(`knowledge.${kind}.purge`);
  return true;
}

export interface KnowledgeNodePatch {
  label?: string;
  kind?: string;
  aliases?: string[];
  statement?: KnowledgeStatement | null;
  verification?: KnowledgeVerification;
  validFrom?: number | null;
  validTo?: number | null;
  sourceRefs?: KnowledgeSourceRef[];
  derivedFrom?: string[];
}

/** A versioned content correction. Dependants cannot keep answering from the old wording. */
export function editKnowledgeNode(id: string, patch: KnowledgeNodePatch, opts: KnowledgeWriteOptions = {}): KnowledgeNode {
  handle();
  const now = opts.now ?? Date.now();
  const current = nodeById(id);
  if (!current) throw new Error("no such knowledge node");
  if (opts.expectedVersion !== undefined && current.version !== opts.expectedVersion) throw versionConflict("node", id, opts.expectedVersion, current.version);
  const label = patch.label === undefined ? current.label : cleanLabel(patch.label);
  if (!label) throw new Error("a knowledge node needs a label");
  const norm = normalizeLabel(label);
  if (!norm) throw new Error("a knowledge node needs a readable label");
  const clash = nodeByScopeNorm(current.scope, norm);
  if (clash && clash.id !== id) throw new Error("a knowledge node with that name already exists in this scope");
  const aliases = patch.aliases
    ? [...new Set(patch.aliases.map(cleanLabel).filter(Boolean))].slice(-32)
    : [...new Set([...current.aliases, ...(patch.label !== undefined && current.label !== label ? [current.label] : [])])].slice(-32);
  const next: KnowledgeNode = {
    ...current,
    label,
    norm,
    kind: patch.kind?.trim() || current.kind,
    aliases,
    statement: patch.statement === undefined ? current.statement : cleanStatement(patch.statement),
    verification: patch.verification ?? current.verification,
    validFrom: patch.validFrom === undefined ? current.validFrom : patch.validFrom,
    validTo: patch.validTo === undefined ? current.validTo : patch.validTo,
    sourceRefs: patch.sourceRefs ? cleanRelations(patch.sourceRefs) : current.sourceRefs,
    derivedFrom: patch.derivedFrom ? cleanIds(patch.derivedFrom) : current.derivedFrom,
    version: current.version + 1,
    updatedAt: now,
  };
  handle()
    .query(
      `UPDATE kag_node SET label = ?, norm = ?, kind = ?, aliases = ?, statement = ?, verification = ?, valid_from = ?, valid_to = ?,
        source_refs = ?, derived_from = ?, version = ?, updated_at = ?, legacy_managed = 0 WHERE id = ?`,
    )
    .run(next.label, next.norm, next.kind, JSON.stringify(next.aliases), next.statement ? JSON.stringify(next.statement) : "{}", next.verification, next.validFrom, next.validTo,
      JSON.stringify(next.sourceRefs), JSON.stringify(next.derivedFrom), next.version, next.updatedAt, id);
  if (current.label !== label) {
    try {
      handle().query("UPDATE kg_node SET label = ?, norm = ?, aliases = ?, updated_at = ? WHERE id = ?").run(label, norm, JSON.stringify(aliases), now, id);
    } catch {}
  }
  writeRevision("node", id, next.version, "correct", opts.actor, now, current, next);
  invalidateDependents(id, "corrected", opts.actor, now);
  bumpEpoch("knowledge.node.correct");
  return next;
}

export interface KnowledgeCorrection {
  label: string;
  kind?: string;
  aliases?: string[];
  correction: string;
  verification?: KnowledgeVerification;
  sourceRefs?: KnowledgeSourceRef[];
  statement?: KnowledgeStatement | null;
  actor?: KnowledgeActor;
  now?: number;
  expectedVersion?: number;
}

/**
 * "It is not X; it is Y." The old claim is kept, marked superseded and rejected, and the new one is
 * a separate object that says what it corrects. Neither replaces the other's evidence.
 */
export function correctKnowledgeNode(oldId: string, input: KnowledgeCorrection): KnowledgeNode {
  const now = input.now ?? Date.now();
  const before = nodeById(oldId);
  if (!before) throw new Error("no such knowledge node");
  if (input.expectedVersion !== undefined && before.version !== input.expectedVersion) throw versionConflict("node", oldId, input.expectedVersion, before.version);
  const targetLabel = cleanLabel(input.label);
  if (!targetLabel) throw new Error("a correction needs a label");
  // The old object is closed first: a failure while creating the new one must not leave the old
  // claim reading as current.
  setStatus("node", oldId, "superseded", { now, actor: input.actor }, "supersede");
  handle()
    .query("UPDATE kag_node SET verification = 'rejected', version = version + 1, updated_at = ? WHERE id = ?")
    .run(now, oldId);
  writeRevision("node", oldId, (before.version + 2), "reject", input.actor, now, before, { ...before, status: "superseded", verification: "rejected" });
  const created = putKnowledgeNode(
    {
      label: targetLabel,
      kind: input.kind ?? before.kind,
      aliases: input.aliases,
      access: {
        ownerId: before.ownerId,
        scope: before.scope,
        visibility: before.visibility,
        permissionVersion: before.permissionVersion,
        sensitivity: before.sensitivity,
        expiresAt: before.expiresAt,
      },
      status: "active",
      verification: input.verification ?? "confirmed",
      corrects: oldId,
      derivedFrom: [oldId],
      sourceRefs: input.sourceRefs ?? before.sourceRefs,
      statement: input.statement === undefined ? before.statement : input.statement,
    },
    { now, actor: input.actor },
  );
  bumpEpoch("knowledge.node.correction");
  return created;
}

/** Marks every evidence row from a source invalid. Returns how many objects and pages it touched. */
export function invalidateKnowledgeSource(input: KnowledgeInvalidationInput, opts: Pick<KnowledgeWriteOptions, "now" | "actor"> = {}): KnowledgeInvalidationResult {
  handle();
  try {
    // Make sure the legacy concept evidence exists before it is invalidated; otherwise a note that
    // was never read through the graph would keep its old quote on the detail page.
    syncLegacyConcepts();
  } catch {}
  const now = opts.now ?? Date.now();
  const sourceId = bareId(input.sourceKind, input.sourceId);
  const reason = (input.reason ?? "source.invalid").slice(0, 80);
  const beforeRows = handle().query("SELECT * FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND status = 'active'").all(input.sourceKind, sourceId) as EvidenceRow[];
  for (const row of beforeRows) {
    handle().query("UPDATE kag_evidence SET status = 'invalid', updated_at = ? WHERE id = ?").run(now, row.id);
    writeRevision(row.node_id ? "node" : "edge", row.node_id ?? row.edge_id ?? row.id, 0, reason, opts.actor, now, toEvidence(row), { ...toEvidence(row), status: "invalid" });
  }
  const token = sourceToken(input.sourceKind, sourceId);
  const relatedTokens = (input.relatedSources ?? []).map((ref) => sourceToken(ref.kind, bareId(ref.kind, ref.id)));
  const tokens = new Set([token, ...relatedTokens]);
  const affected = new Set<string>();
  // An object whose only evidence came from this source is now unsupported. A legacy concept has no
  // source_refs at all, so this loop is what stops an invalidated note's concept from still listing.
  for (const nodeId of new Set(beforeRows.map((row) => row.node_id).filter((id): id is string => !!id))) {
    const node = nodeById(nodeId);
    if (!node || (node.status !== "active" && node.status !== "superseded")) continue;
    affected.add(node.id);
    if (activeNodeEvidenceRaw(node.id) > 0) continue;
    handle().query("UPDATE kag_node SET status = 'invalid', version = version + 1, updated_at = ? WHERE id = ?").run(now, node.id);
    writeRevision("node", node.id, node.version + 1, reason, opts.actor, now, node, { ...node, status: "invalid" });
    syncLegacyVisibility({ ...node, status: "invalid" });
  }
  for (const edgeId of new Set(beforeRows.map((row) => row.edge_id).filter((id): id is string => !!id))) {
    const edge = edgeById(edgeId);
    if (!edge || edge.status !== "active") continue;
    affected.add(edge.id);
    if (activeEdgeEvidenceRaw(edge.id) > 0) continue;
    handle().query("UPDATE kag_edge SET status = 'invalid', version = version + 1, updated_at = ? WHERE id = ?").run(now, edge.id);
    writeRevision("edge", edge.id, edge.version + 1, reason, opts.actor, now, edge, { ...edge, status: "invalid" });
  }
  for (const row of handle().query("SELECT * FROM kag_node WHERE source_refs <> '[]'").all() as NodeRow[]) {
    const node = toNode(row);
    if (!node.sourceRefs.some((ref) => tokens.has(sourceToken(ref.kind, bareId(ref.kind, ref.id))))) continue;
    affected.add(node.id);
    if (node.status !== "active" && node.status !== "superseded") continue;
    if (activeNodeEvidenceRaw(node.id) > 0) continue;
    handle().query("UPDATE kag_node SET status = 'invalid', version = version + 1, updated_at = ? WHERE id = ?").run(now, node.id);
    writeRevision("node", node.id, node.version + 1, reason, opts.actor, now, node, { ...node, status: "invalid" });
    syncLegacyVisibility({ ...node, status: "invalid" });
  }
  for (const row of handle().query("SELECT * FROM kag_edge WHERE source_refs <> '[]'").all() as EdgeRow[]) {
    const edge = toEdge(row);
    if (!edge.sourceRefs.some((ref) => tokens.has(sourceToken(ref.kind, bareId(ref.kind, ref.id))))) continue;
    affected.add(edge.id);
    if (edge.status !== "active") continue;
    if (activeEdgeEvidenceRaw(edge.id) > 0) continue;
    handle().query("UPDATE kag_edge SET status = 'invalid', version = version + 1, updated_at = ? WHERE id = ?").run(now, edge.id);
    writeRevision("edge", edge.id, edge.version + 1, reason, opts.actor, now, edge, { ...edge, status: "invalid" });
  }
  // The legacy concept table is what the old list and detail views read. Blanking the snippet there
  // is what stops a corrected note from reappearing as an old quote; the original values are kept in
  // the evidence locator so an explicit recovery can put them back.
  const legacySource = input.sourceKind === "note" ? "note" : input.sourceKind === "task" ? "task" : input.sourceKind === "source" ? "library" : null;
  if (legacySource) {
    const rows = handle().query("SELECT * FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND legacy = 1").all(input.sourceKind, sourceId) as EvidenceRow[];
    for (const row of rows) {
      const locator = safeJson<Record<string, unknown>>(row.locator, {});
      try {
        handle().query("UPDATE kg_mention SET snippet = '', weight = 0 WHERE node_id = ? AND source = ? AND ref = ?").run(row.node_id ?? "", legacySource, sourceId);
      } catch {}
      void locator;
    }
  }
  const related = input.relatedSources ?? [];
  const wikiPages = retirePageEvidence(
    (page, source) => {
      if (source.kind === input.sourceKind && source.id === sourceId) return true;
      if (!related.some((ref) => ref.kind === source.kind && ref.id === source.id)) return false;
      // An old migrated page cites only the task. Its body is a copy of the note, so a note
      // correction makes that revision stale even though the task still exists.
      return revisionOrigin(page.id, page.version) === "migrate";
    },
    now,
    `knowledge.${reason}`,
  );
  const epoch = bumpEpoch(reason);
  return {
    evidence: beforeRows.length,
    nodes: [...affected].filter((id) => !!nodeById(id)).length,
    edges: [...affected].filter((id) => !!edgeById(id)).length,
    wikiPages,
    epoch,
  };
}

/** Re-activates evidence from one source. Object status still needs an explicit restore. */
export function restoreKnowledgeSource(input: { sourceKind: KnowledgeSourceRef["kind"]; sourceId: string }, opts: Pick<KnowledgeWriteOptions, "now" | "actor"> = {}): number {
  handle();
  try {
    syncLegacyConcepts();
  } catch {}
  const now = opts.now ?? Date.now();
  const sourceId = bareId(input.sourceKind, input.sourceId);
  const rows = handle().query("SELECT * FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND status = 'invalid'").all(input.sourceKind, sourceId) as EvidenceRow[];
  for (const row of rows) {
    handle().query("UPDATE kag_evidence SET status = 'active', updated_at = ? WHERE id = ?").run(now, row.id);
    const evidence = toEvidence(row);
    writeRevision(row.node_id ? "node" : "edge", row.node_id ?? row.edge_id ?? row.id, 0, "restore-source", opts.actor, now, evidence, { ...evidence, status: "active" });
    const locator = safeJson<Record<string, unknown>>(row.locator, {});
    const legacySource = input.sourceKind === "note" ? "note" : input.sourceKind === "task" ? "task" : input.sourceKind === "source" ? "library" : null;
    if (legacySource && typeof locator.snippet === "string") {
      try {
        // A rebuild may already have replaced the old quote with the corrected text. Restoring a
        // source fills only the blanked row; it never overwrites newer extraction output.
        handle()
          .query(
            "UPDATE kg_mention SET snippet = CASE WHEN snippet = '' THEN ? ELSE snippet END, " +
              "title = CASE WHEN title = '' THEN ? ELSE title END, " +
              "weight = CASE WHEN weight = 0 THEN ? ELSE weight END " +
              "WHERE node_id = ? AND source = ? AND ref = ?",
          )
          .run(locator.snippet, typeof locator.title === "string" ? locator.title : "", typeof locator.weight === "number" ? locator.weight : 1, row.node_id ?? "", legacySource, sourceId);
      } catch {}
    }
  }
  bumpEpoch("knowledge.source.restore");
  return rows.length;
}

/* ── importing the existing concept index ──────────────────────────────── */

interface LegacyNodeRow {
  id: string;
  label: string;
  norm: string;
  kind: string;
  aliases: string;
  confirmed: number;
  pinned: number;
  hidden: number;
  created_at: number;
  updated_at: number;
}

interface LegacyMentionRow {
  node_id: string;
  source: string;
  ref: string;
  title: string;
  snippet: string;
  weight: number;
  origin: string;
  ts: number;
}

const LEGACY_SIG = "legacy_concept_sig";

/**
 * Brings `kg_node` into the graph once per visible change.
 *
 * A confirmed term is active. Only the default terms of an unanswered offer can be inferred.
 * Other automatic candidates remain outside ordinary recall. A node that was
 * changed through the graph API becomes `legacy_managed = 0`, so a later extraction pass cannot
 * quietly undo a person's correction.
 */
export function syncLegacyConcepts(now = Date.now()): { nodes: number; evidence: number; removed: number } {
  handle();
  let nodes = 0;
  let evidence = 0;
  let removed = 0;

  const nodeSig = handle().query("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS t FROM kg_node").get() as { c: number; t: number };
  const mentionSig = handle().query("SELECT COUNT(*) AS c, COALESCE(MAX(ts), 0) AS t FROM kg_mention").get() as { c: number; t: number };
  const defaults = handle().query(`SELECT d.node_id,d.task_id,d.thread_id FROM kg_default_keyword d
    JOIN kg_mention m ON m.source='task' AND m.ref=d.task_id AND m.node_id=d.node_id AND m.origin='auto' AND m.weight>0
    ORDER BY d.node_id,d.task_id`).all() as {node_id:string;task_id:string;thread_id:number}[];
  const inferred = new Set(defaults.map(d => d.node_id));
  const signature = `${nodeSig.c}:${nodeSig.t}:${mentionSig.c}:${mentionSig.t}:${createHash("sha256").update(JSON.stringify(defaults)).digest("hex")}`;
  if (meta(LEGACY_SIG) === signature) return { nodes: 0, evidence: 0, removed: 0 };
  const legacy = handle().query("SELECT * FROM kg_node").all() as LegacyNodeRow[];
  const mentions = handle().query("SELECT * FROM kg_mention").all() as LegacyMentionRow[];
  const run = handle().transaction(() => {
    const legacyIds = new Set<string>();
    for (const row of legacy) {
      legacyIds.add(row.id);
      const existing = nodeById(row.id);
      const status: KnowledgeStatus = row.hidden === 1 ? "disabled" : row.confirmed === 1 || inferred.has(row.id) ? "active" : "pending_review";
      const verification: KnowledgeVerification = row.confirmed === 1 ? "confirmed" : inferred.has(row.id) ? "inferred" : "proposed";
      const aliases = safeJson<string[]>(row.aliases, [row.label]);
      if (!existing) {
        recordInsert({
          id: row.id,
          label: row.label,
          kind: row.kind || "topic",
          aliases,
          statement: null,
          access: { ownerId: ownerId(), scope: personalScope(ownerId()), visibility: "private", permissionVersion: 1, sensitivity: "normal", expiresAt: null },
          status,
          verification,
          now,
          validFrom: row.created_at,
          validTo: null,
          supersedes: null,
          corrects: null,
          derivedFrom: [],
          sourceRefs: [],
          legacyManaged: true,
        });
        nodes += 1;
        continue;
      }
      if (existing.legacyManaged) {
        // A paused, revoked or invalidated node is a decision. Sync may not resurrect it.
        const preserve = !["active", "disabled", "pending_review"].includes(existing.status);
        const nextStatus = preserve ? existing.status : status;
        const nextVerification = preserve ? existing.verification : verification;
        if (existing.label !== row.label || existing.kind !== (row.kind || "topic") || existing.status !== nextStatus || existing.verification !== nextVerification ||
            JSON.stringify(existing.aliases) !== JSON.stringify(aliases)) {
          handle()
            .query("UPDATE kag_node SET label = ?, norm = ?, kind = ?, aliases = ?, status = ?, verification = ?, version = version + 1, updated_at = ? WHERE id = ?")
            .run(row.label, normalizeLabel(row.label), row.kind || "topic", JSON.stringify(aliases), nextStatus, nextVerification, now, row.id);
          nodes += 1;
        }
      }
    }
    for (const row of handle().query("SELECT id, derived_from FROM kag_node WHERE legacy_managed = 1").all() as { id: string; derived_from: string }[]) {
      if (legacyIds.has(row.id)) continue;
      handle().query("DELETE FROM kag_evidence WHERE node_id = ?").run(row.id);
      for (const edge of handle().query("SELECT id FROM kag_edge WHERE from_id = ? OR to_id = ?").all(row.id, row.id) as { id: string }[]) {
        handle().query("DELETE FROM kag_evidence WHERE edge_id = ?").run(edge.id);
        handle().query("DELETE FROM kag_edge WHERE id = ?").run(edge.id);
      }
      handle().query("DELETE FROM kag_node WHERE id = ?").run(row.id);
      removed += 1;
    }
    const wanted = new Set<string>();
    for (const row of mentions) {
      const node = nodeById(row.node_id);
      if (!node) continue;
      const sourceKind: KnowledgeSourceRef["kind"] = row.source === "note" ? "note" : row.source === "task" ? "task" : "source";
      const sourceId = row.ref;
      const id = `kx_${createHash("sha256").update(`\0${row.node_id}\0${sourceKind}\0${sourceId}\0`).digest("hex").slice(0, 24)}`;
      wanted.add(id);
      const exists = handle().query("SELECT id FROM kag_evidence WHERE id = ?").get(id);
      if (exists) continue;
      handle()
        .query(
          "INSERT OR IGNORE INTO kag_evidence (id, node_id, edge_id, source_kind, source_id, source_version, locator, status, legacy, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, '', ?, 'active', 1, ?, ?)",
        )
        .run(id, row.node_id, sourceKind, sourceId, JSON.stringify({ snippet: row.snippet, title: row.title, weight: row.weight, origin: row.origin }), row.ts, now);
      evidence += 1;
    }
    for (const row of handle().query("SELECT id FROM kag_evidence WHERE legacy = 1").all() as { id: string }[]) {
      if (wanted.has(row.id)) continue;
      handle().query("DELETE FROM kag_evidence WHERE id = ?").run(row.id);
      removed += 1;
    }
    setMeta(LEGACY_SIG, signature);
    // Read-through indexing must not invalidate the request which initiated it.
  });
  try {
    run();
  } catch (error) {
    unsupported = error instanceof Error ? error.message : String(error);
    throw error;
  }
  return { nodes, evidence, removed };
}

/** Called by `kgReset`: derived concept objects leave with the table they came from. */
export function resetLegacyConceptGraph(): void {
  handle();
  const run = handle().transaction(() => {
    for (const row of handle().query("SELECT id FROM kag_node WHERE legacy_managed = 1").all() as { id: string }[]) {
      handle().query("DELETE FROM kag_evidence WHERE node_id = ?").run(row.id);
      for (const edge of handle().query("SELECT id FROM kag_edge WHERE from_id = ? OR to_id = ?").all(row.id, row.id) as { id: string }[]) {
        handle().query("DELETE FROM kag_evidence WHERE edge_id = ?").run(edge.id);
        handle().query("DELETE FROM kag_edge WHERE id = ?").run(edge.id);
      }
      handle().query("DELETE FROM kag_node WHERE id = ?").run(row.id);
    }
    setMeta(LEGACY_SIG, "");
    bumpEpoch("knowledge.legacy.reset");
  });
  run();
}

/** Status of the graph twin of a legacy concept, for the old list/detail views. */
export function conceptGraphStates(ids: string[]): Map<string, { status: KnowledgeStatus; verification: KnowledgeVerification }> {
  const out = new Map<string, { status: KnowledgeStatus; verification: KnowledgeVerification }>();
  if (!ids.length) return out;
  try {
    syncLegacyConcepts();
  } catch {
    return out;
  }
  const marks = ids.map(() => "?").join(", ");
  const rows = handle().query(`SELECT id, status, verification FROM kag_node WHERE id IN (${marks})`).all(...ids) as { id: string; status: string; verification: string }[];
  for (const row of rows) out.set(row.id, { status: row.status as KnowledgeStatus, verification: row.verification as KnowledgeVerification });
  return out;
}

/**
 * The legacy mention keys whose graph evidence has been invalidated. `kg.ts` filters these before it
 * quotes a snippet: a corrected or withdrawn source must not reappear as an old quote.
 */
export function invalidConceptMentions(): Set<string> {
  const out = new Set<string>();
  try {
    syncLegacyConcepts();
  } catch {
    return out;
  }
  const rows = handle()
    .query("SELECT node_id, source_kind, source_id FROM kag_evidence WHERE legacy = 1 AND status = 'invalid' AND node_id IS NOT NULL")
    .all() as { node_id: string; source_kind: string; source_id: string }[];
  for (const row of rows) {
    const source = row.source_kind === "note" ? "note" : row.source_kind === "task" ? "task" : "library";
    out.add(`${row.node_id}\u0000${source}\u0000${row.source_id}`);
  }
  const stale = handle().query(`SELECT d.node_id,d.task_id FROM kg_default_keyword d
    JOIN kg_article_index a ON a.thread_id=d.thread_id LEFT JOIN library l ON l.id=a.source_id
    WHERE l.id IS NULL OR l.updated_at<>a.version OR json_extract(l.data,'$.articleMemory.status')='disabled'
      OR EXISTS (SELECT 1 FROM thread t WHERE t.id IN (a.thread_id,a.preview_id,a.abstract_id) AND t.delivery<>'sent')`).all() as {node_id:string;task_id:string}[];
  for (const row of stale) out.add(`${row.node_id}\u0000task\u0000${row.task_id}`);
  return out;
}

/** Reflect an edit made through the old concept API, and freeze it against the next extraction pass. */
export function mirrorLegacyConcept(id: string, patch: { label?: string; kind?: string; hidden?: boolean; confirmed?: boolean }, opts: Pick<KnowledgeWriteOptions, "now" | "actor"> = {}): void {
  try {
    handle();
    const node = nodeById(id);
    if (!node) return;
    const now = opts.now ?? Date.now();
    const label = patch.label === undefined ? node.label : cleanLabel(patch.label);
    if (!label) return;
    const status: KnowledgeStatus = patch.hidden === true ? "disabled" : patch.hidden === false
      ? (node.status === "disabled" ? "active" : node.status)
      : patch.confirmed === true ? "active" : patch.confirmed === false ? "pending_review" : node.status;
    const verification: KnowledgeVerification = patch.confirmed === true ? "confirmed" : patch.confirmed === false ? "proposed" : node.verification;
    if (label === node.label && status === node.status && verification === node.verification) return;
    handle()
      .query("UPDATE kag_node SET label = ?, norm = ?, status = ?, verification = ?, version = version + 1, updated_at = ?, legacy_managed = 0 WHERE id = ?")
      .run(label, normalizeLabel(label), status, verification, now, id);
    writeRevision("node", id, node.version + 1, "legacy-edit", opts.actor, now, node, { ...node, label, status, verification });
    invalidateDependents(id, "edited", opts.actor, now);
    bumpEpoch("knowledge.node.legacy-edit");
  } catch {}
}

/** The revision ledger for one knowledge object, newest first. */
export function knowledgeHistory(kind: KnowledgeObjectKind, id: string, limit = 20): { version: number; action: string; actor: string; at: number; before: string | null; after: string | null }[] {
  handle();
  return handle()
    .query("SELECT version, action, actor, at, before, after FROM kag_revision WHERE object_kind = ? AND object_id = ? ORDER BY at DESC, version DESC LIMIT ?")
    .all(kind, id, Math.max(1, Math.min(limit, 100))) as { version: number; action: string; actor: string; at: number; before: string | null; after: string | null }[];
}

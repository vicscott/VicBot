/**
 * Replays an archived `person.jsonl` through the real VicBot message store.
 *
 * The archive is untrusted input. This script reads it, validates every row, and writes only
 * through the same `personSaid` path used by the product. It never prints message text, quotes,
 * attachment names, prompts, or source paths. The report is aggregate counts, timings, and
 * mismatch counts.
 *
 * Safety boundary:
 * - a fresh temp HOME, VICBOT_HOME, and VICBOT_MEMORY_DIR are created for the process;
 * - the store is `:memory:`, so no local database is opened;
 * - credentials are removed from the environment and network access is refused;
 * - semantics are an offline fixture (stored frames are replayed, never re-decided);
 * - no daemon, worker, shell command, or remote request is started.
 *
 * Usage:
 *   bun scripts/replay-person.ts --input /path/to/person.jsonl
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { AttachmentRef, Frame, Quote } from "../src/types";
import type { Store } from "../src/store";

const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_ROWS = 20_000;
const MAX_TEXT_CHARS = 200_000;
const MAX_ATTACHMENTS_PER_ROW = 100;
const MAX_ID_CHARS = 200;

export interface ArchivedPersonRow {
  id: number;
  ts: number;
  author: "person";
  kind: "say";
  text: string;
  taskId: string | null;
  cardId: string | null;
  pointer: string | null;
  delivery: "sent";
  frame: Frame | null;
  traceId: string | null;
  conversationId: string | null;
  quote: Quote | null;
  attachments: AttachmentRef[] | null;
}

export interface ArchiveSummary {
  bytes: number;
  rows: number;
  uniqueRows: number;
  uniqueIds: number;
  duplicateIds: number;
  duplicateConflicts: number;
  addressedRows: number;
  standaloneRows: number;
  conversations: number;
  multiRowConversations: number;
  multiRowRows: number;
  maxConversationRows: number;
  followupFrames: number;
  followupConversations: number;
  frameRows: number;
  frameNullRows: number;
  attachmentRows: number;
  attachmentRefs: number;
  emptyAttachmentRows: number;
  quoteRows: number;
  traceRows: number;
  pointerMismatches: number;
  textChars: number;
}

export interface ParsedPersonArchive {
  rows: ArchivedPersonRow[];
  uniqueRows: ArchivedPersonRow[];
  summary: ArchiveSummary;
}

export interface ReplaySession {
  seen: Set<number>;
}

export interface ReplayPass {
  attempted: number;
  imported: number;
  skipped: number;
  shellsCreated: number;
  conversationBindings: number;
  ms: number;
  perRowMs: number[];
}

export interface RestorationCheck {
  ok: boolean;
  rowCount: number;
  expectedRowCount: number;
  orderMismatches: number;
  textMismatches: number;
  frameMismatches: number;
  attachmentMismatches: number;
  quoteMismatches: number;
  conversationMismatches: number;
  groupOrderMismatches: number;
  standaloneMismatches: number;
  conversationShells: number;
  taskRows: number;
  visibleRows: number;
  multiRowConversations: number;
  multiRowRows: number;
  followupFrames: number;
  followupConversations: number;
  timestampsRestored: number;
  traceIdsRestored: number;
  pointerRowsRestored: number;
}

export interface DuplicateCheck {
  ok: boolean;
  attempted: number;
  imported: number;
  skipped: number;
  ms: number;
  rowsBefore: number;
  rowsAfter: number;
  conversationsBefore: number;
  conversationsAfter: number;
  visibleBefore: number;
  visibleAfter: number;
}

export interface ReplayReport {
  ok: boolean;
  scenarios: { restoration: string; duplicateReplay: string; sameConversationFollowups: string };
  input: ArchiveSummary;
  isolation: {
    tempHome: boolean;
    tempVicbotHome: boolean;
    tempMemoryDir: boolean;
    inMemoryDatabase: boolean;
    credentialsCleared: number;
    networkAttempts: number;
    semanticCalls: number;
    daemonStarted: boolean;
    workerStarted: boolean;
  };
  restoration: RestorationCheck;
  duplicateReplay: DuplicateCheck;
  timings: {
    parseMs: number;
    importMs: number;
    duplicateReplayMs: number;
    verificationMs: number;
    totalMs: number;
    perRowP50Ms: number;
    perRowP95Ms: number;
    rowsPerSecond: number;
  };
  limitations: {
    taskRowsRestored: number;
    timestampsRestored: string;
    traceIdsRestored: string;
    pointerRowsRestored: string;
    attachmentBlobsAvailable: number;
    attachmentRefsRestored: number;
    crossProcessDuplicateProtection: string;
    quotedRowsRestored: string;
  };
  optimization: {
    id: string;
    evidence: Record<string, number | string>;
    recommendation: string;
  };
}

class ReplayInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayInputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeString(value: unknown, field: string, row: number, max = MAX_ID_CHARS): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !value.length || value.length > max) throw new ReplayInputError(`row ${row}: invalid ${field}`);
  return value;
}

function parseJsonField(value: unknown, field: string, row: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      throw new ReplayInputError(`row ${row}: invalid ${field} JSON`);
    }
  }
  return value;
}

function frameOf(value: unknown, row: number): Frame | null {
  const parsed = parseJsonField(value, "frame", row);
  if (parsed === null) return null;
  if (!isRecord(parsed)) throw new ReplayInputError(`row ${row}: invalid frame`);
  const decision = parsed.decision;
  const taskId = parsed.taskId;
  const reason = parsed.reason;
  const confidence = parsed.confidence;
  if (decision !== "continue" && decision !== "new" && decision !== "ack") throw new ReplayInputError(`row ${row}: invalid frame decision`);
  if (typeof taskId !== "string" || taskId.length > MAX_ID_CHARS) throw new ReplayInputError(`row ${row}: invalid frame task`);
  if (typeof reason !== "string" || reason.length > 80) throw new ReplayInputError(`row ${row}: invalid frame reason`);
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) throw new ReplayInputError(`row ${row}: invalid frame confidence`);
  return parsed as unknown as Frame;
}

function quoteOf(value: unknown, row: number): Quote | null {
  const parsed = parseJsonField(value, "quote", row);
  if (parsed === null) return null;
  if (!isRecord(parsed)) throw new ReplayInputError(`row ${row}: invalid quote`);
  if (typeof parsed.rowId !== "number" || !Number.isSafeInteger(parsed.rowId)) throw new ReplayInputError(`row ${row}: invalid quote row`);
  if (parsed.author !== "person" && parsed.author !== "host") throw new ReplayInputError(`row ${row}: invalid quote author`);
  if (parsed.taskId !== null && typeof parsed.taskId !== "string") throw new ReplayInputError(`row ${row}: invalid quote task`);
  if (typeof parsed.text !== "string") throw new ReplayInputError(`row ${row}: invalid quote text`);
  return parsed as unknown as Quote;
}

function attachmentsOf(value: unknown, row: number): AttachmentRef[] | null {
  const parsed = parseJsonField(value, "attachments", row);
  if (parsed === null) return null;
  if (!Array.isArray(parsed) || parsed.length > MAX_ATTACHMENTS_PER_ROW) throw new ReplayInputError(`row ${row}: invalid attachments`);
  for (const ref of parsed) {
    if (!isRecord(ref)) throw new ReplayInputError(`row ${row}: invalid attachment`);
    if (typeof ref.id !== "string" || typeof ref.name !== "string" || typeof ref.mime !== "string") throw new ReplayInputError(`row ${row}: invalid attachment metadata`);
    if (typeof ref.bytes !== "number" || typeof ref.status !== "string") throw new ReplayInputError(`row ${row}: invalid attachment size or status`);
  }
  return parsed as unknown as AttachmentRef[];
}

function rowOf(value: unknown, index: number): ArchivedPersonRow {
  if (!isRecord(value)) throw new ReplayInputError(`row ${index}: not an object`);
  if (!Number.isSafeInteger(value.id) || (value.id as number) < 1) throw new ReplayInputError(`row ${index}: invalid id`);
  if (!Number.isSafeInteger(value.ts) || (value.ts as number) < 1) throw new ReplayInputError(`row ${index}: invalid timestamp`);
  if (value.author !== "person" || value.kind !== "say" || value.delivery !== "sent") throw new ReplayInputError(`row ${index}: not a sent person message`);
  if (typeof value.text !== "string" || value.text.length > MAX_TEXT_CHARS) throw new ReplayInputError(`row ${index}: invalid text`);
  const taskId = safeString(value.task_id, "task_id", index);
  const conversationId = safeString(value.conversation_id, "conversation_id", index);
  if (taskId !== conversationId) throw new ReplayInputError(`row ${index}: task and conversation disagree`);
  const cardId = safeString(value.card_id, "card_id", index);
  const pointer = safeString(value.pointer, "pointer", index, 500);
  const traceId = safeString(value.trace_id, "trace_id", index);
  const frame = frameOf(value.frame, index);
  if (frame && conversationId && frame.taskId !== conversationId) throw new ReplayInputError(`row ${index}: frame addresses another conversation`);
  const quote = quoteOf(value.quote, index);
  const attachments = attachmentsOf(value.attachments, index);
  return {
    id: value.id as number,
    ts: value.ts as number,
    author: "person",
    kind: "say",
    text: value.text,
    taskId,
    cardId,
    pointer,
    delivery: "sent",
    frame,
    traceId,
    conversationId,
    quote,
    attachments,
  };
}

function rowFingerprint(row: ArchivedPersonRow): string {
  return JSON.stringify({
    ts: row.ts,
    author: row.author,
    kind: row.kind,
    text: row.text,
    taskId: row.taskId,
    cardId: row.cardId,
    pointer: row.pointer,
    delivery: row.delivery,
    frame: row.frame,
    traceId: row.traceId,
    conversationId: row.conversationId,
    quote: row.quote,
    attachments: row.attachments,
  });
}

function pointerFor(row: ArchivedPersonRow): string | null {
  return row.taskId ? `task:${row.taskId}` : null;
}

export function parsePersonArchive(raw: string, bytes = Buffer.byteLength(raw, "utf8")): ParsedPersonArchive {
  if (bytes > MAX_INPUT_BYTES) throw new ReplayInputError("input is larger than the replay limit");
  const lines = raw.split(/\r?\n/);
  const rows: ArchivedPersonRow[] = [];
  const byId = new Map<number, ArchivedPersonRow>();
  let parsedRows = 0;
  let duplicateIds = 0;
  let duplicateConflicts = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.trim()) continue;
    if (parsedRows >= MAX_ROWS) throw new ReplayInputError("input has more rows than the replay limit");
    parsedRows++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]!);
    } catch {
      throw new ReplayInputError(`row ${i + 1}: invalid JSON`);
    }
    const row = rowOf(parsed, i + 1);
    const previous = byId.get(row.id);
    if (previous) {
      duplicateIds++;
      if (rowFingerprint(previous) !== rowFingerprint(row)) {
        duplicateConflicts++;
        throw new ReplayInputError(`row ${i + 1}: duplicate id with different content`);
      }
      continue;
    }
    byId.set(row.id, row);
    rows.push(row);
  }
  if (!rows.length) throw new ReplayInputError("input has no person rows");

  const groups = new Map<string, ArchivedPersonRow[]>();
  const standalone: ArchivedPersonRow[] = [];
  let pointerMismatches = 0;
  let followupFrames = 0;
  let frameRows = 0;
  let attachmentRows = 0;
  let attachmentRefs = 0;
  let emptyAttachmentRows = 0;
  let quoteRows = 0;
  let traceRows = 0;
  let textChars = 0;
  for (const row of rows) {
    if (row.conversationId) {
      const group = groups.get(row.conversationId);
      if (group) group.push(row);
      else groups.set(row.conversationId, [row]);
    } else standalone.push(row);
    if (row.frame) {
      frameRows++;
      if (row.frame.decision === "continue") followupFrames++;
    }
    if (row.attachments) {
      attachmentRows++;
      attachmentRefs += row.attachments.length;
      if (!row.attachments.length) emptyAttachmentRows++;
    }
    if (row.quote) quoteRows++;
    if (row.traceId) traceRows++;
    if (row.pointer !== pointerFor(row)) pointerMismatches++;
    textChars += row.text.length;
  }
  let multiRowConversations = 0;
  let multiRowRows = 0;
  let maxConversationRows = 0;
  let followupConversations = 0;
  for (const group of groups.values()) {
    maxConversationRows = Math.max(maxConversationRows, group.length);
    if (group.length > 1) {
      multiRowConversations++;
      multiRowRows += group.length;
    }
    if (group.some((row) => row.frame?.decision === "continue")) followupConversations++;
  }
  const addressedRows = rows.length - standalone.length;
  return {
    rows,
    uniqueRows: rows,
    summary: {
      bytes,
      rows: rows.length + duplicateIds,
      uniqueRows: rows.length,
      uniqueIds: byId.size,
      duplicateIds,
      duplicateConflicts,
      addressedRows,
      standaloneRows: standalone.length,
      conversations: groups.size,
      multiRowConversations,
      multiRowRows,
      maxConversationRows,
      followupFrames,
      followupConversations,
      frameRows,
      frameNullRows: rows.length - frameRows,
      attachmentRows,
      attachmentRefs,
      emptyAttachmentRows,
      quoteRows,
      traceRows,
      pointerMismatches,
      textChars,
    },
  };
}

export function loadPersonArchive(path: string): ParsedPersonArchive {
  if (!existsSync(path) || !statSync(path).isFile()) throw new ReplayInputError("input is not a readable file");
  const bytes = statSync(path).size;
  if (bytes > MAX_INPUT_BYTES) throw new ReplayInputError("input is larger than the replay limit");
  return parsePersonArchive(readFileSync(path, "utf8"), bytes);
}

export function createReplaySession(): ReplaySession {
  return { seen: new Set<number>() };
}

function ensureConversationShell(store: Store, conversationId: string, createdAt: number): boolean {
  const result = store.db
    .query("INSERT OR IGNORE INTO conversations(id,kind,created_at,owner_scope) VALUES(?,'standalone',?,'workspace')")
    .run(conversationId, createdAt);
  return result.changes === 1;
}

export async function replayParsedArchive(store: Store, archive: ParsedPersonArchive, session = createReplaySession()): Promise<ReplayPass> {
  const { personSaid } = await import("../src/engine/host");
  const started = performance.now();
  const perRowMs: number[] = [];
  let imported = 0;
  let skipped = 0;
  let shellsCreated = 0;
  let conversationBindings = 0;
  for (const row of archive.uniqueRows) {
    if (session.seen.has(row.id)) {
      skipped++;
      continue;
    }
    const rowStart = performance.now();
    if (row.conversationId) {
      if (ensureConversationShell(store, row.conversationId, row.ts)) shellsCreated++;
    }
    const written = personSaid(row.text, row.conversationId, row.quote, row.frame, row.attachments);
    if (row.conversationId) {
      const bound = store.db
        .query("UPDATE thread SET conversation_id=? WHERE id=? AND conversation_id IS NULL")
        .run(row.conversationId, written.id);
      conversationBindings += bound.changes;
    }
    session.seen.add(row.id);
    imported++;
    perRowMs.push(performance.now() - rowStart);
  }
  return {
    attempted: archive.uniqueRows.length,
    imported,
    skipped,
    shellsCreated,
    conversationBindings,
    ms: performance.now() - started,
    perRowMs,
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
}

function countRow(store: Store, sql: string): number {
  return Number((store.db.query(sql).get() as { n: number }).n);
}

export function verifyRestoration(store: Store, archive: ParsedPersonArchive): RestorationCheck {
  const expected = archive.uniqueRows;
  const actual = store.thread(0, expected.length + 10);
  let orderMismatches = 0;
  let textMismatches = 0;
  let frameMismatches = 0;
  let attachmentMismatches = 0;
  let quoteMismatches = 0;
  let conversationMismatches = 0;
  let timestampsRestored = 0;
  let traceIdsRestored = 0;
  let pointerRowsRestored = 0;
  const limit = Math.min(actual.length, expected.length);
  for (let i = 0; i < limit; i++) {
    const wanted = expected[i]!;
    const got = actual[i]!;
    if (got.author !== "person" || got.kind !== "say" || got.delivery !== "sent" || got.taskId !== wanted.conversationId) orderMismatches++;
    if (got.text !== wanted.text) textMismatches++;
    if (!sameJson(got.frame, wanted.frame)) frameMismatches++;
    if (!sameJson(got.attachments, wanted.attachments)) attachmentMismatches++;
    if (!sameJson(got.quote, wanted.quote)) quoteMismatches++;
    if ((got.conversationId ?? null) !== wanted.conversationId) conversationMismatches++;
    if (got.ts === wanted.ts) timestampsRestored++;
    if (wanted.traceId && (got.traceId ?? null) === wanted.traceId) traceIdsRestored++;
    if ((got.pointer ?? null) === wanted.pointer) pointerRowsRestored++;
  }

  const groups = new Map<string, ArchivedPersonRow[]>();
  const standalone: ArchivedPersonRow[] = [];
  for (const row of expected) {
    if (!row.conversationId) {
      standalone.push(row);
      continue;
    }
    const group = groups.get(row.conversationId);
    if (group) group.push(row);
    else groups.set(row.conversationId, [row]);
  }

  let groupOrderMismatches = 0;
  for (const [conversationId, wanted] of groups) {
    const rows = store.conversationRows(conversationId, 0, wanted.length + 1);
    if (rows.length !== wanted.length) {
      groupOrderMismatches++;
      continue;
    }
    for (let i = 0; i < wanted.length; i++) {
      if (rows[i]!.taskId !== wanted[i]!.conversationId || rows[i]!.text !== wanted[i]!.text) {
        groupOrderMismatches++;
        break;
      }
    }
  }
  const actualStandalone = actual.filter((row) => row.taskId === null && (row.conversationId ?? null) === null);
  let standaloneMismatches = 0;
  if (actualStandalone.length !== standalone.length) standaloneMismatches++;
  else {
    for (let i = 0; i < standalone.length; i++) {
      if (actualStandalone[i]!.text !== standalone[i]!.text) {
        standaloneMismatches++;
        break;
      }
    }
  }

  const conversationShells = countRow(store, "SELECT COUNT(*) AS n FROM conversations");
  const taskRows = countRow(store, "SELECT COUNT(*) AS n FROM tasks");
  const visibleRows = countRow(store, "SELECT COUNT(*) AS n FROM visible_thread");
  const followupFrames = expected.filter((row) => row.frame?.decision === "continue").length;
  const followupConversations = [...groups.values()].filter((group) => group.some((row) => row.frame?.decision === "continue")).length;
  const multiRowGroups = [...groups.values()].filter((group) => group.length > 1);
  const ok =
    actual.length === expected.length &&
    orderMismatches === 0 &&
    textMismatches === 0 &&
    frameMismatches === 0 &&
    attachmentMismatches === 0 &&
    quoteMismatches === 0 &&
    conversationMismatches === 0 &&
    groupOrderMismatches === 0 &&
    standaloneMismatches === 0 &&
    conversationShells === groups.size &&
    taskRows === 0 &&
    visibleRows === expected.length;
  return {
    ok,
    rowCount: actual.length,
    expectedRowCount: expected.length,
    orderMismatches,
    textMismatches,
    frameMismatches,
    attachmentMismatches,
    quoteMismatches,
    conversationMismatches,
    groupOrderMismatches,
    standaloneMismatches,
    conversationShells,
    taskRows,
    visibleRows,
    multiRowConversations: multiRowGroups.length,
    multiRowRows: multiRowGroups.reduce((sum, group) => sum + group.length, 0),
    followupFrames,
    followupConversations,
    timestampsRestored,
    traceIdsRestored,
    pointerRowsRestored,
  };
}

function storeCounts(store: Store): { rows: number; conversations: number; visible: number } {
  return {
    rows: countRow(store, "SELECT COUNT(*) AS n FROM thread"),
    conversations: countRow(store, "SELECT COUNT(*) AS n FROM conversations"),
    visible: countRow(store, "SELECT COUNT(*) AS n FROM visible_thread"),
  };
}

export async function verifyDuplicateReplay(store: Store, archive: ParsedPersonArchive, session: ReplaySession): Promise<DuplicateCheck> {
  const before = storeCounts(store);
  const second = await replayParsedArchive(store, archive, session);
  const after = storeCounts(store);
  return {
    ok:
      second.imported === 0 &&
      second.skipped === archive.uniqueRows.length &&
      second.shellsCreated === 0 &&
      second.conversationBindings === 0 &&
      before.rows === after.rows &&
      before.conversations === after.conversations &&
      before.visible === after.visible,
    attempted: second.attempted,
    imported: second.imported,
    skipped: second.skipped,
    ms: second.ms,
    rowsBefore: before.rows,
    rowsAfter: after.rows,
    conversationsBefore: before.conversations,
    conversationsAfter: after.conversations,
    visibleBefore: before.visible,
    visibleAfter: after.visible,
  };
}

function underTemp(path: string): boolean {
  const root = resolve(tmpdir());
  const candidate = resolve(path);
  return candidate === root || candidate.startsWith(root + sep);
}

interface Isolation {
  credentialsCleared: number;
  restore: () => void;
}

function setupIsolation(): { root: string; home: string; vicbotHome: string; memoryDir: string; isolation: Isolation } {
  const root = mkdtempSync(join(tmpdir(), "vicbot-replay-person-"));
  const home = join(root, "home");
  const vicbotHome = join(root, "vicbot");
  const memoryDir = join(root, "memory");
  mkdirSync(home, { recursive: true });
  mkdirSync(vicbotHome, { recursive: true });
  mkdirSync(memoryDir, { recursive: true });
  const saved = new Map<string, string | undefined>();
  const set = (name: string, value: string) => {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    process.env[name] = value;
  };
  const sensitive = new Set<string>();
  for (const name of Object.keys(process.env)) {
    if (/(?:TOKEN|SECRET|PASSWORD|CREDENTIALS?|PRIVATE_KEY|API_KEY)$/i.test(name)) sensitive.add(name);
  }
  for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "PI_API_KEY", "TELEGRAM_BOT_TOKEN", "GITHUB_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
    if (name in process.env) sensitive.add(name);
  }
  for (const name of sensitive) {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    delete process.env[name];
  }
  set("HOME", home);
  set("VICBOT_HOME", vicbotHome);
  set("VICBOT_MEMORY_DIR", memoryDir);
  set("VICBOT_HARNESSES", "null");
  set("VICBOT_CONCURRENCY", "1");
  set("VICBOT_NULL_DELAY_MS", "0");
  set("VICBOT_SEMANTIC_FIXTURE", "1");
  const restore = () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, home, vicbotHome, memoryDir, isolation: { credentialsCleared: sensitive.size, restore } };
}

function installNetworkGuard(): { attempts: () => number; restore: () => void } {
  const original = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (() => {
    attempts++;
    throw new Error("network access is disabled during replay");
  }) as unknown as typeof fetch;
  return {
    attempts: () => attempts,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function installOfflineSemantics(): Promise<{ calls: () => number }> {
  const { setSemanticServiceForTest } = await import("../src/semantics");
  const { SemanticService } = await import("../src/semantics/service");
  let calls = 0;
  setSemanticServiceForTest(
    new SemanticService({
      cacheTtlMs: 0,
      provider: {
        id: "replay-offline",
        async run() {
          calls++;
          return {
            model: "offline",
            output: {
              language: "en",
              intents: [{ kind: "smalltalk", confidence: 0.9 }],
              entities: [],
              references: [],
              relation: "new",
              informationNeed: "replayed message",
              freshness: "none",
              conditions: [],
              needsClarification: false,
              clarification: null,
              capabilityIds: [],
              execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
            },
          };
        },
      },
    }),
  );
  return { calls: () => calls };
}

function reportFor(
  archive: ParsedPersonArchive,
  pass: ReplayPass,
  restoration: RestorationCheck,
  duplicate: DuplicateCheck,
  isolation: { credentialsCleared: number; networkAttempts: number; semanticCalls: number; tempHome: boolean; tempVicbotHome: boolean; tempMemoryDir: boolean },
  timings: ReplayReport["timings"],
): ReplayReport {
  const limitations: ReplayReport["limitations"] = {
    taskRowsRestored: restoration.taskRows,
    timestampsRestored: `${restoration.timestampsRestored}/${restoration.expectedRowCount}`,
    traceIdsRestored: `${restoration.traceIdsRestored}/${archive.summary.traceRows}`,
    pointerRowsRestored: `${restoration.pointerRowsRestored}/${restoration.expectedRowCount}`,
    attachmentBlobsAvailable: 0,
    attachmentRefsRestored: archive.summary.attachmentRefs,
    crossProcessDuplicateProtection: "none (dedupe is per replay session)",
    quotedRowsRestored: `${archive.summary.quoteRows - restoration.quoteMismatches}/${archive.summary.quoteRows}`,
  };
  const report: ReplayReport = {
    ok: false,
    scenarios: {
      restoration: "all unique rows, original order, conversation grouping, frames and attachment metadata",
      duplicateReplay: "second pass in the same session must write nothing",
      sameConversationFollowups: "per-conversation sequence for interleaved multi-row conversations",
    },
    input: archive.summary,
    isolation: {
      tempHome: isolation.tempHome,
      tempVicbotHome: isolation.tempVicbotHome,
      tempMemoryDir: isolation.tempMemoryDir,
      inMemoryDatabase: true,
      credentialsCleared: isolation.credentialsCleared,
      networkAttempts: isolation.networkAttempts,
      semanticCalls: isolation.semanticCalls,
      daemonStarted: false,
      workerStarted: false,
    },
    restoration,
    duplicateReplay: duplicate,
    timings,
    limitations,
    optimization: {
      id: "durable-replay-provenance",
      evidence: {
        archivedRows: archive.summary.uniqueRows,
        duplicateArchivedIds: archive.summary.duplicateIds,
        rowsRewrittenByDuplicatePass: duplicate.imported,
        timestampsRestored: restoration.timestampsRestored,
        traceIdsRestored: restoration.traceIdsRestored,
        pointerRowsRestored: restoration.pointerRowsRestored,
        attachmentRefsWithoutBlobs: archive.summary.attachmentRefs,
        importMs: Math.round(pass.ms),
      },
      recommendation:
        "Add an optional source row id plus occurred-at/source-trace fields to the person intake path, or a unique (snapshot, row id) provenance index on thread. That makes restoration byte-faithful and idempotent across processes instead of only within one replay session; the local archive has no duplicate ids, so the second full pass currently costs one skipped lookup per row but a fresh store would import all rows again.",
    },
  };
  report.ok =
    restoration.ok &&
    duplicate.ok &&
    report.isolation.tempHome &&
    report.isolation.tempVicbotHome &&
    report.isolation.tempMemoryDir &&
    report.isolation.networkAttempts === 0 &&
    report.isolation.semanticCalls === 0;
  return report;
}

export async function runReplay(inputPath: string): Promise<ReplayReport> {
  const started = performance.now();
  const env = setupIsolation();
  const network = installNetworkGuard();
  try {
    const parseStart = performance.now();
    const archive = loadPersonArchive(inputPath);
    const parseMs = performance.now() - parseStart;
    const { Store, useStore } = await import("../src/store");
    const store = useStore(new Store(":memory:"));
    try {
      const fixture = await installOfflineSemantics();
      const session = createReplaySession();
      const pass = await replayParsedArchive(store, archive, session);
      const verifyStart = performance.now();
      const restoration = verifyRestoration(store, archive);
      const duplicate = await verifyDuplicateReplay(store, archive, session);
      const verificationMs = performance.now() - verifyStart;
      const timings = {
        parseMs,
        importMs: pass.ms,
        duplicateReplayMs: duplicate.ms,
        verificationMs,
        totalMs: performance.now() - started,
        perRowP50Ms: percentile(pass.perRowMs, 0.5),
        perRowP95Ms: percentile(pass.perRowMs, 0.95),
        rowsPerSecond: pass.ms > 0 ? (pass.imported * 1000) / pass.ms : 0,
      };
      return reportFor(
        archive,
        pass,
        restoration,
        duplicate,
        {
          credentialsCleared: env.isolation.credentialsCleared,
          networkAttempts: network.attempts(),
          semanticCalls: fixture.calls(),
          tempHome: underTemp(env.home),
          tempVicbotHome: underTemp(env.vicbotHome),
          tempMemoryDir: underTemp(env.memoryDir),
        },
        timings,
      );
    } finally {
      store.close();
    }
  } finally {
    network.restore();
    env.isolation.restore();
  }
}

function parseArgs(argv: string[]): string {
  let input: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") throw new ReplayInputError("usage: bun scripts/replay-person.ts --input /path/to/person.jsonl");
    if (arg === "--input") {
      input = argv[++i];
      continue;
    }
    if (arg.startsWith("--input=")) {
      input = arg.slice("--input=".length);
      continue;
    }
    throw new ReplayInputError("unknown argument");
  }
  if (!input) throw new ReplayInputError("usage: bun scripts/replay-person.ts --input /path/to/person.jsonl");
  return input;
}

async function main(): Promise<void> {
  let input: string;
  try {
    input = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof ReplayInputError ? error.message : "replay refused");
    process.exitCode = 2;
    return;
  }
  try {
    const report = await runReplay(input);
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        error: error instanceof ReplayInputError ? error.message : error instanceof Error ? error.name : "replay failed",
      }),
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();

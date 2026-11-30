import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";
import { LOG_FILE, LOG_MAX_FILES, VERSION } from "./config";
import { harnessHealth } from "./harness/health";
import { harnesses } from "./harness/registry";
import { redactText, sanitizeDetails, type LogDetails } from "./log";
import { db } from "./store";
import type { SystemHarness, SystemLogEntry, SystemLogView, SystemView } from "./types";
import { dailyCapState } from "./usage";

/**
 * Read-only operational health for the daemon.
 *
 * The view is an allowlist: version and runtime identity, byte sizes, live record counts, harness
 * state and today's spend. It carries no absolute paths, environment values, prompts, message text,
 * report text or tokens. The log tail is a separate full-scope route: the record was already
 * sanitized at write time, and it is sanitized again here on read, so a hand-edited or older file
 * cannot bypass the allowlist.
 */

/** Read at most this much of the newest log file. Older bytes are reported as truncated. */
const LOG_TAIL_BYTES = 256 * 1024;
export const SYSTEM_LOG_DEFAULT = 50;
export const SYSTEM_LOG_MAX = 200;

/** A client-facing refusal; `status` is applied by the server's api wrapper. */
export class SystemLogError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SystemLogError";
  }
}

/** Size of a regular, non-symlinked file; null when it is missing or anything else. */
function regularSize(path: string): number | null {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() ? stat.size : null;
  } catch {
    return null;
  }
}

function logFileCount(): number {
  let count = 0;
  for (let index = 0; index <= LOG_MAX_FILES; index += 1) {
    const path = index === 0 ? LOG_FILE : `${LOG_FILE}.${index}`;
    if (regularSize(path) !== null) count += 1;
  }
  return count;
}

/** The daemon and its harnesses as they stand right now. */
export function systemView(now = Date.now()): SystemView {
  const store = db();
  const inMemory = store.path === ":memory:";
  const harness: SystemHarness[] = harnesses().map((h) => {
    const health = harnessHealth(h, now);
    return {
      id: h.manifest.id,
      name: h.manifest.name,
      available: h.available && health.state !== "blocked",
      probeAvailable: h.available,
      state: health.state,
      retryAt: health.retryAt,
      problem: health.problem,
    };
  });
  const memory = process.memoryUsage();
  const uptimeSec = Math.round(process.uptime());
  return {
    version: VERSION,
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    mode: process.env.VICBOT_DEV === "1" ? "development" : "production",
    startedAt: now - uptimeSec * 1000,
    uptimeSec,
    time: now,
    memory: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal },
    storage: {
      databaseBytes: inMemory ? null : regularSize(store.path),
      walBytes: inMemory ? null : regularSize(`${store.path}-wal`),
      logBytes: regularSize(LOG_FILE),
      logFiles: logFileCount(),
    },
    counts: store.systemCounts(now),
    harness,
    dailyCap: dailyCapState(now),
  };
}

/** Parse a bounded line count; invalid text is a client error, out-of-range values clamp. */
export function logLimit(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined || raw === "") return SYSTEM_LOG_DEFAULT;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) throw new SystemLogError(400, "limit must be a number");
  return Math.min(SYSTEM_LOG_MAX, Math.max(1, Math.trunc(n)));
}

interface RawTail {
  data: Buffer;
  /** Bytes skipped before the first byte in `data`; non-zero means the first line may be partial. */
  offset: number;
}

/** The newest bytes of a regular, non-symlinked file. Null when the file cannot be read safely. */
function readTail(file: string, maxBytes: number): RawTail | null {
  let size: number;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    size = stat.size;
  } catch {
    return null;
  }
  const offset = Math.max(0, size - maxBytes);
  const length = size - offset;
  let fd: number;
  const flags = constants.O_RDONLY | ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  try {
    fd = openSync(file, flags);
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    return { data: buffer.subarray(0, read), offset };
  } finally {
    closeSync(fd);
  }
}

/** One log record, rebuilt through the same allowlist and redaction used at write time. */
function logEntry(line: string): SystemLogEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const level = record.level === "info" || record.level === "warn" || record.level === "error" ? record.level : null;
  const ts = typeof record.ts === "string" && Number.isFinite(Date.parse(record.ts)) ? record.ts : null;
  const event = typeof record.event === "string" ? redactText(record.event).slice(0, 80) : "";
  if (!level || !ts || !event) return null;
  const version = typeof record.version === "string" ? redactText(record.version).slice(0, 40) : null;
  const pid = typeof record.pid === "number" && Number.isInteger(record.pid) ? record.pid : null;
  const details = sanitizeDetails(
    record.details && typeof record.details === "object" && !Array.isArray(record.details) ? (record.details as LogDetails) : {},
  );
  const clean: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === "string" || typeof value === "number") clean[key] = value;
  }
  return { ts, level, event, version, pid, details: clean };
}

/**
 * The newest log records, newest first. Only the active file is read; rotation keeps the older
 * files on disk for the operator. Malformed lines are counted, never returned.
 */
export function logTail(limitRaw: string | number | null | undefined, file = LOG_FILE): SystemLogView {
  const limit = logLimit(limitRaw);
  const tail = readTail(file, LOG_TAIL_BYTES);
  if (!tail) return { entries: [], limit, exists: false, truncated: false, malformed: 0 };
  const lines = tail.data.toString("utf8").split("\n");
  // A non-zero offset can start mid-line; that fragment is not a complete record.
  if (tail.offset > 0) lines.shift();
  const entries: SystemLogEntry[] = [];
  let malformed = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = logEntry(line);
    if (entry) entries.push(entry);
    else malformed += 1;
  }
  return {
    entries: entries.slice(-limit).reverse(),
    limit,
    exists: true,
    truncated: tail.offset > 0 || entries.length > limit,
    malformed,
  };
}

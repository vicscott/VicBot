import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LOCK_PATH } from "../config";

/** The error a second daemon exits with (see cli.ts) when another process owns the data directory. */
export class AlreadyRunning extends Error {
  readonly exitCode = 2;

  constructor(readonly path: string) {
    super(`another VicBot daemon already owns ${path}`);
    this.name = "AlreadyRunning";
  }
}

export interface DaemonLock {
  readonly path: string;
  release(): void;
}

function busy(err: unknown): boolean {
  const e = err as { code?: string; errno?: number };
  return e.code === "SQLITE_BUSY" || e.code === "SQLITE_BUSY_SNAPSHOT" || e.errno === 5;
}

/**
 * One daemon per data directory. The lock is an open SQLite write transaction on a dedicated file:
 * the OS releases it when the process dies (including SIGKILL), so a stale lock cannot block a restart.
 * It is acquired before any recovery or mutation of the main database.
 *
 * BEGIN IMMEDIATE (RESERVED), not BEGIN EXCLUSIVE: with EXCLUSIVE, two processes starting at the same
 * instant can both fail the SHARED-to-EXCLUSIVE promotion and both report "already running" with no
 * owner. IMMEDIATE admits exactly one writer.
 */
export function acquireLock(path = LOCK_PATH): DaemonLock {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  try {
    // Wait for nothing: if the write lock is taken, fail now instead of hanging the boot.
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN IMMEDIATE");
  } catch (err) {
    try {
      db.close();
    } catch {}
    if (busy(err)) throw new AlreadyRunning(path);
    throw err;
  }
  let held = true;
  return {
    path,
    release() {
      if (!held) return;
      held = false;
      try {
        db.exec("ROLLBACK");
      } catch {}
      try {
        db.close();
      } catch {}
    },
  };
}

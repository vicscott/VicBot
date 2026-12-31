import { db } from "../store";
import { compareLegacyLongNotes, selectedLongNoteBackend, type LongNoteBackend } from "../wake/long-note-sqlite";
import { memoryDir } from "../wake/memory";

export * from "./core";
export * from "./topic";

export interface MemoryAuthorityAudit {
  root: string;
  longNoteBackend: LongNoteBackend;
  legacyNotesInSync: boolean;
  legacyDifferences: string[];
  objects: number;
  revisions: number;
  heads: number;
  dependencies: {
    total: number;
    valid: number;
    stale: number;
    blocked: number;
  };
}

/**
 * Inspects the current store's ADR-23 ~ ADR-25 authority state: active long-note backend,
 * parity with legacy disk mirrors, and live version/dependency graph counts.
 */
export function auditMemoryAuthority(root = memoryDir()): MemoryAuthorityAudit {
  const sql = db().db;
  const longNoteBackend = selectedLongNoteBackend(root);
  let legacyNotesInSync = true;
  let legacyDifferences: string[] = [];
  try {
    const cmp = compareLegacyLongNotes(root);
    legacyNotesInSync = cmp.equal;
    legacyDifferences = cmp.differences;
  } catch (err) {
    legacyNotesInSync = false;
    legacyDifferences = [err instanceof Error ? err.message : String(err)];
  }
  const count = (q: string): number => Number((sql.query(q).get() as { n: number } | null)?.n ?? 0);
  return {
    root,
    longNoteBackend,
    legacyNotesInSync,
    legacyDifferences,
    objects: count("SELECT COUNT(*) AS n FROM memory_object"),
    revisions: count("SELECT COUNT(*) AS n FROM memory_revision"),
    heads: count("SELECT COUNT(*) AS n FROM memory_head"),
    dependencies: {
      total: count("SELECT COUNT(*) AS n FROM memory_dependency"),
      valid: count("SELECT COUNT(*) AS n FROM memory_dependency WHERE status = 'valid'"),
      stale: count("SELECT COUNT(*) AS n FROM memory_dependency WHERE status = 'stale'"),
      blocked: count("SELECT COUNT(*) AS n FROM memory_dependency WHERE status = 'blocked'"),
    },
  };
}

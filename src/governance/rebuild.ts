import { db } from "../store";
import { clearProjectVectors } from '../knowledge/vector-index';
import { ensureMemoryIndex, longNotes, rebuildManifest } from "../wake/memory";
import { syncLegacyConcepts } from "../knowledge/graph";

/**
 * Coordinated cache invalidation and safe rebuilding.
 *
 * Invalidation is deliberately conservative; rebuilding is deliberately narrow. An answer snapshot
 * or a task's derived memory brief is a copy, so a governance change drops it. Rebuilding re-derives
 * only what has an authoritative source on disk (the FTS chunk index, the manifest and the legacy
 * concept projection). It never restores a permission, never recreates a body from an audit row and
 * never overwrites a hand-edited wiki page: page writes decide that themselves.
 */

export interface CacheDropReport {
  answerSnapshots: number;
  answerSelections: number;
  memoryBriefs: number;
}

function tableExists(name: string): boolean {
  try {
    const row = db().db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    return !!row;
  } catch {
    return false;
  }
}

/** Drops short-lived answer copies. They are a presentation cache, never a source of truth. */
export function dropAnswerCaches(): { snapshots: number; selections: number } {
  let snapshots = 0;
  let selections = 0;
  try {
    if (tableExists("answer_snapshot")) snapshots = db().db.query("DELETE FROM answer_snapshot").run().changes;
    if (tableExists("answer_selection")) selections = db().db.query("DELETE FROM answer_selection").run().changes;
  } catch {}
  return { snapshots, selections };
}

/**
 * Removes memory text copied into a task's routing brief.
 *
 * `memorySources` is an assembled history excerpt held on the created task so an L1 follow-up can
 * read it without replaying the session. After a permanent forget or a correction that excerpt may
 * contain the old words, so it is dropped and the task re-reads on its next turn.
 */
export function clearMemoryBriefs(): number {
  let cleared = 0;
  for (const task of db().tasks(5000)) {
    const meta = task.meta;
    if (!meta) continue;
    const has = "memorySources" in meta || "memoryBriefEpoch" in meta || "memorySaved" in meta;
    if (!has) continue;
    const next = { ...meta };
    delete next.memorySources;
    delete next.memoryBriefEpoch;
    delete next.memorySaved;
    try {
      if (db().patchTask(task.id, { meta: next })) cleared += 1;
    } catch {}
  }
  return cleared;
}

export function dropDerivedCaches(changedNoteId?: string): CacheDropReport {
  if (tableExists('project_vector')) {
    const sql = db().db;
    if (!changedNoteId) clearProjectVectors(sql);
    else {
      // Corrections invalidate note chunks, query-specific anchors and withdrawn Wiki copies.
      // Unrelated documents are content-addressed and need no new remote request.
      const prefix = `note:${changedNoteId}#`;
      sql.query(`DELETE FROM project_vector WHERE entry_id = ? OR substr(entry_id,1,?) = ? OR entry_id LIKE 'n:%'`)
        .run(`note:${changedNoteId}`,prefix.length,prefix);
      if (tableExists('wiki_page')) {
        sql.exec(`DELETE FROM project_vector WHERE entry_id LIKE 'wiki:%' AND NOT EXISTS (
          SELECT 1 FROM wiki_page w WHERE w.id = substr(entry_id,1,instr(entry_id,'#')-1) AND w.partial = 0
        )`);
      }
    }
  }
  const answers = dropAnswerCaches();
  return { answerSnapshots: answers.snapshots, answerSelections: answers.selections, memoryBriefs: clearMemoryBriefs() };
}

export interface RebuildReport {
  notes: number;
  chunks: number;
  legacyConcepts: number;
  indexRebuilt: boolean;
  failures: string[];
}

/**
 * Re-derives the local indexes from their authoritative files and re-syncs the legacy projection.
 *
 * This is safe to run repeatedly. It cannot restore a purged object: the note file is gone, the
 * concept tombstones refuse re-extraction, and the wiki queue refuses payloads that predate the
 * current memory revision.
 */
export function rebuildDerivedKnowledge(): RebuildReport {
  const failures: string[] = [];
  let notes = 0;
  let chunks = 0;
  let indexRebuilt = false;
  try {
    const current = longNotes();
    notes = current.length;
    try {
      const state = ensureMemoryIndex(true, current);
      chunks = state.chunks.length;
      indexRebuilt = true;
    } catch (error) {
      failures.push(`memory index: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      rebuildManifest();
    } catch (error) {
      failures.push(`manifest: ${error instanceof Error ? error.message : String(error)}`);
    }
  } catch (error) {
    failures.push(`notes: ${error instanceof Error ? error.message : String(error)}`);
  }
  let legacyConcepts = 0;
  try {
    legacyConcepts = syncLegacyConcepts().nodes;
  } catch (error) {
    failures.push(`concepts: ${error instanceof Error ? error.message : String(error)}`);
  }
  dropDerivedCaches();
  return { notes, chunks, legacyConcepts, indexRebuilt, failures };
}

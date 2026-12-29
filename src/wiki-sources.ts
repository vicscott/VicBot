import { sourceRefForgotten } from "./governance/tombstones";
import { knowledgeGraphAvailable } from "./knowledge/graph";
import { db } from "./store";
import { longNote, projectIdForLabel } from './wake/memory';
import { authorizeResearchSource } from './knowledge/source-service';
import { grantForContext } from './context/scope';
import { pageById, type WikiPage, type WikiSource } from "./wiki";

/**
 * What a wiki source points at today.
 *
 * A page records the version of every source it was written from. That version is the only way to
 * tell "this page is still a reading of the current record" from "the record moved and the page is a
 * dated reading of an older one". The checks here are deliberately read-only and deterministic: the
 * same store and the same page produce the same answer, and no check ever writes a page or a
 * proposal. A source that cannot be resolved is reported as such rather than assumed current.
 */

export type WikiSourceState = "current" | "stale" | "missing" | "forgotten" | "unverifiable";

export interface WikiSourceCheck {
  kind: WikiSource["kind"];
  id: string;
  /** The version the page cites, normalized only for comparison (never rewritten here). */
  citedVersion: string;
  /** The version the record has now, or null when the record does not exist. */
  currentVersion: string | null;
  state: WikiSourceState;
  detail: string;
}

export type WikiPageStatus = "current" | "stale" | "conflict";

export interface WikiPageCheck {
  pageId: string;
  title: string;
  version: number;
  edited: boolean;
  partial: boolean;
  status: WikiPageStatus;
  sources: WikiSourceCheck[];
  /** Reasons a person must merge or repair the page; an automatic update may not resolve them. */
  conflicts: string[];
  /** Sources that moved after the page was written; a reviewed version refresh is possible. */
  stale: string[];
}

interface ResolvedSource {
  /** False when the store cannot resolve this kind of source at all. */
  known: boolean;
  version: string | null;
}

const WIKI_SOURCE_KINDS = new Set(["task", "message", "source", "concept", "person", "note", "wiki"]);

function messageRowId(id: string): number {
  return Number(id.replace(/^thread:/, ""));
}

function resolveSource(kind: WikiSource["kind"], id: string): ResolvedSource {
  switch (kind) {
    case "task": {
      const task = db().task(id);
      return { known: true, version: task ? String(task.updatedAt) : null };
    }
    case "message": {
      const rowId = messageRowId(id);
      const row = Number.isSafeInteger(rowId) ? db().threadRow(rowId) : null;
      return { known: true, version: row ? String(row.id) : null };
    }
    case "source": {
      const source = db().savedSource(id);
      return { known: true, version: source ? String(source.updatedAt) : null };
    }
    case "note": {
      const note = longNote(id);
      return { known: true, version: note && !note.deleted ? String(note.version) : null };
    }
    case "wiki": {
      const page = pageById(id);
      return { known: true, version: page ? String(page.version) : null };
    }
    case "person": {
      // A person is not a versioned record. A page that names one is not stale merely because no
      // row changed; the person's own correction is what supersedes a claim about them.
      return { known: true, version: "" };
    }
    case "concept": {
      try {
        if (!knowledgeGraphAvailable()) return { known: false, version: null };
        const row = db().db.query("SELECT version FROM kag_node WHERE id = ?").get(id) as { version?: number } | null;
        return { known: true, version: row ? String(row.version ?? 1) : null };
      } catch {
        return { known: false, version: null };
      }
    }
    default:
      return { known: false, version: null };
  }
}

function comparable(kind: WikiSource["kind"], version: string): string {
  // Message ids are stored as plain row ids by a page and as `thread:<id>` by some evidence rows.
  return kind === "message" ? String(messageRowId(version)) : version;
}

/** One source against the record it names. Read-only. */
export function checkWikiSource(source: WikiSource): WikiSourceCheck {
  const kind = source.kind;
  const id = String(source.id ?? "");
  const citedVersion = String(source.version ?? "");
  const base = { kind, id, citedVersion, currentVersion: null as string | null };
  if (!WIKI_SOURCE_KINDS.has(kind) || !id) {
    return { ...base, state: "unverifiable", detail: "the source reference is incomplete" };
  }
  if (sourceRefForgotten(kind, id)) {
    return { ...base, state: "forgotten", detail: `source ${kind}:${id} was permanently forgotten` };
  }
  const resolved = resolveSource(kind, id);
  if (!resolved.known) {
    return { ...base, state: "unverifiable", detail: `source ${kind}:${id} cannot be resolved in this store` };
  }
  if (resolved.version === null) {
    return { ...base, state: "missing", detail: `source ${kind}:${id} no longer exists` };
  }
  if (kind === "person") {
    return { ...base, currentVersion: "", state: "current", detail: `person ${id} is not versioned` };
  }
  if (!citedVersion) {
    return {
      ...base,
      currentVersion: resolved.version,
      state: "unverifiable",
      detail: `source ${kind}:${id} is current at ${resolved.version}, but the page records no version`,
    };
  }
  if (comparable(kind, citedVersion) === comparable(kind, resolved.version)) {
    return { ...base, currentVersion: resolved.version, state: "current", detail: `source ${kind}:${id} is at the cited version` };
  }
  return {
    ...base,
    currentVersion: resolved.version,
    state: "stale",
    detail: `source ${kind}:${id} moved from ${citedVersion} to ${resolved.version}`,
  };
}

export function checkWikiSources(sources: readonly WikiSource[]): WikiSourceCheck[] {
  return sources.map((source) => checkWikiSource(source));
}

/**
 * The page as evidence: current, moved, or structurally untrustworthy.
 *
 * A missing or forgotten source is a conflict, not staleness: refreshing its version cannot repair
 * it, and only a person can decide what the page now claims. A hand edit is not itself a conflict;
 * it is recorded so a review can see that the page is the person's text.
 */
export function projectSourceAllowed(source: WikiSource, scope: string): boolean {
  if (!scope.startsWith('proj:')) return false;
  const taskAllowed = (id?: string | null) => {
    const task = id && db().task(id);
    return !!task && !task.meta.mergedInto && task.status !== 'cancelled' && `proj:${task.meta.project?.trim()}` === scope;
  };
  switch (source.kind) {
    case 'person': return true;
    case 'task': return taskAllowed(source.id);
    case 'message': return taskAllowed(db().threadRow(messageRowId(source.id))?.taskId);
    case 'wiki': {
      const page = pageById(source.id);
      return !!page && page.scope === scope && !page.partial;
    }
    case 'source': {
      const saved = db().savedSource(source.id);
      return !!saved && authorizeResearchSource(saved,{...grantForContext(null),scopes:[scope]}).allowed;
    }
    case 'note': {
      const note = longNote(source.id);
      return !!note && !note.deleted && note.recall && note.visibility==='project' &&
        (`proj:${note.project}` === scope || (`proj:${note.projectLabel}` === scope && note.project===projectIdForLabel(note.projectLabel).id));
    }
    case 'concept': return knowledgeGraphAvailable() && !!db().db.query("SELECT 1 FROM kag_node WHERE id=? AND status='active' AND scope=?").get(source.id,scope);
    default: return false;
  }
}

export function checkWikiPage(page: WikiPage): WikiPageCheck {
  const sources = checkWikiSources(page.sources);
  const conflicts: string[] = [];
  const stale: string[] = [];
  if (!sources.length) conflicts.push("the page cites no sources");
  if (page.partial) conflicts.push("the page is partial: a cited source was withdrawn");
  for (const source of sources) {
    if (source.currentVersion !== null && !projectSourceAllowed({kind:source.kind,id:source.id,version:source.citedVersion},page.scope)) {
      source.currentVersion = null;
      source.state = 'unverifiable';
      source.detail = 'The source is no longer readable in this project.';
    }
    if (source.state === "missing" || source.state === "forgotten") {
      conflicts.push(source.detail);
      continue;
    }
    if (source.state === "unverifiable" && source.currentVersion === null) {
      conflicts.push(source.detail);
      continue;
    }
    if (source.state !== "current") stale.push(source.detail);
  }
  const status: WikiPageStatus = conflicts.length ? "conflict" : stale.length ? "stale" : "current";
  return {
    pageId: page.id,
    title: page.title,
    version: page.version,
    edited: page.edited,
    partial: page.partial,
    status,
    sources,
    conflicts,
    stale,
  };
}

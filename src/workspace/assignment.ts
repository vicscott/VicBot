import { createHash } from "node:crypto";
import { matches } from "../../templates/contracts/fields";
import { assignmentV1, type AssignmentV1 } from "../../templates/contracts/assignment";
import { db } from "../store";
import type { Task } from "../types";
import { publishGrant, publishIfChanged, revokeGrant, workspaceRevision } from "./revisions";
import { ensureWorkspaceSchema, WorkspaceError, workspaceEvent } from "./schema";

/**
 * The assignment a bot starts from.
 *
 * A non-conversation task still has a root task, so it gets an assignment too: its talk id is the
 * root and its bot id is derived from the role. No directory is mounted and no host path is placed
 * in the record — every read is a logical ref bound to an exact version.
 */

export interface AssignmentReadRef {
  domain: string;
  ref: string;
  version: number;
}

export interface PublishAssignmentInput {
  task: Task;
  talkId: string;
  botId: string;
  briefRevision: number;
  briefHash: string;
  requiredReads: AssignmentReadRef[];
  optionalReads: AssignmentReadRef[];
  teamRef?: string | null;
  permissionsRef?: string | null;
  deliverables?: string[];
  device?: string | null;
  now?: number;
}

export interface StoredAssignment {
  assignment: AssignmentV1;
  briefHash: string;
  createdAt: number;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function taskBriefHash(task: Task): string {
  return digest(JSON.stringify({ goal: task.goal, contract: task.contract }));
}

export function assignmentIdFor(rootId: string, talkId: string, botId: string): string {
  return `a_${digest(`${rootId}\0${talkId}\0${botId}`).slice(0, 12)}`;
}

function briefRevisionOf(taskId: string): number {
  try {
    const row = db()
      .db.query("SELECT revision FROM task_brief_versions WHERE task_id=? ORDER BY revision DESC LIMIT 1")
      .get(taskId) as { revision: number } | null;
    return row?.revision ?? 1;
  } catch {
    return 1;
  }
}

export function latestAssignment(rootId: string, botId: string): StoredAssignment | null {
  ensureWorkspaceSchema();
  const row = db()
    .db.query("SELECT * FROM workspace_assignment WHERE root_id=? AND bot_id=? ORDER BY revision DESC LIMIT 1")
    .get(rootId, botId) as {
    id: string;
    revision: number;
    root_id: string;
    talk_id: string;
    bot_id: string;
    brief_revision: number;
    brief_hash: string;
    required_reads: string;
    optional_reads: string;
    team_ref: string | null;
    permissions_ref: string | null;
    deliverables: string;
    created_at: number;
  } | null;
  if (!row) return null;
  const assignment = {
    schema: "assignment.v1" as const,
    id: row.id,
    revision: row.revision,
    rootTaskId: row.root_id,
    talkId: row.talk_id,
    botId: row.bot_id,
    briefRevision: row.brief_revision,
    requiredReads: JSON.parse(row.required_reads) as AssignmentV1["requiredReads"],
    optionalReads: JSON.parse(row.optional_reads) as AssignmentV1["optionalReads"],
    teamRef: row.team_ref,
    permissionsRef: row.permissions_ref,
    deliverables: JSON.parse(row.deliverables) as string[],
  };
  return matches(assignmentV1, assignment) ? { assignment, briefHash: row.brief_hash, createdAt: row.created_at } : null;
}

export function assignmentByRevision(id: string, revision: number): StoredAssignment | null {
  ensureWorkspaceSchema();
  const row = db()
    .db.query("SELECT * FROM workspace_assignment WHERE id=? AND revision=?")
    .get(id, revision) as {
    id: string;
    revision: number;
    root_id: string;
    talk_id: string;
    bot_id: string;
    brief_revision: number;
    brief_hash: string;
    required_reads: string;
    optional_reads: string;
    team_ref: string | null;
    permissions_ref: string | null;
    deliverables: string;
    created_at: number;
  } | null;
  if (!row) return null;
  const assignment = {
    schema: "assignment.v1" as const,
    id: row.id,
    revision: row.revision,
    rootTaskId: row.root_id,
    talkId: row.talk_id,
    botId: row.bot_id,
    briefRevision: row.brief_revision,
    requiredReads: JSON.parse(row.required_reads) as AssignmentV1["requiredReads"],
    optionalReads: JSON.parse(row.optional_reads) as AssignmentV1["optionalReads"],
    teamRef: row.team_ref,
    permissionsRef: row.permissions_ref,
    deliverables: JSON.parse(row.deliverables) as string[],
  };
  return matches(assignmentV1, assignment) ? { assignment, briefHash: row.brief_hash, createdAt: row.created_at } : null;
}

export function publishAssignment(input: PublishAssignmentInput): StoredAssignment {
  ensureWorkspaceSchema();
  const rootId = input.task.rootId || input.task.id;
  const previous = latestAssignment(rootId, input.botId);
  const revision = (previous?.assignment.revision ?? 0) + 1;
  const id = assignmentIdFor(rootId, input.talkId, input.botId);
  const draft: AssignmentV1 = {
    schema: "assignment.v1",
    id,
    revision,
    rootTaskId: rootId,
    talkId: input.talkId,
    botId: input.botId,
    briefRevision: input.briefRevision,
    requiredReads: input.requiredReads.map((ref) => ({ ref: `${ref.domain}:${ref.ref}`, version: ref.version })),
    optionalReads: input.optionalReads.map((ref) => ({ ref: `${ref.domain}:${ref.ref}`, version: ref.version })),
    teamRef: input.teamRef ?? null,
    permissionsRef: input.permissionsRef ?? `grant:assignment:${id}`,
    deliverables: [...input.deliverables ?? []].slice(0, 24),
  };
  if (!matches(assignmentV1, draft)) throw new WorkspaceError("invalid", "assignment.v1 validation failed");
  const now = input.now ?? Date.now();
  db().db.transaction(() => {
    db().db
      .query(
        `INSERT INTO workspace_assignment
         (id, revision, root_id, talk_id, bot_id, brief_revision, brief_hash, required_reads, optional_reads, team_ref, permissions_ref, deliverables, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, revision, rootId, input.talkId, input.botId, input.briefRevision, input.briefHash, JSON.stringify(draft.requiredReads), JSON.stringify(draft.optionalReads), draft.teamRef, draft.permissionsRef, JSON.stringify(draft.deliverables), now);
    // A new assignment replaces the previous read grants. A revocation is effective immediately and
    // the old run is left bound to the old revision, where `workspaceProblem` reports it superseded.
    const oldGrants = db()
      .db.query("SELECT id FROM workspace_grant WHERE root_id=? AND subject=? AND purpose='assignment' AND revoked_at IS NULL")
      .all(rootId, input.botId) as { id: string }[];
    for (const grant of oldGrants) revokeGrant(grant.id, "a newer assignment replaced this one", now);
    for (const ref of [...input.requiredReads, ...input.optionalReads]) {
      for (const action of ["read", "cite"] as const) {
        publishGrant({
          rootId,
          subject: input.botId,
          action,
          domain: ref.domain,
          ref: ref.ref,
          version: ref.version,
          purpose: "assignment",
          recipient: input.botId,
          device:input.device??input.task.meta.actorDevice??null,
          expiresAt: null,
          now,
        });
      }
    }
    workspaceEvent(rootId, null, "assignment", { id, revision, botId: input.botId, talkId: input.talkId }, now);
  })();
  return { assignment: draft, briefHash: input.briefHash, createdAt: now };
}

export interface PreparedAssignment {
  assignment: AssignmentV1;
  stored: StoredAssignment;
  briefHash: string;
}

/**
 * Build the default file assignment a task already justifies from its own goal and contract.
 *
 * These are the task's own words, so they are published as `task:*` objects and granted to this
 * bot. Anything from outside the task must arrive through a Host-published revision and grant; this
 * function never reads a source the task was not already given.
 */
export function prepareAssignment(task: Task, talkId: string, botId: string): PreparedAssignment {
  ensureWorkspaceSchema();
  const rootId = task.rootId || task.id;
  const briefHash = taskBriefHash(task);
  const briefRevision = briefRevisionOf(task.id);
  const existing = latestAssignment(rootId, botId);
  if (existing && existing.briefHash === briefHash && existing.assignment.talkId === talkId) {
    return { assignment: existing.assignment, stored: existing, briefHash };
  }
  const required: AssignmentReadRef[] = [];
  const optional: AssignmentReadRef[] = [];
  // Root documents and parallel branches must never advance one another's heads.
  const slot = (name: string) => task.id === rootId ? name : `branches/${task.id}/${name}`;
  const goal = publishIfChanged({ rootId, domain: "task", ref: slot("goal"), body: task.goal, source: `task:${task.id}`, creator: "host" });
  required.push({ domain: "task", ref: slot("goal"), version: goal.version });
  const acceptance = publishIfChanged({
    rootId, domain: 'task', ref: slot('acceptance'), body: JSON.stringify(task.contract.acceptance, null, 2),
    source: `task:${task.id}`, creator: 'host',
  });
  (task.contract.acceptance.length ? required : optional).push({domain:'task',ref:slot('acceptance'),version:acceptance.version});
  if (task.contract.constraints.length) {
    const constraints = publishIfChanged({
      rootId,
      domain: "task",
      ref: slot("constraints"),
      body: task.contract.constraints.join("\n"),
      source: `task:${task.id}`,
      creator: "host",
    });
    required.push({ domain: "task", ref: slot("constraints"), version: constraints.version });
  }
  const stored = publishAssignment({
    task,
    talkId,
    botId,
    briefRevision,
    briefHash,
    requiredReads: required,
    optionalReads: optional,
    deliverables: task.contract.artifacts,
    device: task.meta.actorDevice ?? null,
  });
  return { assignment: stored.assignment, stored, briefHash };
}

/** Parse an assignment ref such as `task:goal` without guessing which colon is the separator. */
export function splitAssignmentRef(value: string): { domain: string; ref: string } | null {
  const at = value.indexOf(":");
  if (at <= 0 || at === value.length - 1) return null;
  return { domain: value.slice(0, at), ref: value.slice(at + 1) };
}

/** The exact revision an assignment names, for a caller that reads a ref itself. */
export function assignmentRevisionExists(task: Task, domain: string, ref: string, version: number): boolean {
  return !!workspaceRevision(task.rootId || task.id, domain, ref, version);
}

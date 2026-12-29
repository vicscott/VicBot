import { db } from "../store";
import { conversationScope, ownerId, personalScope, projectScope } from "../recent-topic";
import type { Scope, Task } from "../types";

/**
 * Who may read what, computed once per turn and then obeyed.
 *
 * The unit is a grant: a small, serialisable statement of the scopes this turn can see and the
 * capabilities it has. Every reader takes one — the bundle, retrieval, the wiki, a temporary bot —
 * so a permission decision is made in one place instead of being re-derived (and eventually
 * forgotten) at each call site.
 *
 * Two rules are load-bearing. An unknown scope is refused, not allowed by default. And a flag can
 * change behaviour but never a grant: `flags.ts` says so, and this file has no flag in it.
 */

export type RoleScope = "host" | "researcher" | "coder" | "operator" | "librarian" | "reviewer" | "temporary";

export type Capability = "read" | "retrieve" | "cite" | "write" | "network" | "external" | "handoff";

export interface Grant {
  /** Who this is for. */
  userId: string;
  /** The device that asked, hashed where it is logged. */
  device: string;
  role: RoleScope;
  /** Scopes this turn may read: conversation, project, personal. */
  scopes: string[];
  caps: Record<Capability, boolean>;
  /** Roles may read organized knowledge (wiki, memory, library), not just their own inputs. */
  knowledge: boolean;
  taskId: string | null;
  parentTaskId: string | null;
  /** Talk tools can restrict conversation sources further than the task's scopes. */
  talkRecall?: boolean;
  /** Bumped when a scope is revoked; part of the session reuse key. */
  revision: number;
}

const MATRIX: Record<RoleScope, { caps: Capability[]; knowledge: boolean }> = {
  host: { caps: ["read", "retrieve", "cite", "write", "handoff"], knowledge: true },
  researcher: { caps: ["read", "retrieve", "cite"], knowledge: true },
  coder: { caps: ["read", "write"], knowledge: false },
  operator: { caps: ["read", "network", "external"], knowledge: false },
  librarian: { caps: ["read", "retrieve", "cite"], knowledge: true },
  reviewer: { caps: ["read", "cite"], knowledge: false },
  temporary: { caps: ["read", "retrieve", "cite"], knowledge: false },
};

function capsOf(role: RoleScope): Record<Capability, boolean> {
  const allowed = new Set(MATRIX[role].caps);
  return {
    read: allowed.has("read"),
    retrieve: allowed.has("retrieve"),
    cite: allowed.has("cite"),
    write: allowed.has("write"),
    network: allowed.has("network"),
    external: allowed.has("external"),
    handoff: allowed.has("handoff"),
  };
}

/** The scope a task's own work lives in, used to decide what "its conversation" means. */
export function roleOfTask(task: Task): RoleScope {
  if (task.parentId) return "temporary";
  if (task.meta.kind === 'librarian' || task.role==='tune') return 'researcher';
  if (task.meta.kind === "self-review" || task.role === "verify") return "reviewer";
  if (task.role === "build") return "coder";
  if (task.role === "operate") return "operator";
  if (task.role === "chat" || task.role === "triage" || task.role === "chair" || task.role === "plan") return "host";
  return "researcher";
}

/**
 * The grant for one task.
 *
 * A conversation and its root are always readable: they are what the person is looking at. A project
 * is readable only when this conversation declares one, and personal memory only for the host and the
 * librarian — a coder that can read every private note is a coder that leaks them into a prompt.
 */
export function grantForTask(task: Task, actorScope: Scope = "full"): Grant {
  const role = roleOfTask(task);
  const scopes = [conversationScope(task.rootId || task.id)];
  const project = (task.meta.project ?? "").trim();
  if (project) scopes.push(projectScope(project));
  // Personal memory belongs to the host and the librarian. A researcher working inside a project
  // holds its own conversation and that project, and nothing of the person's private notes: a scope
  // that is merely unused is one prompt away from being used. A conversation with no project *is* the
  // personal context, so it keeps it.
  const maintenance = role==='coder' && task.meta.knowledgeMaintenance==='1' && task.meta.actorScope==='full' && actorScope==='full' && !!project;
  const personal = role === 'host' || (!project && role==='researcher' && task.meta.kind!=='librarian' && task.role!=='tune');
  const localOnly = task.meta.workspaceOnly === '1' || task.meta.conversationOnly === '1';
  if (!localOnly && actorScope !== "notify" && personal) scopes.push(personalScope(ownerId()));
  return {
    userId: ownerId(),
    device: task.meta.actorDevice ?? "daemon",
    role,
    scopes: [...new Set(scopes)],
    caps: maintenance ? {...capsOf(role), retrieve:true, cite:true} : capsOf(role),
    knowledge: !localOnly && (maintenance || MATRIX[role].knowledge),
    taskId: task.id,
    parentTaskId: task.parentId,
    revision: Number(task.meta.grantRev ?? "1") || 1,
  };
}

/** A grant for a message that has not become a task yet: Home, or a conversation the person opened. */
export function grantForContext(contextTaskId: string | null, actorScope: Scope = "full"): Grant {
  const task = contextTaskId ? db().task(contextTaskId) : null;
  if (task) return grantForTask(task, actorScope);
  const scopes: string[] = [];
  if (actorScope !== "notify") scopes.push(personalScope(ownerId()));
  return {
    userId: ownerId(),
    device: "local",
    role: "host",
    scopes,
    caps: capsOf("host"),
    knowledge: true,
    taskId: null,
    parentTaskId: null,
    revision: 1,
  };
}

export interface Need {
  scope?: string;
  capability?: Capability;
  knowledge?: boolean;
}

/** The single decision. Unknown scopes and unknown capabilities are refused. */
export function allows(grant: Grant, need: Need): boolean {
  if (need.capability && grant.caps[need.capability] !== true) return false;
  if (need.knowledge && !grant.knowledge) return false;
  if (need.scope !== undefined && !grant.scopes.includes(need.scope)) return false;
  return true;
}

export function assertReadable(grant: Grant, scope: string): void {
  if (!allows(grant, { scope })) throw new Error(`grant ${grant.role} cannot read ${scope}`);
}

/** A digest for the session reuse key: a changed scope, role or revision cannot ride an old cursor. */
export interface GrantIdentity {
  /** The adapter that ran, or is about to run, the session. */
  harness?: string | null;
  /** The model, when the run can name one. A CLI that chooses its own model leaves this empty. */
  model?: string | null;
}

/**
 * The digest a resume key is built from.
 *
 * Permissions and identity are digested separately on purpose: a session that a narrower grant makes
 * unusable and a session that a different model makes unusable are different events, and the person
 * is owed the right reason. The identity half is not cosmetic — a cursor is a transcript, and a
 * transcript assembled for one model is not evidence that another model read it.
 */
export function grantDigest(grant: Grant, identity: GrantIdentity = {}): string {
  const payload = JSON.stringify({
    role: grant.role,
    scopes: [...grant.scopes].sort(),
    caps: grant.caps,
    knowledge: grant.knowledge,
    revision: grant.revision,
    talkRecall: grant.talkRecall,
    user: grant.userId,
  });
  const identityPayload = JSON.stringify({ harness: identity.harness ?? null, model: identity.model ?? null });
  const combined = new Bun.CryptoHasher("sha256").update(`${payload}\0${identityPayload}`).digest("hex").slice(0, 16);
  return combined;
}

/** The permissions half only, so a caller can tell a narrowed grant from a changed model. */
export function permissionDigest(grant: Grant): string {
  // `knowledge` is part of it: turning it off changes what this turn can see, so a session started
  // while it was on must not be resumed after it is off. A digest that ignores a permission is a
  // resume key for a context nobody is allowed to read.
  const payload = JSON.stringify({
    role: grant.role,
    scopes: [...grant.scopes].sort(),
    caps: grant.caps,
    knowledge: grant.knowledge,
    revision: grant.revision,
    talkRecall: grant.talkRecall,
    user: grant.userId,
  });
  return new Bun.CryptoHasher("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * A child's grant: a subset of the parent's, never wider.
 *
 * Used by temporary bots and by handoffs. Anything the parent may not read, the child may not read,
 * and a temporary bot cannot gain a capability its parent does not have — the failure mode this
 * prevents is a "research helper" that reads a project its creator could not open.
 */
export function narrowGrant(parent: Grant, request: Partial<Pick<Grant, "scopes" | "caps" | "knowledge">> & { role?: RoleScope }): Grant {
  const role = request.role ?? "temporary";
  const roleCaps = capsOf(role);
  const caps = { ...roleCaps };
  // Every source of authority is intersected, including the caller's explicit refusals. A request
  // that says "not read" and a role that says "read" produce "not read": narrowing is the only
  // direction a child may move, so an explicit false is honoured and an absent key means the parent's
  // value stands.
  for (const key of Object.keys(caps) as Capability[]) {
    caps[key] = roleCaps[key] && parent.caps[key] && (request.caps?.[key] ?? true);
  }
  const scopes = (request.scopes ?? parent.scopes).filter((scope) => parent.scopes.includes(scope));
  return {
    ...parent,
    role,
    scopes: [...new Set(scopes)],
    caps,
    knowledge: (request.knowledge ?? parent.knowledge) && parent.knowledge,
  };
}

/** Every role in the matrix, for the tests and for the Settings page. */
export function roleMatrix(): { role: RoleScope; caps: Record<Capability, boolean>; knowledge: boolean; reads: string[] }[] {
  return (Object.keys(MATRIX) as RoleScope[]).map((role) => ({
    role,
    caps: capsOf(role),
    knowledge: MATRIX[role].knowledge,
    reads: role === "host" || role === "librarian" ? ["conversation", "project", "personal"] : role === "researcher" ? ["conversation", "project", "approved sources"] : role === "coder" ? ["task", "workspace"] : role === "operator" ? ["operation target"] : role === "reviewer" ? ["ask", "acceptance", "deliverable"] : ["granted subset"],
  }));
}

/**
 * Who receives a tool result, and for what job.
 *
 * The grant decides what may be read. This second axis decides what may leave the host for this
 * recipient. Pi is the deployment's own worker; a stdio agent is third-party code. Keeping the two
 * apart means an external agent cannot turn "the task may read this note" into "this note is sent to
 * a plugin".
 */
export type MemoryRecipient = "pi" | "stdio";
export type MemoryPurpose = "question" | "research" | "organize" | "verify";

/** How much of a record a result reveals. It is not a permission and cannot widen one. */
export type DisclosureLevel = "shared" | "project" | "private" | "proposal";

export interface DisclosureRequest {
  recipient: MemoryRecipient;
  purpose: MemoryPurpose;
  level: DisclosureLevel;
}

export interface Disclosure {
  allowed: boolean;
  reason: string | null;
}

const ALLOWED: Disclosure = { allowed: true, reason: null };

function refused(reason: string): Disclosure {
  return { allowed: false, reason };
}

/**
 * The egress rule, checked after the grant and before a body is assembled.
 *
 * Pi receives what the grant allows. A stdio agent receives organized, project-level material for a
 * research or organization job, and never raw personal memory, conversation rows, short-term facts or
 * revision bodies. A proposal is agent output travelling the other way, so it is not a disclosure of
 * personal data; only roles the architecture permits to organize knowledge may submit one.
 */
export function disclosureFor(grant: Grant, request: DisclosureRequest): Disclosure {
  if (!grant.knowledge) return refused("this role does not read organized knowledge");
  if (grant.role === "reviewer" || request.purpose === "verify") return refused("a review run may not read or propose memory");
  if (request.level === "proposal") {
    if (grant.role !== 'host' && grant.role !== 'coder') return refused('only authorized maintenance can submit knowledge proposals');
    return ALLOWED;
  }
  if (request.recipient === "pi") return ALLOWED;
  if (request.level === "private") return refused("raw memory and conversation records stay on the host for this recipient");
  if (request.level === "project" && request.purpose === "question") return refused("an external agent receives project material only for a research or organization task");
  return ALLOWED;
}

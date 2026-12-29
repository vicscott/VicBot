import { db } from '../../store';
import type { Task } from '../../types';
import { isSafeToken, clip } from './util';
import { ensureCommunicationSchema, toMember, type MemberRole, type MemberRow, type MemberStatus } from './schema';

/**
 * Who is acting, and who may be contacted.
 *
 * Identity is derived from the persisted task and conversation, never from a model's claim, a file's
 * content or a message body. A registered row may add a duty, a generation and a pause; it cannot
 * widen the root, change the talk a task already owns, or make a Reviewer addressable.
 */
export const HOST_INSTANCE = 'host';

/** A run's stated purpose, when the caller knows it. Only `chair` changes the identity role. */
export type TaskRolePurpose = 'work' | 'chair';

export interface Identity {
  rootTaskId: string;
  instanceId: string;
  role: MemberRole;
  talkId: string;
  taskId: string | null;
  generation: number;
  /** True for the main talk's manager. Only the Host may change global scope or adjudicate. */
  host: boolean;
  /** False when the identity was derived from the task rather than registered by the scheduler. */
  registered: boolean;
}

export interface RosterEntry {
  instanceId: string;
  role: MemberRole;
  talkId: string;
  taskId: string | null;
  duty: string;
  status: MemberStatus;
  generation: number;
  self: boolean;
  contact: { notice: boolean; ask: boolean; answer: boolean };
}

export interface TeamView {
  version: 1;
  rootTaskId: string;
  viewer: { instanceId: string; role: MemberRole; talkId: string; taskId: string | null; generation: number } | null;
  members: RosterEntry[];
  contacts: { notice: string[]; ask: string[]; answer: string[] };
  openAsks: number;
  pending: number;
  problem: string | null;
}

const ROLES: readonly MemberRole[] = ['host', 'chair', 'researcher', 'coder', 'operator', 'verifier', 'reviewer'];
const STATUSES: readonly MemberStatus[] = ['active', 'paused', 'gone', 'revoked'];

export function rootIdOf(task: Pick<Task, 'id' | 'rootId'>): string {
  return task.rootId || task.id;
}

export function isReviewerTask(task: Pick<Task, 'role' | 'meta'>): boolean {
  return task.meta.kind === 'self-review';
}

export function roleForTask(task: Task, root: Pick<Task, 'id'>): MemberRole {
  if (isReviewerTask(task)) return 'reviewer';
  if (task.role === 'verify') return 'verifier';
  if (task.role === 'chat' || task.role === 'triage') return 'host';
  if (task.id === root.id) return 'host';
  if (task.role === 'chair') return 'chair';
  if (task.role === 'build') return 'coder';
  if (task.role === 'operate') return 'operator';
  return 'researcher';
}

/** The conversation this task's work belongs to, falling back to the root's talk rather than a guess. */
export function talkOf(taskId: string, rootTaskId: string): string {
  const bound = db()
    .db.query('SELECT conversation_id AS id FROM conversation_execution WHERE task_id=?')
    .get(taskId) as { id: string } | null;
  if (bound?.id) return bound.id;
  const root = db()
    .db.query('SELECT conversation_id AS id FROM conversation_execution WHERE task_id=?')
    .get(rootTaskId) as { id: string } | null;
  return root?.id ?? rootTaskId;
}

function dutyOf(task: Task): string {
  return clip(task.title?.trim() || task.goal.trim(), 300);
}

export function memberRow(rootTaskId: string, instanceId: string): MemberRow | null {
  ensureCommunicationSchema(db().db);
  const row = db()
    .db.query('SELECT * FROM team_member WHERE root_task_id=? AND instance_id=?')
    .get(rootTaskId, instanceId) as Record<string, unknown> | null;
  return row ? toMember(row) : null;
}

/**
 * The row the scheduler registered for this task and role, if any.
 *
 * A row with the task's own derived instance or role is the task speaking; another row that merely
 * mentions the task (a Chair bound to a branch) is a different member and must not become the
 * worker's identity. A paused row still identifies the task; a gone one does not.
 */
function rowForTask(rootTaskId: string, taskId: string, role: MemberRole, instanceId: string): MemberRow | null {
  ensureCommunicationSchema(db().db);
  const row = db()
    .db.query(
      `SELECT * FROM team_member WHERE root_task_id=? AND task_id=? AND status IN ('active','paused')
       AND (instance_id=? OR role=?) ORDER BY (instance_id=?) DESC, (role=?) DESC, generation DESC, updated_at DESC LIMIT 1`,
    )
    .get(rootTaskId, taskId, instanceId, role, instanceId, role) as Record<string, unknown> | null;
  return row ? toMember(row) : null;
}

function identityFromMember(row: MemberRow): Identity {
  return {
    rootTaskId: row.rootTaskId,
    instanceId: row.instanceId,
    role: row.role,
    talkId: row.talkId,
    taskId: row.taskId,
    generation: row.generation,
    host: row.role === 'host',
    registered: true,
  };
}

/**
 * Who this task is.
 *
 * A registered row wins because the scheduler knows about replacements and generations. Otherwise the
 * task itself is one instance: the root task is the Host, a child is the executor its persisted role
 * names. The instance id is the task id, so two runs of one task cannot claim to be two people.
 */
export function identityForTask(task: Task, options: { purpose?: TaskRolePurpose } = {}): Identity {
  const current = db().task(task.id) ?? task;
  const rootTaskId = rootIdOf(current);
  const root = db().task(rootTaskId) ?? current;
  const base = roleForTask(current, root);
  // A Chair run is a management identity for the same branch; without a registered binding it speaks
  // as the branch task it manages, never as the Host of the whole tree.
  const role: MemberRole = options.purpose === 'chair' && base !== 'reviewer' ? 'chair' : base;
  const host = role === 'host' && current.id === root.id;
  const instanceId = host ? HOST_INSTANCE : current.id;
  const registered = rowForTask(rootTaskId, current.id, role, instanceId);
  if (registered) return identityFromMember(registered);
  return {
    rootTaskId,
    instanceId,
    role,
    talkId: talkOf(current.id, rootTaskId),
    taskId: current.id,
    generation: 1,
    host,
    registered: false,
  };
}

export interface TeamMemberInput {
  rootTaskId: string;
  instanceId: string;
  role: MemberRole;
  talkId: string;
  taskId?: string | null;
  duty?: string;
  generation?: number;
  status?: MemberStatus;
}

export interface JoinResult {
  member: MemberRow | null;
  problem: string | null;
}

/**
 * Registers or refreshes one instance.
 *
 * A replacement (a different role or talk for the same instance) must name a newer generation; a
 * refresh that keeps both does not. On replacement the old generation's open waits are cancelled and
 * its unread deliveries are failed, so a message addressed to the previous Chair cannot be answered by
 * the next one.
 */
export function joinTeam(input: TeamMemberInput, now = Date.now()): JoinResult {
  const store = db();
  ensureCommunicationSchema(store.db);
  const problems: string[] = [];
  if (!isSafeToken(input.rootTaskId)) problems.push('rootTaskId is not a safe identifier');
  if (!isSafeToken(input.instanceId)) problems.push('instanceId is not a safe identifier');
  if (!isSafeToken(input.talkId)) problems.push('talkId is not a safe identifier');
  if (input.taskId && !isSafeToken(input.taskId)) problems.push('taskId is not a safe identifier');
  if (!ROLES.includes(input.role)) problems.push('unknown role');
  if (input.status && !STATUSES.includes(input.status)) problems.push('unknown status');
  if (input.taskId) {
    const task=store.task(input.taskId);
    if (!task || rootIdOf(task)!==input.rootTaskId) problems.push('team member task does not belong to this root');
  }
  if (!store.task(input.rootTaskId)) problems.push('unknown root task');
  if (problems.length) return { member: null, problem: problems.join('; ') };

  const existing = memberRow(input.rootTaskId, input.instanceId);
  const role = input.role;
  const talkId = input.talkId;
  const changed = !!existing && (existing.role !== role || existing.talkId !== talkId);
  const requested = input.generation ?? existing?.generation ?? 1;
  if (changed && requested <= existing!.generation) {
    return { member: null, problem: `replacing ${input.instanceId} requires a newer generation than ${existing!.generation}` };
  }
  const generation = existing && !changed ? Math.max(existing.generation, requested) : requested;
  const replaced = !!existing && generation > existing.generation;

  const member = store.tx((): MemberRow => {
    if (existing && (changed || replaced)) {
      store.db
        .query("UPDATE ask_wait SET state='cancelled',ended_at=?,reason=? WHERE root_task_id=? AND answerer_instance=? AND state='waiting' AND answerer_generation<?")
        .run(now, 'the member was replaced', input.rootTaskId, input.instanceId, generation);
      store.db
        .query("UPDATE bot_delivery SET state='failed',closed_at=?,error=? WHERE recipient_instance=? AND recipient_generation<? AND state IN('queued','available')")
        .run(now, 'the member was replaced', input.instanceId, generation);
    }
    store.db
      .query(
        `INSERT INTO team_member(root_task_id,instance_id,role,talk_id,task_id,duty,generation,status,visible,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,1,?,?)
         ON CONFLICT(root_task_id,instance_id) DO UPDATE SET role=excluded.role,talk_id=excluded.talk_id,task_id=excluded.task_id,
           duty=excluded.duty,generation=excluded.generation,status=excluded.status,updated_at=excluded.updated_at`,
      )
      .run(input.rootTaskId, input.instanceId, role, talkId, input.taskId ?? null, clip(input.duty ?? '', 300), generation, input.status ?? 'active', existing?.createdAt ?? now, now);
    return memberRow(input.rootTaskId, input.instanceId)!;
  });
  store.ledger({
    taskId: input.taskId ?? null,
    runId: null,
    action: changed ? 'comm.member.replace' : 'comm.member',
    initiator: 'engine',
    device: null,
    detail: { rootTaskId: input.rootTaskId, instanceId: input.instanceId, role, talkId, generation, previous: existing?.generation ?? null },
  });
  return { member, problem: null };
}

/** Ends one instance. Its questions and answers stop being deliverable; a restart can rejoin. */
export function leaveTeam(rootTaskId: string, instanceId: string, reason: string, now = Date.now()): boolean {
  const store = db();
  ensureCommunicationSchema(store.db);
  const known = memberRow(rootTaskId, instanceId);
  const changed = store.tx((): boolean => {
    const row = memberRow(rootTaskId, instanceId);
    if (!row || row.status === 'gone') return false;
    store.db.query("UPDATE team_member SET status='gone',updated_at=? WHERE root_task_id=? AND instance_id=?").run(now, rootTaskId, instanceId);
    store.db
      .query("UPDATE ask_wait SET state='cancelled',ended_at=?,reason=? WHERE root_task_id=? AND (answerer_instance=? OR asker_instance=?) AND state='waiting'")
      .run(now, clip(reason, 300), rootTaskId, instanceId, instanceId);
    store.db
      .query("UPDATE bot_delivery SET state='withdrawn',closed_at=?,error=? WHERE recipient_instance=? AND state IN('queued','available')")
      .run(now, 'the recipient left the team', instanceId);
    return true;
  });
  if (changed) {
    store.ledger({
      taskId: known?.taskId ?? null,
      runId: null,
      action: 'comm.member.leave',
      initiator: 'engine',
      device: null,
      detail: { rootTaskId, instanceId, reason: clip(reason, 300) },
    });
  }
  return changed;
}

function visibleStatus(row: { status: MemberStatus; taskId: string | null }): MemberStatus {
  if (row.status !== 'active') return row.status;
  if (!row.taskId) return 'active';
  const task = db().task(row.taskId);
  if (!task) return 'gone';
  if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') return 'gone';
  if(task.status==='waiting_input'&&task.meta.peerWait&&!task.meta.commWait)return 'active';
  if (task.status === 'blocked' || task.status.startsWith('waiting_')) return 'paused';
  return 'active';
}

/**
 * What one member may send another.
 *
 * The Reviewer is never a business correspondent. A Chair speaks for its own branch and to the Host
 * and other Chairs; an executor may reach any executor of the same root across branches, but only the
 * Host and its own branch's Chair with a question. Knowing that an instance exists never grants it a
 * read of that instance's talk.
 */
export function contactFor(viewer: Identity, target: RosterEntry): { notice: boolean; ask: boolean; answer: boolean } {
  const none = { notice: false, ask: false, answer: false };
  if (viewer.role === 'reviewer') return none;
  if (target.role === 'reviewer') return none;
  if (target.instanceId === viewer.instanceId) return none;
  const from = viewer.taskId ? db().task(viewer.taskId) : null;
  const to = target.taskId ? db().task(target.taskId) : null;
  if (from && to && (rootIdOf(from)!==rootIdOf(to) || (from.meta.actorDevice ?? '')!==(to.meta.actorDevice ?? '') ||
      (from.meta.actorScope ?? 'full')!==(to.meta.actorScope ?? 'full') || (from.meta.readingChannel ?? '')!==(to.meta.readingChannel ?? ''))) return none;
  if (target.status !== 'active' && target.status !== 'paused') return none;
  const live = target.status === 'active';
  const note = (ask: boolean) => ({ notice: true, ask: live && ask, answer: live && ask });
  if (viewer.host) return note(true);
  if (viewer.role === 'chair') {
    if (target.role === 'host') return note(true);
    if (target.talkId === viewer.talkId) return note(true);
    if (target.role === 'chair') return note(true);
    return none;
  }
  if (viewer.role === 'verifier') {
    if (target.role === 'host') return note(true);
    if (target.role === 'chair' && target.talkId === viewer.talkId) return note(true);
    return none;
  }
  if (target.role === 'host') return note(true);
  if (target.role === 'chair') return note(target.talkId === viewer.talkId);
  if (target.role === 'verifier') return note(false);
  // Executors of one root may warn or ask each other directly, including across branches.
  return note(true);
}

/** The team a task may see. Projection only: no transcript, draft, memory or grant of another member. */
export function teamFor(task: Task, options: { purpose?: TaskRolePurpose } = {}): TeamView {
  const store = db();
  ensureCommunicationSchema(store.db);
  const rootTaskId = rootIdOf(task);
  const root = store.task(rootTaskId);
  if (!root) {
    return { version: 1, rootTaskId, viewer: null, members: [], contacts: { notice: [], ask: [], answer: [] }, openAsks: 0, pending: 0, problem: 'unknown root task' };
  }
  const viewer = identityForTask(task, { purpose: options.purpose });
  const rows = new Map<string, { role: MemberRole; talkId: string; taskId: string | null; duty: string; status: MemberStatus; generation: number }>();
  for (const row of store.db.query('SELECT * FROM team_member WHERE root_task_id=? AND visible=1').all(rootTaskId) as Record<string, unknown>[]) {
    const member = toMember(row);
    rows.set(member.instanceId, {
      role: member.role,
      talkId: member.talkId,
      taskId: member.taskId,
      duty: member.duty,
      status: visibleStatus(member),
      generation: member.generation,
    });
  }
  const tasks = store.db
    .query(
      `SELECT id FROM tasks WHERE root_id=? AND json_extract(data,'$.meta.mergedInto') IS NULL
       AND coalesce(json_extract(data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview') ORDER BY id`,
    )
    .all(rootTaskId) as { id: string }[];
  for (const { id } of tasks) {
    const item = store.task(id);
    if (!item) continue;
    const identity = identityForTask(item);
    if (rows.has(identity.instanceId)) continue;
    rows.set(identity.instanceId, {
      role: identity.role,
      talkId: identity.talkId,
      taskId: identity.taskId,
      duty: dutyOf(item),
      status: visibleStatus({ status: 'active', taskId: identity.taskId }),
      generation: identity.generation,
    });
  }
  const members: RosterEntry[] = [...rows.entries()]
    .map(([instanceId, row]) => {
      const entry: RosterEntry = {
        instanceId,
        role: row.role,
        talkId: row.talkId,
        taskId: row.taskId,
        duty: row.duty,
        status: row.status,
        generation: row.generation,
        self: instanceId === viewer.instanceId,
        contact: { notice: false, ask: false, answer: false },
      };
      entry.contact = contactFor(viewer, entry);
      return entry;
    })
    .sort((a, b) => Number(b.self) - Number(a.self) || (a.role === 'host' ? -1 : b.role === 'host' ? 1 : 0) || a.instanceId.localeCompare(b.instanceId));
  const contacts = {
    notice: members.filter((m) => m.contact.notice).map((m) => m.instanceId).sort(),
    ask: members.filter((m) => m.contact.ask).map((m) => m.instanceId).sort(),
    answer: members.filter((m) => m.contact.answer).map((m) => m.instanceId).sort(),
  };
  const openAsks = (store.db.query("SELECT COUNT(*) AS n FROM ask_wait WHERE root_task_id=? AND state='waiting'").get(rootTaskId) as { n: number }).n;
  const pending = (store.db.query(`SELECT COUNT(*) AS n FROM bot_delivery d JOIN bot_message m ON m.id=d.message_id
    WHERE m.root_task_id=? AND d.recipient_instance=? AND d.recipient_generation=? AND d.recipient_talk_id=? AND d.state IN('queued','available')`).get(rootTaskId,viewer.instanceId,viewer.generation,viewer.talkId) as { n: number }).n;
  return {
    version: 1,
    rootTaskId,
    viewer: { instanceId: viewer.instanceId, role: viewer.role, talkId: viewer.talkId, taskId: viewer.taskId, generation: viewer.generation },
    members,
    contacts,
    openAsks,
    pending,
    problem: null,
  };
}

/**
 * One member as the record describes it, before any viewer decides what to allow.
 *
 * This is also how an Answer finds the person who asked: the ask already authorised the pair, so the
 * roster's contact matrix must not be asked a second time whether a reply may be delivered.
 */
export function memberEntry(rootTaskId: string, instanceId: string): { entry: RosterEntry; member: MemberRow | null } | null {
  const store = db();
  if (instanceId === HOST_INSTANCE) {
    // The Host is the root task's manager, derived rather than stored: it holds no task of its own.
    const root = store.task(rootTaskId);
    if (!root) return null;
    const host = identityForTask(root);
    if (host.instanceId !== HOST_INSTANCE) return null;
    return {
      member: null,
      entry: {
        instanceId: HOST_INSTANCE,
        role: 'host',
        talkId: host.talkId,
        taskId: rootTaskId,
        duty: dutyOf(root),
        status: visibleStatus({ status: 'active', taskId: rootTaskId }),
        generation: host.generation,
        self: false,
        contact: { notice: false, ask: false, answer: false },
      },
    };
  }
  const row = memberRow(rootTaskId, instanceId);
  if (row)
    return {
      member: row,
      entry: {
        instanceId: row.instanceId,
        role: row.role,
        talkId: row.talkId,
        taskId: row.taskId,
        duty: row.duty,
        status: visibleStatus(row),
        generation: row.generation,
        self: false,
        contact: { notice: false, ask: false, answer: false },
      },
    };
  const task = store.db.query('SELECT id FROM tasks WHERE id=? AND root_id=?').get(instanceId, rootTaskId) as { id: string } | null;
  if (!task) return null;
  const item = store.task(instanceId);
  if (!item) return null;
  const derived = identityForTask(item);
  return {
    member: null,
    entry: {
      instanceId: derived.instanceId,
      role: derived.role,
      talkId: derived.talkId,
      taskId: derived.taskId,
      duty: dutyOf(item),
      status: visibleStatus({ status: 'active', taskId: derived.taskId }),
      generation: derived.generation,
      self: false,
      contact: { notice: false, ask: false, answer: false },
    },
  };
}

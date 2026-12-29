import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, useStore } from '../src/store';
import type { Run, Task } from '../src/types';
import { toMessage } from '../src/workspace/comm/schema';

/**
 * A fixture with its own HOME, VICBOT_HOME, memory, work and workspace directories.
 *
 * Nothing here touches the person's data: every path a test writes is a fresh temporary directory,
 * and the environment is restored afterwards. The database is in memory per test.
 */

const ENV = ['HOME', 'VICBOT_HOME', 'VICBOT_MEMORY_DIR', 'VICBOT_WORK_DIR', 'VICBOT_WORKSPACE_DIR'] as const;

export interface Fixture {
  store: Store;
  dirs: Record<string, string>;
  restore: () => void;
  root: Task;
  res: Task;
  coder: Task;
}

export function makeTask(over: Partial<Task> & { id: string }): Task {
  const now = Date.now();
  return {
    title: 'work',
    goal: 'goal',
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: 'auto',
    shape: 'single',
    route: 'explore',
    effort: 'standard',
    trust: 'read',
    ceiling: 'read',
    mode: 'interactive',
    role: 'explore',
    status: 'queued',
    statusReason: null,
    rootId: over.id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: '/tmp',
    harness: null,
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
    ...over,
  } as Task;
}

let runSeq = 0;

export function makeRun(taskId: string, over: Partial<Run> = {}): Run {
  runSeq += 1;
  return {
    id: `r_${runSeq}`,
    taskId,
    harness: 'null',
    sessionId: null,
    purpose: 'work',
    effort: 'standard',
    trust: 'read',
    status: 'ended',
    outcome: null,
    initiator: 'engine',
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    templateRole: 'explore',
    templateVersion: 1,
    templateHash: 'abc123abc123',
    promptKind: 'bundle',
    verdict: null,
    verdictSource: null,
    final: null,
    ...over,
  } as Run;
}

export function fixture(): Fixture {
  const dirs: Record<string, string> = {};
  const saved = new Map<string, string | undefined>();
  for (const name of ENV) {
    saved.set(name, process.env[name]);
    dirs[name] = mkdtempSync(join(tmpdir(), `vicbot-comm-${name.toLowerCase()}-`));
    process.env[name] = dirs[name];
  }
  const store = useStore(new Store(':memory:'));
  const root = makeTask({ id: 't_root', role: 'chat', title: 'root' });
  const res = makeTask({ id: 't_res', rootId: 't_root', parentId: 't_root', planKey: 'a', role: 'explore', title: 'research' });
  const coder = makeTask({ id: 't_coder', rootId: 't_root', parentId: 't_root', planKey: 'b', role: 'build', title: 'build' });
  for (const task of [root, res, coder]) store.putTask(task);
  const restore = () => {
    for (const name of ENV) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true });
  };
  return { store, dirs, restore, root, res, coder };
}

export function runFor(store: Store, taskId: string, over: Partial<Run> = {}): Run {
  return store.putRun(makeRun(taskId, over));
}

/** The exact submission shapes a Bot uses; tests change one field at a time. */
export function notice(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'notice.v1',
    to: ['t_coder'],
    category: 'update',
    priority: 'normal',
    subject: 'units',
    content: 'fix the table',
    impact: '',
    requiresReply: false,
    refs: [],
    dedupeKey: 'notice-1',
    ...over,
  };
}

export function ask(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'ask.v1',
    to: ['t_coder'],
    question: 'which unit?',
    context: 'the table has two columns',
    blocking: true,
    expectedAnswer: 'a unit name',
    deadline: Date.now() + 60_000,
    replyTo: null,
    refs: [],
    dedupeKey: 'ask-1',
    ...over,
  };
}

export function answer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'answer.v1',
    replyTo: 'm_missing',
    status: 'answered',
    answer: 'nanometres',
    basis: 'the instrument report',
    limitations: '',
    refs: [],
    dedupeKey: 'answer-1',
    ...over,
  };
}

export function messageRows(store: Store) {
  return (store.db.query('SELECT * FROM bot_message ORDER BY created_at,id').all() as Record<string, unknown>[]).map(toMessage);
}

export function deliveriesOf(store: Store, messageId: string) {
  return (store.db.query('SELECT recipient_instance r,state FROM bot_delivery WHERE message_id=? ORDER BY recipient_instance').all(messageId) as {
    r: string;
    state: string;
  }[]).map((row) => ({ recipient: row.r, state: row.state }));
}

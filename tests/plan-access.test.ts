import { afterEach, beforeEach, expect, test } from 'bun:test';
import { db, Store, useStore } from '../src/store';
import { createTask } from '../src/engine/create';
import { createChildren, validatePlan } from '../src/engine/plan';
import { permissionProblem } from '../src/engine/attempt';
import { researchBridge } from '../src/engine/research-bridge';
import { makeRun } from './workspace-comm-support';
import { grantBrowser, grantFor, revokeBrowserRun, runBrowserAction, setBrowserDriverFactory } from '../src/browser';
import { egoFallbackAllowed, updatePreferences } from '../src/followups';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PlanItem, Task } from '../src/types';
import type { RunSpec } from '../src/harness/types';

beforeEach(() => useStore(new Store(':memory:')));
afterEach(() => db().close());
const part: PlanItem = { key: 'read', route: 'explore', goal: 'Compare supplied descriptions', effort: 'quick', artifacts: [], dependsOn: [] };
function root(web: boolean) {
  return createTask({ route: 'explore', goal: 'Compare sources', effort: 'standard', shape: 'orchestrated', web, meta: { actorScope: 'full' } });
}
function child(parent: Task, overrides: Partial<PlanItem> = {}) {
  expect(createChildren(parent, [{ ...part, ...overrides }])).toBeNull();
  return db().children(parent.id)[0]!;
}
function bridge(task: Task) {
  return researchBridge(task, makeRun(task.id, { harness: 'pi', templateRole: 'explore' }),
    { policy: { web: true, tools: 'read', maxToolCalls: 4 } } as RunSpec, () => db().task(task.id) ?? null);
}

test('a plan cannot grant itself external search or browser access, and local work remains possible', () => {
  const parent = root(false);
  expect(validatePlan([{ ...part, web: true }], parent)).toContain('web');
  expect(validatePlan([{ ...part, browser: true }], parent)).toContain('browser');
  const local = child(parent, { web: true, browser: true });
  expect(local.web).toBe(false);
  expect(local.meta.browser).toBeUndefined();
  expect(bridge(local)?.names ?? []).not.toContain('fetch_content');
  expect(local.meta.withheldAccess).toContain('web');
});

test('web is inherited only when allowed and can be narrowed independently of other parts', () => {
  const parent = root(true);
  expect(createChildren(parent, [part, { ...part, key: 'offline', web: false }, { ...part, key: 'online', web: true }])).toBeNull();
  const byKey = Object.fromEntries(db().children(parent.id).map(t => [t.planKey, t.web]));
  expect(byKey).toEqual({ '0:read': true, '0:offline': false, '0:online': true });
});

test('a stale parent snapshot cannot grant a child web after revocation, including a replan', () => {
  const parent = root(true);
  const replan = db().patchTask(parent.id, { renewals: 1 })!;
  db().patchTask(parent.id, { web: false });
  const next = child(replan, { web: true });
  expect(next.web).toBe(false);
  expect(next.planKey).toBe('1:read');
  expect(createTask({ parent, web: true, goal: 'late', route: 'explore', effort: 'quick' }).web).toBe(false);
});

test('a browser plan fails closed on restart, including preference fallback and an already issued grant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vicbot-access-'));
  const file = join(dir, 'access.sqlite');
  let launches = 0;
  setBrowserDriverFactory(async () => { launches++; throw Error('unreachable driver'); });
  try {
    useStore(new Store(file));
    const base = root(true);
    const parent = db().patchTask(base.id, { meta: { ...base.meta, browser: '1' } })!;
    const part = child(parent, { browser: true });
    expect(part.meta.browser).toBe('1');
    db().close();
    useStore(new Store(file));
    const issued = grantBrowser({ taskId: part.id, runId: 'r_access', act: false, limit: 2 });
    if (!issued) throw Error('No test browser grant');
    db().patchTask(base.id, { meta: { ...base.meta } });
    expect(permissionProblem(part)).toContain('browser');
    updatePreferences({ egoFallback: true }, 'local');
    expect(egoFallbackAllowed({ ...part, meta: { actorScope: 'full' } })).toBe(false);
    await expect(runBrowserAction({ origin: 'grant', grant: grantFor(issued.token)!, task: part,
      runId: 'r_access', action: 'open', act: false, input: { url: 'https://example.invalid/' } })).rejects.toThrow('authorization');
    expect(launches).toBe(0);
  } finally {
    revokeBrowserRun('r_access');
    setBrowserDriverFactory(null);
    db().close();
    useStore(new Store(':memory:'));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live grant and a legacy nested plan both lose access if the root withdraws web', async () => {
  const parent = root(true);
  const branch = child(parent);
  const nested = child(branch);
  const issued = bridge(nested)!;
  expect(issued.names).toContain('fetch_content');
  db().patchTask(parent.id, { web: false });
  expect(permissionProblem(nested)).toContain('web');
  expect(bridge(nested)?.names ?? []).not.toContain('fetch_content');
  await expect(Promise.resolve(issued.call('fetch_content', { url: 'https://example.invalid/' }))).rejects.toThrow('authorization');
  expect(db().events(nested.id).some(e => e.event.kind === 'source')).toBe(false);
});

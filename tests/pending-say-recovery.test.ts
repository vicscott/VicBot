import { beforeEach, expect, test } from 'bun:test';
import { db, Store, useStore } from '../src/store';
import { acceptMessage, messageStatus, recoverMessages } from '../src/pending-say';

const actor = { device: 'local', scope: 'full' } as const;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
type Handler = Parameters<typeof acceptMessage>[2];
function enqueue(id: string, conversation: string, handler: Handler) {
  return acceptMessage({ id, client: id, digest: id, actor, conversation, target: null, body: { id } }, () => {}, handler);
}
function state(id: string) {
  return db().db.query('SELECT state,attempt,payload FROM pending_say WHERE id=?').get(id);
}
beforeEach(() => { useStore(new Store(':memory:')); });

test('a cancelled operation draining in one conversation does not starve other conversations', async () => {
  const gate = Promise.withResolvers<void>();
  const started: unknown[] = [];
  const handler: Handler = async ({ id }) => {
    started.push(id);
    if (id === 'first') await gate.promise;
    else db().remember(String(id), { ok: true }, String(id));
  };
  enqueue('first', 'A', handler);
  await tick();
  messageStatus('first', actor, 'cancel', 1, handler, () => {});
  enqueue('second', 'A', handler);
  enqueue('other', 'B', handler);
  await tick();
  const duringDrain = started.slice();
  gate.resolve();
  await tick(); await tick();
  expect(duringDrain).toEqual(['first', 'other']);
  expect(started).toEqual(['first', 'other', 'second']);
  expect(state('first')).toMatchObject({ state: 'cancelled', payload: null });
});

test('durable delivery wins over a post-commit exception and is never executed again', async () => {
  let calls = 0;
  const handler: Handler = async () => {
    calls++;
    db().remember('done', { ok: true }, 'done');
    throw Error('response interrupted');
  };
  enqueue('done', 'A', handler);
  await tick(); await tick();
  recoverMessages(handler);
  await tick();
  expect(messageStatus('done', actor, 'retry', 1, handler, () => {})).toEqual({ ok: true });
  expect(calls).toBe(1);
  expect(state('done')).toEqual({ state: 'applied', attempt: 1, payload: null });
});

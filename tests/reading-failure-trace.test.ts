import { beforeEach, expect, test } from 'bun:test';
import { articleReadingCapability } from '../src/capabilities/article-reading';
import { wake } from '../src/engine/loop';
import { db, Store, useStore } from '../src/store';
import { seedTemplates } from '../src/templates';
import { endTrace, linkTrace, openTrace, traceById } from '../src/trace';
import { ensureMemory } from '../src/wake/memory';
import { queueWechatReading } from '../src/wechat-reading';

beforeEach(() => {
  useStore(new Store(':memory:'));
  seedTemplates();
  ensureMemory();
});

function reading() {
  const { id } = queueWechatReading('https://mp.weixin.qq.com/s/public-sample', '阅读', { device: 'local', scope: 'full' });
  const original = openTrace();
  linkTrace(original, id);
  const batch = db().claimInbox(id).map(event => ({ ...event, traceId: original }));
  expect(batch.some(event => event.kind === 'start')).toBe(true);
  return { id, original, batch };
}

async function failDuringPreparation(run: () => Promise<void>, interrupt: () => void = () => {}) {
  const prepare = articleReadingCapability.prepare;
  articleReadingCapability.prepare = async () => {
    interrupt();
    throw new Error('Article could not be read.');
  };
  try { await run(); } finally { articleReadingCapability.prepare = prepare; }
}

const reports = (id: string) => db().threadFor([id]).filter(row => row.author === 'host' && row.kind === 'report');

test('a pre-attempt reading failure belongs to its own request, even after a second message', async () => {
  const { id, original, batch } = reading();
  const newer = openTrace();
  await failDuringPreparation(() => wake(id, batch), () => { linkTrace(newer, id); });
  expect(db().task(id)?.status).toBe('blocked');
  expect(db().runs(id)).toHaveLength(0);
  expect(reports(id)).toHaveLength(1);
  const report = reports(id)[0]!;
  expect(report.traceId).toBe(original);
  expect(traceById(original)).toMatchObject({ answerRow: report.id, status: 'blocked', visibleClientMs: null, paintedClientMs: null });
  expect(traceById(original)?.answerAt).toBe(report.ts);
  expect(traceById(original)?.endedAt).not.toBeNull();
  expect(traceById(newer)).toMatchObject({ answerRow: null, status: null, endedAt: null });
  const previous = traceById(original);
  await failDuringPreparation(() => wake(id, batch));
  expect(reports(id)).toHaveLength(1);
  expect(traceById(original)).toEqual(previous);
});

for (const reason of ['changed article', 'changed capability', 'cancelled'] as const) {
  test(`ignore a late preparation error after ${reason}`, async () => {
    const { id, original, batch } = reading();
    await failDuringPreparation(() => wake(id, batch), () => {
      const task = db().task(id)!;
      if (reason === 'cancelled') db().transition(id, 'any', 'cancelled', {}, 'cancelled');
      else db().patchTask(id, { meta: { ...task.meta, [reason === 'changed article' ? 'articleRequestId' : 'capabilityRequestId']: 'replacement' } });
    });
    expect(db().task(id)?.status).not.toBe('blocked');
    expect(reports(id)).toHaveLength(0);
    expect(traceById(original)?.answerRow).toBeNull();
  });
}

test('another attempt to prepare the same reading owns its report without reopening the first trace', async () => {
  const { id, original, batch } = reading();
  await failDuringPreparation(() => wake(id, batch));
  const first = traceById(original);
  expect(first?.status).toBe('blocked');
  const retry = openTrace();
  linkTrace(retry, id);
  db().transition(id, ['blocked'], 'queued', {}, 'retry reading');
  await failDuringPreparation(() => wake(id, batch.map(event => ({ ...event, traceId: retry }))));
  const rows = reports(id);
  expect(rows.map(row => row.traceId)).toEqual([original, retry]);
  expect(traceById(original)).toEqual(first);
  expect(traceById(retry)).toMatchObject({ status: 'blocked', answerRow: rows[1]!.id, answerAt: rows[1]!.ts });
});

for (const reason of ['ambiguous', 'foreign', 'ended', 'untraced'] as const) {
  test(`a preparation failure never guesses an owner when the request is ${reason}`, async () => {
    const { id, original, batch } = reading();
    const other = openTrace();
    linkTrace(other, reason === 'foreign' ? 'another-task' : id);
    if (reason === 'ended') endTrace(original, 'superseded');
    const events = reason === 'ambiguous' ? [...batch, { ...batch[0]!, traceId: other }]
      : batch.map(event => ({ ...event, traceId: reason === 'untraced' ? null : reason === 'foreign' ? other : original }));
    const before = [traceById(original), traceById(other)];
    await failDuringPreparation(() => wake(id, events));
    expect(reports(id)).toHaveLength(1);
    expect(reports(id)[0]?.traceId ?? null).toBeNull();
    expect([traceById(original), traceById(other)]).toEqual(before);
  });
}

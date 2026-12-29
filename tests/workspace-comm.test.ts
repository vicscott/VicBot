import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolve } from 'node:path';
import {
  communicationForRun,
  inboundMessages,
  inboxDir,
  inboxFiles,
  joinTeam,
  messagePage,
  readDelivery,
  readInboxForRun,
  submitCommunication,
  teamFor,
  workspaceRoot,
} from '../src/workspace/comm';
import { ask, deliveriesOf, fixture, makeTask, messageRows, notice, runFor, type Fixture } from './workspace-comm-support';

let f: Fixture;
beforeEach(() => {
  f = fixture();
});
afterEach(() => f.restore());

test('two Hosts sharing the same local name never read or consume each other’s deliveries',()=>{
  const second=makeTask({id:'t_otherhost',role:'chat'});
  f.store.putTask(second);
  const result=submitCommunication(f.res,runFor(f.store,f.res.id).id,notice({to:['host'],content:'isolated-branch-result'}));
  expect(result.problem).toBeFalsy();
  const id=messageRows(f.store)[0]!.id;
  expect(inboundMessages(second)).toEqual([]);
  expect(readDelivery(second,id)).toBeNull();
  expect(communicationForRun(second)).not.toContain('isolated-branch-result');
  expect(readDelivery(f.root,id)?.delivery.state).toBe('available');
  expect(communicationForRun(f.root)).toContain('isolated-branch-result');
  expect(inboundMessages(second)).toEqual([]);
});

describe('test isolation', () => {
  test('HOME, VICBOT_HOME, memory, work and workspace are this test’s own directories', () => {
    expect(process.env.HOME).toBe(f.dirs.HOME!);
    expect(process.env.VICBOT_HOME).toBe(f.dirs.VICBOT_HOME!);
    expect(process.env.VICBOT_MEMORY_DIR).toBe(f.dirs.VICBOT_MEMORY_DIR!);
    expect(process.env.VICBOT_WORK_DIR).toBe(f.dirs.VICBOT_WORK_DIR!);
    expect(process.env.VICBOT_WORKSPACE_DIR).toBe(f.dirs.VICBOT_WORKSPACE_DIR!);
    expect(workspaceRoot()).toBe(resolve(f.dirs.VICBOT_WORKSPACE_DIR!));
    submitCommunication(f.store.task('t_res')!, runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'isolated' }));
    const [file] = inboxFiles('t_root', 't_coder');
    expect(file!.startsWith(resolve(f.dirs.VICBOT_WORKSPACE_DIR!))).toBe(true);
    expect(file!.includes('t_res')).toBe(false);
  });
});

describe('roster projection', () => {
  test('the root team is visible, another root is not, and the Reviewer cannot be addressed', () => {
    f.store.putTask(makeTask({ id: 't_other', role: 'chat', title: 'other root' }));
    f.store.putTask(makeTask({ id: 't_other_res', rootId: 't_other', parentId: 't_other', planKey: 'a', role: 'explore' }));
    f.store.putTask(makeTask({ id: 't_rev', rootId: 't_root', parentId: 't_root', planKey: 'rev', role: 'verify', meta: { kind: 'self-review' } }));
    const view = teamFor(f.store.task('t_coder')!);
    expect(view.viewer).toMatchObject({ instanceId: 't_coder', role: 'coder' });
    expect(view.members.map((member) => member.instanceId)).toEqual(['t_coder', 'host', 't_res', 't_rev']);
    expect(view.members.some((member) => member.instanceId.startsWith('t_other'))).toBe(false);
    const reviewer = view.members.find((member) => member.instanceId === 't_rev')!;
    expect(reviewer.role).toBe('reviewer');
    expect(reviewer.contact).toEqual({ notice: false, ask: false, answer: false });
    // Round 1: a Reviewer is never an Ask or Notice target.
    const coderRun = runFor(f.store, 't_coder');
    expect(submitCommunication(f.store.task('t_coder')!, coderRun.id, ask({ to: ['t_rev'], dedupeKey: 'to-rev' })).problem).toContain('may not be asked');
    expect(submitCommunication(f.store.task('t_coder')!, coderRun.id, notice({ to: ['t_rev'], dedupeKey: 'to-rev-n' })).problem).toContain('may not receive notices');
  });

  test('a registered Chair does not become the branch worker, and a Chair cannot command another branch', () => {
    const joined = joinTeam({ rootTaskId: 't_root', instanceId: 'chair_a', role: 'chair', talkId: 't_res', taskId: 't_res', duty: 'branch a' });
    expect(joined.problem).toBeNull();
    // The worker identity of the same task stays the worker.
    expect(teamFor(f.store.task('t_res')!).viewer).toMatchObject({ instanceId: 't_res', role: 'researcher' });
    // A Chair run speaks as the binding.
    expect(teamFor(f.store.task('t_res')!, { purpose: 'chair' }).viewer).toMatchObject({ instanceId: 'chair_a', role: 'chair' });
    const chairRun = runFor(f.store, 't_res', { purpose: 'chair' });
    // Round 2: cross-branch command refused; the Host may still be addressed.
    const cross = submitCommunication(f.store.task('t_res')!, chairRun.id, notice({ to: ['t_coder'], dedupeKey: 'chair-cross' }));
    expect(cross.blocking).toBe(false);
    expect(cross.problem).toContain('may not receive notices');
    const toHost = submitCommunication(f.store.task('t_res')!, chairRun.id, notice({ to: ['host'], dedupeKey: 'chair-host' }));
    expect(toHost.problem).toBeUndefined();
    // Round 3: roster for the Chair lists the other branch as notice_only at most.
    const chairView = teamFor(f.store.task('t_res')!, { purpose: 'chair' });
    expect(chairView.members.find((member) => member.instanceId === 't_coder')!.contact.ask).toBe(false);
    expect(chairView.contacts.ask).toContain('host');
  });

  test('a replacement needs a newer generation and closes the old generation’s work', () => {
    expect(joinTeam({ rootTaskId: 't_root', instanceId: 'chair_a', role: 'chair', talkId: 't_res', taskId: 't_res', generation: 1 }).problem).toBeNull();
    const refused = joinTeam({ rootTaskId: 't_root', instanceId: 'chair_a', role: 'chair', talkId: 't_coder', taskId: 't_coder', generation: 1 });
    expect(refused.problem).toContain('newer generation');
    expect(joinTeam({ rootTaskId: 't_root', instanceId: 'chair_a', role: 'chair', talkId: 't_coder', taskId: 't_coder', generation: 2 }).problem).toBeNull();
  });
});

describe('notice submission', () => {
  test('a valid notice is stored, projected to the recipient only, and wakes a high priority recipient', () => {
    const run = runFor(f.store, 't_res');
    const posted = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], priority: 'normal', dedupeKey: 'n1' }));
    expect(posted).toEqual({ blocking: false });
    const rows = messageRows(f.store);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'notice', from: 't_res', to: ['t_coder'], state: 'sent' });
    expect(rows[0]!.body).toMatchObject({ subject: 'units', requiresReply: false });
    expect(deliveriesOf(f.store, rows[0]!.id)).toEqual([{ recipient: 't_coder', state: 'available' }]);
    // The file exists for the addressee and nowhere else.
    expect(inboxFiles('t_root', 't_coder').length).toBe(1);
    expect(inboxFiles('t_root', 't_res')).toEqual([]);
    const written = JSON.parse(readFileSync(join(inboxDir('t_root', 't_coder'), `${rows[0]!.id}.json`), 'utf8'));
    expect(written.message.id).toBe(rows[0]!.id);
    expect(written.message.body.content).toBe('fix the table');
    expect(statSync(join(inboxDir('t_root', 't_coder'), `${rows[0]!.id}.json`)).mode & 0o777).toBe(0o600);
    // A normal notice is merged into the next wake, not pushed as a new turn.
    expect(f.store.inbox('t_coder').filter((event) => event.kind === 'note')).toHaveLength(0);
    // High priority does wake, once per message and recipient.
    const high = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], priority: 'high', dedupeKey: 'n2' }));
    expect(high).toEqual({ blocking: false });
    const events = f.store.inbox('t_coder').filter((event) => event.kind === 'note');
    expect(events).toHaveLength(1);
    const highId = messageRows(f.store).find((row) => row.dedupeKey === 'n2')!.id;
    expect(events[0]!.dedupe).toBe(`comm:msg:${highId}:t_coder`);
  });

  test('round 1: unknown, foreign and self recipients are refused before anything is written', () => {
    f.store.putTask(makeTask({ id: 't_other', role: 'chat' }));
    f.store.putTask(makeTask({ id: 't_other_res', rootId: 't_other', parentId: 't_other', planKey: 'a', role: 'explore' }));
    const run = runFor(f.store, 't_res');
    for (const [to, reason] of [
      [['nobody'], 'not a member'],
      [['t_other_res'], 'not a member'],
      [['t_res'], 'may not receive notices'],
    ] as const) {
      const refused = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: [...to], dedupeKey: `bad-${to[0]}` }));
      expect(refused.blocking).toBe(false);
      expect(refused.problem).toContain(reason);
    }
    expect(messageRows(f.store)).toHaveLength(0);
  });

  test('round 2: a paused member may be notified but not asked', () => {
    const coderRun = runFor(f.store, 't_coder');
    // Make the coder’s own work wait on the person: it is not actively running.
    f.store.transition('t_coder', ['queued'], 'waiting_input', {}, 'waiting for the person');
    const noticeResult = submitCommunication(f.store.task('t_res')!, runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'paused-notice' }));
    expect(noticeResult.problem).toBeUndefined();
    const askResult = submitCommunication(f.store.task('t_res')!, runFor(f.store, 't_res').id, ask({ to: ['t_coder'], dedupeKey: 'paused-ask' }));
    expect(askResult.problem).toContain('may not be asked');
    void coderRun;
  });

  test('round 3: a Reviewer may not send, and a finished member is not addressable', () => {
    f.store.putTask(makeTask({ id: 't_rev', rootId: 't_root', parentId: 't_root', planKey: 'rev', role: 'verify', meta: { kind: 'self-review' } }));
    const revRun = runFor(f.store, 't_rev');
    const refused = submitCommunication(f.store.task('t_rev')!, revRun.id, notice({ to: ['host'], dedupeKey: 'rev-send' }));
    expect(refused.problem).toContain('reviewer records only');
    f.store.transition('t_coder', ['queued'], 'done', { result: 'built' }, 'finished');
    const gone = submitCommunication(f.store.task('t_res')!, runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'gone' }));
    expect(gone.problem).toContain('may not receive notices');
  });
});

describe('closed templates', () => {
  test('a Bot cannot set identity, time or read state', () => {
    const run = runFor(f.store, 't_res');
    for (const extra of [
      { from: 'host' },
      { id: 'm_forged' },
      { createdAt: 1 },
      { read: true },
      { state: 'read' },
    ]) {
      const refused = submitCommunication(f.store.task('t_res')!, run.id, { ...notice({ to: ['t_coder'], dedupeKey: `x-${Object.keys(extra)[0]}` }), ...extra });
      expect(refused.problem).toContain('cannot be set by a Bot');
    }
    expect(messageRows(f.store)).toHaveLength(0);
  });

  test('missing fields, a notice that requires a reply, and a non-object are refused', () => {
    const run = runFor(f.store, 't_res');
    const missing = { ...notice({ to: ['t_coder'], dedupeKey: 'm1' }) } as Record<string, unknown>;
    delete missing.dedupeKey;
    expect(submitCommunication(f.store.task('t_res')!, run.id, missing).problem).toContain('missing dedupeKey');
    expect(submitCommunication(f.store.task('t_res')!, run.id, { ...notice({ to: ['t_coder'], dedupeKey: 'm2' }), requiresReply: true }).problem).toContain('does not match');
    expect(submitCommunication(f.store.task('t_res')!, run.id, 'not json').problem).toContain('not valid JSON');
    expect(submitCommunication(f.store.task('t_res')!, run.id, [notice({ to: ['t_coder'], dedupeKey: 'm3' })]).problem).toContain('one object');
  });

  test('byte limits are UTF-8 byte limits, not character limits', () => {
    const run = runFor(f.store, 't_res');
    const long = '数'.repeat(1500); // 4500 bytes, 1500 characters
    const refused = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], content: long, dedupeKey: 'bytes' }));
    expect(refused.problem).toContain('bytes');
    expect(refused.problem).toContain('4096');
    const fits = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], content: '数'.repeat(900), dedupeKey: 'bytes-ok' }));
    expect(fits.problem).toBeUndefined();
  });
});

describe('idempotency', () => {
  test('a retried message returns the same record and adds no work', () => {
    const run = runFor(f.store, 't_res');
    const value = notice({ to: ['t_coder'], priority: 'high', dedupeKey: 'same' });
    const first = submitCommunication(f.store.task('t_res')!, run.id, value);
    const second = submitCommunication(f.store.task('t_res')!, run.id, JSON.parse(JSON.stringify(value)));
    expect(first.problem).toBeUndefined();
    expect(second.problem).toBeUndefined();
    expect(messageRows(f.store)).toHaveLength(1);
    expect(deliveriesOf(f.store, messageRows(f.store)[0]!.id)).toHaveLength(1);
    expect(f.store.inbox('t_coder').filter((event) => event.kind === 'note')).toHaveLength(1);
    // A different body under the same key is a conflict, not a new message and not a replay.
    const conflict = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], content: 'different', dedupeKey: 'same' }));
    expect(conflict.problem).toContain('already used for a different message');
    expect(messageRows(f.store)).toHaveLength(1);
  });

  test('a run from another task cannot send as this task', () => {
    const foreign = runFor(f.store, 't_coder');
    const refused = submitCommunication(f.store.task('t_res')!, foreign.id, notice({ to: ['t_coder'], dedupeKey: 'forged-run' }));
    expect(refused.problem).toContain('run does not belong');
    expect(submitCommunication(f.store.task('t_res')!, 'r_missing', notice({ to: ['t_coder'], dedupeKey: 'forged-run-2' })).problem).toContain('run does not belong');
  });

  test('the same key is scoped to the sender, not to the task', () => {
    const resRun = runFor(f.store, 't_res');
    const coderRun = runFor(f.store, 't_coder');
    expect(submitCommunication(f.store.task('t_res')!, resRun.id, notice({ to: ['t_coder'], dedupeKey: 'shared' })).problem).toBeUndefined();
    expect(submitCommunication(f.store.task('t_coder')!, coderRun.id, notice({ to: ['t_res'], dedupeKey: 'shared' })).problem).toBeUndefined();
    expect(messageRows(f.store)).toHaveLength(2);
  });
});

describe('references', () => {
  test('traversal, foreign tasks and unknown schemes are refused', () => {
    f.store.putTask(makeTask({ id: 't_other', role: 'chat' }));
    const run = runFor(f.store, 't_res');
    const refs = [
      ['file:../../etc/passwd', 'not a reference'],
      ['task:t_other', 'another task'],
      ['http://example.com/x', 'not a reference'],
    ] as const;
    for (const [index, [ref, why]] of refs.entries()) {
      const refused = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], refs: [{ ref, version: 1, digest: 'sha256:abcdef12' }], dedupeKey: `ref-${index}` }));
      expect(refused.problem).toContain(why);
    }
  });

  test('a same-root reference is kept with its version and digest', () => {
    const run = runFor(f.store, 't_res');
    const ok = submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], refs: [{ ref: 'task:t_coder', version: 3, digest: 'sha256:abcdef12' }], dedupeKey: 'good-ref' }));
    expect(ok.problem).toBeUndefined();
    expect(messageRows(f.store)[0]!.refs).toEqual([{ ref: 'task:t_coder', version: 3, digest: 'sha256:abcdef12' }]);
  });

  test('more than 24 references is refused by the closed template', () => {
    const run = runFor(f.store, 't_res');
    const refs = Array.from({ length: 25 }, (_, index) => ({ ref: `doc:d${index}`, version: 1, digest: 'sha256:abcdef12' }));
    expect(submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], refs, dedupeKey: 'many-refs' })).problem).toContain('does not match');
  });
});

describe('reading and delivery state', () => {
  test('a file is not a read; the prompt section is, and it happens once', () => {
    const run = runFor(f.store, 't_res');
    submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], priority: 'high', dedupeKey: 'read-1' }));
    const id = messageRows(f.store)[0]!.id;
    expect(deliveriesOf(f.store, id)[0]!.state).toBe('available');
    // A person looking at the inbox does not speak for the Bot.
    expect(inboundMessages(f.store.task('t_coder')!).length).toBe(1);
    expect(deliveriesOf(f.store, id)[0]!.state).toBe('available');
    const prompt = communicationForRun(f.store.task('t_coder')!);
    expect(prompt).toContain('New for you this turn (now read)');
    expect(prompt).toContain('fix the table');
    expect(deliveriesOf(f.store, id)[0]!.state).toBe('read');
    const second = communicationForRun(f.store.task('t_coder')!);
    expect(second).not.toContain('fix the table');
  });

  test('a team inbox check shows new messages once and then says there is nothing to poll', () => {
    const run = runFor(f.store, 't_res');
    submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], priority: 'high', dedupeKey: 'tool-inbox' }));
    const first = readInboxForRun(f.store.task('t_coder')!, run.id);
    expect(first).toContain('New for you this turn (now read)');
    expect(first).toContain('fix the table');
    expect(deliveriesOf(f.store, messageRows(f.store)[0]!.id)[0]!.state).toBe('read');
    // The next check is honest: the message is already read, so a poll cannot look productive.
    expect(readInboxForRun(f.store.task('t_coder')!, run.id)).toBe('');
  });

  test('a delivery cannot name another member’s directory', () => {
    const run = runFor(f.store, 't_res');
    submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], dedupeKey: 'dir-1' }));
    const coderFiles = inboxFiles('t_root', 't_coder');
    expect(coderFiles.some((path) => path.includes('/t_res/'))).toBe(false);
    expect(inboxFiles('t_root', 't_res')).toEqual([]);
    expect(joinTeam({ rootTaskId: 't_root', instanceId: '../escape', role: 'coder', talkId: 't_coder' }).problem).toContain('safe identifier');
    expect(() => inboxDir('t_root', '../escape')).toThrow();
  });
});

describe('messages are records, not acceptance', () => {
  test('an answer never changes the task status by itself and writes no check', () => {
    f.store.transition('t_res', ['queued'], 'working', {}, 'work');
    const before = f.store.task('t_res')!;
    const run = runFor(f.store, 't_res');
    submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], dedupeKey: 'status-1' }));
    const after = f.store.task('t_res')!;
    expect(after.status).toBe('working');
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(f.store.db.query('SELECT COUNT(*) n FROM checks').get()).toEqual({ n: 0 });
    expect(messagePage('t_root')[0]).toMatchObject({ kind: 'notice', fromGeneration: 1 });
  });

  test('the record is bounded to one root and one page', () => {
    const run = runFor(f.store, 't_res');
    for (let index = 0; index < 3; index++) submitCommunication(f.store.task('t_res')!, run.id, notice({ to: ['t_coder'], dedupeKey: `page-${index}` }));
    f.store.putTask(makeTask({ id: 't_other', role: 'chat' }));
    expect(messagePage('t_root')).toHaveLength(3);
    expect(messagePage('t_other')).toHaveLength(0);
    expect(messagePage('t_root', 0, 2)).toHaveLength(2);
  });
});

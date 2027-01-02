import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  communicationForRun,
  inboxFiles,
  joinTeam,
  leaveTeam,
  parkBlockingWait,
  pumpCommunication,
  recentWaits,
  recoverCommunication,
  revokeReference,
  submitCommunication,
  waitForAsk,
  waitingAskFor,
  withdrawMessage,
} from '../src/workspace/comm';
import { activities, review } from '../src/activity';
import { settleOrphans } from '../src/wake/worker';
import { ask, answer, deliveriesOf, fixture, makeTask, messageRows, notice, runFor, type Fixture } from './workspace-comm-support';

let f: Fixture;
beforeEach(() => {
  f = fixture();
});
afterEach(() => f.restore());

function task(id: string) {
  return f.store.task(id)!;
}

function noteEvents(taskId: string) {
  return f.store.inbox(taskId).filter((event) => event.kind === 'note');
}

describe('communication with a dependent plan part', () => {
  test('a high priority notice is available but cannot dispatch a part ahead of its prerequisites', () => {
    f.store.patchTask('t_coder', {dependsOn: ['a']});
    const sender = runFor(f.store, 't_res');
    const update = notice({priority: 'high'});
    expect(submitCommunication(task('t_res'), sender.id, update)).toEqual({blocking:false});
    expect(noteEvents('t_coder')).toHaveLength(0);
    expect(communicationForRun(task('t_coder'))).toContain('fix the table');
    expect(task('t_coder').status).toBe('queued');
    // An already running recipient still receives the normal signal.
    f.store.patchTask('t_coder', {status:'working'});
    submitCommunication(task('t_res'), sender.id, notice({priority:'high',dedupeKey:'next'}));
    expect(noteEvents('t_coder')).toHaveLength(1);
  });

  test('an upstream sender cannot park waiting for a dependent part to start', () => {
    f.store.patchTask('t_coder', {dependsOn: ['a']});
    const result = submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask());
    expect(result.blocking).toBe(false);
    expect(waitingAskFor('t_res')).toBeNull();
    expect(noteEvents('t_coder')).toHaveLength(0);
    expect(messageRows(f.store)).toHaveLength(1);
  });
});

describe('blocking Ask: park and resume', () => {
  test('a blocking Ask parks only the asker and one answer releases it exactly once', () => {
    const resRun = runFor(f.store, 't_res');
    const coderRun = runFor(f.store, 't_coder');
    const posted = submitCommunication(task('t_res'), resRun.id, ask({ to: ['t_coder'], dedupeKey: 'a1' }));
    expect(posted).toEqual({ blocking: true });
    const wait = waitingAskFor('t_res')!;
    expect(wait).toMatchObject({ answererInstance: 't_coder', state: 'waiting', depth: 1 });
    // Round 1: parking is idempotent and leaves the sibling untouched.
    expect(parkBlockingWait('t_res')!.parkedAt).not.toBeNull();
    expect(parkBlockingWait('t_res')!.askId).toBe(wait.askId);
    expect(task('t_res').status).toBe('waiting_input');
    expect(task('t_coder').status).toBe('queued');
    expect(f.store.ledgerRows('t_res').filter((row) => row.action === 'comm.wait.park')).toHaveLength(1);
    // Round 2: the answer is delivered and the asker is queued by the same decision.
    const answered = submitCommunication(task('t_coder'), coderRun.id, answer({ replyTo: wait.askId, dedupeKey: 'ans1' }));
    expect(answered).toEqual({ blocking: false });
    expect(task('t_res').status).toBe('queued');
    expect(waitForAsk(wait.askId)).toMatchObject({ state: 'answered', resumedAt: expect.any(Number) });
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(1);
    // Round 3: a second sweep, a restart and a duplicate delivery do not start the work twice.
    pumpCommunication();
    recoverCommunication();
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(1);
    expect(f.store.ledgerRows('t_res').filter((row) => row.action === 'comm.resume')).toHaveLength(1);
  });

  test('the resumed turn carries the answer even after a restart', () => {
    const resRun = runFor(f.store, 't_res');
    const coderRun = runFor(f.store, 't_coder');
    const wait = (submitCommunication(task('t_res'), resRun.id, ask({ dedupeKey: 'a1' })), waitingAskFor('t_res')!);
    parkBlockingWait('t_res');
    submitCommunication(task('t_coder'), coderRun.id, answer({ replyTo: wait.askId, dedupeKey: 'ans1' }));
    const first = communicationForRun(task('t_res'));
    expect(first).toContain('nanometres');
    expect(first).toContain('answer m_');
    // A later turn (as after a restart or a continue) still sees the answer to its own question.
    const second = communicationForRun(task('t_res'));
    expect(second).toContain('Answers to your questions');
    expect(second).toContain('nanometres');
  });

  test('a duplicate answer is recorded but changes nothing that was already decided', () => {
    const resRun = runFor(f.store, 't_res');
    const coderRun = runFor(f.store, 't_coder');
    submitCommunication(task('t_res'), resRun.id, ask({ dedupeKey: 'a1' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    submitCommunication(task('t_coder'), coderRun.id, answer({ replyTo: wait.askId, dedupeKey: 'ans1' }));
    const answered = waitForAsk(wait.askId)!;
    const inboxBefore = f.store.inbox('t_res').length;
    const late = submitCommunication(task('t_coder'), coderRun.id, answer({ replyTo: wait.askId, status: 'disputed', answer: 'no, picometres', dedupeKey: 'ans2' }));
    expect(late).toEqual({ blocking: false });
    // A second answer is a record, not another release or another turn.
    expect(f.store.inbox('t_res')).toHaveLength(inboxBefore);
    expect(waitForAsk(wait.askId)).toMatchObject({ state: 'answered', resumedAt: answered.resumedAt, answerId: answered.answerId });
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(1);
    expect(task('t_res').status).toBe('queued');
    // The late record is still in the correspondence for the next turn, not dropped.
    expect(messageRows(f.store).filter((row) => row.kind === 'answer')).toHaveLength(2);
  });
});

describe('wait graph boundaries', () => {
  test('round 1: a cycle never becomes a blocking edge and is escalated to the Host', () => {
    const resRun = runFor(f.store, 't_res');
    const coderRun = runFor(f.store, 't_coder');
    expect(submitCommunication(task('t_res'), resRun.id, ask({ to: ['t_coder'], dedupeKey: 'ab' })).blocking).toBe(true);
    const back = submitCommunication(task('t_coder'), coderRun.id, ask({ to: ['t_res'], dedupeKey: 'ba' }));
    expect(back.blocking).toBe(false);
    expect(waitingAskFor('t_coder')).toBeNull();
    const closed = recentWaits('t_root').find((wait) => wait.askerInstance === 't_coder')!;
    expect(closed.state).toBe('cancelled');
    expect(closed.reason).toContain('cycle');
    expect(f.store.ledgerRows('t_coder').some((row) => row.action === 'comm.escalate')).toBe(true);
    expect(f.store.events('t_root', 0).some((event) => event.event.kind === 'notice' && event.event.text.includes('cycle'))).toBe(true);
    // The refused edge is still a question: it was delivered and can be answered.
    expect(messageRows(f.store).filter((row) => row.kind === 'ask')).toHaveLength(2);
    expect(deliveriesOf(f.store, closed.askId)).toEqual([{ recipient: 't_res', state: 'available' }]);
  });

  test('round 2: a fourth wait layer is refused, three are allowed', () => {
    for (const id of ['t_3', 't_4', 't_5'])
      f.store.putTask(makeTask({ id, rootId: 't_root', parentId: 't_root', planKey: id, role: 'explore' }));
    const chain: [string, string][] = [
      ['t_res', 't_coder'],
      ['t_coder', 't_3'],
      ['t_3', 't_4'],
      ['t_4', 't_5'],
    ];
    const results = chain.map(([from, to], index) => {
      const run = runFor(f.store, from);
      return submitCommunication(task(from), run.id, ask({ to: [to], dedupeKey: `depth-${index}` }));
    });
    expect(results[0]).toEqual({ blocking: true });
    expect(results[1]).toEqual({ blocking: true });
    expect(results[2]).toEqual({ blocking: true });
    expect(results[3]!.blocking).toBe(false);
    const refused = recentWaits('t_root').find((wait) => wait.askerInstance === 't_4')!;
    expect(refused.reason).toContain('waits deep');
    expect(f.store.events('t_root', 0).some((event) => event.event.kind === 'notice' && event.event.text.includes('waits deep'))).toBe(true);
  });

  test('round 3: the open-Ask limit stops new questions but never the answers', () => {
    for (let index = 0; index < 10; index++) {
      const run = runFor(f.store, 't_res');
      expect(submitCommunication(task('t_res'), run.id, ask({ to: ['t_coder'], dedupeKey: `open-${index}` })).blocking).toBe(true);
    }
    const refused = submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ to: ['t_coder'], dedupeKey: 'open-10' }));
    expect(refused.problem).toContain('open questions');
    const wait = recentWaits('t_root')[0]!;
    const answered = submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'open-answer' }));
    expect(answered).toEqual({ blocking: false });
  });
});

describe('deadlines and lost recipients', () => {
  test('an expired Ask releases the asker with the reason and cannot be answered afterwards', () => {
    const resRun = runFor(f.store, 't_res');
    const deadline = Date.now() + 1_000;
    submitCommunication(task('t_res'), resRun.id, ask({ deadline, dedupeKey: 'deadline' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    const report = pumpCommunication(deadline + 1);
    expect(report.expired).toBe(1);
    expect(report.resumed).toBe(1);
    expect(task('t_res').status).toBe('queued');
    expect(waitForAsk(wait.askId)).toMatchObject({ state: 'expired', reason: expect.stringContaining('deadline') });
    expect(messageRows(f.store)[0]!.state).toBe('expired');
    expect(deliveriesOf(f.store, wait.askId)).toEqual([{ recipient: 't_coder', state: 'expired' }]);
    // A late answer is a record, not a restart.
    const late = submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'too-late' }));
    expect(late).toEqual({ blocking: false });
    expect(waitForAsk(wait.askId)!.state).toBe('expired');
    expect(f.store.ledgerRows('t_res').filter((row) => row.action === 'comm.resume')).toHaveLength(1);
  });

  test('a recipient that finished cancels the wait and releases the asker', () => {
    const resRun = runFor(f.store, 't_res');
    submitCommunication(task('t_res'), resRun.id, ask({ to: ['t_coder'], dedupeKey: 'gone' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    f.store.transition('t_coder', ['queued'], 'cancelled', {}, 'cancelled by the person');
    const report = pumpCommunication();
    expect(report.cancelled).toBe(1);
    expect(report.resumed).toBe(1);
    expect(waitForAsk(wait.askId)).toMatchObject({ state: 'cancelled', reason: expect.stringContaining('stopped') });
    expect(task('t_res').status).toBe('queued');
  });

  test('a member that leaves ends its questions; a replacement invalidates the old generation', () => {
    joinTeam({ rootTaskId: 't_root', instanceId: 't_coder', role: 'coder', talkId: 't_coder', taskId: 't_coder', generation: 1 });
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ to: ['t_coder'], dedupeKey: 'leave' }));
    const first = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    expect(leaveTeam('t_root', 't_coder', 'the branch closed')).toBe(true);
    // The leave closed the wait immediately; the sweep releases the asker it was holding.
    expect(waitForAsk(first.askId)!.state).toBe('cancelled');
    const report = pumpCommunication();
    expect(report.resumed).toBe(1);
    expect(waitForAsk(first.askId)!.state).toBe('cancelled');
    expect(task('t_res').status).toBe('queued');
    // A replaced instance cannot answer a question addressed to the earlier generation.
    joinTeam({ rootTaskId: 't_root', instanceId: 't_coder', role: 'coder', talkId: 't_coder', taskId: 't_coder', generation: 2 });
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ to: ['t_coder'], dedupeKey: 'generation' }));
    const second = waitingAskFor('t_res')!;
    f.store.db.query('UPDATE bot_delivery SET recipient_generation=1 WHERE message_id=?').run(second.askId);
    const refused = submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: second.askId, dedupeKey: 'stale-generation' }));
    expect(refused.problem).toContain('earlier generation');
  });
});

describe('withdrawal', () => {
  test('a sender can withdraw an unanswered Ask and the asker continues', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ dedupeKey: 'withdraw' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    const result = withdrawMessage(task('t_res'), wait.askId, 'wrong question');
    expect(result).toEqual({ withdrawn: true, problem: null });
    expect(waitForAsk(wait.askId)).toMatchObject({ state: 'cancelled', reason: expect.stringContaining('withdrawn') });
    expect(task('t_res').status).toBe('queued');
    expect(deliveriesOf(f.store, wait.askId)).toEqual([{ recipient: 't_coder', state: 'withdrawn' }]);
    expect(inboxFiles('t_root', 't_coder')).toEqual([]);
    expect(f.store.ledgerRows('t_res').some((row) => row.action === 'comm.withdraw')).toBe(true);
    // The withdrawn question cannot be answered.
    expect(submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'after-withdraw' })).problem).toContain('withdrawn');
  });

  test('only the sender or the Host may withdraw; an answer is never withdrawn', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'host-withdraw' }));
    const noticeId = messageRows(f.store)[0]!.id;
    expect(withdrawMessage(task('t_coder'), noticeId, 'not mine').problem).toContain('only the sender or the Host');
    expect(withdrawMessage(task('t_root'), noticeId, 'wrong instruction').withdrawn).toBe(true);
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ dedupeKey: 'answer-withdraw' }));
    const wait = waitingAskFor('t_res')!;
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'ans' }));
    const answerId = messageRows(f.store).find((row) => row.kind === 'answer')!.id;
    expect(withdrawMessage(task('t_coder'), answerId, 'regret').problem).toContain('correction');
  });

  test('an already answered Ask cannot be withdrawn', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ dedupeKey: 'answered' }));
    const wait = waitingAskFor('t_res')!;
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'ans' }));
    const result = withdrawMessage(task('t_res'), wait.askId, 'too late');
    expect(result.withdrawn).toBe(false);
    expect(result.problem).toContain('already been answered');
  });
});

describe('restart recovery', () => {
  test('a message recorded before its file is projected after the fact without a second wake', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, notice({ to: ['t_coder'], priority: 'high', dedupeKey: 'crash-file' }));
    const id = messageRows(f.store)[0]!.id;
    f.store.db.query("UPDATE bot_delivery SET state='queued' WHERE message_id=?").run(id);
    for (const path of inboxFiles('t_root', 't_coder')) require('node:fs').rmSync(path);
    expect(inboxFiles('t_root', 't_coder')).toEqual([]);
    const before = noteEvents('t_coder').length;
    const report = recoverCommunication();
    expect(report.projected).toBeGreaterThanOrEqual(1);
    expect(inboxFiles('t_root', 't_coder')).toHaveLength(1);
    expect(noteEvents('t_coder')).toHaveLength(before);
  });

  test('an answer recorded before its resume is resumed by the boot pass exactly once', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ dedupeKey: 'crash-answer' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'ans' }));
    // Rewind the writes a crash could have separated: the answer row stays, the resume does not.
    // The park marker is still on the task in that state, because the resume transaction owns both.
    f.store.patchTask('t_res', { meta: { ...f.store.task('t_res')!.meta, commWait: wait.askId } });
    f.store.db.query('UPDATE ask_wait SET resumed_at=NULL WHERE ask_id=?').run(wait.askId);
    f.store.db.query("UPDATE tasks SET status='waiting_input' WHERE id='t_res'");
    f.store.db.query("DELETE FROM inbox WHERE dedupe LIKE 'comm:resume:%'");
    const report = recoverCommunication();
    expect(report.resumed).toBe(1);
    expect(task('t_res').status).toBe('queued');
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(1);
    expect(recoverCommunication().resumed).toBe(0);
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(1);
  });

  test('the worker’s boot pass recovers communication before the scheduler starts', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ dedupeKey: 'boot' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'ans' }));
    f.store.patchTask('t_res', { meta: { ...f.store.task('t_res')!.meta, commWait: wait.askId } });
    f.store.db.query('UPDATE ask_wait SET resumed_at=NULL WHERE ask_id=?').run(wait.askId);
    f.store.db.query("UPDATE tasks SET status='waiting_input' WHERE id='t_res'");
    f.store.db.query("DELETE FROM inbox WHERE dedupe LIKE 'comm:resume:%'");
    settleOrphans();
    expect(task('t_res').status).toBe('queued');
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(1);
  });
});

describe('revoked references', () => {
  test('a message that cited the revoked version is withdrawn and its wait is released', () => {
    const resRun = runFor(f.store, 't_res');
    submitCommunication(task('t_res'), resRun.id, ask({ refs: [{ ref: 'doc:design', version: 2, digest: 'sha256:abcdef12' }], dedupeKey: 'cited-ask' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    const report = revokeReference({ rootTaskId: 't_root', ref: 'doc:design', version: 2, reason: 'the design was replaced' });
    expect(report.withdrawn).toBe(1);
    expect(report.resumed).toBe(1);
    expect(waitForAsk(wait.askId)!.state).toBe('cancelled');
    expect(task('t_res').status).toBe('queued');
    expect(deliveriesOf(f.store, wait.askId)).toEqual([{ recipient: 't_coder', state: 'withdrawn' }]);
    expect(f.store.ledgerRows('t_root').some((row) => row.action === 'comm.invalidate')).toBe(true);
  });

  test('an answer that cited the revoked version is invalidated, not silently reused', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ blocking: false, dedupeKey: 'ask' }));
    const askId = messageRows(f.store).find((row) => row.kind === 'ask')!.id;
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: askId, refs: [{ ref: 'doc:design', version: 2, digest: 'sha256:abcdef12' }], dedupeKey: 'ans' }));
    const report = revokeReference({ rootTaskId: 't_root', ref: 'doc:design', version: 2, reason: 'the design was replaced' });
    expect(report.invalidated).toBe(1);
    const invalidated = messageRows(f.store).find((row) => row.kind === 'answer')!;
    expect(invalidated.state).toBe('sent');
    expect(invalidated.invalidation).toContain('revoked');
    expect(f.store.events('t_root', 0).some((event) => event.event.kind === 'notice' && event.event.text.includes('re-check'))).toBe(true);
  });

  test('versions are monotonic and another reference is untouched', () => {
    const run = runFor(f.store, 't_res');
    submitCommunication(task('t_res'), run.id, notice({ refs: [{ ref: 'doc:design', version: 1, digest: 'sha256:abcdef12' }], dedupeKey: 'old' }));
    submitCommunication(task('t_res'), run.id, notice({ refs: [{ ref: 'doc:design', version: 3, digest: 'sha256:abcdef12' }], dedupeKey: 'new' }));
    submitCommunication(task('t_res'), run.id, notice({ refs: [{ ref: 'file:attachments/a.pdf', version: 1, digest: 'sha256:abcdef12' }], dedupeKey: 'other' }));
    const report = revokeReference({ rootTaskId: 't_root', ref: 'doc:design', version: 2, reason: 'replaced' });
    expect(report.withdrawn).toBe(1);
    const byKey = new Map(messageRows(f.store).map((row) => [row.dedupeKey, row]));
    expect(byKey.get('old')!.state).toBe('withdrawn');
    expect(byKey.get('new')!.state).toBe('sent');
    expect(byKey.get('other')!.state).toBe('sent');
    expect(revokeReference({ rootTaskId: 't_root', ref: '../x', version: 1, reason: 'bad' }).problem).not.toBeNull();
  });
});

describe('quota and rounds', () => {
  test('a full correspondence still accepts the answer that unblocks work', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ to: ['t_coder'], dedupeKey: 'pending-ask' }));
    const wait = waitingAskFor('t_res')!;
    const insert = f.store.db.query(
      `INSERT INTO bot_message(id,root_task_id,talk_id,from_instance,from_role,from_generation,kind,schema,to_json,body,refs,dedupe_key,body_sha256,bytes,blocking,state,created_at,expires_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (let index = 0; index < 200; index++)
      insert.run(`m_fill_${index}`, 't_root', 't_res', 't_res', 'researcher', 1, 'notice', 'notice.v1', '["t_coder"]', '{}', '[]', `fill-${index}`, 'sha256:00000000', 10, 0, 'sent', Date.now(), Date.now() + 1000);
    const refused = submitCommunication(task('t_res'), runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'full' }));
    expect(refused.problem).toContain('200 messages');
    const answered = submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'full-answer' }));
    expect(answered).toEqual({ blocking: false });
    expect(waitForAsk(wait.askId)!.state).toBe('answered');
  });

  test('an exchange has three rounds and then the Host decides', () => {
    const run = runFor(f.store, 't_res');
    const coderRun = runFor(f.store, 't_coder');
    let replyTo: string | null = null;
    const rounds: number[] = [];
    for (let index = 0; index < 5; index++) {
      const posted = submitCommunication(task('t_res'), run.id, ask({ blocking: false, replyTo, dedupeKey: `round-${index}` }));
      if (posted.problem) {
        expect(posted.problem).toContain('3 rounds');
        break;
      }
      const postedAsk = messageRows(f.store).find((row) => row.dedupeKey === `round-${index}`)!;
      rounds.push(postedAsk.rounds);
      submitCommunication(task('t_coder'), coderRun.id, answer({ replyTo: postedAsk.id, dedupeKey: `round-answer-${index}` }));
      replyTo = messageRows(f.store).find((row) => row.dedupeKey === `round-answer-${index}`)!.id;
    }
    expect(rounds).toEqual([0, 1, 2, 3]);
  });
});

describe('the Host as a correspondent', () => {
  test('an executor blocks on the Host and the Host answers without forwarding anything', () => {
    const coderRun = runFor(f.store, 't_coder');
    const hostRun = runFor(f.store, 't_root');
    const posted = submitCommunication(task('t_coder'), coderRun.id, ask({ to: ['host'], question: 'may I stop?', dedupeKey: 'to-host' }));
    expect(posted).toEqual({ blocking: true });
    const wait = waitingAskFor('t_coder')!;
    parkBlockingWait('t_coder');
    expect(task('t_coder').status).toBe('waiting_input');
    // The Host is one member of the root and receives its own inbox copy.
    expect(inboxFiles('t_root', 'host')).toHaveLength(1);
    const answered = submitCommunication(task('t_root'), hostRun.id, answer({ replyTo: wait.askId, answer: 'yes, stop', dedupeKey: 'host-answer' }));
    expect(answered).toEqual({ blocking: false });
    expect(task('t_coder').status).toBe('queued');
    expect(waitForAsk(wait.askId)).toMatchObject({ state: 'answered', answererInstance: 'host' });
  });

  test('the Host may ask any member and cannot be answered by anyone else', () => {
    const hostRun = runFor(f.store, 't_root');
    const resRun = runFor(f.store, 't_res');
    expect(submitCommunication(task('t_root'), hostRun.id, ask({ to: ['t_res'], dedupeKey: 'host-ask' })).blocking).toBe(true);
    const wait = waitingAskFor('t_root')!;
    const wrong = submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'wrong-answer' }));
    expect(wrong.problem).toContain('only the instance the question was addressed to');
    expect(submitCommunication(task('t_res'), resRun.id, answer({ replyTo: wait.askId, dedupeKey: 'right-answer' })).problem).toBeUndefined();
  });
});

describe('resume ownership', () => {
  test('an answer does not release a task that is waiting for the person or for another question', () => {
    const resRun = runFor(f.store, 't_res');
    submitCommunication(task('t_res'), resRun.id, ask({ to: ['t_coder'], dedupeKey: 'person-park' }));
    const first = waitingAskFor('t_res')!;
    // The person parked this task; the open Ask did not.
    f.store.transition('t_res', ['queued'], 'waiting_input', { meta: { ...task('t_res').meta, commWait: 'person' } }, 'waiting for the person');
    expect(parkBlockingWait('t_res')).toBeNull();
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: first.askId, dedupeKey: 'person-park-answer' }));
    expect(waitForAsk(first.askId)!.state).toBe('answered');
    expect(task('t_res').status).toBe('waiting_input');
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(0);
    expect(f.store.ledgerRows('t_res').filter((row) => row.action === 'comm.resume')).toHaveLength(0);
  });

  test('a second question does not steal the first question’s park', () => {
    const resRun = runFor(f.store, 't_res');
    submitCommunication(task('t_res'), resRun.id, ask({ to: ['t_coder'], dedupeKey: 'first' }));
    const first = waitingAskFor('t_res')!;
    expect(parkBlockingWait('t_res')!.askId).toBe(first.askId);
    // A second question while the item is already parked: it is not the park's owner.
    submitCommunication(task('t_res'), resRun.id, ask({ to: ['host'], dedupeKey: 'second' }));
    expect(parkBlockingWait('t_res')!.askId).toBe(first.askId);
    expect(f.store.ledgerRows('t_res').filter((row) => row.action === 'comm.wait.park')).toHaveLength(1);
  });
});

describe('late, blocked and unread', () => {
  test('a replay is answered from the record without a second projection or wake', () => {
    const run = runFor(f.store, 't_res');
    const value = notice({ to: ['t_coder'], priority: 'high', dedupeKey: 'replay' });
    submitCommunication(task('t_res'), run.id, value);
    const id = messageRows(f.store)[0]!.id;
    const attempts = (f.store.db.query('SELECT attempts a FROM bot_delivery WHERE message_id=?').get(id) as { a: number }).a;
    const wakes = noteEvents('t_coder').length;
    expect(submitCommunication(task('t_res'), run.id, value)).toEqual({ blocking: false });
    expect((f.store.db.query('SELECT attempts a FROM bot_delivery WHERE message_id=?').get(id) as { a: number }).a).toBe(attempts);
    expect(noteEvents('t_coder')).toHaveLength(wakes);
    expect(messageRows(f.store)).toHaveLength(1);
  });

  test('an answer does not reopen a blocked asker; it stays a readable record', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ dedupeKey: 'blocked' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    f.store.transition('t_res', ['waiting_input'], 'blocked', {}, 'needs a person decision');
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'ans' }));
    expect(task('t_res').status).toBe('blocked');
    expect(noteEvents('t_res').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(0);
    expect(waitForAsk(wait.askId)!.state).toBe('answered');
  });

  test('a member that leaves also ends the questions it asked', () => {
    joinTeam({ rootTaskId: 't_root', instanceId: 't_coder', role: 'coder', talkId: 't_coder', taskId: 't_coder', generation: 1 });
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, ask({ to: ['host'], dedupeKey: 'leaver-ask' }));
    const wait = waitingAskFor('t_coder')!;
    leaveTeam('t_root', 't_coder', 'the branch closed');
    expect(waitForAsk(wait.askId)!.state).toBe('cancelled');
    expect(f.store.inbox('t_root').filter((event) => event.dedupe?.startsWith('comm:resume'))).toHaveLength(0);
  });

  test('a spent budget stops new questions and notices but not answers', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ to: ['t_coder'], dedupeKey: 'before-spend' }));
    const wait = waitingAskFor('t_res')!;
    f.store.patchTask('t_root', { used: { toolCalls: 0, minutes: 0, cost: 1 } });
    const refused = submitCommunication(task('t_res'), runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'spent' }));
    expect(refused.problem).toContain('budget is spent');
    const answered = submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'spent-answer' }));
    expect(answered).toEqual({ blocking: false });
    expect(waitForAsk(wait.askId)!.state).toBe('answered');
  });

  test('a finished task cannot send or answer from an old run', () => {
    const coderRun = runFor(f.store, 't_coder');
    f.store.transition('t_coder', ['queued'], 'done', { result: 'built' }, 'finished');
    const refused = submitCommunication(task('t_coder'), coderRun.id, notice({ to: ['t_res'], dedupeKey: 'late-send' }));
    expect(refused.problem).toContain('task has finished');
    expect(messageRows(f.store)).toHaveLength(0);
  });

  test('a late answer to an expired question does not wake the asker again', () => {
    const deadline = Date.now() + 1_000;
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ deadline, dedupeKey: 'late-expiry' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    pumpCommunication(deadline + 1);
    const before = f.store.inbox('t_res').length;
    const late = submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'late-answer' }));
    expect(late).toEqual({ blocking: false });
    expect(f.store.inbox('t_res')).toHaveLength(before);
    expect(waitForAsk(wait.askId)!.state).toBe('expired');
    expect(messageRows(f.store).filter((row) => row.kind === 'answer')).toHaveLength(1);
  });

  test('an unread message past its retention is expired on the record', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'stale' }));
    const id = messageRows(f.store)[0]!.id;
    f.store.db.query('UPDATE bot_message SET expires_at=1 WHERE id=?').run(id);
    const report = pumpCommunication();
    expect(report.expired).toBe(1);
    expect(messageRows(f.store)[0]!.state).toBe('expired');
    expect(deliveriesOf(f.store, id)).toEqual([{ recipient: 't_coder', state: 'expired' }]);
  });
});

describe('the Reviewer reads the same record', () => {
  test('communication events are indexed once and a Reviewer checkpoint does not move twice', () => {
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, notice({ to: ['t_coder'], dedupeKey: 'rev-notice' }));
    submitCommunication(task('t_res'), runFor(f.store, 't_res').id, ask({ to: ['t_coder'], dedupeKey: 'rev-ask' }));
    const wait = waitingAskFor('t_res')!;
    parkBlockingWait('t_res');
    submitCommunication(task('t_coder'), runFor(f.store, 't_coder').id, answer({ replyTo: wait.askId, dedupeKey: 'rev-answer' }));
    const events = activities(f.store.db, 't_res', 0);
    expect(events.map((event) => `${event.source}:${event.type}`)).toContain('comm:comm.notice');
    expect(events.map((event) => `${event.source}:${event.type}`)).toContain('comm:comm.ask');
    expect(events.filter((event) => event.type === 'comm.answer').length).toBeGreaterThanOrEqual(1);
    const first = review(f.store.db, 't_res');
    expect(first.appended).toBe(true);
    expect(first.summary).toMatchObject({ authority: 'reviewer', recordOnly: true, changesStatus: false });
    const second = review(f.store.db, 't_res');
    expect(second.appended).toBe(false);
    const stored = f.store.db.query('SELECT COUNT(*) n FROM review_records WHERE conversation_id=?').get('t_res') as { n: number };
    expect(stored.n).toBe(1);
    // An answer is not a check and not an acceptance receipt.
    expect(f.store.db.query('SELECT COUNT(*) n FROM checks').get()).toEqual({ n: 0 });
  });
});

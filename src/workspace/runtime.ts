import { instructions, receipts } from './exchanges';
import { parallelEvidence } from './parallel-evidence';
import { db } from '../store';
import type { Run, Task } from '../types';
import { bindingProblem, resolveBinding } from './binding';
import { communicationForRun, inboundMessages, parkBlockingWait, readInboxForRun, submitCommunication, waitingAskFor } from './comm';
import { workspaceProblem } from './projection';
import { workspaceReadsForRun } from './revisions';
import { submissionProblem, permissionProblem } from '../engine/attempt';

function participant(task: Task, run: Run) {
  if (
    task.meta.actorScope === 'notify' ||
    task.meta.kind === 'self-review' ||
    task.meta.articleReading === '1' ||
    !['explore', 'build', 'operate'].includes(run.templateRole) ||
    run.initiator.startsWith('model-call:') ||
    !['work', 'continue', 'rework', 'verdict'].includes(run.purpose)
  )
    return false;
  const binding = resolveBinding(task);
  return !!binding && binding.kind !== 'standalone' && binding.rootTaskId === task.rootId && !bindingProblem(task);
}

export function teamTools(task: Task, run: Run): boolean {
  return participant(task, run) && run.purpose !== 'verdict' && !!task.planKey;
}
export function callTeamTool(task: Task, run: Run, name: string, input: unknown): string {
  const live = db().task(task.id);
  if (
    !live ||
    !teamTools(live, run) ||
    !run.attemptId ||
    submissionProblem(task.id, run.attemptId) ||
    permissionProblem(live) ||
    workspaceProblem(live, run.id) ||
    !db().db.query("SELECT 1 FROM workspace_run WHERE run_id=? AND task_id=? AND status='bound'").get(run.id, task.id)
  )
    throw Error('Team tool authorization expired');
  if (name === 'team_inbox')
    return (
      readInboxForRun(live, run.id) ||
      'No new messages. Do not call team_inbox again in this turn. If a required message has not arrived, finish the turn with a pass verdict; Core parks this task and wakes it when the sender acts.'
    );
  if (
    name !== 'team_send' ||
    !input ||
    typeof input !== 'object' ||
    !('message' in input) ||
    typeof input.message !== 'string' ||
    input.message.length > 18000
  )
    throw Error('Expected one serialized message');
  const value = JSON.parse(input.message);
  const sent = sendFromRun(live, run, value, true);
  if (sent.problem) throw Error(sent.problem);
  const row = db()
    .db.query(`SELECT id,kind,state FROM bot_message WHERE root_task_id=? AND from_instance=? AND dedupe_key=?`)
    .get(task.rootId, identityForTask(live).instanceId, value.dedupeKey);
  return JSON.stringify({
    recorded: row,
    blocking: sent.blocking,
    instruction: sent.blocking
      ? 'Stop and submit the turn now. Core will resume when answered.'
      : 'Do not resend. Recording is not proof of reading.',
  });
}
import { identityForTask } from './comm/members';
export function teamPrompt(task: Task, run: Run, tools = false, onProjected?: (confirm: () => void) => void): string {
  if (!participant(task, run)) return '';
  if (run.purpose === 'verdict')
    return 'Preserve a requested team submission only in verdict.communication. Notice is one-way and requiresReply must be false. No change of recipient or new action.';
  const section = communicationForRun(task, { onProjected, runId: run.id });
  const required = instructions(task);
  if (!section && !required.length) return '';
  return `${section}\nRequired exchanges: ${JSON.stringify(required)}. ${tools ? 'Use team_send immediately when ready, before writing your report. Pass the serialized JSON as message. Call team_inbox at most once per turn: if a required message has not arrived, do not poll — finish the turn with a pass verdict and Core will park this task until the sender acts. Never repeat a successful tool send in the verdict.' : 'Send ONE object in the communication field of your pass verdict.'} Notice always has requiresReply=false. Never change the assigned recipient or put this JSON in the answer. Use refs=[] unless citing a version actually supplied to you. A blocking ask pauses your work until a response or deadline. Do not block on a dependent or inactive teammate. If a question is addressed to you, answer it with answer.v1. Current UTC time ${new Date().toISOString()}.`;
}

export function pendingInterrupt(task: Task, run: Run) {
  if (!participant(task, run)) return false;
  return inboundMessages(task).some(
    ({ message, delivery }) =>
      delivery.state === 'available' &&
      (message.kind === 'ask' ||
        message.kind === 'answer' ||
        (message.kind === 'notice' &&
          (message.body.priority === 'high' || instructions(task).some((x) => x.side === 'receive' && x.sender === message.from)))),
  );
}

// This attests only to observed worker tools, not model transport or OS-level network traffic.
// Exclude tool-free verification so the evidence stays stable while the judge runs.
export function readOnlyTeamEvidence(task: Task) {
  const store = db();
  if (task.parentId || !task.meta.teamExchanges || task.meta.actorScope === 'notify') return null;
  const rows = store.runsNewest(257,task.id);
  if (!rows.length || rows.length > 256) return null;
  const tools = new Set<string>();
  let calls = 0, workers = 0;
  for (const {run} of rows) {
    if (run.harness !== 'pi' || run.trust !== 'read' || !Number.isSafeInteger(run.toolCalls) || run.toolCalls < 0) return null;
    const entry = store.task(run.taskId);
    if (!entry || entry.web || entry.trust !== 'read' || entry.meta.actorScope === 'notify') return null;
    const events = store.db.query(`SELECT json_extract(data,'$.name') AS name FROM events
      WHERE task_id=? AND run_id=? AND json_extract(data,'$.kind')='tool' AND json_extract(data,'$.phase')='start' LIMIT 257`)
      .all(run.taskId,run.id) as {name:string}[];
    if (events.length !== run.toolCalls || events.length > 256) return null;
    if (run.purpose === 'verify' && !events.length) continue;
    if (run.status !== 'ended') return null;
    for (const {name} of events) {
      if (!['read','ls','grep','find','team_inbox','team_send','workspace_read'].includes(name)) return null;
      tools.add(name);
    }
    if (run.purpose === 'work') workers++;
    calls += events.length;
  }
  if (!workers) return null;
  return {scope:'Pi task tools across the whole team. Excludes model transport and internal records.',
    webEnabled:false,trust:'read',webToolCalls:0,fileWriteToolCalls:0,calls,tools:[...tools].sort()};
}

/** Only routing facts. Message bodies and source paths are not disclosed to the verifier. */
export function communicationReceipts(task: Task): string {
  if (task.parentId || task.role === 'chat' || task.role === 'triage' || task.meta.actorScope === 'notify') return '';
  const evidence = receipts(task);
  const parallel = parallelEvidence(task);
  if (!parallel && !evidence.events.length && !evidence.reads.length && !evidence.checks.length) return '';
  const lines = [
    'Core team receipts. available means delivered, readAt means included in context. Cite the exact bracketed ID for an execution fact.',
  ];
  const add = (label: string, row: unknown) => {
    const data = JSON.stringify(row);
    lines.push(`[${label}-${new Bun.CryptoHasher('sha256').update(data).digest('hex').slice(0, 12)}] ${data}`);
  };
  const activity = readOnlyTeamEvidence(task);
  if (activity) add('tool-audit', activity);
  if (parallel) add('parallel', parallel);
  add('parts', evidence.parts);
  for (const entry of evidence.checks) add('exchange', entry);
  for (const read of evidence.reads) add('workspace_read', read);
  for (const event of evidence.events)
    if (!evidence.checks.some((c) => (c.receipt?.id === event.id && c.receipt.recipient === event.recipient) || c.answer?.id === event.id))
      add('message', event);
  return lines.join('\n');
}

export function sendFromRun(task: Task, run: Run, value: unknown, during = false) {
  const store = db();
  const live = store.task(task.id);
  const bound = store.db.query("SELECT 1 FROM workspace_run WHERE run_id=? AND task_id=? AND status='bound'").get(run.id, task.id);
  if (
    !bound ||
    !live ||
    !participant(live, run) ||
    !run.attemptId ||
    submissionProblem(task.id, run.attemptId) ||
    permissionProblem(live) ||
    workspaceProblem(live, run.id)
  ) {
    return { blocking: false, problem: 'Communication requires a current authorized team run.' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { blocking: false, problem: 'Expected one communication object.' };
  const message = value as { schema?: string; to?: unknown[]; refs?: unknown };
  const directed = instructions(live).filter((x) => x.side === 'send' && `${x.kind}.v1` === message.schema);
  if (directed.length && (!Array.isArray(message.to) || message.to.some((id) => !directed.some((x) => x.recipient === id))))
    return { blocking: false, problem: 'Wrong recipient for the planned exchange.' };
  const refs = message.refs;
  if (Array.isArray(refs) && refs.length) {
    const reads = workspaceReadsForRun(run.id);
    if (
      !refs.every(
        (ref) =>
          ref &&
          reads.some(
            (r) =>
              r.delivered &&
              !r.revokedAt &&
              ref.ref === `${r.domain}:${r.ref}` &&
              r.version === ref.version &&
              [r.digest, `sha256:${r.digest}`].includes(ref.digest),
          ),
      )
    ) {
      return { blocking: false, problem: 'The message cites material outside the current authorized read set.' };
    }
  }
  return store.tx(() => {
    const sent = submitCommunication(live, run.id, value);
    if (during) return sent;
    if (sent.blocking && waitingAskFor(task.id)) {
      const parked = parkBlockingWait(task.id);
      if (!parked || store.task(task.id)?.meta.commWait !== parked.askId) throw Error('Could not park the matching Ask');
      return sent;
    }
    return { ...sent, blocking: false };
  });
}

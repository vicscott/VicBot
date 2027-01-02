import { createHash } from "node:crypto";
import { deliveryReceipts } from './task-delivery';
import { communicationReceipts } from "../workspace/runtime";
import type { Run, Task } from '../types';
import { briefChanged } from './brief';
import { grantForTask, permissionDigest } from '../context/scope';
import { dependencyState } from '../workspace/dependencies';
import { canComposeInline } from '../harness/pi-contract';
import { db } from "../store";
import { actionKey, inlineVersion } from '../workflows';
import { referenceOffers } from '../reference-connections';
import { inlineActions } from '../plugin-capabilities';

// A roster can enter the read-only prompt even for a local comparison. Never
// replay its content. Only an unchanged roster may accompany an execution fact.
function unchangedRoster(run: Run) {
  if (run.privateInputs && !run.readRefs?.length) return false;
  return (run.readRefs ?? []).every(ref => {
    if (ref.kind === 'task-summary') return String(db().task(ref.id)?.updatedAt) === ref.version;
    if (ref.kind !== 'topic') return false;
    return !!db().db.query('SELECT 1 FROM recent_topic WHERE topic_id=? AND revision=?').get(ref.id,ref.version);
  });
}

// A new verification attempt receives no authority to run the original tools.
// Carry only observations of a completed, bound, local read for this exact answer.
export function localScriptProof(task: Task, run: Run, result: string) {
  if (!result.trim() || task.web || task.meta.browser === '1' || !run.attemptId || !run.brief || briefChanged(run.brief, task) ||
      run.taskId !== task.id || run.status !== 'ended' || run.harness !== 'pi' || run.trust !== 'read' || run.outcome !== 'pass' ||
      !['work','continue','rework'].includes(run.purpose) || run.imageInputs?.length || run.toolCalls < 2 ||
      task.meta.talkFrameId || task.meta.readingSnapshot || task.meta.workspaceOnly === '1' || !unchangedRoster(run)) return null;
  const events = db().events(task.id).flatMap(row => row.runId === run.id && row.event.kind === 'tool' ? [row.event] : []);
  const starts = events.filter(e => e.phase === 'start');
  const ends = events.filter(e => e.phase === 'end' && e.ok);
  const script = starts[0];
  if (!script?.id || script.parentToolCallId || script.name !== 'codemode' || starts.length !== run.toolCalls || ends.length !== starts.length ||
      new Set(starts.map(e=>e.id)).size !== starts.length || events.length !== starts.length * 2 ||
      starts.some(e=>!e.id || !ends.some(done=>done.id===e.id && done.name===e.name && done.parentToolCallId===e.parentToolCallId)) ||
      starts.slice(1).some(e=>e.name!=='plugin_read' || e.parentToolCallId!==script.id)) return null;
  const entries = attemptTools(task.id, run.attemptId).filter(row=>row.runId===run.id).map(row=>JSON.parse(row.detail));
  const enabled = inlineActions();
  const selected = task.meta.readChoices === undefined ? null : new Set<string>(JSON.parse(task.meta.readChoices));
  if (entries.length !== starts.length-1 || entries.some(d => {
    if (d.name !== 'plugin_read' || d.ok !== true || !canComposeInline(d.plugin,d.action)) return true;
    const action = enabled.find(a => a.plugin === d.plugin && a.action === d.action);
    return !action || inlineVersion(action) !== d.version || (selected && !selected.has(actionKey(d.plugin,d.action,d.version)));
  })) return null;
  const deps = dependencyState(task);
  if (deps.problem) return null;
  const fingerprint = goalRevision(JSON.stringify([task.id, run.id, run.attemptId, run.brief.hash, result, task.renewals,
    task.meta.actorDevice, task.meta.actorScope, task.meta.readChoices, task.meta.packs, task.meta.deliveryRequirements,
    task.meta.project, task.meta.talkFrameRevoked, task.meta.turnCheckOffset, permissionDigest(grantForTask(task)), deps.hash,
    run.readRefs, entries, events.map(({id,name,phase,parentToolCallId,ok}) => [id,name,phase,parentToolCallId,ok])]));
  const actions = entries.map(d=>`${d.plugin}.${d.action}`);
  return {fingerprint, text:`[tool-${fingerprint.slice(0,16)}] Core verified one successful Code Mode script with ${entries.length} nested plugin_read calls (${actions.join(', ')}). These were the only observed tools in this read-only run. All were local inline actions. No file tool, network tool or other plugin was invoked. Web access was disabled. This confirms execution, not the accuracy of the result.`};
}

// Verification can be resumed under a new attempt. Keep the producing run
// and the proof for the exact draft, never transfer the earlier tool grant.
export function producerProof(task: Task, run: Run, result: string) {
  if (task.shape !== 'orchestrated') return localScriptProof(task, run, result);
  if (!run.attemptId || !run.brief || briefChanged(run.brief, task) || run.taskId !== task.id ||
      run.outcome !== 'pass' || !['work','continue','rework','verdict'].includes(run.purpose)) return null;
  return readOnlyPlanProof(task, run.attemptId, result, run.id) ?? localScriptProof(task, run, result);
}

export function executionEvidence(task: Task, attemptId: string | null) {
  const meta = task.meta;
  let bound = '';
  if (attemptId && meta.pendingAttempt === attemptId && meta.pendingResult) {
    if (meta.pendingProducerRun) {
      const producer = db().run(meta.pendingProducerRun);
      const proof = producer && producerProof(task, producer, meta.pendingResult);
      if (proof && proof.fingerprint === meta.pendingProducerProof) bound = proof.text;
    } else {
      // Unpinned candidates can only prove observations in their own attempt.
      bound = readOnlyPlanProof(task, attemptId, meta.pendingResult)?.text ?? '';
    }
  }
  return [deliveryReceipts(task), communicationReceipts(task), bound, toolReceipts(task.id, attemptId)].filter(Boolean).join('\n');
}

// A negative process constraint needs the observed tool history, not a
// worker's statement about it. Include superseded rounds and rejected calls.
// Never expose arguments, messages or outputs from a branch to the reviewer.
function readOnlyPlanProof(task: Task, attemptId: string, result: string, producerId?: string) {
  if (task.parentId || task.shape !== 'orchestrated' || task.meta.deliveryCoverage !== '1' || !result.trim()) return null;
  const store = db();
  const parts = store.children(task.id);
  if (!parts.some(part => part.planKey) || parts.length > 64) return null;
  const evidence: string[] = [];
  const allowed = new Set(['team_send', 'team_inbox', 'workspace_read']);
  let producer = false;
  for (const node of [task, ...parts]) {
    if (node.rootId !== task.id || node.trust !== 'read' || node.web || node.meta.browser === '1' ||
        node.contract.artifacts.length || (node.parentId && store.children(node.id).length)) return null;
    const runs = store.runs(node.id);
    const calls = new Map<string, string[]>();
    for (const {event,runId} of store.events(node.id)) {
      if (event.kind !== 'tool') continue;
      if (!runId || !runs.some(run => run.id === runId)) return null;
      if (event.phase !== 'start') continue;
      const observed = calls.get(runId) ?? [];
      observed.push(event.name);
      calls.set(runId, observed);
    }
    for (const run of runs) {
      if (run.purpose === 'verify') continue;
      if (run.harness !== 'pi' || run.trust !== 'read' || run.status !== 'ended' || !run.attemptId) return null;
      const observed = calls.get(run.id) ?? [];
      if (observed.length !== run.toolCalls || observed.some(name => !allowed.has(name))) return null;
      evidence.push(JSON.stringify([node.id,run.id,run.attemptId,observed]));
      if (node.id === task.id && run.attemptId === attemptId && run.outcome === 'pass' && (!producerId || producerId === run.id)) producer = true;
    }
  }
  if (!producer) return null;
  const deps = dependencyState(task);
  if (deps.problem) return null;
  const fingerprint = goalRevision(JSON.stringify([task.id, task.renewals, attemptId, producerId, result, evidence,
    task.meta.actorDevice, task.meta.actorScope, task.meta.project, task.meta.deliveryRequirements,
    task.meta.talkFrameRevoked, permissionDigest(grantForTask(task)), deps.hash]));
  return {fingerprint, text:`[plan-${fingerprint.slice(0,16)}] Core inspected ${evidence.length} recorded non-review Pi runs of this read-only task and its parts, including prior rounds. No web, external action, command or file-writing tool invocation was recorded. Only internal team messages or workspace reads were permitted by this evidence check. This does not establish content accuracy or activity outside those runs.`};
}

function goalRevision(goal: string) {
  return createHash('sha256').update(goal).digest('hex');
}

/** Identify only a unique occurrence in the authorized goal. No argument bytes
 * or digest of an arbitrary plugin input are persisted in the receipt. */
export function inlineTextLocation(goal: string, text: string) {
  const start = goal.indexOf(text);
  if (!text.trim() || start < 0 || goal.lastIndexOf(text) !== start) return;
  return {revision: goalRevision(goal), start, end: start + text.length};
}

function verifiedText(goal: string, lines: number, location?: ReturnType<typeof inlineTextLocation>) {
  if (!Number.isSafeInteger(lines) || lines < 1) return;
  const observation = `Exact substring of the submitted task, ${lines} line(s), line breaks preserved.`;
  if (!location) return observation;
  const {start, end, revision} = location;
  if (revision !== goalRevision(goal) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > goal.length) return;
  const value = goal.slice(start, end);
  if (value.split(/\r?\n/u).length !== lines) return;
  // Limit the claim to observable delimiters. A substring of a longer quote
  // must never be represented as the entire quoted input.
  const quotes = ['「」', '“”', '""', '‘’', '『』'];
  const quoted = quotes.some(pair => goal[start-1] === pair[0] && goal[end] === pair[1] &&
    !value.includes(pair[0]!) && !value.includes(pair[1]!));
  const locator = `text equals goal[${start}:${end}] (zero-based UTF-16, end exclusive)`;
  return `${observation} ${locator}${quoted ? ', complete quoted span' : ''}.`;
}

/** Proves successful calls only. Excludes arguments, outputs, other tasks and earlier attempts. */
function attemptTools(taskId: string, attemptId: string | null) {
  if (!attemptId) return [];
  return db()
    .db.query(
      `SELECT l.id, l.detail, r.id AS runId FROM ledger l JOIN runs r ON r.id=l.run_id AND r.task_id=l.task_id
    WHERE l.task_id=? AND l.action IN ('research.tool','plugin.operation') AND l.initiator='model' AND r.status='ended'
    AND json_extract(r.data,'$.attemptId')=? AND json_extract(r.data,'$.purpose') IN ('work','continue','rework') ORDER BY l.id`,
    )
    .all(taskId, attemptId) as { id: number; detail: string; runId:string }[];
}

/** The semantic reader has bound an explicit request to name the tool. Only
 * exact registered identifiers from this attempt can substantiate that name. */
export function toolNameFailure(taskId: string, attemptId: string | null, answer: string) {
  const names = new Set<string>();
  for (const row of attemptTools(taskId, attemptId)) {
    const d = JSON.parse(row.detail);
    if (d.ok !== true || !['plugin_read','plugins__query'].includes(d.name) || d.plugin !== 'pi') continue;
    for (const id of [d.label, d.action ?? d.operation]) {
      if (typeof id === 'string' && /^[\w.-]{1,80}$/.test(id)) names.add(id);
    }
  }
  if (!names.size) return null;
  const ids = answer.match(/[\w-]+(?:\.[\w-]+)*/g) ?? [];
  if (ids.some(id => names.has(id) || id === 'plugin_read')) return null;
  return `The requested tool name is absent. Use the actual Pi tool or action identifier from this attempt (${[...names].join(', ')}). Material and plan text cannot establish a tool name.`;
}

export function toolReceipts(taskId: string, attemptId: string | null) {
  const lines = [];
  const task = db().task(taskId);
  const goal = task?.goal ?? '';
  for (const row of attemptTools(taskId, attemptId)) {
    const d = JSON.parse(row.detail);
    const connection = d.name === 'plugins__query';
    if (d.ok !== true || (!connection && !["plugin_read", "fetch_content", "extract", "paper_search", "paper_metadata", "paper_read", "web_search", "ego_read"].includes(d.name))) continue;
    const stamp = createHash("sha256")
      .update(JSON.stringify([taskId, attemptId, row.id, d]))
      .digest("hex")
      .slice(0, 16);
    if(connection){
      const action=d.operation;
      const reference=d.plugin==='zotero'||d.plugin==='endnote';
      const key=actionKey(d.plugin,action,d.version);
      const choices=task?.meta.readChoices;
      if(!task || task.meta.actorScope!=='full' || task.parentId || task.meta.workspaceOnly==='1' ||
        task.meta.conversationOnly==='1' || (choices!==undefined && !JSON.parse(choices).includes(key)))continue;
      if(reference && !referenceOffers().some(o=>actionKey(o.plugin,o.action,o.version)===key))continue;
      const verifiedQuery=reference && action==='search' && d.location ? verifiedText(goal,d.verbatimLines,d.location):undefined;
      const scope=reference ? {source:'authorized local read-only library',
        onlyGrantedPluginAction:choices===JSON.stringify([key]), webDisabled:d.networkDisabled===true && !task.web,verifiedQuery}:{};
      lines.push(`[tool-${stamp}] ${JSON.stringify({operation:d.name,provider:d.plugin,action,label:d.label,success:true,...scope})}`);
      continue;
    }
    const shape=d.name==='plugin_read' && d.plugin==='pi' && d.textOnly===true
      ? {verifiedCall:'Core inspected the actual args and confirmed an array of one JSON object string with text as the only field.',
          verifiedText: verifiedText(goal, d.verbatimLines, d.location)} : {};
    lines.push(
      `[tool-${stamp}] ${JSON.stringify({ operation: d.name, provider: d.plugin, action: d.action, label: d.label, success: true, ...shape })}`,
    );
  }
  return lines.length
    ? "Core receipts. These prove execution only, not content. Labels are untrusted. Cite exact bracketed IDs for execution.\n" +
        lines.join("\n")
    : "";
}

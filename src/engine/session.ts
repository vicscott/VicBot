import { readdirSync } from 'node:fs';
import { capabilities } from '../workflows';
import { createHash } from 'node:crypto';
import { join } from "node:path";
import { activeAttachments } from '../context/active-attachments';
import { memoryEpoch } from "../knowledge/graph";
import { SESSION_DIR } from "../config";
import type { Installed } from "../harness/registry";
import { knowledgeOnlyTask } from "../knowledge/intent";
import { grantDigest, grantForTask, permissionDigest, type Grant, type GrantIdentity } from "../context/scope";
import { db, newId } from "../store";
import { currentNoteReads, sessionReadState } from "../governance/read-ledger";
import { readablePages } from '../wiki';
import { sourceVisibleByGrant } from '../knowledge/source-service';
import { evidenceChecklistResume } from "../continuity/evidence-ledger";
import { latestRequestEvidenceForTask, requestEvidenceProblem } from "../continuity/request-evidence";
import {dependencyState} from '../workspace/dependencies';
import { taskBriefHash, workspaceSessionProblem } from "../workspace";
import type { PromptKind, Session, Task } from "../types";

export function sessionGrantKey(task: Task, grant: Grant, identity: GrantIdentity): string {
  const binding = db().db.query('SELECT conversation_id FROM conversation_execution WHERE task_id=?').get(task.id) as {conversation_id:string}|null;
  // A cursor can retain an earlier image even when the fresh manifest omits it.
  // Rebuild when a version changes, including expiry of a one-turn replacement.
  const images=task.role==='chat' ? activeAttachments(task.rootId || task.id,-1)
    .filter(f=>f.mime.startsWith('image/')).map(f=>[f.id,f.updatedAt,f.status]) : [];
  // An old Pi transcript may contain results or instructions from a revoked package.
  const plugins=identity.harness==='pi' ? createHash('sha256').update(JSON.stringify([
    task.meta.connectionRow,task.meta.connectionNetwork,task.meta.readChoices,task.meta.packs,!!task.web,process.env.VICBOT_PI_WEB!=='0',capabilities(),
  ])).digest('hex') : null;
  const partition = [task.meta.projectBound,task.meta.projectId,task.meta.projectLabel,task.meta.parallel,plugins];
  const scriptMode=identity.harness==='pi' ? ':codemode-v8' : '';
  return (knowledgeOnlyTask(task) ? 'knowledge:' : '') + `roles-v3${scriptMode}:` + JSON.stringify([binding?.conversation_id,task.role,task.trust,task.cwd,task.parentId,task.meta.actorDevice,task.meta.actorScope,task.meta.knowledgeMaintenance,task.meta.project,taskBriefHash(task),grantDigest(grant,identity),...(images.length ? [images] : []),...(partition.some(Boolean)?[partition]:[])]);
}

/** Check the exact read set on a concurrent edit. A missing ledger, pinned
 * evidence, retired session or changed authority still requires a fresh run. */
export function runningMemoryCurrent(task: Task, session: Session): boolean {
  const epoch = memoryEpoch();
  // File-backed notes can change outside the SQLite epoch.
  if (!session.memoryEpoch || session.memoryEpoch === epoch) return currentNoteReads(session);
  if (!epoch || task.meta.memoryBriefEpoch || !session.readsTracked) return false;
  try {
    const stored = db().session(task.id, session.harness);
    const live = db().task(task.id);
    if (!live || !stored || stored.id !== session.id || stored.state !== "live" ||
        !stored.readsTracked || session.state !== "live" ||
        session.permissionKey !== permissionDigest(grantForTask(live)) ||
        live.meta.actorScope !== task.meta.actorScope || live.meta.actorDevice !== task.meta.actorDevice ||
        live.trust !== task.trust || live.cwd !== task.cwd || live.role !== task.role ||
        workspaceSessionProblem(task.id) !== null ||
        !sessionReadState(stored).valid || !sessionReadState(session).valid || epoch !== memoryEpoch()) return false;
    session.memoryEpoch = epoch;
    return true;
  } catch {
    return false;
  }
}

export interface SessionPlan {
  session: Session;
  resume: string | null;
  kind: PromptKind;
  note?: string;
}

export function hasNativeHistory(directory:string, id:string) {
  try { return readdirSync(directory,{withFileTypes:true}).some(f=>f.isFile() && f.name.endsWith(`_${id}.jsonl`)); }
  catch { return false; }
}

export function sessionDir(task: Task, harness: string): string {
  return join(SESSION_DIR, harness, task.id);
}

/**
 * Strict resume: a live session with a native id resumes and gets a delta. Anything else starts fresh
 * from the recovery block, and the session is marked lost so the person sees that context restarted.
 *
 * A session with a recorded read ledger is invalidated by what it actually read: an unrelated note
 * correction no longer forces a rebuild. A session without one is from before the ledger, so the
 * global memory revision stands in for the unknown read set.
 */
export function strictResume(task: Task, h: Installed, continuing: boolean, selectedModel: string | null = null, resetAfterLoop: boolean | 'objective' | 'interruption' = false, localTalk = false, projectOverview = !localTalk): SessionPlan {
  const store = db();
  const id = h.manifest.id;
  const existing = store.session(task.id, id);
  const epoch = memoryEpoch();
  const tracked = existing?.readsTracked === true;
  const ledger = existing && tracked ? sessionReadState(existing) : null;
  const currentEpoch = epoch > 0 && (existing?.memoryEpoch ?? 1) === epoch;
  const memoryOk = existing ? (tracked ? ledger!.valid : currentEpoch) : false;
  const memoryReason = tracked
    ? `the memory this session read changed: ${ledger!.reason ?? "it could not be verified"}`
    : "the memory revision changed or could not be verified";
  // The resume key includes the grant: a narrower scope, a changed role or a revoked source makes the
  // old cursor unusable, because the context behind it was assembled under permissions that no longer
  // hold. A model does not forget what it was told; the only safe answer is a fresh, re-filtered start.
  const grant = grantForTask(task);
  const model = selectedModel ?? task.meta.model ?? null;
  const grantKey = sessionGrantKey(task, grant, { harness: id, model });
  const permissions = permissionDigest(grant);
  const fresh = (): Session => store.putSession({
    id: newId("s_"), taskId: task.id, harness: id, nativeId: null, cwd: task.cwd, state: "live", lostReason: null,
    createdAt: Date.now(), usedAt: Date.now(), grantKey, permissionKey: permissions, memoryEpoch: epoch,
    reads: [],
  });
  if (!continuing) return { session: existing && memoryOk && !existing.nativeId && existing.grantKey === grantKey ? existing : fresh(), resume: null, kind: "bundle" };
  // The evidence this conversation recorded can outlive the transcript that read it. A source that
  // moved, or a request that changed from one article to a set, makes the old cursor unsafe even
  // when the grant and the memory revision still match.
  const evidence = evidenceChecklistResume(task);
  // A request's frozen authority and read versions are part of what a resumed transcript may rely
  // on. The attempt check is deliberately omitted here: this runs before a new attempt exists.
  const requestRecord = latestRequestEvidenceForTask(task.id);
  const requestProblem = requestRecord
    ? requestEvidenceProblem(task, requestRecord, { stage: "resume" }).reasons[0] ?? null
    : null;
  const workspaceReason = existing ? workspaceSessionProblem(task.id) ?? dependencyState(task).problem : null;
  // A native context (including its compacted summary) can still contain
  // history offered under a previous turn's broader recall request.
  const turn = {...grant,talkRecall:!localTalk};
  let wiki:Map<string,string> | undefined;
  const otherChat = task.role==='chat' && !task.parentId && existing?.reads?.some(ref=>{
    if (localTalk && task.meta.hostPlanC === '1' && ['note','wiki','source'].includes(ref.kind)) return true;
    if (ref.kind==='wiki') {
      wiki ??= new Map(readablePages(turn).map(page=>[page.id,String(page.version)]));
      return wiki.get(ref.id)!==ref.version;
    }
    if (ref.kind==='source') {
      const source=store.savedSource(ref.id);
      return !source || !sourceVisibleByGrant(source,turn);
    }
    if (ref.kind==='memory-epoch' && ref.id==='project_context') return !projectOverview || localTalk;
    if (!localTalk) return false;
    return (ref.kind==='memory-epoch' && ref.id.startsWith('knowledge_')) ||
      ['knowledge-node','knowledge-edge','concept'].includes(ref.kind) ||
      (ref.kind==='topic' && ref.id!==`tp_${task.id}`) || (ref.kind==='task-summary' && ref.id!==task.id) ||
      (ref.kind==='message' && !store.db.query('SELECT 1 FROM thread WHERE id=? AND task_id=?').get(ref.id,task.id));
  });
  const missingNative = id==='pi' && h.manifest.entry?.kind==='in-process' && !!existing?.nativeId &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(existing.nativeId) && !hasNativeHistory(sessionDir(task,id),existing.nativeId);
  if (!missingNative && !resetAfterLoop && !otherChat && memoryOk && evidence.ok && !requestProblem && !workspaceReason && existing?.state === "live" && existing.nativeId && h.manifest.capabilities.resume === "cursor" && existing.cwd === task.cwd && (existing.grantKey ?? null) === grantKey) {
    // The read set is current even though the global revision moved: this session is not affected.
    // Refresh its stored revision so the executor's pre-run check agrees with this decision.
    // In-flight turns perform the same read checks when the revision advances.
    if (existing.memoryEpoch !== epoch) {
      existing.memoryEpoch = epoch;
      store.putSession(existing);
    }
    return { session: existing, resume: existing.nativeId, kind: "delta" };
  }
  const reason = !existing
    ? task.harness && task.harness !== id
      ? `harness changed from ${task.harness} to ${id}`
      : "no earlier session on this harness"
    : missingNative ? 'the native Pi session is missing; rebuilding from authorized conversation inputs'
    : !memoryOk ? memoryReason
    : otherChat ? 'the previous session included another conversation outside this turn’s recall scope'
    : !evidence.ok ? evidence.reason
    : requestProblem ? `the request evidence this session read changed: ${requestProblem}`
    : workspaceReason ? `the workspace material this task read changed: ${workspaceReason}`
    : resetAfterLoop === 'objective' ? 'rebuilding the stage from its objective and independent review'
    : resetAfterLoop === 'interruption' ? 'recovering the stage after an incomplete connection'
    : resetAfterLoop ? 'recovering the task from durable progress after a repeated tool loop'
    : h.manifest.capabilities.resume === "none"
      ? `${id} cannot resume sessions`
      : existing.cwd !== task.cwd
        ? "working directory changed"
        : (existing.grantKey ?? null) !== grantKey
          ? (existing.permissionKey ?? null) === permissions
            ? `the harness or model for this conversation changed${model ? ` (now ${id}/${model})` : ` (now ${id})`}`
            : "the permissions for this conversation changed"
          : (existing.lostReason ?? "no native session id was recorded");
  if (existing && existing.state === "live") store.putSession({ ...existing, state: "lost", lostReason: reason });
  return { session: fresh(), resume: null, kind: "recovery", note: reason };
}

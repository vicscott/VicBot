import {realpathSync,statSync} from 'node:fs';
import {resolveCwd} from './engine/create';
import { pinChoices,filenames } from './workflows';
import { propose, validateContract } from './engine/contract';
import { db } from "./store";
import { acknowledgeRows, readPage, withReadState } from './conversation-read';
import { activities, review } from "./activity";
import { briefVersions } from "./engine/brief-versions";
import { kick } from "./wake/kick";
import { linkTrace, markTrace, openTrace, withTrace } from './trace';
import { submit, type Actor, type IntakeResult } from "./engine/tasks";
import { personSaid } from "./engine/host";
import { conversationWritable } from "./semantics/intake";
import { grantForContext } from "./context/scope";
import { talkProjectMeta } from './context/talk-project';
import { ownerId } from "./recent-topic";
import { captureTalkFrame, recordTalkFrame, revokeTalkFrame } from "./context/talk-frame";
import { chairForTalk, pauseChair, recordHostTalk, resolveTalk, resumeChair, type ResolvedTalk } from "./workspace/binding";

export interface Conversation {
  id: string;
  kind: "standalone" | "main" | "branch";
  taskId: string | null;
  executionId: string | null;
  revision: number;
  cwd: string | null;
  project?: string | null;
}
/**
 * Who manages this Talk, from the persisted row and nothing else.
 *
 * A standalone or main Talk is managed by the Host; a branch by its one live Chair. When the manager
 * cannot be determined the result says so and asks for a rebind: the caller shows the Talk read-only
 * and never infers a manager from a model name, a task shape, a working directory or a message.
 */
export function conversationOwner(id: string): ResolvedTalk | null {
  return resolveTalk(id);
}

const projection = `SELECT c.rowid cursor,c.id,c.kind,c.task_id taskId,c.execution_id executionId,c.revision,c.cwd,p.project
 FROM conversations c LEFT JOIN conversation_project p ON p.conversation_id=c.id LEFT JOIN tasks t ON t.id=c.execution_id WHERE c.owner_scope='workspace'
 AND (c.execution_id IS NULL OR (t.id IS NOT NULL AND coalesce(json_extract(t.data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview') AND json_extract(t.data,'$.meta.mergedInto') IS NULL))`;
export function conversation(id: string): Conversation {
  const c = db()
    .db.query(projection + " AND c.id=?")
    .get(id) as Conversation | null;
  if (!c) throw Error("unknown conversation");
  return c;
}
export function readConversationRows(body:Record<string,unknown>, actor:Actor) {
  const {conversationId,rowIds}=body;
  if (Object.keys(body).length!==2 || typeof conversationId!=='string' || !conversationId || !Array.isArray(rowIds) ||
      rowIds.length<1 || rowIds.length>100 || rowIds.some(id=>!Number.isSafeInteger(id) || id<1)) throw Error('Invalid conversation read receipt.');
  return db().tx(()=>acknowledgeRows(conversation(conversationId),actor,[...new Set<number>(rowIds)]));
}

export function deviceConversationPage(params:URLSearchParams, actor:Actor) {
  if (params.get('view')!=='read-state') return conversationPage(params);
  if (actor.scope==='notify') throw Error('This device cannot access read receipts.');
  const id=params.get('id');
  if (!id) {
    const page=conversationPage(params);
    return {conversations:withReadState(page.conversations!,actor)};
  }
  const after=Number(params.get('after') ?? 0);
  if (!Number.isSafeInteger(after) || after<0) throw Error('invalid cursor');
  return readPage(conversation(id),actor,after);
}

export function conversationPage(params: URLSearchParams) {
  const id = params.get("id");
  const after = Number(params.get("after") ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) throw Error("invalid cursor");
  const sql = db().db;
  if (!id) return { conversations: sql.query(projection + ' AND c.rowid>? ORDER BY c.rowid LIMIT 200').all(after) as (Conversation & {cursor:number})[] };
  const c = conversation(id);
  if (params.get("view") === "activity") {
    const aggregate = params.get("scope") === "task";
    if (aggregate && c.kind !== "main") throw Error("task scope requires main conversation");
    const activity = activities(sql, aggregate ? c.taskId! : id, after, aggregate);
    return { activity, next: activity.at(-1)?.seq ?? after };
  }
  if (params.get("view") === "receipts") {
    const receipts = sql
      .query(
        `SELECT r.answer_id answerId,r.status,r.attempts FROM receipt_delivery r
      JOIN thread th ON th.id=r.answer_id WHERE th.conversation_id=? AND th.delivery<>'suppressed'
      AND r.answer_id>? ORDER BY r.answer_id LIMIT 200`,
      )
      .all(id, after) as { answerId: number }[];
    return { receipts, next: receipts.at(-1)?.answerId ?? after };
  }
  if (params.get("view") === "reviews")
    return {
      reviews: sql
        .query(
          "SELECT first_seq firstSeq,last_seq lastSeq,counts,summary FROM review_records WHERE conversation_id=? AND last_seq>? ORDER BY last_seq LIMIT 100",
        )
        .all(id, after)
        .map((r) => {
          const row = r as { firstSeq: number; lastSeq: number; counts: string; summary: string | null };
          return { ...row, counts: JSON.parse(row.counts), summary: row.summary ? JSON.parse(row.summary) : null };
        }),
    };
  if (params.get("view") === "brief") return { versions: c.taskId ? briefVersions(c.taskId, after) : [] };
  const rows = db().conversationRows(id, after);
  return { conversation: c, owner: conversationOwner(c.id), rows, next: rows.at(-1)?.id ?? after };
}
export function destination(id: string, actor: Actor) {
  const c = conversation(id);
  if (actor.scope === "notify" || (c.project && actor.scope!=='full') || (c.executionId && !conversationWritable(db().task(c.executionId), actor, false).ok))
    throw Error("conversation cannot receive messages");
  return c;
}
// Called only inside the same immediate write transaction as task creation.
function associate(id: string, execution: string, promote: boolean) {
  const sql = db().db;
  if (!sql.query("SELECT 1 FROM conversation_execution WHERE task_id=? AND conversation_id=?").get(execution, execution))
    throw Error("execution already bound");
  sql.query("UPDATE conversation_execution SET conversation_id=? WHERE task_id=?").run(id, execution);
  sql.query("DELETE FROM conversations WHERE id=?").run(execution);
  if (
    !sql
      .query(`UPDATE conversations SET execution_id=?,revision=revision+1,kind=?,task_id=? WHERE id=? AND kind='standalone'`)
      .run(execution, promote ? "main" : "standalone", promote ? execution : null, id).changes
  )
    throw Error("conversation changed");
  // The ownership row is written here, in the transaction that created the Task: an in-place
  // conversion keeps the conversation id, and the old execution binding stays for late results.
  recordHostTalk(id, promote ? "main" : "standalone", promote ? execution : null);
}
export function bindReading(id: string, execution: string, actor: Actor, created: boolean) {
  const c = destination(id, actor);
  if (c.kind === "branch") throw Error("reading requires an independent or main conversation");
  // An intentional re-share reuses an existing execution. Never steal an
  // execution from another conversation or rotate the default to the latest share.
  const sql = db().db;
  if (sql.query('SELECT 1 FROM conversation_execution WHERE task_id=? AND conversation_id=?').get(execution,id)) return;
  if (!created) throw Error('reading belongs to another conversation');
  if (!c.executionId) return associate(id, execution, false);
  if (
    !sql
      .query("UPDATE conversation_execution SET conversation_id=? WHERE task_id=? AND conversation_id=?")
      .run(id, execution, execution).changes
  )
    throw Error("reading already bound");
  sql.query("DELETE FROM conversations WHERE id=?").run(execution);
}
export function attachTurn(id: string, out: IntakeResult, actor: Actor) {
  const c = destination(id, actor);
  const execution = out.task?.id ?? out.row?.taskId;
  if (
    execution &&
    execution !== c.executionId &&
    !db().db.query("SELECT 1 FROM conversation_execution WHERE task_id=? AND conversation_id=?").get(execution, id)
  ) {
    if (c.executionId || c.kind !== "standalone" || out.task?.meta.actorDevice !== actor.device || out.task.parentId)
      throw Error("unexpected conversation target");
    if(db().task(execution)?.meta.projectBound==='1' && actor.scope!=='full')throw Error('full scope required for a project Talk');
    if (c.project && out.task?.meta.project!==c.project)throw Error('project changed during intake');
    associate(id, execution, false);
  }
  for (const row of [out.row, out.answer])
    if (row) {
      if (!row.taskId)
        db().db.query("UPDATE thread SET conversation_id=? WHERE id=? AND conversation_id IS NULL").run(id, row.id);
      if (db().threadRow(row.id)?.conversationId !== id) throw Error("message belongs to another conversation");
      row.conversationId = id;
    }
  return out;
}
export function createConversation(b: Record<string, unknown>, actor: Actor) {
  const sql = db().db;
  const cwd = typeof b.cwd === "string" && b.cwd.trim() ? b.cwd.trim() : null;
  if (cwd && actor.scope !== "full") throw Error("custom workspace requires full scope");
  if (b.type === "review.catchup") return review(sql, conversation(String(b.conversationId)).id);
  if (b.type === "talk.context.revoke") {
    const c = destination(String(b.conversationId), actor);
    const rootId = c.executionId ?? c.id;
    revokeTalkFrame(rootId, typeof b.reason === "string" && b.reason.trim() ? b.reason.trim().slice(0, 300) : "withdrawn by the person");
    return { conversation: conversation(c.id), revoked: true };
  }
  if (b.type === "branch.pause" || b.type === "branch.resume") {
    const branch = destination(String(b.conversationId), actor);
    if (branch.kind !== "branch" || !branch.executionId || branch.revision !== b.expectedRevision)
      throw Error("branch revision conflict");
    // The revision proves the person saw the branch they are acting on; the generation proves the
    // Chair that will resume is the one they paused. A replaced or revoked Chair may not be resumed.
    const chair = chairForTalk(branch.id);
    if (!chair) throw Error("this branch has no live Chair; bind one before pausing or resuming it");
    if (b.expectedGeneration !== undefined && Number(b.expectedGeneration) !== chair.generation)
      throw Error("branch Chair generation conflict");
    const pause = b.type === "branch.pause";
    if (pause) {
      const changed = pauseChair(branch.id, chair.generation);
      if (!changed.ok) throw Error(changed.reason);
      sql.query("INSERT OR IGNORE INTO branch_holds VALUES(?,?)").run(branch.executionId, Date.now());
    } else {
      if (chair.status === "paused") {
        const changed = resumeChair(branch.id, chair.generation);
        if (!changed.ok) throw Error(changed.reason);
      }
      sql.query("DELETE FROM branch_holds WHERE task_id=?").run(branch.executionId);
    }
    sql.query("UPDATE conversations SET revision=revision+1 WHERE id=?").run(branch.id);
    db().event(branch.executionId, null, { kind: "notice", text: pause ? "Branch paused before next batch" : "Branch resumed" });
    if (!pause) kick();
    return { conversation: conversation(branch.id), paused: pause };
  }
  if (b.type === "talk.create") {
    const project=typeof b.project==='string'?b.project.trim():'';
    if(b.project!==undefined && (actor.scope!=='full' || cwd || b.knowledgeProject!==undefined || b.outputs!==undefined || b.web!==undefined ||
       !project || project.length>80 || project.toLowerCase()==='general' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\s{2}/u.test(project)))throw Error('Invalid project');
    const id = crypto.randomUUID();
    sql.query("INSERT INTO conversations(id,kind,created_at,cwd) VALUES(?,'standalone',?,?)").run(id, Date.now(), cwd);
    if (b.home === true && !project && !cwd) sql.query('INSERT INTO home_talk(id) VALUES(?)').run(id);
    if(project)sql.query('INSERT INTO conversation_project(conversation_id,project) VALUES(?,?)').run(id,project);
    recordHostTalk(id, "standalone", null);
    return { conversation: conversation(id) };
  }
  const c = b.type === "talk.convert" ? conversation(String(b.conversationId)) : null;
  if (b.memoryScope !== undefined && (!c || b.memoryScope !== 'conversation')) throw Error('Invalid conversion memory scope');
  if (c?.project && actor.scope!=='full')throw Error('full scope required for a project Talk');
  if (c?.kind === "branch") throw Error("branch cannot be converted");
  if (c?.taskId) return { conversation: c, task: db().task(c.taskId) };
  if (c && (b.expectedRevision !== c.revision || cwd || (c.cwd && actor.scope !== "full")))
    throw Error("conversation revision or workspace conflict");
  if (typeof b.goal !== "string" || !b.goal.trim() || b.goal.length > 32000) throw Error("invalid goal");
  const goal = b.goal.trim();
  // Freeze what the person could already see before this becomes a task. The capture reads only
  // this conversation's visible rows; it is not a grant to read any other conversation.
  const frozen = c
    ? captureTalkFrame({
        conversationId: c.id,
        sourceTaskId: c.executionId,
        sourceRevision: c.revision,
        goal,
        actor: { userId: ownerId(), device: actor.device, channel: actor.device, scope: actor.scope },
        project: c.executionId ? db().task(c.executionId)?.meta.project ?? null : null,
        grant: grantForContext(c.executionId, actor.scope),
      })
    : null;
  const maintenance = b.knowledgeProject;
  if (maintenance !== undefined && (b.effort!==undefined || b.criteria!==undefined || b.strategy!==undefined)) throw Error('Maintenance tasks have their own review settings');
  if (b.effort!==undefined && b.effort!=='standard' && b.effort!=='deep') throw Error('Invalid task effort');
  if (b.effort==='deep' && actor.scope!=='full') throw Error('Deep work requires full scope');
  if (b.strategy!==undefined && b.strategy!=='single' && b.strategy!=='orchestrated') throw Error('Invalid task strategy');
  const effort = b.effort==='deep'?'deep':'standard';
  if(b.project!==undefined&&(c||maintenance!==undefined||actor.scope!=='full'||typeof b.project!=='string'||!b.project.trim()||b.project.length>100))throw Error('Invalid project');
  if(b.web!==undefined && (maintenance!==undefined || actor.scope!=='full' || typeof b.web!=='boolean'))throw Error('Invalid web research setting');
  const web=actor.scope==='full' && maintenance===undefined && b.web!==false;
  const files=b.outputs;
  if(b.choices!==undefined&&(actor.scope!=='full'||maintenance!==undefined))throw Error('Custom tool selection requires a full-access task');
  const temporary = b.taskWorkspace === true;
  if (b.taskWorkspace !== undefined && (!temporary || b.type !== 'task.create' || files === undefined || (b.cwd!==undefined && !cwd)))
    throw Error('Task workspace delivery needs explicit filenames');
  const choices=pinChoices(b.choices,web,temporary || !!(c?.cwd??cwd));
  if(files!==undefined && (actor.scope!=='full'||c||maintenance!==undefined||(!cwd && !temporary)||!filenames(files).length))throw Error('Specify distinct output filenames and an authorized working directory');
  const outputs=files as string[]|undefined;
  if(outputs && b.strategy==='orchestrated') throw Error('File delivery requires a single writer');
  const constraints=b.criteria===undefined ? [] : validateContract({constraints:b.criteria,acceptance:[]}).constraints;
  if (b.citationSupport !== undefined && (typeof b.citationSupport !== 'boolean' || maintenance !== undefined)) throw Error('Invalid citation support option');
  const contract = outputs ? {
    artifacts:outputs, constraints,
    acceptance:[...outputs.map((path,i)=>({id:`file-${i}`,kind:'artifact' as const,path,minBytes:1})),
      {id:'delivery',kind:'judge' as const,rubric:'Verify the actual delivered files against every requirement. An inline preview cannot replace a file.'}],
  } : constraints.length || b.citationSupport === true ? {...propose(goal,'explore',effort),constraints} : undefined;
  if (contract && b.citationSupport === true) {
    for (const check of contract.acceptance) if (check.kind === 'judge') Object.assign(check,{citationSupport:true});
  }
  if (
    maintenance !== undefined &&
    (actor.scope !== "full" || c || cwd || typeof maintenance !== "string" || !maintenance.trim() || maintenance.length > 100)
  )
    throw Error("knowledge maintenance requires a full-scope project grant");
  // The caller's idempotency transaction already owns the conversion id. Open
  // one request only after validation and before the goal row and queue entry.
  const traceId=c ? openTrace() : null;
  const inputDir=temporary && cwd ? realpathSync(resolveCwd(cwd,'')) : undefined;
  const source=inputDir ? statSync(inputDir) : null;
  const task = withTrace(traceId,()=>submit(goal, { fresh: true, cwd: temporary ? undefined : c?.cwd ?? cwd ?? undefined }, actor, {
    ...(typeof maintenance === "string" ? { meta: { project: maintenance.trim(), knowledgeMaintenance: "1", packs: "[]" } }
      : {meta:{...choices,deliveryCoverage:'1', ...(b.memoryScope === 'conversation' ? {conversationOnly:'1'} : talkProjectMeta(c?.id,actor)), ...(typeof b.project==='string'?{project:b.project.trim()}:{}), ...(outputs?{fileDelivery:'1',...(web?{publicLookup:'1'}:{})}:{}), ...(temporary ? {taskWorkspace:'1'} : {}), ...(inputDir && source ? {inputDir,inputIdentity:`${source.dev}:${source.ino}`} : {}), ...(temporary || (c?.cwd ?? cwd) ? { workspaceOnly:'1' } : {})}}),
    contract,
    plan: {
      route: maintenance || outputs ? "build" : "explore",
      effort,
      shape: maintenance || outputs || b.strategy==='single' ? "single" : "orchestrated",
      web,
      research: false,
      chat: false,
      knowledgeOnly: false,
    },
    onCreated(t) {
      if (c) {
        associate(c.id, t.id, true);
        if (frozen) recordTalkFrame(t, frozen);
      }
      personSaid(goal, t.id);
    },
  }));
  if(traceId) {
    linkTrace(traceId,task.id);
    markTrace(traceId,'enqueue');
  }
  return { conversation: conversation(c?.id ?? task.id), task, ...(traceId ? {traceId} : {}) };
}

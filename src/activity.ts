import { matches } from '../templates/contracts/fields';
import { reviewerV1 } from '../templates/contracts/reviewer';
import type { Database } from "bun:sqlite";
import { goalOmissionReview, type GoalEvidence } from "./reviewer/goal-omission";
import { ensureCommunicationSchema } from "./workspace/comm/schema";

// Only structural facts enter this index. Details are references into the original
// records, never copied tool arguments, model output, prompts or exception text.
export function migrateActivity(sql: Database) {
  sql
    .transaction(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS conversation_activity(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, task_id TEXT, run_id TEXT,
      ts INTEGER NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL, type TEXT NOT NULL, bot TEXT NOT NULL,
      phase TEXT, ok INTEGER, UNIQUE(source,ref));
      CREATE TABLE IF NOT EXISTS operator_grants(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,device TEXT NOT NULL,
        account TEXT NOT NULL,action TEXT NOT NULL,digest TEXT NOT NULL,binding TEXT NOT NULL,expires INTEGER NOT NULL,
        state TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS operator_by_task ON operator_grants(task_id,created_at);
      CREATE TRIGGER IF NOT EXISTS operator_authorized AFTER INSERT ON operator_grants BEGIN
        INSERT INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase)
        SELECT conversation_id,new.task_id,new.created_at,'operator',new.rowid||'/authorized','mail.'||new.action,'operator',new.state
        FROM conversation_execution WHERE task_id=new.task_id;
      END;
      CREATE TRIGGER IF NOT EXISTS operator_result AFTER UPDATE OF state ON operator_grants WHEN old.state<>new.state BEGIN
        INSERT INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase)
        SELECT conversation_id,new.task_id,CAST(unixepoch('subsec')*1000 AS INTEGER),'operator',new.rowid||'/'||new.state,'mail.'||new.action,'operator',new.state
        FROM conversation_execution WHERE task_id=new.task_id;
      END;
      CREATE INDEX IF NOT EXISTS activity_cursor ON conversation_activity(conversation_id,seq);
      CREATE INDEX IF NOT EXISTS activity_task ON conversation_activity(task_id,seq);
      CREATE TABLE IF NOT EXISTS review_records(conversation_id TEXT, first_seq INTEGER, last_seq INTEGER, counts TEXT NOT NULL,
        PRIMARY KEY(conversation_id,last_seq));
      CREATE TRIGGER IF NOT EXISTS activity_rebind AFTER UPDATE OF conversation_id ON conversation_execution BEGIN
        UPDATE conversation_activity SET conversation_id=new.conversation_id WHERE task_id=new.task_id; END;`);
      if (!sql.query("SELECT 1 FROM pragma_table_info('review_records') WHERE name='summary'").get())
        sql.exec("ALTER TABLE review_records ADD COLUMN summary TEXT");
      sql.exec(`CREATE TRIGGER IF NOT EXISTS review_move AFTER UPDATE OF conversation_id ON conversation_activity
        WHEN old.conversation_id<>new.conversation_id BEGIN
        DELETE FROM review_records WHERE conversation_id IN(old.conversation_id,new.conversation_id) AND last_seq>=old.seq;
      END;`);
      const first = !sql.query("SELECT 1 FROM index_meta WHERE name='activity_v1'").get();
      const eventKind = "json_extract(x.data,'$.kind')";
      const index = (
        table: string,
        ref: string,
        ts: string,
        kind: string,
        run = "NULL",
        phase = "NULL",
        ok = "NULL",
        filter = "1",
      ) => {
        const task = "x.task_id";
        const role =
          table === "thread"
            ? "x.author"
            : table === "events"
              ? `CASE coalesce(json_extract(r.data,'$.templateRole'),json_extract(t.data,'$.role')) WHEN 'explore' THEN 'researcher' WHEN 'build' THEN 'coder' WHEN 'operate' THEN 'operator' WHEN 'verify' THEN 'verifier' WHEN 'tune' THEN 'researcher' ELSE 'host' END`
              : "'host'";
        const select = `INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,run_id,ts,source,ref,type,bot,phase,ok)
        SELECT e.conversation_id,${task},${run},${ts},'${table}',${ref},${kind},${role},${phase},${ok}
        FROM ${table} x JOIN conversation_execution e ON e.task_id=${task}
        ${table === "events" ? `LEFT JOIN runs r ON r.id=x.run_id LEFT JOIN tasks t ON t.id=x.task_id` : ""} WHERE ${filter}`;
        if (first) sql.exec(select + " ORDER BY x.rowid");
        sql.exec(
          `CREATE TRIGGER IF NOT EXISTS activity_${table} AFTER INSERT ON ${table} BEGIN ${select} AND x.rowid=new.rowid; END;`,
        );
      };
      index(
        "events",
        "x.seq",
        "x.ts",
        eventKind,
        "x.run_id",
        `coalesce(json_extract(x.data,'$.phase'),json_extract(x.data,'$.decision'),json_extract(x.data,'$.to'))`,
        "json_extract(x.data,'$.ok')",
        `${eventKind} NOT IN ('thinking','text')`,
      );
      index("ledger", "x.id", "x.ts", "x.action", "x.run_id");
      index("thread", "x.id", "x.ts", "'message.'||x.kind", "NULL", "x.delivery", "NULL", "x.delivery<>'suppressed'");
      index("checks", "x.id", "x.ts", "'check.'||x.kind", "x.run_id", "NULL", "x.ok");
      index("task_brief_versions", "x.task_id||'/'||x.revision", "x.created_at", "'brief'", "NULL", "x.revision");
      // A removed observation invalidates its interval and every later checkpoint.
      // Rebuild from the last intact interval, including after restart.
      sql.exec(`CREATE TRIGGER IF NOT EXISTS review_forget AFTER DELETE ON conversation_activity BEGIN
        DELETE FROM review_records WHERE conversation_id=old.conversation_id AND last_seq>=old.seq;
      END;
      CREATE TRIGGER IF NOT EXISTS activity_message_delete AFTER DELETE ON thread BEGIN
        DELETE FROM conversation_activity WHERE source='thread' AND ref=CAST(old.id AS TEXT);
      END;
      CREATE TRIGGER IF NOT EXISTS activity_message_move AFTER UPDATE OF conversation_id,delivery ON thread BEGIN
      DELETE FROM conversation_activity WHERE source='thread' AND ref=CAST(new.id AS TEXT) AND (new.delivery='suppressed' OR new.conversation_id IS NULL OR conversation_id<>new.conversation_id);
      INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase)
        SELECT new.conversation_id,new.task_id,new.ts,'thread',new.id,'message.'||new.kind,new.author,new.delivery
        WHERE new.conversation_id IS NOT NULL AND new.delivery<>'suppressed'; END;`);
      if (first) sql.exec("INSERT INTO index_meta VALUES('activity_v1','1')");
      communicationIndex(sql);
    })
    .immediate();
}

/**
 * Bot correspondence in the same observation stream as runs and checks.
 *
 * A message is created in its sender's talk; a delivery, a read and an answer are recorded against the
 * recipient's talk, so each Reviewer sees what reached its own branch. Every row is keyed by the
 * message, the recipient and the state it reached: a retried projection, a re-run of the sweep or a
 * restart inserts the same key and the unique index drops it, which is what makes "recorded once"
 * survive a crash. An Answer is an observation here — it never writes a check, an acceptance receipt
 * or a task status.
 */
function communicationIndex(sql: Database): void {
  ensureCommunicationSchema(sql);
  sql.exec(`
  CREATE TRIGGER IF NOT EXISTS comm_message_new AFTER INSERT ON bot_message BEGIN
    INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,run_id,ts,source,ref,type,bot,phase,ok)
    VALUES(new.talk_id,NULL,new.run_id,new.created_at,'comm','m:'||new.id||':created','comm.'||new.kind,new.from_instance,'created',1);
  END;
  CREATE TRIGGER IF NOT EXISTS comm_message_state AFTER UPDATE OF state ON bot_message WHEN old.state<>new.state BEGIN
    INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,run_id,ts,source,ref,type,bot,phase,ok)
    VALUES(new.talk_id,NULL,new.run_id,CAST(unixepoch('subsec')*1000 AS INTEGER),'comm','m:'||new.id||':'||new.state,'comm.'||new.kind,new.from_instance,new.state,NULL);
  END;
  CREATE TRIGGER IF NOT EXISTS comm_delivery_new AFTER INSERT ON bot_delivery WHEN new.recipient_talk_id IS NOT NULL BEGIN
    INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase,ok)
    SELECT new.recipient_talk_id,new.recipient_task_id,CAST(unixepoch('subsec')*1000 AS INTEGER),'comm',
      'd:'||new.message_id||':'||new.recipient_instance||':'||new.state,'comm.'||m.kind,m.from_instance,new.state,1
    FROM bot_message m WHERE m.id=new.message_id;
  END;
  CREATE TRIGGER IF NOT EXISTS comm_delivery_state AFTER UPDATE OF state ON bot_delivery WHEN old.state<>new.state AND new.recipient_talk_id IS NOT NULL BEGIN
    INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase,ok)
    SELECT new.recipient_talk_id,new.recipient_task_id,CAST(unixepoch('subsec')*1000 AS INTEGER),'comm',
      'd:'||new.message_id||':'||new.recipient_instance||':'||new.state,'comm.'||m.kind,m.from_instance,new.state,NULL
    FROM bot_message m WHERE m.id=new.message_id;
  END;
  CREATE TRIGGER IF NOT EXISTS comm_wait_new AFTER INSERT ON ask_wait BEGIN
    INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase,ok)
    VALUES(new.asker_talk_id,new.asker_task_id,new.created_at,'comm','w:'||new.ask_id||':created','comm.ask',new.asker_instance,new.state,NULL);
  END;
  CREATE TRIGGER IF NOT EXISTS comm_wait_state AFTER UPDATE OF state ON ask_wait WHEN old.state<>new.state BEGIN
    INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase,ok)
    VALUES(new.asker_talk_id,new.asker_task_id,CAST(unixepoch('subsec')*1000 AS INTEGER),'comm','w:'||new.ask_id||':'||new.state,'comm.ask',new.asker_instance,new.state,NULL);
  END;
  CREATE INDEX IF NOT EXISTS activity_comm ON conversation_activity(source,ref) WHERE source='comm';`);
  const done = sql.query("SELECT 1 FROM index_meta WHERE name='comm_v1'").get();
  if (done) return;
  // One backfill for a restored database: current rows become observations once, current state only.
  sql.exec(`INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,run_id,ts,source,ref,type,bot,phase,ok)
    SELECT talk_id,NULL,run_id,created_at,'comm','m:'||id||':created','comm.'||kind,from_instance,'created',1 FROM bot_message;`);
  sql.exec(`INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase,ok)
    SELECT d.recipient_talk_id,d.recipient_task_id,CAST(unixepoch('subsec')*1000 AS INTEGER),'comm',
      'd:'||d.message_id||':'||d.recipient_instance||':'||d.state,'comm.'||m.kind,m.from_instance,d.state,1
    FROM bot_delivery d JOIN bot_message m ON m.id=d.message_id WHERE d.recipient_talk_id IS NOT NULL;`);
  sql.exec(`INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase,ok)
    SELECT asker_talk_id,asker_task_id,created_at,'comm','w:'||ask_id||':created','comm.ask',asker_instance,state,NULL FROM ask_wait;`);
  sql.exec("INSERT INTO index_meta(name,value) VALUES('comm_v1','1')");
}

interface Activity {
  seq: number;
  taskId: string | null;
  ts: number;
  type: string;
  bot: string;
  ok: number | null;
  phase: string | null;
  source: string;
  ref: string;
}

// Keep observations tied to evidence. A status transition or failed check is
// reportable without copying tool output or asking a model to infer success.
function summarize(batch: Activity[], sql: Database, conversationId: string) {
  const observations = batch.filter((e) => e.bot !== "reviewer");
  const failures = observations.filter(
    (e) => e.ok === 0 || (e.type === "status" && ["failed", "blocked"].includes(e.phase ?? "")),
  );
  const lastStatus = observations.findLast((e) => e.type === "status");
  const actions = new Map<string, Activity>();
  for (const event of observations) if (event.source === "operator") actions.set(event.ref.split("/")[0]!, event);
  const uncertain = [...actions.values()].filter((e) => e.phase === "unknown");
  // One Talk can own several readings. Review the execution that actually completed.
  const taskId = batch.findLast(event => event.taskId && ((event.type === 'status' && event.phase === 'done') ||
    (event.type === 'verdict' && event.phase === 'pass')))?.taskId ?? batch.at(-1)?.taskId ?? null;
  // The goal check is deterministic: it reads the brief version that was in force at the final
  // event and the checks/artifact receipts recorded by then. It never starts a reviewer run.
  const goalReview = taskId ? goalOmissionReview(sql, taskId, batch.filter(event => event.taskId === taskId)) : null;
  const goalEvidence: GoalEvidence[] = goalReview?.items.flatMap((item) => item.evidence) ?? [];
  const evidence = [...failures, ...uncertain, ...(lastStatus ? [lastStatus] : [])]
    .map(({ seq, source, ref }) => ({ seq, source, ref }))
    .concat(goalEvidence)
    .filter((entry, index, all) => all.findIndex((other) => other.seq === entry.seq && other.source === entry.source && other.ref === entry.ref) === index)
    .slice(0, 20);
  return {
    version: 1,
    // A Reviewer batch is an observation, not a decision. The Host's acceptance is a separate ledger
    // row written by the completion path; this summary must never be read as a status change.
    authority: "reviewer" as const,
    recordOnly: true as const,
    changesStatus: false as const,
    scope: { conversationId, taskId, firstSeq: batch[0]?.seq ?? 0, lastSeq: batch.at(-1)?.seq ?? 0 },
    observations: observations.length,
    failures: failures.length,
    unconfirmedInInterval: uncertain.length,
    lastStatus: lastStatus?.phase ?? null,
    // Kept with the summary so the Record can open that task's controls without guessing.
    ...(taskId ? { taskId } : {}),
    ...(goalReview ? { goalReview } : {}),
    evidence,
    text:
      `本段记录 ${observations.length} 项活动，其中 ${failures.length} 项报告失败或阻塞。` +
      (lastStatus ? `最后一次状态变更为 ${lastStatus.phase}。` : "") +
      (uncertain.length ? `本段有 ${uncertain.length} 次外部操作未见最终回执，请核对后续记录。` : "") +
      (goalReview?.text ? `\n${goalReview.text}` : ""),
  };
}
export function activities(sql: Database, id: string, after: number, aggregate = false) {
  const where = aggregate
    ? `a.conversation_id IN (SELECT c.id FROM conversations c JOIN tasks t ON t.id=c.execution_id WHERE t.root_id=? AND c.owner_scope='workspace' AND json_extract(t.data,'$.meta.mergedInto') IS NULL AND coalesce(json_extract(t.data,'$.meta.kind'),'') NOT IN ('semantic-preview','semantic-intake'))`
    : "a.conversation_id=?";
  return sql
    .query(
      `SELECT seq,conversation_id conversationId,task_id taskId,run_id runId,ts,source,ref,type,bot,phase,ok FROM conversation_activity a WHERE ${where} AND seq>? ORDER BY seq LIMIT 200`,
    )
    .all(id, after) as Activity[];
}

/** One bounded batch. The append is also the checkpoint, so a crash cannot split them. */
export function review(sql: Database, id: string) {
  return sql
    .transaction(() => {
      const cursor = sql.query("SELECT max(last_seq) n FROM review_records WHERE conversation_id=?").get(id) as {
        n: number | null;
      };
      const batch = activities(sql, id, cursor.n ?? 0);
      if (!batch.length) return { cursor: cursor.n ?? 0, appended: false };
      const counts: Record<string, number> = Object.create(null);
      for (const e of batch) {
        if (e.bot === "reviewer") continue;
        const key = e.bot + "." + e.type + (e.ok === 0 ? ".failed" : "");
        counts[key] = (counts[key] ?? 0) + 1;
      }
      const end = batch.at(-1)!.seq;
      const summary = summarize(batch, sql, id);
      if (!matches(reviewerV1, summary) || summary.scope.firstSeq <= (cursor.n ?? 0) || summary.scope.lastSeq !== end)
        throw Error('Invalid reviewer record v1');
      sql
        .query("INSERT INTO review_records(conversation_id,first_seq,last_seq,counts,summary) VALUES(?,?,?,?,?)")
        .run(id, batch[0]!.seq, end, JSON.stringify(counts), JSON.stringify(summary));
      return { cursor: end, appended: true, counts, summary };
    })
    .immediate();
}

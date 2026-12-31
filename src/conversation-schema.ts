import type { Database } from "bun:sqlite";

// task_id is the visible goal. execution_id is the current context owner. Older
// executions stay bound even after promotion so late results keep their address.
export function migrateConversations(sql: Database) {
  sql
    .transaction(() => {
      for (const table of ["thread", "runs"]) {
        if (
          !sql
            .query(`pragma table_info(${table})`)
            .all()
            .some((r) => (r as { name: string }).name === "conversation_id")
        )
          sql.exec(`ALTER TABLE ${table} ADD COLUMN conversation_id TEXT`);
      }
      sql.exec(`
      CREATE TABLE IF NOT EXISTS conversations(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('standalone','main','branch')),
        task_id TEXT, execution_id TEXT UNIQUE, revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, cwd TEXT, owner_scope TEXT NOT NULL DEFAULT 'workspace');
      CREATE TABLE IF NOT EXISTS answer_note_source(
        answer_id INTEGER NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        note_id TEXT NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY(answer_id,note_id,version));
      CREATE TABLE IF NOT EXISTS home_talk(
        id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        continued_to TEXT, through_row INTEGER);
      CREATE TABLE IF NOT EXISTS conversation_project(
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        project TEXT NOT NULL CHECK(length(project) BETWEEN 1 AND 80));
      CREATE TABLE IF NOT EXISTS conversation_read(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        row_id INTEGER NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
        read_at INTEGER NOT NULL, UNIQUE(device,conversation_id,row_id));
      CREATE INDEX IF NOT EXISTS conversation_read_page ON conversation_read(device,conversation_id,seq);
      CREATE UNIQUE INDEX IF NOT EXISTS one_main ON conversations(task_id) WHERE kind='main';
      CREATE TABLE IF NOT EXISTS conversation_execution(task_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id));
      CREATE INDEX IF NOT EXISTS execution_by_conversation ON conversation_execution(conversation_id);
      CREATE INDEX IF NOT EXISTS thread_by_conversation ON thread(conversation_id,id);
      CREATE INDEX IF NOT EXISTS runs_by_conversation ON runs(conversation_id,id);
      CREATE TABLE IF NOT EXISTS share_bindings(seq INTEGER PRIMARY KEY AUTOINCREMENT, delivery_key TEXT UNIQUE,
        actor TEXT NOT NULL, channel TEXT NOT NULL, scope TEXT NOT NULL, source_id TEXT NOT NULL,
        task_id TEXT NOT NULL, row_id INTEGER UNIQUE, answer_id INTEGER UNIQUE);
      CREATE INDEX IF NOT EXISTS shares_by_task ON share_bindings(task_id,seq);
      CREATE INDEX IF NOT EXISTS shares_by_sender ON share_bindings(actor,channel,scope,seq);
      CREATE TABLE IF NOT EXISTS receipt_resolutions(answer_id INTEGER, attempt INTEGER, device TEXT NOT NULL,
        outcome TEXT NOT NULL, evidence_ref TEXT NOT NULL, resolved_at INTEGER NOT NULL, PRIMARY KEY(answer_id,attempt));
      CREATE TABLE IF NOT EXISTS receipt_delivery(answer_id INTEGER PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
    `);
      if (!sql.query("select 1 from index_meta where name='conversation_v1'").get()) {
        sql.exec(`
        INSERT OR IGNORE INTO conversations(id,kind,task_id,execution_id,created_at)
          SELECT id,'main',id,id,updated_at FROM tasks WHERE parent_id IS NULL;
        INSERT OR IGNORE INTO conversation_execution SELECT id,root_id FROM tasks WHERE root_id IN (SELECT id FROM conversations);
        INSERT INTO index_meta(name,value) VALUES('conversation_v1','1');`);
        for (const table of ["thread", "runs"])
          sql.exec(
            `UPDATE ${table} SET conversation_id=(SELECT conversation_id FROM conversation_execution WHERE task_id=${table}.task_id) WHERE conversation_id IS NULL`,
          );
      }
      sql.exec(`CREATE TRIGGER IF NOT EXISTS conversation_new AFTER INSERT ON tasks
      WHEN NOT EXISTS(SELECT 1 FROM conversation_execution WHERE task_id=new.id) BEGIN
      INSERT INTO conversations(id,kind,task_id,execution_id,created_at)
      VALUES(new.id,CASE WHEN new.parent_id IS NOT NULL AND json_extract(new.data,'$.planKey') IS NOT NULL THEN 'branch' ELSE 'main' END,
        CASE WHEN json_extract(new.data,'$.planKey') IS NOT NULL THEN coalesce(new.parent_id,new.id) ELSE new.id END,new.id,new.updated_at);
      INSERT INTO conversation_execution VALUES(new.id,new.id);
    END;`);
      for (const table of ["thread", "runs"]) {
        for (const op of ["INSERT", "UPDATE OF task_id"])
          sql.exec(`
        CREATE TRIGGER IF NOT EXISTS ${table}_bind_${op.split(" ")[0]} AFTER ${op} ON ${table} BEGIN
          UPDATE ${table} SET conversation_id=(SELECT conversation_id FROM conversation_execution WHERE task_id=new.task_id) WHERE id=new.id;
        END;`);
        sql.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_rebind AFTER UPDATE OF conversation_id ON conversation_execution BEGIN
        UPDATE ${table} SET conversation_id=new.conversation_id WHERE task_id=new.task_id;
      END;`);
      }
    })
    .immediate();
}

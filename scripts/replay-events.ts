// Exercise the real event + idempotency path. No daemon, credentials, command handling or execution.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPersonArchive } from './replay-person';

const dir = mkdtempSync(join(tmpdir(), 'vicbot-offline-events-'));
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, { HOME: dir, VICBOT_HOME: join(dir, 'host'), VICBOT_MEMORY_DIR: join(dir, 'memory'), PATH: '' });
let network = 0;
globalThis.fetch = (async () => { network++; throw Error('offline'); }) as unknown as typeof fetch;
const failures: Record<string,number> = {};
const summary = { failures, submitted: 0, commandsSkipped: 0, failed: 0, misdirected: 0, retries: 0, duplicateWrites: 0, fixtureCalls: 0, network: 0 };
try {
  const archive = loadPersonArchive(process.argv[2]!);
  const { Store, useStore, closeDb } = await import('../src/store');
  const { applyEventWithSemantics } = await import('../src/server');
  const { createConversation } = await import('../src/conversations');
  const { setSemanticServiceForTest, SemanticService } = await import('../src/semantics');
  const store = useStore(new Store(':memory:'));
  const actor = { device: 'offline', scope: 'standard' } as const;
  const conversations = new Map<string,string>();
  let followup = false;
  setSemanticServiceForTest(new SemanticService({ cacheTtlMs: 0, provider: { id: 'offline', async run() {
    summary.fixtureCalls++;
    return { model: 'offline', output: {
      language: 'zh', intents: [{kind:'smalltalk', confidence:0.9}], entities: [], references: [],
      relation: followup ? 'followup' : 'new', informationNeed: 'offline continuity check', freshness: 'none',
      conditions: [], needsClarification: false, clarification: null, capabilityIds: [],
      execution: {route: 'explore', effort:'quick', shape:'single', web:false, research:false, chat:true},
    } };
  } } }));
  const count = () => (store.db.query("select count(*) n from thread where author='person'").get() as {n:number}).n;
  for (const row of archive.uniqueRows) {
    if (/^\s*\//.test(row.text)) { summary.commandsSkipped++; continue; }
    const group = row.conversationId ?? `standalone-${row.id}`;
    followup = conversations.has(group) && row.frame?.decision === 'continue';
    if (!conversations.has(group)) conversations.set(group, createConversation({type:'talk.create'},actor).conversation.id);
    const conversationId = conversations.get(group)!;
    const id = `replay-${row.id}`;
    const event = {type:'say', conversationId, id, clientMsgId:id, text:row.text};
    summary.submitted++;
    let stage = 'initial';
    try {
      const before = count();
      await applyEventWithSemantics(event, actor);
      const after = count();
      const last = store.db.query("select conversation_id from thread where author='person' order by id desc limit 1").get() as {conversation_id:string}|null;
      if (after !== before+1 || last?.conversation_id !== conversationId) summary.misdirected++;
      stage = 'duplicate';
      await applyEventWithSemantics(event, actor);
      summary.retries++;
      if (count() !== after) summary.duplicateWrites++;
    } catch (error) {
      const at = error instanceof Error && error.stack?.match(/src\/[a-z\/-]+\.ts:\d+/i)?.[0];
      const key = `${stage} ${at || 'unknown'} ${followup ? 'followup' : 'new'}`;
      failures[key] = (failures[key] ?? 0)+1;
      summary.failed++;
    }
  }
  closeDb();
  summary.network = network;
  console.log(JSON.stringify(summary));
  if (network || summary.failed || summary.duplicateWrites || summary.misdirected || !summary.submitted) process.exitCode = 1;
} catch { console.error('Offline replay stopped. Check archive format and isolated runtime.'); process.exitCode = 1; }
finally { rmSync(dir, {recursive:true, force:true}); }

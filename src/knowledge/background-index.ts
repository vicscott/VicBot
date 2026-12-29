import { createHash } from 'node:crypto';
import { grantForContext } from '../context/scope';
import { db } from '../store';
import { associativeRecallSettings, reserveCall } from './associative';
import { projectDocuments } from './project-documents';
import { qwenHttpEmbedding } from './qwen-http';
import { warmProjectVectors } from './vector-index';

// Only the operator can name background projects. A task or a Wiki page cannot opt a project in.
function configuration() {
  const settings = associativeRecallSettings();
  const endpoint = process.env.VICBOT_QWEN_EMBED_URL;
  if (!endpoint || !settings.enabled || settings.problem || !settings.maxCostUsd || settings.callCostUsd <= 0 ||
      process.env.VICBOT_ASSOCIATIVE_RECALL_REMOTE !== '1') return;
  const allowed = new Set((process.env.VICBOT_QWEN_BACKGROUND_SCOPES ?? '').split(',').map(s=>s.trim()));
  const scopes = [...new Set(settings.scopes.filter(s => /^proj:[^*\x00-\x1f]+$/u.test(s) && allowed.has(s)))];
  if (scopes.length) return {settings,endpoint,scopes};
}

export interface IndexProgress { candidates: number; ready: number; requests: number; truncated: boolean }
let active = false;
let cursor = 0;

/** One project and at most one missing batch. SQLite is the restart checkpoint. */
export async function indexNextProject(stop: AbortSignal): Promise<IndexProgress | null> {
  if (active || stop.aborted) return null;
  const config = configuration();
  if (!config) return null;
  active = true;
  try {
    const {settings,endpoint,scopes} = config;
    const scope = scopes[cursor++ % scopes.length]!;
    const sql = db().db;
    const signal = AbortSignal.any([stop,AbortSignal.timeout(settings.timeoutMs)]);
    const snapshot = () => {
      const grant = {...grantForContext(null),scopes:[scope]};
      // Reserve room for the ten query-specific graph anchors used by foreground recall.
      const {entries,truncated} = projectDocuments(grant,scope,settings.maxInputChars,4086);
      const hash = createHash('sha256');
      for (const entry of entries) hash.update(JSON.stringify([entry.id,entry.text,entry.hit?.evidence]));
      return {entries,truncated,version:hash.digest('hex')};
    };
    const initial = snapshot();
    const current = () => !signal.aborted && db().db === sql && JSON.stringify(configuration()) === JSON.stringify(config) &&
      snapshot().version === initial.version;
    let requests = 0;
    const reserve = () => {
      if (!current()) return 'background indexing disabled or project changed';
      const reason = reserveCall(settings,Date.now());
      if (!reason) requests++;
      return reason;
    };
    const ready = await warmProjectVectors(sql,qwenHttpEmbedding(endpoint,current),scope,initial.entries,
      signal,reserve,current,settings.maxInputChars);
    if (!current()) return null;
    return {candidates:initial.entries.length,ready,requests,truncated:initial.truncated};
  } finally { active = false; }
}

export function startProjectIndexer(): () => void {
  if (!configuration()) return () => {};
  const controller = new AbortController();
  const tick = () => void indexNextProject(controller.signal).catch(() => {
    if (!controller.signal.aborted) console.warn('VicBot: project indexing failed. Will retry on a later cycle.');
  });
  const initial = setTimeout(tick,5_000);
  const timer = setInterval(tick,60_000);
  return () => { clearTimeout(initial); clearInterval(timer); controller.abort(); };
}

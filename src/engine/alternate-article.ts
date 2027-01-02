import type { Task } from '../types';
import { capabilityRequestId } from '../capabilities/registry';
import { runToolFreeModel } from './model-call';
import { networkFailure } from './retry-read';
import { db } from '../store';

// The model sees no URL, exception text, signed share or credentials. The adapter
// closes over the original source. Only the host-produced record can be filed.
export async function alternateArticle<T>(task: Task, failure: string, active: () => boolean,
  read: (signal: AbortSignal) => Promise<T>, decide = runToolFreeModel): Promise<T | null> {
  if (!active() || /verification|captcha|denied|unauthorized|blocked|登录|验证|安全检查|权限|取消|跳转/i.test(failure)) return null;
  const reason = networkFailure(failure) ?? 'no extractable article body';
  const choice = await decide({ taskId: task.id, requestId: capabilityRequestId(task), kinds: ['start'],
    purpose: 'semantics', timeoutMs: 12000,
    system: 'Choose one method for a failed public article read. Core already checked permission. The original text reader failed. A separate HTTPS HTML reader is available in Code Mode for exactly this same public URL. For transient network failure, timeout, or missing text, choose html. Choose stop only for a policy refusal, human verification, or unsafe access. Return exactly one lowercase token: html or stop.',
    prompt: JSON.stringify({ attempted: 'text reader', reason, retries: Number(failure.match(/已自动重试 (\d+) 次/)?.[1] ?? 0) }),
  });
  if (!active()) return null;
  const selected = choice.text?.trim().toLowerCase();
  if (!choice.ok || selected !== 'html') {
    db().ledger({ taskId: task.id, runId: choice.runId, device: task.meta.actorDevice ?? null, initiator: 'model',
      action: 'reading.alternate', detail: { reason, called: false, ok: false,
        decision: !choice.ok ? choice.reason : selected === 'stop' ? 'stop' : 'invalid' } });
    return null;
  }
  const { codeTool } = await import('../harness/pi-codemode');
  let called = false;
  let record: T | null = null;
  const adapter = { description: 'Read the original public article as HTML', parameters: { type: 'object', properties: {}, additionalProperties: false } };
  const tool = codeTool(['article_html'], async () => { if (!active()) throw Error('Read revoked'); },
    async (_, name, args, signal) => {
      if (!active() || signal.aborted || called || name !== 'article_html' || Object.keys(args as object).length) throw Error('Read revoked');
      called = true;
      record = await read(signal);
      if (!active() || signal.aborted) throw Error('Read revoked');
      return { ok: true, tool: name, result: { fetched: true } };
    }, false, new Map([['article_html', adapter]]));
  try {
    await tool.execute('article-recovery', { code: 'return await tools.article_html({});' }, undefined, undefined, {} as never);
    return active() ? record : null;
  } finally {
    db().ledger({ taskId: task.id, runId: choice.runId, device: task.meta.actorDevice ?? null, initiator: 'model',
      action: 'reading.alternate', detail: { reason, method: 'html', called, ok: !!record && active() } });
  }
}

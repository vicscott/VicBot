import type { Adapter, Manifest, RunSpec } from './types';
import type { VEvent } from '../types';

/** Explicitly opt in only for a local inference server that does not bill per request. */
export function settings() {
  const port = Number(process.env.VICBOT_LOCAL_CHAT_PORT);
  const model = process.env.VICBOT_LOCAL_CHAT_MODEL?.trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !model) return null;
  return { url: `http://127.0.0.1:${port}/v1/chat/completions`, model };
}

async function* run(spec: RunSpec, signal: AbortSignal): AsyncGenerator<VEvent> {
  try {
    const config = settings();
    if (!config) throw Error('Missing local model or port');
    const messages = spec.system ? [{ role: 'system', content: spec.system }] : [];
    messages.push({ role: 'user', content: spec.prompt });
    const response = await fetch(config.url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.model, messages, stream: false }),
    });
    if (!response.ok) throw Error(`Local inference returned HTTP ${response.status}`);
    const data = await response.json() as { choices?: { message?: {content?: string} }[]; usage?: {prompt_tokens: number; completion_tokens: number} };
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw Error('Local inference returned no answer');
    yield { kind: 'text', text };
    const usage = data.usage;
    if (usage && Number.isSafeInteger(usage.prompt_tokens) && Number.isSafeInteger(usage.completion_tokens) && usage.prompt_tokens >= 0 && usage.completion_tokens >= 0) {
      yield { kind:'usage', input:usage.prompt_tokens, output:usage.completion_tokens, cacheRead:0, cost:0, costReported:false, model:config.model };
    }
    yield { kind:'exit', code:0 };
  } catch (error) {
    yield {kind:'error', text:signal.aborted ? 'Local inference stopped' : (error as Error).message};
    yield {kind:'exit', code:1};
  }
}

export function create(manifest:Manifest): Adapter {
  return {manifest,spawn(spec){
    const controller = new AbortController();
    return {events:run(spec,controller.signal), sessionId:()=>null, kill:()=>controller.abort()};
  }};
}

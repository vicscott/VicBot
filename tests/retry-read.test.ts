import { expect, test } from 'bun:test';
import { retryRead, networkFailure } from '../src/engine/retry-read';
import { readLink } from '../src/link-reader';

test('a read can recover after two network errors; never loop on permanent failures', async () => {
  let calls = 0;
  const reasons: string[] = [];
  const result = await retryRead(async () => {
    if (++calls < 3) throw Object.assign(Error('private URL'), {code:'ECONNRESET'});
    return 'body';
  }, { active: () => true, onRetry: (reason) => reasons.push(reason) });
  expect(result).toBe('body');
  expect(reasons).toEqual(['连接中断','连接中断']);
  for (const reason of ['AbortError', 'HTTP 403', 'HTTP 429', 'certificate error', 'permission revoked: timeout', 'verification', 'unknown']) {
    expect(networkFailure(reason)).toBeNull();
  }
});

test('revocation during backoff prevents a second invocation', async () => {
  let active = true, calls = 0;
  await expect(retryRead(async () => { calls++; throw Error('HTTP 503'); }, {
    active: () => active, onRetry: () => { active = false; },
  })).rejects.toThrow('authorization changed');
  expect(calls).toBe(1);
});

test('proxy failure is bounded, and retry stops if the address becomes private', async () => {
  let calls = 0;
  const opts = {
    lookup: async () => [{address:'198.18.1.134'}], proxyEnv:{HTTPS_PROXY:'http://127.0.0.1:7897'},
    proxyRequest: async () => { calls++; return new Response(null, {status:503}); },
  };
  const url = 'https://mp.weixin.qq.com/s/fixture';
  const failed = await readLink(url, opts);
  expect(calls).toBe(3);
  expect(failed.error).toContain('HTTP 503');
  expect(failed.error).toContain('已自动重试 2 次');
  const denied = await readLink(url, { ...opts, lookup:async () => [{address:calls === 3 ? '198.18.1.134' : '127.0.0.1'}] });
  expect(denied.blocked).toBeTrue();
  expect(calls).toBe(4);
});

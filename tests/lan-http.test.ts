import { expect, test } from 'bun:test';
import { networkInterfaces } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uuid } from '../ui/core/uuid';
import { localAddress } from '../src/local-address';

test('LAN HTTP IDs have the same UUID v4 format as secure contexts', () => {
  const http = { getRandomValues: crypto.getRandomValues.bind(crypto) };
  const ids = new Set(Array.from({length: 256}, () => uuid(http)));
  expect(ids.size).toBe(256);
  for (const id of [...ids, uuid()]) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('wildcards and DNS names cannot identify an interface peer', () => {
  for (const value of ['0.0.0.0', '::', 'localhost', 'example.org', '']) expect(localAddress(value)).toBeNull();
});

const address = Object.values(networkInterfaces()).flat().find(row => row?.family === 'IPv4' && !row.internal)?.address;
test.skipIf(!address)('only a direct local socket with the matching host gets local authority', () => {
  const home = mkdtempSync(join(tmpdir(), 'vicbot-local-'));
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import { authenticate } from './src/auth';
      import { base, daemonIsLocal } from './src/cli-url';
      import assert from 'node:assert/strict';
      const peer = process.env.VICBOT_HOST, host = peer + ':17430';
      const url = 'http://' + host;
      const check = (ip, headers = {}) => authenticate(new Request(url, {headers:{host,...headers}}), ip)?.device ?? null;
      assert.equal(base(), url);
      assert.equal(daemonIsLocal(url), true);
      assert.equal(check(peer, {origin:url}), 'local');
      assert.equal(check('::ffff:' + peer), 'local');
      for (const ip of [null, '203.0.113.72', '127.0.0.1']) assert.equal(check(ip), null);
      for (const headers of [{host:'localhost:17430'}, {host:peer+':7420'}, {origin:'https://example.org'},
        {'sec-fetch-site':'cross-site'}, {'x-vicbot-relay':'1'}, {forwarded:'for='+peer}, {'x-real-ip':peer},
        {'x-forwarded-for':peer}, {'x-forwarded-host':host}, {via:'proxy'}]) assert.equal(check(peer,headers),null);
      process.env.VICBOT_LOCAL_TRUST='0';
      assert.equal(check(peer), null);
    `], { cwd: join(import.meta.dir, '..'), env: {...process.env, VICBOT_HOME:home, VICBOT_HOST:address!, VICBOT_PORT:'17430', VICBOT_URL:undefined, VICBOT_LOCAL_TRUST:'1'} });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally { rmSync(home, {recursive:true, force:true}); }
});

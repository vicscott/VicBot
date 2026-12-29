#!/usr/bin/env bun
// Generate a local feed. Publishing is a separate, explicit operation.
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { version } from '../package.json';
import { VERSION } from '../src/config';

if (version !== VERSION) throw Error('Package and Host versions differ');
const dir = resolve(process.argv[2] || 'dist/release');
const base = new URL(process.argv[3] || `https://github.com/vicscott/VicBot/releases/download/v${version}/`);
if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw Error('Supply an HTTPS download directory');
if (!base.pathname.endsWith('/')) base.pathname += '/';
const assets = [];
for (const platform of ['Windows-x64-Setup.exe', 'macOS-arm64.dmg', 'macOS-x64.dmg', 'Android.apk']) {
  const name = `VicBot-${version}-${platform}`;
  const file = Bun.file(join(dir, name));
  if (!file.size) throw Error(`Missing installer: ${name}`);
  const hash = createHash('sha256');
  for await (const chunk of file.stream()) hash.update(chunk);
  assets.push({ name, url: new URL(name,base).href, sha256: hash.digest('hex'), size: file.size });
}
await Bun.write(join(dir,'SHA256SUMS'),assets.map(a=>`${a.sha256}  ${a.name}\n`).join(''));
await Bun.write(join(dir,'latest.json'),JSON.stringify({version,assets},null,2)+'\n');
console.log(`Wrote ${assets.length} installer checksums and latest.json to ${dir}. Nothing uploaded.`);

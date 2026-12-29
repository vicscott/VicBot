import { lstatSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { workspaceRoot } from './comm/delivery';
import { resolveBinding } from './binding';
import type { Run, Task } from '../types';

const token = /^[a-zA-Z0-9_-]{1,128}$/;
function plain(path: string) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Unsafe Talk workspace');
}
function directory(id: string, create: boolean) {
  if (!token.test(id)) throw Error('Invalid Talk workspace id');
  const root = workspaceRoot(),
    base = join(root, 'talks'),
    path = join(base, id);
  for (const part of [root, base, path]) {
    if (create) mkdirSync(part, { recursive: true, mode: 0o700 });
    plain(part);
  }
  return path;
}
/** A per-run projection manifest. No message body, filename, native session, token or memory text is persisted here. */
export function openTalkView(task: Task, run: Run, prompt: string) {
  if (run.templateRole !== 'chat' || run.initiator?.startsWith('model-call:')) return null;
  const owner = resolveBinding(task);
  if (!owner || owner.kind !== 'standalone') return null;
  if (!token.test(run.id)) throw Error('Invalid Talk run id');
  const dir = directory(owner.talkId, true),
    file = join(dir, `${run.id}.view.json`);
  const manifest = JSON.stringify({
    schema: 'talk-view.v1',
    talk: owner.talkId,
    run: run.id,
    manager: owner.manager,
    chars: prompt.length,
    digest: createHash('sha256').update(prompt).digest('hex'),
  });
  writeFileSync(file, manifest, { mode: 0o600, flag: 'wx' });
  return {
    file,
    close() {
      try {
        directory(owner.talkId, false);
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size !== Buffer.byteLength(manifest) || readFileSync(file, 'utf8') !== manifest) return false;
        return true;
      } catch {
        return false;
      } finally {
        try {
          directory(owner.talkId, false);
          unlinkSync(file);
          rmdirSync(dir);
        } catch {
          /* another live turn, erasure, or startup cleanup */
        }
      }
    },
  };
}
/** Only after taking the daemon lock. A manifest never grants a resumed run any rights. */
export function clearTalkViews() {
  const root = workspaceRoot(),
    base = join(root, 'talks');
  try {
    plain(root);
    plain(base);
  } catch {
    return;
  }
  for (const id of readdirSync(base)) {
    if (!token.test(id)) continue;
    try {
      const dir = directory(id, false);
      for (const file of readdirSync(dir)) if (/^[a-zA-Z0-9_-]{1,128}\.view\.json$/.test(file)) unlinkSync(join(dir, file));
      rmdirSync(dir);
    } catch {
      /* never follow links or remove other entries */
    }
  }
}

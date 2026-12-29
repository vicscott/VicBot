import { afterEach, beforeEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** An in-memory Store does not isolate notes or the Wiki under VICBOT_HOME. */
export function isolateSemanticMemory() {
  let previous: Record<string, string | undefined>;
  let directory: string;
  beforeEach(() => {
    previous = { VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR, VICBOT_HOME: process.env.VICBOT_HOME };
    directory = mkdtempSync(join(tmpdir(), 'vicbot-semantic-memory-'));
    process.env.VICBOT_HOME = directory;
    process.env.VICBOT_MEMORY_DIR = join(directory, 'memory');
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
}

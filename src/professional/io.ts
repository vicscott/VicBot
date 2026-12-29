import { existsSync, lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, basename, join } from "node:path";

/**
 * File helpers shared by the professional plugins.
 *
 * Reads are bounded and reject binary data. A new artifact uses `wx`, so an existing file is never
 * replaced by a schedule, a calendar or another generated result. The one intentional replacement
 * is a source edit the person asked for with `--apply`, and that goes through a temporary file in the
 * same directory so a partial write cannot truncate the original.
 */

export const MAX_TEXT_BYTES = 4 * 1024 * 1024;

export function readTextFile(path: string, maxBytes = MAX_TEXT_BYTES): string {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new Error(`cannot read ${path}: the file does not exist`);
  }
  if (!stat.isFile()) throw new Error(`cannot read ${path}: not a regular file`);
  if (stat.size > maxBytes) throw new Error(`cannot read ${path}: it is larger than ${maxBytes} bytes`);
  const data = readFileSync(path);
  if (data.subarray(0, 8192).includes(0)) throw new Error(`cannot read ${path}: it looks like a binary file`);
  return data.toString("utf8");
}

/** Write a result only when the path is new. Parent directories are never created implicitly. */
export function writeNewTextFile(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o644 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`refusing to overwrite ${path}; choose a new path or remove the old file yourself`);
    throw error;
  }
}

/**
 * Replace one existing text file after its content was checked by the caller. The temporary file
 * lives beside the target so `rename` stays atomic on one filesystem.
 */
export function replaceTextFile(path: string, content: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`refusing to edit ${path}: it is a symbolic link`);
  const tmp = join(dirname(path), `.${basename(path)}.vicbot-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, content, { mode: stat.mode & 0o777 });
    renameSync(tmp, path);
  } catch (error) {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        // The original error is the useful one.
      }
    }
    throw error;
  }
}

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export const MAX_MANIFEST_BYTES = 1024 * 1024;

/**
 * Reads a manifest through an opened descriptor with a hard size bound. A symlink is followed, but
 * the opened object must be a regular file: a FIFO or device path cannot block the scanner, and a
 * file that grows after the check is still read only up to the size seen at open time.
 */
export function readManifestFile(path: string, max = MAX_MANIFEST_BYTES): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("manifest is not a regular file");
    if (stat.size > max) throw new Error(`manifest is larger than ${max} bytes`);
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

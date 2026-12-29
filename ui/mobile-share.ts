export interface SharedFile {
  name: string;
  size: number;
  type: string;
}

export interface SharedItem {
  id: string;
  text: string;
  files: SharedFile[];
  warnings: string[];
}

const MAX_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 192 * 1024;

export async function readSharedFile(file: SharedFile, read: (offset: number) => Promise<string>): Promise<File> {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_BYTES) throw new Error("Invalid shared file size.");
  const bytes = new Uint8Array(file.size);
  for (let offset = 0; offset < file.size;) {
    const chunk = atob(await read(offset));
    const expected = Math.min(CHUNK_BYTES, file.size - offset);
    if (chunk.length !== expected) throw new Error("The shared file is incomplete.");
    for (let index = 0; index < chunk.length; index++) bytes[offset + index] = chunk.charCodeAt(index);
    offset += chunk.length;
  }
  return new File([bytes], file.name, { type: file.type });
}

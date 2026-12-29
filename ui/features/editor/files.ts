export interface LocalFile {
  name: string;
  read(): Promise<File>;
  write?(data: Blob, original: File): Promise<File>;
}
export interface Folder {
  name: string;
  children(): Promise<(Folder | LocalFile)[]>;
}

// Some WebViews expose only the file input. Keep their relative paths and roots separate.
export function imported(files: File[], label: string): Folder {
  function tree(name: string, items: { file: File; path: string[] }[]): Folder {
    return { name, async children() {
      const folders = new Map<string, typeof items>();
      const leaves: LocalFile[] = [];
      for (const { file, path } of items) {
        if (path.length < 2) leaves.push({ name: file.name, read: async () => file });
        else {
          const key = path[0]!;
          if (!folders.has(key)) folders.set(key, []);
          folders.get(key)!.push({ file, path: path.slice(1) });
        }
      }
      return [...Array.from(folders, ([key, entries]) => tree(key, entries)), ...leaves];
    } };
  }
  const root = files[0]?.webkitRelativePath?.split("/")[0];
  const same = root && files.every((file) => file.webkitRelativePath.startsWith(root + "/"));
  return tree(same ? root : label, files.map((file) => ({ file, path: (file.webkitRelativePath || file.name).split("/").slice(same ? 1 : 0) })));
}

type Directory = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle> };
export type Picker = {
  showDirectoryPicker?: () => Promise<Directory>;
  showOpenFilePicker?: (options: { multiple: boolean }) => Promise<FileSystemFileHandle[]>;
};

export function localFile(entry: FileSystemFileHandle): LocalFile {
  return {
    name: entry.name,
    read: () => entry.getFile(),
    async write(data, original) {
      const stream = await entry.createWritable();
      try {
        const current = await entry.getFile();
        if (current.lastModified !== original.lastModified || current.size !== original.size) throw new Error("conflict");
        await stream.write(data);
        await stream.close();
      } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
      }
      return entry.getFile();
    },
  };
}

export function directory(handle: Directory): Folder {
  return { name: handle.name, async children() {
    const entries: (Folder | LocalFile)[] = [];
    for await (const entry of handle.values()) {
      if (entry.kind === "directory") entries.push(directory(entry as Directory));
      else entries.push(localFile(entry));
    }
    return entries;
  } };
}

export function decodeText(bytes: Uint8Array) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (source.includes("\0")) throw new Error("binary");
  const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
  const newline = source.match(/\r\n?|\n/)?.[0] ?? "\n";
  return {
    text: source.replace(/\r\n?/g, "\n"),
    encode: (text: string) => new Blob([bom ? "\ufeff" : "", text.replaceAll("\n", newline)], { type: "text/plain;charset=utf-8" }),
  };
}

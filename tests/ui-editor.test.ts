import { expect, test } from "bun:test";
import { decodeText, imported, localFile } from "../ui/features/editor/files";

const sample = (name: string, path: string, body: string) => Object.defineProperty(new File([body], name), "webkitRelativePath", { value: path });

test("multiple folder imports retain nested files with identical names", async () => {
  for (const root of ["A", "B"]) {
    const dir = imported([sample("file.md", `${root}/sub/file.md`, root), sample("file.md", `${root}/file.md`, "root")], "Files");
    expect(dir.name).toBe(root);
    const [sub, file] = await dir.children();
    if (!sub || !("children" in sub) || !file || !("read" in file)) throw Error("missing folder or file");
    expect(await (await file.read()).text()).toBe("root");
    const nested = (await sub.children())[0]!;
    expect("read" in nested && await (await nested.read()).text()).toBe(root);
  }
});

test("the text editor preserves UTF-8 BOM and Windows line breaks and refuses binary or lossy decoding", async () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const codec = decodeText(encode("\ufeff中文\r\nx"));
  expect(codec.text).toBe("中文\nx");
  expect(new Uint8Array(await codec.encode("中文\ny").arrayBuffer())).toEqual(encode("\ufeff中文\r\ny"));
  expect(() => decodeText(new Uint8Array([255]))).toThrow();
  expect(() => decodeText(new Uint8Array([0]))).toThrow();
});

test("writing through a local handle aborts on a conflicting disk revision", async () => {
  const original = new File(["abc"], "note.txt", { lastModified: 1 });
  let current = original;
  const calls: string[] = [];
  const file = localFile({
    name: original.name,
    getFile: async () => current,
    createWritable: async () => ({
      async write(data: Blob) { calls.push(await data.text()); },
      async close() { calls.push("close"); },
      async abort() { calls.push("abort"); },
    }),
  } as unknown as FileSystemFileHandle);
  await file.write!(new Blob(["edited"]), original);
  current = new File(["xyz"], "note.txt", { lastModified: 2 });
  await expect(file.write!(new Blob(["overwrite"]), original)).rejects.toThrow("conflict");
  expect(calls).toEqual(["edited", "close", "abort"]);
});

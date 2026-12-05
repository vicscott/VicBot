import { expect, test } from "bun:test";
import { readSharedFile } from "../ui/mobile-share";

test("receives a shared archive across native bridge chunks without changing bytes", async () => {
  const bytes = Buffer.alloc(200_100, 0x88);
  bytes.set([0x50, 0x4b, 3, 4]);
  const offsets: number[] = [];
  const file = await readSharedFile({ name: "聊天.zip", size: bytes.length, type: "application/zip" }, async (offset) => {
    offsets.push(offset);
    return bytes.subarray(offset, offset + 192 * 1024).toString("base64");
  });
  expect(offsets).toEqual([0, 192 * 1024]);
  expect(file.name).toBe("聊天.zip");
  expect(file.type).toBe("application/zip");
  expect(bytes.equals(Buffer.from(await file.arrayBuffer()))).toBe(true);
});

test("a short native read is rejected before a share can be uploaded", async () => {
  await expect(readSharedFile({ name: "聊天.zip", size: 10, type: "application/zip" }, async () => "UEsDBA=="))
    .rejects.toThrow("incomplete");
});

import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PreparedWecomKfImage } from "../src/media/wecom";

setDefaultTimeout(30_000);

// Keep the whole file away from the host's real home, memory directory and temp root. The
// conversion module reads TMPDIR when it creates its private working directory, so a dedicated
// temp root also proves that success and failure leave no visible directory behind.
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const ORIGINAL_TMPDIR = process.env.TMPDIR;
const HOME = mkdtempSync(join(tmpdir(), "vicbot-wecom-convert-home-"));
const MEMORY = mkdtempSync(join(tmpdir(), "vicbot-wecom-convert-memory-"));
const TEMP_ROOT = mkdtempSync(join(tmpdir(), "vicbot-wecom-convert-tmp-"));
process.env.VICBOT_HOME = HOME;
process.env.VICBOT_MEMORY_DIR = MEMORY;
process.env.TMPDIR = TEMP_ROOT;

const { wecomCompatibleImage, WECOM_WEBP_MAX_DIMENSION, WECOM_WEBP_MAX_PIXELS } = await import("../src/media/wecom-convert");
const { WECOM_KF_IMAGE_MAX_BYTES } = await import("../src/media/wecom");

const SIPS = "/usr/bin/sips";
const sipsAvailable = (() => {
  if (process.platform !== "darwin" || !existsSync(SIPS)) return false;
  try {
    accessSync(SIPS, constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();

const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);
const JPEG_SMALL = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

afterAll(() => {
  rmSync(HOME, { recursive: true, force: true });
  rmSync(MEMORY, { recursive: true, force: true });
  rmSync(TEMP_ROOT, { recursive: true, force: true });
  for (const [key, value] of [
    ["VICBOT_HOME", ORIGINAL_HOME],
    ["VICBOT_MEMORY_DIR", ORIGINAL_MEMORY],
    ["TMPDIR", ORIGINAL_TMPDIR],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class BitWriter {
  private readonly bits: number[] = [];

  write(value: number, count: number): void {
    for (let index = 0; index < count; index++) this.bits.push((value >>> index) & 1);
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    for (const [index, bit] of this.bits.entries()) {
      if (!bit) continue;
      const byte = index >>> 3;
      out[byte] = (out[byte] ?? 0) | (1 << (index & 7));
    }
    return out;
  }
}

function u32le(value: number): Uint8Array {
  return Uint8Array.from([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function u24le(value: number): Uint8Array {
  return Uint8Array.from([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function riffChunk(type: string, data: Uint8Array): Uint8Array {
  const padded = data.byteLength + (data.byteLength & 1);
  const chunk = new Uint8Array(8 + padded);
  chunk.set(Uint8Array.from(type, (char) => char.charCodeAt(0)), 0);
  chunk.set(u32le(data.byteLength), 4);
  chunk.set(data, 8);
  return chunk;
}

function riffWebp(data: Uint8Array): Uint8Array {
  const payload = concat([Uint8Array.from("WEBP", (char) => char.charCodeAt(0)), riffChunk("VP8L", data)]);
  return concat([Uint8Array.from("RIFF", (char) => char.charCodeAt(0)), u32le(payload.byteLength), payload]);
}

function writeVp8lHeader(writer: BitWriter, width: number, height: number, alphaUsed: boolean): void {
  writer.write(0x2f, 8);
  writer.write(width - 1, 14);
  writer.write(height - 1, 14);
  writer.write(alphaUsed ? 1 : 0, 1);
  writer.write(0, 3);
  writer.write(0, 1); // no transform
  writer.write(0, 1); // no color cache
}

function writeHuffmanCodes(writer: BitWriter): void {
  for (let channel = 0; channel < 4; channel++) {
    writer.write(1, 1); // simple Huffman code
    writer.write(1, 1); // two symbols
    writer.write(1, 1); // first symbol has 8 bits
    writer.write(0, 8);
    writer.write(255, 8);
  }
  writer.write(1, 1); // simple distance code
  writer.write(0, 1); // one symbol
  writer.write(0, 1); // first symbol uses one bit
  writer.write(0, 1);
  writer.write(0, 1); // no meta-Huffman image
}

function vp8lHeaderData(width: number, height: number): Uint8Array {
  const writer = new BitWriter();
  writeVp8lHeader(writer, width, height, false);
  writeHuffmanCodes(writer);
  return writer.bytes();
}

/**
 * A small legal VP8L image built here rather than copied from a fixture: 0/255 channels use two
 * one-bit Huffman symbols, and the distance tree is a single unused symbol. This keeps the real
 * sips test independent from any downloaded or production WebP.
 */
function syntheticWebp(
  width: number,
  height: number,
  pixel: (x: number, y: number) => readonly [number, number, number, number],
): Uint8Array {
  const pixels: Array<readonly [number, number, number, number]> = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels.push(pixel(x, y));
  }
  const alphaUsed = pixels.some((value) => value[3] !== 255);
  for (const value of pixels) {
    for (const channel of value) {
      if (channel !== 0 && channel !== 255) throw new Error("the synthetic VP8L fixture only supports 0/255 channels");
    }
  }

  const writer = new BitWriter();
  writeVp8lHeader(writer, width, height, alphaUsed);
  writeHuffmanCodes(writer);

  for (const [red, green, blue, alpha] of pixels) {
    // VP8L literals are green, red, blue, alpha.
    writer.write(green === 0 ? 0 : 1, 1);
    writer.write(red === 0 ? 0 : 1, 1);
    writer.write(blue === 0 ? 0 : 1, 1);
    writer.write(alpha === 0 ? 0 : 1, 1);
  }
  return riffWebp(writer.bytes());
}

/** A structurally valid VP8L header with no pixel stream; used for the pixel-limit checks. */
function syntheticWebpHeader(width: number, height: number): Uint8Array {
  return riffWebp(vp8lHeaderData(width, height));
}

/**
 * A VP8X canvas whose nested VP8L image has an invalid signature. The container parser can still
 * read the canvas dimensions, while sips refuses the undecodable image payload.
 */
function brokenExtendedWebp(width: number, height: number): Uint8Array {
  const canvas = new Uint8Array(10);
  canvas.set(u24le(width - 1), 4);
  canvas.set(u24le(height - 1), 7);
  const payload = concat([
    Uint8Array.from("WEBP", (char) => char.charCodeAt(0)),
    riffChunk("VP8X", canvas),
    riffChunk("VP8L", new Uint8Array(5)),
  ]);
  return concat([Uint8Array.from("RIFF", (char) => char.charCodeAt(0)), u32le(payload.byteLength), payload]);
}

/** A VP8X canvas with one 1x1 VP8L image; used to exercise the dimension cap. */
function extendedWebpHeader(width: number, height: number): Uint8Array {
  const canvas = new Uint8Array(10);
  canvas.set(u24le(width - 1), 4);
  canvas.set(u24le(height - 1), 7);
  const payload = concat([
    Uint8Array.from("WEBP", (char) => char.charCodeAt(0)),
    riffChunk("VP8X", canvas),
    riffChunk("VP8L", vp8lHeaderData(1, 1)),
  ]);
  return concat([Uint8Array.from("RIFF", (char) => char.charCodeAt(0)), u32le(payload.byteLength), payload]);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function inspectWithSips(bytes: Uint8Array): { width: number; height: number; format: string; alpha: boolean } {
  const file = join(HOME, `inspect-${randomUUID()}.img`);
  writeFileSync(file, bytes, { mode: 0o600 });
  try {
    const proc = Bun.spawnSync(
      [SIPS, "-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", "-g", "hasAlpha", "-1", file],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const text = proc.stdout.toString();
    if (proc.exitCode !== 0) throw new Error(`sips could not inspect the converted image: ${proc.stderr.toString()}`);
    const width = Number(/pixelWidth:\s*(\d+)/.exec(text)?.[1]);
    const height = Number(/pixelHeight:\s*(\d+)/.exec(text)?.[1]);
    const format = /format:\s*([a-z0-9]+)/i.exec(text)?.[1] ?? "";
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || !format) {
      throw new Error(`sips returned no usable image properties: ${text}`);
    }
    return { width, height, format, alpha: /hasAlpha:\s*yes/i.test(text) };
  } finally {
    rmSync(file, { force: true });
  }
}

function expectNoTempLeak(): void {
  expect(readdirSync(TEMP_ROOT)).toEqual([]);
}

test("valid JPEG/PNG pass through unchanged after the existing WeCom validation", async () => {
  const png = Uint8Array.from(PNG_1X1);
  const jpeg = Uint8Array.from(JPEG_SMALL);
  const pngHash = sha256(png);
  const jpegHash = sha256(jpeg);

  const pngResult = await wecomCompatibleImage({ bytes: png, mime: "image/x-png", ordinal: 2 });
  expect(pngResult).not.toBeNull();
  expect(pngResult?.bytes).toBe(png);
  expect(pngResult).toMatchObject({ mime: "image/png", kind: "png", ordinal: 2, filename: "wecom-2.png" });
  expect(sha256(png)).toBe(pngHash);

  const jpegResult = await wecomCompatibleImage({ bytes: jpeg, mime: "image/jpg", ordinal: 3 });
  expect(jpegResult).not.toBeNull();
  expect(jpegResult?.bytes).toBe(jpeg);
  expect(jpegResult).toMatchObject({ mime: "image/jpeg", kind: "jpeg", ordinal: 3, filename: "wecom-3.jpg" });
  expect(sha256(jpeg)).toBe(jpegHash);
  expectNoTempLeak();
});

test.skipIf(!sipsAvailable)("a synthetic opaque WebP is really converted to a same-size JPEG without touching the source", async () => {
  const source = syntheticWebp(4, 3, (x, y) => ((x + y) % 2 === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
  const original = Uint8Array.from(source);
  const before = sha256(source);

  const result = await wecomCompatibleImage({
    bytes: source,
    mime: "IMAGE/WEBP; charset=binary",
    ordinal: 7,
  });

  expect(result).not.toBeNull();
  const converted: PreparedWecomKfImage = result!;
  expect(converted.bytes).not.toBe(source);
  expect(converted.mime).toBe("image/jpeg");
  expect(converted.kind).toBe("jpeg");
  expect(converted.ordinal).toBe(7);
  expect(converted.filename).toBe("wecom-7.jpg");
  expect(converted.bytes.byteLength).toBeLessThanOrEqual(WECOM_KF_IMAGE_MAX_BYTES);
  expect(Array.from(converted.bytes.subarray(0, 3))).toEqual([0xff, 0xd8, 0xff]);
  expect(Array.from(converted.bytes.subarray(-2))).toEqual([0xff, 0xd9]);

  const inspected = inspectWithSips(converted.bytes);
  expect(inspected).toEqual({ width: 4, height: 3, format: "jpeg", alpha: false });
  expect(sha256(source)).toBe(before);
  expect(source).toEqual(original);
  expectNoTempLeak();
});

test.skipIf(!sipsAvailable)("a synthetic WebP with alpha becomes a same-size PNG and keeps the source hash", async () => {
  const source = syntheticWebp(5, 3, (x, y) =>
    x === 1 && y === 1 ? [0, 255, 0, 0] : [255, 255, 255, 255],
  );
  const original = Uint8Array.from(source);
  const before = sha256(source);

  const result = await wecomCompatibleImage({ bytes: source, mime: "image/webp", ordinal: 8 });

  expect(result).not.toBeNull();
  const converted: PreparedWecomKfImage = result!;
  expect(converted.bytes).not.toBe(source);
  expect(converted.mime).toBe("image/png");
  expect(converted.kind).toBe("png");
  expect(converted.filename).toBe("wecom-8.png");
  expect(Array.from(converted.bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const inspected = inspectWithSips(converted.bytes);
  expect(inspected).toEqual({ width: 5, height: 3, format: "png", alpha: true });
  expect(sha256(source)).toBe(before);
  expect(source).toEqual(original);
  expectNoTempLeak();
});

test.skipIf(!sipsAvailable)("a structurally valid WebP that sips cannot decode fails explicitly and leaves no files", async () => {
  const source = brokenExtendedWebp(4, 3);
  const before = sha256(source);
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = await wecomCompatibleImage({ bytes: source, mime: "image/webp", ordinal: 9 });
    expect(result).toBeNull();
    const messages = warnings.mock.calls.map((call) => String(call[0]));
    expect(messages.some((message) => message.includes("sips exit"))).toBe(true);
  } finally {
    warnings.mockRestore();
  }
  expect(sha256(source)).toBe(before);
  expectNoTempLeak();
});

test("fake MIME, corrupt or unsupported bytes and invalid shape are refused without a converter call", async () => {
  const validWebp = syntheticWebp(2, 2, () => [255, 255, 255, 255]);
  const validBefore = sha256(validWebp);
  const truncated = Uint8Array.from([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ]);
  const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
  const oversize = new Uint8Array(WECOM_KF_IMAGE_MAX_BYTES + 1);
  oversize.set(truncated.subarray(0, 12));

  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  let warningCount = 0;
  try {
    expect(await wecomCompatibleImage({ bytes: validWebp, mime: "image/jpeg", ordinal: 1 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: PNG_1X1, mime: "image/jpeg", ordinal: 2 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: truncated, mime: "image/webp", ordinal: 3 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: Uint8Array.from([1, 2, 3, 4]), mime: "image/webp", ordinal: 4 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: gif, mime: "image/gif", ordinal: 5 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: PNG_1X1, mime: "image/png", ordinal: 0 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: new Uint8Array(0), mime: "image/png", ordinal: 6 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: oversize, mime: "image/webp", ordinal: 7 })).toBeNull();
    warningCount = warnings.mock.calls.length;
  } finally {
    warnings.mockRestore();
  }
  expect(sha256(validWebp)).toBe(validBefore);
  expect(warningCount).toBe(8);
  expectNoTempLeak();
});

test("WebP over the pixel or dimension limit is refused before sips starts", async () => {
  const side = 8000;
  const tooManyPixels = syntheticWebpHeader(side, Math.floor(WECOM_WEBP_MAX_PIXELS / side) + 1);
  expect(side * (Math.floor(WECOM_WEBP_MAX_PIXELS / side) + 1)).toBeGreaterThan(WECOM_WEBP_MAX_PIXELS);
  const tooWide = extendedWebpHeader(WECOM_WEBP_MAX_DIMENSION + 1, 1);
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await wecomCompatibleImage({ bytes: tooManyPixels, mime: "image/webp", ordinal: 10 })).toBeNull();
    expect(await wecomCompatibleImage({ bytes: tooWide, mime: "image/webp", ordinal: 11 })).toBeNull();
    const messages = warnings.mock.calls.map((call) => String(call[0]));
    expect(messages.some((message) => message.includes("pixel"))).toBe(true);
    expect(messages.some((message) => message.includes("dimensions"))).toBe(true);
  } finally {
    warnings.mockRestore();
  }
  expectNoTempLeak();
});

test.skipIf(sipsAvailable)("WebP is refused explicitly on a host without the macOS system converter", async () => {
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = await wecomCompatibleImage({
      bytes: syntheticWebp(2, 2, () => [255, 255, 255, 255]),
      mime: "image/webp",
      ordinal: 11,
    });
    expect(result).toBeNull();
    const messages = warnings.mock.calls.map((call) => String(call[0]));
    expect(messages.some((message) => message.includes("unavailable"))).toBe(true);
  } finally {
    warnings.mockRestore();
  }
  expectNoTempLeak();
});

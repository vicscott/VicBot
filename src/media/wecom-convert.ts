import { accessSync, constants, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  prepareWecomKfImage,
  sniffWecomKfImageMime,
  WECOM_KF_IMAGE_MAX_BYTES,
  WecomKfMediaError,
  type PreparedWecomKfImage,
  type WecomKfImage,
} from "./wecom";

/**
 * WebP conversion for WeCom KF image replies.
 *
 * WeCom only accepts JPEG/PNG. The article store keeps the original WebP bytes, so the reply layer
 * asks this module for a sendable copy. JPEG/PNG pass through the existing validation unchanged.
 * WebP is copied into a private temporary directory and converted by the macOS system `sips` tool;
 * the caller's bytes and the stored original are never rewritten. A missing converter, a malformed
 * WebP, an image over the byte/pixel/time limits, or a conversion that changes the dimensions is an
 * explicit `null` with one bounded warning, never a relabelled upload.
 */

/** Refuse images that would make the system decoder work on an unreasonable surface. */
export const WECOM_WEBP_MAX_PIXELS = 50_000_000;
export const WECOM_WEBP_MAX_DIMENSION = 20_000;
export const WECOM_WEBP_CONVERSION_TIMEOUT_MS = 20_000;

const SIPS = "/usr/bin/sips";
const TEMP_PREFIX = `vicbot-wecom-webp-${process.pid}-`;
const TEMP_FILE_MODE = 0o600;
const MAX_WEBP_CHUNKS = 256;
const MAX_SIPS_STDERR_BYTES = 16 * 1024;
const GENERIC_MIMES = new Set(["", "application/octet-stream", "binary/octet-stream"]);
const WEBP_MIMES = new Set(["image/webp", "image/x-webp"]);

interface WebpInfo {
  width: number;
  height: number;
  alpha: boolean;
}

interface ImageDimensions {
  width: number;
  height: number;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUInt24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function fourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

function canonicalMime(raw: string): string {
  return raw.trim().toLowerCase().split(";", 1)[0] ?? "";
}

function dimensionsWithinLimit(info: WebpInfo): string | null {
  if (info.width < 1 || info.height < 1) return "WebP dimensions are not positive";
  if (info.width > WECOM_WEBP_MAX_DIMENSION || info.height > WECOM_WEBP_MAX_DIMENSION) {
    return `WebP dimensions exceed the ${WECOM_WEBP_MAX_DIMENSION}px conversion limit`;
  }
  if (info.width * info.height > WECOM_WEBP_MAX_PIXELS) {
    return `WebP exceeds the ${WECOM_WEBP_MAX_PIXELS}-pixel conversion limit`;
  }
  return null;
}

function vp8Info(bytes: Uint8Array, start: number, size: number): WebpInfo | null {
  // A still VP8 image is a key frame: a 3-byte frame tag, the start code, then 14-bit dimensions.
  if (size < 10) return null;
  if ((bytes[start]! & 0x01) !== 0) return null;
  if (bytes[start + 3] !== 0x9d || bytes[start + 4] !== 0x01 || bytes[start + 5] !== 0x2a) return null;
  const width = readUInt16LE(bytes, start + 6) & 0x3fff;
  const height = readUInt16LE(bytes, start + 8) & 0x3fff;
  return width > 0 && height > 0 ? { width, height, alpha: false } : null;
}

function vp8lInfo(bytes: Uint8Array, start: number, size: number): WebpInfo | null {
  if (size < 5 || bytes[start] !== 0x2f) return null;
  const bits = readUInt32LE(bytes, start + 1);
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  const alpha = ((bits >>> 28) & 0x01) !== 0;
  const version = (bits >>> 29) & 0x07;
  return version === 0 ? { width, height, alpha } : null;
}

/**
 * Parses the RIFF container and the first image header without decoding pixels. Exact RIFF and
 * chunk bounds are required so a truncated file or a polyglot with trailing bytes never reaches
 * `sips`; dimensions come from the VP8/VP8L image header or the VP8X canvas.
 */
function webpInfo(bytes: Uint8Array): WebpInfo | null {
  if (bytes.byteLength < 20) return null;
  if (sniffWecomKfImageMime(bytes) !== "image/webp") return null;
  if (readUInt32LE(bytes, 4) + 8 !== bytes.byteLength) return null;

  const chunks: Array<{ type: string; start: number; size: number }> = [];
  let offset = 12;
  while (offset < bytes.byteLength) {
    if (offset + 8 > bytes.byteLength) return null;
    const type = fourCC(bytes, offset);
    const size = readUInt32LE(bytes, offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > bytes.byteLength || end < start) return null;
    const paddedEnd = end + (size & 1);
    if (paddedEnd > bytes.byteLength) return null;
    chunks.push({ type, start, size });
    if (chunks.length > MAX_WEBP_CHUNKS) return null;
    offset = paddedEnd;
  }
  if (offset !== bytes.byteLength || chunks.length === 0) return null;

  const first = chunks[0]!;
  if (first.type === "VP8 ") {
    return chunks.length === 1 ? vp8Info(bytes, first.start, first.size) : null;
  }
  if (first.type === "VP8L") {
    return chunks.length === 1 ? vp8lInfo(bytes, first.start, first.size) : null;
  }
  if (first.type !== "VP8X" || first.size < 10) return null;

  const flags = bytes[first.start]!;
  const width = readUInt24LE(bytes, first.start + 4) + 1;
  const height = readUInt24LE(bytes, first.start + 7) + 1;
  const hasImage = chunks.some((chunk) => chunk.type === "VP8 " || chunk.type === "VP8L" || chunk.type === "ANMF");
  if (!hasImage) return null;
  return { width, height, alpha: (flags & 0x10) !== 0 };
}

function jpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset++;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (marker === 0xd9) return null;
      continue;
    }
    if (offset + 2 > bytes.byteLength) return null;
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.byteLength) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return null;
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (marker === 0xda) return null;
    offset += length;
  }
  return null;
}

function pngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength < 24 || sniffWecomKfImageMime(bytes) !== "image/png") return null;
  if (readUInt32BE(bytes, 8) !== 13 || fourCC(bytes, 12) !== "IHDR") return null;
  const width = readUInt32BE(bytes, 16);
  const height = readUInt32BE(bytes, 20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  switch (sniffWecomKfImageMime(bytes)) {
    case "image/jpeg": return jpegDimensions(bytes);
    case "image/png": return pngDimensions(bytes);
    default: return null;
  }
}

function sipsAvailable(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    if (!statSync(SIPS).isFile()) return null;
    accessSync(SIPS, constants.X_OK);
    return SIPS;
  } catch {
    return null;
  }
}

function boundedText(text: string, limit: number): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, limit);
}

function sipsFailureDetail(stderr: string): string {
  const line = stderr.split(/\r?\n/).map((value) => value.trim()).find(Boolean);
  const detail = line ? boundedText(line, 160) : "";
  return detail ? `: ${detail}` : "";
}

function errorSummary(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return boundedText(detail, 160) || "unknown error";
}

function refuse(ordinal: number, reason: string): null {
  const label = Number.isFinite(ordinal) ? String(ordinal) : "?";
  console.warn(`WeCom image ${label} skipped: ${reason}`);
  return null;
}

function preparedFailure(error: unknown): string {
  if (!(error instanceof WecomKfMediaError)) throw error;
  switch (error.code) {
    case "empty": return "image is empty";
    case "too_large": return `image exceeds the ${Math.floor(WECOM_KF_IMAGE_MAX_BYTES / 1024 / 1024)} MiB WeCom limit`;
    case "invalid_ordinal": return "image ordinal must be a positive integer";
    case "mime_mismatch": return "declared MIME does not match the image bytes";
    case "unsupported_type": return "unsupported image type";
    default: return "image could not be validated";
  }
}

async function convertWebp(image: WecomKfImage, info: WebpInfo): Promise<PreparedWecomKfImage | null> {
  const ordinal = image.ordinal;
  const sips = sipsAvailable();
  if (!sips) {
    return refuse(ordinal, "WebP conversion is unavailable on this host (requires macOS /usr/bin/sips)");
  }

  let dir: string | null = null;
  let proc: Bun.Subprocess<"ignore", "ignore", "pipe"> | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
    const inputPath = join(dir, "source.webp");
    const format = info.alpha ? "png" : "jpeg";
    const outputPath = join(dir, `converted.${info.alpha ? "png" : "jpg"}`);
    writeFileSync(inputPath, image.bytes, { flag: "wx", mode: TEMP_FILE_MODE });

    const args = [sips, "-s", "format", format];
    if (!info.alpha) args.push("-s", "formatOptions", "90");
    args.push(inputPath, "--out", outputPath);

    // Argv arrays never pass through a shell. The paths are generated under a mkdtemp directory,
    // so no caller-controlled text can become an option or a redirection. A minimal environment
    // keeps unrelated secrets and dynamic-linker overrides out of the system helper.
    proc = Bun.spawn(args, {
      cwd: dir,
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: dir,
        TMPDIR: dir,
        LANG: "C",
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: WECOM_WEBP_CONVERSION_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: MAX_SIPS_STDERR_BYTES,
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (exitCode !== 0) {
      return refuse(ordinal, `WebP conversion failed (sips exit ${exitCode}${sipsFailureDetail(stderr)})`);
    }

    const output = lstatSync(outputPath);
    if (!output.isFile() || output.size < 1) return refuse(ordinal, "WebP conversion produced no image file");
    if (output.size > WECOM_KF_IMAGE_MAX_BYTES) {
      return refuse(ordinal, `converted image exceeds the ${Math.floor(WECOM_KF_IMAGE_MAX_BYTES / 1024 / 1024)} MiB WeCom limit`);
    }

    const converted = new Uint8Array(readFileSync(outputPath));
    const expectedMime = info.alpha ? "image/png" : "image/jpeg";
    if (sniffWecomKfImageMime(converted) !== expectedMime) {
      return refuse(ordinal, "WebP conversion produced an unexpected image format");
    }
    const dimensions = imageDimensions(converted);
    if (!dimensions || dimensions.width !== info.width || dimensions.height !== info.height) {
      return refuse(ordinal, "WebP conversion changed the image dimensions");
    }

    try {
      return prepareWecomKfImage({ bytes: converted, mime: expectedMime, ordinal });
    } catch (error) {
      return refuse(ordinal, `converted image could not be sent: ${preparedFailure(error)}`);
    }
  } catch (error) {
    return refuse(ordinal, `WebP conversion failed: ${errorSummary(error)}`);
  } finally {
    if (proc && proc.exitCode === null) {
      try { proc.kill("SIGKILL"); } catch {}
      try { await proc.exited; } catch {}
    }
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        console.warn(`WeCom image ${Number.isFinite(ordinal) ? ordinal : "?"} temporary files could not be removed`);
      }
    }
  }
}

/**
 * Returns the validated JPEG/PNG image WeCom can send, or `null` with one explicit warning.
 *
 * JPEG/PNG bytes are returned exactly as supplied. WebP is converted from a private copy to a JPEG
 * (opaque) or PNG (alpha), bounded by `WECOM_KF_IMAGE_MAX_BYTES`, the pixel/dimension limits above
 * and `WECOM_WEBP_CONVERSION_TIMEOUT_MS`. The source bytes are only read.
 */
export async function wecomCompatibleImage(image: WecomKfImage): Promise<PreparedWecomKfImage | null> {
  try {
    return prepareWecomKfImage(image);
  } catch (error) {
    if (!(error instanceof WecomKfMediaError)) throw error;
    if (error.code !== "unsupported_type") return refuse(image.ordinal, preparedFailure(error));
  }

  if (sniffWecomKfImageMime(image.bytes) !== "image/webp") {
    return refuse(image.ordinal, "unsupported image type");
  }

  const declared = canonicalMime(image.mime);
  if (!GENERIC_MIMES.has(declared) && !WEBP_MIMES.has(declared)) {
    return refuse(image.ordinal, "declared MIME does not match the WebP bytes");
  }

  const info = webpInfo(image.bytes);
  if (!info) return refuse(image.ordinal, "WebP structure is invalid or truncated");
  const limit = dimensionsWithinLimit(info);
  if (limit) return refuse(image.ordinal, limit);

  return convertWebp(image, info);
}

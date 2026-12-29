import type { WecomKfTarget } from "../wecom-kf";

/**
 * WeCom Customer Service (微信客服) image messages.
 *
 * A WeChat user can receive an image from a KF account only after the bytes are uploaded as a
 * temporary `image` media and the returned `media_id` is sent through `kf/send_msg`. This module
 * owns that wire format, MIME/size checks and the explicit unsupported-format degradation.
 *
 * The incoming `bytes` are never rewritten. A format WeCom does not accept (WebP, GIF, BMP, ...)
 * is refused before any network call instead of being relabelled as JPEG/PNG.
 */

/** 微信客服 temporary image media limit: 10 MiB, JPEG or PNG only. */
export const WECOM_KF_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export type WecomKfImageMime = "image/jpeg" | "image/png";
export type WecomKfImageKind = "jpeg" | "png";

/** The contract's MediaImage shape. `ordinal` is one-based and preserves reply order. */
export interface WecomKfImage {
  bytes: Uint8Array;
  mime: string;
  ordinal: number;
}

export interface PreparedWecomKfImage {
  /** The caller's bytes, unchanged. */
  bytes: Uint8Array;
  mime: WecomKfImageMime;
  kind: WecomKfImageKind;
  ordinal: number;
  filename: string;
}

export type WecomKfMediaErrorCode =
  | "empty"
  | "too_large"
  | "invalid_ordinal"
  | "unsupported_type"
  | "mime_mismatch"
  | "upload_failed"
  | "send_failed";

export class WecomKfMediaError extends Error {
  readonly code: WecomKfMediaErrorCode;
  readonly ordinal: number | null;
  /** WeCom API errcode, when the failure came from the API rather than local validation. */
  readonly errcode: number | null;

  constructor(
    code: WecomKfMediaErrorCode,
    message: string,
    options: { ordinal?: number | null; errcode?: number | null } = {},
  ) {
    super(message);
    this.name = "WecomKfMediaError";
    this.code = code;
    this.ordinal = options.ordinal ?? null;
    this.errcode = options.errcode ?? null;
  }
}

const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const GENERIC_MIMES = new Set(["", "application/octet-stream", "binary/octet-stream"]);
const MIME_ALIASES = new Map([
  ["image/jpg", "image/jpeg"],
  ["image/pjpeg", "image/jpeg"],
  ["image/x-png", "image/png"],
]);

function startsWith(bytes: Uint8Array, expected: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

function ascii(text: string): readonly number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function canonicalMime(raw: string): string {
  const value = raw.trim().toLowerCase().split(";", 1)[0] ?? "";
  return MIME_ALIASES.get(value) ?? value;
}

/** Recognises the container from its magic bytes; the declared MIME is never trusted alone. */
export function sniffWecomKfImageMime(bytes: Uint8Array): string | null {
  if (startsWith(bytes, JPEG_SIGNATURE)) return "image/jpeg";
  if (startsWith(bytes, PNG_SIGNATURE)) return "image/png";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, [0x42, 0x4d])) return "image/bmp";
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return "image/tiff";
  if (startsWith(bytes, ascii("ftyp"), 4)) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12)).toLowerCase();
    if (/^(?:avi[fs]|mif1|msf1)$/.test(brand)) return "image/avif";
    if (/^(?:hei[cx]|hev[cx]|heim|heis|hevm|hevs)$/.test(brand)) return "image/heic";
  }
  return null;
}

function formatLabel(mime: string): string {
  switch (mime) {
    case "image/webp": return "WebP";
    case "image/gif": return "GIF";
    case "image/bmp": return "BMP";
    case "image/tiff": return "TIFF";
    case "image/heic": return "HEIC";
    case "image/avif": return "AVIF";
    default: return "未知";
  }
}

/**
 * Validates one image without touching the network. The returned `bytes` is the exact same view the
 * caller passed in; unsupported containers are a clear `unsupported_type` degradation, not a
 * relabelled upload.
 */
export function prepareWecomKfImage(image: WecomKfImage): PreparedWecomKfImage {
  const ordinal = image.ordinal;
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new WecomKfMediaError("invalid_ordinal", "图片序号必须是从 1 开始的整数。", { ordinal: Number.isFinite(ordinal) ? ordinal : null });
  }
  const bytes = image.bytes;
  if (!bytes || bytes.byteLength === 0) {
    throw new WecomKfMediaError("empty", "图片内容为空，未上传或发送。", { ordinal });
  }
  if (bytes.byteLength > WECOM_KF_IMAGE_MAX_BYTES) {
    throw new WecomKfMediaError(
      "too_large",
      `图片超过微信客服 ${Math.floor(WECOM_KF_IMAGE_MAX_BYTES / 1024 / 1024)} MiB 上限，未上传或发送。`,
      { ordinal },
    );
  }

  const detected = sniffWecomKfImageMime(bytes);
  if (!detected) {
    throw new WecomKfMediaError("unsupported_type", "无法识别图片格式，未上传或发送；原件未被修改。", { ordinal });
  }
  if (detected !== "image/jpeg" && detected !== "image/png") {
    throw new WecomKfMediaError(
      "unsupported_type",
      `微信客服仅支持 JPEG/PNG 图片；${formatLabel(detected)} 图片未上传或发送，原件未被修改。`,
      { ordinal },
    );
  }

  const declared = canonicalMime(image.mime);
  if (!GENERIC_MIMES.has(declared) && declared !== detected) {
    throw new WecomKfMediaError("mime_mismatch", "图片声明的 MIME 与文件内容不一致，未上传或发送。", { ordinal });
  }

  return {
    bytes,
    mime: detected,
    kind: detected === "image/png" ? "png" : "jpeg",
    ordinal,
    filename: `wecom-${ordinal}.${detected === "image/png" ? "png" : "jpg"}`,
  };
}

interface WecomKfUploadResponse {
  errcode?: number;
  errmsg?: string;
  type?: string;
  media_id?: string;
  created_at?: number;
}

interface WecomKfSendResponse {
  errcode?: number;
  errmsg?: string;
}

function bytesForBlob(bytes: Uint8Array): ArrayBuffer {
  // Copy into a standalone buffer so a subarray view keeps its source untouched and Blob receives
  // an ArrayBuffer rather than a shared backing store.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Uploads one validated image as a temporary `type=image` media and returns its `media_id`. */
export async function uploadWecomKfImage(
  api: string,
  token: string,
  image: PreparedWecomKfImage,
  request: typeof fetch = fetch,
): Promise<string> {
  const form = new FormData();
  form.append("media", new Blob([bytesForBlob(image.bytes)], { type: image.mime }), image.filename);
  let response: Response;
  try {
    response = await request(
      `${api}/cgi-bin/media/upload?access_token=${encodeURIComponent(token)}&type=image`,
      { method: "POST", body: form, signal: AbortSignal.timeout(20_000) },
    );
  } catch {
    throw new WecomKfMediaError("upload_failed", "微信客服图片上传失败，请稍后重试。", { ordinal: image.ordinal });
  }
  if (!response.ok) {
    throw new WecomKfMediaError("upload_failed", `微信客服图片上传失败（HTTP ${response.status}）。`, { ordinal: image.ordinal });
  }

  let data: WecomKfUploadResponse;
  try {
    data = (await response.json()) as WecomKfUploadResponse;
  } catch {
    throw new WecomKfMediaError("upload_failed", "微信客服图片上传失败：响应无法解析。", { ordinal: image.ordinal });
  }
  if (data.errcode && data.errcode !== 0) {
    throw new WecomKfMediaError(
      "upload_failed",
      `微信客服图片上传失败（errcode ${data.errcode}）。`,
      { ordinal: image.ordinal, errcode: data.errcode },
    );
  }
  if (!data.media_id) {
    throw new WecomKfMediaError("upload_failed", "微信客服图片上传失败：未返回 media_id。", { ordinal: image.ordinal });
  }
  if (data.type !== undefined && data.type !== "image") {
    throw new WecomKfMediaError("upload_failed", "微信客服返回的素材类型不是图片。", { ordinal: image.ordinal });
  }
  return data.media_id;
}

/** Sends one already-uploaded temporary image through `kf/send_msg`. */
export async function sendWecomKfImageMessage(
  api: string,
  token: string,
  target: WecomKfTarget,
  mediaId: string,
  msgid: string,
  request: typeof fetch = fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await request(`${api}/cgi-bin/kf/send_msg?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        touser: target.externalUserId,
        open_kfid: target.openKfId,
        msgid,
        msgtype: "image",
        image: { media_id: mediaId },
      }),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new WecomKfMediaError("send_failed", "微信客服图片发送失败，请稍后重试。");
  }
  if (!response.ok) {
    throw new WecomKfMediaError("send_failed", `微信客服图片发送失败（HTTP ${response.status}）。`);
  }

  let data: WecomKfSendResponse;
  try {
    data = (await response.json()) as WecomKfSendResponse;
  } catch {
    throw new WecomKfMediaError("send_failed", "微信客服图片发送失败：响应无法解析。");
  }
  if (data.errcode && data.errcode !== 0) {
    throw new WecomKfMediaError(
      "send_failed",
      `微信客服图片发送失败（errcode ${data.errcode}）。`,
      { errcode: data.errcode },
    );
  }
}

import { createHash } from "node:crypto";
import { assertPublicUrl, localHostname, privateAddress } from "../retrieval";

/**
 * Host-side image acquisition for saved sources.
 *
 * This module owns only the bytes: an address in, one image or one structured failure out. It never
 * imports the media store and never chooses an actor; the host passes a resolved `onImage` callback
 * and that callback performs authorization, versioning and persistence. A successful download is
 * handed over immediately, before any vision model is called, so a later recognition failure still
 * leaves the original retrievable by its ordinal.
 *
 * It is also the boundary that keeps untrusted image hosting out of the process: only an https
 * address without credentials or a non-standard port is eligible, the network path resolves DNS and
 * refuses private addresses, redirects are never followed, and every read is bounded. The injected
 * loader is a host seam for tests and existing readers; the network path performs the same address
 * check itself.
 */

export const MEDIA_IMAGE_LIMIT = 10;
export const MEDIA_IMAGE_BYTES = 12 * 1024 * 1024;

const MAX_URL_CHARS = 8_192;
const MAX_WALL_BYTES = 64 * 1024;
const DEFAULT_ATTEMPTS = 3;
const MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 120;
const DEFAULT_TIMEOUT_MS = 20_000;

export type ImageFailureCode =
  | "unsafe-url"
  | "blocked"
  | "redirect"
  | "unauthorized"
  | "login-required"
  | "http"
  | "not-found"
  | "timeout"
  | "network"
  | "too-large"
  | "not-image"
  | "empty"
  | "cancelled"
  | "source-changed"
  | "store"
  | "state"
  | "recognition"
  | "ordinal"
  | "unknown";

/** One failed position. `ordinal` always names the source position, never the position in a retry. */
export interface ImageFailure {
  ordinal: number;
  /** Acquisition happens before vision; a recognition gap is added by the reading module. */
  stage: "acquisition" | "recognition";
  code: ImageFailureCode;
  reason: string;
  retryable: boolean;
  attempts: number;
  status?: number;
}

/** The exact shape the media store accepts. Ordinals start at one and are never compacted. */
export interface MediaImage {
  bytes: Uint8Array;
  mime: string;
  ordinal: number;
}

/**
 * The fields that decide which images belong to a source. Deliberately not a `SavedSource`: this
 * module must stay usable from a test or a host seam without importing the database.
 */
export interface MediaSource {
  id: string;
  url: string;
  articleUrl?: string | null;
  title?: string | null;
  doi?: string | null;
  authors?: readonly string[] | null;
  year?: number | null;
  venue?: string | null;
  articleMetadata?: {
    title?: string | null;
    accountName?: string | null;
    accountAlias?: string | null;
    author?: string | null;
    publishedAt?: string | null;
    coverImage?: string | null;
    articleType?: string | null;
    images?: readonly string[] | null;
  } | null;
  articlePaper?: {
    doi?: string | null;
    pmid?: string | null;
    arxiv?: string | null;
    title?: string | null;
    authors?: readonly string[] | null;
    year?: number | null;
    venue?: string | null;
    type?: string | null;
    url?: string | null;
  } | null;
}

export type ImageLoaderResult = Uint8Array | { bytes: Uint8Array; mime?: string | null };
export type ImageLoader = (url: string) => Promise<ImageLoaderResult>;

export interface ImageDownloadOptions {
  ordinal?: number;
  loader?: ImageLoader;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  lookup?: (host: string) => Promise<{ address: string }[]>;
  active?: () => boolean;
  attempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface ImageDownload {
  ok: true;
  bytes: Uint8Array;
  mime: string;
  attempts: number;
}

export interface ImageDownloadFailure {
  ok: false;
  code: ImageFailureCode;
  reason: string;
  retryable: boolean;
  attempts: number;
  status?: number;
}

export type ImageDownloadResult = ImageDownload | ImageDownloadFailure;

export interface SourceImageOutcome {
  ordinal: number;
  /** `skipped` is used by a refill report for a position outside the requested set. */
  status: "stored" | "failed" | "present" | "skipped";
  attempts: number;
  mime?: string;
  byteLength?: number;
  failure?: ImageFailure;
}

export interface SourceImageAcquisition {
  sourceId: string;
  sourceVersion: string;
  images: SourceImageOutcome[];
  stored: Array<{ ordinal: number; mime: string; byteLength: number; sha256: string }>;
  present: number[];
  requested: number[];
  failures: ImageFailure[];
  skipped: number;
  cancelled: boolean;
  loginRequired: boolean;
  loginOrdinals: number[];
  note: string | null;
}

export interface SourceAcquireOptions {
  /** Required: the host-side callback that authorizes and persists one original image. */
  onImage: (source: MediaSource, image: MediaImage) => void | Promise<void>;
  loader?: ImageLoader;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  lookup?: (host: string) => Promise<{ address: string }[]>;
  active?: () => boolean;
  /** The current saved row, if a concurrent writer may have replaced it. */
  current?: () => MediaSource | null;
  /** Injection point for the media store's version; the local identity keeps tests independent. */
  version?: (source: MediaSource) => string;
  limit?: number;
  attempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface SourceRefillOptions extends SourceAcquireOptions {
  /** Only these one-based positions; omitted means every eligible position (missing ones are fetched). */
  ordinals?: readonly number[];
  /** Positions already present. They are reported present and are never downloaded again. */
  stored?: readonly number[];
  /** An async host check used instead of `stored` when the media store is the source of truth. */
  isStored?: (ordinal: number) => boolean | Promise<boolean>;
}

const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** Only an ordinary public https image address is eligible; a query is allowed, credentials are not. */
export function usableImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MAX_URL_CHARS) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host.endsWith(".") || localHostname(host)) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) && privateAddress(host)) return null;
  return url.toString();
}

/** The readable image addresses of a source, in order, with duplicates and unusable values dropped. */
export function sourceImageUrls(source: MediaSource): string[] {
  const out: string[] = [];
  for (const raw of source.articleMetadata?.images ?? []) {
    const value = usableImageUrl(raw);
    if (!value || out.includes(value)) continue;
    out.push(value);
  }
  return out;
}

function stable(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`;
  }
  return "null";
}

/**
 * A source's image identity. `updatedAt`, evidence, the content artifact and understanding are
 * deliberately absent: appending a vision description changes those, not which images belong to
 * the source. The image list, article identity and original metadata are present, so replacing the
 * gallery or the article produces a different version and old references stop matching.
 */
export function sourceImageVersion(source: MediaSource): string {
  const metadata = source.articleMetadata;
  const paper = source.articlePaper;
  const identity = {
    url: source.url ?? null,
    articleUrl: source.articleUrl ?? null,
    title: source.title ?? null,
    doi: source.doi ?? null,
    authors: Array.isArray(source.authors) ? [...source.authors] : null,
    year: source.year ?? null,
    venue: source.venue ?? null,
    article: metadata
      ? {
          title: metadata.title ?? null,
          accountName: metadata.accountName ?? null,
          accountAlias: metadata.accountAlias ?? null,
          author: metadata.author ?? null,
          publishedAt: metadata.publishedAt ?? null,
          coverImage: metadata.coverImage ?? null,
          articleType: metadata.articleType ?? null,
          images: Array.isArray(metadata.images) ? [...metadata.images] : null,
        }
      : null,
    paper: paper
      ? {
          doi: paper.doi ?? null,
          pmid: paper.pmid ?? null,
          arxiv: paper.arxiv ?? null,
          title: paper.title ?? null,
          authors: Array.isArray(paper.authors) ? [...paper.authors] : null,
          year: paper.year ?? null,
          venue: paper.venue ?? null,
          type: paper.type ?? null,
          url: paper.url ?? null,
        }
      : null,
  };
  return createHash("sha256").update(stable(identity)).digest("hex");
}

function normalizeMime(raw: string | null | undefined): string | null {
  const value = (typeof raw === "string" ? raw : "").split(";")[0]!.trim().toLowerCase();
  const normalized = value === "image/jpg" ? "image/jpeg" : value;
  return IMAGE_MIMES.has(normalized) ? normalized : null;
}

/** The same byte signatures the media store validates before it writes a row. */
function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) return "image/png";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) return "image/webp";
  return null;
}

function concat(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function failure(
  ordinal: number,
  code: ImageFailureCode,
  reason: string,
  retryable: boolean,
  attempts: number,
  status?: number,
): ImageDownloadFailure {
  return { ok: false, code, reason, retryable, attempts, ...(status ? { status } : {}) };
}

function isActive(active: (() => boolean) | undefined): boolean {
  if (!active) return true;
  try {
    return active();
  } catch {
    return false;
  }
}

/** Map a failed download to the small vocabulary the host and diagnosis can rely on. */
export function classifyImageError(error: unknown, ordinal = 0, active?: () => boolean): ImageDownloadFailure {
  if (!isActive(active)) return failure(ordinal, "cancelled", "the request was cancelled", false, 0);
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (error instanceof Error && error.name === "AbortError") {
    return failure(ordinal, "timeout", "the image request timed out", true, 0);
  }
  if (/redirect/i.test(message)) return failure(ordinal, "redirect", "the image address redirected; redirects are not followed", false, 0);
  if (/blocked:/i.test(message)) return failure(ordinal, "blocked", "the image address is not a public web address", false, 0);
  if (/larger than|too large|exceeds? (?:the )?(?:size|limit)|size limit/i.test(message)) {
    return failure(ordinal, "too-large", "the image is larger than the reading limit", false, 0);
  }
  if (/non-image|not an image|content-type|content type/i.test(message)) {
    return failure(ordinal, "not-image", "the address did not return a supported image", false, 0);
  }
  const status = Number(/\bHTTP\s+(\d{3})\b/i.exec(message)?.[1] ?? NaN);
  if (Number.isInteger(status)) {
    if (status >= 300 && status < 400) {
      return failure(ordinal, "redirect", "the image address redirected; redirects are not followed", false, 0, status);
    }
    if (status === 401 || status === 403) {
      return failure(ordinal, "unauthorized", "the image host refused access", false, 0, status);
    }
    if (status === 404 || status === 410) {
      return failure(ordinal, "not-found", "the image is no longer available", false, 0, status);
    }
    return failure(ordinal, "http", `the image host answered HTTP ${status}`, status === 408 || status === 425 || status === 429 || status >= 500, 0, status);
  }
  if (/timed? ?out|timeout/i.test(message)) return failure(ordinal, "timeout", "the image request timed out", true, 0);
  if (/fetch failed|network|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|connection/i.test(message)) {
    return failure(ordinal, "network", "the image could not be downloaded", true, 0);
  }
  return failure(ordinal, "unknown", "the image could not be read", false, 0);
}

async function readBounded(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; tooLarge: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), tooLarge: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        await reader.cancel().catch(() => {});
        return { bytes: concat(chunks, size), tooLarge: true };
      }
      chunks.push(value);
      size += value.length;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return { bytes: concat(chunks, size), tooLarge: false };
}

const LOGIN_WALL = /(?:请先登录|请登录后|登录后(?:即可|才能)?(?:查看|阅读|继续)|扫码登录|login required|sign[ -]?in to (?:continue|view)|log[ -]?in to (?:continue|view)|please (?:log|sign) ?in|authentication required)/iu;

/**
 * A sign-in prompt is reported only when the response itself proves one. A bare 401/403 is an
 * access refusal, and a redirect is never followed, so neither is called a login wall.
 */
function confirmedLoginWall(status: number, contentType: string | null, body: string): boolean {
  if (!LOGIN_WALL.test(body)) return false;
  if (status === 401 || status === 403) return true;
  return !!contentType && /(?:text\/html|application\/xhtml\+xml)/i.test(contentType) && body.length <= 50_000;
}

function textOf(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes.slice(0, MAX_WALL_BYTES));
}

function fromBytes(bytes: Uint8Array, declared: string | null, ordinal: number, requireSignature: boolean, maxBytes: number): ImageDownloadResult {
  if (!bytes.length) return failure(ordinal, "empty", "the image response was empty", false, 0);
  if (bytes.length > Math.max(1, Math.min(maxBytes, MEDIA_IMAGE_BYTES))) return failure(ordinal, "too-large", "the image is larger than the reading limit", false, 0);
  const sniffed = sniffImageMime(bytes);
  const normalized = normalizeMime(declared);
  if (requireSignature && !sniffed) return failure(ordinal, "not-image", "the address did not return a supported image", false, 0);
  if (declared && !normalized) return failure(ordinal, "not-image", "the address did not return a supported image", false, 0);
  if (normalized && sniffed && normalized !== sniffed) {
    return failure(ordinal, "not-image", "the address did not return a supported image", false, 0);
  }
  const mime = normalized ?? sniffed;
  // The injected loader is a trusted host seam; an existing test fixture can be opaque bytes. The
  // network path requires a recognised signature, so an HTML page can never pass as an image.
  if (!mime) {
    if (requireSignature) return failure(ordinal, "not-image", "the address did not return a supported image", false, 0);
    return { ok: true, bytes, mime: "application/octet-stream", attempts: 0 };
  }
  return { ok: true, bytes, mime, attempts: 0 };
}

async function responseResult(response: Response, ordinal: number, maxBytes: number): Promise<ImageDownloadResult> {
  const status = response.status;
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? null;
  if (status >= 300 && status < 400) {
    await response.body?.cancel().catch(() => {});
    return failure(ordinal, "redirect", "the image address redirected; redirects are not followed", false, 0, status);
  }
  if (!response.ok) {
    const body = await readBounded(response, MAX_WALL_BYTES);
    if ((status === 401 || status === 403) && confirmedLoginWall(status, contentType, textOf(body.bytes))) {
      return failure(ordinal, "login-required", "the image host shows a confirmed sign-in wall", false, 0, status);
    }
    if (status === 401 || status === 403) return failure(ordinal, "unauthorized", "the image host refused access", false, 0, status);
    if (status === 404 || status === 410) return failure(ordinal, "not-found", "the image is no longer available", false, 0, status);
    return failure(
      ordinal,
      "http",
      `the image host answered HTTP ${status}`,
      status === 408 || status === 425 || status === 429 || status >= 500,
      0,
      status,
    );
  }
  if (!contentType?.startsWith("image/")) {
    const body = await readBounded(response, MAX_WALL_BYTES);
    if (confirmedLoginWall(status, contentType, textOf(body.bytes))) {
      return failure(ordinal, "login-required", "the image host shows a confirmed sign-in wall", false, 0, status);
    }
    return failure(ordinal, "not-image", "the address did not return a supported image", false, 0, status);
  }
  const declaredLength = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return failure(ordinal, "too-large", "the image is larger than the reading limit", false, 0, status);
  }
  const body = await readBounded(response, maxBytes);
  if (body.tooLarge) return failure(ordinal, "too-large", "the image is larger than the reading limit", false, 0, status);
  return fromBytes(body.bytes, contentType, ordinal, true, maxBytes);
}

async function attemptNetwork(url: string, options: ImageDownloadOptions, ordinal: number): Promise<ImageDownloadResult> {
  const controller = new AbortController();
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const target = await assertPublicUrl(url, options.lookup);
    if (!isActive(options.active)) return failure(ordinal, "cancelled", "the request was cancelled", false, 0);
    const request = options.request ?? ((targetUrl: string, init: RequestInit) => fetch(targetUrl, init));
    const response = await request(target.toString(), {
      redirect: "manual",
      signal: controller.signal,
      headers: { accept: "image/*", "user-agent": "VicBot/1.0 (media acquisition)" },
    });
    if (!isActive(options.active)) {
      await response.body?.cancel().catch(() => {});
      return failure(ordinal, "cancelled", "the request was cancelled", false, 0);
    }
    return await responseResult(response, ordinal, Math.max(1, options.maxBytes ?? MEDIA_IMAGE_BYTES));
  } catch (error) {
    if (controller.signal.aborted && isActive(options.active)) {
      return failure(ordinal, "timeout", "the image request timed out", true, 0);
    }
    return classifyImageError(error, ordinal, options.active);
  } finally {
    clearTimeout(timer);
  }
}

async function attemptLoader(url: string, options: ImageDownloadOptions, ordinal: number): Promise<ImageDownloadResult> {
  const normalized = usableImageUrl(url);
  if (!normalized) return failure(ordinal, "unsafe-url", "the image address is not a public https address", false, 0);
  if (!isActive(options.active)) return failure(ordinal, "cancelled", "the request was cancelled", false, 0);
  let loaded: ImageLoaderResult;
  try {
    loaded = await options.loader!(url);
  } catch (error) {
    return classifyImageError(error, ordinal, options.active);
  }
  if (!isActive(options.active)) return failure(ordinal, "cancelled", "the request was cancelled", false, 0);
  const bytes = loaded instanceof Uint8Array ? loaded : loaded.bytes;
  const declared = loaded instanceof Uint8Array ? null : loaded.mime ?? null;
  return fromBytes(bytes, declared, ordinal, false, Math.max(1, options.maxBytes ?? MEDIA_IMAGE_BYTES));
}

function delay(ms: number, sleep?: (ms: number) => Promise<void>): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  if (sleep) return sleep(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Download one image with at most a few attempts. Only transient failures (timeout, network and
 * retryable HTTP statuses) are repeated. Every failure has a fixed, URL-free reason so a signed
 * image address or provider error can never reach a row, a log or a reply through this path.
 */
export async function downloadImage(raw: string, options: ImageDownloadOptions = {}): Promise<ImageDownloadResult> {
  const ordinal = Number.isInteger(options.ordinal) && options.ordinal! > 0 ? options.ordinal! : 0;
  if (!usableImageUrl(raw)) return failure(ordinal, "unsafe-url", "the image address is not a public https address", false, 0);
  const attempts = Math.max(1, Math.min(Math.trunc(options.attempts ?? DEFAULT_ATTEMPTS), MAX_ATTEMPTS));
  const baseDelay = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const run = options.loader ? () => attemptLoader(raw, options, ordinal) : () => attemptNetwork(raw, options, ordinal);
  let last: ImageDownloadFailure | null = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (!isActive(options.active)) {
      return failure(ordinal, "cancelled", "the request was cancelled", false, attempt - 1);
    }
    const result = await run();
    if (result.ok) return { ...result, attempts: attempt };
    last = { ...result, attempts: attempt };
    if (!result.retryable || attempt >= attempts) return last;
    if (!isActive(options.active)) {
      return failure(ordinal, "cancelled", "the request was cancelled", false, attempt);
    }
    await delay(Math.min(baseDelay * 2 ** (attempt - 1), 1_000), options.sleep);
  }
  return last ?? failure(ordinal, "unknown", "the image could not be read", false, 0);
}

function downloadOptionsOf(options: SourceAcquireOptions, ordinal: number): ImageDownloadOptions {
  return {
    ordinal,
    ...(options.loader ? { loader: options.loader } : {}),
    ...(options.request ? { request: options.request } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
    ...(options.active ? { active: options.active } : {}),
    ...(options.attempts !== undefined ? { attempts: options.attempts } : {}),
    ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
}

function range(limit: number): number[] {
  return Array.from({ length: Math.max(0, limit) }, (_, index) => index + 1);
}

function sanitizedStoreCode(error: unknown): ImageFailureCode {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /source changed|saved source changed|version/i.test(message) ? "source-changed" : "store";
}

async function runSourceImages(
  source: MediaSource,
  urls: readonly string[],
  requested: readonly number[],
  options: SourceAcquireOptions & Pick<SourceRefillOptions, "stored" | "isStored">,
  reportAll = false,
): Promise<SourceImageAcquisition> {
  const limit = Math.max(0, Math.min(options.limit ?? MEDIA_IMAGE_LIMIT, MEDIA_IMAGE_LIMIT));
  const version = options.version ? options.version(source) : sourceImageVersion(source);
  const known = new Set(options.stored ?? []);
  const images: SourceImageOutcome[] = [];
  const failures: ImageFailure[] = [];
  const stored: SourceImageAcquisition["stored"] = [];
  const present: number[] = [];
  let cancelled = false;

  const currentSource = (): MediaSource | null => {
    if (!options.current) return source;
    try {
      return options.current();
    } catch {
      return null;
    }
  };
  const stillCurrent = (): boolean => {
    if (!options.current) return true;
    const current = currentSource();
    if (!current) return false;
    return (options.version ? options.version(current) : sourceImageVersion(current)) === version;
  };
  const recordFailure = (ordinal: number, code: ImageFailureCode, reason: string, retryable: boolean, attempts: number, status?: number) => {
    const item: ImageFailure = { ordinal, stage: "acquisition", code, reason, retryable, attempts, ...(status ? { status } : {}) };
    failures.push(item);
    images.push({ ordinal, status: "failed", attempts, failure: item });
    if (code === "cancelled") cancelled = true;
  };

  const requestedSet = new Set(requested);
  for (const ordinal of [...requested].sort((a, b) => a - b)) {
    if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > urls.length || ordinal > limit) {
      recordFailure(ordinal, "ordinal", "the image position is not part of this source's first images", false, 0);
    }
  }
  const positions = reportAll ? range(Math.min(urls.length, limit)) : [...requested].filter(ordinal =>
    Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= urls.length && ordinal <= limit).sort((a, b) => a - b);
  for (const ordinal of positions) {
    let already = known.has(ordinal);
    if (options.isStored) {
      try {
        already = await options.isStored(ordinal);
      } catch {
        recordFailure(ordinal, "state", "the stored image state could not be read", false, 0);
        continue;
      }
    }
    if (!requestedSet.has(ordinal) && !already) {
      images.push({ ordinal, status: "skipped", attempts: 0 });
      continue;
    }
    if (already) {
      present.push(ordinal);
      images.push({ ordinal, status: "present", attempts: 0 });
      continue;
    }
    if (!isActive(options.active)) {
      recordFailure(ordinal, "cancelled", "the request was cancelled", false, 0);
      break;
    }
    if (!stillCurrent()) {
      recordFailure(ordinal, "source-changed", "the saved source changed; the image was not acquired", false, 0);
      break;
    }
    const result = await downloadImage(urls[ordinal - 1]!, downloadOptionsOf(options, ordinal));
    if (!result.ok) {
      recordFailure(ordinal, result.code, result.reason, result.retryable, result.attempts, result.status);
      if (result.code === "cancelled") break;
      if (result.code === "source-changed") break;
      continue;
    }
    if (!isActive(options.active)) {
      recordFailure(ordinal, "cancelled", "the request was cancelled", false, result.attempts);
      break;
    }
    if (!stillCurrent()) {
      recordFailure(ordinal, "source-changed", "the saved source changed; the image was not stored", false, result.attempts);
      break;
    }
    const target = currentSource() ?? source;
    try {
      await options.onImage(target, { bytes: result.bytes, mime: result.mime, ordinal });
    } catch (error) {
      recordFailure(ordinal, sanitizedStoreCode(error), "the host could not store the image", false, result.attempts);
      continue;
    }
    const sha256 = createHash("sha256").update(result.bytes).digest("hex");
    stored.push({ ordinal, mime: result.mime, byteLength: result.bytes.length, sha256 });
    images.push({ ordinal, status: "stored", attempts: result.attempts, mime: result.mime, byteLength: result.bytes.length });
  }

  images.sort((a, b) => a.ordinal - b.ordinal);
  failures.sort((a, b) => a.ordinal - b.ordinal);
  present.sort((a, b) => a - b);
  const skipped = Math.max(0, urls.length - limit);
  const loginOrdinals = failures.filter((item) => item.code === "login-required").map((item) => item.ordinal);
  const gapOrdinals = failures.map((item) => item.ordinal).filter((ordinal) => ordinal >= 1);
  const notes: string[] = [];
  if (failures.length) {
    const positionsText = [...new Set(gapOrdinals)].join(", ");
    notes.push(positionsText
      ? `${failures.length} source image${failures.length === 1 ? "" : "s"} could not be acquired; position${gapOrdinals.length === 1 ? "" : "s"} ${positionsText} remain${gapOrdinals.length === 1 ? "s" : ""} a gap.`
      : `${failures.length} source image request${failures.length === 1 ? "" : "s"} were invalid; nothing was acquired.`);
  }
  if (present.length) notes.push(`${present.length} source image${present.length === 1 ? "" : "s"} were already stored.`);
  if (skipped) notes.push(`${skipped} source image${skipped === 1 ? "" : "s"} fell outside the first ${limit}.`);
  return {
    sourceId: source.id,
    sourceVersion: version,
    images,
    stored,
    present,
    requested: [...requested],
    failures,
    skipped,
    cancelled,
    loginRequired: loginOrdinals.length > 0,
    loginOrdinals,
    note: notes.length ? notes.join(" ") : null,
  };
}

/**
 * Acquire every eligible source image in order, handing each successful original to `onImage`
 * before the caller does any recognition. A failed position remains a gap; later images are never
 * renumbered into it.
 */
export async function acquireSourceImages(source: MediaSource, options: SourceAcquireOptions): Promise<SourceImageAcquisition> {
  if (!source || typeof source.id !== "string" || !source.id) throw new TypeError("a saved source is required");
  if (typeof options.onImage !== "function") throw new TypeError("an image hook is required");
  const urls = sourceImageUrls(source);
  const limit = Math.max(0, Math.min(options.limit ?? MEDIA_IMAGE_LIMIT, MEDIA_IMAGE_LIMIT));
  return runSourceImages(source, urls, range(Math.min(urls.length, limit)), options);
}

/**
 * Refill images of an already saved source without reading or re-saving the article.
 *
 * Positions already present are reported and skipped; only the requested gaps are downloaded. This
 * is the path a `retry-images` request uses: it needs the source row and its persisted image
 * addresses, not the page reader or a second favourite. A recognition failure needs no refill at
 * all because the original was stored by `onImage` when it was acquired; the host reads it by
 * ordinal through its own storage.
 */
export async function refillSourceImages(source: MediaSource, options: SourceRefillOptions): Promise<SourceImageAcquisition> {
  if (!source || typeof source.id !== "string" || !source.id) throw new TypeError("a saved source is required");
  if (typeof options.onImage !== "function") throw new TypeError("an image hook is required");
  const urls = sourceImageUrls(source);
  const limit = Math.max(0, Math.min(options.limit ?? MEDIA_IMAGE_LIMIT, MEDIA_IMAGE_LIMIT));
  const requested = options.ordinals?.length
    ? [...new Set(options.ordinals)].sort((a, b) => a - b)
    : range(Math.min(urls.length, limit));
  return runSourceImages(source, urls, requested, options, true);
}

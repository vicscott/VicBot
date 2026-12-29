import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ATTACHMENT_DIR } from "../config";
import { blobPath, MEDIA_IMAGE_TABLE } from "../attachments";
import { db } from "../store";
import { projectForTask } from "../wake/memory";
import type { Attachment, SavedSource, StoredAttachment, Task, ThreadRow } from "../types";

/**
 * Temporary image references for replies.
 *
 * Bytes live in one of two places: a WeChat image that is already an attachment is referenced by its
 * row and read from the attachment blob; a host-downloaded article image is staged under
 * `attachments/media`. Media metadata lives in the existing SQLite database, never a second database.
 * Neither the media sweep nor a partial acquisition deletes an attachment row or a message.
 *
 * The host resolves both the saved source and the target task before calling in. This module checks
 * that resolution again: an external channel may only use a conversation bound to the same device
 * and parallel key, and a source may only be read inside its project. A gap is returned as a missing
 * ordinal; it is never filled from another image or another message.
 */

export type MediaScope = "full" | "standard" | "notify";

export interface MediaAccess {
  actor: { device: string; scope: MediaScope };
  parallel?: string;
  /** A host-resolved task id. A semantic draft or unknown id is refused. */
  taskId: string;
}

/**
 * The host's single derivation of media access from a durable task. A notify conversation is
 * read-only and has no media access. Every other scope uses the device and lane recorded when the
 * message entered, never a model-supplied value.
 */
export function mediaAccessForTask(task: Task | null | undefined): MediaAccess | null {
  if (!task) return null;
  const raw = task.meta.actorScope;
  const scope: MediaScope = raw === "full" ? "full" : raw === "notify" ? "notify" : "standard";
  if (scope === "notify") return null;
  const device = (task.meta.actorDevice ?? "").trim() || "local";
  const parallel = (task.meta.parallel ?? "").trim();
  return { actor: { device, scope }, ...(parallel ? { parallel } : {}), taskId: task.id };
}

/** One image in source order. Ordinals start at 1 and gaps are preserved. */
export interface MediaImage {
  bytes: Uint8Array;
  mime: string;
  ordinal: number;
}

export interface MediaRecord {
  ordinal: number;
  mime: string;
  sha256: string;
  byteLength: number;
  sourceId: string | null;
  sourceVersion: string | null;
  messageId: number | null;
  taskId: string;
  rootId: string | null;
  attachmentId: string | null;
  device: string;
  createdAt: number;
  expiresAt: number | null;
  withdrawn: boolean;
}

export interface MediaRead extends MediaRecord {
  bytes: Uint8Array;
}

export interface MediaSweep {
  /** Media rows removed because their message disappeared, their source TTL lapsed or the source changed. */
  removed: number;
  messages: number;
  /** Rows removed because the person withdrew the message's images. The denial tombstone of the
   * message is kept, so an expiry sweep cannot expose the original attachment again. */
  withdrawn: number;
  /** Message rows whose original attachment was removed; their bytes belong to the attachment store. */
  detached: number;
  expired: number;
  /** Source references whose saved source was deleted or replaced. */
  stale: number;
  /** Media-owned staged blobs removed because no row names their hash. */
  blobs: number;
  bytes: number;
  /** Partial-write files removed. */
  temp: number;
}

export interface SourceImageGap {
  ordinal: number;
  reason: string;
}

export interface SourceImageAcquisition {
  sourceId: string;
  sourceVersion: string;
  /** Ordinals actually stored. A failed image leaves its ordinal absent rather than renumbering. */
  stored: Array<{ ordinal: number; mime: string; sha256: string }>;
  gaps: SourceImageGap[];
  /** Valid image URLs beyond the per-acquisition bound. */
  skipped: number;
  note: string | null;
}

export type SourceImageLoader = (
  source: SavedSource,
  image: { ordinal: number; url: string },
) => MediaImage | null | Promise<MediaImage | null>;

export class MediaError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const MEDIA = {
  /** A saved source is a temporary reference; a message image is governed by the fixed window below. */
  ttlMs: 48 * 60 * 60 * 1000,
  maxItems: 2000,
  /** Staged article-image bytes. Attachment-backed references are charged to the attachment store. */
  maxBytes: 64 * 1024 * 1024,
  maxImageBytes: 12 * 1024 * 1024,
  maxImagesPerSource: 10,
  maxImagesPerMessage: 10,
  maxSourceUrls: 100,
};

/**
 * A person's image is readable for at most 48 hours from the original message, never from the time
 * a reference happened to be stored. The deadline is therefore fixed by `thread.ts` and cannot be
 * refreshed by storing the same ordinal again. After it passes, a media row, a sweep and the
 * original attachment all stop being usable through the media API; the person's attachment itself
 * remains an independent file with its own lifetime.
 */
export const MESSAGE_MEDIA_TTL_MS = 48 * 60 * 60 * 1000;

export function messageMediaDeadline(messageTs: number): number {
  return (Number.isFinite(messageTs) ? messageTs : Date.now()) + MESSAGE_MEDIA_TTL_MS;
}

type ImageMime = "image/jpeg" | "image/png" | "image/webp";
type SqlRow = Record<string, unknown>;

const IMAGE_MIMES = new Set<ImageMime>(["image/jpeg", "image/png", "image/webp"]);
const EXTERNAL_DEVICE = /^(?:telegram|wechat|wecom-kf|feishu|mail|x):/;
const MEDIA_WITHDRAWAL_TABLE = "media_image_withdrawal";
const ensuredStores = new WeakSet<object>();

function ensureStore() {
  const store = db();
  if (!ensuredStores.has(store)) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS ${MEDIA_IMAGE_TABLE} (
        key TEXT PRIMARY KEY,
        source_id TEXT,
        source_version TEXT,
        message_id INTEGER,
        task_id TEXT NOT NULL,
        root_id TEXT,
        ordinal INTEGER NOT NULL,
        mime TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        attachment_id TEXT,
        device TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        withdrawn_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS media_image_source ON ${MEDIA_IMAGE_TABLE}(source_id, source_version, ordinal);
      CREATE INDEX IF NOT EXISTS media_image_message ON ${MEDIA_IMAGE_TABLE}(message_id, ordinal);
      CREATE INDEX IF NOT EXISTS media_image_sha ON ${MEDIA_IMAGE_TABLE}(sha256);
      CREATE INDEX IF NOT EXISTS media_image_expiry ON ${MEDIA_IMAGE_TABLE}(expires_at) WHERE expires_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS ${MEDIA_WITHDRAWAL_TABLE} (
        message_id INTEGER PRIMARY KEY,
        withdrawn_at INTEGER NOT NULL
      );
    `);
    ensuredStores.add(store);
  }
  return store;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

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
 * A source's image identity. `updatedAt`, the body artifact path, page evidence and understanding
 * are deliberately absent: supplementing the article body or writing a description of an image
 * changes those, not which images belong to it. The image list, article identity and original
 * metadata are present, so a different article, a replaced image list or a changed title produces a
 * new version and old references stop matching.
 */
export function sourceMediaVersion(source: SavedSource): string {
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

function mediaRoot(): string {
  return join(ATTACHMENT_DIR, "media");
}

function mediaObjectsDir(): string {
  return join(mediaRoot(), "objects");
}

/** The content-addressed path for a host-downloaded image. Never inside the attachment object tree. */
export function mediaBlobPath(hash: string): string {
  return join(mediaObjectsDir(), hash.slice(0, 2), hash.slice(2, 4), hash);
}

function writeMediaBlob(hash: string, bytes: Uint8Array): void {
  const path = mediaBlobPath(hash);
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.tmp-${hash}-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, bytes);
  renameSync(tmp, path);
}

async function readBytes(path: string, expectedLength: number, expectedSha: string): Promise<Uint8Array> {
  try {
    const bytes = await Bun.file(path).bytes();
    if (bytes.length !== expectedLength || sha256(bytes) !== expectedSha) {
      throw new MediaError(409, "the stored image changed");
    }
    return bytes;
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError(410, "the stored image is no longer available");
  }
}

async function readHead(path: string): Promise<Uint8Array | null> {
  if (!existsSync(path)) return null;
  try {
    return new Uint8Array(await Bun.file(path).slice(0, 16).arrayBuffer());
  } catch {
    return null;
  }
}

function normalizeImageMime(mime: string): ImageMime {
  const clean = (typeof mime === "string" ? mime : "").split(";")[0]!.trim().toLowerCase();
  const normalized = clean === "image/jpg" ? "image/jpeg" : clean;
  if (!IMAGE_MIMES.has(normalized as ImageMime)) {
    throw new MediaError(415, "only JPEG, PNG or WebP images are supported");
  }
  return normalized as ImageMime;
}

function sniffImageMime(bytes: Uint8Array): ImageMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 137 &&
    bytes[1] === 80 &&
    bytes[2] === 78 &&
    bytes[3] === 71 &&
    bytes[4] === 13 &&
    bytes[5] === 10 &&
    bytes[6] === 26 &&
    bytes[7] === 10
  ) {
    return "image/png";
  }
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
  ) {
    return "image/webp";
  }
  return null;
}

function ordinalOf(value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new MediaError(400, `image ordinal must be a whole number from 1 to ${max}`);
  }
  return value;
}

function validateImage(image: MediaImage, maxOrdinal: number): { ordinal: number; mime: ImageMime; sha: string; bytes: Uint8Array } {
  if (!image || typeof image !== "object") throw new MediaError(400, "an image is required");
  const ordinal = ordinalOf(image.ordinal, maxOrdinal);
  const bytes = image.bytes;
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new MediaError(400, "the image is empty");
  if (bytes.length > MEDIA.maxImageBytes) {
    throw new MediaError(413, `images are limited to ${Math.floor(MEDIA.maxImageBytes / 1024 / 1024)} MiB`);
  }
  const mime = normalizeImageMime(image.mime);
  if (sniffImageMime(bytes) !== mime) {
    throw new MediaError(415, "the declared image type does not match its bytes");
  }
  return { ordinal, mime, sha: sha256(bytes), bytes };
}

function assertAccess(access: MediaAccess): Task {
  if (!access || typeof access !== "object" || !access.actor || typeof access.actor.device !== "string" || !access.actor.device.trim()) {
    throw new MediaError(400, "a media access with a device is required");
  }
  if (!access.taskId || typeof access.taskId !== "string") throw new MediaError(400, "a host-resolved task is required");
  if (access.actor.scope === "notify") throw new MediaError(403, "a notify device may not use images");
  if (access.actor.scope !== "full" && access.actor.scope !== "standard") throw new MediaError(400, "unknown media scope");
  const store = ensureStore();
  const task = store.task(access.taskId);
  if (!task) throw new MediaError(404, "the target task does not exist");
  if (task.status === "cancelled" || task.meta.mergedInto) throw new MediaError(409, "that conversation cannot use images");
  if (task.meta.kind === "semantic-intake") throw new MediaError(403, "a semantic draft is not a target");
  const external = EXTERNAL_DEVICE.test(access.actor.device);
  if (external) {
    if (task.meta.actorDevice !== access.actor.device) {
      throw new MediaError(403, "that conversation belongs to a different channel");
    }
    if (!access.parallel || task.meta.parallel !== access.parallel) {
      throw new MediaError(403, "that conversation is not bound to this channel");
    }
    return task;
  }
  if (access.actor.scope !== "full") {
    if (task.meta.actorDevice && task.meta.actorDevice !== access.actor.device) {
      throw new MediaError(403, "that conversation belongs to a different device");
    }
    if (task.meta.parallel && task.meta.parallel !== access.parallel) {
      throw new MediaError(403, "that conversation is bound to a different parallel key");
    }
  }
  return task;
}

function currentSource(source: SavedSource): { current: SavedSource; version: string } {
  if (!source || typeof source.id !== "string" || !source.id) throw new MediaError(400, "a saved source is required");
  const current = ensureStore().savedSource(source.id);
  if (!current) throw new MediaError(404, "the saved source no longer exists");
  const currentVersion = sourceMediaVersion(current);
  if (sourceMediaVersion(source) !== currentVersion) {
    throw new MediaError(409, "the saved source changed; resolve it again");
  }
  return { current, version: currentVersion };
}

/**
 * A source keeps the project, device and lane of the conversation that saved it. Reusing a library
 * row must not widen media access: a second conversation may read the article text, but the original
 * images stay with the channel identity that acquired them.
 */
function assertSourceOwnership(task: Task, source: SavedSource, access: MediaAccess): void {
  let provenance: Task | null = null;
  for (const id of [source.taskId, source.rootId]) {
    if (!id) continue;
    const row = ensureStore().task(id);
    if (row) {
      provenance = row;
      break;
    }
  }
  if (!provenance) return;
  if (projectForTask(provenance).id !== projectForTask(task).id) {
    throw new MediaError(403, "that source belongs to a different project");
  }
  const owner = (provenance.meta.actorDevice ?? "").trim();
  if (owner && owner !== access.actor.device) {
    throw new MediaError(403, "that source belongs to a different device");
  }
  const lane = (provenance.meta.parallel ?? "").trim();
  if (lane && lane !== (access.parallel ?? "").trim()) {
    throw new MediaError(403, "that source belongs to another channel lane");
  }
}

function assertDevice(device: string, access: MediaAccess): void {
  if (EXTERNAL_DEVICE.test(access.actor.device)) {
    if (device !== access.actor.device) throw new MediaError(403, "that image belongs to a different channel");
    return;
  }
  if (access.actor.scope !== "full" && device !== access.actor.device) {
    throw new MediaError(403, "that image belongs to a different device");
  }
}

function messageRow(row: ThreadRow, access: MediaAccess, task: Task): ThreadRow {
  if (!row || !Number.isInteger(row.id) || row.id <= 0) throw new MediaError(400, "a message row is required");
  return liveMessageRow(row.id, access, task);
}

function liveMessageRow(id: number, access: MediaAccess, task: Task): ThreadRow {
  const store = ensureStore();
  const live = store.threadRow(id);
  if (!live) throw new MediaError(404, "that message no longer exists");
  if (live.author !== "person" || live.kind !== "say") throw new MediaError(403, "only a person's message may carry images");
  if (live.delivery === "suppressed") throw new MediaError(403, "that message was not delivered");
  if (!live.taskId || live.taskId !== task.id) throw new MediaError(403, "that message belongs to another conversation");
  if (store.withdrawnBeforeDelivery([live]).size) throw new MediaError(403, "that message was withdrawn");
  return live;
}

function attachmentIdOf(input: Attachment | StoredAttachment | string): string {
  if (typeof input === "string") return input;
  return input && typeof input.id === "string" ? input.id : "";
}

interface LoadedAttachment {
  row: StoredAttachment;
  mime: ImageMime;
}

async function loadAttachment(
  input: Attachment | StoredAttachment | string,
  access: MediaAccess,
  maxOrdinal: number,
  ordinal: number,
): Promise<LoadedAttachment> {
  ordinalOf(ordinal, maxOrdinal);
  const id = attachmentIdOf(input);
  if (!id) throw new MediaError(400, "an attachment id is required");
  const row = ensureStore().storedAttachment(id);
  if (!row) throw new MediaError(404, "that attachment no longer exists");
  if (row.status === "pending") throw new MediaError(409, "that image is still uploading");
  if (row.status === "failed") throw new MediaError(409, "that image could not be stored");
  const mime = normalizeImageMime(row.mime);
  if (row.bytes <= 0 || row.bytes > MEDIA.maxImageBytes) {
    throw new MediaError(413, `images are limited to ${Math.floor(MEDIA.maxImageBytes / 1024 / 1024)} MiB`);
  }
  assertDevice(row.device, access);
  const head = await readHead(blobPath(row.sha256));
  if (!head) throw new MediaError(410, "that image's bytes are no longer available");
  if (sniffImageMime(head) !== mime) throw new MediaError(415, "that attachment is not the image type it claims");
  return { row, mime };
}

function assertSourceAttachment(row: StoredAttachment, task: Task): void {
  if (row.taskId !== null && row.taskId !== task.id) throw new MediaError(403, "that image belongs to another conversation");
  if (row.rootId !== null && row.rootId !== task.rootId) throw new MediaError(403, "that image belongs to another conversation");
}

function assertMessageAttachment(row: StoredAttachment, task: Task): void {
  if (row.taskId !== task.id || row.rootId !== task.rootId) {
    throw new MediaError(403, "that image belongs to another conversation");
  }
}

function sourceKey(sourceId: string, version: string, rootId: string, ordinal: number): string {
  return `src:${sourceId}:${version}:${rootId}:${ordinal}`;
}

function sourceRoot(task: Task): string {
  return task.rootId || task.id;
}

function messageKey(messageId: number, ordinal: number): string {
  return `msg:${messageId}:${ordinal}`;
}

/** The earlier of a row's own deadline and the original message's fixed deadline. */
function storedMessageExpiry(row: SqlRow, messageTs: number): number {
  const deadline = messageMediaDeadline(messageTs);
  const stored = typeof row.expires_at === "number" ? row.expires_at : null;
  return stored === null ? deadline : Math.min(stored, deadline);
}

function withdrawalAt(messageId: number): number | null {
  const row = ensureStore()
    .db.query(`SELECT withdrawn_at FROM ${MEDIA_WITHDRAWAL_TABLE} WHERE message_id = ?`)
    .get(messageId) as SqlRow | null;
  return row && typeof row.withdrawn_at === "number" ? row.withdrawn_at : null;
}

function recordMessageWithdrawal(messageId: number, at: number): void {
  ensureStore()
    .db.query(
      `INSERT INTO ${MEDIA_WITHDRAWAL_TABLE} (message_id, withdrawn_at) VALUES (?, ?)
       ON CONFLICT(message_id) DO UPDATE SET withdrawn_at = excluded.withdrawn_at`,
    )
    .run(messageId, at);
}

function assertMessageNotWithdrawn(messageId: number): void {
  if (withdrawalAt(messageId) !== null) throw new MediaError(403, "that message's images were withdrawn");
}

/** The durable denial a message-level withdrawal leaves behind for the read and recognition paths. */
export function messageImagesWithdrawn(messageId: number): boolean {
  return withdrawalAt(messageId) !== null;
}

/**
 * The media API is open only while the original message is inside its fixed window and no durable
 * withdrawal tombstone exists. Both checks are repeated after every awaited read, so a withdrawal
 * or removal that lands while bytes are being loaded cannot still return those bytes.
 */
function assertMessageRetention(live: ThreadRow): void {
  assertMessageNotWithdrawn(live.id);
  if (Date.now() >= messageMediaDeadline(live.ts)) {
    throw new MediaError(410, "that message's images are outside the 48-hour retention window");
  }
}

function toMediaRecord(row: SqlRow): MediaRecord {
  const sourceId = typeof row.source_id === "string" ? row.source_id : null;
  const sourceVersion = typeof row.source_version === "string" ? row.source_version : null;
  const messageId = typeof row.message_id === "number" ? row.message_id : null;
  const rootId = typeof row.root_id === "string" ? row.root_id : null;
  const attachmentId = typeof row.attachment_id === "string" ? row.attachment_id : null;
  const expiresAt = typeof row.expires_at === "number" ? row.expires_at : null;
  return {
    ordinal: Number(row.ordinal),
    mime: String(row.mime),
    sha256: String(row.sha256),
    byteLength: Number(row.bytes),
    sourceId,
    sourceVersion,
    messageId,
    taskId: String(row.task_id),
    rootId,
    attachmentId,
    device: String(row.device),
    createdAt: Number(row.created_at),
    expiresAt,
    withdrawn: row.withdrawn_at !== null,
  };
}

function mediaRowByKey(key: string): SqlRow | null {
  return (ensureStore().db.query(`SELECT * FROM ${MEDIA_IMAGE_TABLE} WHERE key = ?`).get(key) as SqlRow | null) ?? null;
}

function attachmentForSha(hash: string, size: number): string | null {
  const row = ensureStore().db
    .query("SELECT id, bytes, status FROM attachments WHERE sha256 = ? ORDER BY seq LIMIT 1")
    .get(hash) as SqlRow | null;
  if (!row) return null;
  const status = String(row.status ?? "");
  if (status === "pending" || status === "failed") return null;
  if (Number(row.bytes) !== size) return null;
  return existsSync(blobPath(hash)) ? String(row.id) : null;
}

function assertCapacity(addedBytes: number): void {
  const store = ensureStore();
  const count = Number((store.db.query(`SELECT COUNT(*) AS n FROM ${MEDIA_IMAGE_TABLE}`).get() as SqlRow).n);
  if (count >= MEDIA.maxItems) throw new MediaError(409, "the media store is full");
  if (addedBytes <= 0) return;
  const used = Number(
    (
      store.db
        .query(
          `SELECT COALESCE(SUM(bytes), 0) AS n FROM (SELECT sha256, MAX(bytes) AS bytes FROM ${MEDIA_IMAGE_TABLE} WHERE attachment_id IS NULL GROUP BY sha256)`,
        )
        .get() as SqlRow
    ).n,
  );
  if (used + addedBytes > MEDIA.maxBytes) throw new MediaError(409, "the media store is full");
}

function insertMedia(input: {
  key: string;
  sourceId: string | null;
  sourceVersion: string | null;
  messageId: number | null;
  taskId: string;
  rootId: string | null;
  ordinal: number;
  mime: string;
  sha256: string;
  byteLength: number;
  attachmentId: string | null;
  device: string;
  createdAt: number;
  expiresAt: number | null;
}): MediaRecord {
  if (input.messageId !== null) {
    // A withdrawal or the fixed window may have landed while the caller awaited attachment bytes.
    assertMessageNotWithdrawn(input.messageId);
    const live = ensureStore().threadRow(input.messageId);
    if (!live) throw new MediaError(404, "that message no longer exists");
    if (Date.now() >= messageMediaDeadline(live.ts)) {
      throw new MediaError(410, "that message's images are outside the 48-hour retention window");
    }
  }
  ensureStore()
    .db.query(
      `INSERT OR IGNORE INTO ${MEDIA_IMAGE_TABLE} (key, source_id, source_version, message_id, task_id, root_id, ordinal, mime, sha256, bytes, attachment_id, device, created_at, expires_at, withdrawn_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(
      input.key,
      input.sourceId,
      input.sourceVersion,
      input.messageId,
      input.taskId,
      input.rootId,
      input.ordinal,
      input.mime,
      input.sha256,
      input.byteLength,
      input.attachmentId,
      input.device,
      input.createdAt,
      input.expiresAt,
    );
  const row = mediaRowByKey(input.key);
  if (!row) throw new MediaError(500, "the media record could not be read back");
  if (String(row.sha256) !== input.sha256 || String(row.mime) !== input.mime) {
    throw new MediaError(409, "another image already occupies this ordinal");
  }
  return toMediaRecord(row);
}

/**
 * Store one host-downloaded source image. A blob that already exists as an attachment is reused by
 * hash instead of copied; otherwise the bytes are staged under `attachments/media`.
 */
export async function storeSourceImage(access: MediaAccess, source: SavedSource, image: MediaImage): Promise<MediaRecord> {
  const task = assertAccess(access);
  const { current, version } = currentSource(source);
  assertSourceOwnership(task, current, access);
  const checked = validateImage(image, MEDIA.maxImagesPerSource);
  sweepMedia();
  const key = sourceKey(current.id, version, sourceRoot(task), checked.ordinal);
  const now = Date.now();
  const expiresAt = now + MEDIA.ttlMs;
  const existing = mediaRowByKey(key);
  if (existing) {
    if (String(existing.sha256) !== checked.sha || String(existing.mime) !== checked.mime) {
      throw new MediaError(409, "another image already occupies this source ordinal");
    }
    if (existing.withdrawn_at !== null) throw new MediaError(403, "that image was withdrawn");
    ensureStore().db.query(`UPDATE ${MEDIA_IMAGE_TABLE} SET expires_at = ? WHERE key = ?`).run(expiresAt, key);
    const row = mediaRowByKey(key);
    return toMediaRecord(row ?? existing);
  }
  const attachmentId = attachmentForSha(checked.sha, checked.bytes.length);
  const stagedAlready = !attachmentId && existsSync(mediaBlobPath(checked.sha));
  assertCapacity(stagedAlready || attachmentId ? 0 : checked.bytes.length);
  if (!attachmentId && !stagedAlready) writeMediaBlob(checked.sha, checked.bytes);
  return insertMedia({
    key,
    sourceId: current.id,
    sourceVersion: version,
    messageId: null,
    taskId: task.id,
    rootId: task.rootId,
    ordinal: checked.ordinal,
    mime: checked.mime,
    sha256: checked.sha,
    byteLength: checked.bytes.length,
    attachmentId,
    device: access.actor.device,
    createdAt: now,
    expiresAt,
  });
}

/** Reference an existing attachment row without copying its bytes or touching its ownership. */
export async function storeSourceAttachment(
  access: MediaAccess,
  source: SavedSource,
  attachment: Attachment | StoredAttachment | string,
  ordinal: number,
): Promise<MediaRecord> {
  const task = assertAccess(access);
  const { current, version } = currentSource(source);
  assertSourceOwnership(task, current, access);
  const loaded = await loadAttachment(attachment, access, MEDIA.maxImagesPerSource, ordinal);
  assertSourceAttachment(loaded.row, task);
  sweepMedia();
  const key = sourceKey(current.id, version, sourceRoot(task), ordinal);
  const now = Date.now();
  const expiresAt = now + MEDIA.ttlMs;
  const existing = mediaRowByKey(key);
  if (existing) {
    if (String(existing.sha256) !== loaded.row.sha256 || String(existing.mime) !== loaded.mime) {
      throw new MediaError(409, "another image already occupies this source ordinal");
    }
    if (existing.withdrawn_at !== null) throw new MediaError(403, "that image was withdrawn");
    ensureStore().db.query(`UPDATE ${MEDIA_IMAGE_TABLE} SET expires_at = ? WHERE key = ?`).run(expiresAt, key);
    return toMediaRecord(mediaRowByKey(key) ?? existing);
  }
  assertCapacity(0);
  return insertMedia({
    key,
    sourceId: current.id,
    sourceVersion: version,
    messageId: null,
    taskId: task.id,
    rootId: task.rootId,
    ordinal,
    mime: loaded.mime,
    sha256: loaded.row.sha256,
    byteLength: loaded.row.bytes,
    attachmentId: loaded.row.id,
    device: access.actor.device,
    createdAt: now,
    expiresAt,
  });
}

/** Store bytes for one message image; the message row remains the authorization binding. */
export async function storeMessageImage(access: MediaAccess, row: ThreadRow, image: MediaImage): Promise<MediaRecord> {
  const task = assertAccess(access);
  const live = messageRow(row, access, task);
  const checked = validateImage(image, MEDIA.maxImagesPerMessage);
  assertMessageRetention(live);
  sweepMedia();
  const key = messageKey(live.id, checked.ordinal);
  const now = Date.now();
  const deadline = messageMediaDeadline(live.ts);
  if (now >= deadline) throw new MediaError(410, "that message's images are outside the 48-hour retention window");
  const existing = mediaRowByKey(key);
  if (existing) {
    if (String(existing.sha256) !== checked.sha || String(existing.mime) !== checked.mime) {
      throw new MediaError(409, "another image already occupies this message ordinal");
    }
    if (existing.withdrawn_at !== null) throw new MediaError(403, "that image was withdrawn");
    if (storedMessageExpiry(existing, live.ts) <= now) throw new MediaError(410, "that image reference expired");
    return clampMessageExpiry(existing, live.ts);
  }
  const attachmentId = attachmentForSha(checked.sha, checked.bytes.length);
  const stagedAlready = !attachmentId && existsSync(mediaBlobPath(checked.sha));
  assertCapacity(stagedAlready || attachmentId ? 0 : checked.bytes.length);
  if (!attachmentId && !stagedAlready) writeMediaBlob(checked.sha, checked.bytes);
  return insertMedia({
    key,
    sourceId: null,
    sourceVersion: null,
    messageId: live.id,
    taskId: task.id,
    rootId: task.rootId,
    ordinal: checked.ordinal,
    mime: checked.mime,
    sha256: checked.sha,
    byteLength: checked.bytes.length,
    attachmentId,
    device: access.actor.device,
    createdAt: now,
    expiresAt: deadline,
  });
}

/** Reference the original WeChat attachment a message already carries. No second copy is written. */
export async function storeMessageAttachment(
  access: MediaAccess,
  row: ThreadRow,
  attachment: Attachment | StoredAttachment | string,
  ordinal: number,
): Promise<MediaRecord> {
  let task = assertAccess(access);
  let live = messageRow(row, access, task);
  assertMessageRetention(live);
  const loaded = await loadAttachment(attachment, access, MEDIA.maxImagesPerMessage, ordinal);
  // Loading bytes is asynchronous. Re-read the message and task before deciding that a row may
  // still be written: a withdrawal, cancellation or deletion during the read wins.
  task = assertAccess(access);
  live = messageRow(row, access, task);
  assertMessageRetention(live);
  const named = (live.attachments ?? []).find((ref) => ref.id === loaded.row.id && ref.mime.startsWith("image/"));
  if (!named) throw new MediaError(403, "that image is not part of this message");
  if (normalizeImageMime(named.mime) !== loaded.mime) {
    throw new MediaError(409, "that attachment does not match the message's image type");
  }
  assertMessageAttachment(loaded.row, task);
  sweepMedia();
  const key = messageKey(live.id, ordinal);
  const now = Date.now();
  const deadline = messageMediaDeadline(live.ts);
  if (now >= deadline) throw new MediaError(410, "that message's images are outside the 48-hour retention window");
  const existing = mediaRowByKey(key);
  if (existing) {
    if (String(existing.sha256) !== loaded.row.sha256 || String(existing.mime) !== loaded.mime) {
      throw new MediaError(409, "another image already occupies this message ordinal");
    }
    if (existing.withdrawn_at !== null) throw new MediaError(403, "that image was withdrawn");
    if (storedMessageExpiry(existing, live.ts) <= now) throw new MediaError(410, "that image reference expired");
    return clampMessageExpiry(existing, live.ts);
  }
  assertCapacity(0);
  return insertMedia({
    key,
    sourceId: null,
    sourceVersion: null,
    messageId: live.id,
    taskId: task.id,
    rootId: task.rootId,
    ordinal,
    mime: loaded.mime,
    sha256: loaded.row.sha256,
    byteLength: loaded.row.bytes,
    attachmentId: loaded.row.id,
    device: access.actor.device,
    createdAt: now,
    expiresAt: deadline,
  });
}

/** A legacy row may carry `now + ttl` from before the deadline was anchored to the message. */
function clampMessageExpiry(row: SqlRow, messageTs: number): MediaRecord {
  const deadline = messageMediaDeadline(messageTs);
  const stored = typeof row.expires_at === "number" ? row.expires_at : null;
  if (stored === null || stored > deadline) {
    ensureStore().db.query(`UPDATE ${MEDIA_IMAGE_TABLE} SET expires_at = ? WHERE key = ?`).run(deadline, String(row.key));
    const current = mediaRowByKey(String(row.key));
    if (current) return toMediaRecord(current);
  }
  return toMediaRecord(row);
}

async function readMediaRow(row: SqlRow): Promise<MediaRead> {
  const record = toMediaRecord(row);
  const id = record.attachmentId;
  if (id) {
    const current = ensureStore().storedAttachment(id);
    if (current && (current.sha256 !== record.sha256 || current.bytes !== record.byteLength || normalizeImageMime(current.mime) !== record.mime)) {
      throw new MediaError(409, "the stored image changed");
    }
    const bytes = await readBytes(blobPath(record.sha256), record.byteLength, record.sha256);
    return { ...record, bytes };
  }
  const bytes = await readBytes(mediaBlobPath(record.sha256), record.byteLength, record.sha256);
  return { ...record, bytes };
}

/**
 * Read one source image by its ordinal. Authorization, source existence, version, project and the
 * acquiring conversation are checked before the row is read; a missing ordinal is a gap and returns
 * null. An expired row is a refused read (410), not a silent gap.
 */
export async function readSourceImage(access: MediaAccess, source: SavedSource, ordinal: number): Promise<MediaRead | null> {
  const task = assertAccess(access);
  const { current, version } = currentSource(source);
  assertSourceOwnership(task, current, access);
  ordinalOf(ordinal, MEDIA.maxImagesPerSource);
  const row = mediaRowByKey(sourceKey(current.id, version, sourceRoot(task), ordinal));
  if (!row) {
    const elsewhere = ensureStore().db
      .query(`SELECT 1 AS found FROM ${MEDIA_IMAGE_TABLE} WHERE source_id = ? AND source_version = ? AND ordinal = ? LIMIT 1`)
      .get(current.id, version, ordinal) as SqlRow | null;
    if (elsewhere) throw new MediaError(403, "that source image belongs to another conversation");
    return null;
  }
  if (row.withdrawn_at !== null) throw new MediaError(403, "that image was withdrawn");
  const expiresAt = typeof row.expires_at === "number" ? row.expires_at : null;
  if (expiresAt !== null && expiresAt <= Date.now()) throw new MediaError(410, "that image reference expired");
  assertDevice(String(row.device), access);
  const read = await readMediaRow(row);
  return verifySourceRead(access, current.id, version, sourceRoot(task), ordinal, read);
}

/** Re-check source identity, authorization and the row after the awaited byte read. */
function verifySourceRead(
  access: MediaAccess,
  sourceId: string,
  version: string,
  rootId: string,
  ordinal: number,
  read: MediaRead,
): MediaRead {
  const task = assertAccess(access);
  const current = ensureStore().savedSource(sourceId);
  if (!current) throw new MediaError(404, "the saved source no longer exists");
  if (sourceMediaVersion(current) !== version) throw new MediaError(409, "the saved source changed; resolve it again");
  assertSourceOwnership(task, current, access);
  const row = mediaRowByKey(sourceKey(sourceId, version, rootId, ordinal));
  if (!row) throw new MediaError(410, "that image reference is no longer available");
  if (row.withdrawn_at !== null) throw new MediaError(403, "that image was withdrawn");
  const expiresAt = typeof row.expires_at === "number" ? row.expires_at : null;
  if (expiresAt !== null && expiresAt <= Date.now()) throw new MediaError(410, "that image reference expired");
  assertDevice(String(row.device), access);
  if (String(row.sha256) !== read.sha256 || Number(row.bytes) !== read.byteLength || String(row.mime) !== read.mime) {
    throw new MediaError(409, "the stored image changed");
  }
  if (read.attachmentId) {
    const currentAttachment = ensureStore().storedAttachment(read.attachmentId);
    if (currentAttachment && (currentAttachment.sha256 !== read.sha256 || currentAttachment.bytes !== read.byteLength)) {
      throw new MediaError(409, "the stored image changed");
    }
  }
  return read;
}

/**
 * Read one image of a person's message. A stored media row wins; otherwise the message's own image
 * attachments are the direct WeChat path, in their original order. A withdrawn, suppressed or
 * foreign message is refused, and a missing ordinal is a gap.
 */
export async function readMessageImage(access: MediaAccess, row: ThreadRow, ordinal: number): Promise<MediaRead | null> {
  const task = assertAccess(access);
  const live = messageRow(row, access, task);
  ordinalOf(ordinal, MEDIA.maxImagesPerMessage);
  assertMessageRetention(live);
  const stored = mediaRowByKey(messageKey(live.id, ordinal));
  if (stored) {
    const state = storedMessageState(stored, live, access, task);
    if (state.attachmentId && !state.current) return null;
    const read = await readMediaRow(stored);
    return verifyStoredMessageRead(access, live.id, ordinal, String(stored.key), read);
  }
  const current = directMessageAttachment(live, ordinal, access, task);
  if (!current) return null;
  const mime = normalizeImageMime(current.mime);
  const bytes = await readBytes(blobPath(current.sha256), current.bytes, current.sha256);
  const expected: MediaRead = {
    ordinal,
    mime,
    sha256: current.sha256,
    byteLength: current.bytes,
    sourceId: null,
    sourceVersion: null,
    messageId: live.id,
    taskId: task.id,
    rootId: task.rootId,
    attachmentId: current.id,
    device: current.device,
    createdAt: live.ts,
    expiresAt: messageMediaDeadline(live.ts),
    withdrawn: false,
    bytes,
  };
  return verifyDirectMessageRead(access, live.id, ordinal, expected);
}

/** Validate a stored message row without reading bytes, including its original attachment. */
function storedMessageState(
  row: SqlRow,
  live: ThreadRow,
  access: MediaAccess,
  task: Task,
): { attachmentId: string | null; current: StoredAttachment | null } {
  if (row.withdrawn_at !== null) throw new MediaError(403, "that image was withdrawn");
  if (storedMessageExpiry(row, live.ts) <= Date.now()) throw new MediaError(410, "that image reference expired");
  assertDevice(String(row.device), access);
  const attachmentId = typeof row.attachment_id === "string" && row.attachment_id ? row.attachment_id : null;
  if (!attachmentId) return { attachmentId: null, current: null };
  if (!(live.attachments ?? []).some((ref) => ref.id === attachmentId)) {
    throw new MediaError(409, "that image is no longer part of this message");
  }
  const current = ensureStore().storedAttachment(attachmentId);
  if (!current) return { attachmentId, current: null };
  if (current.status === "pending") throw new MediaError(409, "that image is still uploading");
  if (current.status === "failed") throw new MediaError(409, "that image could not be stored");
  assertDevice(current.device, access);
  assertMessageAttachment(current, task);
  if (
    current.sha256 !== String(row.sha256) ||
    current.bytes !== Number(row.bytes) ||
    normalizeImageMime(current.mime) !== String(row.mime)
  ) {
    throw new MediaError(409, "the stored image changed");
  }
  return { attachmentId, current };
}

/** The message's own live attachment at this ordinal, or null when that position is a gap. */
function directMessageAttachment(live: ThreadRow, ordinal: number, access: MediaAccess, task: Task): StoredAttachment | null {
  const images = (live.attachments ?? []).filter((ref) => ref.mime.startsWith("image/"));
  const ref = images[ordinal - 1];
  if (!ref) return null;
  const current = ensureStore().storedAttachment(ref.id);
  if (!current) return null;
  if (current.status === "pending") throw new MediaError(409, "that image is still uploading");
  if (current.status === "failed") throw new MediaError(409, "that image could not be stored");
  if (current.bytes <= 0 || current.bytes > MEDIA.maxImageBytes) {
    throw new MediaError(413, `images are limited to ${Math.floor(MEDIA.maxImageBytes / 1024 / 1024)} MiB`);
  }
  normalizeImageMime(current.mime);
  assertDevice(current.device, access);
  assertMessageAttachment(current, task);
  return current;
}

/** Re-check a stored message reference after the awaited byte read. */
function verifyStoredMessageRead(
  access: MediaAccess,
  messageId: number,
  ordinal: number,
  key: string,
  read: MediaRead,
): MediaRead | null {
  const task = assertAccess(access);
  const live = liveMessageRow(messageId, access, task);
  assertMessageRetention(live);
  const row = mediaRowByKey(key);
  if (!row) {
    // A removed attachment is a closed position, not a stale reference: the message snapshot still
    // names it, but neither the row nor the bytes may be re-read. A different disappearance (an
    // expiry sweep, for example) is refused explicitly.
    if (read.attachmentId && !ensureStore().storedAttachment(read.attachmentId)) return null;
    throw new MediaError(410, "that image reference is no longer available");
  }
  const state = storedMessageState(row, live, access, task);
  if (state.attachmentId && !state.current) return null;
  if (
    String(row.sha256) !== read.sha256 ||
    Number(row.bytes) !== read.byteLength ||
    String(row.mime) !== read.mime ||
    read.messageId !== live.id ||
    read.ordinal !== ordinal
  ) {
    throw new MediaError(409, "the stored image changed");
  }
  return { ...read, expiresAt: storedMessageExpiry(row, live.ts), taskId: task.id, rootId: task.rootId };
}

/** Re-check the direct original-attachment path after the awaited byte read. */
function verifyDirectMessageRead(access: MediaAccess, messageId: number, ordinal: number, read: MediaRead): MediaRead | null {
  const task = assertAccess(access);
  const live = liveMessageRow(messageId, access, task);
  assertMessageRetention(live);
  const current = directMessageAttachment(live, ordinal, access, task);
  if (!current) return null;
  const mime = normalizeImageMime(current.mime);
  if (
    current.id !== read.attachmentId ||
    current.sha256 !== read.sha256 ||
    current.bytes !== read.byteLength ||
    mime !== read.mime
  ) {
    throw new MediaError(409, "the stored image changed");
  }
  return {
    ...read,
    mime,
    sha256: current.sha256,
    byteLength: current.bytes,
    attachmentId: current.id,
    device: current.device,
    taskId: task.id,
    rootId: task.rootId,
    createdAt: live.ts,
    expiresAt: messageMediaDeadline(live.ts),
  };
}

/** Withdraw every image reference for one message. Never deletes the message or its attachments. */
export function withdrawMessageImages(access: MediaAccess, row: ThreadRow): number {
  const task = assertAccess(access);
  const live = messageRow(row, access, task);
  const store = ensureStore();
  const rows = store.db
    .query(`SELECT key, withdrawn_at FROM ${MEDIA_IMAGE_TABLE} WHERE message_id = ?`)
    .all(live.id) as SqlRow[];
  if (!rows.length) return 0;
  // The rows are only an index; the denial itself must outlive an expiry sweep. Keep a small
  // message-level tombstone and release this message's staged bytes immediately. Attachment-backed
  // rows never owned a second copy, so a person's file is untouched.
  recordMessageWithdrawal(live.id, Date.now());
  const changed = rows.filter((entry) => entry.withdrawn_at === null).length;
  store.db.query(`DELETE FROM ${MEDIA_IMAGE_TABLE} WHERE message_id = ?`).run(live.id);
  sweepMediaObjects();
  return changed;
}

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function listFiles(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Remove expired or stale source references, references whose message no longer exists or whose
 * attachment was removed, old withdrawal rows (after transferring their denial to the tombstone
 * table), media-owned staged blobs no row names, and partial writes. Attachment rows and attachment
 * blobs are never touched here; the attachment sweep consults this table before removing a shared
 * blob.
 */
export function sweepMedia(now = Date.now()): MediaSweep {
  const store = ensureStore();
  const messages = store.db
    .query(`DELETE FROM ${MEDIA_IMAGE_TABLE} WHERE message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM thread WHERE thread.id = ${MEDIA_IMAGE_TABLE}.message_id)`)
    .run().changes;
  store.db
    .query(`DELETE FROM ${MEDIA_WITHDRAWAL_TABLE} WHERE NOT EXISTS (SELECT 1 FROM thread WHERE thread.id = ${MEDIA_WITHDRAWAL_TABLE}.message_id)`)
    .run();
  // A row withdrawn by an older build has no tombstone yet. Transfer the denial before deleting the
  // row; otherwise the direct attachment path would expose the image again after the sweep.
  const withdrawnMessages = store.db
    .query(`SELECT DISTINCT message_id FROM ${MEDIA_IMAGE_TABLE} WHERE withdrawn_at IS NOT NULL AND message_id IS NOT NULL`)
    .all() as SqlRow[];
  for (const row of withdrawnMessages) recordMessageWithdrawal(Number(row.message_id), now);
  const withdrawn = store.db
    .query(`DELETE FROM ${MEDIA_IMAGE_TABLE} WHERE withdrawn_at IS NOT NULL`)
    .run().changes;
  // A message image backed by an attachment row becomes unusable when that row is removed. Its
  // bytes belong to the attachment store, which independently decides whether any row shares them.
  const detached = store.db
    .query(
      `DELETE FROM ${MEDIA_IMAGE_TABLE}
       WHERE message_id IS NOT NULL AND attachment_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM attachments WHERE attachments.id = ${MEDIA_IMAGE_TABLE}.attachment_id)`,
    )
    .run().changes;
  let expired = store.db
    .query(`DELETE FROM ${MEDIA_IMAGE_TABLE} WHERE expires_at IS NOT NULL AND expires_at <= ?`)
    .run(now).changes;
  // A legacy message row may have `expires_at` NULL or a later `now + ttl`; the fixed message
  // deadline still closes it. Without this pass those rows would keep charging capacity and keep a
  // staged blob alive after the direct path had already refused the image.
  const anchoredKeys: string[] = [];
  const anchoredRows = store.db
    .query(`SELECT key, message_id, expires_at FROM ${MEDIA_IMAGE_TABLE} WHERE message_id IS NOT NULL`)
    .all() as SqlRow[];
  for (const row of anchoredRows) {
    const live = store.threadRow(Number(row.message_id));
    if (!live) continue;
    if (now >= storedMessageExpiry(row, live.ts)) anchoredKeys.push(String(row.key));
  }
  let anchored = 0;
  for (let at = 0; at < anchoredKeys.length; at += 500) {
    const batch = anchoredKeys.slice(at, at + 500);
    if (!batch.length) continue;
    const marks = batch.map(() => "?").join(", ");
    anchored += store.db.query(`DELETE FROM ${MEDIA_IMAGE_TABLE} WHERE key IN (${marks})`).run(...batch).changes;
  }
  expired += anchored;
  const staleKeys: string[] = [];
  const sourceVersions = new Map<string, string | null>();
  const sourceRows = store.db
    .query(`SELECT key, source_id, source_version FROM ${MEDIA_IMAGE_TABLE} WHERE message_id IS NULL`)
    .all() as SqlRow[];
  for (const row of sourceRows) {
    const id = typeof row.source_id === "string" ? row.source_id : "";
    if (!sourceVersions.has(id)) {
      const current = id ? store.savedSource(id) : null;
      sourceVersions.set(id, current ? sourceMediaVersion(current) : null);
    }
    if (sourceVersions.get(id) !== String(row.source_version)) staleKeys.push(String(row.key));
  }
  let stale = 0;
  for (let at = 0; at < staleKeys.length; at += 500) {
    const batch = staleKeys.slice(at, at + 500);
    if (!batch.length) continue;
    const marks = batch.map(() => "?").join(", ");
    stale += store.db.query(`DELETE FROM ${MEDIA_IMAGE_TABLE} WHERE key IN (${marks})`).run(...batch).changes;
  }
  const objects = sweepMediaObjects();
  return {
    removed: messages + withdrawn + detached + expired + stale,
    messages,
    withdrawn,
    detached,
    expired,
    stale,
    ...objects,
  };
}

/** Remove staged media blobs no live row names and partial writes. Attachment bytes are elsewhere. */
function sweepMediaObjects(): Pick<MediaSweep, "blobs" | "bytes" | "temp"> {
  const remaining = new Set(
    (
      ensureStore()
        .db.query(`SELECT DISTINCT sha256 FROM ${MEDIA_IMAGE_TABLE} WHERE attachment_id IS NULL AND sha256 <> ''`)
        .all() as SqlRow[]
    ).map((row) => String(row.sha256)),
  );
  let blobs = 0;
  let bytes = 0;
  let temp = 0;
  const root = mediaObjectsDir();
  for (const first of listDirs(root)) {
    if (!/^[a-f0-9]{2}$/.test(first)) continue;
    for (const second of listDirs(join(root, first))) {
      if (!/^[a-f0-9]{2}$/.test(second)) continue;
      const dir = join(root, first, second);
      for (const file of listFiles(dir)) {
        if (file.startsWith(".tmp-")) {
          try {
            unlinkSync(join(dir, file));
            temp++;
          } catch {}
          continue;
        }
        if (!/^[a-f0-9]{64}$/.test(file) || remaining.has(file)) continue;
        try {
          const size = statSync(join(dir, file)).size;
          unlinkSync(join(dir, file));
          blobs++;
          bytes += size;
        } catch {}
      }
    }
  }
  return { blobs, bytes, temp };
}

function sourceImageUrls(source: SavedSource): string[] {
  const raw = source.articleMetadata?.images;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MEDIA.maxSourceUrls)) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.port) continue;
    } catch {
      continue;
    }
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * Acquire source images with an injected host callback. This module never fetches. A failed or
 * missing image leaves its ordinal empty; no later image is renumbered. Authorization and source
 * version are checked before the loop and again by every store call.
 */
export async function acquireSourceImages(
  access: MediaAccess,
  source: SavedSource,
  onImage: SourceImageLoader,
  options: { limit?: number } = {},
): Promise<SourceImageAcquisition> {
  const task = assertAccess(access);
  const { current, version } = currentSource(source);
  assertSourceOwnership(task, current, access);
  if (typeof onImage !== "function") throw new MediaError(400, "an image loader is required");
  const urls = sourceImageUrls(current);
  const limit = Math.max(0, Math.min(options.limit ?? MEDIA.maxImagesPerSource, MEDIA.maxImagesPerSource));
  const attempted = urls.slice(0, limit);
  const stored: SourceImageAcquisition["stored"] = [];
  const gaps: SourceImageGap[] = [];
  for (const [index, url] of attempted.entries()) {
    const ordinal = index + 1;
    let image: MediaImage | null;
    try {
      image = await onImage(current, { ordinal, url });
    } catch {
      gaps.push({ ordinal, reason: "the host could not download this image" });
      continue;
    }
    if (!image) {
      gaps.push({ ordinal, reason: "the host returned no image" });
      continue;
    }
    if (image.ordinal !== ordinal) {
      gaps.push({ ordinal, reason: "the image ordinal does not match its source position" });
      continue;
    }
    try {
      const record = await storeSourceImage(access, current, image);
      stored.push({ ordinal: record.ordinal, mime: record.mime, sha256: record.sha256 });
    } catch (err) {
      if (err instanceof MediaError && (err.status === 400 || err.status === 413 || err.status === 415)) {
        gaps.push({ ordinal, reason: err.message });
        continue;
      }
      throw err;
    }
  }
  const skipped = Math.max(0, urls.length - attempted.length);
  const note = gaps.length
    ? `${gaps.length} source image${gaps.length === 1 ? "" : "s"} could not be acquired; those positions remain gaps.`
    : skipped
      ? `Only the first ${attempted.length} source image${attempted.length === 1 ? "" : "s"} were acquired.`
      : null;
  return { sourceId: current.id, sourceVersion: version, stored, gaps, skipped, note };
}

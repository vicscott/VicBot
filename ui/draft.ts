import { EFFORTS, ROUTES, type Attachment, type Effort, type Quote, type Route } from "../src/types";

/**
 * Composer drafts are per-tab, not shared: two tabs must never overwrite each other's unsent text.
 * They are bound to the paired device id (never the token), expire, and are validated on read. Only
 * uploaded attachment metadata is kept; file bytes stay in the daemon's store, and an upload that
 * was still running when the page went away is not restored or resumed.
 */
export const DRAFT_STORAGE_KEY = "vicbot.drafts.v1";
export const DRAFT_VERSION = 1;
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DRAFT_MAX_ENTRIES = 50;
export const DRAFT_MAX_TEXT = 32_000;
export const DRAFT_MAX_TOTAL_TEXT = 200_000;
export const DRAFT_MAX_QUOTE = 2_000;
export const DRAFT_MAX_FILES = 10;
export const DRAFT_MAX_NAME = 300;
export const DRAFT_MAX_CWD = 1_000;

export interface DraftFile {
  name: string;
  size: number;
  attachment: Attachment;
}

export interface ComposerDraft {
  text: string;
  quote: Quote | null;
  files: DraftFile[];
  route: Route | "";
  effort: Effort | "";
  cwd: string;
  web?: boolean;
  browser: boolean;
  browserMode?: "headful";
  snapshot: boolean;
  sendTarget?: string | null;
  updatedAt: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Home, New conversation and each conversation have separate composer state. */
export function draftKey(view: string | null, fresh: boolean): string {
  return view ? `task:${view}` : fresh ? "new" : "home";
}

function sanitizeAttachment(v: unknown, now: number): Attachment | null {
  if (!isRecord(v)) return null;
  const id = v.id;
  const name = v.name;
  if (typeof id !== "string" || !/^a[0-9a-f]{10}$/.test(id)) return null;
  if (typeof name !== "string" || !name.trim() || name.length > DRAFT_MAX_NAME) return null;
  // A pending upload cannot be resumed and a failed one would block Send on restore.
  if (v.status !== "ready" && v.status !== "empty") return null;
  return {
    id,
    name,
    mime: typeof v.mime === "string" ? v.mime.slice(0, 200) : "application/octet-stream",
    bytes: isFiniteNumber(v.bytes) && v.bytes >= 0 ? v.bytes : 0,
    status: v.status,
    pages: isFiniteNumber(v.pages) ? v.pages : null,
    textChars: isFiniteNumber(v.textChars) && v.textChars >= 0 ? v.textChars : 0,
    textTruncated: v.textTruncated === true,
    createdAt: isFiniteNumber(v.createdAt) ? v.createdAt : now,
    taskId: typeof v.taskId === "string" ? v.taskId : null,
    rootId: typeof v.rootId === "string" ? v.rootId : null,
    error: typeof v.error === "string" ? v.error.slice(0, 500) : null,
    updatedAt: isFiniteNumber(v.updatedAt) ? v.updatedAt : now,
  };
}

function sanitizeFiles(v: unknown, now: number): DraftFile[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: DraftFile[] = [];
  for (const raw of v) {
    if (!isRecord(raw)) continue;
    const attachment = sanitizeAttachment(raw.attachment, now);
    if (!attachment || seen.has(attachment.id)) continue;
    if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > DRAFT_MAX_NAME) continue;
    seen.add(attachment.id);
    out.push({ name: raw.name, size: isFiniteNumber(raw.size) && raw.size >= 0 ? raw.size : attachment.bytes, attachment });
    if (out.length === DRAFT_MAX_FILES) break;
  }
  return out;
}

function sanitizeQuote(v: unknown): Quote | null {
  if (!isRecord(v)) return null;
  const rowId = v.rowId;
  const text = v.text;
  if (!isFiniteNumber(rowId) || !Number.isInteger(rowId) || rowId <= 0) return null;
  if (typeof text !== "string" || !text.trim()) return null;
  if (v.author !== "person" && v.author !== "host") return null;
  return {
    rowId,
    ...(v.revision==='answer' || v.revision==='verify' ? {revision:v.revision} : {}),
    author: v.author,
    taskId: typeof v.taskId === "string" ? v.taskId : null,
    text: text.length > DRAFT_MAX_QUOTE ? text.slice(0, DRAFT_MAX_QUOTE) : text,
  };
}

function sanitizeDraft(v: unknown, now: number): ComposerDraft | null {
  if (!isRecord(v)) return null;
  const updatedAt = v.updatedAt;
  if (!isFiniteNumber(updatedAt) || updatedAt > now + 5 * 60 * 1000 || now - updatedAt > DRAFT_TTL_MS) return null;
  const text = v.text;
  // Do not silently truncate an unsent message: a draft this large is simply not recoverable.
  if (typeof text !== "string" || text.length > DRAFT_MAX_TEXT) return null;
  const quote = sanitizeQuote(v.quote);
  const files = sanitizeFiles(v.files, now);
  if (!text.trim() && !quote && !files.length) return null;
  const route = typeof v.route === "string" && (ROUTES as readonly string[]).includes(v.route) ? (v.route as Route) : "";
  const effort = typeof v.effort === "string" && (EFFORTS as readonly string[]).includes(v.effort) ? (v.effort as Effort) : "";
  return {
    text,
    quote,
    files,
    route,
    effort,
    cwd: typeof v.cwd === "string" ? v.cwd.slice(0, DRAFT_MAX_CWD) : "",
    ...(v.web===false?{web:false}:{}),
    browser: v.browser === true,
    ...(v.browser === true && v.browserMode === "headful" ? { browserMode: "headful" } : {}),
    snapshot: v.snapshot === true,
    sendTarget: typeof v.sendTarget === "string" && /^t[0-9a-f]{10}$/.test(v.sendTarget) ? v.sendTarget : null,
    updatedAt,
  };
}

/** Newest first, bounded by count and by total text so one tab cannot fill sessionStorage. */
function bounded(entries: [string, ComposerDraft][]): [string, ComposerDraft][] {
  const out: [string, ComposerDraft][] = [];
  let total = 0;
  for (const entry of [...entries].sort((a, b) => b[1].updatedAt - a[1].updatedAt)) {
    if (out.length === DRAFT_MAX_ENTRIES) break;
    if (out.length && total + entry[1].text.length > DRAFT_MAX_TOTAL_TEXT) continue;
    out.push(entry);
    total += entry[1].text.length;
  }
  return out;
}

/** The device and draft count in the stored record, even when it belongs to another device. */
export function storedDraftDevice(raw: string | null): { device: string; count: number } | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.device !== "string" || !isRecord(parsed.drafts)) return null;
    return { device: parsed.device, count: Object.keys(parsed.drafts).length };
  } catch {
    return null;
  }
}

export function parseDrafts(raw: string | null, device: string, now: number): Map<string, ComposerDraft> {
  const empty = new Map<string, ComposerDraft>();
  if (!raw || !device) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!isRecord(parsed) || parsed.v !== DRAFT_VERSION || parsed.device !== device || !isRecord(parsed.drafts)) return empty;
  const valid: [string, ComposerDraft][] = [];
  for (const [key, value] of Object.entries(parsed.drafts)) {
    if (!/^(?:home|new|task:.{1,64})$/.test(key)) continue;
    const draft = sanitizeDraft(value, now);
    if (draft) valid.push([key, draft]);
  }
  return new Map(bounded(valid));
}

export function serializeDrafts(device: string, drafts: Map<string, ComposerDraft>, now: number): string {
  const valid: [string, ComposerDraft][] = [];
  for (const [key, value] of drafts) {
    if (!/^(?:home|new|task:.{1,64})$/.test(key)) continue;
    const draft = sanitizeDraft(value, now);
    if (draft) valid.push([key, draft]);
  }
  const kept = Object.fromEntries(bounded(valid));
  return JSON.stringify({ v: DRAFT_VERSION, device, drafts: kept });
}

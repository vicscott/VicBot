import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { LIMITS, MEMORY_DIR } from "../config";
import { contentHash } from "../hash";
import { cleanKnowledgeText } from "../knowledge/text";
import { redactCredentials } from "../log";
import { conversationName } from "../conversation-name";
import { stem, terms } from "../semantic";
import { noteForgotten } from "../governance/tombstones";
import { sampleNoteReplaced } from "../sample-correction";
import { db, newId } from "../store";
import { ownsMemory } from '../memory/owner';
import type { MemoryArea, MemoryChunk, MemoryEffectRow, MemoryHitView, MemoryIndexView, MemoryOrigin, MemorySearchView, MemoryView, MemoryWrite, ShortMemoryView, Task } from "../types";
import { extractMemoryTopic, isOpaqueMemoryKey, topicMatchScore } from "../memory/topic";
import { selectLongNoteBackend, selectedLongNoteBackend, sqliteLongNote, sqliteLongNotes, publishLongNote, type LongNoteBackend } from "./long-note-sqlite";

const dir = () => process.env.VICBOT_MEMORY_DIR ?? MEMORY_DIR;
const shortDir = (taskId: string) => join(dir(), "short", safe(taskId));
const notesDir = () => join(dir(), "long", "notes");

/** Long notes are chunked at read time; the cap matches the per-note write cap in `remember`. */
export const CHUNK_MAX_CHARS = 900;
export const CHUNK_OVERLAP_CHARS = 120;

export function safe(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "note";
}

/** Every write goes through a temp file and a rename, so a reader never sees half a file. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function read(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** Keeps the newest characters, starting at a line boundary when the retained text has one. */
function tail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const cut = text.indexOf("\n", text.length - cap);
  return cut === -1 ? text.slice(text.length - cap) : text.slice(cut + 1);
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Words that describe the task shape, not a project name. */
const GENERIC_PROJECT = new Set([
  "项目", "课题", "课题组", "课题项目", "研究", "实验", "预实验", "工作", "任务", "分析", "数据",
  "样本", "结果", "方法", "平台", "团队", "长期", "常规", "新的", "这个", "该", "本", "此",
  "多个", "两个", "三个", "独立", "新开", "另开", "整个", "本次", "模拟", "综合", "总结",
]);

/**
 * The project a request names, if it names one. Research conversations often hold several named
 * projects in the same working folder ("青梧", "白杨", "红榉", "蓝杉"). Folder scope alone would
 * let one project's notes enter another project's prompt, so a named project is a stronger scope
 * than the folder. Only a short proper name immediately before 项目/课题/课题组/预实验 counts.
 */
export function namedProject(text: string): string | null {
  const clean = oneLine(text, 400);
  if (!clean) return null;
  const candidates: string[] = [];
  // A Chinese project name is not always preceded by a separator: “请记住我的某某项目” and
  // “我的某某项目” both name the same project. Capture the Han run before the label and strip the
  // request words below, rather than requiring punctuation the sentence does not have.
  for (const m of clean.matchAll(/([\p{Script=Han}]{2,8})(?:课题组|项目组|项目|课题|预实验)/gu)) {
    if (m[1]) candidates.push(m[1]);
  }
  for (const m of clean.matchAll(/\b(?:project|study)\s+([A-Za-z][A-Za-z0-9_-]{1,23})\b/giu)) {
    if (m[1]) candidates.push(m[1]);
  }
  for (const m of clean.matchAll(/\b([A-Z][A-Za-z0-9_-]{1,23})\s+(?:project|study)\b/gu)) {
    if (m[1]) candidates.push(m[1]);
  }
  for (const raw of candidates) {
    let label = raw.trim();
    // A capture can start with the request verb because Chinese has no spaces: "请记住青梧"
    // and "关于白杨" name 青梧 and 白杨. Strip one leading phrase at a time, then re-check.
    for (let i = 0; i < 4; i++) {
      const next = label.replace(/^(请记住|记住|长期|永久|务必|一定要|千万|我的|你的|我们的|我想|我们要|我需要|请|帮我|帮忙|关于|针对|在|把|为|给|新开|另开|新建|开一个|一个|这个|该|本)/u, "").trim();
      if (next === label) break;
      label = next;
    }
    if (label.length < 2) continue;
    if (/^(?:(?:刚才|之前|上次)的?)?那个$/u.test(label) || GENERIC_PROJECT.has(label)) continue;
    if (/^(新开|另开|一个|这个|该|本|此|多个|两个|三个|独立|整个|本次|新的|常规|长期|模拟|综合|研究|实验|分析|数据|样本|结果|方法|工作|任务)/u.test(label)) continue;
    return label;
  }
  return null;
}

export interface MemoryEffectReport {
  applied: number;
  /** Rows from this run left pending after a write or bookkeeping error; replay retries them. */
  pending: number;
  /** Rows left untouched because the file changed, the memory directory moved, or a path is a symlink. */
  skipped: number;
  lastError: string | null;
  /** Pending rows still waiting after this run; null means the backlog could not be read. */
  remaining: number | null;
}

/** Bounds on the unapplied journal; a full or unreadable journal refuses new intake before commit. */
export const EFFECT_LIMITS = { rows: 500, bytes: 2 * 1024 * 1024 };

interface NewMemoryEffect {
  kind: "append" | "write";
  target: string;
  content: string;
  baseHash: string | null;
  source: string | null;
}

/** Non-null while a database write is collecting its memory effects instead of applying them. */
let collecting: string[] | null = null;

type EffectOutcome = { applied: true } | { applied: false; reason: string };

/** A structural problem with a recorded target: never a reason to write somewhere else. */
function relativeComponents(target: string): string[] {
  if (isAbsolute(target)) throw new Error("the memory effect target must be a relative path");
  const parts = target.split(/[\\/]/).filter((part) => part && part !== ".");
  if (!parts.length || parts.includes("..")) throw new Error("the memory effect target must be a relative path");
  return parts;
}

/**
 * Resolves a target against the root it was recorded under. `null` means "use the configured
 * directory" for a write that is not replayed. A replay under a different memory directory is
 * refused, and so is a row recorded before its directory was bound, and any existing symlink
 * component below the root: a lexical prefix check alone does not prove the write lands inside the
 * memory tree. The configured root itself is the trust anchor — it may deliberately be a symlink —
 * and this is a guard against a moved or misconfigured tree, not a sandbox against a concurrent
 * attacker who can replace files.
 */
function effectPath(target: string, expectedRoot: string | null, expectedReal: string | null = null): { path: string } | { refusal: string } {
  const parts = relativeComponents(target);
  const current = resolve(dir());
  if (expectedRoot === "") {
    return { refusal: "it was recorded before its memory directory was bound" };
  }
  if (expectedRoot !== null && expectedRoot !== current) {
    return { refusal: `the memory directory changed from ${expectedRoot} to ${current}` };
  }
  const root = expectedRoot ?? current;
  // When the root existed at intake, its resolved destination is part of the binding: replacing
  // the root with a symlink changes where every path below it lands. A missing or unreadable root
  // now is retryable; only a different resolved destination is a deliberate skip.
  if (expectedReal !== null) {
    const real = realpathSync(root);
    if (real !== expectedReal) return { refusal: `the memory directory now resolves to ${real} instead of ${expectedReal}` };
  } else if (expectedRoot !== null) {
    // No resolved destination was recorded because the root did not exist at intake. If it is a
    // symlink now, replay cannot tell where it points relative to what the person configured.
    try {
      if (lstatSync(root).isSymbolicLink()) return { refusal: "the memory directory is a symbolic link, but no resolved destination was recorded" };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const path = resolve(root, ...parts);
  if (!path.startsWith(root + sep)) throw new Error("the memory effect target escapes the memory directory");
  let prefix = root;
  for (const part of parts) {
    prefix = join(prefix, part);
    let info;
    try {
      info = lstatSync(prefix);
    } catch (err) {
      // A component that does not exist yet cannot be a link. Any other failure (permissions,
      // a file where a directory must be) must stay retryable rather than be treated as absent.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (info.isSymbolicLink()) return { refusal: `the path component "${part}" is a symbolic link` };
  }
  return { path };
}

function noteTarget(target: string): boolean {
  return target.split(/[\\/]/).join("/").startsWith("long/notes/");
}

/** True only when the path is absent; a broken link or an unreadable path is not "missing". */
function missing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** The root's resolved destination, or null only when the directory does not exist yet. */
function intakeRootReal(root: string): string | null {
  try {
    return realpathSync(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && missing(root)) return null;
    throw new Error(`the memory directory could not be resolved (${err instanceof Error ? err.message : err}); refusing the message rather than accepting it without its memory write`);
  }
}

/** Outside an atomic intake the old direct behaviour is kept: write now, then refresh the manifest. */
function applyNow(effect: NewMemoryEffect): void {
  const resolved = effectPath(effect.target, null);
  if ("refusal" in resolved) {
    console.warn(`VicBot: memory write skipped ${effect.target}: ${resolved.refusal}`);
    return;
  }
  writeAtomic(resolved.path, effect.kind === "append" ? read(resolved.path) + effect.content : effect.content);
  if (noteTarget(effect.target)) rebuildManifest();
}

function enqueue(effect: NewMemoryEffect): void {
  if (!collecting) {
    applyNow(effect);
    return;
  }
  // The journal is part of what accepting the message means. If a covered write cannot be
  // recorded, the intake transaction is refused so the client can retry instead of the message
  // being accepted with a silently missing memory file.
  let backlog: { count: number; bytes: number };
  try {
    backlog = db().memoryEffectBacklog();
  } catch (err) {
    throw new Error(`the memory effect journal could not be read (${err instanceof Error ? err.message : err}); refusing the message rather than accepting it without its memory write`);
  }
  if (backlog.count >= EFFECT_LIMITS.rows || backlog.bytes + Buffer.byteLength(effect.content, "utf8") > EFFECT_LIMITS.bytes) {
    throw new Error(`the memory effect journal is full (${backlog.count} pending rows, ${backlog.bytes} bytes); refusing the message rather than accepting it without its memory write`);
  }
  const root = resolve(dir());
  const row: MemoryEffectRow = { id: newId("fx_"), root, rootReal: intakeRootReal(root), ...effect, createdAt: Date.now(), attempts: 0, status: "pending", error: null };
  db().putMemoryEffect(row);
  collecting.push(row.id);
}

/**
 * Applies one recorded effect. It is idempotent against a crash between the file write and the row's
 * removal: an appended line already present, or a file already equal to the intended content, is
 * complete. A write whose file changed since intake is skipped, never overwritten.
 */
function applyEffect(row: MemoryEffectRow): EffectOutcome {
  if ((noteTarget(row.target) || row.target.startsWith('long/history/')) && selectedLongNoteBackend(dir())==='sqlite')
    return {applied:false,reason:'the old note writer is retired'};
  const resolved = effectPath(row.target, row.root, row.rootReal);
  if ("refusal" in resolved) return { applied: false, reason: resolved.refusal };
  const path = resolved.path;
  if (row.kind === "append") {
    const current = read(path);
    if (current.replace(/\r\n/g, "\n").split("\n").includes(row.content.replace(/\n$/, ""))) return { applied: true };
    writeAtomic(path, current + row.content);
    return { applied: true };
  }
  const current = existsSync(path) ? read(path) : null;
  if (current === row.content) return { applied: true };
  if (current === null ? row.baseHash !== null : row.baseHash === null || contentHash(current) !== row.baseHash) {
    return { applied: false, reason: "the file changed after the message was accepted, so it was left untouched" };
  }
  writeAtomic(path, row.content);
  return { applied: true };
}

/**
 * Applies journaled effects. Every failure is contained: a row that cannot be applied stays pending
 * with its error, so a committed message never fails because of memory-file bookkeeping. Note rows
 * are only cleared after the derived manifest has been rebuilt, so a crash cannot leave a note
 * outside the manifest with nothing left to retry.
 */
function applyEffects(ids: string[]): MemoryEffectReport {
  let applied = 0;
  let pending = 0;
  let skipped = 0;
  let lastError: string | null = null;
  const noteRows: MemoryEffectRow[] = [];
  for (const id of ids) {
    let row: MemoryEffectRow | null = null;
    try {
      row = db().memoryEffect(id);
      if (!row || row.status !== "pending") continue;
      const outcome = applyEffect(row);
      if (!outcome.applied) {
        db().skipMemoryEffect(id, outcome.reason);
        skipped++;
        console.warn(`VicBot: memory effect skipped ${row.target}: ${outcome.reason}`);
        continue;
      }
      if (noteTarget(row.target)) {
        noteRows.push(row);
        continue;
      }
      db().finishMemoryEffect(id);
      applied++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastError = message;
      pending++;
      console.error("VicBot: memory effect failed:", message);
      if (row) {
        try {
          db().failMemoryEffect(row.id, message);
        } catch (bookkeeping) {
          console.error("VicBot: memory effect bookkeeping failed:", bookkeeping instanceof Error ? bookkeeping.message : bookkeeping);
        }
      }
    }
  }
  if (noteRows.length) {
    let manifestError: string | null = null;
    try {
      rebuildManifest();
    } catch (err) {
      manifestError = err instanceof Error ? err.message : String(err);
    }
    for (const row of noteRows) {
      const failure = manifestError === null ? null : `the note was written but the manifest could not be rebuilt: ${manifestError}`;
      try {
        if (failure === null) db().finishMemoryEffect(row.id);
        else db().failMemoryEffect(row.id, failure);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastError = message;
        pending++;
        console.error("VicBot: memory effect bookkeeping failed:", message);
        continue;
      }
      if (failure === null) {
        applied++;
      } else {
        pending++;
        lastError = failure;
        console.error("VicBot: memory effect kept pending:", failure);
      }
    }
  }
  if (skipped) {
    try {
      db().pruneSkippedMemoryEffects();
    } catch (err) {
      console.error("VicBot: could not prune skipped memory effects:", err instanceof Error ? err.message : err);
    }
  }
  let remaining: number | null = null;
  try {
    remaining = db().memoryEffectBacklog().count;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lastError ??= `the pending memory effect backlog could not be read: ${message}`;
    console.error("VicBot: memory effect backlog could not be read:", message);
  }
  return { applied, pending, skipped, lastError, remaining };
}

/**
 * Holds the memory writes raised by a synchronous database write until it returns, then applies
 * them. A rollback drops the recorded rows with the write, so no file survives it. The callback
 * must be synchronous; the helper is not reentrant with error recovery. Once the callback has
 * committed, nothing here throws: materialization is best-effort and unapplied rows are replayed.
 */
export function deferMemoryEffects<T>(work: () => T): T {
  if (collecting) return work();
  const ids: string[] = [];
  collecting = ids;
  let result: T;
  try {
    result = work();
  } catch (err) {
    collecting = null;
    throw err;
  }
  collecting = null;
  try {
    const report = applyEffects(ids);
    if (report.applied) {
      try {
        const { flushKnowledgeDirty } = require("../knowledge/ingest") as typeof import("../knowledge/ingest");
        flushKnowledgeDirty();
      } catch {
        // The next ingest or startup pass retries a deferred graph update.
      }
    }
  } catch (err) {
    console.error("VicBot: memory effect materialization failed:", err instanceof Error ? err.message : err);
  }
  return result;
}

/**
 * Boot and keeper replay: apply recorded effects still pending. A failure stays pending, visible.
 * A journal that cannot even be read returns a report with `remaining: null` instead of throwing,
 * so a caller never mistakes a read failure for an empty backlog.
 */
export function runPendingMemoryEffects(limit = 100): MemoryEffectReport {
  let rows: MemoryEffectRow[];
  try {
    rows = db().pendingMemoryEffects(limit);
  } catch (err) {
    const message = `the memory effect journal could not be read: ${err instanceof Error ? err.message : err}`;
    console.error("VicBot: memory effect replay failed:", message);
    return { applied: 0, pending: 0, skipped: 0, lastError: message, remaining: null };
  }
  const report = applyEffects(rows.map((row) => row.id));
  if (report.applied) {
    try {
      const { flushKnowledgeDirty } = require("../knowledge/ingest") as typeof import("../knowledge/ingest");
      flushKnowledgeDirty();
    } catch {
      // The material is authoritative; a deferred graph update is retried by the next ingest.
    }
  }
  return report;
}

export function ensureMemory(): void {
  for (const sub of ["short", "long/notes", "archive", "conversations"]) mkdirSync(join(dir(), sub), { recursive: true });
  if (!existsSync(join(dir(), "long", "instructions.md"))) writeAtomic(join(dir(), "long", "instructions.md"), "# Standing instructions\n\n");
  if (!existsSync(join(dir(), "manifest.md"))) rebuildManifest();
}

export function manifest(): string {
  return read(join(dir(), "manifest.md"));
}

export function instructions(): string {
  return read(join(dir(), "long", "instructions.md"));
}

/** Standing facts and instructions from the person (where they are, who they work for, how they like answers). Every bundle carries them. */
export function setInstructions(text: string): string {
  const body = text.replace(/\r/g, "").trim().slice(0, LIMITS.instructionsChars);
  writeAtomic(join(dir(), "long", "instructions.md"), `# Standing instructions\n\n${body}${body ? "\n" : ""}`);
  return body;
}

export function instructionsBody(): string {
  return instructions().replace(/^# Standing instructions\s*/, "").trim();
}

export function progress(taskId: string): string {
  return tail(shortText(taskId, "progress.md"), LIMITS.progressChars);
}

/** progress.md keeps its newest lines within the cap. */
export function appendProgress(taskId: string, line: string): void {
  const path = join(shortDir(taskId), "progress.md");
  const text = shortText(taskId, "progress.md") + `- ${new Date().toISOString().slice(0, 16)} ${line.replace(/\s+/g, " ").trim()}\n`;
  writeAtomic(path, tail(text, LIMITS.progressChars));
}

export function told(taskId: string, text: string): void {
  const line = `- ${new Date().toISOString().slice(0, 16)} ${redactCredentials(text.replace(/\s+/g, " ")).slice(0, 300)}\n`;
  enqueue({ kind: "append", target: join("short", safe(taskId), "told.md"), content: line, baseHash: null, source: taskId });
}

export function toldFor(taskId: string): string {
  let text = read(join(shortDir(taskId), "told.md"));
  for (const archive of shortArchives().get(safe(taskId)) ?? []) {
    if (text.length >= LIMITS.factsChars) break;
    text = read(join(archive, "told.md")) + text;
  }
  return tail(text, LIMITS.factsChars);
}

export interface LongNote {
  /** Stable filename/id. It never changes when the title or body changes. */
  id: string;
  /** The person's key, preserved as text (including Chinese). */
  key: string;
  title: string;
  subject: string;
  /** Concise extracted topic label for multi-experiment recall and disambiguation. */
  topic: string;
  text: string;
  updated: string;
  source: string;
  /** Project isolation key, or `general`/`global` for notes available everywhere. */
  project: string;
  projectLabel: string;
  visibility: "project" | "global";
  area: MemoryArea;
  origin: MemoryOrigin;
  sourceRef: string | null;
  recall: boolean;
  deleted?: boolean;
  corrects: string | null;
  version: number;
  /** An older flat file that predates stable ids and project metadata. */
  legacy: boolean;
}

function oneLine(value: string, max = 120): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** ASCII identifiers keep their historical slug form; non-ASCII titles are preserved verbatim. */
function identifier(value: string, max = 120): string {
  const clean = oneLine(value, max);
  return /^[\x00-\x7f]*$/.test(clean) ? safe(clean) : clean;
}

// Only refresh labels derived from the old body. Independently supplied
// subjects and topics carry user intent and must survive a body correction.
export function correctedNoteLabels(note:LongNote, text:string):Record<string,string> {
  const labels:Record<string,string>={};
  if(note.subject!==identifier(note.text,120)) return labels;
  labels.subject=identifier(text,120);
  if(note.topic===extractMemoryTopic(note.text,{subject:note.subject,key:note.key})) {
    labels.topic=extractMemoryTopic(text,{subject:labels.subject,key:note.key});
    if(isOpaqueMemoryKey(note.key) && note.title===note.topic) labels.title=labels.topic;
  }
  return labels;
}

export function parseNote(fileId: string, raw: string): LongNote {
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  const meta: Record<string, string> = {};
  for (const line of (fm?.[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const key = oneLine(meta.key ?? meta.title ?? fileId);
  const project = oneLine(meta.project ?? "general", 80) || "general";
  const visibilityRaw = meta.visibility;
  const visibility: "project" | "global" = visibilityRaw === "global" || visibilityRaw === undefined ? "global" : "project";
  const area: MemoryArea = meta.area === "research" || meta.area === "life" ? meta.area : "general";
  const origin: MemoryOrigin = ["person", "model", "plugin", "external"].includes(meta.origin ?? "") ? meta.origin as MemoryOrigin : "legacy";
  const version = Number.isInteger(Number(meta.version)) && Number(meta.version) > 0 ? Number(meta.version) : 1;
  const bodyText = raw.slice(fm?.[0].length ?? 0).trim();
  const parsedSubject = oneLine(meta.subject ?? key);
  const parsedTopic = oneLine(meta.topic ?? "", 80) || extractMemoryTopic(bodyText, { subject: parsedSubject, key });
  const rawTitle = oneLine(meta.title ?? key);
  return {
    id: /^mn_[a-z0-9-]+$/i.test(meta.id ?? "") ? meta.id! : fileId,
    key,
    title: isOpaqueMemoryKey(rawTitle) ? parsedTopic : rawTitle,
    subject: parsedSubject,
    topic: parsedTopic,
    updated: meta.updated ?? "",
    source: meta.source ?? "",
    text: bodyText,
    project,
    projectLabel: oneLine(meta.projectLabel ?? (project === "general" ? "General" : project), 80),
    visibility,
    area,
    origin,
    sourceRef: meta.sourceRef || null,
    recall: meta.recall !== "false" && meta.deleted !== "true",
    ...(meta.deleted === "true" ? { deleted: true } : {}),
    corrects: meta.corrects || null,
    version,
    legacy: !meta.id || !meta.project || meta.visibility === undefined,
  };
}

/**
 * Diagnostic counters, not behaviour.
 *
 * Reading the note store parses every note file, so a claim that an observer "adds no read" has to be
 * measured rather than asserted. `files` counts parsed note files; `passes` counts calls to
 * `longNotes()`; `observer` counts the subset a wake judgement asked for on its own.
 */
export const noteReads = { passes: 0, files: 0, observer: 0 };

/**
 * One raw snapshot of the note store for one synchronous assembly.
 *
 * The prompt shows a catalogue and then recalls from the same store; without this, both parse every
 * note file. The snapshot is scoped to the callback, created lazily on the first read (so a turn with
 * no memory access reads nothing), and dropped when the callback returns. It is not a cache: the next
 * request reads the store again, and a note written in between is seen by the next request.
 *
 * Callers still filter for themselves — the catalogue uses an empty query and the recall uses the
 * real one — so sharing the raw read does not share anyone's filtering.
 */
let snapshot: LongNote[] | null = null;
let snapshotActive = false;

export function withNoteSnapshot<T>(work: () => T): T {
  if (snapshotActive) return work();
  snapshotActive = true;
  snapshot = null;
  try {
    return work();
  } finally {
    snapshot = null;
    snapshotActive = false;
  }
}

function scanNotes(): LongNote[] {
  if (!existsSync(notesDir())) return [];
  noteReads.passes += 1;
  const notes: LongNote[] = [];
  for (const f of readdirSync(notesDir())) {
    if (!f.endsWith(".md")) continue;
    const path = join(notesDir(), f);
    try {
      // A note is a regular file. Reading through a link would pull outside text into the
      // derived manifest and recall, so a symlinked note is reported and left out.
      if (lstatSync(path).isSymbolicLink()) {
        console.warn(`VicBot: memory note ${f} is a symbolic link and was not read`);
        continue;
      }
      notes.push(parseNote(f.slice(0, -3), readFileSync(path, "utf8")));
      noteReads.files += 1;
    } catch (err) {
      console.warn(`VicBot: memory note ${f} could not be read:`, err instanceof Error ? err.message : err);
    }
  }
  return notes;
}

export function setLongNoteBackend(backend: LongNoteBackend): void {
  if(collecting || snapshotActive)throw Error('Cannot switch during intake or a note snapshot');
  selectLongNoteBackend(backend,dir());
}

/** One note by its stable id, without parsing the whole note store. */
export function longNote(id: string): LongNote | null {
  if (selectedLongNoteBackend(dir()) === "sqlite") return sqliteLongNote(id);
  if (!id || id === "." || id === ".." || /[\\/]/u.test(id)) return null;
  const path = join(notesDir(), `${id}.md`);
  if (!existsSync(path)) return null;
  try {
    if(!lstatSync(path).isFile())return null;
    return parseNote(id, readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function longNotes(): LongNote[] {
  if (selectedLongNoteBackend(dir()) === "sqlite") return sqliteLongNotes();
  if (!snapshotActive) return scanNotes();
  if (!snapshot) snapshot = scanNotes();
  // A copy: `memoryCatalog` sorts its input in place, and a shared array must not be reordered by
  // one reader underneath another.
  return [...snapshot];
}

/** Split at a paragraph, line or sentence boundary when one exists in the tail of the window. */
function splitNote(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + CHUNK_MAX_CHARS);
    if (end < text.length) {
      const floor = start + Math.floor(CHUNK_MAX_CHARS * 0.6);
      const window = text.slice(floor, end);
      const at = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(". "), window.lastIndexOf("; "), window.lastIndexOf("。"), window.lastIndexOf("！"), window.lastIndexOf("？"));
      if (at >= 0) end = floor + at + 1;
    }
    const piece = text.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= text.length) break;
    let next = Math.max(start + 1, end - CHUNK_OVERLAP_CHARS);
    // Prefer to restart at a word boundary, but do not jump far: CJK text has no spaces.
    const space = text.indexOf(" ", next);
    if (space >= 0 && space - next <= 24) next = space + 1;
    start = next;
  }
  return out;
}

/** Chunks are derived from the note file; the file stays authoritative and can always rebuild them. */
export function chunksFor(note: LongNote): MemoryChunk[] {
  const text = note.text.trim();
  if (!text) return [];
  return splitNote(text).map((piece, ord) => ({
    // The derived index addresses notes by stable id. Two projects may use the same human key.
    id: `${safe(note.id)}#${ord}`,
    noteKey: note.id,
    subject: note.subject,
    source: note.source,
    updated: note.updated,
    ord,
    text: piece,
    terms: terms(piece).join(" "),
    chars: piece.length,
    hash: contentHash(piece),
  }));
}

/** The facts recorded in one task's short memory, newest lines kept within the cap. */
export function facts(taskId: string): string {
  return tail(shortText(taskId, "facts.md").trim(), LIMITS.factsChars);
}

function shortText(taskId: string, file: string): string {
  const live = join(shortDir(taskId), file);
  if (existsSync(live)) return read(live);
  for (const archive of shortArchives().get(safe(taskId)) ?? []) {
    const path = join(archive, file);
    if (existsSync(path)) return read(path);
  }
  return "";
}

let archiveIndex: { root: string; mtime: number; tasks: Map<string, string[]> } | null = null;

function shortArchives(): Map<string, string[]> {
  const root = join(dir(), "archive");
  const modified = statSync(root, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (archiveIndex?.root === root && archiveIndex.mtime === modified) return archiveIndex.tasks;
  const tasks = new Map<string, string[]>();
  if (modified) for (const entry of readdirSync(root).sort().reverse()) {
    const id = /^short-(.+)-\d+$/.exec(entry)?.[1];
    if (!id) continue;
    const paths = tasks.get(id) ?? [];
    paths.push(join(root, entry));
    tasks.set(id, paths);
  }
  archiveIndex = { root, mtime: modified, tasks };
  return tasks;
}

/** A task sees its own facts and, for a child, the conversation root's facts. Both are labeled with their source. */
export function factsFor(task: Pick<Task, "id" | "rootId">): string {
  const own = facts(task.id);
  if (task.rootId === task.id) return own ? `From #${task.id}:\n${own}` : "";
  const root = facts(task.rootId);
  return [root ? `From #${task.rootId}:\n${root}` : "", own ? `From #${task.id}:\n${own}` : ""].filter(Boolean).join("\n\n");
}

/** One fact per file for long memory; short memory facts go to the task's facts.md. */
export function remember(taskId: string, w: MemoryWrite, correctionRef?: string): string {
  if(!taskId.trim() || /[\p{Cc}\u2028\u2029]/u.test(taskId)) return '';
  const text = redactCredentials(cleanKnowledgeText(w.text)).slice(0, 2000);
  if (!text) return "";
  if (w.scope === "short") {
    const path = join(shortDir(taskId), "facts.md");
    const current = existsSync(path) ? read(path) : null;
    const stamped = `- ${new Date().toISOString().slice(0, 10)} ${safe(w.key)}: ${text.replace(/\n/g, " ")}\n`;
    enqueue({
      kind: "write",
      target: join("short", safe(taskId), "facts.md"),
      content: tail((current ?? shortText(taskId, "facts.md")) + stamped, LIMITS.factsChars),
      baseHash: current === null ? null : contentHash(current),
      source: taskId,
    });
    return path;
  }
  const task = db().task(taskId);
  const inferred = task ? projectForTask(task) : { id: "general", label: "General" };
  const explicitProject = w.projectId
    ? { id: oneLine(w.projectId, 80), label: oneLine(w.project ?? inferred.label, 80) || inferred.label }
    : w.project ? projectIdForLabel(w.project) : null;
  const visibility: "project" | "global" = w.visibility === "global" ? "global" : "project";
  const project = visibility === "global" ? "global" : (explicitProject?.id ?? inferred.id);
  const projectLabel = visibility === "global" ? "Global" : (explicitProject?.label ?? inferred.label);
  const key = identifier(w.key, 120);
  if (!key) return "";
  const subject = identifier(w.subject ?? w.key, 120);
  const topic = extractMemoryTopic(text, { topic: w.topic, subject, key });
  const title = isOpaqueMemoryKey(key) ? topic : key;
  const area: MemoryArea = w.area === "research" || w.area === "life" ? w.area : "general";
  const origin: MemoryOrigin = w.origin ?? "model";
  const sourceRef = w.sourceRef?.trim().slice(0, 300) || taskId;
  // A permanent forget must not be undone by a later model, plugin or external extraction from raw
  // material that is still present. A person can deliberately remember the same thing again.
  if (origin !== "person" && noteForgotten({ key, project, visibility, text })) return "";
  const notes = longNotes();
  const existing = notes.find((n) => n.key === key && n.project === project && n.visibility === visibility);
  // This low-level writer also imports offline records whose original execution
  // is not in this store. Only that exact source may revise its own import.
  // All live writes go through commitMemory and require a conversation binding.
  const sameImport = existing?.source===taskId && !task && !existing.sourceRef?.startsWith('row:');
  if (existing && (existing.deleted || (!sameImport && !ownsMemory(taskId, existing)))) return '';
  if (correctionRef) {
    const prior = notes.find(n => `${n.id}@v${n.version}` === correctionRef.split('#')[0]);
    if (!prior || !ownsMemory(taskId, prior)) return '';
  }
  if (sourceRef.startsWith('row:') && !ownsMemory(taskId,{source:taskId,sourceRef})) return '';
  const sqlite=selectedLongNoteBackend(dir())==='sqlite';
  const corrects = correctionRef ?? existing?.corrects ?? null;
  // ASCII slugs keep their historical filename, so an external edit to an old note is still the
  // same note. CJK and other titles get a collision-free stable id rather than collapsing to "note".
  const simple = visibility === "global" && safe(key) === key && /^[a-z0-9][a-z0-9_-]{1,47}$/.test(key);
  const id = existing?.id ?? (simple ? key : `mn_${contentHash(`${visibility}\0${project}\0${key}`).slice(0, 16)}`);
  const path = join(notesDir(), `${id}.md`);
  const current = !sqlite && existsSync(path) ? read(path) : null;
  const version = (existing && Number.isInteger(existing.version) ? existing.version : 0) + 1;
  const updated = new Date().toISOString();
  const note: LongNote = { id, key, title, subject, topic, text, project, projectLabel, visibility, area, origin, sourceRef, recall: w.recall === false || existing?.recall === false ? false : true, corrects, version, updated, source: taskId, legacy: false };
  if (sqlite) {
    const result = publishLongNote(note, existing?.version ?? null, dir(), /^row:\d+$/u.test(sourceRef)?`${taskId}:${sourceRef}`:undefined);
    if (!result.ok) throw Error(`Long note publication failed: ${result.reason}`);
    if (result.replayed) return path;
  } else {
    if (existing && current) {
      const historyPath = join(dir(), "long", "history", `${id}.md`);
      const history = existsSync(historyPath) ? read(historyPath) : "";
      const entry = `## version ${existing.version} · ${existing.updated || "unknown date"}\n\n${current.trim()}\n\n`;
      enqueue({ kind: "write", target: join("long", "history", `${id}.md`), content: history + entry,
        baseHash: existsSync(historyPath) ? contentHash(history) : null, source: taskId });
    }
    const rawContent = `---\nid: ${id}\nkey: ${key}\ntitle: ${title}\nsubject: ${subject}\ntopic: ${topic}\nproject: ${project}\nprojectLabel: ${projectLabel}\nvisibility: ${visibility}\narea: ${area}\norigin: ${origin}\nsourceRef: ${sourceRef}\nrecall: ${note.recall ? "true" : "false"}\ncorrects: ${corrects ?? ""}\nversion: ${version}\nupdated: ${updated}\nsource: ${taskId}\n---\n${text}\n`;
    enqueue({
      kind: "write",
      target: join("long", "notes", `${id}.md`),
      content: rawContent,
      baseHash: current === null ? null : contentHash(current),
      source: taskId,
    });
    try {
      const { digestContent, publishMemoryRevision } = require("../memory/core") as typeof import("../memory/core");
      const scope = visibility === "global" || project === "general" || project === "global" ? "global" : `project:${project}`;
      publishMemoryRevision({
        id,
        kind: "note",
        retention: "long",
        scope,
        project,
        version,
        digest: digestContent(rawContent),
        locator: `long/notes/${id}.md`,
        meta: { topic },
      });
    } catch {}
  }
  // Rewriting an existing note is a correction, not a new fact. Derived graph objects and migrated
  // pages stop being current until they are rebuilt from this version. Loaded lazily because the
  // graph itself reads notes for evidence checks.
  if (existing && (current || sqlite)) {
    try {
      const { invalidateKnowledgeSource } = require("../knowledge/graph") as typeof import("../knowledge/graph");
      invalidateKnowledgeSource({
        sourceKind: "note",
        sourceId: id,
        relatedSources: taskId ? [{ kind: "task", id: taskId }] : [],
        reason: "memory.rewrite",
      });
    } catch {
      // The note file remains authoritative; a failed derived invalidation is retried by the next
      // rebuild rather than blocking the write.
    }
    // An answer snapshot and a task's routing brief are copies of the old wording. They are not
    // authoritative and cannot be repaired in place, so they are dropped with the derived graph.
    try {
      const { dropDerivedCaches } = require("../governance/rebuild") as typeof import("../governance/rebuild");
      dropDerivedCaches(id);
    } catch {}
  }
  // The memory effect applies the file just after this call. Index the exact text we wrote now, so a
  // new note is a source even before the next full backfill; a failed derived write never blocks it.
  try {
    const { indexKnowledgeSource } = require("../knowledge/extract") as typeof import("../knowledge/extract");
    const { ownerId, personalScope, projectScope } = require("../recent-topic") as typeof import("../recent-topic");
    const noteScope = visibility === "global" || project === "general" || project === "global" ? personalScope(ownerId()) : projectScope(project);
    const noteOrigin = origin === "person" ? "user" : origin === "model" ? "model" : origin === "plugin" ? "plugin" : "source";
    indexKnowledgeSource({
      sourceKind: "note",
      sourceId: id,
      text: `${title}\n${subject}\n${text}`,
      scope: noteScope,
      origin: noteOrigin,
      sourceVersion: String(version),
      sourceTitle: title,
    });
    const { ingestKnowledgeGraph } = require("../knowledge/ingest") as typeof import("../knowledge/ingest");
    ingestKnowledgeGraph({ source: { kind: "note", id } });
  } catch {
    // A derived index may be rebuilt later; the note itself is already queued for a durable write.
  }
  return path;
}

export interface MemoryManifestNote {
  id: string;
  key: string;
  title: string;
  subject: string;
  source: string;
  updated: string;
  project: string;
  projectLabel: string;
  visibility: "project" | "global";
  version: number;
  legacy: boolean;
  conflict: boolean;
  chars: number;
  hash: string;
  chunks: number;
}

export interface MemoryConflict {
  key: string;
  project: string;
  projectLabel: string;
  ids: string[];
}

/** The machine-readable index catalog. `manifest.md` stays the human view. */
export interface MemoryManifestFile {
  version: 1;
  generated: string;
  chunking: { maxChars: number; overlap: number };
  retrieval: { exact: string; content: string; fallback: string; rebuild: string };
  notes: MemoryManifestNote[];
  /** Key collisions that cannot be resolved automatically from the files. */
  conflicts: MemoryConflict[];
  index: {
    backend: "sqlite-fts5";
    status: "pending" | "fresh";
    chunks: number | null;
    fingerprint: string | null;
  };
}

const RETRIEVAL = {
  exact: "A query that contains a note's complete key or subject name, or shares at least two distinctive name terms, loads the whole note. One generic shared word does not.",
  content: "Otherwise SQLite FTS5 BM25 ranks chunks by their normalized terms, including CJK bigrams; the bundle gets the best chunk from each matching note with the shared terms named.",
  fallback: "An emptied index is rebuilt. If it cannot be read or rebuilt, key/subject and content matching over the note files still works.",
  rebuild: "Derived from long/notes/*.md. Safe to delete; the next recall rebuilds it.",
};

function conflictsOf(notes: LongNote[]): MemoryConflict[] {
  const groups = new Map<string, LongNote[]>();
  for (const note of notes) {
    const group = `${note.project}\u0000${note.key}`;
    groups.set(group, [...(groups.get(group) ?? []), note]);
  }
  return [...groups.values()]
    .filter((group) => group.length > 1)
    .map((group) => ({
      key: group[0]!.key,
      project: group[0]!.project,
      projectLabel: group[0]!.projectLabel,
      ids: group.map((note) => note.id).sort(),
    }))
    .sort((a, b) => a.project.localeCompare(b.project) || a.key.localeCompare(b.key));
}

function manifestFile(notes: LongNote[], index: MemoryManifestFile["index"]): MemoryManifestFile {
  const conflicts = conflictsOf(notes);
  const conflicted = new Set(conflicts.flatMap((c) => c.ids));
  return {
    version: 1,
    generated: new Date().toISOString(),
    chunking: { maxChars: CHUNK_MAX_CHARS, overlap: CHUNK_OVERLAP_CHARS },
    retrieval: { ...RETRIEVAL },
    notes: notes.map((n) => {
      const chunks = chunksFor(n);
      return {
        id: n.id,
        key: n.key,
        title: n.title,
        subject: n.subject,
        source: n.source,
        updated: n.updated,
        project: n.project,
        projectLabel: n.projectLabel,
        visibility: n.visibility,
        version: n.version,
        legacy: n.legacy,
        conflict: conflicted.has(n.id),
        chars: n.text.length,
        hash: contentHash(n.text),
        chunks: chunks.length,
      };
    }),
    conflicts,
    index,
  };
}

function writeManifestJson(notes: LongNote[], index: MemoryManifestFile["index"]): void {
  writeAtomic(join(dir(), "manifest.json"), JSON.stringify(manifestFile(notes, index), null, 2) + "\n");
}

/** The manifest is derived from the files and can always be rebuilt. */
export function rebuildManifest(): string {
  const notes = longNotes().sort((a, b) => a.key.localeCompare(b.key));
  const lines = ["# Memory manifest", "", "Long notes (one fact per file in long/notes/):"];
  for (const n of notes) {
    const where = n.visibility === "global" ? "global" : n.projectLabel;
    lines.push(`- ${n.key} [${n.subject}]${n.source ? ` (from #${n.source})` : ""}: ${n.text.split("\n")[0]!.slice(0, 120)} · ${where} v${n.version}${n.legacy ? " · legacy" : ""}`);
  }
  if (!notes.length) lines.push("- (none yet)");
  const text = lines.join("\n") + "\n";
  writeAtomic(join(dir(), "manifest.md"), text);
  writeManifestJson(notes, { backend: "sqlite-fts5", status: "pending", chunks: null, fingerprint: null });
  return text;
}

export function manifestJson(): MemoryManifestFile | null {
  try {
    return JSON.parse(read(join(dir(), "manifest.json"))) as MemoryManifestFile;
  } catch {
    return null;
  }
}

export interface MemoryIndexState {
  notes: LongNote[];
  chunks: MemoryChunk[];
  rebuilt: boolean;
  fingerprint: string;
}

let indexedFingerprint: string | null = null;

function fingerprintOf(notes: LongNote[]): string {
  return contentHash(notes.map((n) => `${n.id}\u0000${n.key}\u0000${n.subject}\u0000${n.project}\u0000${n.visibility}\u0000${n.version}\u0000${n.updated}\u0000${n.text}`).join("\u0001"));
}

/**
 * Sync the derived index with the note files. The note files are the source of truth, so an edit
 * made outside VicBot (or a restored backup) is picked up on the next recall, not trusted blindly.
 */
export function ensureMemoryIndex(force = false, currentNotes = longNotes()): MemoryIndexState {
  const notes = currentNotes.slice().sort((a, b) => a.key.localeCompare(b.key));
  const chunks = notes.flatMap(chunksFor);
  const fingerprint = fingerprintOf(notes);
  const store = db();
  // Compare both tables: an FTS index emptied or left behind by a crash is rebuilt, not trusted.
  const fresh = !force && indexedFingerprint === fingerprint && store.memoryChunkCount() === chunks.length && store.memoryFtsCount() === chunks.length;
  if (!fresh) {
    store.replaceMemoryChunks(chunks);
    indexedFingerprint = fingerprint;
    writeManifestJson(notes, { backend: "sqlite-fts5", status: "fresh", chunks: chunks.length, fingerprint });
  }
  return { notes, chunks, rebuilt: !fresh, fingerprint };
}

export interface MemoryHit {
  note: LongNote;
  /** The whole note for a strong key/subject-name match, otherwise the best matching chunk. */
  excerpt: string;
  why: string;
  whole: boolean;
  /** Zero-based chunk number and total chunk count; both zero for a whole note. */
  ord: number;
  chunks: number;
}

export interface MemoryProject {
  id: string;
  label: string;
  /** An explicit Talk selection limits recall even when another project is mentioned. */
  bound?: true;
}

/** Stable project identity for a task. Explicit work folders separate unrelated research projects. */
export function projectForTask(
  task: Pick<Task, "cwd" | "meta"> & Partial<Pick<Task, "goal" | "title">>,
): MemoryProject {
  const explicitId = oneLine(task.meta.projectId ?? "", 80);
  if (explicitId) return { id: explicitId, label: oneLine(task.meta.projectLabel ?? explicitId, 80),
    ...(task.meta.projectBound==='1'?{bound:true}:{}) };
  const explicitLabel = oneLine(task.meta.projectLabel ?? task.meta.project ?? "", 80);
  if (explicitLabel && explicitLabel.toLowerCase() !== "general") {
    const named = namedProject(explicitLabel) ?? explicitLabel;
    return projectIdForLabel(named);
  }
  // A conversation can name several projects inside one folder. The name is a narrower scope than
  // the folder and travels across sessions, so use it before the folder fallback.
  const named = namedProject(`${task.title ?? ""}\n${task.goal ?? ""}`);
  if (named) return projectIdForLabel(named);
  if (task.meta.customCwd === "1") {
    const label = oneLine(task.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "general", 80);
    return { id: `prj_${contentHash(resolve(task.cwd)).slice(0, 16)}`, label };
  }
  return { id: "general", label: "General" };
}

export function projectIdForLabel(label: string): MemoryProject {
  const clean = oneLine(label, 80);
  return { id: `prj_${contentHash(`label\0${clean}`).slice(0, 16)}`, label: clean };
}

function noteVisible(note: LongNote, query: string, project?: MemoryProject, areas?: MemoryArea[], allow?: (note: LongNote) => boolean): boolean {
  if (!note.recall) return false;
  // The caller's own gate runs before any ranking: a note the caller may not read must not occupy a
  // slot that an authorized note could have used.
  if (allow && !allow(note)) return false;
  if (areas?.length && note.area !== "general" && !areas.includes(note.area)) return false;
  if (note.visibility === "global") return true;
  if (project?.bound) return note.project===project.id && note.projectLabel===project.label;
  const lower = query.toLowerCase();
  // A person explicitly naming another stored project (or one of its notes) may compare it. This
  // is the only path that lets another project's body enter the prompt, and the name must appear
  // in the current request. Key names matter because "青梧" may be a note key, not a project label.
  const named = [note.projectLabel, note.key, note.subject, note.title, note.topic].filter((name) => name.length >= 2);
  if (named.some((name) => (CJK.test(name) ? query.includes(name) : lower.includes(name.toLowerCase())))) return true;
  if (note.topic && topicMatchScore(query, note.topic) >= 5) return true;
  if (!project) return true;
  return note.project === project.id;
}

/** Only a person-authored replacement of a specific version in the same scope can retire it. */
export function supersededRules(notes: LongNote[]): Map<number, LongNote> {
  const retired = new Map<number, LongNote>();
  if (!notes.some((note) => note.corrects)) return retired;
  const index = new Map(notes.map((note) => [note.id + "@v" + note.version, note]));
  for (const next of notes) {
    if (!next.corrects || next.origin !== "person") continue;
    const link = /^((?:person-|mn_)[a-f0-9]+@v\d+)#(\d+)$/u.exec(next.corrects);
    const prior = link && index.get(link[1]!);
    if (prior && prior.id !== next.id && prior.origin === "person" && prior.visibility === next.visibility &&
        prior.project === next.project && prior.area === next.area && prior.source === next.source) retired.set(Number(link[2]), prior);
  }
  return retired;
}

/** Recheck only a model suggestion tied to the person's own dated sample statement.
 * Approval preserves its source. A person's rewrite is a separate assertion. */
export function supersededSampleNote(note: LongNote): boolean {
  if (note.origin !== "model" || !note.sourceRef || !/(?:样本量|例数)/u.test(note.text)) return false;
  const id = /^row:(\d+)$/u.exec(note.sourceRef)?.[1];
  if (!id) return false;
  const row = db().threadRow(Number(id));
  return !!row?.taskId && safe(row.taskId) === note.source && sampleNoteReplaced(row, note.text);
}

function visibleNotes(notes: LongNote[], query: string, project?: MemoryProject, areas?: MemoryArea[], allow?: (note: LongNote) => boolean, history = false): LongNote[] {
  const retired = new Set(supersededRules(notes).values());
  return notes.filter((note) => !retired.has(note) && noteVisible(note, query, project, areas, allow) &&
    (history || !supersededSampleNote(note)));
}

/** Apply recall, supersession, project and origin checks before the host matches subjects. */
export function recallableNotes(query: string, project: MemoryProject, allow: (note: LongNote) => boolean) {
  return visibleNotes(longNotes(), query, project, undefined, allow);
}

interface MemoryCandidate {
  note: LongNote;
  chunk: MemoryChunk;
  shared: string[];
  fts: number;
  chunks: number;
}

/** Stems of words that appear in most notes or task descriptions; a shared one is not a connection. */
const GENERIC = new Set([
  "paper", "studi", "study", "result", "approach", "method", "model", "data", "new", "propos", "show",
  "use", "base", "learn", "work", "system", "task", "perform", "improv", "analysi", "research",
  "finding", "article", "report", "review", "author", "generat", "summari", "answer", "question",
  "document", "text", "content", "inform", "provide", "help", "make", "need", "want", "give",
  "write", "read", "note", "notes", "memory", "recall", "context",
]);

function sharedQueryTerms(qTerms: string[], haystack: Set<string>): string[] {
  return qTerms.filter((t) => haystack.has(t) && !GENERIC.has(t));
}

/** The shared stems mapped back to the person's words, so the reason reads naturally. */
function displayTerms(text: string, shared: string[]): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (word.length < 2 || CJK.test(word)) continue;
    const stemmed = stem(word);
    if (shared.includes(stemmed) && !out.some((x) => stem(x) === stemmed)) out.push(word);
  }
  for (const s of shared) {
    if (CJK.test(s)) out.push(s);
    else if (!out.some((x) => stem(x) === s)) out.push(s);
  }
  return out.slice(0, 4);
}

/**
 * A single shared term is enough only when it is distinctive; two shared terms always qualify.
 * A CJK bigram can be a whole concept ("测序"), so a key/subject hit counts even when the chunk
 * repeats it only once; a body-only hit must repeat it, which keeps generic bigrams out.
 */
function distinctive(shared: string[], termsText: string, keyText = ""): boolean {
  if (shared.length >= 2) return true;
  const one = shared[0];
  if (!one) return false;
  if (CJK.test(one)) return keyText.includes(one) || termsText.split(" ").filter((t) => t === one).length >= 2;
  return one.length >= 5;
}

/** The no-index path: read the note files and pick the best chunk by shared terms. */
function lexicalCandidates(notes: LongNote[], qTerms: string[], taken: Set<string>): MemoryCandidate[] {
  const out: MemoryCandidate[] = [];
  for (const note of notes) {
    if (taken.has(note.id)) continue;
    const chunks = chunksFor(note);
    let best: { chunk: MemoryChunk; shared: string[] } | null = null;
    for (const chunk of chunks) {
      const shared = sharedQueryTerms(qTerms, new Set(chunk.terms.split(" ").filter(Boolean)));
      if (!distinctive(shared, chunk.terms, `${note.key} ${note.subject}`)) continue;
      if (!best || shared.length > best.shared.length) best = { chunk, shared };
    }
    if (best) out.push({ note, chunk: best.chunk, shared: best.shared, fts: 0, chunks: chunks.length });
  }
  out.sort((a, b) => b.shared.length - a.shared.length || a.note.key.localeCompare(b.note.key));
  return out;
}

/**
 * Recall for one task. Strong key/subject-name matches keep the whole note; other relevant notes
 * arrive as labeled chunks with the terms that connected them. Context stays bounded: at most
 * `limit` notes, one excerpt each.
 */
export function searchMemory(text: string, opts: { limit?: number; project?: MemoryProject; areas?: MemoryArea[]; allow?: (note: LongNote) => boolean; history?: boolean } = {}): MemoryHit[] {
  const limit = Math.max(1, opts.limit ?? 3);
  const currentNotes = longNotes();
  const notes = visibleNotes(currentNotes, text, opts.project, opts.areas, opts.allow, opts.history);
  const exact = rankNamedNotes(notes, text, limit);
  const hits: MemoryHit[] = exact.map((n) => ({ note: n, excerpt: n.text, why: "key or subject names this task", whole: true, ord: 0, chunks: 0 }));

  let state: MemoryIndexState | null = null;
  try {
    state = ensureMemoryIndex(false, currentNotes);
  } catch {
    state = null;
  }
  const qTerms = [...new Set(terms(text))].slice(0, 32);
  if (!qTerms.length || hits.length >= limit) return hits;

  const taken = new Set(exact.map((n) => n.id));
  const candidates: MemoryCandidate[] = [];
  if (state) {
    // FTS5 does the candidate selection; the shared-term count gives the rank a stable, readable basis.
    let rows: { id: string; score: number }[] = [];
    try {
      rows = db().searchMemoryChunks(qTerms.map((t) => `"${t}"`).join(" OR "), 64);
    } catch {
      rows = [];
    }
    const byId = new Map(rows.map((r) => [r.id, r.score]));
    const chunkCount = new Map<string, number>();
    for (const c of state.chunks) chunkCount.set(c.noteKey, (chunkCount.get(c.noteKey) ?? 0) + 1);
    const byKey = new Map(notes.map((n) => [n.id, n]));
    const best = new Map<string, MemoryCandidate>();
    for (const chunk of db().memoryChunks(rows.map((r) => r.id))) {
      if (taken.has(chunk.noteKey)) continue;
      const note = byKey.get(chunk.noteKey);
      if (!note) continue;
      const chunkTerms = new Set(chunk.terms.split(" ").filter(Boolean));
      const shared = sharedQueryTerms(qTerms, chunkTerms);
      if (!distinctive(shared, chunk.terms, `${note.key} ${note.subject}`)) continue;
      const fts = byId.get(chunk.id) ?? 0;
      const current = best.get(chunk.noteKey);
      if (!current || shared.length > current.shared.length || (shared.length === current.shared.length && fts > current.fts)) {
        best.set(chunk.noteKey, { note, chunk, shared, fts, chunks: chunkCount.get(chunk.noteKey) ?? 1 });
      }
    }
    candidates.push(...best.values());
    candidates.sort((a, b) => b.shared.length - a.shared.length || b.fts - a.fts || b.note.updated.localeCompare(a.note.updated) || a.note.key.localeCompare(b.note.key));
  }
  // No usable index, or an empty/corrupt one: a conservative scan over the files keeps recall working.
  if (!candidates.length) candidates.push(...lexicalCandidates(notes, qTerms, taken));

  for (const c of candidates.slice(0, limit - hits.length)) {
    hits.push({ note: c.note, excerpt: c.chunk.text, why: `shares terms: ${displayTerms(text, c.shared).join(", ")}`, whole: false, ord: c.chunk.ord, chunks: c.chunks });
  }
  return hits;
}

function indexView(state: MemoryIndexState | null): MemoryIndexView {
  const file = manifestJson();
  return {
    backend: "sqlite-fts5",
    status: state ? "fresh" : "unavailable",
    notes: state?.notes.length ?? file?.notes.length ?? longNotes().length,
    chunks: state?.chunks.length ?? file?.index.chunks ?? 0,
    fingerprint: state?.fingerprint ?? file?.index.fingerprint ?? null,
  };
}

function tryIndex(): MemoryIndexState | null {
  try {
    return ensureMemoryIndex();
  } catch {
    return null;
  }
}

export const MEMORY_VIEW_NOTES = 500;

/** The memory panel: every note's metadata, provenance, recall controls and index status. */
export function memoryView(): MemoryView {
  const state = tryIndex();
  const all = (state?.notes ?? longNotes()).filter(n => !n.deleted).sort((a, b) => b.updated.localeCompare(a.updated) || a.key.localeCompare(b.key));
  const notes = all.slice(0, MEMORY_VIEW_NOTES);
  const conflicts = conflictsOf(all);
  const conflicted = new Set(conflicts.flatMap((c) => c.ids));
  return {
    catalog: memoryCatalog(),
    notes: notes.map((n) => ({
      id: n.id,
      key: n.key,
      title: n.title,
      subject: n.subject,
      source: n.source,
      updated: n.updated,
      project: n.project,
      projectLabel: n.projectLabel,
      visibility: n.visibility,
      area: n.area,
      origin: n.origin,
      sourceRef: n.sourceRef,
      recall: n.recall,
      corrects: n.corrects,
      version: n.version,
      legacy: n.legacy,
      conflict: conflicted.has(n.id),
      chars: n.text.length,
      chunks: chunksFor(n).length,
      excerpt: n.text.split("\n")[0]!.slice(0, 200),
      text: n.text,
    })),
    short: shortMemories(),
    index: indexView(state),
    chunking: { maxChars: CHUNK_MAX_CHARS, overlap: CHUNK_OVERLAP_CHARS },
    retrieval: { ...RETRIEVAL },
    conflicts,
    truncated: all.length > notes.length,
    candidates: db().memoryCandidates(),
  };
}

/** The same recall a task gets, exposed for inspection. It never writes a note. */
export function memorySearchView(query: string, limit = 5, project?: MemoryProject, areas?: MemoryArea[]): MemorySearchView {
  const hits: MemoryHitView[] = searchMemory(query, { limit, project, areas }).map((h) => ({
    id: h.note.id,
    key: h.note.key,
    title: h.note.title,
    subject: h.note.subject,
    source: h.note.source,
    updated: h.note.updated,
    project: h.note.project,
    projectLabel: h.note.projectLabel,
    visibility: h.note.visibility,
    area: h.note.area,
    origin: h.note.origin,
    sourceRef: h.note.sourceRef,
    recall: h.note.recall,
    version: h.note.version,
    whole: h.whole,
    ord: h.ord,
    chunks: h.chunks,
    why: h.why,
    excerpt: h.excerpt,
    text: h.note.text,
  }));
  const lower = query.trim().toLowerCase();
  const library = lower ? (() => {
    const { libraryView } = require("../library") as typeof import("../library");
    return libraryView(query).items.slice(0, 12).map((item) => ({
      id: item.id,
      title: item.title,
      url: item.url,
      doi: item.doi ?? item.articlePaper?.doi ?? null,
      taskId: item.taskId,
      rootId: item.rootId,
      origin: item.origin,
    }));
  })() : [];
  return { query, hits, library, index: indexView(tryIndex()) };
}

/** A bounded catalog for the prompt. The full note text is injected only when recall selects it. */
/**
 * The catalogue, and the metadata of the notes it listed.
 *
 * The prompt already has to read the store to show the catalogue, so this returns what that read
 * produced: a caller that needs a concept view — the wake judgement — reuses it instead of parsing
 * every note file a second time.
 */
export function memoryCatalogWith(
  maxChars = 2400,
  project?: MemoryProject,
  areas?: MemoryArea[],
): { text: string; notes: { id: string; version: number; key: string; subject: string }[]; shown: { id: string; version: number }[] } {
  let listed: LongNote[] = [];
  try {
    listed = visibleNotes(longNotes(), "", project, areas);
  } catch {
    listed = [];
  }
  const notes = [...listed].sort((a, b) => b.updated.localeCompare(a.updated) || a.key.localeCompare(b.key));
  const meta = notes.map((note) => ({ id: note.id, version: note.version, key: note.key, subject: note.subject }));
  const head = [
    "## Long-term memory",
    `${notes.length} note(s) in long/notes/. Recall is automatic: a note whose key or subject strongly names this task is included whole; otherwise the closest passages are included as labeled chunks.`,
  ].join("\n");
  if (!notes.length) return { text: `${head}\n- (none yet)`, notes: meta, shown: [] };
  const lines: string[] = [];
  const shown: { id: string; version: number }[] = [];
  let used = head.length;
  for (const n of notes) {
    const line = `- ${n.key} [${n.subject}]${n.updated ? ` (${n.updated.slice(0, 10)})` : ""}: ${n.text.split("\n")[0]!.slice(0, 100)}`;
    if (used + line.length + 1 > maxChars && lines.length) break;
    lines.push(line);
    shown.push({ id: n.id, version: n.version });
    used += line.length + 1;
  }
  const more = notes.length - lines.length;
  if (more > 0) lines.push(`- (+${more} more; older notes are still searched by content)`);
  return { text: [head, ...lines].join("\n"), notes: meta, shown };
}

export function memoryCatalog(maxChars = 2400, project?: MemoryProject, areas?: MemoryArea[]): string {
  return memoryCatalogWith(maxChars, project, areas).text;
}

function shortEntry(taskId: string): ShortMemoryView | null {
  const task = db().task(taskId);
  const factsText = facts(taskId);
  const progressText = tail(progress(taskId), LIMITS.progressChars);
  const toldText = tail(toldFor(taskId), LIMITS.factsChars);
  if (!task && !factsText && !progressText && !toldText) return null;
  return {
    taskId,
    title: task ? conversationName(task) : "",
    goal: task?.goal ?? "",
    status: task?.status ?? "cancelled",
    updatedAt: task?.updatedAt ?? 0,
    facts: factsText,
    factsExcerpt: oneLine(factsText, 240),
    progress: progressText,
    told: toldText,
    state: (() => {
      try {
        const { readConversationState } = require("../conversation-state") as typeof import("../conversation-state");
        return readConversationState(taskId);
      } catch {
        return null;
      }
    })(),
  };
}

/** Short memory is read live from each task directory, never from the derived long-note index. */
export function shortMemories(): ShortMemoryView[] {
  const live = shortTasks().map(({ taskId }) => shortEntry(taskId)).filter((entry): entry is ShortMemoryView => entry !== null);
  const seen = new Set(live.map((entry) => entry.taskId));
  for (const id of shortArchives().keys()) {
    if (seen.has(id) || !db().task(id)) continue;
    const entry = shortEntry(id);
    if (!entry) continue;
    seen.add(id);
    live.push(entry);
  }
  return live.sort((a, b) => b.updatedAt - a.updatedAt || b.taskId.localeCompare(a.taskId));
}

function nameWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= 2);
}

function containsWordRun(hay: string[], needle: string[]): boolean {
  if (!needle.length || needle.length > hay.length) return false;
  for (let start = 0; start <= hay.length - needle.length; start++) {
    if (needle.every((word, i) => hay[start + i] === word)) return true;
  }
  return false;
}

/**
 * A whole note is a strong claim on the limited context budget. Require its complete key or
 * subject, at least two distinctive name terms, or an exact one-word name. A single generic shared
 * word ("paper", "study", "method") is not a name match; content recall can still select that note.
 */
function nameScore(text: string, words: Set<string>, runs: string[], note: LongNote): number {
  let score = 0;
  for (const name of [note.key, note.subject, note.topic]) {
    const nameRun = nameWords(name);
    if (!nameRun.length) continue;
    if (CJK.test(name) ? text.includes(name) : containsWordRun(runs, nameRun)) {
      score = Math.max(score, 100 + nameRun.length);
      continue;
    }
    const distinctive = [...new Set(nameRun)].filter((word) => !GENERIC.has(word) && !GENERIC.has(stem(word)));
    const shared = distinctive.filter((word) => words.has(word));
    if (shared.length >= 2 || (nameRun.length === 1 && shared.length === 1)) score = Math.max(score, shared.length);
  }
  const topicBonus = note.topic ? topicMatchScore(text, note.topic) : 0;
  if (topicBonus >= 5) score = Math.max(score, 20 + topicBonus);
  return score;
}

/** Long notes whose key or subject names the task; full text, not only the index line. */
export function relevantNotes(text: string, limit = 3, project?: MemoryProject, areas?: MemoryArea[], notes = longNotes(), allow?: (note: LongNote) => boolean): LongNote[] {
  return rankNamedNotes(visibleNotes(notes, text, project, areas, allow), text, limit);
}

function rankNamedNotes(notes: LongNote[], text: string, limit: number): LongNote[] {
  const lower = text.toLowerCase();
  const runs = nameWords(lower);
  const words = new Set(runs);
  return notes
    .map((n) => ({ n, score: nameScore(lower, words, runs, n) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.n.updated.localeCompare(a.n.updated) || a.n.key.localeCompare(b.n.key))
    .slice(0, limit)
    .map((x) => x.n);
}

/** The keeper never deletes: it moves a finished task's short memory into archive/. */
export function archiveShort(taskId: string): boolean {
  const from = shortDir(taskId);
  if (!existsSync(from)) return false;
  const to = join(dir(), "archive", `short-${safe(taskId)}-${Date.now()}`);
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
  archiveIndex = null;
  return true;
}

export function shortTasks(): { taskId: string; mtime: number }[] {
  const root = join(dir(), "short");
  if (!existsSync(root)) return [];
  return readdirSync(root).map((taskId) => ({ taskId, mtime: statSync(join(root, taskId)).mtimeMs }));
}

export function memoryDir(): string {
  return dir();
}

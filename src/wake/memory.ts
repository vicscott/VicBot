import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { LIMITS, MEMORY_DIR } from "../config";
import { contentHash } from "../hash";
import { redactCredentials } from "../log";
import { stem, terms } from "../semantic";
import { db, newId } from "../store";
import type { MemoryChunk, MemoryEffectRow, MemoryHitView, MemoryIndexView, MemorySearchView, MemoryView, MemoryWrite, Task } from "../types";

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
    applyEffects(ids);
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
  return applyEffects(rows.map((row) => row.id));
}

export function ensureMemory(): void {
  for (const sub of ["short", "long/notes", "archive"]) mkdirSync(join(dir(), sub), { recursive: true });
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
  return read(join(shortDir(taskId), "progress.md"));
}

/** progress.md keeps its newest lines within the cap. */
export function appendProgress(taskId: string, line: string): void {
  const path = join(shortDir(taskId), "progress.md");
  const text = read(path) + `- ${new Date().toISOString().slice(0, 16)} ${line.replace(/\s+/g, " ").trim()}\n`;
  writeAtomic(path, tail(text, LIMITS.progressChars));
}

export function told(taskId: string, text: string): void {
  const line = `- ${new Date().toISOString().slice(0, 16)} ${redactCredentials(text.replace(/\s+/g, " ")).slice(0, 300)}\n`;
  enqueue({ kind: "append", target: join("short", safe(taskId), "told.md"), content: line, baseHash: null, source: taskId });
}

export interface LongNote {
  key: string;
  subject: string;
  text: string;
  updated: string;
  source: string;
}

function parseNote(key: string, raw: string): LongNote {
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  const meta: Record<string, string> = {};
  for (const line of (fm?.[1] ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { key, subject: meta.subject ?? key, updated: meta.updated ?? "", source: meta.source ?? "", text: raw.slice(fm?.[0].length ?? 0).trim() };
}

export function longNotes(): LongNote[] {
  if (!existsSync(notesDir())) return [];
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
    } catch (err) {
      console.warn(`VicBot: memory note ${f} could not be read:`, err instanceof Error ? err.message : err);
    }
  }
  return notes;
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
    id: `${safe(note.key)}#${ord}`,
    noteKey: note.key,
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
  return tail(read(join(shortDir(taskId), "facts.md")).trim(), LIMITS.factsChars);
}

/** A task sees its own facts and, for a child, the conversation root's facts. Both are labeled with their source. */
export function factsFor(task: Pick<Task, "id" | "rootId">): string {
  const own = facts(task.id);
  if (task.rootId === task.id) return own ? `From #${task.id}:\n${own}` : "";
  const root = facts(task.rootId);
  return [root ? `From #${task.rootId}:\n${root}` : "", own ? `From #${task.id}:\n${own}` : ""].filter(Boolean).join("\n\n");
}

/** One fact per file for long memory; short memory facts go to the task's facts.md. */
export function remember(taskId: string, w: MemoryWrite): string {
  const text = redactCredentials(w.text.trim()).slice(0, 2000);
  if (!text) return "";
  if (w.scope === "short") {
    const path = join(shortDir(taskId), "facts.md");
    const current = existsSync(path) ? read(path) : null;
    const stamped = `- ${new Date().toISOString().slice(0, 10)} ${safe(w.key)}: ${text.replace(/\n/g, " ")}\n`;
    enqueue({
      kind: "write",
      target: join("short", safe(taskId), "facts.md"),
      content: tail((current ?? "") + stamped, LIMITS.factsChars),
      baseHash: current === null ? null : contentHash(current),
      source: taskId,
    });
    return path;
  }
  const key = safe(w.key);
  const path = join(notesDir(), `${key}.md`);
  const subject = safe(w.subject ?? w.key);
  const current = existsSync(path) ? read(path) : null;
  enqueue({
    kind: "write",
    target: join("long", "notes", `${key}.md`),
    content: `---\nkey: ${key}\nsubject: ${subject}\nupdated: ${new Date().toISOString()}\nsource: ${safe(taskId)}\n---\n${text}\n`,
    baseHash: current === null ? null : contentHash(current),
    source: taskId,
  });
  return path;
}

export interface MemoryManifestNote {
  key: string;
  subject: string;
  source: string;
  updated: string;
  chars: number;
  hash: string;
  chunks: number;
}

/** The machine-readable index catalog. `manifest.md` stays the human view. */
export interface MemoryManifestFile {
  version: 1;
  generated: string;
  chunking: { maxChars: number; overlap: number };
  retrieval: { exact: string; content: string; fallback: string; rebuild: string };
  notes: MemoryManifestNote[];
  index: {
    backend: "sqlite-fts5";
    status: "pending" | "fresh";
    chunks: number | null;
    fingerprint: string | null;
  };
}

const RETRIEVAL = {
  exact: "A query that names a note key or subject loads the whole note.",
  content: "Otherwise SQLite FTS5 BM25 ranks chunks by their normalized terms, including CJK bigrams; the bundle gets the best chunk from each matching note with the shared terms named.",
  fallback: "An emptied index is rebuilt. If it cannot be read or rebuilt, key/subject and content matching over the note files still works.",
  rebuild: "Derived from long/notes/*.md. Safe to delete; the next recall rebuilds it.",
};

function manifestFile(notes: LongNote[], index: MemoryManifestFile["index"]): MemoryManifestFile {
  return {
    version: 1,
    generated: new Date().toISOString(),
    chunking: { maxChars: CHUNK_MAX_CHARS, overlap: CHUNK_OVERLAP_CHARS },
    retrieval: { ...RETRIEVAL },
    notes: notes.map((n) => {
      const chunks = chunksFor(n);
      return { key: n.key, subject: n.subject, source: n.source, updated: n.updated, chars: n.text.length, hash: contentHash(n.text), chunks: chunks.length };
    }),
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
  for (const n of notes) lines.push(`- ${n.key} [${n.subject}]${n.source ? ` (from #${n.source})` : ""}: ${n.text.split("\n")[0]!.slice(0, 120)}`);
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
  return contentHash(notes.map((n) => `${n.key}\u0000${n.subject}\u0000${n.updated}\u0000${n.text}`).join("\u0001"));
}

/**
 * Sync the derived index with the note files. The note files are the source of truth, so an edit
 * made outside VicBot (or a restored backup) is picked up on the next recall, not trusted blindly.
 */
export function ensureMemoryIndex(force = false): MemoryIndexState {
  const notes = longNotes().sort((a, b) => a.key.localeCompare(b.key));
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
  /** The whole note for an exact key/subject match, otherwise the best matching chunk. */
  excerpt: string;
  why: string;
  whole: boolean;
  /** Zero-based chunk number and total chunk count; both zero for a whole note. */
  ord: number;
  chunks: number;
}

interface MemoryCandidate {
  note: LongNote;
  chunk: MemoryChunk;
  shared: string[];
  fts: number;
  chunks: number;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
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

/** A single shared term is enough only when it is distinctive; two shared terms always qualify. */
function distinctive(shared: string[], termsText: string): boolean {
  if (shared.length >= 2) return true;
  const one = shared[0];
  if (!one) return false;
  if (CJK.test(one)) return termsText.split(" ").filter((t) => t === one).length >= 2;
  return one.length >= 5;
}

/** The no-index path: read the note files and pick the best chunk by shared terms. */
function lexicalCandidates(notes: LongNote[], qTerms: string[], taken: Set<string>): MemoryCandidate[] {
  const out: MemoryCandidate[] = [];
  for (const note of notes) {
    if (taken.has(note.key)) continue;
    const chunks = chunksFor(note);
    let best: { chunk: MemoryChunk; shared: string[] } | null = null;
    for (const chunk of chunks) {
      const shared = sharedQueryTerms(qTerms, new Set(chunk.terms.split(" ").filter(Boolean)));
      if (!distinctive(shared, chunk.terms)) continue;
      if (!best || shared.length > best.shared.length) best = { chunk, shared };
    }
    if (best) out.push({ note, chunk: best.chunk, shared: best.shared, fts: 0, chunks: chunks.length });
  }
  out.sort((a, b) => b.shared.length - a.shared.length || a.note.key.localeCompare(b.note.key));
  return out;
}

/**
 * Recall for one task. Exact key/subject matches keep the whole note (the old behavior); other
 * relevant notes arrive as labeled chunks with the terms that connected them. Context stays bounded:
 * at most `limit` notes, one excerpt each.
 */
export function searchMemory(text: string, opts: { limit?: number } = {}): MemoryHit[] {
  const limit = Math.max(1, opts.limit ?? 3);
  const exact = relevantNotes(text, limit);
  const hits: MemoryHit[] = exact.map((n) => ({ note: n, excerpt: n.text, why: "key or subject matches this task", whole: true, ord: 0, chunks: 0 }));

  let state: MemoryIndexState | null = null;
  try {
    state = ensureMemoryIndex();
  } catch {
    state = null;
  }
  const notes = state?.notes ?? longNotes();
  const qTerms = [...new Set(terms(text))].slice(0, 32);
  if (!qTerms.length || hits.length >= limit) return hits;

  const taken = new Set(exact.map((n) => n.key));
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
    const byKey = new Map(notes.map((n) => [n.key, n]));
    const best = new Map<string, MemoryCandidate>();
    for (const chunk of db().memoryChunks(rows.map((r) => r.id))) {
      if (taken.has(chunk.noteKey)) continue;
      const note = byKey.get(chunk.noteKey);
      if (!note) continue;
      const chunkTerms = new Set(chunk.terms.split(" ").filter(Boolean));
      const shared = sharedQueryTerms(qTerms, chunkTerms);
      if (!distinctive(shared, chunk.terms)) continue;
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

/** The read-only memory panel: every note's metadata, the catalog and the index status. */
export function memoryView(): MemoryView {
  const state = tryIndex();
  const all = (state?.notes ?? longNotes()).slice().sort((a, b) => b.updated.localeCompare(a.updated) || a.key.localeCompare(b.key));
  const notes = all.slice(0, MEMORY_VIEW_NOTES);
  return {
    catalog: memoryCatalog(),
    notes: notes.map((n) => ({
      key: n.key,
      subject: n.subject,
      source: n.source,
      updated: n.updated,
      chars: n.text.length,
      chunks: chunksFor(n).length,
      excerpt: n.text.split("\n")[0]!.slice(0, 200),
    })),
    index: indexView(state),
    chunking: { maxChars: CHUNK_MAX_CHARS, overlap: CHUNK_OVERLAP_CHARS },
    retrieval: { ...RETRIEVAL },
    truncated: all.length > notes.length,
  };
}

/** The same recall a task gets, exposed for inspection. It never writes a note. */
export function memorySearchView(query: string, limit = 5): MemorySearchView {
  const hits: MemoryHitView[] = searchMemory(query, { limit }).map((h) => ({
    key: h.note.key,
    subject: h.note.subject,
    source: h.note.source,
    updated: h.note.updated,
    whole: h.whole,
    ord: h.ord,
    chunks: h.chunks,
    why: h.why,
    excerpt: h.excerpt,
  }));
  return { query, hits, index: indexView(tryIndex()) };
}

/** A bounded catalog for the prompt. The full note text is injected only when recall selects it. */
export function memoryCatalog(maxChars = 2400): string {
  const notes = longNotes().sort((a, b) => b.updated.localeCompare(a.updated) || a.key.localeCompare(b.key));
  const head = [
    "## Long-term memory",
    `${notes.length} note(s) in long/notes/. Recall is automatic: a note whose key or subject matches this task is included whole; otherwise the closest passages are included as labeled chunks.`,
  ].join("\n");
  if (!notes.length) return `${head}\n- (none yet)`;
  const lines: string[] = [];
  let used = head.length;
  for (const n of notes) {
    const line = `- ${n.key} [${n.subject}]${n.updated ? ` (${n.updated.slice(0, 10)})` : ""}: ${n.text.split("\n")[0]!.slice(0, 100)}`;
    if (used + line.length + 1 > maxChars && lines.length) break;
    lines.push(line);
    used += line.length + 1;
  }
  const more = notes.length - lines.length;
  if (more > 0) lines.push(`- (+${more} more; older notes are still searched by content)`);
  return [head, ...lines].join("\n");
}

/** Long notes whose key or subject appears in the task text; full text, not only the index line. */
export function relevantNotes(text: string, limit = 3): LongNote[] {
  const hay = text.toLowerCase();
  const tokens = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter((t) => t.length >= 3);
  return longNotes()
    .map((n) => {
      const names = [...new Set([...tokens(n.key), ...tokens(n.subject), n.subject.toLowerCase(), n.key.toLowerCase()])].filter(Boolean);
      const score = names.filter((name) => hay.includes(name)).length;
      return { n, score };
    })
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

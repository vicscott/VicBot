import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { db } from "../store";
import type { Task } from "../types";

export const WORKSPACE_FILES_META = "workspaceFiles";
export const CUSTOM_CWD_META = "customCwd";

const MAX_WORKSPACE_FILES = 24;
const WORKSPACE_HORIZON_MS = 30 * 24 * 60 * 60_000;

const IGNORED_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".vicbot",
  ".nextflow",
  ".DS_Store",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  "dist",
  "build",
  "target",
  "work",
  ".cache",
]);

const FILE_EXTS =
  "py|ts|tsx|js|jsx|mjs|cjs|nf|config|sh|bash|zsh|r|rmd|pl|pm|rs|go|java|kt|scala|c|cc|cpp|cxx|h|hpp|sql|yml|yaml|toml|json|jsonl|md|rst|tsv|csv|bed|vcf|gtf|gff|gff3|fastq|fq|bam|sam|wdl|smk|env|ini|cfg|mk|cmake|txt|html|css|scss|vue|svelte|ipynb|dockerfile";

const FILE_RE = new RegExp(
  String.raw`(?:^|[\s\`'"(\[（【：:,;])((?:\.{0,2}\/)?[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_.-]+)*\.(?:${FILE_EXTS}))(?=$|[\s\`'"),:;。，；：！？）】」』\]])`,
  "gi",
);
const SNAKE_ID_RE = /(?:^|[\s`'"(\[（【：:,;/])([a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+)(?=$|[\s`'"),:;。，；：！？）】」』\]/.])/g;
const FLAG_RE = /(?:^|[\s`'"(\[（【：:,;])(--[a-zA-Z][a-zA-Z0-9-]{2,31})(?=$|[\s`'"),:;。，；：！？）】」』\]=])/g;

function stripUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, " ");
}

/** Explicit code/config/data filenames mentioned in text, normalized to lowercase. */
export function explicitFileNames(text: string): string[] {
  const clean = stripUrls(text);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const norm = value.replace(/^\.\//, "").trim().toLowerCase();
    if (!norm || norm.length > 120 || /^\d+\.\d+$/.test(norm) || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const m of clean.matchAll(FILE_RE)) {
    const raw = m[1]!;
    add(raw);
    const base = basename(raw);
    if (base !== raw) add(base);
    if (out.length >= 24) break;
  }
  return out;
}

/** High-specificity identifiers (filenames, stems, snake_case project/script names, CLI flags). */
export function strongIdentifiers(text: string): string[] {
  const clean = stripUrls(text);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const norm = value.trim().toLowerCase();
    if (!norm || norm.length < 3 || norm.length > 120 || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const file of explicitFileNames(clean)) {
    add(file);
    const base = basename(file);
    const dot = base.lastIndexOf(".");
    if (dot >= 3) add(base.slice(0, dot));
  }
  for (const m of clean.matchAll(SNAKE_ID_RE)) add(m[1]!);
  for (const m of clean.matchAll(FLAG_RE)) add(m[1]!);
  return out.slice(0, 32);
}

/** Bounded read-only listing of top-level + depth-2 workspace files (never follows symlinks). */
export function scanWorkspaceFiles(cwd: string, limit = MAX_WORKSPACE_FILES): string[] {
  if (!cwd || !existsSync(cwd)) return [];
  const files: string[] = [];
  const subdirs: string[] = [];
  try {
    const entries = readdirSync(cwd, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        files.push(entry.name);
        if (files.length >= limit) return files;
      } else if (entry.isDirectory() && subdirs.length < 8) {
        subdirs.push(entry.name);
      }
    }
    for (const sub of subdirs) {
      if (files.length >= limit) break;
      try {
        const children = readdirSync(join(cwd, sub), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const child of children) {
          if (IGNORED_NAMES.has(child.name) || child.name.startsWith(".") || child.isSymbolicLink()) continue;
          if (!child.isFile()) continue;
          files.push(`${sub}/${child.name}`);
          if (files.length >= limit) break;
        }
      } catch {
        // Ignore unreadable subdirectories.
      }
    }
  } catch {
    return [];
  }
  return files;
}

/** True when a workspace folder has no user-visible files or subdirectories (ignoring `.vicbot`). */
export function isWorkspaceEmpty(cwd: string): boolean {
  if (!cwd || !existsSync(cwd)) return true;
  try {
    const entries = readdirSync(cwd);
    return !entries.some((name) => name !== ".vicbot" && name !== ".DS_Store");
  } catch {
    return true;
  }
}

export function parseWorkspaceFiles(meta: Record<string, string> | undefined): string[] {
  const raw = meta?.[WORKSPACE_FILES_META];
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 160).slice(0, MAX_WORKSPACE_FILES);
  } catch {
    return [];
  }
}

/** Persist a bounded index of workspace files on the root task for fast framing and context rosters. */
export function recordWorkspaceFiles(task: Task): string[] {
  if (task.meta[CUSTOM_CWD_META] !== "1" && task.route !== "build" && task.role !== "build") return parseWorkspaceFiles(task.meta);
  const files = scanWorkspaceFiles(task.cwd);
  if (!files.length) return parseWorkspaceFiles(task.meta);
  const store = db();
  const root = task.rootId === task.id ? task : (store.task(task.rootId) ?? task);
  const serialized = JSON.stringify(files);
  if (root.meta[WORKSPACE_FILES_META] !== serialized) {
    store.patchTask(root.id, { meta: { ...root.meta, [WORKSPACE_FILES_META]: serialized } });
  }
  return files;
}

/** All known filenames for a task (cached workspace index + contract artifacts + live fallback). */
export function taskWorkspaceFiles(task: Task): string[] {
  const cached = parseWorkspaceFiles(task.meta);
  const live =
    !cached.length && (task.meta[CUSTOM_CWD_META] === "1" || task.route === "build" || task.role === "build")
      ? scanWorkspaceFiles(task.cwd)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const file of [...cached, ...live, ...task.contract.artifacts]) {
    const norm = file.replace(/^\.\//, "").trim();
    if (!norm || seen.has(norm.toLowerCase())) continue;
    seen.add(norm.toLowerCase());
    out.push(norm);
    if (out.length >= MAX_WORKSPACE_FILES) break;
  }
  return out;
}

export interface WorkspaceMatch {
  task: Task;
  matchedFiles: string[];
}

/**
 * Find recent root conversations whose workspace owns one or more filenames explicitly named in `text`.
 * Used both to boost triage recall and to stop silent workspace splits into empty folders.
 */
export function findWorkspaceMatches(text: string, excludeId?: string, now = Date.now()): WorkspaceMatch[] {
  const wanted = explicitFileNames(text);
  if (!wanted.length) return [];
  const wantedSet = new Set(wanted);
  const roots = db()
    .tasks(200)
    .filter((t) => !t.parentId && t.id !== excludeId && t.status !== "cancelled" && !t.meta.mergedInto && now - t.updatedAt < WORKSPACE_HORIZON_MS);
  const matches: WorkspaceMatch[] = [];
  for (const task of roots) {
    const files = taskWorkspaceFiles(task);
    if (!files.length) continue;
    const matchedFiles: string[] = [];
    for (const file of files) {
      const lower = file.toLowerCase();
      const base = basename(lower);
      if (wantedSet.has(lower) || wantedSet.has(base)) matchedFiles.push(file);
    }
    if (matchedFiles.length) matches.push({ task, matchedFiles });
  }
  return matches
    .sort((a, b) => b.matchedFiles.length - a.matchedFiles.length || Number(b.task.route === "build") - Number(a.task.route === "build") || b.task.updatedAt - a.task.updatedAt)
    .slice(0, 3);
}

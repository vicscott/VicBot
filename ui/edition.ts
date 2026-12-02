import type { Task } from "../src/types";

/**
 * Daily vs Work interface editions.
 *
 * Both editions share the same host memory, Library, profile and domain packs.
 * - Daily (default): consumer-first Home with zero working-folder friction.
 * - Work: project-oriented view anchored to an explicit working folder (`cwd`),
 *   grouping conversations and files by project directory.
 */

export type Edition = "daily" | "work";

export interface ProjectEntry {
  path: string;
  label: string;
  taskCount: number;
  activeCount: number;
  lastTouched: number;
  saved: boolean;
}

const EDITION_KEY = "vicbot.edition";
const ACTIVE_PROJECT_KEY = "vicbot.work.active";
const SAVED_PROJECTS_KEY = "vicbot.work.projects";
const MAX_SAVED_PROJECTS = 24;
const ACTIVE_STATUSES = new Set<Task["status"]>(["queued", "working", "verifying", "waiting_child", "waiting_input", "waiting_approval", "needs_route"]);

/** Trims whitespace and trailing slashes (preserving root `/` and `~/...`). */
export function normalizeDirPath(raw: string): string {
  const clean = raw.trim().replace(/\\/g, "/");
  if (!clean) return "";
  if (clean === "/" || clean === "~") return clean;
  return clean.replace(/\/+$/, "");
}

/** Human-readable folder name for chips and headers. */
export function projectLabel(dir: string): string {
  const norm = normalizeDirPath(dir);
  if (!norm) return "";
  if (norm === "/" || norm === "~") return norm;
  const parts = norm.split("/").filter(Boolean);
  return parts.at(-1) || norm;
}

/** True when a root conversation belongs to an explicit project working directory. */
export function isWorkTask(task: Pick<Task, "meta"> | null | undefined): boolean {
  return task?.meta?.customCwd === "1";
}

/** Whether a root conversation belongs in the current edition (and selected project filter). */
export function taskMatchesEdition(
  task: Pick<Task, "meta" | "cwd">,
  edition: Edition,
  activeProject: string,
): boolean {
  const work = isWorkTask(task);
  if (edition === "daily") return !work;
  if (!work) return false;
  const target = normalizeDirPath(activeProject);
  if (!target) return true;
  return normalizeDirPath(task.cwd) === target;
}

/**
 * Merges explicitly saved project folders with folders discovered from existing project tasks,
 * ordered by most recent activity then saved order.
 */
export function collectProjects(tasks: Iterable<Task>, savedDirs: readonly string[]): ProjectEntry[] {
  const map = new Map<string, ProjectEntry>();
  const savedSet = new Set(savedDirs.map(normalizeDirPath).filter(Boolean));
  for (const dir of savedSet) {
    map.set(dir, {
      path: dir,
      label: projectLabel(dir),
      taskCount: 0,
      activeCount: 0,
      lastTouched: 0,
      saved: true,
    });
  }
  for (const t of tasks) {
    if (t.parentId || t.status === "cancelled" || t.meta.mergedInto || !isWorkTask(t)) continue;
    const dir = normalizeDirPath(t.cwd);
    if (!dir) continue;
    const prev = map.get(dir);
    const active = ACTIVE_STATUSES.has(t.status) ? 1 : 0;
    if (prev) {
      prev.taskCount += 1;
      prev.activeCount += active;
      if (t.updatedAt > prev.lastTouched) prev.lastTouched = t.updatedAt;
    } else {
      map.set(dir, {
        path: dir,
        label: projectLabel(dir),
        taskCount: 1,
        activeCount: active,
        lastTouched: t.updatedAt,
        saved: savedSet.has(dir),
      });
    }
  }
  return [...map.values()].sort((a, b) => b.lastTouched - a.lastTouched || a.label.localeCompare(b.label));
}

// ── browser preference store ──────────────────────────────────────────────

function loadEdition(): Edition {
  try {
    return localStorage.getItem(EDITION_KEY) === "work" ? "work" : "daily";
  } catch {
    return "daily";
  }
}

function loadActiveProject(): string {
  try {
    return normalizeDirPath(localStorage.getItem(ACTIVE_PROJECT_KEY) ?? "");
  } catch {
    return "";
  }
}

function loadSavedProjects(): string[] {
  try {
    const raw = localStorage.getItem(SAVED_PROJECTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string").map(normalizeDirPath).filter(Boolean).slice(0, MAX_SAVED_PROJECTS);
  } catch {
    return [];
  }
}

let currentEdition: Edition = loadEdition();
let currentProject: string = loadActiveProject();
let savedProjects: string[] = loadSavedProjects();
const listeners = new Set<() => void>();

function notify(): void {
  applyEditionAttr();
  for (const fn of listeners) fn();
}

export function applyEditionAttr(): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.edition = currentEdition;
}

export function getEdition(): Edition {
  return currentEdition;
}

export function isWorkEdition(): boolean {
  return currentEdition === "work";
}

export function setEdition(next: Edition): void {
  if (next === currentEdition) return;
  currentEdition = next;
  try {
    localStorage.setItem(EDITION_KEY, next);
  } catch {}
  notify();
}

export function getActiveProject(): string {
  return currentProject;
}

export function getSavedProjects(): readonly string[] {
  return savedProjects;
}

export function setActiveProject(rawDir: string, opts: { save?: boolean } = { save: true }): string {
  const dir = normalizeDirPath(rawDir);
  currentProject = dir;
  try {
    if (dir) localStorage.setItem(ACTIVE_PROJECT_KEY, dir);
    else localStorage.removeItem(ACTIVE_PROJECT_KEY);
  } catch {}
  if (dir && opts.save !== false) {
    savedProjects = [dir, ...savedProjects.filter((p) => p !== dir)].slice(0, MAX_SAVED_PROJECTS);
    try {
      localStorage.setItem(SAVED_PROJECTS_KEY, JSON.stringify(savedProjects));
    } catch {}
  }
  notify();
  return dir;
}

export function removeSavedProject(rawDir: string): void {
  const dir = normalizeDirPath(rawDir);
  savedProjects = savedProjects.filter((p) => p !== dir);
  try {
    localStorage.setItem(SAVED_PROJECTS_KEY, JSON.stringify(savedProjects));
  } catch {}
  if (currentProject === dir) {
    currentProject = "";
    try {
      localStorage.removeItem(ACTIVE_PROJECT_KEY);
    } catch {}
  }
  notify();
}

export function onEditionChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

import { createHash } from "node:crypto";
import { contentHash } from "./hash";
import { redactCredentials } from "./log";
import { db } from "./store";
import type { MemoryArea, MemoryCandidate, MemoryOrigin, MemoryRevision, MemoryWrite, Task } from "./types";
import { facts, longNotes, memoryDir, projectForTask, projectIdForLabel, rebuildManifest, remember, writeAtomic } from "./wake/memory";
import { basename, join } from "node:path";
import { existsSync, readFileSync } from "node:fs";

export interface MemoryActor {
  device: string;
  scope: string;
}

const REMEMBER = /^(?:(?:请\s*)?(?:帮我\s*)?(?:记住|记下|记一下|存到记忆|保存到记忆)|(?:please\s+)?(?:remember(?:\s+(?:that|this)\b|\s*:)|keep\s+in\s+mind\b|don['’]?t\s+forget\b))/iu;
const RECALL_QUESTION = /[?？]\s*$|^(?:请\s*)?(?:记住了|记下了)|^(?:please\s+)?remember\s+that\s+(?:time|day)\b/iu;

function stagedWrites(value: unknown): MemoryWrite[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is MemoryWrite =>
    !!entry && typeof entry === "object" &&
    typeof (entry as MemoryWrite).key === "string" &&
    !!(entry as MemoryWrite).key.trim() &&
    typeof (entry as MemoryWrite).text === "string" &&
    !!(entry as MemoryWrite).text.trim() &&
    ((entry as MemoryWrite).scope === "short" || (entry as MemoryWrite).scope === "long"),
  );
}

/** Only an explicit request from the person is committed as their own words before execution. */
export function personMemoryRequest(task: Task, text: string): MemoryWrite | null {
  const request = text.trim();
  if (!REMEMBER.test(request) || RECALL_QUESTION.test(request)) return null;
  const body = request.slice(0, 2000);
  const preference = /(?:偏好|以后|总是|每次|喜欢|习惯|prefer|always|from now on)/iu.test(text);
  return {
    key: `person-${contentHash(body).slice(0, 16)}`,
    subject: task.title || "Person's own words",
    text: body,
    scope: /(?:这次|本轮|先记着|this (?:turn|conversation)|for now)/iu.test(text) ? "short" : "long",
    visibility: preference ? "global" : "project",
    area: areaFor(task, { key: "person", text: body, scope: "long" }, body),
    origin: "person",
    recall: true,
  };
}

function areaFor(task: Task | null, write: MemoryWrite, text: string): MemoryArea {
  if (write.area === "general" || write.area === "research" || write.area === "life") return write.area;
  if (/(?:续租|租房|房东|旅行|机票|酒店|健身|食谱|家人|生活|lease|landlord|flight|hotel|workout|recipe)/iu.test(text)) return "life";
  if (/(?:论文|文献|科研|研究|实验|数据集|paper|research|study|dataset|experiment)/iu.test(text)) return "research";
  if (task?.meta.research === "1" || task?.meta.kind === "article") return "research";
  return "general";
}

export function commitPersonMemory(task: Task, text: string, actor: MemoryActor, sourceRef: string): string[] {
  const write = personMemoryRequest(task, text);
  if (!write) return [];
  const project = projectForTask(task).id;
  if (write.scope === "long" && longNotes().some((note) =>
    note.key === write.key &&
    note.text === write.text &&
    note.visibility === write.visibility &&
    (write.visibility === "global" || note.project === project),
  )) return [];
  if (write.scope === "short" && facts(task.id).includes(`${write.key}:`)) return [];
  return commitMemory(task.id, [write], actor, { origin: "person", sourceRef, requireDone: false });
}

function oneLine(text: string, max: number): string {
  return redactCredentials(text).replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, max);
}

function candidateDetails(task: Task, write: MemoryWrite) {
  const text = redactCredentials(write.text.trim()).slice(0, 2000);
  const area = areaFor(task, write, text);
  const visibility = write.visibility === "global" ? "global" as const : "project" as const;
  const project = write.project ? projectIdForLabel(write.project) : projectForTask(task);
  const identity = JSON.stringify([visibility === "global" ? "global" : project.id, area, text.replace(/\s+/g, " ")]);
  const id = `mc_${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
  return { id, text, area, visibility, project };
}

export function memoryProposalDecision(task: Task, write: MemoryWrite): "accept" | "reject" | null {
  const { id } = candidateDetails(task, write);
  return db().memoryCandidateDecision(id);
}

function proposeLongMemory(task: Task, write: MemoryWrite, origin: MemoryOrigin, sourceRef: string): void {
  const { id, text, area, visibility, project } = candidateDetails(task, write);
  const key = oneLine(write.key, 120);
  if (!key || !text || write.recall === false) return;
  const source = oneLine(sourceRef, 300) || task.id;
  const candidate: MemoryCandidate = {
    id, taskId: task.id, createdAt: Date.now(),
    write: {
      key, subject: oneLine(write.subject ?? key, 120), text, scope: "long", visibility,
      project: write.project ? project.label : undefined, area, origin, sourceRef: source,
    },
  };
  if (db().putMemoryCandidate(candidate)) {
    db().event(task.id, null, { kind: "memory", action: "candidate", id, key, origin, area, source: task.id });
  }
}

export function reviewMemoryCandidate(
  id: string,
  review: { action: "accept" | "reject"; text?: string; area?: MemoryArea; visibility?: "project" | "global" },
  actor: MemoryActor,
): void {
  const store = db();
  store.tx(() => {
    const candidate = store.memoryCandidate(id);
    if (!candidate) return null;
    const { taskId, write } = candidate;
    const rowId = /^row:(\d+)$/.exec(write.sourceRef)?.[1];
    const row = rowId ? store.threadRow(Number(rowId)) : null;
    const resolvedTaskId = row?.taskId ?? taskId;
    const task = store.task(resolvedTaskId);
    let savedKey: string | null = null;
    if (review.action === "accept") {
      if (!task) throw new Error("the source conversation is unavailable");
      const text = redactCredentials((review.text ?? write.text).trim()).slice(0, 2000);
      if (!text) throw new Error("the memory text is empty");
      const visibility = review.visibility ?? write.visibility;
      const area = review.area ?? write.area;
      const project = visibility === "global" ? "global" : write.project ? projectIdForLabel(write.project).id : projectForTask(task).id;
      const notes = longNotes().filter((note) => note.project === project && note.visibility === visibility);
      const identical = notes.find((note) => note.text.trim() === text && note.area === area && note.recall);
      savedKey = identical?.key ?? (notes.some((note) => note.key === write.key) ? `${write.key.slice(0, 90)}-${id.slice(3, 19)}` : write.key);
      if (!identical) {
        if (notes.some((note) => note.key === savedKey)) throw new Error("an existing memory has this key");
        const origin = text === write.text ? write.origin ?? "model" : "person";
        const paths = commitMemory(resolvedTaskId, [{ ...write, key: savedKey, text, area, visibility }], actor, {
          origin, sourceRef: write.sourceRef, requireDone: false, approved: true,
        });
        if (!paths.length || !longNotes().some((note) => note.id === basename(paths[0]!, ".md") && note.text.trim() === text && note.recall)) {
          throw new Error("the memory could not be saved");
        }
      }
    }
    const source = write.sourceRef.startsWith("library:") ? store.savedSource(write.sourceRef.slice(8)) : null;
    if (source?.articleMemory?.status === "review" && source.articleMemory.key === write.key) {
      const { saveArticleMemoryState } = require("./article-memory") as typeof import("./article-memory");
      saveArticleMemoryState(source, {
        status: savedKey ? "saved" : "not_requested", key: savedKey,
        updatedAt: Date.now(), verifiedAt: null, queries: [], error: null,
      });
    }
    store.resolveMemoryCandidate(id, review.action);
    store.ledger({ taskId: resolvedTaskId, runId: null, action: `memory.candidate.${review.action}`, initiator: "person", device: actor.device, detail: { id } });
  });
}

export function commitMemory(taskId: string, writes: MemoryWrite[], actor: MemoryActor, opts: { origin?: MemoryOrigin; sourceRef?: string; requireDone?: boolean; approved?: boolean } = {}): string[] {
  const task = db().task(taskId);
  const requireDone = opts.requireDone ?? true;
  if (requireDone && (!task || task.status !== "done")) return [];
  const committed: string[] = [];
  for (const write of writes) {
    if (!write.text.trim()) continue;
    const visibility = write.visibility ?? (write.scope === "long" ? "project" : write.visibility);
    const origin = opts.origin ?? "model";
    const sourceRef = write.sourceRef ?? opts.sourceRef ?? taskId;
    if (write.scope === "long" && origin !== "person" && !opts.approved) {
      if (task) proposeLongMemory(task, write, origin, sourceRef);
      continue;
    }
    const path = remember(taskId, {
      ...write,
      visibility,
      area: areaFor(task, write, write.text),
      origin,
      sourceRef,
      recall: write.recall !== false,
    });
    if (path) {
      committed.push(path);
      db().event(taskId, null, {
        kind: "memory",
        action: "commit",
        id: write.scope === "long" ? basename(path, ".md") : write.key,
        key: write.key,
        origin,
        area: areaFor(task, write, write.text),
        source: taskId,
        ...(sourceRef ? { reason: sourceRef } : {}),
      });
    }
  }
  if (committed.length) {
    db().ledger({ taskId, runId: null, action: "memory.commit", initiator: "person", device: actor.device, detail: { count: committed.length, origin: opts.origin ?? "model" } });
  }
  return committed;
}

/** Candidates wait in host-owned task meta until the producing work is accepted. */
export function stageMemory(task: Task, writes: MemoryWrite[], sourceRef: string, origin: MemoryOrigin = "model"): void {
  const current = db().task(task.id) ?? task;
  let previous: MemoryWrite[] = [];
  try {
    previous = stagedWrites((JSON.parse(current.meta.pendingMemory ?? "{}") as { writes?: unknown }).writes);
  } catch {}
  const merged = new Map<string, MemoryWrite>();
  for (const write of [...previous, ...stagedWrites(Array.isArray(writes) ? writes : [])]) {
    if (!write.text.trim()) continue;
    const fromPrevious = previous.includes(write);
    const normalized = {
      ...write, text: redactCredentials(write.text).slice(0, 2000),
      origin: fromPrevious && write.origin === "plugin" ? "plugin" as const : origin,
      sourceRef: fromPrevious || origin === "plugin" ? write.sourceRef ?? sourceRef : sourceRef,
      recall: write.recall !== false,
    };
    const project = normalized.visibility === "global" ? "global" : normalized.project ?? projectForTask(current).id;
    merged.set(JSON.stringify([normalized.key, normalized.scope, project]), normalized);
  }
  const accepted = [...merged.values()];
  if (!accepted.length) {
    if (!current.meta.pendingMemory) return;
    const meta = { ...current.meta };
    delete meta.pendingMemory;
    db().patchTask(task.id, { meta });
    return;
  }
  db().patchTask(task.id, { meta: { ...current.meta, pendingMemory: JSON.stringify({ writes: accepted, origin, sourceRef }) } });
}

export function commitStagedMemory(taskId: string, actor: MemoryActor): string[] {
  const task = db().task(taskId);
  if (!task?.meta.pendingMemory || task.status !== "done") return [];
  let pending: { writes?: MemoryWrite[]; origin?: MemoryOrigin; sourceRef?: string };
  try {
    pending = JSON.parse(task.meta.pendingMemory) as typeof pending;
  } catch {
    const meta = { ...task.meta };
    delete meta.pendingMemory;
    db().patchTask(taskId, { meta });
    return [];
  }
  const writes = stagedWrites(pending.writes);
  const committed = writes.flatMap((write) => commitMemory(taskId, [write], actor, {
    origin: write.origin === "plugin" || pending.origin === "plugin" && !write.origin ? "plugin" : "model",
    sourceRef: pending.sourceRef,
  }));
  const meta = { ...task.meta };
  delete meta.pendingMemory;
  db().patchTask(taskId, { meta });
  return committed;
}

function notePath(id: string): string | null {
  const note = longNotes().find((item) => item.id === id);
  return note ? join(memoryDir(), "long", "notes", `${note.id}.md`) : null;
}

function replaceMeta(raw: string, values: Record<string, string>): string {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  if (!match) throw new Error("this memory note has no editable metadata");
  const lines = match[1]!.split("\n").map((line) => {
    const at = line.indexOf(":");
    if (at < 0) return line;
    const key = line.slice(0, at).trim();
    return values[key] === undefined ? line : `${key}: ${values[key]}`;
  });
  for (const [key, value] of Object.entries(values)) if (!lines.some((line) => line.startsWith(`${key}:`))) lines.push(`${key}: ${value}`);
  return `---\n${lines.join("\n")}\n---\n${raw.slice(match[0].length)}`;
}

function revise(id: string, values: Record<string, string>, text: string | null, actor: MemoryActor, actions: MemoryRevision["action"] | MemoryRevision["action"][]): void {
  const path = notePath(id);
  if (!path) throw new Error("no such memory note");
  const current = readFileSync(path, "utf8");
  const changed = [...new Set(Array.isArray(actions) ? actions : [actions])];
  const action = changed[0]!;
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(current);
  if (!match) throw new Error("this memory note has no editable metadata");
  const body = text === null ? current.slice(match[0].length) : `${text.trim().slice(0, 2000)}\n`;
  const history = join(memoryDir(), "long", "history", `${id}.md`);
  const prior = existsSync(history) ? readFileSync(history, "utf8") : "";
  const at = new Date().toISOString();
  writeAtomic(history, prior + changed.map((entry) => `## ${at} · ${entry} by ${actor.device}\n\n${current.trim()}\n\n`).join(""));
  writeAtomic(path, replaceMeta(current.slice(0, match[0].length) + body, { ...values, updated: new Date().toISOString(), version: String(Number(/version:\s*(\d+)/.exec(current)?.[1] ?? 1) + 1) }));
  const revised = readFileSync(path, "utf8");
  const source = /^source:\s*(\S+)/m.exec(current)?.[1] ?? "";
  const taskId = db().task(source) ? source : null;
  for (const entry of changed) db().ledger({ taskId, runId: null, action: `memory.${entry}`, initiator: "person", device: actor.device, detail: { id, ...values } });
  const origin = /^origin:\s*(.+)$/m.exec(revised)?.[1];
  const area = /^area:\s*(.+)$/m.exec(revised)?.[1];
  db().event(taskId ?? "", null, { kind: "memory", action: action === "correct" ? "correct" : "recall-control", id, key: /^key:\s*(.+)$/m.exec(revised)?.[1] ?? id, origin: origin === "person" || origin === "plugin" ? origin : "legacy", area: area === "research" || area === "life" ? area : "general", source, reason: changed.map((entry) => `memory.${entry}`).join(", ") });
  rebuildManifest();
  const note = longNotes().find((item) => item.id === id);
  if (note) {
    const { notifyMemoryRevision } = require("./capabilities/registry") as typeof import("./capabilities/registry");
    notifyMemoryRevision(note);
  }
}

export function correctMemory(id: string, text: string, actor: MemoryActor): void {
  if (!text.trim()) throw new Error("the corrected memory is empty");
  revise(id, { origin: "person", recall: "true" }, text, actor, "correct");
}

export function memoryRevisions(id: string): MemoryRevision[] {
  const note = longNotes().find((item) => item.id === id);
  if (!note) throw new Error("no such memory note");
  try {
    const raw = readFileSync(join(memoryDir(), "long", "history", `${note.id}.md`), "utf8");
    const revisions: MemoryRevision[] = [];
    for (const match of raw.matchAll(/^## (.+?) · (correct|scope|recall|area) by (.+)$/gmu)) {
      const at = Date.parse(match[1]!);
      if (!Number.isFinite(at)) continue;
      revisions.push({ id: `${note.id}-${at}-${revisions.length}`, action: match[2] as MemoryRevision["action"], at, device: match[3]!, before: null, after: null });
    }
    return revisions.sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

export function controlMemory(id: string, patch: { recall?: boolean; visibility?: "project" | "global"; area?: MemoryArea }, actor: MemoryActor): void {
  const note = longNotes().find((item) => item.id === id);
  if (!note) throw new Error("no such memory note");
  const values: Record<string, string> = {};
  const actions: MemoryRevision["action"][] = [];
  if (patch.recall !== undefined) values.recall = String(patch.recall);
  if (patch.recall !== undefined && patch.recall !== note.recall) actions.push("recall");
  if (patch.visibility) {
    values.visibility = patch.visibility;
    const path = notePath(id);
    if (!path) throw new Error("no such memory note");
    const currentProject = /^project:\s*(.+)$/m.exec(readFileSync(path, "utf8"))?.[1];
    const sourceProject = note.source ? db().task(note.source) : null;
    const project = currentProject && currentProject !== "global"
      ? { id: currentProject, label: note.projectLabel }
      : sourceProject ? projectForTask(sourceProject) : { id: "general", label: "General" };
    values.project = patch.visibility === "global" ? "global" : project.id;
    values.projectLabel = patch.visibility === "global" ? "Global" : project.label;
    if (patch.visibility !== note.visibility) actions.push("scope");
  }
  if (patch.area) {
    values.area = patch.area;
    if (patch.area !== note.area) actions.push("area");
  }
  if (!actions.length) return;
  revise(id, values, null, actor, actions);
}

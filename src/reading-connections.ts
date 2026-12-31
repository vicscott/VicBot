import { ownerId, personalScope, projectScope } from "./recent-topic";
import { grantForTask } from "./context/scope";
import { paperRecallPlan, relatedPapers } from "./paper-recall";
import { db } from "./store";
import type { MemoryArea, SavedSource, Task } from "./types";
import { projectForTask, searchMemory } from "./wake/memory";
import { terms } from "./semantic";
import { clip, oneLine } from "./urls";

/**
 * Local associations are computed only after the independent reading has been saved.
 *
 * This function never edits the brief and never feeds a personal note into the model's reading.
 * It returns a short, deterministic inventory for the task view: the source evidence that grounds
 * the reading, the project and task it belongs to, and counts of personal material that may be
 * related. Every lookup is gated by the task's grant, so a conversation cannot see another
 * project's notes and a read-only device gets nothing.
 */
function queryClues(source: SavedSource): string[] {
  const reading = source.articleUnderstanding;
  if (!reading) return [];
  const paper = paperRecallPlan(reading);
  const groups: string[][] = [
    paper.queries.slice(0, 3),
    reading.summary ? [reading.summary] : [],
    reading.conclusions[0] ? [reading.conclusions[0].text] : [],
    (reading.entities ?? []).slice(0, 2).map((entity) => entity.name),
    reading.keywords.slice(0, 2),
    source.title?.trim() ? [source.title] : [],
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (let round = 0; round < 3 && out.length < 6; round += 1) {
    for (const group of groups) {
      const value = group[round];
      if (!value) continue;
      const text = clip(oneLine(value), 160).trim();
      const key = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
      if (key.length < 4 || seen.has(key)) continue;
      seen.add(key);
      out.push(text);
      if (out.length >= 6) break;
    }
  }
  return out;
}

function memoryAreas(source: SavedSource): MemoryArea[] {
  const primary = source.articleUnderstanding?.contentPrimary;
  if (primary === "paper" || primary === "review") return ["research"];
  // Practical notes (tutorials, lifestyle, travel, resources) are filed under general/life; a
  // research note is still visible because the memory reader always keeps general notes.
  if (primary) return ["general", "life"];
  return ["research", "general", "life"];
}

const TASK_TERM_STOP = new Set(["阅读", "文章", "内容", "任务", "笔记", "理解", "总结", "处理", "分析", "结果", "方法", "数据", "项目", "图文"]);

/** Same conversation or the same explicitly granted project only. Nothing else is even scored. */
function relatedTasks(task: Task, clues: readonly string[], projectAllowed: boolean, projectName: string): Array<{ id: string; title: string; shared: number }> {
  const wanted = new Set(
    clues.flatMap((clue) => terms(clue))
      .filter((term) => (term.length >= 3 || /^[\p{Script=Han}]{2}$/u.test(term)) && !TASK_TERM_STOP.has(term))
      .slice(0, 32),
  );
  if (!wanted.size) return [];
  const out: Array<{ id: string; title: string; shared: number }> = [];
  for (const candidate of db().tasks(500)) {
    if (candidate.id === task.id || candidate.status === "cancelled") continue;
    const inConversation = candidate.rootId === task.rootId;
    const inProject = projectAllowed && (candidate.meta.project ?? "") === projectName;
    if (!inConversation && !inProject) continue;
    const title = clip(oneLine(candidate.title || candidate.goal), 80);
    if (!title) continue;
    const own = new Set(terms(`${candidate.title}\n${candidate.goal}`));
    const shared = [...wanted].filter((term) => own.has(term));
    if (!shared.length || (shared.every((term) => term.length < 4) && shared.length < 2)) continue;
    out.push({ id: candidate.id, title, shared: shared.length });
  }
  return out.sort((left, right) => right.shared - left.shared || left.id.localeCompare(right.id)).slice(0, 3);
}

// The local inventory never enters an external lookup. Use only the subject
// of an opted-in, still-live note visible to this full, local Talk.
export function previewConnections(task: Task, source: SavedSource): string {
  if (task.meta.actorScope !== 'full' || task.meta.articleDelivery === 'save' || task.meta.workspaceOnly ||
      !/^(?:local|d_[\w-]+)$/u.test(task.meta.actorDevice ?? '') || task.meta.articleLookup !== '1') return '';
  try {
    const grant = grantForTask(task, 'full');
    if (!grant.knowledge || !grant.caps.read || !grant.caps.retrieve) return '';
    const project = projectForTask(task);
    const personal = grant.scopes.includes(personalScope(ownerId()));
    const allowedProject = !!task.meta.project && grant.scopes.includes(projectScope(task.meta.project));
    const query = [source.articleMetadata?.title, source.title, source.articleEvidence?.[0]?.text.slice(0,160)].filter(Boolean).join(' ');
    if (!query) return '';
    const hits = searchMemory(query, { project, limit: 2, areas: memoryAreas(source), allow: n => !!n.recall && !n.deleted &&
      n.sourceRef !== `library:${source.id}` && (n.visibility === 'global' ? personal : allowedProject && n.project === project.id) });
    const names = hits.map(({note}) => clip(oneLine(note.subject), 92)).filter(Boolean);
    const label = task.meta.articleLanguage === 'en' ? 'Related local notes for comparison' : '相关本地记忆（供对照）';
    return names.length ? `${label} ${names.join(' · ')}` : '';
  } catch { return ''; }
}

export function readingConnections(task: Task, source: SavedSource): string {
  const reading = source.articleUnderstanding;
  const scope = task.meta.actorScope;
  if (!reading || task.meta.articleDelivery === "save" || (scope !== "full" && scope !== "standard")) return "";
  const grant = grantForTask(task, scope);
  if (!grant.knowledge || !grant.caps.retrieve || !grant.caps.read) return "";
  const queries = queryClues(source);
  if (!queries.length) return "";
  const zh = reading.language === "zh";
  const project = projectForTask(task);
  const projectName = oneLine(task.meta.project ?? "");
  const projectLabel = clip(oneLine(task.meta.projectLabel ?? projectName), 80);
  const projectAllowed = !!projectName && grant.scopes.includes(projectScope(projectName));
  const personal = grant.scopes.includes(personalScope(ownerId()));
  const hits = new Set<string>();
  for (const query of queries) {
    for (const { note } of searchMemory(query, {
      limit: 3,
      project,
      areas: memoryAreas(source),
      allow: note => (personal || (note.visibility === "project" && note.project === project.id)) && note.sourceRef !== `library:${source.id}`,
    })) hits.add(note.id);
  }
  // Only a personal grant may look across the whole Library. A project/conversation grant may see
  // records filed by the same conversation, never an unrelated project's saved material.
  const candidates = personal
    ? db().savedSources(300)
    : db().savedSources(300).filter((candidate) => !!candidate.rootId && candidate.rootId === task.rootId);
  const matches = relatedPapers(source, candidates.filter((candidate) => candidate.id !== source.id));
  const tasks = relatedTasks(task, queries, projectAllowed, projectName);
  const evidenceCount = source.articleEvidence?.length ?? 0;
  if (!hits.size && !matches.length && !tasks.length && !projectAllowed) return "";

  const lines: string[] = [zh ? `检索依据　${queries.join(" · ")}` : `Search terms  ${queries.join(" · ")}`];
  if (evidenceCount) {
    lines.push(zh ? `原文证据　${evidenceCount} 段已保存（不是推断）` : `Source evidence  ${evidenceCount} saved excerpt(s), not inference`);
  }
  if (projectAllowed) lines.push(zh ? `所属项目　${projectLabel}` : `Project  ${projectLabel}`);
  const sourceTaskVisible = !!source.taskId && (personal || (!!source.rootId && source.rootId === task.rootId));
  if (source.taskId && sourceTaskVisible) lines.push(zh ? `来源任务　#${source.taskId}` : `Source task  #${source.taskId}`);
  if (hits.size || matches.length) {
    lines.push(zh ? "推断关联（非原文，需本人核对）" : "Inferred connections (not source text; for the person to verify)");
    if (hits.size) lines.push(zh ? `相关记忆 ${hits.size} 条` : `${hits.size} related memory note(s)`);
    for (const match of matches) lines.push(`${match.id} · ${match.reason}`);
  }
  if (tasks.length) {
    if (!hits.size && !matches.length) lines.push(zh ? "推断关联（非原文，需本人核对）" : "Inferred connections (not source text; for the person to verify)");
    for (const candidate of tasks) lines.push(zh ? `相关任务 #${candidate.id} · ${candidate.title}` : `Related task #${candidate.id} · ${candidate.title}`);
  }
  return lines.join("\n");
}

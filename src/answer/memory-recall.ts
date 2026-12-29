import { db } from "../store";
import { talkProjectMeta } from '../context/talk-project';
import type { Actor, IntakeOptions } from "../engine/tasks";
import type { SemanticPlan } from "../semantics/intake";
import { namedProject, projectForTask, projectIdForLabel, searchMemory, type LongNote } from "../wake/memory";

/**
 * Reading the person's own remembered facts is an owner read. A notify-only or external channel is
 * never allowed to borrow the owner's project notes through a question, even when it names the
 * project: the grant path narrows those turns, and this helper does not widen them again.
 */
const EXTERNAL_CHANNEL = /^(?:telegram|wechat|wecom-kf|feishu):/;

/**
 * The authorized person-authored notes that share this question's subject.
 *
 * Only the project the person names now (or the conversation's own project) is searched. A paused
 * or deleted note is filtered by `searchMemory`; nothing here reads a library, a task or a source.
 */
export function rememberedPersonNotes(
  text: string,
  plan: SemanticPlan,
  opts: IntakeOptions,
  actor: Actor,
): LongNote[] {
  if (actor.scope === "notify" || EXTERNAL_CHANNEL.test(actor.device)) return [];
  const contextId = plan.answerTaskId ?? plan.targetTaskId ?? opts.taskId ?? (!opts.fresh ? opts.context ?? null : null);
  const task = contextId ? db().task(contextId) : null;
  if(task?.meta.conversationOnly==='1' || task?.meta.workspaceOnly==='1')return [];
  const selected=task?.meta.projectBound==='1' ? task.meta : talkProjectMeta(opts.conversationId,actor);
  const bound=selected.projectBound==='1' ? projectForTask({cwd:'',meta:selected}) : null;
  if(bound && (actor.scope!=='full' || (task && task.meta.project!==bound.label)))return [];
  const named = bound ? null : namedProject(text);
  const project = bound ?? (named
    ? projectIdForLabel(named)
    : task
      ? projectForTask(task)
      : projectForTask({ cwd: opts.cwd ?? "", meta: {}, goal: text, title: text }));
  const query = [
    text,
    ...plan.understanding.entities.map((entity) => entity.text),
    ...(plan.understanding.personalQuery?.include.flat() ?? []),
  ].join(" ").trim().slice(0, 2_000);
  if (!query) return [];
  const allowed = (note: LongNote) => note.origin === "person" && !note.deleted && note.recall &&
    (note.visibility === "global" || note.project === project.id);
  try {
    const hits = searchMemory(query, { limit: 4, project, allow: allowed });
    if (hits.length || !named) return hits.map((hit) => hit.note);
    // Only unscoped legacy notes can use a textual project binding. Mentions of a
    // different project in a scoped note never grant access to that note.
    return searchMemory(query, {
      limit: 4,
      allow: (note) => note.origin === "person" && !note.deleted && note.recall &&
        note.project === "general" && namedProject(note.text) === named,
    }).map((hit) => hit.note);
  } catch {
    return [];
  }
}

/** A remembered fact is an answer to a quantity question only when the note states a quantity. */
const QUANTITY = /(?:\d|[一二三四五六七八九十百千万零两][个颗篇次年月日人项条份种台套张本门])/u;

/** The noun phrase the person asks a quantity of: “多少颗校准星”, “how many calibration stars”. */
function askedQuantity(text: string): string | null {
  const zh = /(?:多少|几)\s*([\p{L}\p{N}][^，。？?！!\s才可能可会要是在有需]{0,20})/u.exec(text)?.[1];
  if (zh) return zh.replace(/[呢吗啊呀了吧的]+$/u, "");
  const en = /\bhow\s+many\s+([a-z][a-z -]{0,40}?)(?=\s+(?:does|do|did|is|are|should|can|will|would|has|have|use|uses|my|in|on|for)\b|[?.,!]|$)/iu.exec(text)?.[1];
  return en?.trim() ?? null;
}

/**
 * Does this remembered note answer the quantity the plan asked for?
 *
 * The asked phrase is the strongest check: a note about a remembered calibration count answers a
 * question about that count, but it must not answer a saved-paper count about the same project.
 * When the question has no extractable phrase, every named concept must appear in the note; an
 * unqualified count is never answered from an unrelated remembered number.
 */
function answersCountQuestion(note: LongNote, plan: SemanticPlan, text: string): boolean {
  const asked = askedQuantity(text);
  if (asked) {
    const name = asked.normalize("NFKC").toLowerCase();
    return note.text.normalize("NFKC").toLowerCase().includes(name) ||
      note.subject.normalize("NFKC").toLowerCase().includes(name) ||
      note.key.normalize("NFKC").toLowerCase().includes(name);
  }
  const groups = (plan.understanding.personalQuery?.include ?? []).filter((group) =>
    group.some((term) => term.trim()));
  if (!groups.length) return false;
  return groups.every((group) => group.some((term) => {
    const value = term.trim().normalize("NFKC").toLowerCase();
    return !!value && (note.text.normalize("NFKC").toLowerCase().includes(value) ||
      note.subject.normalize("NFKC").toLowerCase().includes(value) ||
      note.key.normalize("NFKC").toLowerCase().includes(value));
  }));
}

const REMEMBER_PREFIX =
  /^(?:(?:请帮我|请帮忙|麻烦你|帮我|帮忙|麻烦|劳驾|请)\s*)*(?:(?:长期|永久|务必|一定|千万|永远)\s*)*(?:记住|记下|记一下|记录一下|记着|存到记忆|保存到记忆)\s*[：:，,]?\s*/u;
const CORRECTION_PREFIX =
  /^(?:(?:请帮我|请帮忙|麻烦你|帮我|帮忙|麻烦|劳驾|请)\s*)*(?:(?:我\s*)?(?:记错了|说错了|弄错了)[，,：:]?\s*)?(?:更正|纠正|改正|修正|修改|更新|替换)(?:一下)?(?:为|成|是|：|:|，|,)?\s*/u;

const REMEMBER_PREFIX_EN =
  /^(?:please\s+)?(?:remember(?:\s+(?:that|this))?\s*[:：]?|keep\s+in\s+mind(?:\s+that)?\s*[:：]?|don['’]?t\s+forget(?:\s+that)?\s*[:：]?)\s*/iu;

/** The remembered words as a statement, without the command verb that asked us to keep them. */
function rememberedStatement(note: LongNote): string {
  const body = note.text.trim()
    .replace(REMEMBER_PREFIX, "")
    .replace(REMEMBER_PREFIX_EN, "")
    .replace(CORRECTION_PREFIX, "")
    .trim();
  return (body || note.text.trim()).slice(0, 1_200);
}

export interface RememberedAnswer {
  reply: string;
  noteId: string;
}

/**
 * A count question answered from one remembered person note.
 *
 * This is a bounded host recall, not a semantic call: a model timeout cannot turn a fact the person
 * saved into "the Library is empty". The answer names the remembered statement so the person can see
 * exactly which memory answered.
 */
export function rememberedCountAnswer(
  text: string,
  plan: SemanticPlan,
  opts: IntakeOptions,
  actor: Actor,
): RememberedAnswer | null {
  for (const note of rememberedPersonNotes(text, plan, opts, actor)) {
    if (!QUANTITY.test(note.text) || !answersCountQuestion(note, plan, text)) continue;
    const body = rememberedStatement(note);
    if (!body) continue;
    return {
      noteId: note.id,
      reply: plan.language === "zh" ? `你之前让我记住：${body}` : `You asked me to remember: ${body}`,
    };
  }
  return null;
}

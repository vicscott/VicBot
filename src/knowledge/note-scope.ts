import { ownerId, personalScope, projectScope } from '../recent-topic';
import type { Grant } from '../context/scope';
import { db } from '../store';
import { projectForTask, projectIdForLabel, type LongNote } from '../wake/memory';

/** A project can be named after another project's stored id. For an explicit
 * selection the display label and stable identity must both agree. */
export function matchesSelectedProject(note: Pick<LongNote,'visibility'|'project'|'projectLabel'>, grant: Grant): boolean {
  if (!grant.taskId || note.visibility==='global') return true;
  const task = db().task(grant.taskId);
  if (task?.meta.projectBound!=='1') return true;
  return note.projectLabel===task.meta.project && note.project===projectForTask(task).id;
}

/** Project conversations use the full label. Folder notes have an independent
 * identity, even when their basename is identical to a named project. */
export function noteScope(note: Pick<LongNote,'visibility'|'project'|'projectLabel'>, user=ownerId()) {
  if(note.visibility==='global' || note.project==='general' || note.project==='global')return personalScope(user);
  const label=note.projectLabel;
  return projectScope(label && projectIdForLabel(label).id===note.project ? label : note.project);
}

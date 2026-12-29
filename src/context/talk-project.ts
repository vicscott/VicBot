import { db } from '../store';
import { projectIdForLabel } from '../wake/memory';
import type { Actor } from '../engine/tasks';

// A project is a user choice tied to the Talk, never a model prediction or
// a routing override supplied with a message. Preserve the whole label as
// identity even when a shorter project name occurs inside it.
export function talkProjectMeta(id:string|undefined,actor:Actor):Record<string,string> {
  if(!id)return {};
  const choice=db().db.query(`SELECT p.project FROM conversation_project p JOIN conversations c ON c.id=p.conversation_id
    WHERE c.id=? AND c.kind='standalone' AND c.owner_scope='workspace'`).get(id) as {project:string}|null;
  if(!choice)return {};
  if(actor.scope!=='full')throw Error('full scope required for a project Talk');
  const project=projectIdForLabel(choice.project);
  return {project:choice.project,projectId:project.id,projectLabel:project.label,projectBound:'1'};
}

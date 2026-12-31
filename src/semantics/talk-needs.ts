import type { TalkRequestSemantics } from '../answer/talk-semantic';
import { createHash } from 'node:crypto';

// Delivery deduplication uses messageDigest and deliberately ignores the actor.
// A reusable opening interpretation has to match both the speaker and the selection.
export function openingDigest(text:string,device:string|undefined,scope:string|undefined,project?:string) {
  return createHash('sha256').update(JSON.stringify([text.trim(),device,scope,project??null])).digest('hex');
}

/** Each quote must identify one position, disjoint from the other quote. */
export function distinctRequestSpans(message:string,subject:unknown,request:unknown):boolean {
  if (typeof subject!=='string' || typeof request!=='string' || !subject.trim() || !request.trim()) return false;
  const a=message.indexOf(subject),b=message.indexOf(request);
  return a>=0 && b>=0 && a===message.lastIndexOf(subject) && b===message.lastIndexOf(request) &&
    (a+subject.length<=b || b+request.length<=a);
}

/** One reading of the message. It never conveys a tool grant or confirms an action. */
export interface TalkNeeds extends TalkRequestSemantics {
  plugin: boolean;
  memory: boolean;
}

// A method preference does not authorize a read. Keep only the validated
// enum, never the raw wording, when freezing the request for rework.
export function requestedNoteMethod(values:Record<string,unknown>, message:string) {
  const {noteMethod:method,noteMethodSource:source}=values;
  if (values.recallEarlierConversation!==true || values.projectOverview ||
      (method!=='direct' && method!=='singleScript') || typeof source!=='string' ||
      !source.trim() || source.length>500 || !message.includes(source)) return;
  return method;
}

export function talkNeeds(value: unknown, message: string): TalkNeeds | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { plugin, memory, needsMaterial, refersToFile, wantsImage, conferenceSchedule, recallEarlierConversation, projectOverview } = value as Record<string,unknown>;
  if (typeof plugin !== 'boolean' || typeof memory !== 'boolean' || typeof needsMaterial !== 'boolean' ||
      typeof refersToFile !== 'boolean' || typeof wantsImage !== 'boolean' || typeof conferenceSchedule !== 'boolean' ||
      typeof recallEarlierConversation !== 'boolean' || ((refersToFile || wantsImage) && !needsMaterial)) return;
  const noteMethod=requestedNoteMethod(value as Record<string,unknown>,message);
  return { plugin, memory, needsMaterial, refersToFile, wantsImage, conferenceSchedule, recallEarlierConversation,
    ...(noteMethod ? {noteMethod} : {}),
    ...(recallEarlierConversation && typeof projectOverview==='string' && projectOverview.trim() ? {projectOverview:projectOverview.trim()} : {}) };
}

export function openingNeeds(raw: string | undefined, digest: string): TalkNeeds | undefined {
  if (!raw) return;
  try {
    const entry = JSON.parse(raw);
    if (entry?.digest !== digest) return;
    // This server-authored record is already bound to the request and actor.
    const parsed=talkNeeds(entry.needs,'');
    const method=entry.needs?.noteMethod;
    return parsed?.recallEarlierConversation && !parsed.projectOverview && (method==='direct' || method==='singleScript')
      ? {...parsed,noteMethod:method as 'direct'|'singleScript'} : parsed;
  } catch { return; }
}

/** Follow-up TalkNeeds additionally bound to the exact person thread row id, preventing cross-turn replay. */
export function turnNeedsForRow(raw: string | undefined, digest: string, rowId: number): TalkNeeds | undefined {
  if (!raw || !Number.isSafeInteger(rowId) || rowId <= 0) return;
  try {
    const entry = JSON.parse(raw);
    if (entry?.rowId !== rowId) return;
    return openingNeeds(raw, digest);
  } catch { return; }
}

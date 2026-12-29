import type { Grant } from '../context/scope';
import { flag } from '../flags';
import { projectScope } from '../recent-topic';
import { projectIdForLabel, recallableNotes } from '../wake/memory';
import { readablePages } from '../wiki';
import type { AssociativeEvidence } from './associative';
import { projectPassages } from './project-passages';

export interface ProjectVectorEntry {
  id: string;
  text: string;
  hit?: AssociativeEvidence;
}

/** Keep a quote and its locator together. IDs for document reads remain stable across chunks. */
function* passages(base: AssociativeEvidence, body: string, maxChars: number): Generator<ProjectVectorEntry> {
  const title = base.title.slice(0, 120);
  const width = Math.min(600, maxChars) - title.length - 1;
  if (width < 96) return;
  // A short concluding sentence can be diluted by the preceding passage. Keep its own locator.
  const conclusion = body.length > width ? /(?:[。！？]|[.!?]\s+)\s*([^。！？.!?\n]{12,180}[。！？.!?]?)\s*$/u.exec(body) : null;
  const tail = conclusion?.[1];
  const tailStart = tail ? body.lastIndexOf(tail) : -1;
  for (let start = 0; start < body.length;) {
    let end = Math.min(body.length, start + width);
    const paragraphBreak = body.indexOf('\n\n', start);
    if (paragraphBreak > start && paragraphBreak <= end) end = paragraphBreak;
    else if (end < body.length) {
      const text = body.slice(start, end);
      const boundary = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('。'), text.lastIndexOf('. '));
      if (boundary >= width * 0.6) end = start + boundary + 1;
      if (/[\uD800-\uDBFF]/.test(body[end-1]!)) end--;
    }
    const snippet = body.slice(start,end).trim();
    if (snippet) yield {
      id: `${base.id}#${start}`,
      text: `${title}\n${snippet}`,
      hit: { ...base, snippet, ref: `${base.ref}#chars=${start}-${end}` },
    };
    if (end === body.length) {
      if (tailStart > start && tailStart - start > 48) {
        start = tailStart;
        continue;
      }
      break;
    }
    if (end === paragraphBreak) {
      start = end + 2;
      continue;
    }
    start = end - 48;
    if (/[\uDC00-\uDFFF]/.test(body[start]!)) start--;
  }
}

function* wikiEntries(grant: Grant, scope: string, maxChars: number) {
  if (!flag('wiki.read')) return;
  const pages = readablePages(grant).filter(p => p.scope === scope && !p.partial && p.sources.length)
    .sort((a,b) => b.updated-a.updated || a.id.localeCompare(b.id));
  for (const page of pages) yield* passages({
    id: page.id, kind: 'wiki', title: page.title, snippet: '', scope, at: page.updated,
    ref: `${page.kind}/${page.slug}`, score: 0, why: [],
    evidence: {layer:'knowledge',record:'wiki',origin:'synthesis',version:page.version},
  }, page.body, maxChars);
}

function* noteEntries(scope: string, maxChars: number) {
  const named = projectIdForLabel(scope.slice(5));
  const project = scope.slice(5).startsWith('prj_') ? {id:scope.slice(5),label:scope.slice(5)} : named;
  const notes = recallableNotes('',project,note => !note.deleted && note.visibility === 'project' && note.area !== 'life' &&
    note.project !== 'general' && note.project !== 'global' && (projectScope(note.project) === scope ||
    (projectScope(note.projectLabel) === scope && project.id === note.project)));
  for (const note of notes) yield* passages({
    id: `note:${note.id}`, kind:'note', title: note.subject || note.key, snippet:'', scope,
    at: Date.parse(note.updated) || 0, ref:note.id, score:0, why:[],
    evidence:{layer:'memory',record:'note',origin:note.origin,version:note.version},
  }, note.text, maxChars);
}

/** New material classes require opt-in even on installations that already embed Wiki pages. */
export function projectDocuments(grant: Grant, scope: string, maxChars: number, limit: number) {
  const entries: ProjectVectorEntry[] = [];
  if (!grant.knowledge || !grant.caps.read || !grant.caps.retrieve || !scope.startsWith('proj:') || !grant.scopes.includes(scope)) return {entries,truncated:false};
  const enabled = new Set((process.env.VICBOT_QWEN_PROJECT_SOURCES ?? '').split(',').map(s=>s.trim()));
  const streams: Iterator<ProjectVectorEntry>[] = [wikiEntries(grant,scope,maxChars)];
  if (enabled.has('notes')) streams.push(noteEntries(scope,maxChars));
  if (enabled.has('papers')) streams.push(projectPassages(grant,scope,maxChars,limit+1)[Symbol.iterator]());
  // Round-robin so a long paper cannot consume the entire first document batch.
  while (streams.length) {
    for (let i=0;i<streams.length;) {
      const next = streams[i]!.next();
      if (next.done) { streams.splice(i,1); continue; }
      if (entries.length >= limit) return {entries,truncated:true};
      const entry = next.value;
      entries.push(entry.text.length > maxChars ? {...entry,text:entry.text.slice(0,maxChars)} : entry);
      i++;
    }
  }
  return {entries,truncated:false};
}

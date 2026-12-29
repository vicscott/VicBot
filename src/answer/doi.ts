import type { PaperLookupResult } from '../types';

/** Parse a single public identifier from the person's own message. No intent or authority is inferred. */
export function messageDoi(text: string): string | null {
  const ids = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s(（<【，。:：]|[\p{Script=Han}])(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?(10\.\d{4,9}\/[a-z0-9._;()/:+-]+)(?=$|[\s,!>，。！？、）】]|\?(?=\s|$)|[\p{Script=Han}])/giu)) {
    let id = match[1]!.toLowerCase().replace(/[.;:]+$/, '');
    while (id.endsWith(')') && id.split(')').length > id.split('(').length) id = id.slice(0,-1);
    if (id.length > 300 || id.endsWith('/') || id.includes('://')) return null;
    ids.add(id);
  }
  return ids.size === 1 ? [...ids][0]! : null;
}

export function exactPaper(result: PaperLookupResult, doi: string) {
  if (!result.exact || result.parsed.kind !== 'doi' || result.parsed.doi?.toLowerCase() !== doi) return null;
  return result.candidates.find(p => p.provider !== 'url' && p.match === 'doi' && p.doi?.toLowerCase() === doi) ?? null;
}

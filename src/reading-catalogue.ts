import type { ArticleRecord } from './types';
import type { ReadingSourceReceipt } from './reading-sources';
import type { FetchedPage } from './retrieval';

type Kind = 'person' | 'organization' | 'book';
type Clue = { kind: Kind; name: string; key: string; evidenceId: string };
const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');

/** Limit queries to short names printed in a public passage. Reject URL components,
 * sentence fragments, account identifiers and ungrounded model suggestions. */
export function catalogueClues(record: ArticleRecord): Clue[] {
  const clues = new Map<string,Clue>();
  for (const e of record.evidence.slice(0,32)) {
    const body = e.text.slice(0,44000).replace(/https?:\/\/\S+|\S+@\S+/giu, '');
    function add(kind: Kind, raw: string) {
      const name = raw.trim();
      if (!body.includes(name) || !/^[\p{L}][\p{L}\p{M} ·’'\-]{1,59}$/u.test(name) || name.split(/\s+/u).length > 7) return;
      const key = `${kind}:${normalize(name)}`;
      if (!clues.has(key)) clues.set(key,{kind,name,key,evidenceId:e.id});
    }
    for (const entity of record.understanding.entities ?? []) {
      if (!entity.evidenceIds.includes(e.id)) continue;
      if (entity.kind === 'person' || entity.kind === 'organization') add(entity.kind,entity.name);
    }
    if (record.understanding.authorEvidenceIds.includes(e.id)) {
      for (const name of record.understanding.affiliations) add('organization',name);
    }
    for (const m of body.matchAll(/(?:书名|书籍|著作|新书|一书|阅读|推荐书目|出版|著有)[：:\s]*《([^》\n]{2,60})》|《([^》\n]{2,60})》(?:一书|这本书)|\bBook(?: title)?:\s*[“"]([^”"\n]{2,60})[”"]/giu)) add('book',m[1] ?? m[2] ?? m[3]!);
    for (const m of body.matchAll(/(?:作者|研究者|作者姓名|教授)[：:]\s*([\p{Script=Han}]{2,5})(?=[，。；\s、]|$)|\b(?:Author|Professor|Dr\.)[: ]+([A-Z][a-z]+(?: [A-Z][a-z]+){1,3})(?=[.,;\n]|$)/gu)) add('person',m[1] ?? m[2]!);
    for (const m of body.matchAll(/(?:机构|单位|来自|就职于)[：:\s]*([\p{Script=Han}]{2,14}(?:大学|研究院|研究所|实验室))(?=[，。；\s、]|$)|\b(?:Affiliation|Institution):\s*([A-Z][a-z]+(?: (?:[A-Z][a-z]+|of)){0,4} (?:University|Institute|Laboratory))\b/gu)) add('organization',m[1] ?? m[2]!);
  }
  return [...clues.values()].slice(0,4);
}

/** A catalogue match is a lead. Never merge identities, cite descriptions as
 * body text or follow links supplied by arbitrary catalogue fields. */
export async function catalogueReceipt(clue: Clue, read: (url:string)=>Promise<FetchedPage>, zh:boolean): Promise<ReadingSourceReceipt> {
  const book = clue.kind === 'book';
  const base = book ? 'https://openlibrary.org/search.json' : `https://api.openalex.org/${clue.kind === 'person' ? 'authors' : 'institutions'}`;
  const params = new URLSearchParams(book ? { title:clue.name, limit:'4',fields:'key,title,first_publish_year' } : { search:clue.name, 'per-page':'4',select:'id,display_name' });
  const result: ReadingSourceReceipt = { key:clue.key, status:'failed', url:base, checkedAt:Date.now(), title:clue.name };
  const page = await read(`${base}?${params}`);
  if (page.blocked || page.error || page.status !== 200 || !page.text) return result;
  const data = JSON.parse(page.text);
  const rows: unknown = book ? data.docs : data.results;
  if (!Array.isArray(rows)) return result;
  const matches = rows.filter(row => {
    const title = book ? row?.title : row?.display_name;
    const id = book ? row?.key : row?.id;
    const pattern = book ? /^\/works\/OL\d+W$/u : clue.kind === 'person' ? /^https:\/\/openalex\.org\/A\d+$/u : /^https:\/\/openalex\.org\/I\d+$/u;
    return typeof title === 'string' && normalize(title) === normalize(clue.name) && typeof id === 'string' && pattern.test(id);
  });
  const row = matches.length === 1 ? matches[0] : null;
  if (!row) return {...result,status:'partial'};
  const url = book ? `https://openlibrary.org${row.key}` : row.id;
  const year = book && Number.isInteger(row.first_publish_year) && row.first_publish_year > 0 && row.first_publish_year <= new Date().getFullYear() ? ` (${row.first_publish_year})` : '';
  const level = book ? (zh ? '同名书目，未确认版本，未读全书' : 'Title match only, edition unconfirmed, book not read')
    : zh ? '同名档案，身份尚未确认' : 'Name match only, identity unconfirmed';
  return {...result,url,status:'partial',text:`${book ? 'Open Library' : 'OpenAlex'}${year} · ${level}`};
}

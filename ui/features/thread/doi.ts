import { exactPaper, messageDoi } from '../../../src/answer/doi';
import type { PaperLookupResult } from '../../../src/types';
import { api } from '../../core/connection';
import { h, tr, toast } from '../../core/dom';
import { action, dialog, outside } from '../../core/kit';
import { href } from '../../core/router';
import { citation, providerName } from '../library/words';
import { saveCandidate } from '../library/save-candidate';

export function doiAction(text: string) {
  const doi = messageDoi(text);
  if (!doi) return null;
  return action('small', tr('联网核对 DOI', 'Look up DOI online'), async () => {
    const result = await api<PaperLookupResult>('/v1/library/lookup', { body: { query: doi } });
    const paper = exactPaper(result, doi);
    if (!paper) return toast(tr('未找到 DOI 完全匹配的题录。没有保存。', 'No exact DOI match. Nothing was saved.'));
    const open = (id: string) => Object.assign(h('a', 'btn small', tr('已收藏，打开文献', 'Saved · Open in library')), { href: href('library', 'item', id) });
    const tools = h('div', 'tools');
    tools.append(paper.savedId ? open(paper.savedId) : action('small primary', tr('保存到文献库', 'Save to library'), async () => {
      const { item } = await saveCandidate(paper);
      tools.replaceChildren(open(item.id));
      toast(tr('已收藏，未标记已读。', 'Saved without marking as read.'));
    }));
    dialog(`DOI ${doi}`, h('p', '', outside(paper.url, paper.title)), h('p', '', citation(paper)),
      h('p', 'hint', providerName(paper.provider), tr(' · 仅核对题录，未读取全文。', ' · Metadata only. Full text was not read.')), tools);
  });
}

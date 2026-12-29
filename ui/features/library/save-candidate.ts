import type { PaperCandidate, SavedSource } from '../../../src/types';
import { api } from '../../core/connection';
import { foundVia } from './words';

/** Shared by Library and Talk. Only a person's explicit save click calls this. */
export function saveCandidate(paper: PaperCandidate) {
  const { provider, url, title, authors, year, venue, doi } = paper;
  return api<{ item: SavedSource; created: boolean; mergedBy?: string }>('/v1/library', {
    body: { url, ...(provider === 'url' ? {} : { title, metadataSource: provider }), authors, year, venue, doi, origin: 'manual', originDetail: foundVia(provider) },
  });
}

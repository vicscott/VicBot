import { cosine, type EmbeddingProvider } from '../semantic';

export const MISTRAL_EMBED = 'mistral-vibe-2/mistral-embed';
const dimensions = 1024;

/** The proxy is local, the model is external. Only the authorized recall path may supply text. */
export function magpieEmbedding(token: string, port = 3425, request: typeof fetch = fetch): EmbeddingProvider {
  if (!token || /\s/.test(token) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid Magpie configuration');
  return {
    id: MISTRAL_EMBED, dimensions, version: '1',
    async embed(input, _purpose, signal) {
      if (!input.length) return [];
      if (input.length > 32 || input.join('').length > 20000) throw Error('Embedding batch too large');
      const response = await request(`http://127.0.0.1:${port}/v1/embeddings`, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MISTRAL_EMBED, input, encoding_format: 'float' }),
      });
      if (!response.ok) { await response.body?.cancel(); throw Error(`Embedding HTTP ${response.status}`); }
      const result = await response.json() as { data: { index: number; embedding: number[] }[] };
      if (!Array.isArray(result.data) || result.data.length !== input.length) throw Error('Incomplete embedding batch');
      return result.data.sort((a,b) => a.index-b.index).map(({index, embedding}, i) => {
        if (index !== i || !Array.isArray(embedding) || embedding.length !== dimensions || !embedding.every(Number.isFinite)) throw Error('Invalid embedding');
        const norm = Math.hypot(...embedding);
        if (!norm || !Number.isFinite(norm)) throw Error('Invalid embedding norm');
        return Float32Array.from(embedding, x => x / norm);
      });
    },
  };
}

/** One metered request in a symmetric vector space. No text or vectors survive the turn. */
export async function projectSimilarities(query: string, entries: {id: string; scope: string; text: string}[], scopes: string[], maxChars: number, provider: EmbeddingProvider, reserve: () => string | null, signal: AbortSignal) {
  const scores = new Map<string, number>();
  const batch = [query.slice(0, 500)];
  const ids: string[] = [];
  let remaining = maxChars - batch[0]!.length;
  for (const entry of entries) {
    if (!entry.scope.startsWith('proj:') || !scopes.includes(entry.scope) || !entry.text.trim()) continue;
    const text = entry.text.slice(0, 340);
    if (remaining < text.length || ids.length >= 31) break;
    remaining -= text.length;
    batch.push(text);
    ids.push(entry.id);
  }
  if (!ids.length || signal.aborted || reserve()) return scores;
  const vectors = await provider.embed(batch, 'document', signal);
  signal.throwIfAborted();
  ids.forEach((id, i) => scores.set(id, Math.max(0, cosine(vectors[0]!, vectors[i+1]!))));
  return scores;
}

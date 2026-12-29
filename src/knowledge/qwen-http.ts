import type { EmbeddingProvider } from '../semantic';

export const QWEN_MODEL = 'Qwen3-VL-Embedding-8B';
const dimensions = 4096;
const instruction = 'Given a search query, retrieve relevant passages that answer the query.';

/** Operator-configured endpoint only. Never derive the destination from a message or document. */
export function qwenHttpEmbedding(endpoint: string, stillCurrent: () => boolean = () => true): EmbeddingProvider {
  const url = new URL(endpoint);
  const [first, second] = url.hostname.split('.').map(Number);
  const privateHost = ['127.0.0.1','[::1]'].includes(url.hostname) ||
    (/^100\.\d+\.\d+\.\d+$/.test(url.hostname) && first === 100 && second! >= 64 && second! <= 127);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && privateHost)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/v1/embeddings') {
    throw Error('Expected an HTTPS, loopback or private mesh embedding endpoint');
  }
  return {
    id: `${QWEN_MODEL}:${url.origin}`, version: 'query-instruction-v1', dimensions,
    async embed(texts, purpose, signal) {
      if (!texts.length) return [];
      if (texts.length > 32 || texts.join('').length > 20000 || texts.some(s => !s.trim())) throw Error('Invalid Qwen batch');
      const timeout = AbortSignal.timeout(30000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      stop.throwIfAborted();
      if (!stillCurrent()) throw Error('Project authorization changed');
      const response = await fetch(url, {method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({model:QWEN_MODEL, input:texts, normalize:true, ...(purpose === 'query' ? {instruction} : {})}),
        redirect:'error', proxy: '', signal:stop});
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error(`Qwen HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let json = '', bytes = 0;
      try {
        for (;;) {
          const {done,value} = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 16384 + texts.length * dimensions * 40) throw Error('Oversize Qwen response');
          json += decoder.decode(value,{stream:true});
        }
      } finally { await reader.cancel().catch(()=>{}); }
      stop.throwIfAborted();
      const result = JSON.parse(json + decoder.decode());
      if (result.model !== QWEN_MODEL || !Array.isArray(result.data) || result.data.length !== texts.length) throw Error('Unexpected Qwen model or batch size');
      const vectors = new Map<number,Float32Array>();
      for (const {index,embedding} of result.data) {
        if (!Number.isInteger(index) || index < 0 || index >= texts.length || vectors.has(index) ||
            !Array.isArray(embedding) || embedding.length !== dimensions || !embedding.every(Number.isFinite)) throw Error('Invalid Qwen vector');
        const norm = Math.hypot(...embedding);
        if (!norm || !Number.isFinite(norm)) throw Error('Invalid Qwen norm');
        vectors.set(index,Float32Array.from(embedding, n=>n/norm));
      }
      return texts.map((_,index)=>vectors.get(index)!);
    },
  };
}

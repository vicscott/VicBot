import type { EmbeddingProvider } from '../semantic';

export interface QwenMcpConfig {
  url: string;
  tool: string;
  dimensions: number;
  token?: string;
  /** Reserved for the synthetic benchmark against the configured remote Magpie provider. */
  benchmarkOrigin?: string;
  version: string;
}

/** Explicitly pin the Magpie tool and vector space. Never inherit a chat model's credentials. */
export function qwenMcpConfig(): QwenMcpConfig | null {
  const url = process.env.VICBOT_QWEN_MCP_URL;
  const tool = process.env.VICBOT_QWEN_MCP_TOOL;
  const dimensions = Number(process.env.VICBOT_QWEN_MCP_DIMENSIONS);
  const version = process.env.VICBOT_QWEN_MCP_VERSION;
  if (!url || !tool || !version || !Number.isInteger(dimensions) || dimensions < 1 || dimensions > 8192) return null;
  return { url, tool, dimensions, version, token: process.env.VICBOT_QWEN_MCP_TOKEN };
}

async function responseBody(response: Response, id: number) {
  const stream = response.body?.getReader();
  if (!stream) throw Error('Empty MCP response');
  const sse = response.headers.get('content-type')?.includes('text/event-stream');
  const decoder = new TextDecoder();
  let text = '', bytes = 0;
  try {
    for (;;) {
      const {done,value} = await stream.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > 8 * 1024 * 1024) throw Error('MCP response exceeds limit');
      text += decoder.decode(value,{stream: !done});
      if (!sse && !done) continue;
      const frames = sse ? text.split(/\r?\n\r?\n/) : [text];
      if (sse && !done) text = frames.pop()!;
      for (const frame of frames) {
        const data = sse ? frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n') : frame;
        if (!data.trim()) continue;
        const rpc = JSON.parse(data);
        if (rpc.jsonrpc !== '2.0' || rpc.id !== id) continue;
        if (rpc.error || !rpc.result || rpc.result.isError) throw Error('MCP request refused');
        return rpc.result;
      }
      if (done) throw Error('Missing MCP response ID');
    }
  } finally { await stream.cancel().catch(() => {}); }
}

function vectors(result: any, size: number, dimensions: number) {
  const payload = result.structuredContent ?? JSON.parse(result.content?.find((c:any) => c.type === 'text')?.text ?? 'null');
  const rows = payload?.embeddings ?? payload?.data ?? payload?.vectors ?? payload;
  if (!Array.isArray(rows) || rows.length !== size) throw Error('Wrong embedding count');
  const ordered = rows.every(Array.isArray) ? rows : rows.sort((a,b) => a.index - b.index).map((r,i) => r.index === i ? r.embedding : null);
  return ordered.map(v => {
    if (!Array.isArray(v) || v.length !== dimensions || !v.every(Number.isFinite)) throw Error('Invalid Qwen vector');
    const norm = Math.hypot(...v);
    if (!Number.isFinite(norm) || !norm) throw Error('Invalid Qwen norm');
    return Float32Array.from(v, n => n/norm);
  });
}

/** Streamable HTTP MCP. Accept only a declared batch text input, never a path, shell or URL tool. */
export function qwenMcpEmbedding(config: QwenMcpConfig, stillCurrent: () => boolean = () => true): EmbeddingProvider {
  const url = new URL(config.url);
  const loopback = url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname);
  const trustedRemote = url.protocol === 'https:' && !!config.token;
  const benchmark = url.origin === config.benchmarkOrigin && url.protocol === 'http:' && !!config.token;
  if (!(loopback || trustedRemote || benchmark) || url.username || url.password || url.search || url.hash || !url.pathname.startsWith('/mcp/')) throw Error('Expected a trusted Magpie MCP endpoint');
  return {
    id: `qwen3-vl:${url.href}:${config.tool}`, version: config.version, dimensions: config.dimensions,
    async embed(texts, purpose, signal) {
      if (!texts.length) return [];
      if (texts.length > 32 || texts.join('').length > 20000) throw Error('Qwen batch too large');
      const headers = new Headers({'content-type':'application/json',accept:'application/json, text/event-stream'});
      if (config.token) headers.set('Authorization', `Bearer ${config.token}`);
      const timeout = AbortSignal.timeout(30000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const send = async (method:string, params:object, id?:number) => {
        const response = await fetch(url, {method:'POST',headers,redirect:'error',signal:stop,body:JSON.stringify({jsonrpc:'2.0',method,params,id})});
        if (!response.ok) { await response.body?.cancel(); throw Error(`MCP HTTP ${response.status}`); }
        if (method === 'initialize' && response.headers.has('mcp-session-id')) headers.set('Mcp-Session-Id',response.headers.get('mcp-session-id')!);
        if (id === undefined) { await response.body?.cancel(); return; }
        return responseBody(response,id);
      };
      try {
        const init = await send('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'vicbot',version:'1'}},1);
        if (!['2025-03-26','2025-06-18','2025-11-25'].includes(init.protocolVersion)) throw Error('Unsupported MCP version');
        headers.set('MCP-Protocol-Version',init.protocolVersion);
        await send('notifications/initialized',{});
        const list = await send('tools/list',{},2);
        const tool = list.tools?.find((t:any) => t.name === config.tool);
        const schema = tool?.inputSchema;
        const props = schema?.properties;
        const key = ['texts','input','inputs'].find(k => props?.[k]?.type === 'array' && props[k].items?.type === 'string');
        if (!key) throw Error('Configured MCP embedding tool missing or incompatible');
        const args:Record<string,unknown> = {[key]:texts};
        if (props.purpose?.type === 'string') args.purpose = purpose;
        if (schema.required?.some((k:string) => !Object.hasOwn(args,k))) throw Error('Unsupported MCP embedding arguments');
        if (!stillCurrent()) throw Error('MCP authorization changed');
        const result = await send('tools/call',{name:config.tool,arguments:args},3);
        return vectors(result,texts.length,config.dimensions);
      } finally {
        if (headers.has('mcp-session-id')) await fetch(url,{method:'DELETE',headers,redirect:'error',signal:AbortSignal.timeout(500)}).then(r=>r.body?.cancel()).catch(()=>{});
      }
    },
  };
}

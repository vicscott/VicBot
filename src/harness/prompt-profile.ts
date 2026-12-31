// Logical provider input only. Provider tokenization, routing and hit state are unknown here.
export interface PromptProfile {
  at: number;
  bytes: number;
  system: string;
  tools: string;
  blocks: string[];
}
const digest = (data: Uint8Array | string) => new Bun.CryptoHasher('sha256').update(data).digest('hex').slice(0, 32);
// The SDK appends the local working directory to a custom system message.
// Tool-free, isolated semantic calls have no filesystem access. Remove only
// this generated suffix, leaving every user message and tool policy intact.
export function withoutSemanticDirectory(payload:unknown, cwd:string):unknown {
  if (!payload || typeof payload!=='object' || !cwd) return payload;
  const p=payload as Record<string,unknown>;
  const suffix=`<cwd>\n${cwd.replace(/\\/g,'/')}\n</cwd>`;
  const strip=(text:string)=>text.trimEnd().endsWith(suffix) ? text.trimEnd().slice(0,-suffix.length).trimEnd() : text;
  if(typeof p.instructions==='string') return {...p,instructions:strip(p.instructions)};
  if(typeof p.system==='string') return {...p,system:strip(p.system)};
  for(const key of ['messages','input']) {
    const rows=p[key];
    if (!Array.isArray(rows)) continue;
    const first=rows[0];
    if (!first || !['system','developer'].includes(first.role) || typeof first.content!=='string') continue;
    return {...p,[key]:[{...first,content:strip(first.content)},...rows.slice(1)]};
  }
  return payload;
}

export function promptProfile(payload: unknown): PromptProfile | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const messages = p.messages ?? p.input ?? p.contents;
  if (!Array.isArray(messages) && typeof messages !== 'string') return null;
  const system = p.instructions ?? p.system ?? p.systemInstruction ??
    (Array.isArray(messages) ? messages.filter(m => m?.role === 'system' || m?.role === 'developer') : []);
  const tools = p.tools ?? [];
  const data = new TextEncoder().encode(JSON.stringify([tools, p.instructions ?? p.system ?? p.systemInstruction ?? null, messages]));
  const blocks: string[] = [];
  // Only complete blocks, bounded even for inline uploads. Compare consecutively from block zero.
  for (let end = 1024; end <= Math.min(data.length, 256 * 1024); end += 1024)
    blocks.push(digest(data.subarray(end - 1024, end)));
  return { at: Date.now(), bytes: data.length, system: digest(JSON.stringify(system)), tools: digest(JSON.stringify(tools)), blocks };
}
export function parsePromptProfile(value: unknown): PromptProfile | null {
  if (!value || typeof value !== 'object') return null;
  const {at, bytes, system, tools, blocks} = value as PromptProfile;
  const valid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
  return Number.isSafeInteger(at) && at > 0 && Number.isSafeInteger(bytes) && bytes >= 0 && valid(system) && valid(tools) &&
    Array.isArray(blocks) && blocks.length === Math.min(256, Math.floor(bytes / 1024)) && blocks.every(valid)
    ? {at, bytes, system, tools, blocks} : null;
}

// Pure projection used inside Pi as well as in the host. The authoritative receipt
// ledger stays on the host. Only structured results from successful reads supply IDs.
export type ReadSource = {kind:string; id:string; version?:string; title?:string};
export type EvidenceCall = {name?:string; tool?:string; status:string; sources?:ReadSource[]};
export function readSources(tool:string, reply:unknown):ReadSource[] {
  if (!reply || typeof reply!=='object') return [];
  const envelope=reply as Record<string,unknown>;
  if (envelope.ok!==true || envelope.tool!==tool || !envelope.result || typeof envelope.result!=='object') return [];
  const result=envelope.result as Record<string,unknown>;
  const rows = tool==='memory_search' || tool==='knowledge_query' || tool==='memory__query' ? (result.hits ?? (result.note ? [result.note] : [])) :
    tool==='memory_read' || tool==='memory_recall' || tool==='memory__add' || tool==='memory__update' ? [result.note ?? result.source ?? result] :
    tool==='context__query' ? [
      ...(Array.isArray(result.activeRows) ? result.activeRows.map((r:unknown)=>r && typeof r==='object' && 'row' in r ? {kind:'message',id:String((r as {row:number}).row)} : null) : []),
      ...(Array.isArray(result.hits) ? result.hits.map((r:unknown)=>r && typeof r==='object' && 'row' in r ? {kind:'message',id:String((r as {row:number}).row)} : null) : []),
      ...(result.row && typeof result.row==='object' && 'row' in result.row ? [{kind:'message',id:String((result.row as {row:number}).row)}] : []),
    ] : [];
  if (!Array.isArray(rows)) return [];
  return rows.slice(0,40).flatMap(row=>{
    if (!row || typeof row!=='object' || typeof row.id!=='string' || !row.id || row.id.length>256 ||
      !['note','message','source','page','task','task-summary'].includes(row.kind)) return [];
    return [{kind:row.kind,id:row.id,...(['string','number'].includes(typeof row.version)?{version:String(row.version).slice(0,128)}:{})}];
  });
}
export function projectEvidence(raw:unknown,calls:readonly EvidenceCall[],version:string,maxChars:number) {
  const seen=new Map<string,ReadSource>();
  for(const call of calls) if(call.status==='ok') for(const source of call.sources??[])
    seen.set(JSON.stringify([source.kind,source.id,source.version]),source);
  const sources=[...seen.values()].slice(0,24);
  const gaps=new Set<string>();
  // No script-controlled metadata, including nested values and fallback on overflow.
  const json=JSON.stringify(raw,(key,v)=>{
    if(key==='_context' || key==='_evidence') return undefined;
    if(key==='gap' && v===true) gaps.add('incomplete-source');
    if(key==='gap' && typeof v==='string' && v.trim()) gaps.add(v.trim().slice(0,120));
    if(key==='gaps' && Array.isArray(v)) for(const g of v) if(typeof g==='string' && g.trim()) gaps.add(g.trim().slice(0,120));
    return v;
  });
  if(!json || json.length>maxChars) throw Error('Result too large or missing');
  const summary=JSON.parse(json);
  const organized={version,ok:calls.every(c=>c.status==='ok'),calls:calls.length,sources,gaps:[...gaps].slice(0,8),summary};
  let text=json;
  if(summary && typeof summary==='object' && !Array.isArray(summary) && (sources.length || gaps.size)) {
    const wrapped=JSON.stringify({...summary,_context:{version,calls:calls.length,sources,gaps:organized.gaps}});
    if(wrapped.length<=maxChars) text=wrapped;
  }
  return {text,organized};
}

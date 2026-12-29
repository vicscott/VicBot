// Positions are local to a quoted source and its version. A change never
// creates a durable identity for the fact, and cannot manufacture source text.
export type Input={row:number;text:string};
type Anchor={row:number;start:number;end:number;digest:string};
export type ChairEdit={operation:'replace'|'remove'|'restore';previous:Anchor;replacement?:Omit<Anchor,'row'>};
const hash=(s:string)=>new Bun.CryptoHasher('sha256').update(s).digest('hex');

export function retiredCell(retired:readonly Anchor[],cell:{row:number;start:number}) {
  return retired.some(a=>a.row===cell.row && a.start===cell.start);
}

export function sourceCells(inputs:readonly Input[]) {
  const cells:{row:number;start:number;text:string}[]=[];
  for(const input of inputs) {
    for(const part of input.text.matchAll(/[^，,；;。\n\t|：]+/gu)) {
      const text=part[0].trim();
      if(!text || text.length>500) continue;
      cells.push({row:input.row,start:part.index+part[0].indexOf(text),text});
      if(cells.length>=64) return cells;
    }
  }
  return cells;
}
function locate(inputs:readonly Input[],quote:unknown):Anchor|null {
  if(typeof quote!=='string'||!quote.trim()||quote.length>500) return null;
  if(!quote.trim() || inputs.reduce((count,input)=>count+Number(input.text.includes(quote)),0)!==1) return null;
  const cells=sourceCells(inputs).filter(cell=>cell.text===quote);
  if(cells.length!==1 || inputs.some(input=>input.text.indexOf(quote)!==input.text.lastIndexOf(quote))) return null;
  const {row,start}=cells[0]!;
  return {row,start,end:start+quote.length,digest:hash(quote)};
}
export function bindEdit(inputs:readonly Input[],message:string,values:Record<string,unknown>):ChairEdit|null {
  const operation=values.operation;
  if(operation!=='replace' && operation!=='remove' && operation!=='restore') return null;
  const previous=locate(inputs,values.previous);
  if(!previous)return null;
  if(operation!=='replace')return values.replacement ? null : {operation,previous};
  const next=locate([{row:0,text:message}],values.replacement);
  if(!next || next.digest===previous.digest) return null;
  const {start,end,digest}=next;
  return {operation,previous,replacement:{start,end,digest}};
}
function matches(input:Input|undefined,ref:Anchor) {
  return !!input && ref.row===input.row && ref.start>=0 && ref.end>ref.start && ref.end<=input.text.length &&
    hash(input.text.slice(ref.start,ref.end))===ref.digest;
}
const same=(a:Anchor,b:Anchor)=>a.row===b.row && a.start===b.start && a.digest===b.digest;

// Replay only edits whose original and replacement remain in the authorized
// input set. A restore follows its exact replacement chain, never a sibling.
export function applyEdits(inputs:readonly Input[],changes:readonly {row:number;edit?:ChairEdit}[]) {
  const retired:Anchor[]=[];
  const chains:Anchor[][]=[];
  const unresolved:number[]=[];
  for(const {row,edit} of changes) {
    if(!edit)continue;
    if(!['replace','remove','restore'].includes(edit.operation) || !edit.previous) {unresolved.push(row);continue;}
    const current=inputs.findIndex(i=>i.row===row),prior=inputs.findIndex(i=>i.row===edit.previous.row);
    const previous=edit.previous;
    if(prior<0 || current<=prior || !matches(inputs[prior],previous)) {unresolved.push(row);continue;}
    const index=retired.findIndex(a=>same(a,previous));
    // Derive each replacement chain anew from the surviving source spans.
    // Restoring any member retires the one currently in use, even when
    // switching back and forth or after a removal left the chain empty.
    let chain=chains.find(group=>group.some(a=>same(a,previous)));
    if(edit.operation==='restore') {
      if(index<0 || !chain || edit.replacement) {unresolved.push(row);continue;}
      const active=chain.filter(a=>!retired.some(r=>same(r,a)));
      retired.splice(index,1);
      retired.push(...active);
      continue;
    }
    const to=edit.replacement?{...edit.replacement,row}:undefined;
    if(index>=0 || (edit.operation==='replace' && (!to || !matches(inputs[current],to))) ||
       (edit.operation==='remove' && to)) {unresolved.push(row);continue;}
    if(!chain) {chain=[previous];chains.push(chain);}
    retired.push(previous);
    if(to) chain.push(to);
  }
  return {retired,unresolved};
}

// Partition the authorized excerpts at validated edit boundaries. Keep every
// character and offset for historical questions, without joining unrelated
// fragments into a new quote or treating a past value as current evidence.
export function partitionEvidence(inputs: readonly Input[], retired: readonly Anchor[]) {
  const current: (Input & {start:number})[] = [];
  const superseded: (Input & {start:number})[] = [];
  for (const input of inputs) {
    const spans = retired.filter(a => a.row === input.row).sort((a,b) => a.start - b.start);
    let start = 0;
    for (const span of spans) {
      if (span.start < start || !matches(input, span)) return null;
      if (span.start > start) current.push({row:input.row, start, text:input.text.slice(start, span.start)});
      superseded.push({row:input.row, start:span.start, text:input.text.slice(span.start, span.end)});
      start = span.end;
    }
    if (start < input.text.length) current.push({row:input.row, start, text:input.text.slice(start)});
  }
  return superseded.length === retired.length ? {superseded, current} : null;
}

// This is the snapshot immediately before adding the NEXT input. The same
// expired rows must be excluded from selection and from legality checks.
export function nextEditView(inputs:readonly Input[],changes:readonly {row:number;scope:string;edit?:ChairEdit}[]) {
  const expired=new Set(changes.filter(c=>c.scope==='turn').map(c=>c.row));
  const prior=inputs.filter(i=>!expired.has(i.row));
  return {prior,...applyEdits(prior,changes.filter(c=>!expired.has(c.row)))};
}

// Keep source positions stable within this snapshot. Retired cells have a
// separate address space so an obsolete position can never alias a live cell.
export function editCandidates(prior:readonly Input[],retired:readonly Anchor[]) {
  const active:{position:number;quote:string}[]=[], restoreOnly:{restorePosition:number;quote:string}[]=[];
  for(const [index,cell] of sourceCells(prior).entries()) {
    if(retiredCell(retired,cell)) restoreOnly.push({restorePosition:index+1,quote:cell.text});
    else active.push({position:index+1,quote:cell.text});
  }
  return {prior:active,restoreOnly};
}

// Resolve against the same authorized snapshot that supplied the candidates.
// Never follow a stale selection forward or guess between duplicate quotes.
export function bindPositions(prior:readonly Input[],message:string,values:Record<string,unknown>,retired:readonly Anchor[]=[]) {
  const candidates=editCandidates(prior,retired);
  const restoring=values.operation==='restore';
  if(restoring ? values.previousPosition!=null : values.restorePosition!=null) return null;
  const previous=restoring ? candidates.restoreOnly.find(c=>c.restorePosition===values.restorePosition)?.quote
    : candidates.prior.find(c=>c.position===values.previousPosition)?.quote;
  const n=values.replacementPosition;
  const replacement=typeof n==='number' && Number.isSafeInteger(n) && n>0 ? sourceCells([{row:0,text:message}])[n-1]?.text : undefined;
  if(!previous || (values.operation==='replace' ? !replacement : values.replacementPosition!=null)) return null;
  return bindEdit(prior,message,{operation:values.operation,previous,replacement});
}

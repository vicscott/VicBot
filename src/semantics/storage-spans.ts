// A proposed instruction is not independent evidence when it quotes the
// proposed note itself. Never infer permission from the note or its length.
export function independentStorageSpans(message:string,instruction:string|undefined,note:string) {
  const normalize=(s:string)=>s.replace(/\s+/gu,' ').trim();
  const original=normalize(note),directive=normalize(instruction??''),source=normalize(message);
  if(note.trim().length>2000 || !original || !directive || directive.length>300 || directive.includes(original)) return false;
  // Older plans quote the full command as the note. The only separable
  // authorization span in that representation is its exact prefix.
  const body=original===source && original.startsWith(directive) ? original.slice(directive.length).trim() : original;
  if(!body || body.includes(directive)) return false;
  const start=source.indexOf(directive),fact=source.indexOf(body);
  if(start<0 || fact<0 || start!==source.lastIndexOf(directive) || fact!==source.lastIndexOf(body)) return false;
  return start+directive.length<=fact || fact+body.length<=start;
}

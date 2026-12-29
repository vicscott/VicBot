// Shared exact arithmetic for a single count share. No evaluation of user or model expressions.
export function roundedShare(n:bigint,d:bigint,places:number):string|null {
  if(n<0n || d<=0n || n>d || !Number.isInteger(places) || places<0 || places>8)return null;
  const scaled=(n*100n*10n**BigInt(places)*2n+d)/(2n*d);
  const digits=String(scaled).padStart(places+1,'0');
  return (places?`${digits.slice(0,-places)}.${digits.slice(-places)}`:digits)+'%';
}

/** Check the arithmetic of a literal equality only. This cannot establish that the
 * chosen operands are the right ones. Quoted examples are not calculation requests. */
export function shareMismatch(text:string):string|null {
  const form=/(\d{1,15})\s*[/÷]\s*(\d{1,15})\s*[=≈＝]\s*(\d{1,3}(?:\.\d{1,8})?)\s*[%％]/gu;
  for(const match of text.matchAll(form)) {
    const [,num,den,value]=match;
    const prefix=text.slice(0,match.index).trimEnd();
    if(/[\d.,+−\-*/÷×]$/u.test(prefix))continue; // not a standalone integer ratio
    const n=BigInt(num!),d=BigInt(den!);
    if(d!==0n && n>d) continue; // outside the bounded subset-share contract
    const expected=roundedShare(n,d,value!.split('.')[1]?.length??0);
    if(expected!==value+'%')return expected===null ? 'A zero denominator cannot yield a share.' : `The displayed ${num}/${den} rounds to ${expected}. Recheck the source counts before giving the percentage.`;
  }
  return null;
}

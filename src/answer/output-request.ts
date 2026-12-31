import { languageIssue } from './verify';
import { shareMismatch } from './share';
import { Type, type Static } from 'typebox';
import { matches, record } from '../../templates/contracts/fields';

// Only the semantic service interprets natural-language instructions. These are
// explicit output constraints, never defaults inferred from the input script.
const limit = (maximum:number) => Type.Optional(Type.Integer({minimum:1,maximum}));
export const outputSchema = record({language:Type.Optional(Type.Union([Type.Literal('zh'),Type.Literal('en')])), lines:limit(100), sentences:limit(100),
  maxWords:limit(5000), maxChars:limit(16000), lengthSource:Type.Optional(Type.String({maxLength:180})),
  titleDoiOnly:Type.Optional(Type.Literal(true)),
  repeatNumbers:Type.Optional(Type.String({minLength:1,maxLength:180})),
  countOnly:Type.Optional(Type.String({minLength:1,maxLength:180})),
  quantityOnly:Type.Optional(Type.String({minLength:1,maxLength:180})),
  percentRequest:Type.Optional(Type.String({minLength:1,maxLength:180})),
  exactReply:Type.Optional(Type.String({minLength:1,maxLength:64}))});
export type OutputRequest = Static<typeof outputSchema> & {echoNumber?:string;echoLabel?:string;countUnit?:string};

/** The semantic reader selects the unit. Bind it to an operand, never an instruction or an earlier turn. */
export function countUnitSpan(message:string,unit:unknown) {
  if(typeof unit!=='string' || !/^[\p{L}\p{M}]{1,24}$/u.test(unit))return;
  for(const match of message.matchAll(/\p{Decimal_Number}[ \t]*([\p{L}\p{M}]+)/gu)) {
    if(match[1]===unit) {
      const end=match.index+match[0].length;
      return {start:end-unit.length,end};
    }
  }
}
function replyLiteral(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^[\p{L}\p{M}]+(?: [\p{L}\p{M}]+)*$/u.test(value);
}
export function boundReply(value:unknown, message:string):string|undefined {
  if (!replyLiteral(value)) return;
  // The model must select the words to repeat, distinct from the instruction.
  // A complete unquoted clause has no such binding. Quotes, a colon or the
  // surrounding words of the same clause can delimit the literal reply.
  const boundary = /[\r\n，,。.!！？?；;]/u;
  for (let at = message.indexOf(value); at >= 0; at = message.indexOf(value, at + value.length)) {
    let left = at - 1, right = at + value.length;
    while (left >= 0 && /[ \t]/u.test(message[left]!)) left--;
    while (right < message.length && /[ \t]/u.test(message[right]!)) right++;
    if ((left >= 0 && !boundary.test(message[left]!)) || (right < message.length && !boundary.test(message[right]!))) return value;
    while (left >= 0 && /\s/u.test(message[left]!)) left--;
    if (left >= 0 && /[:：]/u.test(message[left]!)) return value;
  }
}
export function outputRequest(value:unknown, message?:string, lengthMessage=message): OutputRequest | undefined {
  if (!value || !matches(outputSchema,value) || !Object.keys(value).length) return undefined;
  const request={...value} as OutputRequest;
  // Bind new length ceilings to a quoted instruction, just as for recaps.
  // Persisted constraints have already been bound, including older records.
  const clause=request.lengthSource?.trim();
  delete request.lengthSource;
  if (lengthMessage!==undefined) {
    // A copied fragment of the calculation is not independent evidence for a
    // ceiling. Keep written-out limits, and check any decimal amount exactly.
    const limits=clause?.normalize('NFKC').match(/\d+(?:,\d{3})*/gu)?.map(s=>Number(s.replaceAll(',','')));
    const grounded=clause && lengthMessage.includes(clause) && ![request.quantityOnly,request.countOnly,request.percentRequest]
      .some(quote=>quote && message?.includes(quote) && quote.includes(clause) && !limits);
    for(const k of ['maxChars','maxWords'] as const) {
      const n=request[k];
      if(!grounded || (n!==undefined && limits && !limits.includes(n))) delete request[k];
    }
  }
  for(const k of ['repeatNumbers','countOnly','quantityOnly','percentRequest'] as const) {
    const quote=request[k];
    if(quote!==undefined && (!quote.trim() || (message!==undefined && !message.includes(quote)) || /[<>\r\n]/u.test(quote)))delete request[k];
  }
  if (request.exactReply !== undefined && !(message === undefined ? replyLiteral(request.exactReply) : boundReply(request.exactReply, message))) {
    delete request.exactReply;
  }
  if(request.quantityOnly && (request.percentRequest || request.exactReply))delete request.quantityOnly;
  if(request.countOnly && (request.quantityOnly || request.percentRequest || request.exactReply))delete request.countOnly;
  if(request.repeatNumbers && (request.countOnly || request.quantityOnly || request.percentRequest || request.exactReply ||
      (message!==undefined && numericLiterals(message.replace(request.repeatNumbers,'')).length<2)))delete request.repeatNumbers;
  return Object.keys(request).length ? request : undefined;
}
export function turnOutput(raw?:string):OutputRequest|undefined {
  try { return raw ? outputRequest(JSON.parse(raw)) : undefined; } catch { return undefined; }
}
function digitsOnly(request:OutputRequest, current?:string) {
  return !!request.countOnly && !!current?.includes(request.countOnly) &&
    /(?:^|[，,。！!？?\s])(?:(?:就|只)(?:说|给|报|写|回|要|给我|告诉我|回答|输出)(?:个|一下)?(?:纯)?数字|(?:just|only) (?:the )?(?:number|digits)|digits only)[啊哈吧哦呀。.!！\s]*$/iu.test(current);
}
export function outputInstruction(request?:OutputRequest,currentRequest?:string):string {
  if (!request) return '';
  const {countOnly,quantityOnly,percentRequest,repeatNumbers,...constraints}=request;
  const original=recapLiterals(request,currentRequest);
  const recap=repeatNumbers?'Separate the data from the instruction to repeat it. Write only each original label, number and unit once, in the original order. Omit the instruction itself and any directions about leaving other entries unchanged. The label supplies the meaning. Do not repeat a figure in an explanation or include a heading, calculation, list number or inferred value. A number of fields is not a number of sentences.'+
    (original ? ` Required numeric literals in source order, including digits in record IDs and duplicate values: ${JSON.stringify(original)}. Preserve IDs intact. End after the last field. No computed totals or storage commentary.` : ''):'';
  const count=digitsOnly(request,currentRequest)?'Return only decimal digits for the count. Omit units and punctuation.':request.countUnit?'Return only the calculated integer followed by the exact countUnit shown in the constraints. Do not omit the unit or add a label or derivation.':
    countOnly?'Return a single integer count with its unit only. No derivation or label.':
    quantityOnly?'Return just the computed quantity, preserving the requested decimal precision and the unit of the measured quantity. Recheck the arithmetic before writing the answer. No label or derivation.':'';
  const percent=percentRequest?'Compute the requested percentage with the correct numerator, denominator and rounding. Recheck the arithmetic of any fraction shown.':'';
  const echo=request.echoNumber ? `Include the exact replacement number once. Follow the current request for the accompanying field name and unit. If only the value is requested give the value alone. No acknowledgement.${request.echoLabel ? ' Include the exact field name in echoLabel.' : ''}` : '';
  const single=request.sentences===1?'Write exactly one continuous sentence. A draft is the sentence itself. No heading, quotation wrapper, bullets, explanation or blank line.':'';
  return `The user explicitly requested ${JSON.stringify(constraints)}. ${single} ${recap} ${count} ${percent} ${echo} ${request.exactReply ? 'For exactReply, the delivery must contain those words alone, verbatim. Do not append punctuation, repeat the change or describe any action.' : ''} Use the requested output language even if the question uses another language. Place the entire user-facing answer inside a single <delivery>...</delivery> block before the verdict. Exact counts include every line and sentence. Exclude prefaces, counts and afterwords. Keep required evidence inside the answer.`;
}
// Preserve signs, decimal precision and multiplicity. A recap cannot introduce a derived value.
const numericLiteral=/[+−-]?\p{Decimal_Number}+(?:[.,]\p{Decimal_Number}+)*[%％]?/gu;
function numericLiterals(text:string) {
  return text.match(numericLiteral)??[];
}

/** A quote may not borrow a matching number from somewhere else in the text. */
export function quotedAmount(text:string,quote:string) {
  const start=text.indexOf(quote);
  if (start<0 || start!==text.lastIndexOf(quote) || !/\p{L}/u.test(quote)) return;
  const [first,second]=[...quote.matchAll(numericLiteral)];
  if (!first || second) return;
  for (const number of text.matchAll(numericLiteral)) {
    if (number.index===start+first.index && number[0]===first[0]) return number[0];
  }
}
function recapLiterals(request:OutputRequest,current?:string) {
  if(!request.repeatNumbers || !current?.includes(request.repeatNumbers))return null;
  const values=numericLiterals(current.replace(request.repeatNumbers,''));
  return values.length>=1 && values.length<=64 && values.every(n=>n.length<=40) ? values : null;
}
// Only an independently quoted instruction clause can be excluded. A phrase
// repeated in a title or embedded in a field may itself be part of the data.
function repeatsDirective(current:string,quote:string,body:string) {
  const compact=(s:string)=>s.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
  const phrase=compact(quote).replace(/^[,。.;:!?、]+|[,。.;:!?、]+$/gu,'');
  if (!/\p{L}/u.test(phrase) || phrase.length<2) return false;
  const input=compact(current),start=input.indexOf(phrase);
  if (start<0 || input.lastIndexOf(phrase)!==start) return false;
  const before=input[start-1],after=input[start+phrase.length];
  const separator=/[,。.;:!?、]/u;
  return (!before || separator.test(before)) && (!after || separator.test(after)) && compact(body).includes(phrase);
}

/** Give rework the mismatch in the delivery itself. Do not echo untrusted text or include verdict numbers. */
export function recapMismatch(request:OutputRequest|undefined,current:string,reply:string) {
  const expected=request && recapLiterals(request,current);
  if(!expected)return null;
  const body=/<delivery>([\s\S]*?)<\/delivery>/u.exec(reply)?.[1]??reply;
  if (request?.repeatNumbers && repeatsDirective(current,request.repeatNumbers,body))
    return 'The reply copied a formatting instruction into the record. Return the supplied data only. End after its last field. Omit all directions about what to repeat or leave unchanged.';
  const missing=[...expected],extra:string[]=[];
  for(const n of numericLiterals(body)) {
    const i=missing.indexOf(n);
    if(i>=0)missing.splice(i,1);else if(extra.length<16)extra.push(n.slice(0,40));
  }
  if(!extra.length && !missing.length)return null;
  return `Numeric restatement mismatch: extra ${JSON.stringify(extra)}, missing ${JSON.stringify(missing)}. Rewrite from the original labeled fields only. Keep these literals in original order ${JSON.stringify(expected)}, including record IDs. End after the last field. Do not compute or explain any other value.`;
}
/** A resumed chat may repeat the same answer inside the previous turn's
 * envelope. An untagged verdict can never authorize an action or a pass. */
export function unwrapChatDelivery(text:string,currentRequest:string):string {
  if (/<\/?delivery>/iu.test(currentRequest)) return text;
  const open=text.indexOf('<delivery>'),close=text.indexOf('</delivery>');
  if (open<0 || close<open || open!==text.lastIndexOf('<delivery>') || close!==text.lastIndexOf('</delivery>')) return text;
  const lead=text.slice(0,open).trim(),body=text.slice(open+'<delivery>'.length,close).trim();
  const prefix=lead.slice(0,-body.length);
  if (!body || (lead && (!lead.endsWith(body) || /\p{N}|[\p{L}\p{M}]$/u.test(prefix)))) return text;
  const tail=text.slice(close+'</delivery>'.length).trim();
  if (tail) {
    try {
      const value=JSON.parse(tail);
      if (value?.decision!=='pass' || typeof value.reason!=='string' || Object.keys(value).length!==2) return text;
    } catch { return text; }
  }
  return lead || body;
}

/** Conflicting, incomplete and repeated envelopes go through the existing
 * bounded repair. Literal tags and code examples remain part of the answer. */
export function chatDelivery(text:string,currentRequest:string):string|null {
  if (!text.trim()) return null;
  if (/<\/?delivery>/iu.test(currentRequest)) return text;
  const reply=unwrapChatDelivery(text,currentRequest);
  // A lone model closing tag after a bare count is outside the answer. Keep
  // literal examples and all mixed prose intact for the existing checks.
  if (!/<\/?final>/iu.test(currentRequest) && /^\d+(?:[ \t]*[\p{L}\p{M}]{1,24})?\s*<\/final>$/u.test(reply))
    return reply.slice(0,-'</final>'.length).trimEnd();
  const prose=reply.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/gu,'');
  return /<\/?delivery>/iu.test(prose) ? null : reply;
}

export function constrainedOutput(text:string, request:OutputRequest, requireBlock=false, currentRequest?:string):string|null {
  const block = [...text.matchAll(/<delivery>([\s\S]*?)<\/delivery>/gu)];
  if (requireBlock && block.length !== 1) return null;
  if (block.length>1 || (!block.length && /<\/?delivery>/u.test(text))) return null;
  let body = (block[0]?.[1] ?? text).trim();
  if(digitsOnly(request,currentRequest)) {
    const count=/^(\d+(?:,\d{3})*)(?:[ \t]*(?:份|个|例|人|条|组|篇|件|次|张|只|名|samples?|cases?|people))?[。.]?$/iu.exec(body);
    if(!count) return null;
    body=count[1]!.replaceAll(',','');
    request={...request,countUnit:undefined};
  }
  if(request.countOnly && (!currentRequest?.includes(request.countOnly) || !/^\d+(?:,\d{3})*(?:[ \t]*[\p{L}\p{M}]{1,24})?[。.]?$/u.test(body)))return null;
  if(request.countUnit!==undefined) {
    const count=/^\d+(?:,\d{3})*[ \t]*([\p{L}\p{M}]{1,24})[。.]?$/u.exec(body);
    if(!currentRequest || !countUnitSpan(currentRequest,request.countUnit) || count?.[1]!==request.countUnit)return null;
  }
  if(request.quantityOnly && (!currentRequest?.includes(request.quantityOnly) || numericLiterals(body).length!==1))return null;
  if(request.repeatNumbers) {
    if(!currentRequest?.includes(request.repeatNumbers) || repeatsDirective(currentRequest,request.repeatNumbers,body))return null;
    const input=numericLiterals(currentRequest.replace(request.repeatNumbers,'')).sort();
    const output=numericLiterals(body).sort();
    if(input.length<2 || input.length!==output.length || input.some((value,i)=>output[i]!==value))return null;
  }
  if(request.percentRequest && (!currentRequest?.includes(request.percentRequest) || shareMismatch(body)))return null;
  if (request.echoNumber!==undefined) {
    // The Chair binds this value to the accepted replacement, never to the
    // model's proposed answer. A bare acknowledgement is insufficient.
    const numbers=body.match(/[+\-−]?\d+(?:[.,]\d+)*/gu);
    if (!currentRequest?.includes(request.echoNumber) || numbers?.length!==1 || numbers[0]!==request.echoNumber ||
        (request.echoLabel && !body.includes(request.echoLabel))) return null;
  }
  if (request.exactReply !== undefined) {
    const literal=boundReply(request.exactReply,currentRequest??'');
    if (!literal) return null;
    if (body===literal+'。' || body===literal+'.') body=body.slice(0,-1);
    if (body!==literal) return null;
  }
  if (!body || /<\/?delivery>/u.test(body)) return null;
  if ((request.language === 'zh' || request.language === 'en') && languageIssue(body,request.language,[])) return null;
  if (request.lines && (body.split(/\r?\n/).length!==request.lines || body.split(/\r?\n/).some(line=>!line.trim()))) return null;
  if (request.maxChars && Array.from(body).length>request.maxChars) {
    // Remove one terminal full stop only when the entire remaining reply
    // is a literal in this turn and meets the original limit exactly.
    const literal=body.slice(0,-1);
    if (!currentRequest || !body.endsWith('。') || Array.from(literal).length!==request.maxChars ||
        !currentRequest.includes(literal) || !/^[\p{L}]+$/u.test(literal)) return null;
    return constrainedOutput(literal,request);
  }
  if (request.maxWords && body.split(/\s+/u).length>request.maxWords) return null;
  if (request.sentences===1 && !request.lines) {
    if (/[\r\n\u2028\u2029]|^(?:#{1,6}|[-*+]|>)\s/u.test(body)) return null;
    const heading = /^(?:草稿|结论|总结|短句|回复|答复|draft|summary|conclusion)\s*[:：]/iu.exec(body);
    if (heading && !currentRequest?.includes(heading[0])) return null;
    const wrapped = (body.startsWith('「') && body.endsWith('」')) || (body.startsWith('“') && body.endsWith('”')) ||
      (body.startsWith('"') && body.endsWith('"'));
    if (wrapped && body.length > 2) return null;
  }
  if (request.sentences && [...new Intl.Segmenter(request.language,{granularity:'sentence'}).segment(body)].filter(s=>s.segment.trim()).length!==request.sentences) return null;
  return body;
}

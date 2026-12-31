import {redactText} from '../log';

// Applied at the public lookup boundary, never to the stored material or user answer.
function clean(text:string) {
  return redactText(text.normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff]/gu,''))
    .replace(/(?:我叫|名叫|本人名为|患者姓名|患者|联系人|作者|负责人|收件人)\s*[:=]?\s*[\p{Script=Han}]{2,4}(?=\s|[,，。;；、]|$)/gu,' ')
    .replace(/[\p{Script=Han}]{2,4}(?:先生|女士|教授|医生|主任|老师)(?=\s|[,，。;；、]|$)/gu,' ')
    .replace(/\b(?:Dr|Mr|Ms|Mrs|Prof)\.?\s+(?:[A-Z][\p{L}'-]*\s+){0,3}[A-Z][\p{L}'-]*\b/gu,' ')
    .replace(/(?:密码|密钥|令牌|口令|\b(?:password|passphrase|secret|token|api[ _-]?key)\b)\s*(?:[:=]|是|为|\s)\s*[^,;，。；\n]*/giu,' ')
    .replace(/(?:电话|手机|微信号?|QQ|身份证号?|工号|病历号|住院号|账号|用户名|\b(?:phone|mobile|wechat|account|username)\b)\s*(?:[:=]|是|为|\s)\s*[^\s,;，。；]+/giu,' ')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi,' ')
    .replace(/(?:姓名|名字|单位|机构|工作单位|联系人|联系方式|住址|地址|邮箱|密码|口令|密钥|令牌|\b(?:name|contact|employer|affiliation|organization|password|passwd|secret|token|api[ _-]?key|authorization)\b)\s*(?:[:=]|是)\s*[^,;，。；\n]*/giu,' ')
    .replace(/\b(?:sk-|gh[pousr]_|AKIA|eyJ)[\w.+\/-]{8,}/g,' ')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi,' ')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,' ')
    .replace(/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?/g,' ')
    .replace(/(?:[a-f\d]{0,4}:){2,}[a-f\d:]{0,39}/gi,' ')
    .replace(/\+?\d[\d ()-]{5,}\d/g,' ')
    .replace(/[\p{Script=Han}]{2,30}(?:大学|医院|研究所|公司|研究院|学院|中心)/gu,' ')
    .replace(/\b(?:[A-Z][\w'-]*\s+){1,6}(?:University|Hospital|Corporation|Inc|Ltd|Institute)\b/g,' ')
    .replace(/\[redacted[^\]]*\]/gi,' ').replace(/\s+/g,' ').trim();
}

export function publicQuery(raw:string) {
  if(/%[a-f0-9]{2}/i.test(raw))throw Error('Use anonymous public keywords only');
  const value=clean(raw);
  if(!/[\p{L}\p{N}]/u.test(value) || /(?:data:|file:|[A-Za-z0-9+/=_-]{64,})/i.test(value)) throw Error('Use anonymous public keywords only');
  return value;
}

export function publicLookupUrl(raw:string) {
  const url=new URL(raw);
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password)throw Error('Use a public URL without credentials');
  url.hash='';
  // Reject unsafe paths instead of changing the destination of the request.
  let decoded=url.href.replaceAll('+',' ');
  for(let i=0;i<3 && /%[a-f0-9]{2}/i.test(decoded);i++)decoded=decodeURIComponent(decoded);
  if(/%[a-f0-9]{2}/i.test(decoded)||clean(decoded)!==decoded||/[?&](?:sig|signature|key|auth|access_token|x-amz-signature)=/i.test(decoded))throw Error('Remove private information from the URL');
  return url.href;
}

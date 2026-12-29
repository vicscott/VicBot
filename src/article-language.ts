export type ArticleLanguage = "zh" | "en";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Explicit language wins; a URL-only request inherits the conversation language, then the article. */
export function articleLanguage(text: string, inherited: ArticleLanguage | null = null): ArticleLanguage {
  const explicit = text.match(/(?:^|\n)\s*(?:language|lang|语言)\s*[:：=]\s*(zh|en|中文|英文|english|chinese)/i)?.[1]?.toLowerCase();
  if (explicit === "zh" || explicit === "中文" || explicit === "chinese") return "zh";
  if (explicit === "en" || explicit === "英文" || explicit === "english") return "en";
  if (/(?:用|使用|请|按|以)\s*(?:简体)?中文\s*(?:回复|回答|输出|总结|撰写|写)/iu.test(text) || /(?:reply|respond|answer|write|summari[sz]e|output)\s+(?:only\s+)?in\s+(?:simplified\s+)?chinese/iu.test(text)) return "zh";
  if (/(?:用|使用|请|按|以)\s*英文\s*(?:回复|回答|输出|总结|撰写|写)/iu.test(text) || /(?:reply|respond|answer|write|summari[sz]e|output)\s+(?:only\s+)?in\s+english/iu.test(text)) return "en";
  if (CJK.test(text)) return "zh";
  if (inherited) return inherited;
  return "en";
}

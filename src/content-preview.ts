import type { ArticleEvidence, ArticleRecord } from "./types";

type Language = "zh" | "en";
type Primary = "paper" | "review" | "resources" | "tutorial" | "notice" | "news" | "lifestyle" | "travel" | "opinion" | "general";

const MAX_PREVIEW_BYTES = 1200;
const MAX_EXCERPTS = 5;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const PRIMARY_KEYS = new Set<string>(["paper", "review", "resources", "tutorial", "notice", "news", "lifestyle", "travel", "opinion", "general"]);

const HEADER: Record<Language, string> = {
  zh: "原文摘录（公众号原文，未经核实，不是研究结论）",
  en: "The following are source excerpts from the WeChat article (not verified research)",
};

interface Cue {
  label: Record<Language, string>;
  pattern: RegExp;
  weight: number;
}

function cue(zh: string, en: string, weight: number, pattern: RegExp): Cue {
  return { label: { zh, en }, pattern, weight };
}

/** Cues only decide which saved sentences to surface first; they never add facts. */
const CUES: Record<Primary, Cue[]> = {
  paper: [
    cue("研究问题", "Study question", 5, /(?:研究问题|研究目的|目的|旨在|探讨|考察|question|aim|objective|investigat|examin)/iu),
    cue("方法", "Methods", 6, /(?:方法|材料与方法|样本(?!量(?:较小|不足|有限|偏小))|参与者|受试者|数据来源|数据采集|实验|问卷|访谈|队列|随机|纳入|招募|method|participant|sample|data collection|cohort|survey|experiment|procedure|analysis|trial|randomi[sz]ed|intervention|enrolled|recruited)/iu),
    cue("主要发现（结果）", "Findings (Results)", 7, /(?:结果|发现|显示|表明|观察到|显著|差异|相关|改善|提高|降低|增加|减少|升高|下降|result|finding|show|found|observed|significant|difference|associated|improv|increas|decreas|reduc|higher|lower|greater)/iu),
    cue("结论", "Conclusion", 5, /(?:结论|总结|提示|说明|因此|综上|conclusion|conclude|suggest|therefore|overall|implication)/iu),
    cue("局限", "Limitations", 8, /(?:局限|不足|限制|小样本|样本量(?:较小|不足|有限|偏小)|样本(?:较小|不足)|无法|未能|仅能|仅限于|limitation|limited|small sample|cannot|did not|not possible|caution)/iu),
    cue("数据", "Data", 4, /(?:数据|数据集|指标|测量|dataset|metric|measured)/iu),
  ],
  review: [
    cue("综述范围", "Review scope", 6, /(?:综述|回顾|范围|纳入|检索|文献|研究现状|review|overview|literature|search|included|scope)/iu),
    cue("比较要点", "Comparisons", 7, /(?:比较|对比|差异|一致|矛盾|优于|劣于|相比|compared|comparison|contrast|consistent|conflict|better|worse)/iu),
    cue("框架与方法", "Framework and methods", 4, /(?:框架|分类|标准|方法|method|framework|taxonomy|criteria)/iu),
    cue("结论与建议", "Conclusion", 5, /(?:结论|建议|启示|趋势|总体|conclusion|recommend|implication|trend|overall)/iu),
    cue("空白与局限", "Gaps", 4, /(?:空白|未解决|局限|不足|gap|open question|limitation)/iu),
  ],
  resources: [
    cue("资源", "Resource", 6, /(?:资源|工具|数据库|软件|平台|网站|课程|书籍|数据集|resource|tool|database|software|platform|website|course|book|dataset)/iu),
    cue("获取方式与链接", "Access and links", 6, /(?:获取|下载|申请|注册|登录|入口|链接|地址|网址|open access|download|access|register|sign.?up|link|available at)/iu),
    cue("适用条件", "Conditions", 5, /(?:免费|付费|价格|费用|条件|要求|权限|适合|free|paid|price|cost|require|eligib|condition)/iu),
    cue("注意事项", "Caveats", 5, /(?:注意|限制|不支持|仅限|note|limitation|not supported|only for|caution)/iu),
  ],
  tutorial: [
    cue("前提与版本", "Prerequisites and version", 6, /(?:前提|准备|要求|需要|安装|版本|环境|依赖|配置|设置|prerequisite|require|install|version|environment|setup|dependency|configure|config)/iu),
    cue("步骤", "Steps", 7, /(?:步骤|首先|然后|接着|最后|第一步|第二步|step|first|then|next|finally)/iu),
    cue("注意与限制", "Notes and limits", 5, /(?:注意|提示|限制|问题|报错|不支持|warning|note|limitation|troubleshoot|error|not support)/iu),
    cue("结果", "Result", 4, /(?:完成|成功|结果|即可|done|result|now you)/iu),
  ],
  notice: [
    cue("发布主体", "Issuer", 5, /(?:发布|通知|公告|主办|承办|单位|部门|announce|notice|issued|organizer|department)/iu),
    cue("适用对象", "Audience", 6, /(?:对象|面向|符合|资格|申请者|申请人|参与者|who|eligible|audience|applicants|participants)/iu),
    cue("截止与时间", "Deadline and dates", 8, /(?:截止|日期|时间|开始|结束|报名|提交|deadline|date|time|open|close|apply|submit|\d{4}\s*年|\d{1,2}\s*月|\d{1,2}\s*日)/iu),
    cue("材料与要求", "Materials", 5, /(?:材料|文件|证明|表格|要求|document|material|form|requirement)/iu),
    cue("入口", "Entry", 7, /(?:入口|链接|网站|邮箱|报名|联系|地址|link|website|email|register|contact|venue)/iu),
  ],
  news: [
    cue("时间", "Time", 5, /(?:今天|昨日|日期|时间|发布|宣布|today|yesterday|date|time|announced|published|\d{4}\s*年|\d{1,2}\s*月|\d{1,2}\s*日)/iu),
    cue("来源与陈述", "Source and statements", 6, /(?:来源|据|报道|记者|声明|表示|according|source|reported|statement|said)/iu),
    cue("关键事实", "Key facts", 6, /(?:确认|否认|矛盾|争议|禁令|政策|数据|confirmed|denied|conflict|dispute|ban|policy|data)/iu),
    cue("影响", "Impact", 4, /(?:影响|导致|因此|后续|impact|led to|therefore|following)/iu),
  ],
  lifestyle: [
    cue("费用", "Cost", 7, /(?:费用|价格|花费|预算|消费|人均|门票|票价|免费|￥|¥|cost|price|expense|budget|free)/iu),
    cue("地点", "Location", 6, /(?:地点|地址|位置|位于|店|城市|location|address|place|venue|city)/iu),
    cue("时间与预约", "Time and booking", 6, /(?:时间|营业|开放|日期|预约|时段|排队|time|hours|open|date|booking|reservation)/iu),
    cue("适用条件", "Conditions", 4, /(?:适合|建议|注意|条件|要求|suitable|recommend|note|condition|require)/iu),
    cue("体验", "Experience", 4, /(?:体验|感受|喜欢|口味|环境|experience|feel|like|taste|atmosphere)/iu),
  ],
  travel: [
    cue("费用", "Cost", 7, /(?:费用|价格|花费|预算|消费|人均|门票|票价|免费|￥|¥|cost|price|expense|budget|free)/iu),
    cue("交通与地点", "Transport and location", 6, /(?:交通|路线|地址|地点|位于|到达|地铁|公交|火车|飞机|行程|出发|景点|transport|route|address|location|get there|metro|bus|train|flight|itinerary|depart)/iu),
    cue("时间与预约", "Time and booking", 6, /(?:时间|营业|开放|日期|预约|时段|排队|time|hours|open|date|booking|reservation)/iu),
    cue("住宿与餐饮", "Stay and food", 4, /(?:住宿|酒店|民宿|餐饮|餐厅|hotel|stay|food|restaurant)/iu),
    cue("适用条件与提示", "Conditions and tips", 4, /(?:适合|建议|注意|条件|要求|suitable|recommend|note|tip|condition|require)/iu),
  ],
  opinion: [
    cue("观点", "Viewpoint", 7, /(?:我认为|我觉得|笔者认为|作者认为|观点|主张|看法|相信|意见|opinion|argue|believe|viewpoint|I think|author)/iu),
    cue("经历", "Experience", 5, /(?:经历|遇到|当时|记得|亲历|experience|encounter|remember|when I)/iu),
    cue("论据", "Reasoning", 5, /(?:因为|由于|证据|数据|例子|举例|说明|because|since|evidence|data|example|reason)/iu),
    cue("反思", "Reflection", 5, /(?:反思|启示|学到|应该|或许|值得|reflect|lesson|should|perhaps|worth)/iu),
  ],
  general: [
    cue("要点", "Key point", 6, /(?:关键|重点|核心|主要|总之|总的来说|key|main|core|overall|in short)/iu),
    cue("事实与数据", "Facts and data", 5, /(?:数据|研究|结果|显示|发现|事实|data|study|result|show|found|fact)/iu),
    cue("结论", "Conclusion", 5, /(?:结论|因此|建议|conclusion|therefore|suggest)/iu),
  ],
};

const SKIP_SECTION = /^(?:references?|bibliography|acknowledg(?:e)?ments?|作者简介|关于作者|推荐阅读|相关阅读|往期(?:回顾|推荐)?|更多(?:阅读|内容|精彩)|广告|推广|版权(?:声明)?|免责声明|关注我们|订阅|about(?: us)?|subscribe|related(?: articles?| reading)?|more stories|comments?)$/iu;
const PROMO = /(?:扫码|扫描二维码|二维码|扫一扫|长按(?:识别|二维码)|关注(?:公众号|我们|本号|上方)|欢迎关注|敬请关注|星标|置顶|点击(?:上方|下方|蓝字|关注|图片|查看|阅读原文|阅读全文|在看|这里|链接)|阅读原文|阅读全文|推荐阅读|相关阅读|往期回顾|更多精彩|编者按|点赞|点个?在看|在看|转发(?:到|给|朋友圈)|分享到朋友圈|收藏本文|留言|写留言|留言区|喜欢作者|赞赏|打赏|商务合作|广告合作|商业推广|赞助|投稿|转载|免责声明|版权声明|版权所有|版权归|侵删|加(?:微信|客服)|小编(?:微信|的话)|(?:公众号|微信号)\s*[:：]|本文(?:系|为)?(?:转载|编译|授权|广告)|\b(?:scan (?:the )?qr|follow (?:us|our|me)|subscribe|share (?:this|the article)|like this|click (?:here|to read|the link)|read more|read the original|advertisement|sponsored|business inquiries|all rights reserved|copyright|disclaimer|contact us)\b)/iu;
const BOILERPLATE = /(?:\b(?:Download PDF|Article in Press|Rights and permissions|These authors contributed)\b|(?:Received|Accepted|Published)\s*[:：]|下载PDF|文章原载|收稿日期|接受日期)/iu;
const META_LINE = /^(?:编辑|责编|校对|排版|审核|美编|策划|监制|出品|editor|proofreader)\s*[:：]/iu;
const URL_ONLY = /^(?:(?:https?:\/\/|www\.)\S+\s*)+$/iu;
const ABBREVIATION = /(?:\b(?:mr|mrs|ms|dr|prof|sr|jr|vs|etc|fig|no|vol|pp|approx|al|e\.g|i\.e)\.|\b(?:[a-z]\.){2,})$/i;
const MAIN_POINT = /(?:主要|关键|核心|结论|建议|发现|结果显示|总之|overall|key|main|conclusion|finding|important)/iu;
const LEAD_SECTION = /^(?:abstract|summary|摘要|导语|编者按|引言|前言|introduction)$/iu;
const LEADING_HEADING = /^(?:研究问题|研究目的|方法|材料与方法|主要发现|结果|结论|局限|数据|综述范围|比较要点|框架与方法|结论与建议|空白与局限|资源|获取方式与链接|适用条件|注意事项|前提与版本|步骤|注意与限制|发布主体|适用对象|截止与时间|材料与要求|入口|时间|来源与陈述|关键事实|影响|费用|地点|时间与预约|体验|交通与地点|住宿与餐饮|适用条件与提示|观点|经历|论据|反思|要点|事实与数据|study question|methods?|findings?|results?|conclusions?|limitations?|data|review scope|comparisons?|framework and methods|gaps?|resources?|access and links|conditions?|caveats?|prerequisites and version|steps?|notes and limits|issuer|audience|deadline and dates|materials?|entry|time|source and statements|key facts|impact|cost|location|time and booking|experience|transport and location|stay and food|conditions and tips|viewpoint|reasoning|reflection|key point|facts and data)\s*[:：-]\s*/iu;

interface Candidate {
  text: string;
  cue: Cue | null;
  score: number;
  order: number;
}

/** Unknown labels use the general cue set so a classifier change cannot blank the preview. */
function primaryKind(primary: string): Primary {
  const key = (primary ?? "").trim().toLowerCase();
  return PRIMARY_KEYS.has(key) ? (key as Primary) : "general";
}

function normalize(value: string): string {
  return (value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, " ")
    .replace(/[ \t\f\v\u00a0\u3000]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function sectionName(value: string): string {
  return (value ?? "").toLowerCase().replace(/^wechat:/, "").trim();
}

function originalEvidence(record: ArticleRecord, noteUrl?: string): ArticleEvidence[] {
  const items = Array.isArray(record?.evidence) ? record.evidence : [];
  return items.filter((item) => {
    if (!item || typeof item.text !== "string") return false;
    const section = (item.section ?? "").trim().toLowerCase();
    if (section === "paper" || section.startsWith("paper:")) return false;
    if (/^paper-/i.test(item.id ?? "")) return false;
    if (noteUrl) return (section === "xhs:body" || section.startsWith("xhs:image")) && item.sourceUrl === noteUrl;
    try { return new URL(item.sourceUrl).hostname === "mp.weixin.qq.com"; } catch { return false; }
  });
}

function splitSentences(line: string): string[] {
  const out: string[] = [];
  let start = 0;
  const boundary = /([。！？])|([.!?])(\s+)(?=[“"'(\[]?[\p{L}\p{N}])/gu;
  for (const match of line.matchAll(boundary)) {
    const index = match.index ?? 0;
    const punctuation = match[1] ?? match[2]!;
    if (punctuation === "." && ABBREVIATION.test(line.slice(0, index + 1))) continue;
    const end = index + 1;
    const part = line.slice(start, end).trim();
    if (part) out.push(part);
    start = end + (match[2] ? match[3]!.length : 0);
  }
  const tail = line.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function splitPassages(value: string): string[] {
  const out: string[] = [];
  for (const rawLine of normalize(value).split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    out.push(...splitSentences(line));
  }
  return out;
}

function chunkPassage(value: string): string[] {
  const max = CJK.test(value) ? 120 : 260;
  const characters = [...value];
  if (characters.length <= max) return [value];
  const out: string[] = [];
  let start = 0;
  while (start < characters.length) {
    const hardEnd = Math.min(characters.length, start + max);
    if (hardEnd === characters.length) {
      const piece = characters.slice(start).join("").trim();
      if (piece) out.push(piece);
      break;
    }
    let cut = hardEnd;
    const floor = start + Math.floor(max * 0.55);
    for (let at = hardEnd - 1; at >= floor; at -= 1) {
      const character = characters[at]!;
      if (/[，,；;。！？!?、：:]/.test(character)) {
        cut = at + 1;
        break;
      }
      if (character === " ") {
        cut = at;
        break;
      }
    }
    if (cut <= start) cut = hardEnd;
    const piece = characters.slice(start, cut).join("").trim();
    if (piece) out.push(piece);
    start = cut;
    while (start < characters.length && /\s/.test(characters[start]!)) start += 1;
  }
  return out;
}

function usable(value: string): boolean {
  if (PROMO.test(value) || BOILERPLATE.test(value) || META_LINE.test(value) || URL_ONLY.test(value)) return false;
  const visible = [...value].length;
  if (visible < 8) return false;
  const letters = (value.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (letters < 6 || !/\p{L}/u.test(value)) return false;
  return letters / visible >= 0.35;
}

function duplicateKey(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function matchCue(value: string, primary: Primary): Cue | null {
  let best: Cue | null = null;
  for (const candidate of CUES[primary]) {
    if (!candidate.pattern.test(value)) continue;
    if (!best || candidate.weight > best.weight) best = candidate;
  }
  return best;
}

function scoreCandidate(value: string, cueMatch: Cue | null, evidenceIndex: number, sentenceIndex: number, section: string): number {
  let score = Math.max(0, 4 - evidenceIndex * 0.4) + Math.max(0, 2 - sentenceIndex * 0.25);
  score += cueMatch?.weight ?? 0;
  const numbers = Math.min(5, (value.match(/\d+(?:[.,]\d+)?%?/g) ?? []).length);
  score += numbers * 1.2;
  score += Math.min(3, [...value].length / 60);
  if (MAIN_POINT.test(value)) score += 1.5;
  if (LEAD_SECTION.test(section)) score += 0.5;
  return score;
}

function collectCandidates(record: ArticleRecord, primary: Primary, noteUrl?: string): Candidate[] {
  const out: Candidate[] = [];
  let order = 0;
  for (const [evidenceIndex, item] of originalEvidence(record, noteUrl).entries()) {
    const section = sectionName(item.section);
    if (SKIP_SECTION.test(section)) continue;
    for (const [sentenceIndex, passage] of splitPassages(item.text).entries()) {
      for (const chunk of chunkPassage(passage)) {
        const cleaned = normalize(chunk)
          .replace(/^[#>*\s]+/u, "")
          .replace(/^\d+[.)、]\s*/u, "")
          .trim();
        if (!usable(cleaned)) {
          order += 1;
          continue;
        }
        const cueMatch = matchCue(cleaned, primary);
        const text = cleaned.replace(LEADING_HEADING, "").trim() || cleaned;
        out.push({
          text,
          cue: cueMatch,
          score: scoreCandidate(cleaned, cueMatch, evidenceIndex, sentenceIndex, section),
          order,
        });
        order += 1;
      }
    }
  }
  return out;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Keep the cut on a character boundary and prefer a nearby punctuation break. */
function clipUtf8(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value;
  if (maxBytes <= 3) return "";
  const budget = maxBytes - 3;
  let out = "";
  let used = 0;
  for (const character of value) {
    const size = utf8Bytes(character);
    if (used + size > budget) break;
    out += character;
    used += size;
  }
  out = out.trimEnd();
  const boundary = Math.max(
    out.lastIndexOf("。"), out.lastIndexOf("！"), out.lastIndexOf("？"),
    out.lastIndexOf("；"), out.lastIndexOf("，"), out.lastIndexOf("、"),
    out.lastIndexOf("; "), out.lastIndexOf(". "), out.lastIndexOf(", "),
    out.lastIndexOf(" "),
  );
  if (boundary >= Math.floor(out.length * 0.65)) {
    const include = [".", ",", ";"].includes(out[boundary] ?? "") ? 1 : 0;
    out = out.slice(0, boundary + include).trimEnd();
  }
  return `${out}…`;
}

/**
 * A fast, local preview of the article itself, before any paper search or model pass.
 *
 * It only repeats saved WeChat evidence, labels itself as unverified source excerpts, and keeps
 * the whole message within 1200 UTF-8 bytes. Linked-paper evidence is deliberately excluded.
 */
export function contentPreview(record: ArticleRecord, primary: string, language: "zh" | "en", noteUrl?: string): string | null {
  const kind = primaryKind(primary);
  const ranked = collectCandidates(record, kind, noteUrl).sort((a, b) => b.score - a.score || a.order - b.order);
  if (!ranked.length) return null;

  const selected: Candidate[] = [];
  const seen: string[] = [];
  for (const candidate of ranked) {
    if (selected.length >= MAX_EXCERPTS) break;
    const key = duplicateKey(candidate.text);
    if (!key || seen.some((existing) => existing.includes(key) || key.includes(existing))) continue;
    seen.push(key);
    selected.push(candidate);
  }
  if (!selected.length) return null;

  const lines = [noteUrl ? (language === "zh" ? "小红书原文摘录（未经核实）" : "Xiaohongshu excerpts (unverified)") : HEADER[language]];
  for (const candidate of selected) {
    const label = candidate.cue?.label[language] ?? null;
    const inlineCue = label ? candidate.text.toLowerCase().startsWith(label.toLowerCase()) : false;
    const prefix = label && !inlineCue ? `- ${label}${language === "zh" ? "：" : ": "}` : "- ";
    const line = `${prefix}${candidate.text}`;
    const room = MAX_PREVIEW_BYTES - utf8Bytes(lines.join("\n")) - 1;
    if (room <= 0) break;
    if (utf8Bytes(line) <= room) {
      lines.push(line);
      continue;
    }
    const textRoom = room - utf8Bytes(prefix);
    if (textRoom < 24) break;
    const clipped = clipUtf8(candidate.text, textRoom);
    if (clipped && utf8Bytes(clipped) >= 12) lines.push(prefix + clipped);
    break;
  }
  return lines.length > 1 ? lines.join("\n") : null;
}

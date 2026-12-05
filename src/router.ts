import type { Effort, Route, Shape } from "./types";

export interface Decision {
  route: Route | null;
  effort: Effort;
  shape: Shape;
  designated: string | null;
  confidence: number;
  reason: string;
  /** True only for a bounded request that can be answered directly in one quick chat turn. */
  chat: boolean;
  /** The answer depends on current facts outside the machine; a conservative routing hint. */
  web: boolean;
  /** The input with a leading @harness removed. */
  text: string;
  /** Explicit deep-research plan flag; a conservative routing hint for front-desk triage. */
  research: boolean;
  /** True when natural-language routing should be decided by the front-desk triage harness. */
  triage: boolean;
}

export type WorkloadLevel = "light" | "bounded" | "complex";

/**
 * A local, deterministic estimate of how much work a message represents. It is not a route
 * classifier: it only bounds the effort and shape a triage decision may choose, and identifies
 * messages small enough to answer without a second triage-to-worker hop.
 */
export interface WorkloadEstimate {
  level: WorkloadLevel;
  /** The smallest effort this request should receive. */
  effort: Effort;
  /** The largest effort this request should receive unless the person explicitly asked for it. */
  cap: Effort;
  shape: Exclude<Shape, "designated">;
  research: boolean;
  web: boolean;
  orchestrate: boolean;
  /** Self-contained and bounded enough for a direct quick chat reply. */
  direct: boolean;
  signals: string[];
}

const DESIGNATE = /^\s*@([a-z0-9][a-z0-9-]{0,31})\b\s*/i;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;

const ASK =
  /[?？]|\b(?:what|why|how|when|where|who|which|can|could|would|should|is|are|do|does|explain|tell|show|give|recommend|suggest|write|draft|translate|summari[sz]e|compare|help|review|outline|plan)\b|(?:什么|为什么|为何|怎么|如何|哪些|哪个|哪里|多少|能否|是否|可以|能不能|帮我|请你?|麻烦|解释|推荐|建议|写|起草|翻译|总结|概括|比较|对比|列出|给个|给一|算一|整理|规划|设计|评价|点评|检查|(?:^|[，,。；;\s])(?:说说|讲讲|看看))/i;
const FOLLOW_UP =
  /^\s*(?:(?:and|also|plus|then|so|but|what about|what if|how about|why)\b|(?:那|还有|另外|顺便|然后|所以|但是|这个|那个|这些|那些|它|上述|刚才|如果我们))/i;
const HISTORY =
  /\b(?:previous|earlier|above|before|last time|that conversation|this thread|as discussed|that meeting)\b|(?:之前|刚才|上面|上次|前面|之前说|这段对话|这个讨论|那个会议)/i;
const URL = /\b(?:https?:\/\/|www\.)\S+/i;
const FILE_WORK =
  /\b(?:src\/|tests?\/|package\.json|tsconfig|pyproject|\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|cpp|h|swift|json|ya?ml|toml|md|csv|xlsx?|pdf))\b|```|~~~|(?:文件|文件夹|目录|桌面|下载文件夹|附件|PDF|Excel|仓库|代码库|本地)/i;
const WORKSPACE_LOOKUP =
  /\b(?:this|the|my|our)\s+(?:project|repo|repository|codebase|workspace|working tree)\b|(?:这个|当前|本地|我的)(?:项目|仓库|代码库|工作区|工作目录)/i;
const HOST_LOOKUP =
  /\b(?:my (?:tasks?|conversations?|saved items|library|inbox|calendar)|task (?:status|progress)|what (?:tasks?|jobs?) (?:are |is )?(?:running|queued)|recent (?:tasks?|conversations?)|saved (?:items|papers))\b|(?:知识库|收藏夹|已收藏|任务(?:状态|进度)|正在跑的任务|最近的会话|目前(?:在跑|在做|有哪些任务))/i;
const EXTERNAL_ACTION =
  /\b(?:send|post|publish|deploy|install|configure|restart|register|apply|submit|download|upload|browse|click|fill|book|buy|order|schedule|remind|delete|remove|rename|scan|archive)\b|(?:发送|发邮件|发给|寄出|发布|部署|安装|配置|重启|注册|申请|提交|下载|上传|浏览|点击|填写|预约|订购|购买|删除|移除|重命名|扫描|打开(?:文件|链接|网页)|提醒|定时|闹钟|日程|日历)/i;
const MAIL_ACTION =
  /\b(?:log ?in(?:to)?|sign ?in(?:to)?)\b[^.\n]{0,40}\b(?:outlook|email|e-mail|mail|inbox|mailbox|account|website|service)?\b|\b(?:check|read|open|look at|sort|scan|archive|reply to)\b[^.\n]{0,30}\b(?:inbox|mailbox|email|e-mail|mail|outlook|account)\b|(?:查|查收|查看|读取|打开|整理|清理|归档|分类|删除|回复|转发)[^。！？\n]{0,16}(?:收件箱|邮箱|邮件|Outlook)|(?:检查|查看)[^。！？\n]{0,12}(?:收件箱|邮箱|Outlook)|(?:登录|登陆|登入)[^。！？\n]{0,20}(?:收件箱|邮箱|邮件|Outlook|账户|账号|网站|服务)|(?:收件箱|邮箱|邮件)(?:里|中|的)/i;
const DRAFT =
  /\b(?:draft|write|compose|prepare|help me (?:draft|write|compose))\b[^.\n]{0,50}\b(?:email|e-mail|note|letter|memo|message|cover letter|outline|summary|reply)\b|(?:帮我|请)?(?:写|起草|拟)(?:一封|一份|一段|个)?[^。！？\n]{0,32}(?:邮件|信|通知|备忘录|提纲|大纲|文案|摘要)/i;
const HARD_ACTION =
  /\b(?:send|post|publish|submit|deploy|install|restart|delete|remove|archive|log ?in(?:to)?|sign ?in(?:to)?)\b|(?:发送|发邮件|发给|寄出|发布|部署|安装|重启|删除|移除|归档|登录|登陆|登入|查收|收件箱)/i;
const FILE_ORGANIZE = /(?:整理|清理|归档|重命名)[^。！？\n]{0,24}(?:文件|文件夹|目录|桌面|下载)/i;
const BUILD_WORK =
  /\b(?:fix|debug|refactor|implement|compile|build|migrate|add|update|edit|change|write|create)\b[^.\n]{0,40}\b(?:code|bug|function|class|component|script|program|test|tests|file|config|repo|repository|endpoint|api|parser)\b|\b(?:run|execute)\b[^.\n]{0,30}\b(?:tests?|build|command|script)\b|(?:修复|调试|重构|实现|编译|新增|修改|更新|编辑|编写|创建)[^。！？\n]{0,30}(?:代码|脚本|程序|函数|测试|文件|配置|仓库|接口)|(?:运行|执行)[^。！？\n]{0,20}(?:测试|脚本|命令)/i;
const REMINDER = /\b(?:remind|reminder|schedule|calendar|timer)\b|(?:提醒|定时|闹钟|日程|日历)/i;
const HIGH_STAKES = /\b(?:medical|clinical|diagnos(?:is|e)|prescription|dosage|legal|lawsuit|investment|tax advice)\b|(?:病情|临床|诊断|处方|用药|药量|手术|法律|诉讼|投资|税务)/i;

const RESEARCH =
  /\b(?:deep research|research report|(?:do|conduct|write|prepare|produce|draft|run)\b[^.\n]{0,40}\b(?:literature|systematic|evidence|research)\s+review|systematic review|meta[- ]analysis|survey (?:the )?literature)\b|(?:深度研究|深度调研|系统综述|系统性文献综述|研究综述|证据综述)/i;
const ZH_RESEARCH_VERB = /(?:做|写|完成|准备|开展)[^。！？\n]{0,32}(?:文献综述|系统综述|研究综述|证据综述)/i;
const RESEARCH_ANGLE = /(?:切入角度|角度|思路|大纲|提纲)/i;
const DEEP_REQUEST =
  /\b(?:deep research|in[- ]depth|exhaustive|systematic(?:ally)? (?:review|comparison|compare|analysis)|comprehensive (?:review|audit|analysis)|full[- ]scale audit|end[- ]to[- ]end audit|deep dive)\b|(?:深度研究|深度调研|系统(?:性)?(?:综述|文献综述|对比|比较|评估|梳理|调研)|全面(?:审查|评估|调研|梳理)|详尽(?:分析|评估)|彻底(?:审查|重构|排查))/i;
const QUICK_REQUEST =
  /\b(?:quick(?:ly)?|brief(?:ly)?|concise(?:ly)?|one[- ]liner|tl;?dr|in (?:one|two|three) sentences?|max(?:imum)? \d+ words?|under \d+ words?)\b|(?:快速|简短|简要|简单说|一句话|两句话|三句话|\d+\s*字以内|不超过\s*\d+\s*字|控制在\s*\d+\s*字|(?:就行|即可|就够了)\s*[。！!]?$)/i;
const ORCHESTRATE =
  /\b(?:orchestrate|break (?:it|this) down|split (?:it|this) into|in parallel|several parts|multi[- ]step plan|workstreams?)\b|(?:拆分|分成[^。！？\n]{0,8}(?:部分|步)|并行|多步骤|分工)/i;
const DISCUSS =
  /\b(?:run|use|organize|hold)\b[^.\n]{0,24}\b(?:a )?(?:multi[- ]agent (?:discussion|debate)|adversarial review)\b|(?:请|让|用|安排|组织|发起)[^。！？\n]{0,16}(?:多代理|多智能体|多个子代理|子代理们?)[^。！？\n]{0,12}(?:讨论|辩论|交叉质疑)/i;

export function requestsDiscussion(text: string): boolean {
  return DISCUSS.test(text);
}

const CURRENT_TIME = /\b(?:today|tomorrow|this (?:week|month|year)|latest|current|currently|now|as of|20[2-5]\d)\b|(?:今天|明天|本周|今年|目前|当前|现在|最新|20[2-5]\d)/i;
const CURRENT_FACT =
  /\b(?:weather|forecast|price|prices|pricing|exchange rate|stock price|news|headlines|policy|regulation|deadline|schedule|release|version|availability|eligibility|reports?|statistics?)\b|(?:天气|气温|降雨|价格|汇率|股价|新闻|政策|法规|截止|日程|发布|版本|开放|申请|资格|报告|统计|数据集)/i;
const EXPLICIT_WEB =
  /\b(?:search (?:the )?(?:web|internet)|look (?:it )?up online|google|browse|fetch (?:the )?(?:url|page))\b|(?:联网|上网|网上查|搜一下|查一下最新|打开链接)/i;

const FORMAL =
  /\b(?:report|memo|proposal|manuscript|white ?paper|rebuttal|literature review|systematic review|policy analysis|architecture|pipeline|roadmap|migration|audit|benchmark|dataset|sensitivity analysis|model|simulation|sop)\b|(?:报告|备忘录|项目书|基金申请|论文|白皮书|审稿意见|回复信|文献综述|系统综述|政策分析|架构|流水线|路线图|迁移|审计|基准|数据集|敏感性分析|模型|仿真|技术路线|实施方案)/i;
const DESIGN =
  /\b(?:design|architecture|pipeline|roadmap|migration|rollout|strategy)\b|(?:设计|架构|流水线|路线图|迁移|落地方案|实施方案|规划方案|技术路线)/i;
const COMPARE =
  /\b(?:compare|comparison|comparative|versus|vs\.?|trade[- ]?offs?|which (?:is|one is) better|differences?)\b|(?:对比|比较|相比|优缺点|哪个更好|不同点|区别|差异)/i;
const MULTI =
  /\b(?:then|after that|as well as|across|respectively|each|both|while|whereas)\b|(?:同时|并且|然后|分别|各自|还要|一方面|另一方面|首先|其次|最后)/i;
const LIST_ITEM = /^\s*(?:\d{1,2}[.)、]|[-*•])\s+\S/m;

function weightedLength(text: string): number {
  return text.length + 2 * (text.match(CJK)?.length ?? 0);
}

function countLines(text: string, re: RegExp): number {
  let count = 0;
  for (const line of text.split("\n")) if (re.test(line)) count++;
  return count;
}

function hasResearch(text: string): boolean {
  if (RESEARCH.test(text)) return true;
  return ZH_RESEARCH_VERB.test(text) && !RESEARCH_ANGLE.test(text);
}

function countSeparatedItems(text: string): number {
  const first = text.split(/[。！？!?]\s*/)[0] ?? text;
  return first
    .split(/[,，、;；]/)
    .map((part) => part.trim())
    .filter(Boolean).length;
}

/**
 * Estimate the work envelope from structure and a small set of high-precision cues. The front desk
 * still owns semantic route selection; this function prevents a short everyday ask from inheriting a
 * standard/deep budget, and keeps a genuinely multi-step or current-facts ask from being labelled
 * quick merely because its wording is short.
 */
export function estimateWorkload(raw: string): WorkloadEstimate {
  const text = raw.trim();
  const signals: string[] = [];
  const research = hasResearch(text);
  const orchestrate = ORCHESTRATE.test(text) || requestsDiscussion(text);
  const deep = DEEP_REQUEST.test(text) || research;
  const quick = QUICK_REQUEST.test(text);
  const web = research || EXPLICIT_WEB.test(text) || /(?:天气|forecast|weather)/i.test(text) || (CURRENT_TIME.test(text) && CURRENT_FACT.test(text));
  const long = weightedLength(text);
  const items = countSeparatedItems(text);
  const compare = COMPARE.test(text);
  const design = DESIGN.test(text);
  const formal = FORMAL.test(text);
  const multi = MULTI.test(text);
  const mailAction = MAIL_ACTION.test(text);
  const hardAction = HARD_ACTION.test(text) || mailAction;
  const draft = DRAFT.test(text) && !hardAction;
  const external = (EXTERNAL_ACTION.test(text) || mailAction) && !draft;
  const build = BUILD_WORK.test(text);
  const files = FILE_WORK.test(text);
  const workspace = WORKSPACE_LOOKUP.test(text);
  const url = URL.test(text);
  const listItems = countLines(text, LIST_ITEM);
  const questions = (text.match(/[?？]/g) ?? []).length;
  const conjunctions = (text.match(/\b(?:and|plus)\b/gi) ?? []).length;
  const explicitWeb = EXPLICIT_WEB.test(text);

  let score = 0;
  if (research) {
    score += 10;
    signals.push("research");
  }
  if (orchestrate) {
    score += 5;
    signals.push("split");
  }
  if (deep && !research) {
    score += 3;
    signals.push("deep");
  }
  if (web) {
    score += 4;
    signals.push(explicitWeb ? "web asked" : "current facts");
  }
  if (external) {
    score += 4;
    signals.push("external action");
  }
  if (FILE_ORGANIZE.test(text)) {
    score += 2;
    signals.push("file organisation");
  }
  if (build) {
    score += 4;
    signals.push("workspace edit");
  }
  if (files || url) {
    score += 2;
    signals.push(url ? "URL" : "files");
  }
  if (workspace) {
    score += 4;
    signals.push("workspace lookup");
  }
  if (design) {
    score += 2;
    signals.push("design");
  }
  if (compare) {
    score += 1;
    signals.push("comparison");
  }
  if (compare && items >= 3) {
    score += 2;
    signals.push("multiple options");
  }
  if (formal) {
    score += 1;
    signals.push("formal deliverable");
  }
  if (multi || conjunctions >= 2) score += 1;
  if (listItems >= 2) {
    score += 2;
    signals.push("list");
  }
  if (questions >= 2) score += 1;
  if (long >= 420) score += 1;
  if (long >= 700) score += 1;
  if (quick) {
    score -= 4;
    signals.push("bounded wording");
  }
  if (!signals.length) signals.push(long <= 180 ? "short bounded ask" : "ordinary request");

  const level: WorkloadLevel = research || deep || score >= 4 ? "complex" : long <= 180 ? "light" : "bounded";
  const cap: Effort = research ? (quick ? "standard" : "deep") : quick ? "quick" : deep ? "deep" : score >= 4 ? "standard" : "quick";
  const effort: Effort = research ? cap : quick ? "quick" : deep ? "deep" : score >= 4 ? "standard" : "quick";
  const shape: WorkloadEstimate["shape"] = research || orchestrate || (deep && compare) ? "orchestrated" : "single";

  const ask = ASK.test(text);
  const followUp = FOLLOW_UP.test(text);
  const history = HISTORY.test(text);
  const reminder = REMINDER.test(text);
  const direct =
    ask &&
    !followUp &&
    !history &&
    !reminder &&
    !research &&
    !orchestrate &&
    !deep &&
    !web &&
    !external &&
    !HIGH_STAKES.test(text) &&
    !build &&
    !files &&
    !workspace &&
    !HOST_LOOKUP.test(text) &&
    !url &&
    level !== "complex" &&
    long <= 360 &&
    !/#null:/.test(text);
  if (direct) signals.push("direct reply");

  return { level, effort, cap, shape, research, web, orchestrate, direct, signals: [...new Set(signals)] };
}

/**
 * Intake parser.
 *
 * Explicit syntax is authoritative: a leading `@harness` is never re-routed, and upstream pins for
 * route and effort bypass this estimate. For natural language, the deterministic estimate is carried
 * as a lower/upper bound for front-desk triage. A clearly bounded, self-contained ask goes straight
 * to a one-turn chat reply instead of spending an extra triage call; everything else is still handed
 * to triage, which either replies or dispatches under host-enforced trust boundaries.
 */
export function route(raw: string): Decision {
  const at = DESIGNATE.exec(raw);
  const designated = at ? at[1]!.toLowerCase() : null;
  const input = at ? raw.slice(at[0].length) : raw;
  const trimmed = input.trim();
  const estimate = estimateWorkload(trimmed);
  if (!trimmed || !/[\p{L}\p{N}]/u.test(trimmed)) {
    return {
      route: null,
      effort: "quick",
      shape: designated ? "designated" : "single",
      designated,
      confidence: 0,
      reason: "not a task: empty or punctuation only",
      chat: false,
      web: false,
      text: input,
      research: false,
      triage: false,
    };
  }
  if (designated) {
    return {
      route: "explore",
      effort: estimate.effort,
      shape: "designated",
      designated,
      confidence: 1,
      reason: `designated @${designated}; ${estimate.effort} workload`,
      chat: false,
      web: estimate.web,
      text: input,
      research: false,
      triage: false,
    };
  }
  if (estimate.direct) {
    return {
      route: "explore",
      effort: "quick",
      shape: "single",
      designated: null,
      confidence: 0.85,
      reason: `bounded request: one direct quick reply (${estimate.signals.join(", ")})`,
      chat: true,
      web: false,
      text: input,
      research: false,
      triage: false,
    };
  }
  return {
    route: "explore",
    effort: estimate.effort,
    shape: estimate.shape,
    designated: null,
    confidence: 1,
    reason: `triage by harness; ${estimate.level} workload, ${estimate.effort}, ${estimate.shape}`,
    chat: false,
    web: estimate.web,
    text: input,
    research: estimate.research && !requestsDiscussion(trimmed),
    triage: true,
  };
}

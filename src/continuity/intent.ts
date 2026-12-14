/**
 * What a message is asking for, decided locally and before any queue.
 *
 * The distinction this file exists to make is the one the product is built on: recalling what
 * happened, asking a question about it, and asking for work to be done are three different requests.
 * "昨天说要重跑吗" is a question about a plan. "那就重跑" is work. A classifier that confuses them
 * either answers a request for work with a summary, or starts a run because someone asked a question.
 *
 * Nothing here calls a model. A local rule that is wrong is a rule a person can correct in the next
 * message; a model call that is wrong is a run that already cost money.
 */

export type ContinuityKind = "recall" | "followup" | "execute" | "status" | "chat";

export interface Intent {
  kind: ContinuityKind;
  language: "zh" | "en";
  /** Mentions a time ("yesterday", "last time", "上次"). */
  timeRef: boolean;
  /** The local calendar day the message points at, when it names one. */
  day: number | null;
  question: boolean;
  /** Refers back with a pronoun ("那就", "接着", "then", "so"), so a bound topic may be the target. */
  anaphoric: boolean;
  /** The message asks for work to be done, whatever else it says. */
  action: boolean;
}

const ZH = /[\u3400-\u9fff]/;

/**
 * Verbs that can only be a request for work: nobody asks "did we redeploy yesterday" and means it as
 * a recollection without the question form, which is caught below.
 */
const STRONG_ACTION = /\b(?:rerun|re-run|deploy|publish|migrate|apply|export|install|uninstall)\b|重跑|重新跑|跑一遍|实测|部署|发布|迁移|导出|安装|卸载|提交/iu;

/** Verbs that are also ordinary description ("the script I generated"). Weaker evidence. */
/**
 * A strong verb that is really the first half of a noun.
 *
 * "发布节奏是怎么定的" is a question about a convention; treating 发布 as an instruction sends it to the
 * queue as work. The compound is removed before the verb is looked for, so "确认发布节奏后发布" still
 * reads as an instruction.
 */
const NOUN_OF_STRONG_VERB = /(?:重跑|重新跑|部署|发布|迁移|导出|安装|卸载|提交|实测)(?:节奏|流程|规则|计划|习惯|策略|步骤|记录|说明|时间|日期|清单|方案|口径|约定)/gu;

const WEAK_ACTION = /\b(?:run|execute|start|build|create|write|fix|patch|send|generate|update|delete|remove|save|compare|summari[sz]e|extract|tabulate|plot|chart)\b|开始|动手|生成|另做|另起|再做|单独做|写一[个份下]|修改|改成|修好|修复|发送|保存|存档|删除|更新|对比|比较|汇总|统计|整理成|做成|制表|画图|绘图|出图|写成|写成一[个份]|存下来|存一[份下]|落到文档|出个报告|出报告/iu;

/** Asking about a plan is not asking for it to be carried out. */
const ASKS_ABOUT_ACTION = /(?:要不要|是否要|该不该|需不需要|是不是要|说(?:好)?要|说了要|打算|计划|should (?:i|we)|do you want me to|did we say|was i supposed to|said we(?:'d| would)|planning to|going to)/iu;

/** A past-tense question about an action is a question, not an instruction. */
const PAST_QUESTION = /\b(?:did|have|has|had|was|were)\b[^?？]{0,40}\b(?:run|build|write|fix|deploy|send|create|generate|update|apply|delete|remove|migrate)\b|(?:上次|昨天|之前|刚才)[^。！？\n]{0,20}(?:做|写|改|跑|生成|部署|发送)的/iu;

const TIME_REF = /\b(?:yesterday|last night|last time|earlier|previously|this morning|the other day)\b|昨天|昨晚|昨日|上次|上一回|上回|前一次|前一回|刚才|刚刚|之前|前面|那天|上周|上个?星期|早些时候|今早/iu;

/**
 * A past-qualified act of talking.
 *
 * "our last discussion", "the previous conversation", "上回聊的" — a question about something that
 * was said before is a recollection whatever verbs the sentence happens to use. Matching the *act*
 * with a past qualifier rather than a list of sentence patterns is what lets a paraphrase it has never
 * seen still be read as asking about the record.
 */
const PAST_ROUND = /\b(?:last|previous|earlier|prior|recent)\b[^?？]{0,28}\b(?:discussion|conversation|talk|exchange|round|session|chat|takeaway|outcome|conclusion)\b|\b(?:last time|previously|back then)\b/iu;

const PAST_ROUND_ZH = /(?:上回|上次|前一次|前一回|之前|昨天|那天|早些时候)[^。！？\n]{0,16}(?:讨论|聊|谈|说|提|商量|商定|沟通|对话)/iu;

const RECALL = /\b(?:where (?:did|were|are) we|what (?:did|have) we|remind me|recap|catch me up|status of|what happened (?:with|to)|how far|pick up where|what(?:\u2019s| is| was) the (?:situation|state))\b|(?:到哪|哪一步|哪步|第几步|怎么样|进展|进度|结论|结果|做了什么|做到|接着|继续说|上次那|上回那|昨天那|前一天那|回顾|回忆|还记得|记不记得|说一下上次|什么情况|什么状况|现在如何|怎么说的|怎么定的|当时)/iu;

const QUESTION = /[?？]|\b(?:what|why|how|which|when|who|whether|can|could|is|are|do|does|did)\b|为什么|怎么|怎样|如何|是否|能不能|可不可以|什么|哪一?个|多少|有没有|[吗嘛]/iu;

const STATUS_Q = /^\s*(?:status|progress|any updates?|what'?s (?:running|going on|happening)(?: now)?|(?:is )?anything (?:still )?running)\s*[?.!]*\s*$|(?:跑|做|处理)(?:完|好)了?\s*[吗嘛?？]|(?:还)?在(?:跑|运行|做)吗|^\s*(?:现在|目前)?(?:的)?(?:进展|进度|状态)(?:怎么样|如何)?了?[?？]?\s*$/iu;

const ANAPHORIC = /^\s*(?:那就|那就按|就按|那就先|接着|然后再|再|好[，,]?\s*(?:就|那)|ok[,\s]+(?:then|so)|then|so)\b|^\s*(?:这个|那个|它|上面|刚才说|前面说)/iu;

/** Local calendar midnight, so "yesterday" means the person's yesterday and not UTC's. */
export function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayOf(text: string, now: number): number | null {
  const base = startOfLocalDay(now);
  if (/昨天|昨晚|昨日|yesterday|last night/iu.test(text)) return base - 86_400_000;
  if (/前天|the day before/iu.test(text)) return base - 2 * 86_400_000;
  if (/今天|today|this morning|今早/iu.test(text)) return base;
  return null;
}

/**
 * The classification.
 *
 * Order matters. A status question is answered from the store and never starts anything. An action
 * verb wins over a recall word, because "继续昨天分析并保存报告" is work and must not be answered with
 * a summary — unless the message is asking *about* that plan rather than asking for it.
 */
export function classifyIntent(text: string, now = Date.now()): Intent {
  const language: "zh" | "en" = ZH.test(text) ? "zh" : "en";
  const strong = STRONG_ACTION.test(text.replace(NOUN_OF_STRONG_VERB, " "));
  const weak = WEAK_ACTION.test(text);
  const asksAbout = ASKS_ABOUT_ACTION.test(text);
  const pastQuestion = PAST_QUESTION.test(text);
  const timeRef = TIME_REF.test(text) || PAST_ROUND.test(text) || PAST_ROUND_ZH.test(text);
  const recallWord = RECALL.test(text);
  const question = QUESTION.test(text);
  const anaphoric = ANAPHORIC.test(text);
  const status = STATUS_Q.test(text.trim());
  // "重跑 C 吗？" asks whether to run; it does not ask for a run.
  const askingForm = /[吗嘛][？?]?\s*$/u.test(text);
  const action = !asksAbout && !pastQuestion && !askingForm && (strong || (weak && !(question && (timeRef || recallWord))));
  const kind: ContinuityKind = status
    ? "status"
    : action
      ? "execute"
      : (timeRef && (recallWord || question)) || recallWord
        ? "recall"
        : "chat";
  return { kind, language, timeRef, day: dayOf(text, now), question, anaphoric, action };
}

/** Terms a topic can be matched on: Latin words of 3+ letters, and Han character pairs. */
export function matchTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const word of text.toLowerCase().matchAll(/[a-z][a-z0-9+#]{2,}/g)) terms.add(word[0]);
  for (const run of text.matchAll(/[\u3400-\u9fff]{2,}/g)) {
    const chars = [...run[0]];
    for (let i = 0; i + 2 <= chars.length; i += 1) terms.add(chars.slice(i, i + 2).join(""));
  }
  return terms;
}

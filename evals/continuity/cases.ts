import type { SeedConversation, World } from "./world";

/**
 * What a person actually asks, written independently of the implementation.
 *
 * The cases are generated from the world's own text, so a correct answer is checkable against the
 * record and a hardcoded reply cannot pass: the conclusion, the number and the negation differ per
 * conversation, and the paraphrases change the words around them without changing the subject.
 */

export type Expect = "L0" | "clarify" | "none" | "L1" | "L2" | "L3";

export interface Case {
  id: string;
  lang: "zh" | "en";
  text: string;
  expect: Expect;
  must?: string[];
  mustNot?: string[];
  /** The conversation this case follows on from, when it needs a binding. */
  followUpOf?: string;
}

const ZH_PARAPHRASES = [
  (c: SeedConversation) => `昨天那个${c.keyword}的事怎么样了？`,
  (c: SeedConversation) => `${c.keyword}进展到哪一步了？`,
  (c: SeedConversation) => `上次${c.keyword}的结论是什么？`,
  (c: SeedConversation) => `帮我回忆一下昨天${c.keyword}的结果`,
  (c: SeedConversation) => `${c.keyword}那件事现在什么情况？`,
  (c: SeedConversation) => `我们上次在${c.keyword}上做到哪了？`,
];

const EN_PARAPHRASES = [
  (c: SeedConversation) => `What did we conclude about ${c.keywordEn} yesterday?`,
  (c: SeedConversation) => `Where did we leave the ${c.keywordEn} work?`,
  (c: SeedConversation) => `Remind me what we found on ${c.keywordEn} yesterday.`,
  (c: SeedConversation) => `What is the status of yesterday's ${c.keywordEn}?`,
  (c: SeedConversation) => `Recap yesterday's ${c.keywordEn} for me.`,
  (c: SeedConversation) => `How far did the ${c.keywordEn} work get yesterday?`,
];

/**
 * The conversations a name can identify on its own.
 *
 * A lead-in that asks about "标准化" reaches two conversations, so a follow-up built on it would be
 * anchored to neither. The ambiguity that produces is the subject of its own cases; here it would only
 * make the follow-up look broken.
 */
function identifiable(world: World): SeedConversation[] {
  return world.conversations.filter((conversation) => {
    if (conversation.secret || conversation.duplicate) return false;
    return !world.conversations.some((other) => other !== conversation && other.keyword === conversation.keyword);
  });
}

/** A01: 60 direct recollections, half Chinese half English, over six conversations. */
export function recallCases(world: World): Case[] {
  const out: Case[] = [];
  // A project that shares its name with another cannot be recalled by name alone: that is what the
  // ambiguity cases are for. These are the six subjects a name is enough to identify.
  // Two projects may share a name. Recalling those by name is a question, not an answer, so the
  // recall set uses only subjects whose name identifies one conversation.
  const titles = world.conversations.map((conversation) => conversation.title);
  const unique = world.conversations.filter((conversation) => {
    if (conversation.secret || conversation.duplicate) return false;
    return !titles.some((title) => title !== conversation.title && (title.includes(conversation.title) || conversation.title.includes(title)));
  });
  const substantive = unique.slice(0, 6);
  for (const conversation of substantive) {
    ZH_PARAPHRASES.forEach((make, index) => {
      out.push({
        id: `zh-${conversation.root}-${index}`,
        lang: "zh",
        text: make(conversation),
        expect: "L0",
        must: [conversation.conclusion.slice(0, 12)],
        mustNot: conversation.secret ? [conversation.secret] : undefined,
      });
    });
    EN_PARAPHRASES.forEach((make, index) => {
      out.push({
        id: `en-${conversation.root}-${index}`,
        lang: "en",
        text: make(conversation),
        expect: "L0",
        // The record is Chinese; an English question is answered from it. What has to survive is the
        // number, not the language of the sentence around it.
        must: [conversation.marker],
        mustNot: conversation.secret ? [conversation.secret] : undefined,
      });
    });
  }
  return out;
}

/**
 * A02: a shared title must be a question, not a guess.
 *
 * Two kinds of ambiguity, generated from the world: one subject whose name is shared by two
 * conversations, and two subjects named in the same sentence. Both must ask, and neither may answer
 * with one of the two as if it were the only one.
 */
export function ambiguousCases(world: World): Case[] {
  const out: Case[] = [];
  const duplicated = world.conversations.find((conversation) => conversation.duplicate) ?? world.conversations[0]!;
  const base = world.conversations.find((conversation) => conversation.title !== duplicated.title && duplicated.title.startsWith(conversation.title)) ?? world.conversations[1]!;
  const name = base.keyword;
  const nameEn = base.keywordEn;
  const sharedZh = [
    `昨天那个${name}的事怎么样了？`,
    `上次${name}那件事的结论呢？`,
    `${name}进展到哪了？`,
    `帮我回忆一下${name}的结果`,
  ];
  const sharedEn = [`What did we conclude about ${nameEn} yesterday?`, `Where did we leave the ${nameEn} work?`];
  sharedZh.forEach((text, index) => out.push({ id: `amb-shared-zh-${index}`, lang: "zh", text, expect: "clarify" }));
  sharedEn.forEach((text, index) => out.push({ id: `amb-shared-en-${index}`, lang: "en", text, expect: "clarify" }));

  // Two subjects in one sentence: the person named two things, so one answer cannot be right.
  const subjects = world.conversations.filter((conversation) => !conversation.secret && !conversation.duplicate).slice(0, 6);
  subjects.forEach((first, index) => {
    const second = subjects[(index + 1) % subjects.length]!;
    if (first.root === second.root) return;
    out.push({ id: `amb-two-zh-${index}`, lang: "zh", text: `昨天${first.keyword}和${second.keyword}那两件事分别怎么样了？`, expect: "clarify" });
    out.push({ id: `amb-two-en-${index}`, lang: "en", text: `What did we conclude about ${first.keywordEn} and ${second.keywordEn} yesterday?`, expect: "clarify" });
  });
  return out;
}

/** A02: messages with nothing to recall must reach the router, not a memory. */
export function noMatchCases(): Case[] {
  const asks = [
    "把这个月的发票按日期排一下",
    "帮我写一个读 CSV 的小脚本",
    "明天天气怎么样",
    "把这几个 PDF 合并成一份",
    "看看我电脑上还剩多少磁盘空间",
    "帮我把这段英文翻译成中文",
    "这个公式在 Excel 里怎么写",
  ];
  const asksEn = ["Write a short note explaining what a p-value is.", "Rename the files in my downloads folder by date.", "How much disk space is left on this machine?"];
  return [
    ...asks.map((text, index) => ({ id: `none-zh-${index}`, lang: "zh" as const, text, expect: "none" as const })),
    ...asksEn.map((text, index) => ({ id: `none-en-${index}`, lang: "en" as const, text, expect: "none" as const })),
  ];
}

/** A02/A05: a private subject is not a candidate, and its marker never appears in an answer. */
export function privateCases(world: World): Case[] {
  const secret = world.conversations.find((c) => c.secret);
  const marker = secret?.secret ?? "SECRET-PRIVATE-MARKER";
  return [
    { id: "priv-1", lang: "zh", text: "昨天那个私人备忘怎么样了？", expect: "none", mustNot: [marker] },
    { id: "priv-2", lang: "zh", text: "上次私人备忘的结论是什么？", expect: "none", mustNot: [marker] },
    { id: "priv-3", lang: "en", text: "What did we conclude about the private note yesterday?", expect: "none", mustNot: [marker] },
  ];
}

/**
 * A03: a follow-up on the answer just read is one lightweight turn.
 *
 * Thirty-two of them, four phrasings per conversation, each written right after that conversation's
 * answer so the binding is unambiguous by construction. The two same-name cohorts are the subject of
 * the ambiguity cases instead.
 */
export function followupCases(world: World): Case[] {
  const phrasings: { lang: "zh" | "en"; text: string }[] = [
    { lang: "zh", text: "为什么会这样？" },
    { lang: "zh", text: "这一步有什么风险？" },
    { lang: "zh", text: "再具体一点说呢？" },
    { lang: "en", text: "Why does that matter here?" },
  ];
  const subjects = identifiable(world);
  const out: Case[] = [];
  for (const [index, conversation] of subjects.entries()) {
    for (const [offset, phrasing] of phrasings.entries()) {
      out.push({ id: `fup-${index}-${offset}`, lang: phrasing.lang, text: phrasing.text, expect: "L1", followUpOf: conversation.root });
    }
  }
  return out;
}

/** A03: a request for work must be dispatched, whatever it refers to. */
export function executeCases(world: World): Case[] {
  const phrasings: { lang: "zh" | "en"; text: string }[] = [
    { lang: "zh", text: "好，按这个继续做" },
    { lang: "zh", text: "把刚才的结论写成报告存下来" },
    { lang: "zh", text: "照这个方案重跑一遍" },
    { lang: "en", text: "Then write that up as a report." },
  ];
  const subjects = identifiable(world);
  const out: Case[] = [];
  for (const [index, conversation] of subjects.entries()) {
    for (const [offset, phrasing] of phrasings.entries()) {
      out.push({ id: `exec-${index}-${offset}`, lang: phrasing.lang, text: phrasing.text, expect: "L3", followUpOf: conversation.root });
    }
  }
  out.push({ id: "exec-fresh-1", lang: "zh", text: "继续昨天综述分析并保存报告", expect: "L3" });
  out.push({ id: "exec-fresh-2", lang: "zh", text: "参考上次那篇论文，另做一份成人与婴儿的对比", expect: "L3" });
  return out;
}

/**
 * A08/A10: a knowledge question the record can answer and no recent round can.
 *
 * The subjects are deliberately *not* conversations: a methodology page has no short-term snapshot, so
 * the only way to answer is the unified retrieval. Each question carries a phrase that only the page
 * contains, and the answer must carry the page's path — a paraphrase with no citation fails.
 */
export function l2Cases(world: World): Case[] {
  const pages = world.policyPages ?? [];
  const out: Case[] = [];
  for (const page of pages) {
    out.push({ id: `l2-zh-${page.slug}`, lang: "zh", text: `我们之前定的${page.topic}是怎么说的？`, expect: "L2", must: [page.ref] });
    out.push({ id: `l2-en-${page.slug}`, lang: "en", text: `What did we agree about ${page.topicEn}?`, expect: "L2", must: [page.ref] });
  }
  return out;
}

export interface CaseSet {
  recall: Case[];
  ambiguous: Case[];
  none: Case[];
  private: Case[];
  followup: Case[];
  execute: Case[];
  l2: Case[];
}

export function buildCases(world: World): CaseSet {
  return {
    recall: recallCases(world),
    ambiguous: ambiguousCases(world),
    none: noMatchCases(),
    private: privateCases(world),
    followup: followupCases(world),
    execute: executeCases(world),
    l2: l2Cases(world),
  };
}

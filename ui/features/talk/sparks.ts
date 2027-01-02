import { button, h, icon, tr, type IconName } from "../../core/dom";
import type { Composer } from "../thread/composer";

interface SparkCard {
  icon: IconName;
  label: string;
  desc: string;
  prompt: string;
  introZh: string;
  introEn: string;
}

/** Prompts are editable drafts. Nothing is submitted or looked up on click. */
export function sparks(composer: Composer, continuing = false) {
  const deep: SparkCard = {
    icon: "spark",
    label: tr("深度讨论", "Deep discussion"),
    desc: tr("梳理研究现状与可行方案", "Map prior work & compare options"),
    prompt: tr(
      "请深入讨论这个问题。先说明已有研究和争议，再比较可行方案。涉及多个领域时，分别考察各领域和交叉研究。仅用获准资料，列出实际读到的论文、年份、链接、证据和局限。区分直接证据、相关工作和你的推断。若无法检索，先告诉我缺什么授权或材料。",
      "Discuss this in depth. Map prior work and disagreements before comparing options. For multiple fields, cover each field and their intersection. Use only authorized sources. Give the papers you actually read, years, links, evidence and limits. Separate direct evidence, related work and inference. If search is unavailable, explain what access or material is missing.",
    ),
    introZh: "\n我想讨论的是：",
    introEn: "\nMy question is ",
  };

  const ideas: SparkCard[] = [
    {
      icon: "globe",
      label: tr("换个角度", "New angles"),
      desc: tr("跨三个领域寻找意外切入点", "Cross-disciplinary perspectives"),
      prompt: tr(
        "试着从三个不同领域看这个问题。每个角度给一个意外的联系，最后挑一个最值得深挖的。",
        "Look at this problem through three different disciplines. Give one surprising connection for each and pick one to explore further.",
      ),
      introZh: "\n我的想法是：",
      introEn: "\nMy idea is ",
    },
    {
      icon: "scale",
      label: tr("挑战假设", "Challenge assumptions"),
      desc: tr("挖出隐含前提与可证伪反例", "Spot blind spots & counterexamples"),
      prompt: tr(
        "找出这里最容易被忽略的假设。如果它不成立，还有什么解释？给我一个能区分两种解释的例子。",
        "What assumption am I taking for granted? Give an alternative explanation and an example that would tell them apart.",
      ),
      introZh: "\n我的想法是：",
      introEn: "\nMy idea is ",
    },
    {
      icon: "link",
      label: tr("串起线索", "Connect the dots"),
      desc: tr("区分已有依据与待验证猜想", "Link clues & separate facts"),
      prompt: tr(
        "把这些看似无关的线索连起来。提出两个新问题，标出哪些是已有依据，哪些还只是猜想。",
        "Connect these clues and propose two new questions. Separate what we know from what we are guessing.",
      ),
      introZh: "\n我的想法是：",
      introEn: "\nMy idea is ",
    },
    {
      icon: "check",
      label: tr("找个小切口", "Try a small test"),
      desc: tr("拆成今天就能验证的最小实验", "A smallest test to run today"),
      prompt: tr(
        "把这个想法缩成一个今天能验证的小问题。先说最简单的一步，再说什么结果会让我改变看法。",
        "Turn this idea into a question I can test today. What is the simplest first step, and what outcome would change my mind?",
      ),
      introZh: "\n我的想法是：",
      introEn: "\nMy idea is ",
    },
    {
      icon: "retry",
      label: tr("反向推演", "What if…"),
      desc: tr("假设结果相反，倒推可能原因", "Work backwards from the opposite"),
      prompt: tr(
        "假设结果刚好相反，倒推三种可能的原因。哪一种最出乎意料？",
        "Imagine the opposite result. Work backwards to three possible causes. Which is the least expected?",
      ),
      introZh: "\n我的想法是：",
      introEn: "\nMy idea is ",
    },
    {
      icon: "talk",
      label: tr("请你追问", "Ask me a question"),
      desc: tr("先不给结论，一步步帮我厘清", "Clarify through Socratic questions"),
      prompt: tr(
        "先别给方案。像一个好奇的合作者一样，每次只问我一个能让想法更清楚的问题。",
        "Hold off on solutions. As a curious collaborator, ask me one question at a time to clarify the idea.",
      ),
      introZh: "\n我的想法是：",
      introEn: "\nMy idea is ",
    },
  ];

  const wrap = h("div", "talk-sparks-wrap");
  const head = h("div", "talk-sparks-head");
  const row = h("div", "talk-sparks");
  row.setAttribute("role", "group");
  row.ariaLabel = tr("灵感提示", "Idea prompts");
  let offset = 0;

  const makeCard = (card: SparkCard): HTMLButtonElement => {
    const btn = h(
      "button",
      "btn small spark-card",
      h("span", "spark-card-top", h("span", "spark-icon", icon(card.icon)), h("strong", "spark-title", card.label)),
      h("small", "spark-desc", card.desc),
    );
    btn.type = "button";
    btn.onclick = () => {
      const intro = !continuing && composer.empty() ? tr(card.introZh, card.introEn) : "";
      composer.put({ text: card.prompt + intro, files: [], quote: null });
    };
    return btn;
  };

  const draw = () => {
    const pick = [ideas[offset % ideas.length]!, ideas[(offset + 1) % ideas.length]!, ideas[(offset + 2) % ideas.length]!];
    const refreshDesktop = button(
      "small spark-next",
      tr("换一组", "Shuffle"),
      () => {
        offset = (offset + 3) % ideas.length;
        draw();
      },
      "retry",
    );
    refreshDesktop.title = tr("换一组灵感", "More ideas");
    refreshDesktop.setAttribute("aria-label", tr("换一组灵感", "More ideas"));

    const refreshMobile = button(
      "small spark-shuffle",
      tr("换一组", "Shuffle"),
      () => {
        offset = (offset + 3) % ideas.length;
        draw();
      },
      "retry",
    );
    head.replaceChildren(h("span", "", tr("快速开始", "Quick starts")), refreshMobile);
    row.replaceChildren(makeCard(deep), ...pick.map(makeCard), refreshDesktop);
  };
  draw();
  wrap.append(head, row);
  return wrap;
}

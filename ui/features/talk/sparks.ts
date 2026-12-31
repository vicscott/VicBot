import { button, h, iconButton, tr } from "../../core/dom";
import type { Composer } from "../thread/composer";

/** Prompts are editable drafts. Nothing is submitted or looked up on click. */
export function sparks(composer: Composer, continuing = false) {
  const ideas = [
    [
      tr("换个角度", "New angles"),
      tr(
        "试着从三个不同领域看这个问题。每个角度给一个意外的联系，最后挑一个最值得深挖的。",
        "Look at this problem through three different disciplines. Give one surprising connection for each and pick one to explore further.",
      ),
    ],
    [
      tr("挑战假设", "Challenge assumptions"),
      tr(
        "找出这里最容易被忽略的假设。如果它不成立，还有什么解释？给我一个能区分两种解释的例子。",
        "What assumption am I taking for granted? Give an alternative explanation and an example that would tell them apart.",
      ),
    ],
    [
      tr("串起线索", "Connect the dots"),
      tr(
        "把这些看似无关的线索连起来。提出两个新问题，标出哪些是已有依据，哪些还只是猜想。",
        "Connect these clues and propose two new questions. Separate what we know from what we are guessing.",
      ),
    ],
    [
      tr("找个小切口", "Try a small test"),
      tr(
        "把这个想法缩成一个今天能验证的小问题。先说最简单的一步，再说什么结果会让我改变看法。",
        "Turn this idea into a question I can test today. What is the simplest first step, and what outcome would change my mind?",
      ),
    ],
    [
      tr("想象另一种结果", "What if…"),
      tr(
        "假设结果刚好相反，倒推三种可能的原因。哪一种最出乎意料？",
        "Imagine the opposite result. Work backwards to three possible causes. Which is the least expected?",
      ),
    ],
    [
      tr("请你追问", "Ask me a question"),
      tr(
        "先别给方案。像一个好奇的合作者一样，每次只问我一个能让想法更清楚的问题。",
        "Hold off on solutions. As a curious collaborator, ask me one question at a time to clarify the idea.",
      ),
    ],
  ] as const;
  const row = h("div", "talk-sparks");
  row.setAttribute("role", "group");
  row.ariaLabel = tr("灵感提示", "Idea prompts");
  let offset = 0;
  const draw = () => {
    const refresh = iconButton(
      "retry",
      tr("换一组灵感", "More ideas"),
      () => {
        offset = (offset + 2) % ideas.length;
        draw();
        row.querySelector<HTMLButtonElement>(".spark-next")?.focus();
      },
    );
    refresh.classList.add("small", "spark-next");
    row.replaceChildren(
      button('small', tr('深度讨论', 'Deep discussion'), () => {
        const prompt = tr(
          '请深入讨论这个问题。先说明已有研究和争议，再比较可行方案。涉及多个领域时，分别考察各领域和交叉研究。仅用获准资料，列出实际读到的论文、年份、链接、证据和局限。区分直接证据、相关工作和你的推断。若无法检索，先告诉我缺什么授权或材料。',
          'Discuss this in depth. Map prior work and disagreements before comparing options. For multiple fields, cover each field and their intersection. Use only authorized sources. Give the papers you actually read, years, links, evidence and limits. Separate direct evidence, related work and inference. If search is unavailable, explain what access or material is missing.',
        );
        const intro = !continuing && composer.empty() ? tr('\n我想讨论的是', '\nMy question is ') : '';
        composer.put({ text: prompt + intro, files: [], quote: null });
      }),
      ...ideas.slice(offset, offset + 2).map(([label, prompt]) =>
        button("small", label, () => {
          const intro = !continuing && composer.empty() ? tr("\n我的想法是：", "\nMy idea is ") : "";
          composer.put({ text: prompt + intro, files: [], quote: null });
        }),
      ),
      refresh,
    );
  };
  draw();
  return row;
}

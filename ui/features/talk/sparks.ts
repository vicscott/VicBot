import { button, h, tr } from "../../core/dom";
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
  const draw = () =>
    row.replaceChildren(
      ...ideas.slice(offset, offset + 3).map(([label, prompt]) =>
        button("small", label, () => {
          const intro = !continuing && composer.empty() ? tr("\n我的想法是：", "\nMy idea is ") : "";
          composer.put({ text: prompt + intro, files: [], quote: null });
        }),
      ),
      button(
        "small spark-next",
        tr("换一组", "More ideas"),
        () => {
          offset = offset ? 0 : 3;
          draw();
          row.querySelector<HTMLButtonElement>(".spark-next")?.focus();
        },
        "retry",
      ),
    );
  draw();
  return row;
}

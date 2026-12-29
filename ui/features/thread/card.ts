import type { Card } from "../../../src/types";
import { readingCardNotice, readingCardOptionAllowed, readingCardOptionLabel } from "../../academic-access";
import { act, api } from "../../core/connection";
import { button, errorText, h, toast, tr } from "../../core/dom";
import { go } from '../../core/router';
import { confirmed } from "../../core/kit";
import { addCard, changed, data, readable } from "../../core/store";

/** A question or approval, answered in place. The same node serves the conversation and the inbox. */
export function cardNode(card: Card): HTMLElement {
  const box = h("section", `card ${card.status}`);
  const handoff = !!card.data?.browserHandoff;
  // A question's body is the ask; its title is only a label.
  const budget = card.kind === "budget" && card.body.includes("the task's budget is used up");
  const ask = budget ? tr("这一步已暂停", "This step is paused") : card.kind === "question" && card.body ? card.body : card.title;
  box.append(h("p", "card-ask", readable(handoff ? tr("请在打开的浏览器里完成操作，然后回到这里继续。", "Finish the step in the open browser, then continue here.") : ask)));
  const review = card.kind==='blocked' && card.data?.retryCheckpoint==='verify';
  const optionLabel=(o:Card['options'][number])=>review&&o.id==='retry'?tr('重试验收','Retry verification'):review&&o.id==='close'?tr('关闭','Close'):readingCardOptionLabel(o);
  if (review) box.append(h('p','card-body',card.data?.retryPlanReview==='1'
    ?tr('需要另一位未参与撰写的审核者。请在设置中检查可用模型，再重试验收。','An independent reviewer is needed. Check the available models in Settings and retry.')
    :tr('这次验收没有完成。已有结果已保留，可以直接重试验收。','Verification did not finish. Your existing result is saved. You can retry verification.')));
  if (!review && !handoff && card.body && card.body !== ask) box.append(h("p", "card-body", budget
    ? tr("这一步开始时没有可用额度，其他步骤可能预留了部分预算。请先查看用量。扩展并继续会提高整个任务的预算。", "No allowance was available when this step started. Other steps may have reserved some of it. Check usage first. Extending the budget raises the limit for the whole task.")
    : readable(card.body)));

  if (card.status !== "open") {
    const chosen = card.options.find((option) => option.id === card.answer?.option);
    const answer = [chosen && optionLabel(chosen), card.answer?.text].filter(Boolean).join(tr("，", ", "));
    box.append(h("p", "card-answer", card.status === "expired" ? tr("已失效，不用再回答", "Expired, no answer needed") : `${tr("已回答", "Answered")}${answer ? `${tr("：", ": ")}${answer}` : ""}`));
    return box;
  }

  const scope = data.meta?.you.scope;
  const run = async (work: () => Promise<Card | void>) => {
    box.inert = true;
    try {
      const next = await work();
      if (next) addCard(next);
      changed();
    } catch (err) {
      toast(errorText(err));
    } finally {
      box.inert = false;
    }
  };

  const row = h("div", "card-options");
  if(review && card.data?.retryPlanReview==='1' && scope==='full')row.append(button('small',tr('检查模型设置','Model settings'),()=>go('settings','engines')));
  if (handoff) {
    if (scope !== "notify") row.append(button("primary", tr("已完成，继续", "Done, continue"), () => void run(async () => { await api('/v1/browser/resume', {body:{taskId:card.taskId,cardId:card.id}}); box.closest('dialog')?.close(); })));
    box.append(row);
    return box;
  }
  // A notify device may answer questions and approvals, nothing else.
  if (scope === "notify" && card.kind !== "question" && card.kind !== "approval") {
    box.append(h("p", "card-body", tr("这台设备只能查看。请在其他已配对的设备上回答。", "This device is read only. Answer from another paired device.")));
    return box;
  }
  const answer = (option: string | null, text: string) => run(() => act<Card>({ type: "answer", cardId: card.id, option, text }));
  const input = card.allowText ? h("input", "field") : null;
  if (input) {
    input.placeholder = tr("写下你的回答", "Write your answer");
    input.setAttribute("aria-label", input.placeholder);
    input.onkeydown = (event) => {
      if (event.key !== "Enter" || event.isComposing || !input.value.trim()) return;
      event.preventDefault();
      void answer(null, input.value.trim());
    };
    box.append(input);
  }
  for (const [i, option] of card.options.filter((entry) => readingCardOptionAllowed(entry.id, scope)).entries()) {
    const label = optionLabel(option);
    const choose = () => answer(option.id, input?.value.trim() ?? "");
    row.append(option.irreversible ? confirmed("danger", label, tr(`不能撤销，再点一次「${label}」`, `Cannot be undone. Press again: ${label}`), choose) : button(i === 0 ? "primary" : "", label, () => void choose()));
  }
  if (input && !card.options.length) row.append(button("primary", tr("回答", "Answer"), () => input.value.trim() && void answer(null, input.value.trim())));
  box.append(row);
  const notice = readingCardNotice(card);
  if (notice) box.append(h("p", "card-body", notice));
  return box;
}

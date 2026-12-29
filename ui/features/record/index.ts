import { isDevMode } from '../../i18n';
import "./record.css";
import { api } from "../../core/connection";
import { button, clock, errorText, h, icon, patch, toast, tr, when, type Entry, type IconName } from "../../core/dom";
import type { Panel } from "../../core/feature";
import { statusText } from "../../core/status";
import { go, href } from "../../core/router";
import { addressOf, conversationOfTask, data, onMessage, partKey, readable } from "../../core/store";
import type { Card, Task } from "../../../src/types";
import type { GoalOmissionReview, GoalRequirement } from "../../../src/reviewer/goal-omission";
import { line } from "../../core/kit";
import { fold, inner, type Activity } from "./log";
import { checkKind, goalGroups, splitReviews, type CheckKind, type ReviewBatch, type ReviewSplit, type ReviewSummary } from "./review";
import { currentTask } from "../task/delivery";
import { manage } from "../task/manage";
import { execution, taskUsage } from "./execution";

const BOTS: Record<string, string> = { person: "", host: "Host", researcher: "Researcher", coder: "Coder", operator: "Operator", reviewer: "Verifier", verifier: "Verifier" };

/** From a line in the record back to the part it is about. */
function partLink(task: Task): HTMLElement {
  const link = h("a", "part-link", h("code", "", partKey(task.planKey!)));
  link.href = href(...addressOf(conversationOfTask(task.id)));
  link.title = tr("在看板里打开这一部分", "Open this part on the board");
  return link;
}

const GOAL_ACTION: Record<GoalRequirement["action"], [string, string]> = {
  produce: ["补齐交付物", "Produce it"],
  "run-check": ["运行并通过检查", "Run and pass the check"],
  confirm: ["需你确认", "Needs your confirmation"],
  "wait-for-person": ["等人工验收", "Waits for a person"],
};

const CHECK_LABEL: Record<CheckKind, [string, string]> = {
  done: ["已完成", "Done"],
  omitted: ["有遗漏", "Omissions"],
  unverified: ["待你确认", "Needs confirmation"],
  unknown: ["无法核对", "Cannot check"],
  none: ["无可核对要求", "Nothing to check"],
};

function actionLabel(action: GoalRequirement["action"]): string {
  return tr(...(GOAL_ACTION[action] ?? GOAL_ACTION.confirm));
}

/** English counts in the final check never print "1 actions" or "1 batches". */
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

function goalFacts(goal: GoalOmissionReview): string {
  if (goal.status === "unavailable") return tr("没有可用的核对数据", "no usable check data");
  return [
    tr(`${goal.covered} 项有记录`, `${goal.covered} covered`),
    tr(`${goal.omitted} 项遗漏`, `${goal.omitted} omitted`),
    tr(`${goal.unverified} 项待确认`, `${goal.unverified} ${goal.unverified === 1 ? "needs" : "need"} confirmation`),
    goal.revoked ? tr(`${goal.revoked} 项已撤销，不参与核对`, `${goal.revoked} revoked and not checked`) : "",
    goal.truncated ? tr("只列出前几项", "Only the first few are listed") : "",
  ]
    .filter(Boolean)
    .join(tr("，", ", "));
}

function reviewFacts(summary: ReviewSummary): string[] {
  return [
    tr(`${summary.observations} 项活动`, plural(summary.observations, "action", "actions")),
    summary.failures ? tr(`${summary.failures} 项失败或受阻`, `${summary.failures} failed or blocked`) : tr("没有失败", "no failures"),
    summary.unconfirmedInInterval ? tr(`${summary.unconfirmedInInterval} 次外部操作未见回执`, `${plural(summary.unconfirmedInInterval, "outside action", "outside actions")} without a receipt`) : "",
    summary.lastStatus ? tr(`结束时${statusText(summary.lastStatus)}`, `ended ${statusText(summary.lastStatus).toLowerCase()}`) : "",
  ].filter(Boolean);
}

function lead(goal: GoalOmissionReview, kind: CheckKind, current: Task | undefined): string {
  const done = current?.status === "done";
  const where = done
    ? tr("任务已完成", "The task is done")
    : current
      ? tr(`任务当前状态：${statusText(current.status)}；这条核对只对应完成记录 #${goal.final?.seq ?? "—"}`, `The task status is now ${statusText(current.status).toLowerCase()}; this check is only for completion #${goal.final?.seq ?? "—"}`)
      : tr(`完成记录 #${goal.final?.seq ?? "—"}`, `Completion #${goal.final?.seq ?? "—"}`);
  switch (kind) {
    case "done":
      return tr(`${where}；${goal.covered} 项要求都有完成记录可查。证据齐全不自动等于通过。`, `${where}; ${plural(goal.covered, "requirement", "requirements")} ${goal.covered === 1 ? "has" : "have"} a receipt. Complete receipts do not approve the work by themselves.`);
    case "omitted":
      return tr(`${where}；但 ${goal.omitted} 项要求在完成记录中没有证据。`, `${where}; but ${plural(goal.omitted, "requirement", "requirements")} ${goal.omitted === 1 ? "has" : "have"} no evidence in the completion record.`);
    case "unverified":
      return tr(`${where}；${goal.unverified} 项要求无法由记录自动核对，需要你确认。`, `${where}; ${plural(goal.unverified, "requirement", "requirements")} cannot be checked from the record and ${goal.unverified === 1 ? "needs" : "need"} your confirmation.`);
    case "none":
      return tr(`${where}；没有可核对的交付物或验收要求。`, `${where}; no deliverable or acceptance rule can be checked.`);
    default:
      return tr("无法核对：找不到说明版本或完成时的版本；这不等于通过。", "Cannot check: the brief or the version in force at completion is missing. This does not mean it passed.");
  }
}



const followupCardFor = (taskId: string | null): Card | undefined =>
  taskId ? [...data.cards.values()].find((card) => card.status === "open" && card.taskId === taskId && card.data?.omissionFollowup === "1") : undefined;

const followupTaskFor = (taskId: string | null): Task | undefined =>
  taskId
    ? [...data.tasks.values()]
        .filter((candidate) => candidate.meta.omissionFollowupFor === taskId && candidate.status !== "cancelled")
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
    : undefined;

/** A to-do is a button only when something real can be opened for it. */
function todoPath(followupTask: Task | undefined, followup: Pick<Card, "id"> | undefined, write: boolean, waiting: boolean, taskId: string | null): HTMLElement {
  const actions: HTMLElement[] = [];
  if (followup) {
    actions.push(write && waiting
      ? button("small", tr("去待处理", "Open Waiting"), () => go("inbox"))
      : h("p", "hint", write
        ? tr("这张卡片在待处理页面不可用；请在任务操作里调整要求。", "This card's Waiting page is unavailable here. Task controls can still change the requirements.")
        : tr("这台设备只能查看。请在其他设备上处理这张卡片。", "This device is read only. Handle the card from another device.")));
  }
  if (followupTask) {
    actions.push(button("small", tr("查看后续任务", "Open follow-up task"), () => go(...addressOf(conversationOfTask(followupTask.id)))));
  }
  if (actions.length) return h("div", "check-actions", ...actions);
  return h("p", "hint", !taskId
    ? tr("没有可用的后续入口。", "There is no follow-up path available.")
    : write
      ? tr("没有已打开的后续卡片；这里不提供按钮。可在任务操作里调整要求。", "No follow-up card is open, so there is no button here. Task controls can still change the requirements.")
      : tr("没有已打开的后续卡片；这台设备只读，不能开始后续工作。", "No follow-up card is open. This device is read only and cannot start follow-up work."));
}

/** One final check, drawn from the newest completion batch. History is folded below it. */
function finalCheck(batch: ReviewBatch, goal: GoalOmissionReview, taskId: string | null): HTMLElement {
  const summary = batch.summary!;
  const kind = checkKind(goal);
  const groups = goalGroups(goal);
  const followup = followupCardFor(taskId);
  const followupTask = followupTaskFor(taskId);
  const write = data.meta?.you.scope !== "notify";
  const waiting = data.meta?.capabilities.decisions === true;
  const current = taskId ? data.tasks.get(taskId) : undefined;
  const facts = [
    goal.revision === null ? "" : tr(`说明 v${goal.revision}`, `brief v${goal.revision}`),
    tr(`审核批次 ${batch.firstSeq}–${batch.lastSeq}`, `review batch ${batch.firstSeq}–${batch.lastSeq}`),
    goal.final ? tr(`完成记录 #${goal.final.seq}`, `completion #${goal.final.seq}`) : "",
    current ? tr(`任务状态：${statusText(current.status)}`, `task status: ${statusText(current.status).toLowerCase()}`) : "",
    goal.superseded && goal.latestRevision !== null ? tr(`说明已更新到 v${goal.latestRevision}，这里只核对旧版本`, `superseded by brief v${goal.latestRevision}; this checks the older version`) : "",
    reviewFacts(summary).join(tr("，", ", ")),
  ].filter(Boolean);

  return h("section", `final-check ${kind}`,
    h("header", "check-head",
      h("h4", "", tr("最终核对", "Final check")),
      h("span", `check-state ${kind}`, tr(...CHECK_LABEL[kind]))),
    h("p", "hint", facts.join(" · ")),
    h("p", "check-lead", lead(goal, kind, current)),
    h("p", "hint", tr(`目标核对统计：${goalFacts(goal)}。`, `Goal check: ${goalFacts(goal)}.`)),
    groups.todo.length > 0 && h("section", "check-group todo",
      h("h5", "", tr(`可执行待办 · ${groups.todo.length}`, `Actionable · ${groups.todo.length}`)),
      h("ul", "check-items", ...groups.todo.map((entry) => h("li", "", h("span", "", readable(entry.text)), h("small", "", actionLabel(entry.action))))),
      todoPath(followupTask, followup, write, waiting, taskId)),
    groups.verify.length > 0 && h("section", "check-group verify",
      h("h5", "", tr(`当前待核实 · ${groups.verify.length}`, `Needs confirmation · ${groups.verify.length}`)),
      h("ul", "check-items", ...groups.verify.map((entry) => h("li", "", h("span", "", readable(entry.text)), h("small", "", actionLabel(entry.action))))),
      h("p", "hint", tr("这些是只读项：记录里没有可自动核对的凭据，也没有替你生成待办卡片。", "These are read only: the record has no receipt that can check them, and no card was created for them."))),
    !groups.todo.length && !groups.verify.length && h("p", "hint", tr("这次核对没有列出待处理或待确认的条目。", "This check lists no actionable or unverified items.")),
    h('p','hint',tr('这里列出尚未解决或证据不足的要求。请在交付页查看最终结果。','These requirements are still open or lack evidence. See Delivery for the final result.')),
    h("div", "review-actions",
      taskId && button("small", tr("任务操作", "Task controls"), () => manage(taskId)),
      groups.verify.length > 0 && h("small", "hint", taskId
        ? write
          ? tr("确认或修改要求请用任务操作，或在任务对话里回复。", "Use Task controls to confirm or edit a requirement, or reply in the task conversation.")
          : tr("这台设备只读；请在其他设备上确认或修改要求。", "This device is read only; confirm or edit the requirement on another device.")
        : tr('请回到原任务对话补充说明。','Add details in the original task conversation.'))));
}

function historyTime(batch: ReviewBatch, entries: Activity[], conversationId: string): number | null {
  return entries.find((entry) => entry.conversationId === conversationId && entry.seq >= batch.firstSeq)?.ts ?? null;
}

/** Legacy batches are named as legacy; a missing summary is not reported as a missing review. */
function reviewHistory(history: ReviewBatch[], entries: Activity[], conversationId: string): HTMLElement {
  return h("details", "review-history",
    h("summary", "", tr(`审核历史 · ${history.length} 批`, `Review history · ${plural(history.length, "batch", "batches")}`)),
    h("p", "hint", tr("其他审核批次只供追溯；有最终核对时以最终核对为准。没有摘要的是旧记录，不表示审核失败。", "Other batches are for tracing only; when a final check exists, that is the conclusion. A batch without a summary is a legacy record, not a failed review.")),
    h("ul", "lines", ...history.map((batch) => {
      const summary = batch.summary;
      const counted = Object.values(batch.counts).reduce((sum, count) => sum + (Number(count) || 0), 0);
      const at = historyTime(batch, entries, conversationId);
      return line(
        tr(`批次 ${batch.firstSeq}–${batch.lastSeq}`, `Batch ${batch.firstSeq}–${batch.lastSeq}`),
        [
          at === null ? "" : when(at),
          summary ? tr(`${summary.observations} 项活动`, plural(summary.observations, "action", "actions")) : tr(`旧记录 · ${counted} 条活动 · 没有摘要`, `Legacy record · ${plural(counted, "action", "actions")} · no summary`),
          summary?.failures ? tr(`${summary.failures} 项失败`, `${summary.failures} failed`) : "",
          summary?.unconfirmedInInterval ? tr(`${summary.unconfirmedInInterval} 次未见回执`, `${plural(summary.unconfirmedInInterval, "outside action", "outside actions")} without a receipt`) : "",
          summary?.goalReview?.final
            ? tr(`当时核对${summary.goalReview.revision === null ? "" : `（说明 v${summary.goalReview.revision}）`}：${goalFacts(summary.goalReview)}`,
              `Check at the time${summary.goalReview.revision === null ? "" : ` (brief v${summary.goalReview.revision})`}: ${goalFacts(summary.goalReview)}`)
            : "",
        ].filter(Boolean).join(" · "),
      );
    })));
}

function checkEntries(split: ReviewSplit, entries: Activity[], taskId: string | null, ready: boolean, conversationId: string): Entry[] {
  const out: Entry[] = [];
  const goal = split.final?.summary?.goalReview;
  const goalTaskId = split.final?.summary?.taskId ?? taskId;
  if (split.history.length) {
    out.push({
      key: "review-history",
      sig: split.history.map((batch) => `${batch.lastSeq}:${batch.summary?.goalReview?.status ?? ""}`).join("|"),
      make: () => reviewHistory(split.history, entries, conversationId),
    });
  }
  if (split.final && goal) {
    const followup = followupCardFor(goalTaskId);
    const followupTask = followupTaskFor(goalTaskId);
    out.push({
      key: "final-check",
      sig: [split.final.lastSeq, goal.status, goal.covered, goal.omitted, goal.unverified, goal.revision, goalTaskId, goalTaskId ? data.tasks.get(goalTaskId)?.status ?? "" : "", followup?.id ?? "", followupTask?.id ?? "", data.meta?.you.scope].join("|"),
      make: () => finalCheck(split.final!, goal, goalTaskId),
    });
  } else if (ready && (taskId || split.history.length)) {
    const completion = entries.findLast((entry) => entry.conversationId === conversationId && ((entry.type === "status" && entry.phase === "done") || (entry.type === "verdict" && entry.phase === "pass")));
    const current = taskId ? data.tasks.get(taskId) : undefined;
    const text = completion
      ? tr(`完成事件 #${completion.seq} 没有适用于当前说明的核对记录。先前的结论可在审核历史中查阅。`, `Completion #${completion.seq} has no check for the current brief. See review history for earlier findings.`)
      : current?.status === "done"
        ? tr("任务已完成，但没有可用的最终核对记录。", "The task is done, but there is no usable final-check record.")
        : split.history.length
          ? tr("还没有完成记录，因此没有最终核对。", "There is no completion record yet, so there is no final check.")
          : tr("还没有最终核对。", "There is no final check yet.");
    out.push({
      key: "final-check-pending",
      sig: [completion?.seq ?? "", current?.status ?? "", split.history.length].join("|"),
      make: () => h("p", "hint check-pending", text),
    });
  }
  return out;
}

export const record: Panel = {
  id: "record",
  title: () => tr('核对记录', 'Review history'),
  icon: "record",
  worlds: ["talk", "task"],
  mount(host, context) {
    const scope = h("div", "record-scope");
    const list = h("ol", "record");
    const checks = h("div", "record-checks");
    host.append(scope, list, checks);
    let entries: Activity[] = [];
    let reviews: ReviewBatch[] = [];
    let reviewsReady = false;
    let next = 0;
    let details = false;
    let generation = 0;

    /** A part shows its own log; the Task's main view gathers every part it may see. */
    const where = () => {
      const branch = context.branch();
      const c = context.conversation;
      return { id: branch ?? c.id, whole: !branch && c.kind === "main" };
    };

    const draw = () => {
      const { id: conversationId, whole } = where();
      const hidden = entries.filter(inner).length;
      const taskId = currentTask(context);
      const split = splitReviews(reviews, entries, taskId);
      patch(scope, [
        ...(taskId ? [{ key: "execution", sig: taskId, make: () => h("div", "review-actions",
          isDevMode() && button("small", tr("执行详情", "Execution details"), () => execution(taskId)),
          button("small", tr("任务用量", "Task usage"), () => taskUsage(taskId))) }] : []),
        { key: "what", sig: String(whole), make: () => h("span", "", whole ? tr("整个任务，包括各部分", "The whole task, every part included") : tr("只含这段对话", "This conversation only")) },
        ...(hidden && isDevMode() ? [{ key: "inner", sig: `${details}${hidden}`, make: () => {
          const control = button("small", details ? tr("收起内部事件", "Hide internal events") : tr(`显示 ${hidden} 条内部事件`, `Show ${hidden} internal events`), () => {
            details = !details;
            draw();
          });
          control.title = tr("内部事件只用于排查，不参与最终核对。", "Internal events are for diagnosis only and do not take part in the final check.");
          return control;
        } }] : []),
      ]);

      const rows: Entry[] = [];
      let minute = "";
      let day = "";
      for (const item of fold(details ? entries : entries.filter((activity) => !inner(activity)))) {
        const { first, last, text, count, bad } = item;
        const internal = inner(first);
        const date = new Date(first.ts).toDateString();
        if (date !== day) rows.push({ key: `d${first.seq}`, sig: "", make: () => h("li", "record-day", when(new Date(first.ts).setHours(0, 0, 0, 0), 0)) });
        const at = clock(first.ts);
        const showTime = at !== minute || date !== day;
        minute = at;
        day = date;
        const task = first.taskId ? data.tasks.get(first.taskId) : undefined;
        rows.push({
          key: String(first.seq),
          sig: `${last.seq}${showTime}`,
          make: () => h("li", `entry${bad ? " bad" : ""}${internal ? " inner" : ""}`, h("time", "", showTime ? at : ""), h("span", "bot", icon((first.bot === 'verifier' ? 'reviewer' : first.bot in BOTS && first.bot !== "person" ? first.bot : "talk") as IconName), BOTS[first.bot] || (first.type.startsWith('comm.') ? tr('团队成员','Teammate') : tr("你", "You"))), h("span", "deed", text, count > 1 && h("small", "", ` ×${count}`), internal && h("small", "inner-tag", tr("内部", "internal"))), whole && task?.planKey && partLink(task)),
        });
      }
      const end = host.scrollHeight - host.scrollTop - host.clientHeight < 80;
      patch(list, rows);
      patch(checks, checkEntries(split, entries, currentTask(context) ?? null, reviewsReady, conversationId));
      if (end) host.scrollTop = host.scrollHeight;
    };

    const load = async () => {
      const mine = ++generation;
      const { id, whole } = where();
      const base = `/v1/conversations?id=${encodeURIComponent(id)}`;
      try {
        // shortcut: reads the whole log forward, 200 rows a page; ask the API for a newest-first
        // cursor once single logs run past a few thousand rows.
        for (;;) {
          const page = await api<{ activity: Activity[]; next: number }>(`${base}&view=activity&after=${next}${whole ? "&scope=task" : ""}`);
          if (mine !== generation) return;
          entries = [...entries, ...page.activity];
          next = page.next;
          if (page.activity.length < 200) break;
        }
        const found: ReviewBatch[] = [];
        let reviewAfter = 0;
        for (;;) {
          const seen = await api<{ reviews: ReviewBatch[] }>(`${base}&view=reviews&after=${reviewAfter}`);
          if (mine !== generation) return;
          found.push(...seen.reviews);
          const last = seen.reviews.at(-1);
          if (seen.reviews.length < 100 || !last) break;
          reviewAfter = last.lastSeq;
        }
        reviews = found;
        reviewsReady = true;
        draw();
      } catch (err) {
        toast(errorText(err));
      }
    };
    const restart = () => {
      entries = [];
      reviews = [];
      reviewsReady = false;
      next = 0;
      draw();
      void load().then(() => (host.scrollTop = host.scrollHeight));
    };
    let timer: Timer | undefined;
    const stop = onMessage((m) => {
      if (m && m.type !== "event" && m.type !== "thread" && m.type !== "task" && m.type !== "card") return;
      timer ??= setTimeout(() => {
        timer = undefined;
        void load();
      }, 800);
    });
    context.onBranch(restart);
    restart();
    return {
      destroy() {
        generation++;
        clearTimeout(timer);
        stop();
      },
    };
  },
};

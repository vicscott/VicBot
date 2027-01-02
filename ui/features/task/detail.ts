import type { Status, Task } from "../../../src/types";
import type { Conversation } from "../../core/store";
import { act } from "../../core/connection";
import { mobileWorkspaceButton } from '../connect/workspaces';
import { button, errorText, h, iconButton, patch, toast, tr, when } from "../../core/dom";
import { registry, type PanelContext, type View } from "../../core/feature";
import { confirmed } from "../../core/kit";
import { go, href } from "../../core/router";
import { statusMark, toneOf } from "../../core/status";
import { addConversation, addressOf, busy, changed, conversationOfTask, data, partKey, partTitle, readable, refreshConversation, subscribe, taskOf, titleOf, touchedAt } from "../../core/store";
import { editor } from "../editor/index";
import { mountComposer } from "../thread/composer";
import { mountThread } from "../thread/index";
import { needIntent } from "./needs";
import { box, rule, verdicts, type Verdict } from "./rule";
import { followTeam, partsOf, ticks, type Team } from "./team";
import { gauge, scales, tightest } from "./usage";

function aboutPart(task: Task, item: Team["board"]["items"][number], rules: Verdict[]): HTMLElement {
  const goal = task.goal.replace(/\n\nThis is one part of a larger task: [^\n]*$/, "");
  const chips = (list: string[]) => h("dd", "", ...list.map((text) => h("code", "", text)));
  const asks = ["ask", "warn", "bad"].includes(toneOf(item.status, item.paused)) && item.reason;
  return h(
    "dl",
    "",
    // A one-line goal is already the heading above.
    goal !== partTitle(task) && h("dt", "", tr("要做", "Goal")),
    goal !== partTitle(task) && h("dd", "", readable(goal)),
    item.dependsOn.length > 0 && h("dt", "", tr("依赖", "Depends on")),
    item.dependsOn.length > 0 && chips(item.dependsOn.map(partKey)),
    item.deliverables.length > 0 && h("dt", "", tr("交付", "Delivers")),
    item.deliverables.length > 0 && chips(item.deliverables),
    rules.length > 0 && h("dt", "", tr("核验", "Checks")),
    rules.length > 0 && h("dd", "", h("ul", "", ...rules.map(({ check, ok, detail }) => h("li", "", box(ok), h("span", "", h("span", "sr", ok === null ? tr("还没核验：", "Not checked yet: ") : ok ? tr("通过：", "Passed: ") : tr("未通过：", "Failed: ")), rule(check), ok === false && detail && h("code", "", detail)))))),
    task.reworks > 0 && h("dt", "", tr("返工", "Rework")),
    task.reworks > 0 && h("dd", "", tr(`${task.reworks} 次`, task.reworks === 1 ? "Once" : `${task.reworks} times`)),
    asks && h("dt", "", tr("原因", "Why")),
    asks && h("dd", "", readable(asks)),
  );
}

/** On a phone the conversation is one of the tabs; on a desktop it always sits beside them. */
const narrow = matchMedia("(max-width: 900px)");

export function detail(host: HTMLElement, path: string[]): View {
  const id = path[0]!;
  const main = data.conversations.get(id);
  if (!main?.taskId || !taskOf(main)) {
    host.append(h("div", "task-home", h("div", "empty", h("p", "", tr("这个任务不在当前列表里。", "This task is not in the current list.")), button("", tr("回到任务", "Back to tasks"), () => go("task")))));
    return { destroy() {} };
  }
  const taskId = main.taskId;
  const panels = registry.panels.filter((item) => item.worlds.includes("task") && (!item.when || (data.meta && item.when(data.meta))));
  let panelId = "";
  let branchId: string | null = null;
  let panel: View | null = null;
  let dialogue: View | null = null;
  const branchListeners = new Set<() => void>();
  const address = (panel: string, branch: string | null) => go(...["task", id, panel, ...(branch ? [branch] : [])]);

  const block = h("header", "title-block");
  const tabs = h("nav", "panel-tabs");
  tabs.setAttribute("aria-label", tr("任务视图", "Task views"));
  const needs = h("ul", "needs");
  const body = h("section", "panel");
  const chat = h("section", "dialogue");
  const files = h("section", "panel editor-panel");
  let workspace: View | undefined;
  const firstPanel=taskOf(main)?.shape==='single'?'brief':(panels[0]?.id??'chat');
  let previous = firstPanel;
  const mode = button("editor-switch", tr("编辑器", "Editor"), () => address(panelId === "editor" ? previous : "editor", branchId), "file");
  const nav = h("div", "panel-nav", tabs, mode);
  nav.dataset.title = tr("编辑器", "Editor");
  const root = h("div", "task-view", block, chat, nav, needs, body, files);
  host.append(root);

  const context: PanelContext = {
    get conversation() {
      return data.conversations.get(id) ?? main;
    },
    branch: () => branchId,
    openBranch: (next) => address(narrow.matches ? "chat" : panelId, next),
    onBranch: (listener) => void branchListeners.add(listener),
    openPanel: (next) => address(next, branchId),
  };
  const feed = followTeam(taskId, () => draw());

  const hold = async (c: Conversation, held: boolean) => {
    try {
      // Pausing moves the revision without a stream message, so ask for the current one first.
      await refreshConversation(c.id);
      const { conversation } = await act<{ conversation: Conversation }>({ type: held ? "branch.resume" : "branch.pause", conversationId: c.id, expectedRevision: data.conversations.get(c.id)!.revision });
      addConversation(conversation);
      changed();
      feed.refresh();
    } catch (err) {
      toast(errorText(err));
    }
  };

  const openDialogue = () => {
    dialogue?.destroy();
    chat.replaceChildren();
    const shown = branchId ?? id;
    const head = h("header", "bar");
    const about = h("div", "about");
    const scroll = h("div");
    const dock = h("div", "dock");
    chat.append(head, about, scroll, dock);
    const composer = mountComposer(dock, shown, branchId ? tr("只对这一部分说", "Speak to this part only") : tr("补充要求，或问问进展", "Add a requirement, or ask how it is going"));
    const thread = mountThread(scroll, shown, composer);
    const drawHead = () => {
      const c = data.conversations.get(shown);
      const task = c && taskOf(c);
      const item = feed.team?.board.items.find((entry) => entry.conversationId === shown);
      patch(head, [
        ...(branchId ? [{ key: "back", sig: "", make: () => iconButton("back", tr("回到主对话", "Back to the main conversation"), () => context.openBranch(null)) }] : []),
        { key: "title", sig: `${shown}${task?.title}`, make: () => h("h2", "", branchId && task ? h("span", "", h("code", "", partKey(task.planKey ?? "")), partTitle(task)) : tr("主对话", "Main conversation")) },
        ...(branchId && c && item && !["done", "failed", "cancelled"].includes(item.status) && data.meta?.you.scope !== "notify"
          ? [{ key: "hold", sig: String(item.paused), make: () => button("small", item.paused ? tr("继续", "Resume") : tr("暂停此步骤", "Pause step"), () => void hold(c, item.paused), item.paused ? "play" : "pause") }]
          : []),
      ]);
      // A part with no messages yet still has to say what it is for and what it is waiting on.
      const rules = item ? verdicts(item, feed.team!.board.checks) : [];
      patch(about, branchId && task && item ? [{ key: "about", sig: [task.goal.length, item.status, item.reason, task.reworks, ...rules.map((entry) => entry.ok)].join("|"), make: () => aboutPart(task, item, rules) }] : []);
    };
    drawHead();
    const stop = subscribe(drawHead);
    const stopFeed = followTeam(taskId, drawHead);
    dialogue = {
      destroy() {
        stop();
        stopFeed.stop();
        thread.destroy();
        composer.destroy();
      },
    };
  };

  function draw(): void {
    const c = context.conversation;
    const task = taskOf(c);
    if (!task) return;
    drawNeeds();
    const parts = feed.team?.board.items.length ? partsOf(taskId) : [];
    const revision = feed.team?.workorder.revision;
    const used = feed.team && tightest(scales(feed.team.board.budget.used, feed.team.board.budget.limit));
    const metaChip = (key: string, label: string, sig: string, value: () => Node | string, open?: string) => ({
      key,
      sig,
      make: () => {
        const node = h(open ? "button" : "span", `meta-chip ${key}`, h("small", "", label), h("span", "", value()));
        if (open) {
          (node as HTMLButtonElement).type = "button";
          node.onclick = () => context.openPanel(open);
        }
        return node;
      },
    });
    const metaHost = block.querySelector<HTMLElement>(".task-meta") ?? h("div", "task-meta");
    patch(block, [
      {
        key: "head-main",
        sig: `${titleOf(id)}|${task.status}|${busy(c)}|${data.meta?.you.scope}`,
        make: () => {
          const back = iconButton("back", tr("返回任务列表", "Back to tasks"), () => go("task"));
          back.classList.add("back");
          return h(
            "div",
            "task-head-main",
            back,
            mobileWorkspaceButton(),
            h("h1", "", titleOf(id)),
            statusMark(task.status),
            busy(c) && data.meta?.you.scope !== "notify" && confirmed("stop", tr("停止", "Stop"), tr("再点一次，停止全部", "Press again to stop all"), () => act({ type: "cancel", taskId })),
          );
        },
      },
      { key: "meta-wrap", sig: "meta", make: () => metaHost },
    ]);
    patch(metaHost, [
      ...(revision ? [metaChip("version", tr("说明", "Brief"), String(revision), () => `v${revision}`, "brief")] : []),
      ...(parts.length ? [metaChip("parts", tr("本轮进度", "This round"), parts.map((part) => part.status).join(), () => ticks(parts), "parts")] : []),
      ...(used?.share ? [metaChip("usage", used.label, used.text, () => h("span", "meta-usage", used.text, gauge(used)), "parts")] : []),
      metaChip("time", tr("更新", "Updated"), when(touchedAt(id)), () => when(touchedAt(id))),
    ]);
    const mainPanels = panels.filter(item => item.id === panelId || (
      item.id !== 'record' && (item.id !== 'board' || task?.shape !== 'single' || parts.length > 0)
    ));
    patch(tabs, [["chat", tr("对话", "Talk")] as const, ...mainPanels.map((item) => [item.id, item.title()] as const)].map(([key, label]) => ({
      key,
      sig: `${label}${key === panelId}`,
      make: () => {
        const tab = h("button", `tab tab-${key}`, label);
        tab.onclick = () => address(key, branchId);
        if (key === panelId || (key === "chat" && panelId === "chat")) tab.setAttribute("aria-current", "true");
        return tab;
      },
    })));
  }

  function revealTab(): void {
    const active = tabs.querySelector<HTMLElement>('[aria-current="true"]');
    if (active && tabs.scrollWidth > tabs.clientWidth) {
      const left = active.offsetLeft;
      if (left < tabs.scrollLeft) tabs.scrollLeft = left;
      else if (left + active.offsetWidth > tabs.scrollLeft + tabs.clientWidth) tabs.scrollLeft = left + active.offsetWidth - tabs.clientWidth;
    }
  }

  /** Open the card or part a need names. A status-only need has no card to open. */
  const openNeed = (need: Team["board"]["needs"][number]) => {
    const at = conversationOfTask(need.taskId);
    if (at === id) return context.openBranch(null);
    // A part opens beside the view that is already here.
    const to = addressOf(at);
    if (to[1] === id) context.openBranch(at);
    else go(...to);
  };

  /** A waiting status without a card is answered in the conversation, so put the cursor there. */
  const focusReply = () => {
    context.openBranch(null);
    if (narrow.matches) context.openPanel("chat");
    requestAnimationFrame(() => root.querySelector<HTMLTextAreaElement>(".dialogue .composer textarea")?.focus());
  };

  function drawNeeds(): void {
    patch(needs, (feed.team?.board.needs ?? []).map((need) => ({
      key: need.key,
      sig: [need.title, need.detail, need.source, need.cardId, need.label, need.who].join("|"),
      make: () => {
        const intent = needIntent(need);
        const status = (intent === "card" ? (need.label === "approval" || need.label === "route" ? "waiting_approval" : "waiting_input") : need.label) as Status;
        const write = data.meta?.you.scope !== "notify";
        const readOnly = intent === "record" || (intent === "reply" && !write);
        const meta = intent==='card' ? tr('等待你的选择','Waiting for your choice')
          : intent==='reply' ? write ? tr('请在对话中补充说明','Add details in the conversation') : tr('请在可回复的设备上处理','Reply from a device with write access')
          : tr('查看处理结果','View outcome');
        const body = h("span", "", h("strong", "", readable(need.title)), h("small", "need-meta", meta));
        if (readOnly) {
          const link = h("a", "need-go", tr("查看记录", "Record"));
          link.href = href("task", id, "record");
          return h("li", "", h("div", "need need-read", statusMark(status, false, false), body, link));
        }
        const row = h("button", "need", statusMark(status, false, false), body,
          h("span", "need-go", intent === "card" ? tr("去处理", "Open") : tr("在对话中回复", "Reply")));
        row.onclick = () => (intent === "card" ? openNeed(need) : focusReply());
        return h("li", "", row);
      },
    })));
  }

  function show(next: string[]): void {
    // The desktop has no conversation tab, so "chat" there means the first panel beside it.
    const wanted = panels.find((item) => item.id === next[1]);
    const nextPanel = next[1] === 'editor' ? 'editor' : wanted?.id ?? (narrow.matches ? 'chat' : firstPanel);
    const nextBranch = next[2] ?? null;
    if (nextPanel !== panelId) {
      panel?.destroy();
      body.replaceChildren();
      const editing = nextPanel === "editor";
      if (editing) {
        if (panelId) previous = panelId;
        workspace ??= editor(files, taskId);
      }
      files.hidden = !editing;
      body.hidden = editing;
      tabs.hidden = editing;
      nav.classList.toggle("editing", editing);
      mode.querySelector("span")!.textContent = editing ? tr("任务面板", "Task panels") : tr("编辑器", "Editor");
      mode.setAttribute("aria-pressed", String(editing));
      panelId = nextPanel;
      root.classList.toggle("on-chat", nextPanel === "chat");
      branchListeners.clear();
      panel = panels.find((item) => item.id === nextPanel)?.mount(body, context) ?? null;
    }
    if (!dialogue || nextBranch !== branchId) {
      branchId = nextBranch;
      openDialogue();
      for (const listener of branchListeners) listener();
    }
    draw();
    revealTab();
  }
  show(path);
  const stop = subscribe(draw);
  const refit = () => show([id, panelId === "chat" ? "" : panelId, ...(branchId ? [branchId] : [])]);
  narrow.addEventListener("change", refit);
  return {
    go(next) {
      if (next[0] !== id) return false;
      show(next);
      return true;
    },
    destroy() {
      stop();
      narrow.removeEventListener("change", refit);
      feed.stop();
      panel?.destroy();
      workspace?.destroy();
      dialogue?.destroy();
    },
  };
}

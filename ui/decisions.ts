import type { Card, DecisionItem, DecisionView } from "../src/types";
import { getLang, onUiPrefsChange, t } from "./i18n";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type DecisionApi = <T>(path: string, body?: unknown) => Promise<T>;
type DecisionSend = <T>(payload: Record<string, unknown>) => Promise<T>;

const CARD_LABELS = {
  route: "decisionRoute",
  question: "decisionQuestion",
  approval: "decisionApproval",
  budget: "decisionBudget",
  blocked: "decisionBlocked",
  contradiction: "decisionContradiction",
  result: "decisionResult",
  idea: "decisionIdea",
  proposal: "decisionProposal",
  plugin: "decisionPlugin",
  telemetry: "decisionTelemetry",
  update: "decisionUpdate",
} satisfies Record<Card["kind"], string>;

const TASK_LABELS = new Map([
  ["needs_route", "decisionRoute"],
  ["waiting_input", "decisionQuestion"],
  ["waiting_approval", "decisionApproval"],
  ["blocked", "decisionBlocked"],
  ["failed", "decisionFailed"],
]);

const SYSTEM_CARDS = new Set(["plugin", "telemetry", "update"]);

const TITLE_ZH = new Map([
  ["needs your answer", "等待你的回答"],
  ["needs your check", "等待你验收"],
  ["needs confirmation before running", "运行前需要你确认"],
  ["found an existing workspace for this file", "发现已有工作文件夹"],
  ["is blocked", "任务已暂停"],
  ["could not take a workspace snapshot", "无法创建工作区快照"],
  ["needs a corrected plan", "需要修正计划"],
  ["needs a new plan", "需要重新制定计划"],
  ["needs a review verdict", "等待独立复核结论"],
  ["stopped: invalid usage", "用量报告异常，任务已暂停"],
  ["stopped at its budget", "任务预算已用完"],
  ["is waiting for the daily spending guard", "等待每日额度恢复"],
  ["did not deliver its planned files", "计划中的文件尚未全部交付"],
  ["could not hand off", "任务交接未成功"],
  ["Discussion needs a decision", "讨论需要你作出决定"],
  ["Discussion synthesis stopped", "讨论汇总已暂停"],
  ["Take this idea further?", "要进一步探索这个想法吗？"],
  ["Create this improvement task?", "要创建这项改进任务吗？"],
  ["This review already started a task", "本次复核已启动改进任务"],
  ["This self-review named no checkable proposal", "本次自查没有可核验的改进建议"],
  ["Share anonymous usage statistics?", "是否分享匿名使用统计？"],
]);

const OPTION_ZH = new Map([
  ["Approve", "批准"],
  ["Approve & run", "批准并运行"],
  ["Send back", "退回修改"],
  ["Cancel", "取消"],
  ["Start a new conversation", "另开会话"],
  ["Start fresh in new folder", "在新文件夹中开始"],
  ["I’ve completed it", "我已完成"],
  ["Try again", "重试"],
  ["Retry without snapshots", "跳过快照并重试"],
  ["Close it", "关闭任务"],
  ["Extend and continue", "增加预算并继续"],
  ["Leave it", "保持暂停"],
  ["Work on it now", "现在开始处理"],
  ["Just keep it", "先保留"],
  ["Explore it", "探索这个想法"],
  ["Build it", "着手实现"],
  ["Create this task", "创建任务"],
  ["Keep as an idea", "保留为想法"],
  ["Keep the review", "保留复核结果"],
  ["Dismiss", "关闭"],
  ["Load it", "加载插件"],
  ["Ignore", "忽略"],
  ["Share", "分享"],
  ["Don't share", "不分享"],
  ["Update and restart", "更新并重启"],
  ["Later", "稍后"],
  ["OK", "知道了"],
]);

const STATUS_FALLBACKS = new Set([
  "Waiting for you to pick a route",
  "Waiting for your approval",
  "Waiting for your answer",
  "Blocked",
  "Failed",
]);

export interface DecisionElements {
  decisionsBtn: HTMLButtonElement;
  decisions: HTMLDialogElement;
  decisionsBody: HTMLElement;
  decisionsList: HTMLUListElement;
  decisionsMsg: HTMLElement;
  decisionsRecentWrap: HTMLElement;
  decisionsRecentLabel: HTMLElement;
  decisionsRecent: HTMLUListElement;
  decisionAddWrap: HTMLElement;
  decisionTitle: HTMLInputElement;
  decisionDetail: HTMLTextAreaElement;
  decisionOptions: HTMLInputElement;
  decisionAdd: HTMLButtonElement;
  decisionAddMsg: HTMLElement;
  decisionsClose: HTMLButtonElement;
}

export interface DecisionState {
  meta: { capabilities?: { decisions?: boolean }; you: { scope: string } } | null;
  decisions: DecisionView | null;
}

export interface DecisionDeps {
  els: DecisionElements;
  state: DecisionState;
  h: MakeElement;
  api: DecisionApi;
  send: DecisionSend;
  toast: (text: string) => void;
  isStreamOpen: () => boolean;
  refreshTeam: () => void;
  upsertCard: (card: Card) => void;
  conversationLabel: (id: string, fallbackTitle?: string | null) => string;
  conversationReferences: (text: string, label?: (id: string) => string) => string;
  openTask: (taskId: string, rootId: string | null) => void;
}

export interface DecisionQueue {
  load: () => Promise<void>;
  refresh: () => void;
  renderCount: () => void;
  open: () => void;
}

export function initDecisions({ els, state, h, api, send, toast, isStreamOpen, refreshTeam, upsertCard, conversationLabel, conversationReferences, openTask }: DecisionDeps): DecisionQueue {
  const canWrite = () => state.meta?.you.scope !== "notify";
  const when = (ts: number) => new Date(ts).toLocaleString(getLang() === "zh" ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" });

  function reportError(node: HTMLElement, key: string, err: unknown): void {
    const fold = h("details", "dq-fold");
    fold.append(h("summary", "", t(key)), h("div", "dq-meta", conversationReferences(err instanceof Error ? err.message : String(err))));
    node.replaceChildren(fold);
  }

  function renderCount(): void {
    const n = state.decisions?.items.length ?? 0;
    const label = t("decisions");
    els.decisionsBtn.textContent = label;
    if (n) els.decisionsBtn.dataset.count = String(n);
    else delete els.decisionsBtn.dataset.count;
    els.decisionsBtn.title = n ? t("decisionCount", { n }) : label;
    els.decisionsBtn.setAttribute("aria-label", n ? `${label} · ${els.decisionsBtn.title}` : label);
  }

  let decisionSeq = 0;
  let decisionsRetry: Timer | undefined;
  /** On a phone the queue is two screens: a compact list and one item's full controls. */
  let mobileDecisionKey: string | null = null;
  const isMobileQueue = () => window.matchMedia("(max-width: 980px)").matches;

  function closeMobileDecision(restoreFocus = true): void {
    const prior = mobileDecisionKey;
    mobileDecisionKey = null;
    els.decisions.classList.remove("dq-detail-open");
    for (const item of els.decisionsList.querySelectorAll<HTMLElement>("[data-dq-item]")) item.classList.remove("dq-mobile-open");
    els.decisionsBody.scrollTop = 0;
    if (restoreFocus && prior) els.decisionsList.querySelector<HTMLButtonElement>(`[data-dq-item="${CSS.escape(prior)}"] .dq-mobile-open`)?.focus({ preventScroll: true });
  }

  function openMobileDecision(key: string): void {
    const item = els.decisionsList.querySelector<HTMLElement>(`[data-dq-item="${CSS.escape(key)}"]`);
    if (!item) return;
    mobileDecisionKey = key;
    els.decisions.classList.add("dq-detail-open");
    for (const other of els.decisionsList.querySelectorAll<HTMLElement>("[data-dq-item]")) other.classList.toggle("dq-mobile-open", other === item);
    item.querySelector<HTMLButtonElement>(".dq-mobile-back")?.focus({ preventScroll: true });
  }
  /** A refresh skipped to protect a focused input is rendered once focus leaves the list. */
  let decisionsRenderPending = false;

  function applyDecisions(view: DecisionView): void {
    decisionSeq++;
    state.decisions = view;
    renderCount();
    if (els.decisions.open) render();
  }

  async function load(): Promise<void> {
    if (!state.meta?.capabilities?.decisions) return;
    const seq = ++decisionSeq;
    try {
      const fresh = await api<DecisionView>("/v1/decisions");
      if (seq !== decisionSeq) return;
      if (decisionsRetry) clearTimeout(decisionsRetry), (decisionsRetry = undefined);
      state.decisions = fresh;
      renderCount();
      if (els.decisions.open) {
        if (decisionFocusInside()) decisionsRenderPending = true;
        else render();
      }
    } catch (err) {
      if (seq !== decisionSeq) return;
      if (els.decisions.open) reportError(els.decisionsMsg, "decisionLoadFailed", err);
      // A reconnect can succeed at the main catch-up while this fetch fails; retry while the stream
      // is up instead of leaving a stale count until the next card or task event.
      if (!decisionsRetry && isStreamOpen()) {
        decisionsRetry = setTimeout(() => {
          decisionsRetry = undefined;
          refresh();
        }, 2000);
      }
    }
  }

  let decisionsTimer: Timer | undefined;
  let decisionsDirty = false;
  /** Coalesce the burst of card/task events; never reset the timer, or a busy run starves the fetch. */
  function refresh(): void {
    if (!state.meta?.capabilities?.decisions) return;
    decisionsDirty = true;
    if (decisionsTimer) return;
    decisionsTimer = setTimeout(async () => {
      decisionsTimer = undefined;
      decisionsDirty = false;
      await load();
      if (decisionsDirty) refresh();
    }, 400);
  }

  function open(): void {
    if (!state.meta?.capabilities?.decisions) {
      toast(t("decisionUnavailable"));
      return;
    }
    els.decisionAddWrap.hidden = !canWrite();
    if (!els.decisions.open) {
      closeMobileDecision(false);
      els.decisions.showModal();
    }
    els.decisionsMsg.textContent = "";
    if (state.decisions) render();
    else els.decisionsList.replaceChildren(h("li", "hint", t("decisionLoading")));
    void load();
  }

  async function decisionChange(payload: Record<string, unknown>, done: string): Promise<void> {
    try {
      applyDecisions(await send<DecisionView>(payload));
      refreshTeam();
      els.decisionsMsg.textContent = t(done);
    } catch (err) {
      reportError(els.decisionsMsg, "decisionWriteFailed", err);
    }
  }

  async function decideFromQueue(item: DecisionItem, decision: string): Promise<void> {
    await decisionChange({ type: "decision-decide", key: item.key, decision }, "decisionRecorded");
  }

  async function answerFromQueue(item: DecisionItem, option: string | null, text: string): Promise<void> {
    if (!item.ref) return;
    try {
      const card = await send<Card>({ type: "answer", cardId: item.ref, option, text });
      upsertCard(card);
      await load();
      refreshTeam();
      els.decisionsMsg.textContent = t("decisionAnswered");
    } catch (err) {
      reportError(els.decisionsMsg, "decisionWriteFailed", err);
    }
  }

  function decisionAnswerControls(item: DecisionItem, title: string, text: (value: string) => string): HTMLElement {
    // A notify device may answer only questions and approvals, matching the server's rules.
    if (!canWrite() && item.source !== "question" && item.source !== "approval") {
      return h("p", "hint", t("decisionScopeCard"));
    }
    const box = h("div", "dq-answer");
    let input: HTMLInputElement | null = null;
    if (item.allowText) {
      input = h("input");
      input.placeholder = t("decisionAnswerPlaceholder");
      input.dataset.dqKey = item.key;
      input.setAttribute("aria-label", t("decisionAnswerFor", { title }));
      input.onkeydown = (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        void answerFromQueue(item, null, input!.value);
      };
      box.append(input);
    }
    for (const option of item.options) {
      const label = text(getLang() === "zh" ? OPTION_ZH.get(option.label) ?? option.label : option.label);
      const b = h("button", option.irreversible ? "small irr" : "small", label);
      b.type = "button";
      if (option.irreversible) b.title = t("decisionIrreversible");
      b.onclick = () => {
        if (option.irreversible && !confirm(t("decisionConfirm", { option: label }))) return;
        void answerFromQueue(item, option.id, input?.value ?? "");
      };
      box.append(b);
    }
    if (item.allowText && !item.options.length) {
      const b = h("button", "small primary", t("decisionAnswer"));
      b.type = "button";
      b.onclick = () => void answerFromQueue(item, null, input!.value);
      box.append(b);
    }
    return box;
  }

  function decisionManualControls(item: DecisionItem, title: string): HTMLElement {
    const box = h("div", "dq-answer");
    let input: HTMLInputElement | null = null;
    if (item.allowText) {
      input = h("input");
      input.placeholder = t("decisionInput");
      input.dataset.dqKey = item.key;
      input.setAttribute("aria-label", t("decisionInputFor", { title }));
      input.onkeydown = (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        void decideFromQueue(item, input!.value);
      };
      box.append(input);
    }
    for (const option of item.options) {
      const b = h("button", "small", option.label);
      b.type = "button";
      b.onclick = () => void decideFromQueue(item, option.id);
      box.append(b);
    }
    const record = h("button", "small primary", t("decisionRecord"));
    record.type = "button";
    record.onclick = () => void decideFromQueue(item, input?.value ?? "");
    box.append(record);
    const dismiss = h("button", "small ghost", t("decisionDismiss"));
    dismiss.type = "button";
    dismiss.onclick = () => void decisionChange({ type: "decision-dismiss", key: item.key }, "decisionDismissed");
    box.append(dismiss);
    return box;
  }

  function itemTitle(item: DecisionItem, label: string, text: (value: string) => string): string {
    if (item.kind === "manual") return item.title === "Untitled decision" ? t("decisionUntitled") : item.title;
    if (item.kind === "task" && (item.source === "blocked" || item.source === "failed" || STATUS_FALLBACKS.has(item.title))) return label;
    const prefix = item.kind === "card" && item.taskId ? `#${item.taskId} ` : "";
    const startsWithTask = prefix !== "" && item.title.startsWith(prefix);
    const title = startsWithTask ? item.title.slice(prefix.length) : item.title;
    if (getLang() === "zh" && item.kind === "card") {
      if (title === "Browser handoff") return t("browserHandoffTitle");
      const translated = TITLE_ZH.get(title);
      if (translated) return translated;
      if (item.source === "plugin") return title.replace(/^New plugin: /, "发现新插件：").replace(/^Plugin changed: /, "插件已变更：");
      if (item.source === "update") return title.replace(/^VicBot update available: (.+)$/, "发现 VicBot 新版本 $1").replace(/^VicBot update: (\d+) new commits? on (.+)$/, "VicBot 更新：$2 有 $1 项变更");
      if (item.source === "contradiction") return title.replace(/^Memory disagrees about "(.+)"$/, "关于「$1」的记忆有冲突");
    }
    return text(startsWithTask ? title.charAt(0).toUpperCase() + title.slice(1) : title);
  }

  function decisionItemNode(item: DecisionItem, index: number, items: DecisionItem[], expanded: ReadonlySet<string>): HTMLElement {
    const readOnly = !canWrite();
    let labelKey = "decisionCard";
    if (item.kind === "manual") labelKey = "decisionManual";
    else if (item.kind === "task") labelKey = TASK_LABELS.get(item.source) ?? labelKey;
    else if (Object.hasOwn(CARD_LABELS, item.source)) labelKey = CARD_LABELS[item.source as Card["kind"]];
    const label = t(labelKey);
    const taskId = item.taskId;
    const rootId = item.rootId ?? taskId;
    const name = rootId ? conversationLabel(rootId, item.rootTitle) : "";
    const text = (value: string) => item.kind === "manual" ? value : conversationReferences(value, (id) => id === taskId || id === rootId ? name : conversationLabel(id));
    const title = itemTitle(item, label, text);
    const system = item.kind === "card" && SYSTEM_CARDS.has(item.source);
    const collapsed = system && !item.important;
    const li = h("li", `dq-item dq-pending${item.important ? " important" : ""}${collapsed ? " dq-system" : ""}`);
    li.dataset.dqItem = item.key;
    const star = h("button", `dq-star${item.important ? " on" : ""}`, item.important ? "★" : "☆");
    star.type = "button";
    star.title = t(item.important ? "decisionUnstar" : "decisionStar");
    star.setAttribute("aria-label", t(item.important ? "decisionUnstarFor" : "decisionStarFor", { title }));
    star.setAttribute("aria-pressed", String(item.important));
    star.disabled = readOnly;
    star.onclick = () => void decisionChange({ type: "decision-important", key: item.key, important: !item.important }, item.important ? "decisionUnstarred" : "decisionStarred");
    li.append(star);
    const mobileOpen = h("button", "dq-mobile-open");
    mobileOpen.type = "button";
    mobileOpen.setAttribute("aria-label", t("decisionOpenDetails", { title }));
    mobileOpen.append(h("span", "", title), h("span", "dq-chevron", "›"));
    mobileOpen.onclick = () => {
      if (isMobileQueue()) openMobileDecision(item.key);
    };
    li.append(mobileOpen);

    const body = h("div", "dq-content");
    const mobileBack = h("button", "dq-mobile-back");
    mobileBack.type = "button";
    mobileBack.textContent = `‹ ${t("decisions")}`;
    mobileBack.onclick = () => closeMobileDecision();
    body.prepend(mobileBack);
    if (collapsed) {
      const fold = h("details", "dq-fold dq-system-fold");
      fold.dataset.dqFold = item.key;
      fold.open = expanded.has(item.key);
      const summary = h("summary");
      summary.append(h("b", "dq-title", title), h("span", "dq-label", t("decisionSystem")));
      fold.append(summary, body);
      li.append(fold);
    } else {
      const head = h("div", "dq-head");
      head.append(h("b", "dq-title", title));
      if (title !== label) head.append(h("span", "dq-label", label));
      body.append(head);
      li.append(body);
    }

    if (taskId) {
      const link = h("button", "ghost dq-conversation", name);
      link.type = "button";
      link.setAttribute("aria-label", t("decisionOpenConversation", { title: name }));
      link.onclick = () => {
        els.decisions.close();
        openTask(taskId, item.rootId);
      };
      body.append(link);
    }

    const diagnostic = item.source === "blocked" || item.source === "failed";
    const taskReason = item.kind === "task" && diagnostic && !STATUS_FALLBACKS.has(item.title) ? text(item.title) : "";
    const detail = item.kind !== "task" || taskId !== rootId ? text(item.detail) : "";
    const content = [detail, taskReason].filter((value) => value && value !== title).join("\n\n");
    if (content && (diagnostic || (system && !collapsed))) {
      const fold = h("details", "dq-fold dq-diagnostic");
      const key = `${item.key}:detail`;
      fold.dataset.dqFold = key;
      fold.open = expanded.has(key);
      fold.append(h("summary", "", t("decisionSystemDetails")), h("p", "dq-detail", content));
      body.append(fold);
    } else if (content) body.append(h("p", "dq-detail", content));

    if (item.kind === "card") body.append(decisionAnswerControls(item, title, text));
    if (item.kind === "manual" && !readOnly) body.append(decisionManualControls(item, title));

    const footer = h("div", "dq-footer");
    footer.append(h("span", "dq-meta", t("decisionSince", { time: when(item.createdAt) })));
    if (!readOnly) {
      const order = h("div", "dq-order");
      for (const dir of ["up", "down"] as const) {
        const up = dir === "up";
        const move = h("button", "small ghost", up ? "↑" : "↓");
        move.type = "button";
        move.title = t(up ? "decisionMoveUp" : "decisionMoveDown");
        move.setAttribute("aria-label", t(up ? "decisionMoveUpFor" : "decisionMoveDownFor", { title }));
        move.disabled = items[index + (up ? -1 : 1)]?.important !== item.important;
        move.onclick = () => void decisionChange({ type: "decision-move", key: item.key, dir }, "decisionOrderSaved");
        order.append(move);
      }
      footer.append(order);
    }
    body.append(footer);
    return li;
  }

  function decisionRecentNode(item: DecisionItem): HTMLElement {
    const li = h("li", "dq-item dq-closed");
    const head = h("div", "dq-head");
    head.append(h("b", "dq-title", itemTitle(item, "", (value) => value)), h("span", "dq-label", t(item.decision ? "decisionDecided" : "decisionClosed")));
    li.append(head);
    li.append(h("p", "dq-detail", item.decision ? t("decisionOutcome", { value: item.decision }) : t("decisionNoOutcome")));
    li.append(h("div", "dq-meta", when(item.updatedAt)));
    return li;
  }

  /** Unsent answer/decision text survives a repaint keyed by queue item. */
  function decisionDrafts(): Map<string, string> {
    const out = new Map<string, string>();
    for (const input of els.decisionsList.querySelectorAll<HTMLInputElement>("input[data-dq-key]")) {
      const key = input.dataset.dqKey;
      if (key && input.value) out.set(key, input.value);
    }
    return out;
  }

  function restoreDecisionDrafts(drafts: Map<string, string>): void {
    if (!drafts.size) return;
    for (const input of els.decisionsList.querySelectorAll<HTMLInputElement>("input[data-dq-key]")) {
      const value = input.dataset.dqKey ? drafts.get(input.dataset.dqKey) : undefined;
      if (value !== undefined) input.value = value;
    }
  }

  /** Protect focus while its item is still in the queue. */
  function decisionFocusInside(): boolean {
    const active = document.activeElement;
    if (!active || !els.decisionsList.contains(active)) return false;
    const key = active.closest<HTMLElement>("[data-dq-item]")?.dataset.dqItem;
    return state.decisions?.items.some((item) => item.key === key) ?? false;
  }

  function render(): void {
    const view = state.decisions;
    if (!view) return;
    decisionsRenderPending = false;
    const drafts = decisionDrafts();
    const expanded = new Set(Array.from(els.decisionsList.querySelectorAll<HTMLDetailsElement>("details[data-dq-fold][open]"), (fold) => fold.dataset.dqFold!));
    const keep = els.decisionsBody.scrollTop;
    els.decisionsList.replaceChildren(...(view.items.length ? view.items.map((item, index) => decisionItemNode(item, index, view.items, expanded)) : [h("li", "hint", t("decisionEmpty"))]));
    if (mobileDecisionKey && !view.items.some((item) => item.key === mobileDecisionKey)) closeMobileDecision(false);
    else if (mobileDecisionKey) openMobileDecision(mobileDecisionKey);
    restoreDecisionDrafts(drafts);
    els.decisionsRecentWrap.hidden = !view.recent.length;
    els.decisionsRecentLabel.textContent = view.recent.length ? t("decisionRecentCount", { n: view.recent.length }) : t("decisionRecent");
    els.decisionsRecent.replaceChildren(...view.recent.map(decisionRecentNode));
    const readOnly = !canWrite();
    els.decisionAddWrap.hidden = readOnly;
    const notes = [
      view.truncated ? t("decisionTruncated") : null,
      readOnly ? t("decisionReadOnly") : null,
    ].filter((s): s is string => !!s);
    els.decisionsMsg.textContent = notes.join(" ");
    els.decisionsBody.scrollTop = keep;
  }

  els.decisionsBtn.onclick = open;
  els.decisionsClose.onclick = () => els.decisions.close();
  els.decisions.addEventListener("close", () => closeMobileDecision(false));
  onUiPrefsChange(() => {
    renderCount();
    els.decisionAddMsg.textContent = "";
    if (!els.decisions.open) return;
    if (state.decisions) render();
    else els.decisionsList.replaceChildren(h("li", "hint", t("decisionLoading")));
  });
  // A refresh skipped while an input had focus is applied after focus leaves the list. The delay
  // lets activeElement settle; rendering rereads drafts and keeps the body's scroll position.
  els.decisionsList.addEventListener("focusout", () => {
    setTimeout(() => {
      if (!decisionsRenderPending || !els.decisions.open || decisionFocusInside()) return;
      render();
    }, 0);
  });
  els.decisionAdd.onclick = async () => {
    const title = els.decisionTitle.value.trim();
    if (!title) {
      els.decisionAddMsg.textContent = t("decisionTitleRequired");
      return;
    }
    const options = els.decisionOptions.value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      applyDecisions(await send<DecisionView>({ type: "decision-add", title, detail: els.decisionDetail.value.trim(), options }));
      els.decisionTitle.value = "";
      els.decisionDetail.value = "";
      els.decisionOptions.value = "";
      els.decisionAddMsg.textContent = t("decisionAdded");
    } catch (err) {
      reportError(els.decisionAddMsg, "decisionWriteFailed", err);
    }
  };
  els.decisionTitle.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      els.decisionAdd.click();
    }
  };

  return { load, refresh, renderCount, open };
}

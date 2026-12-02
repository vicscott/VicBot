import type { Card, DecisionItem, DecisionView } from "../src/types";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type DecisionApi = <T>(path: string, body?: unknown) => Promise<T>;
type DecisionSend = <T>(payload: Record<string, unknown>) => Promise<T>;

export interface DecisionElements {
  decisionsBtn: HTMLButtonElement;
  decisions: HTMLDialogElement;
  decisionsBody: HTMLElement;
  decisionsList: HTMLUListElement;
  decisionsMsg: HTMLElement;
  decisionsRecentWrap: HTMLElement;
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
  clock: (ts: number) => string;
  toast: (text: string) => void;
  isStreamOpen: () => boolean;
  refreshTeam: () => void;
  upsertCard: (card: Card) => void;
  select: (id: string) => void;
}

export interface DecisionQueue {
  load: () => Promise<void>;
  refresh: () => void;
  renderCount: () => void;
  render: () => void;
  open: () => void;
}

export function initDecisions({ els, state, h, api, send, clock, toast, isStreamOpen, refreshTeam, upsertCard, select }: DecisionDeps): DecisionQueue {
  const canWrite = () => state.meta?.you.scope !== "notify";
  const label = (item: DecisionItem) => (item.kind === "manual" ? "your decision" : item.kind === "card" ? `${item.source} card` : item.source.replace(/_/g, " "));
  const when = (ts: number) => `${new Date(ts).toLocaleDateString()} ${clock(ts)}`;

  function renderCount(): void {
    const n = state.decisions?.items.length ?? 0;
    els.decisionsBtn.textContent = "Decisions";
    if (n) els.decisionsBtn.dataset.count = String(n);
    else delete els.decisionsBtn.dataset.count;
    els.decisionsBtn.title = n ? `${n} decision${n === 1 ? "" : "s"} waiting for you` : "Your decision queue";
  }

  let decisionSeq = 0;
  let decisionsRetry: Timer | undefined;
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
      if (els.decisions.open) els.decisionsMsg.textContent = (err as Error).message;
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
      toast("This daemon does not expose the decision queue yet. Restart VicBot after upgrading.");
      return;
    }
    if (!els.decisions.open) els.decisions.showModal();
    els.decisionsMsg.textContent = "";
    if (state.decisions) render();
    else els.decisionsList.replaceChildren(h("li", "hint", "Loading…"));
    void load();
  }

  async function decisionChange(payload: Record<string, unknown>, done: string): Promise<void> {
    try {
      applyDecisions(await send<DecisionView>(payload));
      refreshTeam();
      els.decisionsMsg.textContent = done;
    } catch (err) {
      els.decisionsMsg.textContent = (err as Error).message;
    }
  }

  async function decideFromQueue(item: DecisionItem, decision: string): Promise<void> {
    await decisionChange({ type: "decision-decide", key: item.key, decision }, "Decision recorded.");
  }

  async function answerFromQueue(item: DecisionItem, option: string | null, text: string): Promise<void> {
    if (!item.ref) return;
    try {
      const card = await send<Card>({ type: "answer", cardId: item.ref, option, text });
      upsertCard(card);
      await load();
      refreshTeam();
      els.decisionsMsg.textContent = "Answered.";
    } catch (err) {
      els.decisionsMsg.textContent = (err as Error).message;
    }
  }

  function decisionAnswerControls(item: DecisionItem): HTMLElement {
    // A notify device may answer only questions and approvals, matching the server's rules.
    if (!canWrite() && item.source !== "question" && item.source !== "approval") {
      return h("p", "hint", "Only a standard or full-scope device can answer this card.");
    }
    const box = h("div", "dq-answer");
    let input: HTMLInputElement | null = null;
    if (item.allowText) {
      input = h("input");
      input.placeholder = "Your answer…";
      input.dataset.dqKey = item.key;
      input.setAttribute("aria-label", `Answer: ${item.title}`);
      input.onkeydown = (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        void answerFromQueue(item, null, input!.value);
      };
      box.append(input);
    }
    for (const option of item.options) {
      const b = h("button", `small ${option.irreversible ? "irr" : ""}`, option.label) as HTMLButtonElement;
      b.type = "button";
      b.title = option.irreversible ? "Irreversible: this answer cannot be undone" : "";
      b.onclick = () => {
        if (option.irreversible && !confirm(`“${option.label}” cannot be undone. Approve it from this device?`)) return;
        void answerFromQueue(item, option.id, input?.value ?? "");
      };
      box.append(b);
    }
    if (item.allowText && !item.options.length) {
      const b = h("button", "small primary", "Answer") as HTMLButtonElement;
      b.type = "button";
      b.onclick = () => void answerFromQueue(item, null, input!.value);
      box.append(b);
    }
    return box;
  }

  function decisionManualControls(item: DecisionItem): HTMLElement {
    const box = h("div", "dq-answer");
    let input: HTMLInputElement | null = null;
    if (item.allowText) {
      input = h("input");
      input.placeholder = "Your decision…";
      input.dataset.dqKey = item.key;
      input.setAttribute("aria-label", `Record a decision: ${item.title}`);
      input.onkeydown = (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        void decideFromQueue(item, input!.value);
      };
      box.append(input);
    }
    for (const option of item.options) {
      const b = h("button", "small", option.label) as HTMLButtonElement;
      b.type = "button";
      b.onclick = () => void decideFromQueue(item, option.id);
      box.append(b);
    }
    const record = h("button", "small primary", "Record decision") as HTMLButtonElement;
    record.type = "button";
    record.onclick = () => void decideFromQueue(item, input?.value ?? "");
    box.append(record);
    const dismiss = h("button", "small ghost", "Dismiss") as HTMLButtonElement;
    dismiss.type = "button";
    dismiss.onclick = () => void decisionChange({ type: "decision-dismiss", key: item.key }, "Dismissed. It stays in Recent.");
    box.append(dismiss);
    return box;
  }

  function decisionItemNode(item: DecisionItem, items: DecisionItem[]): HTMLElement {
    const index = items.indexOf(item);
    const readOnly = !canWrite();
    const li = h("li", `dq-item${item.important ? " important" : ""}`);
    const head = h("div", "dq-head");
    const star = h("button", `dq-star${item.important ? " on" : ""}`, item.important ? "★" : "☆") as HTMLButtonElement;
    star.type = "button";
    star.title = item.important ? "Important: stays at the top. Unstar to return it to your order." : "Mark important; it moves to the top of the queue.";
    star.setAttribute("aria-label", item.important ? `Unstar ${item.title}` : `Mark ${item.title} important`);
    star.setAttribute("aria-pressed", String(item.important));
    star.disabled = readOnly;
    star.onclick = () => void decisionChange({ type: "decision-important", key: item.key, important: !item.important }, item.important ? "No longer important." : "Marked important.");
    head.append(star, h("b", "dq-title", item.title), h("span", "dq-label", label(item)));
    li.append(head);
    if (item.detail) li.append(h("p", "dq-detail", item.detail));
    const where = item.taskId ? `#${item.taskId}` : item.kind === "manual" ? "added by you" : "no conversation";
    const bits = [item.rootTitle, where, `since ${when(item.createdAt)}`].filter((s): s is string => !!s);
    li.append(h("div", "dq-meta", bits.join(" · ")));

    const actions = h("div", "dq-actions");
    const up = h("button", "small ghost", "↑") as HTMLButtonElement;
    up.type = "button";
    up.title = "Move up";
    up.setAttribute("aria-label", `Move ${item.title} up`);
    up.disabled = readOnly || index <= 0 || items[index - 1]!.important !== item.important;
    up.onclick = () => void decisionChange({ type: "decision-move", key: item.key, dir: "up" }, "Order saved.");
    const down = h("button", "small ghost", "↓") as HTMLButtonElement;
    down.type = "button";
    down.title = "Move down";
    down.setAttribute("aria-label", `Move ${item.title} down`);
    down.disabled = readOnly || index < 0 || index >= items.length - 1 || items[index + 1]!.important !== item.important;
    down.onclick = () => void decisionChange({ type: "decision-move", key: item.key, dir: "down" }, "Order saved.");
    if (item.taskId) {
      const openTask = h("button", "small ghost", "Open") as HTMLButtonElement;
      openTask.type = "button";
      openTask.onclick = () => {
        els.decisions.close();
        select(item.taskId!);
      };
      actions.append(openTask);
    }
    actions.append(up, down);
    if (item.kind === "card") actions.append(decisionAnswerControls(item));
    if (item.kind === "manual" && !readOnly) actions.append(decisionManualControls(item));
    li.append(actions);
    return li;
  }

  function decisionRecentNode(item: DecisionItem): HTMLElement {
    const li = h("li", "dq-item dq-closed");
    const head = h("div", "dq-head");
    head.append(h("b", "dq-title", item.title), h("span", "dq-label", item.decision ? "decided" : "dismissed"));
    li.append(head);
    if (item.decision) li.append(h("p", "dq-detail", `You decided: ${item.decision}`));
    else li.append(h("p", "dq-detail", "Dismissed without a recorded decision."));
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

  /** An unsolicited refresh must not remove a focused input or steal focus from a button. */
  function decisionFocusInside(): boolean {
    const active = document.activeElement;
    return !!active && els.decisionsList.contains(active);
  }

  function render(): void {
    const view = state.decisions;
    if (!view) return;
    decisionsRenderPending = false;
    const drafts = decisionDrafts();
    const keep = els.decisionsBody.scrollTop;
    els.decisionsList.replaceChildren(...(view.items.length ? view.items.map((item) => decisionItemNode(item, view.items)) : [h("li", "hint", "Nothing is waiting for you.")]));
    restoreDecisionDrafts(drafts);
    els.decisionsBody.scrollTop = keep;
    els.decisionsRecentWrap.hidden = !view.recent.length;
    els.decisionsRecent.replaceChildren(...view.recent.map(decisionRecentNode));
    const readOnly = !canWrite();
    els.decisionAddWrap.hidden = readOnly;
    const notes = [
      view.truncated ? "The queue scan is capped (200 open cards, 300 waiting tasks, 500 open manual decisions); some older items are not shown here." : null,
      readOnly ? "This device can read the queue and answer questions or approvals, but cannot reorder, add, or close decisions." : null,
    ].filter((s): s is string => !!s);
    els.decisionsMsg.textContent = notes.join(" ");
  }

  els.decisionsBtn.onclick = open;
  els.decisionsClose.onclick = () => els.decisions.close();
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
      els.decisionAddMsg.textContent = "Write what needs deciding.";
      return;
    }
    const options = els.decisionOptions.value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      applyDecisions(await send<DecisionView>({ type: "decision-add", title, detail: els.decisionDetail.value.trim(), options }));
      els.decisionTitle.value = "";
      els.decisionDetail.value = "";
      els.decisionOptions.value = "";
      els.decisionAddMsg.textContent = "Added to the bottom of your queue.";
    } catch (err) {
      els.decisionAddMsg.textContent = (err as Error).message;
    }
  };
  els.decisionTitle.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      els.decisionAdd.click();
    }
  };

  return { load, refresh, renderCount, render, open };
}

import { t } from "./i18n";
import type { KeywordDetail, KeywordListView, KeywordNode, KeywordProposal, KeywordSource, ThreadRow } from "../src/types";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type Api = <T>(path: string, body?: unknown) => Promise<T>;

/**
 * The concept page and the keyword offer that rides on an answer.
 *
 * The page is a browsing surface, not a second library: what a person has agreed to, one detail page
 * per concept, and links that walk from concept to concept. The offer is deliberately small — ten
 * chips, a free-text box, save or skip — because it appears after every round.
 */

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

export interface KgDeps {
  h: MakeElement;
  api: Api;
  onOpenConversation?: (taskId: string) => void;
}

function shortDate(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

export function initKg(deps: KgDeps): { refresh(): Promise<void>; show(): void; open(id: string): void } {
  const { h, api, onOpenConversation } = deps;
  const listHost = el("kg-list");
  const listView = el("kg-list-view");
  const detailView = el("kg-detail");
  const search = el<HTMLInputElement>("kg-q");
  const sortSelect = el<HTMLSelectElement>("kg-sort");
  const note = el("kg-note");
  const detailHost = el("kg-detail-body");
  const titleEl = el("kg-detail-title");
  const backBtn = el<HTMLButtonElement>("kg-back");
  const stack: string[] = [];
  let view: KeywordListView | null = null;
  let showAll = false;
  let busy = false;

  function renderList(): void {
    if (!listHost) return;
    const nodes = view?.nodes ?? [];
    const rows: HTMLElement[] = [];
    if (!nodes.length) {
      const empty = h("div", "kg-empty");
      empty.append(h("p", "kg-empty-title", t("kgEmpty")));
      empty.append(h("p", "hint", showAll ? t("kgEmptyAll") : t("kgEmptyHint")));
      if (view?.single) empty.append(h("p", "hint", t("kgCandidatesNote", { n: String(view.single) })));
      rows.push(empty);
    }
    for (const node of nodes) {
      const row = h("div", "kg-row");
      row.dataset.id = node.id;
      // The row body is the button; the confirm action sits beside it rather than inside, because a
      // button inside a button is not clickable in any reliable way.
      const main = h("button", "kg-row-main") as HTMLButtonElement;
      main.type = "button";
      const headRow = h("span", "kg-row-head");
      headRow.append(h("b", "kg-row-label", node.label));
      if (node.pinned) headRow.append(h("span", "kg-badge pin", t("kgPinned")));
      if (!node.confirmed) headRow.append(h("span", "kg-badge guess", t("kgUnconfirmed")));
      const counts = h("span", "kg-row-counts");
      const parts: string[] = [];
      if (node.tasks) parts.push(t("kgCountTasks", { n: String(node.tasks) }));
      if (node.library) parts.push(t("kgCountLibrary", { n: String(node.library) }));
      if (node.notes) parts.push(t("kgCountNotes", { n: String(node.notes) }));
      counts.textContent = parts.join(" · ") || t("kgCountNone");
      main.append(headRow, counts);
      main.onclick = () => open(node.id);
      const tail = h("span", "kg-row-tail", node.lastAt ? shortDate(node.lastAt) : "");
      row.append(main, tail);
      if (!node.confirmed) {
        // Promoting a candidate is the one thing the candidate list is for; hiding it is the other.
        const confirm = h("button", "small ghost kg-confirm", t("kgConfirm")) as HTMLButtonElement;
        confirm.type = "button";
        confirm.onclick = async () => {
          confirm.disabled = true;
          try {
            await api("/v1/kg/" + encodeURIComponent(node.id), { confirmed: true });
            await refresh();
          } catch {
            confirm.disabled = false;
          }
        };
        const hide = h("button", "small ghost kg-hide", t("kgHide")) as HTMLButtonElement;
        hide.type = "button";
        hide.onclick = async () => {
          hide.disabled = true;
          try {
            await api("/v1/kg/" + encodeURIComponent(node.id), { hidden: true });
            await refresh();
          } catch {
            hide.disabled = false;
          }
        };
        row.append(confirm, hide);
      }
      rows.push(row);
    }
    listHost.replaceChildren(...rows);
    if (note) {
      const bits: string[] = [t("kgTotal", { n: String(view?.total ?? 0) })];
      if (view?.single) bits.push(t("kgCandidates", { n: String(view.single) }));
      if (view?.generated) bits.push(t("kgGenerated", { at: shortDate(view.generated) }));
      note.textContent = bits.join(" · ");
    }
  }

  function sourceRow(source: KeywordSource): HTMLElement {
    const row = h("li", "kg-source");
    const main = h("div", "kg-source-main");
    const label = h("button", "kg-source-title", source.title) as HTMLButtonElement;
    label.type = "button";
    label.onclick = () => {
      if (source.source === "task" && onOpenConversation) onOpenConversation(source.ref);
    };
    if (source.source !== "task" || !onOpenConversation) label.disabled = true;
    main.append(label);
    if (source.snippet) {
      // The sentence is the point: a count alone never convinces anyone that the link is real.
      const quote = h("p", "kg-snippet", source.snippet);
      quote.classList.toggle("from-person", source.origin === "person");
      main.append(quote);
    }
    const kind = source.source === "task" ? t("kgSourceTask") : source.source === "note" ? t("kgSourceNote") : t("kgSourceLibrary");
    const meta = h("span", "kg-source-meta", [kind, shortDate(source.ts)].filter(Boolean).join(" · "));
    if (source.origin === "person") meta.classList.add("person");
    row.append(main, meta);
    return row;
  }

  /** Three by default, the rest behind one click: a detail page must not open as a wall. */
  function sourceSection(title: string, items: KeywordSource[], emptyText: string): HTMLElement {
    const section = h("section", "kg-section");
    const headRow = h("div", "kg-section-head");
    headRow.append(h("h4", "", title));
    if (items.length) headRow.append(h("span", "hint", String(items.length)));
    section.append(headRow);
    if (!items.length) {
      section.append(h("p", "hint", emptyText));
      return section;
    }
    const list = h("ul", "kg-sources");
    for (const item of items.slice(0, 3)) list.append(sourceRow(item));
    section.append(list);
    if (items.length > 3) {
      const rest = h("ul", "kg-sources");
      rest.hidden = true;
      for (const item of items.slice(3)) rest.append(sourceRow(item));
      const more = h("button", "small ghost kg-more", t("kgMore", { n: String(items.length - 3) })) as HTMLButtonElement;
      more.type = "button";
      more.onclick = () => {
        rest.hidden = !rest.hidden;
        more.textContent = rest.hidden ? t("kgMore", { n: String(items.length - 3) }) : t("kgLess");
      };
      section.append(rest, more);
    }
    return section;
  }

  function timelineBlock(detail: KeywordDetail): HTMLElement {
    const section = h("section", "kg-section");
    const headRow = h("div", "kg-section-head");
    headRow.append(h("h4", "", t("kgTimeline")));
    const total = detail.timeline.reduce((sum, point) => sum + point.count, 0);
    headRow.append(h("span", "hint", String(total)));
    section.append(headRow);
    if (!detail.timeline.length) {
      section.append(h("p", "hint", t("kgNoTimeline")));
      return section;
    }
    const peak = Math.max(1, ...detail.timeline.map((point) => point.count));
    const chart = h("div", "kg-timeline");
    for (const point of detail.timeline) {
      const cell = h("div", "kg-bar-cell");
      const bar = h("div", "kg-bar");
      bar.style.height = Math.max(2, Math.round((point.count / peak) * 46)) + "px";
      bar.title = point.month + " · " + point.count;
      cell.append(bar, h("span", "kg-bar-label", point.month.slice(2)));
      chart.append(cell);
    }
    section.append(chart);
    return section;
  }
  function renderDetail(detail: KeywordDetail): void {
    if (!detailHost || !titleEl) return;
    titleEl.textContent = detail.node.label;
    const nodes: HTMLElement[] = [];
    const meta = h("p", "hint kg-detail-meta");
    const bits = [t("kgCountMentions", { n: String(detail.node.mentions) })];
    if (detail.node.confirmed) bits.push(t("kgConfirmed"));
    if (detail.timeline.length) bits.push(t("kgFirstSeen", { at: detail.timeline[0]!.month }));
    meta.textContent = bits.join(" · ");
    nodes.push(meta);

    nodes.push(sourceSection(t("kgNotes"), detail.notes, t("kgNoNotes")));
    nodes.push(sourceSection(t("kgConversations"), detail.tasks, t("kgNoConversations")));
    nodes.push(sourceSection(t("kgLibrary"), detail.library, t("kgNoLibrary")));

    const related = h("section", "kg-section");
    const relatedHead = h("div", "kg-section-head");
    relatedHead.append(h("h4", "", t("kgRelated")));
    if (detail.related.length) relatedHead.append(h("span", "hint", String(detail.related.length)));
    related.append(relatedHead);
    related.append(h("p", "hint", t("kgRelatedHint")));
    if (!detail.related.length) related.append(h("p", "hint", t("kgNoRelated")));
    else {
      const chipRow = (items: KeywordDetail["related"]): HTMLElement => {
        const chips = h("div", "kg-chips");
        for (const item of items) {
          const chip = h("button", "kg-chip") as HTMLButtonElement;
          chip.type = "button";
          chip.append(h("span", "", item.label));
          chip.append(h("span", "kg-chip-count", t("kgTogether", { n: String(item.together) })));
          chip.onclick = () => open(item.id);
          chips.append(chip);
        }
        return chips;
      };
      related.append(chipRow(detail.related.slice(0, 3)));
      if (detail.related.length > 3) {
        const rest = chipRow(detail.related.slice(3));
        rest.hidden = true;
        const more = h("button", "small ghost kg-more", t("kgMore", { n: String(detail.related.length - 3) })) as HTMLButtonElement;
        more.type = "button";
        more.onclick = () => {
          rest.hidden = !rest.hidden;
          more.textContent = rest.hidden ? t("kgMore", { n: String(detail.related.length - 3) }) : t("kgLess");
        };
        related.append(rest, more);
      }
    }
    nodes.push(related);
    nodes.push(timelineBlock(detail));

    const unfinished = h("section", "kg-section");
    const unfinishedHead = h("div", "kg-section-head");
    unfinishedHead.append(h("h4", "", t("kgUnfinished")));
    unfinished.append(unfinishedHead);
    unfinished.append(h("p", "hint", t("kgUnfinishedHint")));
    if (!detail.open.length) unfinished.append(h("p", "hint", t("kgNoOpen")));
    if (detail.open.length) {
      const list = h("ul", "kg-sources");
      for (const task of detail.open) {
        const row = h("li", "kg-source");
        const main = h("div", "kg-source-main");
        const label = h("button", "kg-source-title", task.title) as HTMLButtonElement;
        label.type = "button";
        label.onclick = () => onOpenConversation?.(task.id);
        main.append(label);
        row.append(main, h("span", "kg-source-meta", task.status));
        list.append(row);
      }
      unfinished.append(list);
    }
    nodes.push(unfinished);
    detailHost.replaceChildren(...nodes);
    if (listView) listView.hidden = true;
    if (detailView) detailView.hidden = false;
  }

  async function open(id: string): Promise<void> {
    if (!detailHost) return;
    detailHost.replaceChildren(h("p", "hint", t("kgLoading")));
    if (listView) listView.hidden = true;
    if (detailView) detailView.hidden = false;
    try {
      const detail = await api<KeywordDetail>("/v1/kg/" + encodeURIComponent(id));
      if (!stack.includes(id)) stack.push(id);
      renderDetail(detail);
    } catch (error) {
      detailHost.replaceChildren(h("p", "hint warn", (error as Error).message));
    }
  }

  function showList(): void {
    stack.length = 0;
    if (detailView) detailView.hidden = true;
    if (listView) listView.hidden = false;
  }

  async function refresh(): Promise<void> {
    if (!listHost) return;
    try {
      const params = new URLSearchParams({ sort: sortSelect?.value ?? "recent" });
      if (showAll) params.set("all", "1");
      const q = search?.value.trim() ?? "";
      if (q) params.set("q", q);
      view = await api<KeywordListView>("/v1/kg?" + params.toString());
      renderList();
    } catch (error) {
      listHost.replaceChildren(h("p", "hint warn", (error as Error).message));
    }
  }

  if (backBtn) {
    backBtn.onclick = () => {
      stack.pop();
      const previous = stack.at(-1);
      if (previous) void open(previous);
      else showList();
    };
  }
  if (search) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    search.oninput = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 200);
    };
  }
  if (sortSelect) sortSelect.onchange = () => void refresh();
  const allBtn = el<HTMLButtonElement>("kg-all");
  if (allBtn) {
    allBtn.textContent = t("kgShowCandidates");
    allBtn.onclick = () => {
      showAll = !showAll;
      allBtn.setAttribute("aria-pressed", String(showAll));
      allBtn.textContent = showAll ? t("kgHideCandidates") : t("kgShowCandidates");
      void refresh();
    };
  }
  const rebuildBtn = el<HTMLButtonElement>("kg-rebuild");
  if (rebuildBtn) {
    rebuildBtn.onclick = async () => {
      if (busy) return;
      busy = true;
      const label = rebuildBtn.textContent;
      rebuildBtn.disabled = true;
      rebuildBtn.textContent = t("kgRebuilding");
      try {
        const result = await api<{ artifacts: number; mentions: number; nodes: number }>("/v1/kg/rebuild", {});
        if (note) note.textContent = t("kgRebuilt", { n: String(result.mentions), a: String(result.artifacts) });
        await refresh();
      } catch (error) {
        if (note) note.textContent = (error as Error).message;
      } finally {
        rebuildBtn.disabled = false;
        rebuildBtn.textContent = label ?? t("kgRebuild");
        busy = false;
      }
    };
  }

  return {
    refresh,
    open: (id: string) => void open(id),
    show: () => {
      showList();
      void refresh();
    },
  };
}

/* ── the offer on an answer ─────────────────────────────────────────────── */

/**
 * Up to ten chips, a free-text box, save or skip.
 *
 * Everything is pre-selected, because the common case is "yes, those". What the daemon records is
 * whether the person touched a chip: leaving the defaults alone still counts, at 70% of the weight of
 * a choice, so the graph can tell "the machine noticed" from "I say so".
 */
export function keywordOffer(row: ThreadRow, deps: { h: MakeElement; api: Api }): HTMLElement | null {
  const offer = row.keywords;
  if (!offer || !offer.items.length) return null;
  const { h, api } = deps;
  const node = h("details", "kw-offer") as HTMLDetailsElement;
  const summary = h("summary", "kw-summary", t("kwReview", { n: String(offer.items.length) }));
  node.append(summary);
  if (offer.status !== "open") {
    node.classList.add("settled");
    const keptLabels = offer.items.filter((item) => item.selected).map((item) => item.label);
    const done = h("div", "kw-settled");
    done.append(h("span", "kw-settled-text", offer.status === "skipped" ? t("kwSkipped") : t("kwSaved", { n: String(keptLabels.length) })));
    const list = h("span", "kw-chips settled");
    for (const label of keptLabels) list.append(h("span", "kw-chip static", label));
    summary.textContent = done.textContent;
    if (keptLabels.length) node.append(list);
    else return done;
    return node;
  }
  const kept = new Set(offer.items.map((item) => item.label));
  const explicit = new Set<string>();
  const custom = h("input", "kw-custom") as HTMLInputElement;
  custom.type = "text";
  custom.placeholder = t("kwCustom");
  custom.maxLength = 240;
  const headRow = h("div", "kw-head");
  headRow.append(h("span", "kw-title", t("kwTitle")));
  const count = h("span", "kw-count hint", "");
  headRow.append(count);
  const chips = h("div", "kw-chips");
  const extras = (): string[] => custom.value.split(/[,，;；\n]+/).map((s) => s.trim()).filter(Boolean).slice(0, 12);
  const update = (): void => {
    count.textContent = t("kwChosen", { n: String(kept.size + extras().length) });
  };
  for (const item of offer.items) {
    const chip = h("button", "kw-chip on") as HTMLButtonElement;
    chip.type = "button";
    chip.textContent = item.label;
    chip.setAttribute("aria-pressed", "true");
    if (item.known) chip.classList.add("known");
    chip.onclick = () => {
      const on = !kept.has(item.label);
      if (on) kept.add(item.label);
      else kept.delete(item.label);
      chip.classList.toggle("on", on);
      chip.setAttribute("aria-pressed", String(on));
      // Touching a chip makes it a choice, whether it ends up kept or not: only the survivors get
      // full weight, and this set is what tells the daemon which ones the person handled.
      explicit.add(item.label);
      update();
    };
    chips.append(chip);
  }
  custom.oninput = update;
  const actions = h("div", "kw-actions");
  const save = h("button", "small primary", t("kwSave")) as HTMLButtonElement;
  save.type = "button";
  const skip = h("button", "small ghost", t("kwSkip")) as HTMLButtonElement;
  skip.type = "button";
  const msg = h("p", "hint kw-msg", "");
  const settle = (status: "saved" | "skipped", keptLabels: string[]): void => {
    node.classList.add("settled");
    const done = h("div", "kw-settled");
    done.append(h("span", "kw-settled-text", status === "skipped" ? t("kwSkipped") : t("kwSaved", { n: String(keptLabels.length) })));
    const list = h("span", "kw-chips settled");
    for (const label of keptLabels) list.append(h("span", "kw-chip static", label));
    summary.textContent = done.textContent;
    node.open = false;
    node.replaceChildren(summary, list);
    if (!keptLabels.length) node.replaceWith(done);
    else summary.focus({ preventScroll: true });
  };
  save.onclick = async () => {
    save.disabled = true;
    skip.disabled = true;
    msg.textContent = t("kwSaving");
    const extra = extras();
    const selected = [...kept];
    try {
      const result = await api<KeywordProposal>("/v1/kg/proposal/" + encodeURIComponent(offer.id), { selected, custom: extra, explicit: [...explicit, ...extra] });
      // A typed term that was also a chip is one concept, not two: the daemon folds them into one node,
      // and the confirmation line has to say the same thing or it contradicts the list.
      const seen = new Set<string>();
      const labels = selected.concat(extra).filter((label) => {
        const key = label.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      settle(result.status === "skipped" ? "skipped" : "saved", labels);
    } catch (error) {
      msg.textContent = (error as Error).message;
      save.disabled = false;
      skip.disabled = false;
    }
  };
  skip.onclick = async () => {
    save.disabled = true;
    skip.disabled = true;
    try {
      await api("/v1/kg/proposal/" + encodeURIComponent(offer.id), { skipped: true, selected: [] });
      settle("skipped", []);
    } catch (error) {
      msg.textContent = (error as Error).message;
      save.disabled = false;
      skip.disabled = false;
    }
  };
  actions.append(save, skip);
  node.append(headRow, chips, custom, actions, msg, h("p", "hint kw-note", t("kwNote")));
  update();
  return node;
}

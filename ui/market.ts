import type { MarketEntry, MarketPack, MarketView } from "../src/types";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type MarketApi = <T>(path: string, body?: unknown) => Promise<T>;

export interface MarketElements {
  marketBtn: HTMLButtonElement;
  market: HTMLDialogElement;
  marketQ: HTMLInputElement;
  marketSearch: HTMLButtonElement;
  marketDisciplines: HTMLElement;
  marketList: HTMLUListElement;
  marketMsg: HTMLElement;
}

export interface MarketState {
  meta: { you: { scope: string } } | null;
  market: MarketView | null;
  marketDiscipline: string | null;
}

export interface MarketDeps {
  els: MarketElements;
  state: MarketState;
  h: MakeElement;
  api: MarketApi;
  safeHttpUrl: (raw: string) => string | null;
  setPanelError: (el: HTMLElement, err: unknown) => void;
  preview: () => void;
  refreshTeam: () => void;
}

export function initMarket(deps: MarketDeps): void {
  const { els, state, h, api, safeHttpUrl, setPanelError, preview, refreshTeam } = deps;

  function marketBadge(text: string, tone = ""): HTMLElement {
    return h("span", `market-badge ${tone}`.trim(), text);
  }

  function marketSkillNode(skill: MarketPack["skills"][number]): HTMLElement {
    const box = h("details", "market-skill");
    box.append(h("summary", "", `${skill.name} · ${skill.id}`));
    box.append(h("p", "market-when", `When: ${skill.when}`));
    const steps = h("ol", "market-steps");
    for (const step of skill.steps) steps.append(h("li", "", step));
    box.append(steps);
    if (skill.guardrails.length) {
      const guard = h("div", "market-guard");
      guard.append(h("b", "", "Guardrails"));
      const ul = h("ul");
      for (const g of skill.guardrails) ul.append(h("li", "", g));
      guard.append(ul);
      box.append(guard);
    }
    return box;
  }

  function marketDetails(pack: MarketPack): HTMLElement {
    const box = h("details", "market-details");
    box.append(h("summary", "", `What is inside ${pack.name}`));
    const persona = h("div", "market-persona");
    persona.append(h("b", "", `Works as a ${pack.persona.title}`));
    const guidelines = h("ul");
    for (const g of pack.persona.guidance) guidelines.append(h("li", "", g));
    persona.append(guidelines);
    box.append(persona);
    if (pack.skills.length) {
      box.append(h("h5", "", "Skills"));
      for (const skill of pack.skills) box.append(marketSkillNode(skill));
    }
    if (pack.sources.length) {
      box.append(h("h5", "", "Reading (not evidence)"));
      const ul = h("ul", "market-sources");
      for (const src of pack.sources) {
        const li = h("li");
        const href = safeHttpUrl(src.url);
        if (href) {
          const a = h("a", "", src.title);
          a.href = href;
          a.target = "_blank";
          a.rel = "noreferrer noopener";
          li.append(a);
        } else li.append(h("span", "", src.title));
        li.append(h("span", "market-why", ` — ${src.why}`));
        ul.append(li);
      }
      box.append(ul);
    }
    if (pack.tools.length) {
      box.append(h("h5", "", "Tooling"));
      const ul = h("ul", "market-tools");
      for (const tool of pack.tools) {
        const li = h("li");
        const href = tool.url ? safeHttpUrl(tool.url) : null;
        if (href) {
          const a = h("a", "", tool.name);
          a.href = href;
          a.target = "_blank";
          a.rel = "noreferrer noopener";
          li.append(a);
        } else li.append(h("span", "", tool.name));
        li.append(h("span", "market-why", ` (${tool.kind}) — ${tool.note}`));
        ul.append(li);
      }
      box.append(ul);
    }
    if (pack.cautions.length) {
      box.append(h("h5", "", "Cautions"));
      const ul = h("ul", "market-cautions");
      for (const c of pack.cautions) ul.append(h("li", "", c));
      box.append(ul);
    }
    return box;
  }

  function marketNode(entry: MarketEntry): HTMLElement {
    const li = h("li", "market-item");
    const head = h("div", "market-head");
    head.append(h("h4", "", entry.pack.name));
    head.append(marketBadge(`${entry.pack.id} v${entry.installed?.pack.version ?? entry.pack.version}`));
    head.append(marketBadge(entry.origin, "origin"));
    if (entry.installed) head.append(marketBadge(entry.installed.enabled ? "enabled" : "disabled", entry.installed.enabled ? "ok" : ""));
    else head.append(marketBadge("not installed", "quiet"));
    if (entry.updateAvailable) head.append(marketBadge(`update to v${entry.pack.version}`, "warm"));
    if (!entry.availableInCatalog) head.append(marketBadge("no longer in catalog", "warm"));
    li.append(head);

    const meta = h("div", "market-meta");
    meta.append(h("span", "", entry.pack.discipline));
    meta.append(h("span", "", `${entry.pack.skills.length} skills`));
    meta.append(h("span", "", `${entry.pack.sources.length} reading links`));
    meta.append(h("span", "market-src", entry.source));
    li.append(meta);
    li.append(h("p", "market-summary", entry.pack.summary));

    const tags = h("div", "market-tags");
    for (const tag of entry.pack.tags.slice(0, 12)) {
      const b = h("button", "tag", tag);
      b.type = "button";
      b.onclick = () => {
        els.marketQ.value = tag;
        state.marketDiscipline = null;
        void refreshMarket();
      };
      tags.append(b);
    }
    li.append(tags);

    const skills = h("div", "market-skills");
    for (const skill of entry.pack.skills) skills.append(h("span", "market-skill-chip", skill.name));
    li.append(skills);

    li.append(marketDetails(entry.pack));

    const scope = state.meta?.you.scope ?? "notify";
    if (scope !== "notify") {
      const actions = h("div", "market-actions");
      if (!entry.installed && entry.availableInCatalog) {
        const install = h("button", "small primary", "Install");
        install.type = "button";
        install.onclick = () => void installMarket(entry, install);
        actions.append(install);
      }
      if (entry.installed) {
        if (entry.updateAvailable) {
          const update = h("button", "small", `Update to v${entry.pack.version}`);
          update.type = "button";
          update.onclick = () => void installMarket(entry, update);
          actions.append(update);
        }
        const toggle = h("button", "small ghost", entry.installed.enabled ? "Disable" : "Enable");
        toggle.type = "button";
        toggle.onclick = () => void toggleMarket(entry, toggle);
        actions.append(toggle);
        const remove = h("button", "small ghost danger", "Remove");
        remove.type = "button";
        remove.onclick = () => void removeMarket(entry);
        actions.append(remove);
      }
      if (actions.childElementCount) li.append(actions);
    }
    return li;
  }

  let marketRenderSeq = 0;
  async function renderMarket(): Promise<void> {
    const seq = ++marketRenderSeq;
    const params = new URLSearchParams();
    const q = els.marketQ.value.trim();
    if (q) params.set("q", q);
    if (state.marketDiscipline) params.set("discipline", state.marketDiscipline);
    const view = await api<MarketView>(`/v1/market?${params.toString()}`);
    if (seq !== marketRenderSeq) return;
    state.market = view;

    const chips: HTMLElement[] = [];
    const all = h("button", `tag${state.marketDiscipline ? "" : " on"}`, `All · ${view.disciplines.reduce((n, d) => n + d.count, 0)}`);
    all.type = "button";
    all.onclick = () => {
      state.marketDiscipline = null;
      void refreshMarket();
    };
    chips.push(all);
    for (const d of view.disciplines) {
      const b = h("button", `tag${state.marketDiscipline === d.discipline ? " on" : ""}`, `${d.discipline} · ${d.count}`);
      b.type = "button";
      b.onclick = () => {
        state.marketDiscipline = state.marketDiscipline === d.discipline ? null : d.discipline;
        void refreshMarket();
      };
      chips.push(b);
    }
    els.marketDisciplines.replaceChildren(...chips);

    if (view.packs.length) els.marketList.replaceChildren(...view.packs.map(marketNode));
    else els.marketList.replaceChildren(h("li", "market-empty", "No packs match this search. Try a field, method or tool name."));
    if (view.problems.length) {
      for (const p of view.problems) els.marketList.append(h("li", "market-problem", `${p.source}: ${p.problem}`));
    }

    const scope = state.meta?.you.scope ?? "notify";
    const readOnly = scope === "notify" ? " · read-only on this device" : "";
    els.marketMsg.textContent = `${view.installed} installed · ${view.enabled} enabled · ${view.packs.length} shown${readOnly}`;
    if (els.marketBtn) els.marketBtn.title = `${view.installed} installed · ${view.enabled} enabled`;
  }

  async function refreshMarket(): Promise<void> {
    try {
      await renderMarket();
    } catch (err) {
      setPanelError(els.marketMsg, err);
    }
  }

  async function installMarket(entry: MarketEntry, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    button.textContent = "Installing…";
    try {
      const r = await api<{ install: { enabled: boolean } }>(`/v1/market/${encodeURIComponent(entry.pack.id)}/install`, {});
      await renderMarket();
      preview();
      refreshTeam();
      els.marketMsg.textContent = r.install.enabled
        ? `Installed ${entry.pack.name} v${entry.pack.version}. New conversations that match it will use its persona and skills; existing conversations keep the packs they started with.`
        : `Installed ${entry.pack.name} v${entry.pack.version}, but it stays disabled, so no conversation will use it. Enable it to match new conversations.`;
    } catch (err) {
      setPanelError(els.marketMsg, err);
      button.disabled = false;
    }
  }

  async function toggleMarket(entry: MarketEntry, button: HTMLButtonElement): Promise<void> {
    if (!entry.installed) return;
    button.disabled = true;
    try {
      await api(`/v1/market/${encodeURIComponent(entry.pack.id)}/enable`, { enabled: !entry.installed.enabled });
      await renderMarket();
      preview();
      refreshTeam();
      els.marketMsg.textContent = `${entry.pack.name} is now ${entry.installed.enabled ? "disabled" : "enabled"}.`;
    } catch (err) {
      setPanelError(els.marketMsg, err);
      button.disabled = false;
    }
  }

  async function removeMarket(entry: MarketEntry): Promise<void> {
    if (!window.confirm(`Remove the “${entry.pack.name}” pack? Conversations that pinned it will stop receiving its guidance.`)) return;
    try {
      await api(`/v1/market/${encodeURIComponent(entry.pack.id)}/remove`, {});
      await renderMarket();
      preview();
      refreshTeam();
      els.marketMsg.textContent = `Removed ${entry.pack.name}.`;
    } catch (err) {
      setPanelError(els.marketMsg, err);
    }
  }

  els.marketBtn.onclick = () => {
    els.marketMsg.textContent = "";
    els.market.showModal();
    void refreshMarket();
  };
  els.marketSearch.onclick = () => void refreshMarket();
  els.marketQ.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void refreshMarket();
    }
  };
}

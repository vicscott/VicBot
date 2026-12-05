import type { Effort, MemoryIndexView, MemorySearchView, MemoryView, Route } from "../src/types";
import { getLang, onUiPrefsChange, t } from "./i18n";

export interface EngineView {
  id: string;
  name?: string;
  available: boolean;
  version: string | null;
  problem: string | null;
  health?: { state: string; problem: string | null };
  capabilities: { web: boolean };
  routes?: Route[];
  roles?: string[];
}

interface EngineSettings {
  disabled: string[];
  preferred: Record<string, string>;
}

interface SettingsOptions {
  request<T>(path: string, method?: "POST" | "PUT", body?: unknown): Promise<T>;
  refresh(): Promise<void>;
  host(): { scope: string; engines: EngineView[]; mapping: Record<string, string | null> } | null;
}

const ROUTE_LABELS = { explore: "routeExplore", build: "routeBuild", operate: "routeOperate" } as const;
const EFFORT_LABELS = { quick: "effortQuick", standard: "effortStd", deep: "effortDeep" } as const;
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function initSettings(options: SettingsOptions): void {
  const dialog = element<HTMLDialogElement>("settings");
  const toggle = element<HTMLButtonElement>("settings-btn");
  const tabs = [...dialog.querySelectorAll<HTMLButtonElement>("[data-settings]")];
  const route = element<HTMLSelectElement>("engine-route");
  const effort = element<HTMLSelectElement>("engine-effort");
  const choice = element<HTMLSelectElement>("engine-choice");
  const save = element<HTMLButtonElement>("engine-save");
  const reload = element<HTMLButtonElement>("engine-reload");
  const engineList = element("engine-list");
  const engineMessage = element("engine-message");
  const memoryForm = element<HTMLFormElement>("memory-search");
  const memoryQuery = element<HTMLInputElement>("memory-query");
  const memorySubmit = element<HTMLButtonElement>("memory-submit");
  const memoryMessage = element("memory-message");
  const memoryResults = element("memory-results");
  let config: EngineSettings | null = null;
  let engineBusy = false;
  let memoryIndex: MemoryIndexView | null = null;
  let memoryView: MemoryView | null = null;
  let memoryBusy = false;
  let memorySearch: MemorySearchView | null = null;
  let session = 0;

  function selectedEngine(): string {
    return config?.preferred[`${route.value}/${effort.value}`] ?? "";
  }

  function renderEngines(): void {
    const host = options.host();
    const edit = Boolean(config && host?.scope === "full" && !engineBusy);
    const preferred = selectedEngine();
    const engineById = new Map(host?.engines.map((engine) => [engine.id, engine]));
    const disabled = new Set(config?.disabled);
    const candidates = [...engineById.values()].filter((engine) =>
      !disabled.has(engine.id) && (!engine.routes || engine.routes.includes(route.value as Route)) && (!engine.roles || engine.roles.includes("worker")),
    );
    choice.replaceChildren(new Option(t("auto"), ""), ...candidates.map((engine) => new Option(engine.name ?? engine.id, engine.id)));
    if (preferred && !candidates.some((engine) => engine.id === preferred)) {
      choice.add(new Option(t("settingsEngineUnavailableOption", { id: preferred }), preferred));
    }
    choice.value = preferred;
    choice.disabled = !edit;
    save.disabled = !edit;
    reload.disabled = engineBusy || host?.scope !== "full";
    const effective = host?.mapping[`${route.value}/${effort.value}`];
    element("engine-effective").textContent = host
      ? t("settingsEngineEffective", { id: effective ? engineById.get(effective)?.name ?? effective : t("settingsEngineNone") })
      : "";
    element("engine-install-note").textContent = t("settingsEngineInstallHelp");

    const roleBox = element("engine-roles");
    const roles: { id: string; label: string }[] = [
      { id: "worker", label: t("settingsRoleWorker") },
      { id: "chair", label: t("settingsRoleChair") },
      { id: "verify", label: t("settingsRoleVerify") },
    ];
    roleBox.replaceChildren(...roles.map((role) => {
      const serving = [...engineById.values()].filter((engine) =>
        !disabled.has(engine.id) && engine.available && (!engine.roles || engine.roles.includes(role.id)),
      );
      const li = document.createElement("li");
      const name = document.createElement("strong");
      name.textContent = role.label;
      const detail = document.createElement("div");
      detail.className = "hint";
      if (serving.length) {
        detail.textContent = serving.map((engine) => engine.name ?? engine.id).join(" · ");
      } else {
        const reasons = [...engineById.values()]
          .filter((engine) => !engine.roles || engine.roles.includes(role.id))
          .map((engine) => `${engine.name ?? engine.id}: ${engine.health?.problem ?? engine.problem ?? t(engine.available ? "settingsEngineDisabled" : "settingsEngineUnavailable")}`)
          .slice(0, 3);
        detail.textContent = `${t("settingsRoleNone")}${reasons.length ? ` — ${t("settingsRoleWhy", { why: reasons.join("; ") })}` : ""}`;
      }
      li.append(name, detail);
      return li;
    }));

    const ids = [...new Set([...engineById.keys(), ...disabled])].sort();
    const rows = ids.map((id) => {
      const engine = engineById.get(id);
      const isDisabled = disabled.has(id);
      const paused = engine?.health?.state === "blocked";
      const status = isDisabled ? "Disabled" : paused ? "Paused" : engine?.available ? "Ready" : "Unavailable";
      const row = document.createElement("li");
      const meta = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = engine?.name ?? id;
      const detail = document.createElement("div");
      detail.className = "hint";
      detail.textContent = [t(`settingsEngine${status}`), engine?.version, engine?.capabilities.web ? t("settingsEngineWeb") : ""].filter(Boolean).join(" · ");
      detail.title = engine?.health?.problem ?? engine?.problem ?? "";
      meta.append(name, detail);
      row.append(meta);
      if (config && host?.scope === "full") {
        const action = document.createElement("button");
        action.type = "button";
        action.className = "small ghost";
        action.disabled = engineBusy;
        action.textContent = t(isDisabled ? "settingsEngineEnable" : "settingsEngineDisable");
        action.setAttribute("aria-label", `${action.textContent} ${name.textContent}`);
        action.onclick = () => void engineAction(async () => {
          await options.request(`/v1/harness/${encodeURIComponent(id)}/${isDisabled ? "enable" : "disable"}`, "POST");
        });
        row.append(action);
      }
      return row;
    });
    engineList.replaceChildren(...rows);
  }

  function refreshMemoryView(): void {
    element("memory-summary").textContent = memoryIndex
      ? t(memoryIndex.status === "fresh" ? "settingsMemoryIndex" : "settingsMemoryFallback", { notes: memoryIndex.notes, chunks: memoryIndex.chunks })
      : "";
    const conflicts = memoryView?.conflicts?.length ?? 0;
    if (conflicts) element("memory-message").textContent = t("settingsMemoryConflicts", { n: conflicts });
    memoryResults.replaceChildren(...(memorySearch?.hits ?? []).map((hit) => {
      const row = document.createElement("li");
      const subject = document.createElement("strong");
      subject.textContent = hit.subject || hit.key;
      const info = document.createElement("p");
      info.className = "hint";
      const reason = getLang() === "zh" && hit.why.startsWith("shares terms: ")
        ? t("settingsMemoryTerms", { terms: hit.why.slice("shares terms: ".length) })
        : hit.whole ? t("settingsMemoryExact") : hit.why;
      info.textContent = [reason, hit.source ? t("settingsMemorySource", { id: hit.source }) : "", hit.updated.slice(0, 10)].filter(Boolean).join(" · ");
      const excerpt = document.createElement("p");
      excerpt.className = "memory-excerpt";
      excerpt.textContent = hit.excerpt;
      row.append(subject, info, excerpt);
      return row;
    }));
  }

  function settingsError(err: unknown): string {
    const status = (err as { status?: number } | null)?.status;
    if (status === 404) return t("settingsUnsupported");
    if (status === 401 || status === 403) return t("settingsNeedsAccess");
    return `${t("settingsRequestFailed")} ${(err as Error).message}`;
  }

  async function engineAction(action?: () => Promise<void>): Promise<void> {
    if (engineBusy) return;
    engineBusy = true;
    const current = session;
    engineMessage.textContent = t("settingsLoading");
    renderEngines();
    try {
      if (action) {
        await action();
        await options.refresh();
      }
      const updated = await options.request<EngineSettings>("/v1/harness/settings");
      if (current !== session) return;
      config = updated;
      engineMessage.textContent = action ? t("settingsApplied") : options.host()?.scope === "full" ? "" : t("settingsReadOnly");
    } catch (err) {
      if (current === session) engineMessage.textContent = settingsError(err);
    } finally {
      if (current === session) {
        engineBusy = false;
        renderEngines();
      }
    }
  }

  async function loadMemory(query?: string): Promise<void> {
    if (memoryBusy) return;
    memoryBusy = true;
    memorySubmit.disabled = true;
    memoryMessage.textContent = t("settingsLoading");
    const current = session;
    try {
      if (query) {
        const result = await options.request<MemorySearchView>(`/v1/memory/search?q=${encodeURIComponent(query)}`);
        if (current !== session) return;
        memorySearch = result;
        memoryIndex = result.index;
        memoryMessage.textContent = result.hits.length ? "" : t("settingsMemoryEmpty");
      } else {
        const result = await options.request<MemoryView>("/v1/memory");
        if (current !== session) return;
        memoryView = result;
        memoryIndex = result.index;
        memoryMessage.textContent = "";
      }
      refreshMemoryView();
    } catch (err) {
      if (current === session) memoryMessage.textContent = settingsError(err);
    } finally {
      if (current === session) {
        memoryBusy = false;
        memorySubmit.disabled = false;
      }
    }
  }

  function show(panel: string): void {
    for (const tab of tabs) {
      const active = tab.dataset.settings === panel;
      tab.setAttribute("aria-pressed", String(active));
      element(tab.getAttribute("aria-controls")!).hidden = !active;
    }
    if (panel === "engines") void engineAction();
    if (panel === "memory" && !memoryIndex) void loadMemory();
  }

  function localize(): void {
    const previousRoute = route.value || "explore";
    const previousEffort = effort.value || "quick";
    route.replaceChildren(...Object.entries(ROUTE_LABELS).map(([id, key]) => new Option(t(key), id)));
    effort.replaceChildren(...Object.entries(EFFORT_LABELS).map(([id, key]) => new Option(t(key), id)));
    route.value = previousRoute;
    effort.value = previousEffort;
    renderEngines();
    refreshMemoryView();
  }

  toggle.onclick = () => {
    show("general");
    dialog.showModal();
  };
  element<HTMLButtonElement>("settings-close").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    ++session;
    config = null;
    engineBusy = false;
    memoryIndex = null;
    memoryView = null;
    memorySearch = null;
    memoryBusy = false;
    memorySubmit.disabled = false;
    memoryQuery.value = "";
    memoryMessage.textContent = "";
    refreshMemoryView();
  });
  element("settings-general").addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("button")) dialog.close();
  }, true);
  for (const tab of tabs) tab.onclick = () => show(tab.dataset.settings!);
  route.onchange = effort.onchange = renderEngines;
  element<HTMLFormElement>("engine-routing").onsubmit = (event) => {
    event.preventDefault();
    if (save.disabled || choice.value === selectedEngine()) return;
    const preference = { route: route.value as Route, effort: effort.value as Effort, id: choice.value || null };
    void engineAction(async () => { await options.request("/v1/harness/settings", "PUT", preference); });
  };
  reload.onclick = () => void engineAction(async () => { await options.request("/v1/harness/reload", "POST"); });
  memoryForm.onsubmit = (event) => {
    event.preventDefault();
    const query = memoryQuery.value.trim();
    if (query) {
      memorySearch = null;
      refreshMemoryView();
      void loadMemory(query);
    }
  };
  localize();
  onUiPrefsChange(localize);
}

import type { Effort, MemoryCandidate, MemoryIndexView, MemoryNoteView, MemoryRevision, MemorySearchView, MemoryView, Route, ShortMemoryView } from "../src/types";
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
  rolePreferred?: Record<string, string>;
}

interface SettingsOptions {
  request<T>(path: string, method?: "POST" | "PUT", body?: unknown): Promise<T>;
  refresh(): Promise<void>;
  host(): { scope: string; engines: EngineView[]; mapping: Record<string, string | null> } | null;
  openConversation?(id: string): void;
  openMessage?(id: number, conversationId: string): void;
  openLibrary?(id: string): void;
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
  const memoryShortResults = element("memory-short-results");
  const memoryKind = element<HTMLSelectElement>("memory-kind");
  const memoryFilter = element<HTMLInputElement>("memory-filter");
  const memoryLongSection = element("memory-long-section");
  const memoryShortSection = element("memory-short-section");
  const memoryBrowseNote = element("memory-browse-note");
  const expandedLong = new Set<string>();
  const expandedShort = new Set<string>();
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
    element("engine-preference-help").textContent = t("settingsEnginePreferenceHelp");
    element("engine-install-note").textContent = t("settingsEngineInstallHelp");
    element("engine-role-help").textContent = t("settingsRolePreferenceHelp");

    const roleBox = element("engine-roles");
    const roles: { id: string; label: string }[] = [
      { id: "worker", label: t("settingsRoleWorker") },
      { id: "chair", label: t("settingsRoleChair") },
      { id: "verify", label: t("settingsRoleVerify") },
      { id: "tune", label: t("settingsRoleTune") },
    ];
    const rolePreferred = config?.rolePreferred ?? {};
    roleBox.replaceChildren(...roles.map((role) => {
      const saved = rolePreferred[role.id] ?? "";
      const serving = [...engineById.values()].filter((engine) =>
        !disabled.has(engine.id) && engine.available && (!engine.roles || engine.roles.includes(role.id)) &&
        (role.id !== "worker" || (!engine.routes || engine.routes.some((route) => route in ROUTE_LABELS))),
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
      const form = document.createElement("form");
      form.className = "settings-form role-preference-form";
      const label = document.createElement("label");
      label.append(h("span", "", t("settingsRolePreference")));
      const select = document.createElement("select");
      const candidates = [...engineById.values()].filter((engine) =>
        !disabled.has(engine.id) && engine.available && (!engine.roles || engine.roles.includes(role.id)) &&
        (role.id !== "worker" || (!engine.routes || engine.routes.some((route) => route in ROUTE_LABELS))),
      );
      select.append(new Option(t("settingsRoleAuto"), ""), ...candidates.map((engine) => new Option(engine.name ?? engine.id, engine.id)));
      if (saved && !candidates.some((engine) => engine.id === saved)) select.add(new Option(t("settingsEngineUnavailableOption", { id: saved }), saved));
      select.value = saved;
      select.disabled = !edit;
      const saveRole = h("button", "primary small", t("settingsSave")) as HTMLButtonElement;
      saveRole.type = "submit";
      saveRole.disabled = !edit || saved === select.value;
      select.onchange = () => { saveRole.disabled = !edit || saved === select.value; };
      label.append(select);
      form.append(label, saveRole);
      form.onsubmit = (event) => {
        event.preventDefault();
        if (select.value === saved) return;
        void engineAction(async () => {
          await options.request("/v1/harness/roles", "PUT", { role: role.id, id: select.value || null });
        });
      };
      li.append(name, detail, form);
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

  function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  function toggleMemory(id: string, short: boolean, body: HTMLElement, button: HTMLButtonElement): void {
    const expanded = short ? expandedShort : expandedLong;
    const open = !expanded.has(id);
    if (open) expanded.add(id);
    else expanded.delete(id);
    body.hidden = !open;
    button.textContent = t(open ? "collapse" : "expand");
    button.setAttribute("aria-expanded", String(open));
  }

  function memoryEntry(id: string, title: string, meta: string, body: () => HTMLElement, short: boolean): HTMLLIElement {
    const row = h("li", "memory-entry");
    const head = h("div", "memory-entry-head");
    const label = h("div", "memory-entry-title");
    label.append(h("strong", "", title), h("span", "memory-entry-meta", meta));
    const button = h("button", "small ghost", t("expand")) as HTMLButtonElement;
    button.type = "button";
    const content = h("div", "memory-entry-body");
    const expanded = short ? expandedShort : expandedLong;
    const open = !short;
    expanded.add(id);
    content.hidden = !open;
    if (open) content.append(body());
    button.textContent = t(open ? "collapse" : "expand");
    button.setAttribute("aria-expanded", String(open));
    button.onclick = () => {
      if (button.getAttribute("aria-expanded") !== "true") content.replaceChildren(body());
      toggleMemory(id, short, content, button);
    };
    head.append(label, button);
    row.append(head, content);
    return row;
  }

  function sourceButton(source: string | null, sourceRef?: string | null): HTMLButtonElement | null {
    if (!source) return null;
    const rowId = Number(/^row:(\d+)$/.exec(sourceRef ?? "")?.[1] ?? 0);
    const hasMessage = rowId > 0 && Boolean(options.openMessage);
    const button = h("button", "small ghost", hasMessage ? (getLang() === "zh" ? "查看原始消息" : "Open source message") : t("settingsMemoryOpenConversation"));
    button.type = "button";
    button.onclick = () => {
      dialog.close();
      if (hasMessage) options.openMessage?.(rowId, source);
      else options.openConversation?.(source);
    };
    return button;
  }

  function longBody(note: MemoryNoteView | MemorySearchView["hits"][number]): HTMLElement {
    const body = h("div");
    const zh = getLang() === "zh";
    body.append(h("pre", "memory-excerpt", note.text));
    const source = sourceButton(note.source, note.sourceRef);
    if (source) body.append(source);
    const libraryId = note.sourceRef?.startsWith("library:") ? note.sourceRef.slice("library:".length) : null;
    if (libraryId && options.openLibrary) {
      const open = h("button", "small ghost", t("settingsMemoryOpenLibrary")) as HTMLButtonElement;
      open.type = "button";
      open.onclick = () => {
        dialog.close();
        options.openLibrary!(libraryId);
      };
      body.append(open);
    }
    const origin = note.origin === "person" ? (zh ? "用户原话" : "your words") : note.origin === "plugin" ? (zh ? "插件提取" : "plugin") : note.origin === "model" ? (zh ? "模型推断" : "model inference") : note.origin === "external" ? (zh ? "外部资料" : "external") : (zh ? "旧记录" : "legacy");
    const area = note.area === "research" ? (zh ? "科研" : "research") : note.area === "life" ? (zh ? "生活" : "life") : (zh ? "通用" : "general");
    body.append(h("p", "hint", `${origin} · ${area} · ${note.recall ? (zh ? "用于召回" : "used for recall") : (zh ? "已停止召回，仍可浏览" : "browsable, excluded from recall")}${note.sourceRef ? ` · ${note.sourceRef}` : ""}`));
    if (options.host()?.scope === "notify") return body;
    const controls = h("div", "memory-controls");
    const correction = h("textarea") as HTMLTextAreaElement;
    correction.rows = 3;
    correction.value = note.text;
    correction.setAttribute("aria-label", t("settingsMemoryCorrect"));
    const areaSelect = h("select") as HTMLSelectElement;
    areaSelect.append(new Option(t("settingsMemoryGeneral"), "general"), new Option(t("settingsMemoryResearch"), "research"), new Option(t("settingsMemoryLife"), "life"));
    areaSelect.value = note.area;
    const scope = h("select") as HTMLSelectElement;
    scope.append(new Option(t("settingsMemoryProject"), "project"), new Option(t("settingsMemoryGlobal"), "global"));
    scope.value = note.visibility;
    const recall = h("input") as HTMLInputElement;
    recall.type = "checkbox";
    recall.checked = note.recall;
    const label = h("label");
    label.append(recall, document.createTextNode(t("settingsMemoryRecall")));
    const save = h("button", "small primary", t("settingsSave")) as HTMLButtonElement;
    save.type = "button";
    const status = h("p", "hint");
    save.onclick = () => void (async () => {
      save.disabled = true;
      try {
        let view: MemoryView;
        if (correction.value.trim() !== note.text) {
          view = await options.request<MemoryView>(`/v1/memory/${encodeURIComponent(note.id)}/correct`, "POST", { text: correction.value });
          view = await options.request<MemoryView>(`/v1/memory/${encodeURIComponent(note.id)}/control`, "POST", { area: areaSelect.value, visibility: scope.value, recall: recall.checked });
        } else {
          view = await options.request<MemoryView>(`/v1/memory/${encodeURIComponent(note.id)}/control`, "POST", { area: areaSelect.value, visibility: scope.value, recall: recall.checked });
        }
        memoryView = view;
        memoryIndex = view.index;
        memorySearch = null;
        status.textContent = t("settingsApplied");
        refreshMemoryView();
      } catch (err) {
        status.textContent = settingsError(err);
      } finally {
        save.disabled = false;
      }
    })();
    const revisions = h("button", "small ghost", t("settingsMemoryRevisions")) as HTMLButtonElement;
    revisions.type = "button";
    const history = h("div", "memory-history");
    revisions.onclick = () => void (async () => {
      revisions.disabled = true;
      try {
        const result = await options.request<{ revisions: MemoryRevision[] }>(`/v1/memory/${encodeURIComponent(note.id)}/revisions`);
        history.replaceChildren(...(result.revisions.length ? result.revisions.map((revision) => h("p", "hint", `${new Date(revision.at).toLocaleString()} · ${revision.action} · ${revision.device}`)) : [h("p", "hint", t("settingsMemoryNoRevisions"))]));
      } catch (err) {
        history.append(h("p", "hint", settingsError(err)));
      } finally {
        revisions.disabled = false;
      }
    })();
    controls.append(correction, areaSelect, scope, label, save, revisions);
    body.append(controls, status, history);
    return body;
  }

  function shortBody(entry: ShortMemoryView): HTMLElement {
    const body = h("div");
    const files: [string, string][] = [["settingsMemoryFacts", entry.facts], ["settingsMemoryProgress", entry.progress], ["settingsMemoryTold", entry.told]];
    for (const [label, text] of files) {
      if (!text) continue;
      const section = h("div", "memory-entry-file");
      section.append(h("b", "", t(label)), h("pre", "", text));
      body.append(section);
    }
    if (entry.state) {
      const state = entry.state;
      const summary = [
        state.objective ? `${t("settingsMemoryObjective")}：${state.objective}` : "",
        state.currentFocus ? `${t("settingsMemoryFocus")}：${state.currentFocus}` : "",
        state.pending.length ? `${t("settingsMemoryPending")}：${state.pending.join("；")}` : "",
        state.deliverable ? `${t("settingsMemoryDeliverable")}：${state.deliverable.slice(0, 500)}` : "",
      ].filter(Boolean).join("\n");
      if (summary) {
        const section = h("div", "memory-entry-file");
        section.append(h("b", "", t("settingsMemoryState")), h("pre", "", summary));
        body.append(section);
      }
    }
    if (!files.some(([, text]) => text)) body.append(h("p", "hint", t("settingsMemoryEmptyFacts")));
    const source = sourceButton(entry.taskId);
    if (source) body.append(source);
    return body;
  }

  function refreshMemoryView(): void {
    const zh = getLang() === "zh";
    const candidates = memoryView?.candidates ?? [];
    element("memory-inbox-title").textContent = zh ? "记忆收件箱" : "Memory inbox";
    element("memory-inbox-section").hidden = !memoryView;
    element("memory-inbox-results").replaceChildren(...(candidates.length
      ? candidates.map(candidateEntry)
      : [h("li", "hint", zh ? "暂无待确认的记忆。" : "No memories to review.")]));
    element("memory-summary").textContent = memoryIndex
      ? t(memoryIndex.status === "fresh" ? "settingsMemoryIndex" : "settingsMemoryFallback", { notes: memoryIndex.notes, chunks: memoryIndex.chunks })
      : "";
    const conflicts = memoryView?.conflicts?.length ?? 0;
    if (conflicts) element("memory-message").textContent = t("settingsMemoryConflicts", { n: conflicts });
    element("memory-short-help").textContent = t("settingsMemoryShortHelp");
    const query = memoryFilter.value.trim().toLowerCase();
    const matches = (...values: string[]) => !query || values.some((value) => value.toLowerCase().includes(query));
    const notes = memoryView?.notes ?? [];
    const hits = memorySearch?.hits ?? [];
    const allNotes = [...new Map([...notes, ...hits].map((note) => [note.id, note])).values()];
    const long = memorySearch ? hits.filter((hit) => matches(hit.key, hit.subject, hit.why, hit.excerpt, hit.text, hit.projectLabel)).map((hit) => {
      const reason = getLang() === "zh" && hit.why.startsWith("shares terms: ")
        ? t("settingsMemoryTerms", { terms: hit.why.slice("shares terms: ".length) })
        : hit.whole ? t("settingsMemoryExact") : hit.why;
      const meta = [reason, hit.updated.slice(0, 10)].filter(Boolean).join(" · ");
      return memoryEntry(hit.id, hit.subject || hit.key, meta, () => longBody(hit), false);
    }) : notes.filter((note) => matches(note.key, note.subject, note.excerpt, note.text, note.projectLabel)).map((note) => {
      const meta = [note.projectLabel, note.updated.slice(0, 10)].filter(Boolean).join(" · ");
      return memoryEntry(note.id, note.subject || note.key, meta, () => longBody(note), false);
    });
    const short = (memoryView?.short ?? []).filter((entry) => matches(entry.taskId, entry.title, entry.goal, entry.facts, entry.factsExcerpt, entry.progress, entry.told)).map((entry) => {
      const status = entry.updatedAt ? new Date(entry.updatedAt).toLocaleDateString() : "";
      return memoryEntry(entry.taskId, entry.title || (zh ? "会话" : "Conversation"), status, () => shortBody(entry), true);
    });
    const showLong = memoryKind.value !== "short";
    const showShort = memoryKind.value !== "long";
    memoryLongSection.hidden = !showLong;
    memoryShortSection.hidden = !showShort;
    memoryResults.replaceChildren(...long);
    memoryShortResults.replaceChildren(...short);
    if (!long.length && !memorySearch) memoryResults.append(h("li", "hint", t(query ? "settingsMemoryNoFilter" : "settingsMemoryEmptyLong")));
    if (!short.length) memoryShortResults.append(h("li", "hint", t(query ? "settingsMemoryNoFilter" : "settingsMemoryEmptyShort")));
    const filteredLong = allNotes.filter((note) => matches(note.key, note.subject, note.excerpt, note.projectLabel, note.text)).length;
    const filteredShort = (memoryView?.short ?? []).filter((entry) => matches(entry.taskId, entry.title, entry.goal, entry.facts, entry.factsExcerpt, entry.progress, entry.told)).length;
    const shown = (showLong ? filteredLong : 0) + (showShort ? filteredShort : 0);
    const total = allNotes.length + (memoryView?.short.length ?? 0);
    const hidden = total - shown;
    const truncation = memoryView?.truncated ? ` · ${t("settingsMemoryTruncated", { n: 500 })}` : "";
    memoryBrowseNote.textContent = `${t("settingsMemoryFiltered", { shown, total })}${hidden ? ` · ${t("settingsMemoryHidden", { n: hidden })}` : ""}${truncation}`;
  }

  function candidateEntry(candidate: MemoryCandidate): HTMLElement {
    const zh = getLang() === "zh";
    const { write } = candidate;
    const item = h("li", "memory-entry");
    const summary = h("details");
    summary.append(h("summary", "", write.subject || (zh ? "记忆建议" : "Suggested memory")));
    const body = h("div", "memory-entry-body");
    const source = sourceButton(candidate.taskId, write.sourceRef);
    if (source) body.append(source);
    if (write.sourceRef.startsWith("library:") && options.openLibrary) {
      const open = h("button", "small ghost", t("settingsMemoryOpenLibrary")) as HTMLButtonElement;
      open.type = "button";
      open.onclick = () => {
        dialog.close();
        options.openLibrary!(write.sourceRef.slice(8));
      };
      body.append(open);
    }
    if (options.host()?.scope === "notify") {
      body.append(h("pre", "memory-excerpt", write.text));
    } else {
      const controls = h("div", "memory-controls");
      const text = h("textarea");
      text.value = write.text;
      text.rows = 4;
      text.maxLength = 2000;
      text.setAttribute("aria-label", zh ? "记忆内容" : "Memory text");
      const area = h("select");
      area.setAttribute("aria-label", zh ? "记忆领域" : "Memory area");
      area.append(new Option(t("settingsMemoryGeneral"), "general"), new Option(t("settingsMemoryResearch"), "research"), new Option(t("settingsMemoryLife"), "life"));
      area.value = write.area;
      const visibility = h("select");
      visibility.setAttribute("aria-label", zh ? "召回范围" : "Recall scope");
      visibility.append(new Option(t("settingsMemoryProject"), "project"), new Option(t("settingsMemoryGlobal"), "global"));
      visibility.value = write.visibility ?? "project";
      const actions = h("div", "memory-candidate-actions");
      const save = h("button", "small primary", zh ? "存入长期记忆" : "Save to long-term memory");
      const discard = h("button", "small ghost", zh ? "忽略建议" : "Dismiss");
      const message = h("p", "hint");
      message.setAttribute("role", "status");
      const review = async (action: "accept" | "reject") => {
        save.disabled = discard.disabled = true;
        const current = session;
        try {
          const edits = action === "accept" ? { text: text.value, area: area.value, visibility: visibility.value } : {};
          const result = await options.request<MemoryView>(`/v1/memory/inbox/${candidate.id}`, "POST", { action, ...edits });
          if (current !== session) return;
          memoryView = result;
          memorySearch = null;
          memoryIndex = result.index;
          refreshMemoryView();
          memoryMessage.textContent = action === "accept" ? (zh ? "已存入长期记忆。" : "Saved to long-term memory.") : (zh ? "已忽略建议。" : "Suggestion dismissed.");
        } catch (error) {
          message.textContent = settingsError(error);
        } finally {
          save.disabled = discard.disabled = false;
        }
      };
      save.type = discard.type = "button";
      save.onclick = () => void review("accept");
      discard.onclick = () => void review("reject");
      actions.append(save, discard);
      controls.append(text, area, visibility, actions, message);
      body.append(controls);
    }
    summary.append(body);
    item.append(summary);
    return item;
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
    expandedLong.clear();
    expandedShort.clear();
    memoryKind.value = "all";
    memoryFilter.value = "";
    memoryShortResults.replaceChildren();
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
  memoryKind.onchange = memoryFilter.oninput = () => refreshMemoryView();
  element<HTMLButtonElement>("memory-clear-filter").onclick = () => {
    memoryFilter.value = "";
    memorySearch = null;
    memoryMessage.textContent = "";
    refreshMemoryView();
  };
  localize();
  onUiPrefsChange(localize);
}

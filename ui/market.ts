import type { MarketEntry, MarketPack, MarketView, WechatPluginView } from "../src/types";
import { getLang, t } from "./i18n";
import type { PanelDialog } from "./panel";
import { onPluginsChange, pluginOn, setPluginInstalled, type PluginId } from "./plugins";
import { initConnectors } from "./connectors";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type MarketApi = <T>(path: string, body?: unknown) => Promise<T>;

export interface MarketElements {
  marketEl: HTMLElement;
  marketQ: HTMLInputElement;
  marketSearch: HTMLButtonElement;
  marketDisciplines: HTMLElement;
  marketList: HTMLUListElement;
  marketMsg: HTMLElement;
}

export interface MarketState {
  meta: { you: { scope: string }; capabilities?: { market?: boolean; integrations?: boolean } } | null;
  market: MarketView | null;
  marketDiscipline: string | null;
}

export interface MarketDeps {
  els: MarketElements;
  /** Settings is the only modal; the market is one of its pages. */
  panel: PanelDialog;
  /** Registers page cleanup for when Settings closes. */
  onClose: (hook: () => void) => void;
  state: MarketState;
  h: MakeElement;
  api: MarketApi;
  put: <T>(path: string, body: unknown) => Promise<T>;
  clock: (time: number) => string;
  safeHttpUrl: (raw: string) => string | null;
  setPanelError: (el: HTMLElement, err: unknown) => void;
  preview: () => void;
  refreshTeam: () => void;
  openWechat?: () => void;
  openMail?: () => void;
  openLibrary?: () => void;
  /** The alarms page lives here, but its own module owns what it shows. */
  onAlarmsPage?: () => void;
}

/** What the Settings nav needs from the market. */
export interface MarketUi {
  /** The plugin list, which is what opening the market page shows. */
  showList(): void;
  /** Opens a plugin page inside the market; false when this plugin has no page of its own. */
  openPage(id: string): boolean;
  /** The WeChat page in Settings is rendered from the market's WeChat state. */
  refreshWechat(): void;
}

const MAIL_PROVIDER_NAMES: Record<string, string> = {
  qq: "QQ 邮箱",
  "qq-oauth": "Agent Mail（扫码）",
  gmail: "Gmail",
  net163: "163 邮箱",
  net126: "126 邮箱",
  outlook: "Outlook",
  custom: "IMAP",
};

export function initMarket(deps: MarketDeps): MarketUi {
  const { els, panel, state, h, api, put, clock, safeHttpUrl, setPanelError, preview, refreshTeam, openWechat, openMail, openLibrary, onAlarmsPage } = deps;
  const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const tabs = [...els.marketEl.querySelectorAll<HTMLButtonElement>("#market-tabs button")];
  const listView = element("market-list-view");
  const subView = element("market-sub");
  const subTitle = element("market-sub-title");
  const subBack = element<HTMLButtonElement>("market-sub-back");
  const wechatPage = element("settings-wechat");
  /**
   * Every page a plugin opens here.
   *
   * A plugin that is not a default plugin has no Settings tab, so this is the only place its page
   * can live. The "plugin" field names the plugin the page belongs to, and the page exists only
   * while that plugin is installed, exactly like a plugin's own Settings tab.
   */
  const connectors = initConnectors({
    h,
    api,
    put,
    onInstalled: (id, installed) => setPluginInstalled(id, installed),
  });
  const pages: Record<string, { title: () => string; plugin: PluginId; node: () => HTMLElement; show: () => void }> = {
    telegram: { title: () => t("telegramPluginTitle"), plugin: "telegram", node: () => element("market-page-telegram"), show: () => void connectors.renderTelegram() },
    feishu: { title: () => t("feishuPluginTitle"), plugin: "feishu", node: () => element("market-page-feishu"), show: () => void connectors.renderFeishu() },
    x: { title: () => t("xPluginTitle"), plugin: "x", node: () => element("market-page-x"), show: () => void connectors.renderX() },
    alarms: { title: () => t("alarms"), plugin: "alarms", node: () => element("market-page-alarms"), show: () => onAlarmsPage?.() },
  };
  let activeTab = 0;
  const listVisible = (): boolean => !listView.hidden;
  const wechatVisible = (): boolean => !wechatPage.hidden;
  const pluginPanel = element("market-plugins");
  const pluginCard = element("wechat-plugin");
  const pluginStatus = element("wechat-plugin-state");
  const pluginChannels = element("wechat-channels");
  const pluginOpen = element<HTMLButtonElement>("wechat-plugin-open");
  const wechatState = element("wechat-state");
  const wechatDesc = element("wechat-desc");
  const pluginAction = element<HTMLButtonElement>("wechat-plugin-action");
  const pluginMessage = element("market-plugins-msg");
  const binding = element<HTMLDetailsElement>("wecom-kf-binding");
  const bindingStatus = element("wecom-kf-status");
  const pair = element<HTMLButtonElement>("wecom-kf-pair");
  const qr = element<HTMLImageElement>("wecom-kf-qr");
  const alarmCard = element("alarms-plugin");
  const alarmState = element("alarms-plugin-state");
  const alarmStats = element("alarms-plugin-stats");
  const alarmAction = element<HTMLButtonElement>("alarms-plugin-action");
  const alarmOpen = element<HTMLButtonElement>("alarms-plugin-open");
  const alarmMessage = element("alarms-plugin-msg");
  let alarmPlugin: { installed: boolean; count: number; armed: number } | null = null;
  const mailCard = element("mail-plugin");
  const mailState = element("mail-plugin-state");
  const mailStats = element("mail-plugin-stats");
  const mailAction = element<HTMLButtonElement>("mail-plugin-action");
  const mailOpen = element<HTMLButtonElement>("mail-plugin-open");
  const mailMessage = element("mail-plugin-msg");
  let mailPlugin: { installed: boolean; accounts: { id: string; provider: string }[] } | null = null;

  function renderAlarmPlugin(view: { installed: boolean; count: number; armed: number }): void {
    alarmPlugin = view;
    setPluginInstalled("alarms", view.installed);
    alarmCard.hidden = false;
    alarmState.textContent = t(view.installed ? "alarmPluginInstalled" : "alarmPluginRemoved");
    alarmState.className = `market-badge ${view.installed ? "ok" : "quiet"}`;
    alarmStats.replaceChildren(...[
      [t("alarmStatCount"), String(view.count)],
      [t("alarmStatArmed"), String(view.armed)],
    ].map(([label, value]) => {
      const li = h("li");
      li.append(h("span", "", label), h("span", "hint", value));
      return li;
    }));
    const full = state.meta?.you.scope === "full";
    alarmOpen.hidden = !view.installed || !full;
    alarmOpen.textContent = t("alarmPluginOpen");
    alarmAction.hidden = !full;
    alarmAction.textContent = t(view.installed ? "alarmPluginUninstall" : "alarmPluginInstall");
    alarmAction.className = view.installed ? "small ghost danger" : "small primary";
  }

  async function refreshAlarmPlugin(): Promise<void> {
    if (!state.meta?.capabilities?.integrations) {
      alarmCard.hidden = true;
      return;
    }
    try {
      const view = await api<{ installed: boolean; count: number; armed: number }>("/v1/market/alarms");
      if (listVisible()) renderAlarmPlugin(view);
    } catch (error) {
      if (listVisible()) setPanelError(alarmMessage, error);
    }
  }

  alarmAction.onclick = async () => {
    if (!alarmPlugin || state.meta?.you.scope !== "full") return;
    const installed = !alarmPlugin.installed;
    if (!installed && !window.confirm(t("alarmPluginConfirm"))) return;
    alarmAction.disabled = true;
    try {
      const next = await put<{ installed: boolean; count: number; armed: number }>("/v1/market/alarms", { installed });
      setPluginInstalled("alarms", next.installed);
      renderAlarmPlugin(next);
      alarmMessage.textContent = t(installed ? "alarmPluginInstalledMsg" : "alarmPluginRemovedMsg");
    } catch (error) {
      setPanelError(alarmMessage, error);
    } finally {
      alarmAction.disabled = false;
    }
  };
  alarmOpen.onclick = () => void openPage("alarms");

  function renderMailPlugin(view: { installed: boolean; accounts: { id: string; provider: string }[] }): void {
    mailPlugin = view;
    setPluginInstalled("mail", view.installed);
    mailCard.hidden = false;
    mailState.textContent = t(view.installed ? "mailPluginInstalled" : "mailPluginRemoved");
    mailState.className = `market-badge ${view.installed ? "ok" : "quiet"}`;
    const providers = [...new Set(view.accounts.map((account) => MAIL_PROVIDER_NAMES[account.provider] ?? account.provider))];
    mailStats.replaceChildren(...[
      [t("mailStatAccounts"), String(view.accounts.length)],
      [t("mailStatProviders"), providers.length ? providers.join(", ") : t("mailStatNone")],
    ].map(([label, value]) => {
      const li = h("li");
      li.append(h("span", "", label), h("span", "hint", value));
      return li;
    }));
    const full = state.meta?.you.scope === "full";
    mailOpen.hidden = !view.installed || !full;
    mailOpen.textContent = t("mailPluginOpen");
    mailAction.hidden = !full;
    mailAction.textContent = t(view.installed ? "mailPluginUninstall" : "mailPluginInstall");
    mailAction.className = view.installed ? "small ghost danger" : "small primary";
  }

  async function refreshMailPlugin(): Promise<void> {
    if (!state.meta?.capabilities?.integrations) {
      mailCard.hidden = true;
      return;
    }
    try {
      const view = await api<{ installed: boolean; accounts: { id: string; provider: string }[] }>("/v1/mail");
      if (listVisible()) renderMailPlugin(view);
    } catch (error) {
      if (listVisible()) setPanelError(mailMessage, error);
    }
  }

  mailAction.onclick = async () => {
    if (!mailPlugin || state.meta?.you.scope !== "full") return;
    const installed = !mailPlugin.installed;
    if (!installed && !window.confirm(t("mailPluginConfirm"))) return;
    mailAction.disabled = true;
    try {
      const next = await api<{ installed: boolean; accounts: { id: string; provider: string }[] }>("/v1/mail", { type: "install", installed });
      setPluginInstalled("mail", next.installed);
      renderMailPlugin(next);
      mailMessage.textContent = t(installed ? "mailPluginInstalledMsg" : "mailPluginRemovedMsg");
    } catch (error) {
      setPanelError(mailMessage, error);
    } finally {
      mailAction.disabled = false;
    }
  };
  mailOpen.onclick = () => openMail?.();

  const libCard = element("libimport-plugin");
  const libState = element("libimport-plugin-state");
  const libMeta = element("libimport-plugin-meta");
  const libAction = element<HTMLButtonElement>("libimport-plugin-action");
  const libOpen = element<HTMLButtonElement>("libimport-plugin-open");
  const libMessage = element("libimport-plugin-msg");
  let libPlugin: { installed: boolean } | null = null;

  function renderLibPlugin(view: { installed: boolean }): void {
    libPlugin = view;
    setPluginInstalled("libraryImport", view.installed);
    libCard.hidden = false;
    libState.textContent = t(view.installed ? "libPluginInstalled" : "libPluginRemoved");
    libState.className = `market-badge ${view.installed ? "ok" : "quiet"}`;
    libMeta.textContent = t("libPluginFormats");
    const full = state.meta?.you.scope === "full";
    libOpen.hidden = !view.installed || !full;
    libOpen.textContent = t("libPluginOpen");
    libAction.hidden = !full;
    libAction.textContent = t(view.installed ? "libPluginUninstall" : "libPluginInstall");
    libAction.className = view.installed ? "small ghost danger" : "small primary";
  }

  async function refreshLibPlugin(): Promise<void> {
    if (!state.meta?.capabilities?.integrations) {
      libCard.hidden = true;
      return;
    }
    try {
      const view = await api<{ installed: boolean }>("/v1/market/library-import");
      if (listVisible()) renderLibPlugin(view);
    } catch (error) {
      if (listVisible()) setPanelError(libMessage, error);
    }
  }

  libAction.onclick = async () => {
    if (!libPlugin || state.meta?.you.scope !== "full") return;
    const installed = !libPlugin.installed;
    libAction.disabled = true;
    try {
      const next = await put<{ installed: boolean }>("/v1/market/library-import", { installed });
      setPluginInstalled("libraryImport", next.installed);
      renderLibPlugin(next);
      libMessage.textContent = t(installed ? "libPluginInstalledMsg" : "libPluginRemovedMsg");
    } catch (error) {
      setPanelError(libMessage, error);
    } finally {
      libAction.disabled = false;
    }
  };
  libOpen.onclick = () => openLibrary?.();

  /* ── connection plugins ───────────────────────────────────────────────── */

  type ConnectorKey = "telegram" | "feishu" | "x";

  interface ConnectorCard {
    key: ConnectorKey;
    path: string;
    title: () => string;
    state: HTMLElement;
    stats: HTMLElement;
    open: HTMLButtonElement;
    action: HTMLButtonElement;
    message: HTMLElement;
    installed: boolean;
    /** Two short lines per connector; the shapes differ, which is the only per-card difference. */
    lines: (view: Record<string, any>) => [string, string][];
  }

  const cards: ConnectorCard[] = (["telegram", "feishu", "x"] as const).map((key) => {
    const id = `${key}-plugin`;
    const lines: Record<ConnectorKey, (view: Record<string, any>) => [string, string][]> = {
      telegram: (view) => [
        [t("telegramStatBot"), view.bot?.username ? `@${view.bot.username}` : t("connectorNone")],
        [t("telegramStatChats"), String(view.chats?.length ?? 0)],
      ],
      feishu: (view) => [
        [t("feishuStatBot"), view.bot?.name ?? t("connectorNone")],
        [t("feishuStatUsers"), String(view.users?.length ?? 0)],
      ],
      x: (view) => [
        [t("xStatAccount"), view.user ? `@${view.user.username}` : t("connectorNone")],
        [t("xStatPosting"), t(view.connected ? "connectorConnected" : "connectorNotConnected")],
      ],
    };
    return {
      key,
      path: `/v1/market/${key}`,
      title: () => t(`${key}PluginTitle`),
      state: element(`${id}-state`),
      stats: element(`${id}-stats`),
      open: element<HTMLButtonElement>(`${id}-open`),
      action: element<HTMLButtonElement>(`${id}-action`),
      message: element(`${id}-msg`),
      installed: false,
      lines: lines[key],
    };
  });

  function renderConnectorCard(card: ConnectorCard, view: Record<string, any>): void {
    card.installed = view.installed === true;
    setPluginInstalled(card.key, card.installed);
    const host = element(`${card.key}-plugin`);
    host.hidden = false;
    card.state.textContent = t(card.installed ? "connectorInstalled" : "connectorRemoved");
    card.state.className = `market-badge ${card.installed ? "ok" : "quiet"}`;
    const summary = element(`${card.key}-plugin-desc`);
    summary.textContent = t(`${card.key}PluginDesc`);
    card.stats.replaceChildren(
      ...card.lines(view).map(([label, value]) => {
        const li = h("li");
        li.append(h("span", "", label), h("span", "hint", value));
        return li;
      }),
    );
    const full = state.meta?.you.scope === "full";
    card.open.hidden = !card.installed || !full;
    card.open.textContent = t(`${card.key}PluginOpen`);
    card.action.hidden = !full;
    card.action.textContent = t(card.installed ? "connectorUninstall" : "connectorInstall");
    card.action.className = card.installed ? "small ghost danger" : "small primary";
  }

  async function refreshConnectorCards(): Promise<void> {
    if (!state.meta?.capabilities?.integrations) {
      for (const card of cards) element(`${card.key}-plugin`).hidden = true;
      return;
    }
    await Promise.allSettled(cards.map(async (card) => {
      try {
        const view = await api<Record<string, any>>(card.path);
        if (listVisible()) renderConnectorCard(card, view);
      } catch (error) {
        if (listVisible()) setPanelError(card.message, error);
      }
    }));
  }

  for (const card of cards) {
    card.open.onclick = () => {
      if (!openPage(card.key)) setPanelError(card.message, new Error(t(`${card.key}PluginTitle`)));
    };
    card.action.onclick = async () => {
      if (state.meta?.you.scope !== "full") return;
      const installed = !card.installed;
      if (!installed && !window.confirm(t("connectorUninstallConfirm", { name: card.title() }))) return;
      card.action.disabled = true;
      card.message.textContent = "";
      try {
        const view = await put<Record<string, any>>(card.path, { installed });
        renderConnectorCard(card, view);
        card.message.textContent = t(installed ? "connectorInstalledMsg" : "connectorRemovedMsg", { name: card.title() });
        // The open page belongs to this plugin: installing it is what makes the page exist.
        if (!installed) showList();
      } catch (error) {
        setPanelError(card.message, error);
      } finally {
        card.action.disabled = false;
      }
    };
  }

  const pluginPath = "/v1/market/wechat-connection";
  const pairPath = "/v1/wecom-kf/pair";
  let plugin: WechatPluginView | null = null;
  let pairWatch: ReturnType<typeof setTimeout> | undefined;
  let pairSession = 0;

  function resetPairing(): void {
    ++pairSession;
    clearTimeout(pairWatch);
    qr.hidden = true;
    qr.removeAttribute("src");
  }

  async function refreshPairing(session: number, offerExpiresAt?: number): Promise<void> {
    try {
      const info = await api<{ enabled: boolean; bound: boolean; expiresAt: number | null }>(pairPath);
      if (session !== pairSession || !wechatVisible()) return;
      binding.hidden = !info.enabled;
      if (info.enabled && offerExpiresAt && info.expiresAt === offerExpiresAt) {
        pairWatch = setTimeout(() => void refreshPairing(session, offerExpiresAt), 3_000);
        return;
      }
      clearTimeout(pairWatch);
      qr.hidden = true;
      qr.removeAttribute("src");
      bindingStatus.textContent = t(info.bound ? "wechatPaired" : "wechatUnpaired");
    } catch (error) {
      if (session === pairSession) setPanelError(binding.hidden ? pluginMessage : bindingStatus, error);
    }
  }

  function renderPlugin(view: WechatPluginView): void {
    plugin = view;
    // The WeChat page is a Settings tab of its own, so its state has to reach the nav at once rather
    // than waiting for the next /v1/meta poll; without this the tab lingered after an uninstall.
    setPluginInstalled("wechat", view.installed);
    pluginCard.hidden = false;
    const badge = t(view.installed ? "wechatPluginInstalled" : "wechatPluginRemoved");
    for (const node of [pluginStatus, wechatState]) {
      node.textContent = badge;
      node.className = `market-badge ${view.installed ? "ok" : "quiet"}`;
    }
    wechatDesc.textContent = t("wechatPluginDescription");
    pluginChannels.hidden = !view.installed;
    pluginChannels.replaceChildren(...([
      ["wechatOfficial", view.officialAccount],
      ["wechatCustomer", view.customerService],
      ["wechatPersonal", view.personalWeChat],
    ] as const).map(([label, configured]) => {
      const row = h("li");
      row.append(h("span", "", t(label)), h("span", "hint", t(configured ? "wechatPluginConfigured" : "wechatPluginUnconfigured")));
      return row;
    }));
    const full = state.meta?.you.scope === "full";
    pluginAction.hidden = !full;
    pluginAction.textContent = t(view.installed ? "wechatPluginUninstall" : "wechatPluginInstall");
    pluginAction.className = view.installed ? "small ghost danger" : "small primary";
    pluginOpen.hidden = !view.installed || !full;
    pluginOpen.textContent = t("wechatPluginOpen");
    binding.hidden = true;
    binding.open = false;
    bindingStatus.textContent = "";
    resetPairing();
    if (view.installed && view.customerService && full && (listVisible() || wechatVisible())) void refreshPairing(pairSession);
  }

  async function refreshPlugin(): Promise<void> {
    pluginMessage.textContent = "";
    if (!state.meta?.capabilities?.integrations) {
      pluginCard.hidden = true;
      pluginMessage.textContent = t("marketPluginsUnsupported");
      return;
    }
    if (pluginAction.disabled) return;
    pluginCard.hidden = true;
    const session = pairSession;
    try {
      const view = await api<WechatPluginView>(pluginPath);
      if (session === pairSession && (listVisible() || wechatVisible())) renderPlugin(view);
    } catch (error) {
      if (session === pairSession) setPanelError(pluginMessage, error);
    }
  }

  pluginOpen.onclick = () => openWechat?.();
  pluginAction.onclick = async () => {
    if (!plugin || state.meta?.you.scope !== "full") return;
    const installed = !plugin.installed;
    if (!installed && !window.confirm(t("wechatPluginConfirm"))) return;
    pluginAction.disabled = true;
    pair.disabled = true;
    pluginMessage.textContent = "";
    try {
      renderPlugin(await put<WechatPluginView>(pluginPath, { installed }));
    } catch (error) {
      setPanelError(pluginMessage, error);
    } finally {
      pluginAction.disabled = false;
      pair.disabled = false;
    }
  };
  pair.onclick = async () => {
    if (!plugin?.installed || state.meta?.you.scope !== "full") return;
    resetPairing();
    const session = pairSession;
    pair.disabled = true;
    pluginAction.disabled = true;
    try {
      const offer = await api<{ qrDataUrl: string; expiresAt: number }>(pairPath, {});
      if (!wechatVisible() || session !== pairSession) return;
      qr.src = offer.qrDataUrl;
      qr.hidden = false;
      bindingStatus.textContent = t("wechatPairScan", { time: clock(offer.expiresAt) });
      await refreshPairing(session, offer.expiresAt);
    } catch (error) {
      if (session === pairSession) setPanelError(bindingStatus, error);
    } finally {
      pair.disabled = false;
      pluginAction.disabled = false;
      if (session !== pairSession && (listVisible() || wechatVisible())) void refreshPlugin();
    }
  };

  function showTab(tab: HTMLButtonElement): void {
    resetPairing();
    activeTab = Math.max(0, tabs.indexOf(tab));
    for (const button of tabs) {
      button.setAttribute("aria-pressed", String(button === tab));
      element(button.getAttribute("aria-controls")!).hidden = button !== tab;
    }
    if (pluginPanel.hidden) void refreshMarket();
    else {
      void refreshPlugin();
      void refreshAlarmPlugin();
      void refreshMailPlugin();
      void refreshLibPlugin();
      void refreshConnectorCards();
    }
  }

  /** The plugin list is what the Settings nav opens; a plugin's own page is one level deeper. */
  function showList(): void {
    els.marketMsg.textContent = "";
    tabs[1]!.hidden = !state.meta?.capabilities?.market;
    subView.hidden = true;
    listView.hidden = false;
    for (const page of Object.values(pages)) page.node().hidden = true;
    const remembered = tabs[activeTab];
    showTab(remembered && !remembered.hidden ? remembered : tabs[0]!);
  }

  function openPage(id: string): boolean {
    const page = pages[id];
    // An uninstalled plugin has no page: the market lists it, it does not open it.
    if (!page || !pluginOn(page.plugin)) return false;
    listView.hidden = true;
    subView.hidden = false;
    for (const [key, other] of Object.entries(pages)) other.node().hidden = key !== id;
    subTitle.textContent = page.title();
    page.show();
    return true;
  }

  /** A page cannot outlive its plugin: uninstalling it while open returns to the list. */
  onPluginsChange(() => {
    for (const page of Object.values(pages)) {
      if (!page.node().hidden && !pluginOn(page.plugin)) {
        showList();
        return;
      }
    }
  });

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
    const all = h("button", `tag${state.marketDiscipline ? "" : " on"}`, `${t("all")} · ${view.disciplines.reduce((n, d) => n + d.count, 0)}`);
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
    else els.marketList.replaceChildren(h("li", "market-empty", getLang() === "zh" ? "没有匹配的领域能力。" : "No domain packs match this search."));
    if (view.problems.length) {
      for (const p of view.problems) els.marketList.append(h("li", "market-problem", `${p.source}: ${p.problem}`));
    }

    const scope = state.meta?.you.scope ?? "notify";
    els.marketMsg.textContent = getLang() === "zh"
      ? `已安装 ${view.installed} · 已启用 ${view.enabled} · 显示 ${view.packs.length}${scope === "notify" ? " · 只读" : ""}`
      : `${view.installed} installed · ${view.enabled} enabled · ${view.packs.length} shown${scope === "notify" ? " · read-only" : ""}`;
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

  for (const tab of tabs) tab.onclick = () => showTab(tab);
  subBack.onclick = () => showList();
  deps.onClose(resetPairing);
  els.marketSearch.onclick = () => void refreshMarket();
  els.marketQ.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void refreshMarket();
    }
  };

  return { showList, openPage, refreshWechat: () => void refreshPlugin() };
}

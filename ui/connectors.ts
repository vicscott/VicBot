import { t } from "./i18n";
import { scanPanel, type ScanOffer, type ScanPanel } from "./scan-panel";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type ConnectorApi = <T>(path: string, body?: unknown) => Promise<T>;
type ConnectorPut = <T>(path: string, body: unknown) => Promise<T>;

/**
 * The pages for the three connection plugins.
 *
 * Each page is the whole of its connector's setup and day-to-day use: what is missing, one form to
 * save a credential, one scan panel to authorize, and the list of what is connected. They are pages
 * inside the market rather than Settings tabs because a connection plugin is not a default plugin —
 * the market is the only place it is installed, so it is also the only place it is configured.
 */

export interface ConnectorDeps {
  h: MakeElement;
  api: ConnectorApi;
  put: ConnectorPut;
  onInstalled: (id: "telegram" | "feishu" | "x", installed: boolean) => void;
}

interface TelegramView {
  installed: boolean;
  configured: boolean;
  bot: { username: string; name: string } | null;
  chats: { id: string; private: boolean }[];
  problem: string | null;
}

type Reach = "public" | "private" | "loopback";

interface PublicAddress {
  publicUrl: string;
  reach: Reach;
  pinnedByEnv: boolean;
}

interface FeishuView extends PublicAddress {
  installed: boolean;
  configured: boolean;
  bot: { name: string; openId: string } | null;
  users: { openId: string; name: string; boundAt: number }[];
  webhookUrl: string;
  redirectUrl: string;
  verification: "token" | "encrypted" | null;
  problem: string | null;
}

interface XView extends PublicAddress {
  installed: boolean;
  configured: boolean;
  connected: boolean;
  user: { id: string; username: string; name: string } | null;
  callbackUrl: string;
  scopes: string[];
  problem: string | null;
}

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** A read-only value the person may need to paste into a provider's console. */
function copyRow(h: MakeElement, label: string, value: string): HTMLElement {
  const row = h("div", "connector-copy");
  row.append(h("span", "hint", label), h("code", "", value));
  return row;
}

function statusBadge(h: MakeElement, ok: boolean, text: string): HTMLElement {
  return h("span", `market-badge ${ok ? "ok" : "quiet"}`, text);
}

/** Where the credential this page needs is created, opened in a new tab. */
function consoleLink(h: MakeElement, href: string, text: string): HTMLElement {
  const link = h("a", "hint connector-link", text) as HTMLAnchorElement;
  link.href = href;
  link.target = "_blank";
  link.rel = "noreferrer noopener";
  return link;
}

/**
 * The daemon says what is missing in English, because a CLI and a log line read the same string.
 * The states it can be in are a fixed, small set, so the page translates those and falls back to the
 * daemon's own wording for anything else — a network failure, a rejected token — rather than hiding
 * the detail behind a generic sentence.
 */
const PROBLEM_KEYS: Record<string, string> = {
  "Feishu will not be accepted until a verification token or encrypt key is saved.": "problemFeishuVerification",
  "Set an OAuth 2.0 client id, then connect the account by scanning.": "problemXClient",
  "Approved client, no account connected yet.": "problemXNoAccount",
  "Add a bot token from @BotFather to start the bridge.": "problemTelegramToken",
  "The bridge needs at least one private chat; scan the QR to connect yours.": "problemTelegramChat",
};

function problemText(problem: string): string {
  const key = PROBLEM_KEYS[problem];
  return key ? t(key) : problem;
}

/**
 * The address the provider calls back on.
 *
 * Both Feishu and X print a URL the person pastes into the provider's console, and both of those are
 * dialled *from outside*. A loopback address there is not a placeholder that might work: it is a URL
 * no server can reach, so the console rejects it or the callback simply never arrives. Rather than
 * print it and let the person discover that, the page asks for the real address once and both
 * connectors read it back.
 */
/** The same rule the daemon enforces, checked here so the person reads it in their own language. */
function looksLoopback(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return ["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(host) || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

function publicAddressForm(
  h: MakeElement,
  view: PublicAddress,
  save: (url: string) => Promise<unknown>,
  onSaved: () => Promise<void>,
  opts: { requireHttps?: boolean } = {},
): HTMLElement {
  const section = h("section", "settings-section connector-address");
  section.append(h("h4", "", t("publicUrlLabel")));
  // Its own class: reusing the connector form's grid put the submit on a second row, because that
  // grid sends every button there on purpose.
  const form = h("form", "settings-form connector-address-form") as HTMLFormElement;
  const wrap = h("label");
  wrap.append(h("span", "", t("publicUrlInput")));
  const input = h("input") as HTMLInputElement;
  input.type = "url";
  input.inputMode = "url";
  input.autocomplete = "off";
  input.placeholder = t("publicUrlPlaceholder");
  input.value = view.reach === "loopback" ? "" : view.publicUrl;
  input.disabled = view.pinnedByEnv;
  wrap.append(input);
  const submit = h("button", "primary small", t("publicUrlSave")) as HTMLButtonElement;
  submit.type = "submit";
  submit.disabled = view.pinnedByEnv;
  form.append(wrap, submit);
  const msg = h("p", "hint", "");
  // An empty paragraph still costs a row of the panel's gap, and this one is empty almost always.
  msg.hidden = true;
  const say = (text: string): void => {
    msg.textContent = text;
    msg.hidden = !text;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const typed = input.value.trim();
    if (looksLoopback(typed)) {
      say(t("publicUrlLoopbackError"));
      return;
    }
    if (opts.requireHttps && /^http:\/\//i.test(typed)) {
      say(t("publicUrlNeedsHttps"));
      return;
    }
    submit.disabled = true;
    say(t("publicUrlSaving"));
    try {
      await save(typed);
      await onSaved();
    } catch (error) {
      say((error as Error).message);
    } finally {
      submit.disabled = false;
    }
  };
  section.append(form, msg);
  // The hint names the address actually in use: the input is empty whenever it falls back to loopback,
  // so a sentence about "127.0.0.1" beside an empty field reads like a stale error.
  const url = view.publicUrl;
  if (view.pinnedByEnv) section.append(h("p", "hint", t("publicUrlPinned")));
  else if (view.reach === "loopback") section.append(h("p", "hint warn", t("publicUrlLoopback", { url })));
  else if (view.reach === "private") section.append(h("p", "hint warn", t("publicUrlPrivate", { url })));
  // A shared address can be plain http for Feishu but not for X, which refuses such a redirect URI.
  else if (opts.requireHttps && /^http:\/\//i.test(url)) section.append(h("p", "hint warn", t("publicUrlNeedsHttps")));
  return section;
}

export function initConnectors(deps: ConnectorDeps): {
  renderTelegram(): Promise<void>;
  renderFeishu(): Promise<void>;
  renderX(): Promise<void>;
  dispose(): void;
} {
  const { h, api, put, onInstalled } = deps;
  const panels: ScanPanel[] = [];

  const track = (panel: ScanPanel): ScanPanel => {
    panels.push(panel);
    return panel;
  };

  /* ── Telegram ─────────────────────────────────────────────────────────── */

  async function renderTelegram(): Promise<void> {
    const host = element("market-page-telegram");
    let view: TelegramView;
    try {
      view = await api<TelegramView>("/v1/market/telegram");
    } catch (error) {
      host.replaceChildren(h("p", "hint", (error as Error).message));
      return;
    }
    onInstalled("telegram", view.installed);
    const nodes: HTMLElement[] = [];
    const head = h("div", "connector-head");
    head.append(statusBadge(h, view.configured, t(view.configured ? "connectorConfigured" : "connectorNotConfigured")));
    nodes.push(head);
    nodes.push(h("p", "hint", t("telegramPageIntro")));
    if (!view.installed) {
      nodes.push(h("p", "hint warn", t("connectorInstallFirst")));
      host.replaceChildren(...nodes);
      return;
    }
    if (view.problem) nodes.push(h("p", "hint warn", problemText(view.problem)));

    if (!view.configured) {
      const form = h("form", "settings-form connector-form") as HTMLFormElement;
      const label = h("label");
      label.append(h("span", "", t("telegramTokenLabel")));
      const input = h("input") as HTMLInputElement;
      input.type = "password";
      input.placeholder = "123456789:AAH...";
      input.autocomplete = "off";
      label.append(input);
      const save = h("button", "primary small", t("connectorSave")) as HTMLButtonElement;
      save.type = "submit";
      form.append(label, save);
      const msg = h("p", "hint", "");
      form.onsubmit = async (event) => {
        event.preventDefault();
        save.disabled = true;
        msg.textContent = t("connectorSaving");
        try {
          await api("/v1/market/telegram", { type: "token", token: input.value.trim() });
          input.value = "";
          await renderTelegram();
        } catch (error) {
          msg.textContent = (error as Error).message;
        } finally {
          save.disabled = false;
        }
      };
      nodes.push(form, h("p", "hint", t("telegramBotFather")), msg);
    } else {
      const scan = track(scanPanel({
        h,
        label: t("telegramScan"),
        hint: t("telegramScanHint"),
        begin: () => api<ScanOffer>("/v1/market/telegram", { type: "scan-start" }),
        status: (id) => api<{ state: "pending" | "done" | "error" | "expired"; detail?: string | null }>("/v1/market/telegram", { type: "scan-status", id }),
        cancel: (id) => api("/v1/market/telegram", { type: "scan-cancel", id }),
        onDone: () => renderTelegram(),
      }));
      nodes.push(scan.node);
    }

    const chats = h("section", "settings-section");
    chats.append(h("h4", "", t("telegramChats")));
    const list = h("ul", "settings-list");
    if (!view.chats.length) list.append(h("li", "hint", t("telegramNoChats")));
    for (const chat of view.chats) {
      const li = h("li");
      const main = h("span", "connector-main");
      main.append(h("b", "", chat.id));
      main.append(h("span", "hint", chat.private ? t("telegramPrivateChat") : t("telegramGroupChat")));
      const remove = h("button", "ghost small danger", t("connectorRemove")) as HTMLButtonElement;
      remove.type = "button";
      remove.onclick = async () => {
        if (!confirm(t("telegramRemoveConfirm", { id: chat.id }))) return;
        await api("/v1/market/telegram", { type: "chat-remove", chat: chat.id }).catch(() => {});
        await renderTelegram();
      };
      li.append(main, remove);
      list.append(li);
    }
    chats.append(list);
    nodes.push(chats);
    host.replaceChildren(...nodes);
  }

  /* ── Feishu ───────────────────────────────────────────────────────────── */

  async function renderFeishu(): Promise<void> {
    const host = element("market-page-feishu");
    let view: FeishuView;
    try {
      view = await api<FeishuView>("/v1/market/feishu");
    } catch (error) {
      host.replaceChildren(h("p", "hint", (error as Error).message));
      return;
    }
    onInstalled("feishu", view.installed);
    const nodes: HTMLElement[] = [];
    const head = h("div", "connector-head");
    head.append(statusBadge(h, view.configured, t(view.configured ? "connectorConfigured" : "connectorNotConfigured")));
    nodes.push(head);
    nodes.push(h("p", "hint", t("feishuPageIntro")));
    if (!view.installed) {
      nodes.push(h("p", "hint warn", t("connectorInstallFirst")));
      host.replaceChildren(...nodes);
      return;
    }
    if (view.problem) nodes.push(h("p", "hint warn", problemText(view.problem)));
    nodes.push(consoleLink(h, "https://open.feishu.cn/app", t("feishuCreateApp")));
    if (view.bot) nodes.push(h("p", "hint", t("feishuBot", { name: view.bot.name })));

    const form = h("form", "settings-form connector-form") as HTMLFormElement;
    const fields: [string, string, boolean][] = [
      ["appId", "feishuAppId", false],
      ["appSecret", "feishuAppSecret", true],
      ["verificationToken", "feishuVerifyToken", true],
      ["encryptKey", "feishuEncryptKey", true],
    ];
    const inputs = new Map<string, HTMLInputElement>();
    for (const [name, label, secret] of fields) {
      const wrap = h("label");
      wrap.append(h("span", "", t(label)));
      const input = h("input") as HTMLInputElement;
      if (secret) input.type = "password";
      input.autocomplete = "off";
      input.placeholder = name === "appId" ? "cli_a1b2c3d4e5f6g7h8" : "";
      wrap.append(input);
      inputs.set(name, input);
      form.append(wrap);
    }
    const save = h("button", "primary small", t("feishuSaveApp")) as HTMLButtonElement;
    save.type = "submit";
    form.append(save);
    const msg = h("p", "hint", "");
    form.onsubmit = async (event) => {
      event.preventDefault();
      save.disabled = true;
      msg.textContent = t("connectorSaving");
      try {
        const body: Record<string, string> = { type: "save-app", appId: inputs.get("appId")!.value.trim(), appSecret: inputs.get("appSecret")!.value };
        for (const key of ["verificationToken", "encryptKey"]) {
          const value = inputs.get(key)!.value.trim();
          if (value) body[key] = value;
        }
        await api("/v1/market/feishu", body);
        await renderFeishu();
      } catch (error) {
        msg.textContent = (error as Error).message;
      } finally {
        save.disabled = false;
      }
    };
    nodes.push(form, msg);
    nodes.push(publicAddressForm(h, view, (url) => api("/v1/market/feishu", { type: "public-url", url }), renderFeishu));
    nodes.push(copyRow(h, t("feishuWebhook"), view.webhookUrl));
    nodes.push(copyRow(h, t("feishuRedirect"), view.redirectUrl));
    nodes.push(h("p", "hint", t("feishuSetupHint")));

    // The scan is always shown. Hiding it until credentials exist made the page look like Feishu has
    // no scan at all, when the truth is that a Feishu bot *is* an app: the scan binds a person to the
    // app, so the app has to exist first. Saying that beats showing nothing.
    const scan = track(scanPanel({
      h,
      label: t("feishuScan"),
      hint: t("feishuScanHint"),
      disabledHint: view.configured ? undefined : t("feishuNeedsApp"),
      begin: () => api<ScanOffer>("/v1/market/feishu", { type: "scan-start" }),
      status: (id) => api<{ state: "pending" | "done" | "error" | "expired"; detail?: string | null }>("/v1/market/feishu", { type: "scan-status", id }),
      cancel: (id) => api("/v1/market/feishu", { type: "scan-cancel", id }),
      onDone: () => renderFeishu(),
    }));
    nodes.push(scan.node);

    const users = h("section", "settings-section");
    users.append(h("h4", "", t("feishuUsers")));
    const list = h("ul", "settings-list");
    if (!view.users.length) list.append(h("li", "hint", t("feishuNoUsers")));
    for (const user of view.users) {
      const li = h("li");
      const main = h("span", "connector-main");
      main.append(h("b", "", user.name));
      main.append(h("span", "hint", user.openId));
      const remove = h("button", "ghost small danger", t("feishuUnbind")) as HTMLButtonElement;
      remove.type = "button";
      remove.onclick = async () => {
        await api("/v1/market/feishu", { type: "unbind", openId: user.openId }).catch(() => {});
        await renderFeishu();
      };
      li.append(main, remove);
      list.append(li);
    }
    users.append(list);
    nodes.push(users);
    host.replaceChildren(...nodes);
  }

  /* ── X ────────────────────────────────────────────────────────────────── */

  async function renderX(): Promise<void> {
    const host = element("market-page-x");
    let view: XView;
    try {
      view = await api<XView>("/v1/market/x");
    } catch (error) {
      host.replaceChildren(h("p", "hint", (error as Error).message));
      return;
    }
    onInstalled("x", view.installed);
    const nodes: HTMLElement[] = [];
    const head = h("div", "connector-head");
    // Three states, because "no account" is a different thing to fix than "no client id".
    const state = view.connected ? "connectorConnected" : view.configured ? "connectorNotConnected" : "connectorNotConfigured";
    head.append(statusBadge(h, view.connected, t(state)));
    nodes.push(head);
    nodes.push(h("p", "hint", t("xPageIntro")));
    if (!view.installed) {
      nodes.push(h("p", "hint warn", t("connectorInstallFirst")));
      host.replaceChildren(...nodes);
      return;
    }
    if (view.problem) nodes.push(h("p", "hint warn", problemText(view.problem)));
    nodes.push(consoleLink(h, "https://developer.x.com/en/portal/dashboard", t("xCreateApp")));
    if (view.user) nodes.push(h("p", "hint", `@${view.user.username} · ${view.user.name}`));

    const form = h("form", "settings-form connector-form") as HTMLFormElement;
    const idWrap = h("label");
    idWrap.append(h("span", "", t("xClientId")));
    const idInput = h("input") as HTMLInputElement;
    idInput.autocomplete = "off";
    idWrap.append(idInput);
    const secretWrap = h("label");
    secretWrap.append(h("span", "", t("xClientSecret")));
    const secretInput = h("input") as HTMLInputElement;
    secretInput.type = "password";
    secretInput.autocomplete = "off";
    secretWrap.append(secretInput);
    const save = h("button", "primary small", t("connectorSave")) as HTMLButtonElement;
    save.type = "submit";
    form.append(idWrap, secretWrap, save);
    const msg = h("p", "hint", "");
    form.onsubmit = async (event) => {
      event.preventDefault();
      save.disabled = true;
      msg.textContent = t("connectorSaving");
      try {
        await api("/v1/market/x", {
          type: "save-client",
          clientId: idInput.value.trim(),
          clientSecret: secretInput.value.trim() || undefined,
        });
        secretInput.value = "";
        await renderX();
      } catch (error) {
        msg.textContent = (error as Error).message;
      } finally {
        save.disabled = false;
      }
    };
    nodes.push(form, msg);
    nodes.push(publicAddressForm(h, view, (url) => api("/v1/market/x", { type: "public-url", url }), renderX, { requireHttps: true }));
    nodes.push(copyRow(h, t("xCallback"), view.callbackUrl));
    nodes.push(h("p", "hint", t("xSetupHint")));

    if (!view.connected) {
      const scan = track(scanPanel({
        h,
        label: t("xScan"),
        hint: t("xScanHint"),
        disabledHint: view.configured ? undefined : t("xNeedsClient"),
        begin: () => api<ScanOffer>("/v1/market/x", { type: "scan-start" }),
        status: (id) => api<{ state: "pending" | "done" | "error" | "expired"; detail?: string | null }>("/v1/market/x", { type: "scan-status", id }),
        cancel: (id) => api("/v1/market/x", { type: "scan-cancel", id }),
        onDone: () => renderX(),
      }));
      nodes.push(scan.node);
    }

    if (view.connected) {
      const compose = h("section", "settings-section");
      compose.append(h("h4", "", t("xPostLabel")));
      const area = h("textarea") as HTMLTextAreaElement;
      area.rows = 3;
      area.placeholder = t("xPostPlaceholder");
      area.maxLength = 2000;
      const send = h("button", "small primary", t("xPostSend")) as HTMLButtonElement;
      send.type = "button";
      const out = h("p", "hint", "");
      send.onclick = async () => {
        const text = area.value.trim();
        if (!text) return;
        send.disabled = true;
        out.textContent = t("xPosting");
        try {
          const post = await api<{ url: string }>("/v1/market/x", { type: "post", text });
          area.value = "";
          out.replaceChildren();
          const link = h("a", "hint", post.url) as HTMLAnchorElement;
          link.href = post.url;
          link.target = "_blank";
          link.rel = "noreferrer noopener";
          out.append(t("xPosted"), " ", link);
        } catch (error) {
          out.textContent = (error as Error).message;
        } finally {
          send.disabled = false;
        }
      };
      const disconnect = h("button", "ghost small danger", t("xDisconnect")) as HTMLButtonElement;
      disconnect.type = "button";
      disconnect.onclick = async () => {
        if (!confirm(t("xDisconnectConfirm"))) return;
        await api("/v1/market/x", { type: "disconnect" }).catch(() => {});
        await renderX();
      };
      const row = h("div", "row");
      row.append(send, disconnect);
      compose.append(area, row, out);
      nodes.push(compose);
    }
    host.replaceChildren(...nodes);
  }

  return {
    renderTelegram,
    renderFeishu,
    renderX,
    dispose(): void {
      for (const panel of panels.splice(0)) panel.dispose();
    },
  };
}

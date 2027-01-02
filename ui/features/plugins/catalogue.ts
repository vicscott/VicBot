import "./plugins.css";
import "./connections.css";
import type { Draft } from "../../../src/connection-drafts";
import type { referenceConnections } from "../../../src/reference-connections";
import { api } from "../../core/connection";
import { h, icon, tr, toast, type IconName, type Kid } from "../../core/dom";
import type { Section, View } from "../../core/feature";
import { action, ask, dialog, group, line, lines, loaded, problemText, toggle, type Loaded } from "../../core/kit";
import { go, href } from "../../core/router";
import { data, refreshMeta } from "../../core/store";
import { MODE, SOURCE } from "../settings/reading";
import type { xhsPluginView } from "../../../src/social/xhs-plugin";
import { MAIL } from "./mail";
import { packs } from "./packs";
import { mountExtensions } from "./extensions";

const refs = "/v1/connections/references";
const drafts = "/v1/connections/drafts";
type Status = { connected: boolean; problem?: boolean; configured?: boolean };
type StatusMap = Record<string, Status>;
type Service = { id: string; title: string; note: string; glyph: IconName };
const services = (): Service[] => [
  {
    id: "wechat",
    title: tr("微信客服", "WeChat Customer Service"),
    note: tr("扫码绑定，转发公众号文章给 VicBot。", "Link by QR code and share WeChat articles."),
    glyph: "talk",
  },
  { id: "telegram", title: "Telegram", note: tr("连接机器人，订阅频道和接收消息。", "Link a bot and follow channels."), glyph: "send" },
  { id: "x", title: "X", note: tr("授权账号，阅读动态和发布帖子。", "Read and publish posts."), glyph: "link" },
  { id: "mail", title: tr("电子邮箱", "Email"), note: "QQ · Gmail · Outlook · 163 · Proton Mail", glyph: "inbox" },
  { id: "feishu", title: tr("飞书", "Feishu"), note: tr("绑定机器人，在飞书中对话。", "Chat through a connected bot."), glyph: "operator" },
];
type Xhs = ReturnType<typeof xhsPluginView>;
function readingPolicy(value: Xhs) {
  const source = value.policy?.source;
  const mode = MODE[value.policy?.effective ?? (value.autoRead ? "auto" : "manual")]();
  return source ? tr(`${mode} · 由${SOURCE[source]()}决定`, `${mode} · Set by ${SOURCE[source]()}`) : mode;
}
function setEnabled(id: string, installed: boolean) {
  if (id === "mail") return api(MAIL, { body: { type: "install", installed } });
  const key = id === "wechat" ? "wechat-connection" : id === "libraryImport" ? "library-import" : id;
  return api("/v1/market/" + key, { method: "PUT", body: { installed } });
}
function row(title: string, note: string, glyph: IconName, control: Kid, status?: Kid) {
  return h(
    "li",
    "connection-row",
    h("span", "connection-symbol", icon(glyph)),
    h("div", "connection-info", h("strong", "", title), h("p", "", status, note)),
    control,
  );
}
function reviews(host: HTMLElement) {
  const view: Loaded = loaded(
    host,
    () => api<{ drafts: Draft[] }>(drafts),
    (result) => {
      if (!result.drafts.length) return [];
      const open = (d: Draft) => {
        const decide = async (send: boolean) => {
          const { state, botReply } = await api<{ state: string; botReply?: string }>(drafts, {
            body: { id: d.id, version: d.version, send },
          });
          box.close();
          toast(
            state === "sent"
              ? tr("已发送", "Sent")
              : state === "discarded"
                ? tr("已丢弃", "Discarded")
                : tr("发送结果未知，请在原应用核对。", "Delivery unknown. Check the original app."),
          );
          if (state === "sent" && d.plugin === "telegram" && d.account.startsWith("@"))
            dialog(
              tr("机器人回复", "Bot reply"),
              h("p", "hint", tr("来自外部机器人的内容，请核实后再使用。", "Verify this external response before using it.")),
              h("p", "connection-preview", botReply || tr("暂未收到回复。", "No reply received yet.")),
            );
          await view.reload();
        };
        const box = dialog(
          tr("核对外发内容", "Review outgoing draft"),
          h("p", "connection-preview", d.from, d.to && ` → ${d.to}`),
          d.subject && h("strong", "connection-preview", d.subject),
          h("p", "connection-preview", d.text),
          d.state === "pending"
            ? h(
                "div",
                "tools",
                action("danger", tr("丢弃", "Discard"), () => decide(false)),
                action("primary", d.plugin === "x" ? tr("确认公开发布", "Publish publicly") : tr("确认发送", "Confirm send"), () =>
                  decide(true),
                ),
              )
            : h(
                "p",
                "hint",
                tr("请在原应用核实结果，VicBot 不会自动重发。", "Check delivery in the original app. Automatic retry is disabled."),
              ),
        );
      };
      return group(
        tr("外发草稿", "Outgoing drafts"),
        "",
        lines(
          ...result.drafts.map((d) =>
            line(
              d.to || d.from,
              d.subject || d.text.slice(0, 50),
              action("small", d.state === "pending" ? tr("核对", "Review") : tr("查看状态", "Status"), () => open(d)),
            ),
          ),
        ),
      );
    },
  );
  return view;
}
function advanced(node: HTMLDetailsElement, views: View[], full: boolean) {
  const words = h("input", "field");
  words.type = "search";
  words.ariaLabel = words.placeholder = tr("搜索 Pi、MCP 和技能", "Search Pi, MCP and skills");
  const controls = h("div", "tools");
  const content = h("div", "plug-stack");
  const local = h("div", "plug-stack");
  const domain = h("div");
  content.append(local, domain);
  node.append(h("div", "plug-stack", words, controls, content));
  if (full) views.push(mountExtensions(local, controls));
  if (data.meta!.capabilities.market) views.push(packs(domain, words));
  const filter = () => {
    const query = words.value.trim().toLowerCase();
    for (const item of content.querySelectorAll<HTMLElement>("ul.lines > li.line"))
      item.hidden = !`${item.dataset.keywords ?? ""} ${item.textContent}`.toLowerCase().includes(query);
  };
  words.oninput = filter;
  const observer = new MutationObserver(filter);
  observer.observe(content, { subtree: true, childList: true, characterData: true });
  views.push({ destroy: () => observer.disconnect() });
}
export const catalogue: Section = {
  id: "plugins",
  group: "plugins",
  title: () => tr("连接与扩展", "Connections and extensions"),
  when: ({ capabilities }) => !!capabilities.integrations || !!capabilities.market,
  mount(host) {
    const { you, capabilities } = data.meta!;
    const full = you.scope === "full";
    const views: View[] = [];
    const outgoing = h("div", "connection-part");
    const accounts = h("div", "connection-part");
    const references = h("div", "connection-part");
    const more = h(
      "details",
      "connection-more",
      h("summary", "", tr("高级扩展", "Advanced extensions"), h("span", "", "Pi · MCP · Skills")),
    );
    more.ontoggle = () => {
      if (more.open && more.childElementCount === 1) advanced(more, views, full);
    };
    const others = h("details", "connection-more", h("summary", "", tr("其他服务", "Other services")));
    host.append(h("div", "connections", outgoing, accounts, references, !!capabilities.integrations && others, more));
    if (capabilities.integrations) {
      if (full) views.push(reviews(outgoing));
      const view: Loaded = loaded(
        accounts,
        async (): Promise<StatusMap> => (full ? api("/v1/connections") : {}),
        (status) => {
          const mine: Kid[] = [],
            pending: Kid[] = [],
            available: Kid[] = [];
          for (const { id, title, glyph, note } of services()) {
            if (id === "mail" && you.scope === "notify") continue;
            const installed = !!data.meta!.plugins[id];
            const state = status[id];
            const manage = async () => {
              if (!installed) {
                if (
                  !(await ask(
                    tr(`启用${title}？`, `Enable ${title}?`),
                    tr(
                      "这会恢复此服务已保存的连接。新账号可在下一步授权。",
                      "Saved connections for this service will resume. You can authorize a new account next.",
                    ),
                    tr("继续", "Continue"),
                  ))
                )
                  return;
                await setEnabled(id, true);
                await refreshMeta();
              }
              go("settings", id);
            };
            const button =
              full || (installed && (id === "wechat" || id === "mail"))
                ? action("small", installed ? tr("管理", "Manage") : tr("连接", "Connect"), manage, installed ? undefined : "plus")
                : null;
            const label =
              installed &&
              (state?.problem
                ? tr("同步异常", "Sync issue")
                : state?.connected
                  ? tr("已连接", "Connected")
                  : full
                    ? tr("待配置", "Setup needed")
                    : tr("已启用", "Enabled"));
            const detail =
              id === "wechat" && installed && !state?.configured && full
                ? tr("请先在主机上配置微信客服。", "Set up on the host first.")
                : note;
            (installed ? (full && !state?.connected ? pending : mine) : available).push(
              row(title, detail, glyph, button, label && h("span", state?.connected && !state.problem ? "connected" : "", label + " · ")),
            );
          }
          return [
            mine.length > 0 && group(tr("我的连接", "My connections"), "", lines(...mine)),
            pending.length > 0 && group(tr("继续配置", "Finish setup"), "", lines(...pending)),
            available.length > 0 &&
              group(
                tr("添加连接", "Add a connection"),
                full ? "" : tr("请在有管理权限的设备上连接账号。", "Use a full-access device to connect accounts."),
                lines(...available),
              ),
          ];
        },
      );
      views.push(view);
      if (capabilities.library) {
        const library: Loaded = loaded(
          references,
          async (): Promise<ReturnType<typeof referenceConnections>> => (full ? api(refs) : { sources: [] }),
          ({ sources }) => {
            const rows = sources.map(({ id, name, available, connected, choices, revision }) => {
              const title = id === "zotero" ? "Zotero" : "EndNote";
              const confirmLibrary = async (token: string, file: string) => {
                if (
                  !(await ask(
                    connected ? tr(`断开 ${title}？`, `Disconnect ${title}?`) : tr(`连接 ${title}？`, `Connect ${title}?`),
                    connected
                      ? tr("保留已收藏的文献和原始文件。", "Saved references and files will stay in place.")
                      : tr(
                          `允许 VicBot 只读检索「${file}」，按需读取库内 PDF。`,
                          `Allow read-only searches and access to stored PDFs in ${file}.`,
                        ),
                    connected ? tr("断开", "Disconnect") : tr("允许读取", "Allow access"),
                  ))
                )
                  return;
                try {
                  await api(refs, { body: { id, connected: !connected, token } });
                } finally {
                  await library.reload();
                }
              };
              const link = () => {
                if (connected && revision) return confirmLibrary(revision, name ?? title);
                if (choices.length === 1) return confirmLibrary(choices[0]!.token, choices[0]!.name);
                const picker = dialog(
                  tr("选择文献库", "Choose a library"),
                  lines(
                    ...choices.map((choice) =>
                      line(
                        choice.name,
                        "",
                        action("small", tr("选择", "Select"), () => {
                          picker.close();
                          return confirmLibrary(choice.token, choice.name);
                        }),
                      ),
                    ),
                  ),
                );
              };
              const note = available
                ? connected
                  ? tr("已连接 · 只读检索与 PDF 阅读", "Connected · Read-only search and PDFs")
                  : choices.length > 1
                    ? tr(`发现 ${choices.length} 个库，选择一个连接`, `Choose one of ${choices.length} local libraries`)
                    : tr("已发现本机文献库", "Local library detected")
                : connected
                  ? tr("原文献库不可用，断开后可重新选择。", "Library unavailable. Disconnect to choose again.")
                  : tr("未检测到兼容的库，可导入文件。", "No local library found. Import a file instead.");
              return row(
                title,
                name ? `${name} · ${note}` : note,
                "library",
                connected || available ? action("small", connected ? tr("断开", "Disconnect") : tr("连接", "Connect"), link) : null,
              );
            });
            const importFile = async () => {
              if (!data.meta!.plugins.libraryImport) {
                await setEnabled("libraryImport", true);
                await refreshMeta();
              }
              go("library");
            };
            const saved = Object.assign(h("a", "btn small", tr("已收藏资料", "Saved sources")), { href: href("library") });
            return group(
              tr("文献管理", "Reference managers"),
              "",
              rows.length > 0 && lines(...rows),
              h(
                "div",
                "tools",
                saved,
                full && action("small", tr("导入文献", "Import references"), importFile, "download"),
                full && action("small", tr("重新检测", "Check again"), () => library.reload(), "retry"),
              ),
            );
          },
        );
        views.push(library);
      }
      const options = h("div");
      others.append(options);
      const config: Loaded = loaded(
        options,
        async () => api<Xhs>("/v1/market/xhs").catch(problemText),
        (xhs) => {
          const items = [
            ...services().map(({ id, title }) => ({ id, title })),
            { id: "alarms", title: tr("闹钟与提醒", "Alarms") },
            { id: "xhs", title: tr("小红书", "Xiaohongshu") },
            { id: "libraryImport", title: tr("文献导入", "Reference import") },
          ];
          return lines(
            ...items.map(({ id, title }) => {
              const enabled = !!data.meta!.plugins[id];
              if ((!enabled && !["alarms", "xhs"].includes(id)) || (id === "mail" && you.scope === "notify")) return null;
              return line(
                title,
                "",
                enabled &&
                  id === "alarms" &&
                  Object.assign(h("a", "btn small", tr("打开", "Open")), { href: href("talk", "schedule", "alarms") }),
                full &&
                  toggle(title, enabled, async (on) => {
                    if (
                      !on &&
                      !(await ask(
                        tr(`停用${title}？`, `Disable ${title}?`),
                        tr("停用后将停止相关服务，保留配置和已保存的资料。", "Stops this service and retains its settings and saved data."),
                        tr("停用", "Disable"),
                      ))
                    )
                      return;
                    await setEnabled(id, on);
                    await refreshMeta();
                    await Promise.all([view.reload(), config.reload()]);
                  }),
              );
            }),
            typeof xhs === "string"
              ? line(tr("小红书", "Xiaohongshu"), xhs)
              : xhs.installed &&
                  line(
                    tr("读取小红书分享", "Read shared Xiaohongshu notes"),
                    readingPolicy(xhs),
                    full &&
                      toggle(tr("自动读取", "Read automatically"), xhs.autoRead, async (autoRead) => {
                        await api("/v1/market/xhs", { method: "PUT", body: { autoRead } });
                        await config.reload();
                      }),
                  ),
          );
        },
      );
      views.push(config);
    }
    return { destroy: () => views.forEach((v) => v.destroy()) };
  },
};

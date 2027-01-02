import "./plugins.css";
import type { WechatPluginView } from "../../../src/types";
import { api } from "../../core/connection";
import { clock, h, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { action, group, line, lines, loaded, outside, problemText } from "../../core/kit";
import { data } from "../../core/store";
import { follow } from "./rules";
import { qr } from "./shared";

const PAIR = "/v1/wecom-kf/pair";
interface Pairing {
  enabled: boolean;
  bound: boolean;
  /** When the open code runs out. Null when it was used or there is none. */
  expiresAt: number | null;
  syncProblem?: 95011 | 95012 | "unavailable";
}

export const wechat: Section = {
  id: "wechat",
  group: "plugins",
  title: () => tr("微信客服", "WeChat Customer Service"),
  when: (meta) => meta.plugins.wechat === true,
  mount(host) {
    const channel = (name: string, ready: boolean) => line(name, "", ready ? h("span", "status ok", tr("已配置", "Set up")) : h("span", "status", tr("待配置", "Not set up")));
    return loaded(host, () => api<WechatPluginView>("/v1/market/wechat-connection"), ({ officialAccount, customerService }) => [
      group(tr("连接", "Connections"), tr("在微信里和 VicBot 对话，或把公众号文章转给它保存。", "Talk with VicBot in WeChat, or forward articles for it to keep."), lines(channel(tr("微信公众号", "Official Account"), officialAccount), channel(tr("微信客服", "WeChat Customer Service"), customerService))),
      customerService && data.meta!.you.scope === "full" && pairing(),
    ]);
  },
};

const stateText = ({ bound, syncProblem }: Pairing): string => {
  switch (syncProblem) {
    case 95011:
      return tr("收不到消息（95011）。请核对接入模式。企业微信联合版使用获授权的自建应用 Secret，独立版使用微信客服 Secret。", "No messages (95011). Verify the integration mode and the corresponding app or standalone service secret.");
    case 95012:
      return tr("收不到消息（95012）。请管理员改用微信客服独立版的 Secret。", "Messages do not arrive (95012). Ask the administrator to use the secret of the standalone WeChat customer service.");
    case undefined:
      return bound
        ? tr("已绑定。把公众号文章的链接发给 VicBot 客服就能保存；如果微信的转发列表里有它，也可以直接转发文章。", "Linked. Send an article's link to the VicBot service chat to keep it, or forward the article if WeChat lists that chat.")
        : tr("还没有绑定。生成二维码，用微信扫一扫。", "Not linked yet. Show a code and scan it with WeChat.");
    default:
      return tr("上次同步消息失败。请检查网络、代理和微信客服的配置。", "The last sync failed. Check the network, the proxy and the WeChat customer service settings.");
  }
};

/** Links one WeChat account to the service chat. The host says a code was used by no longer listing it as open. */
function pairing(): HTMLElement {
  const note = h("p", "hint");
  note.role = "status";
  const offered = h("div", "offer");
  let stop = () => {};
  const node = group(
    tr("绑定微信客服", "Link WeChat Customer Service"),
    "",
    note,
    h(
      "div",
      "tools",
      action("primary", tr("生成二维码", "Show a QR code"), async () => {
        stop();
        offered.replaceChildren();
        try {
          const offer = await api<{ url: string; qrDataUrl: string; expiresAt: number }>(PAIR, { body: {} });
          const waiting = tr(`请用微信扫一扫，并在 ${clock(offer.expiresAt)} 前打开客服会话。`, `Scan it with WeChat and open the service chat before ${clock(offer.expiresAt)}.`);
          note.textContent = waiting;
          offered.replaceChildren(qr(offer.qrDataUrl), h("p", "", outside(offer.url, tr("在这台设备上打开", "Open on this device"))));
          stop = follow(
            node,
            () => api<Pairing>(PAIR),
            (now) => {
              const unused = now.enabled && now.expiresAt === offer.expiresAt;
              if (unused) note.textContent = waiting;
              else show(now);
              return unused;
            },
            fail,
            3000,
          );
        } catch (err) {
          fail(err);
        }
      }),
    ),
    offered,
  );
  const show = (now: Pairing) => {
    node.hidden = !now.enabled;
    offered.replaceChildren();
    note.textContent = stateText(now);
  };
  const fail = (err: unknown) => {
    node.hidden = false;
    note.textContent = problemText(err);
    return true;
  };
  node.hidden = true;
  void api<Pairing>(PAIR).then(show, fail);
  return node;
}

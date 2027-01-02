import { folds } from "./folds";
import type { Device, PairingOffer } from "../../../src/types";
import { api } from "../../core/connection";
import { copyToClipboard } from "../../markdown";
import { clock, h, toast, tr, when } from "../../core/dom";
import type { Section } from "../../core/feature";
import { action, choice, confirmed, form, group, line, lines, loaded } from "../../core/kit";
import { data } from "../../core/store";

type Scope = Device["scope"];
const SCOPE: Record<Scope, () => [string, string]> = {
  standard: () => [tr("标准", "Standard"), tr("能聊天、建任务、回答问题。适合自己的手机和电脑。", "Can talk, start tasks and answer questions. For your own phone and computers.")],
  notify: () => [tr("只看", "Read only"), tr("只能查看和回答提问，不能发消息。", "Can read and answer questions, but cannot send messages.")],
  full: () => [tr("完全", "Full"), tr("还能改设置、装插件、管理设备。只给完全信任的设备。", "Can also change settings, add plugins and manage devices. Only for devices you fully trust.")],
};

export const paired = (device: Pick<Device, "lastSeen" | "revoked">) => !device.revoked && device.lastSeen !== null;

export const devices: Section = {
  id: "devices",
  group: "host",
  title: () => tr("设备", "Devices"),
  when: (meta) => meta.you.scope === "full",
  mount(host) {
    const fold = folds();
    const known = h("div");
    const offer = h("div", "pair-offer");
    const direct = h("div");
    let scope: Scope = "standard";
    const note = h("p", "hint", SCOPE[scope]()[1]);
    const local = data.meta?.you.device === "local";
    const status = h("div", "tools");
    type RelayStatus = { enabled: boolean; online: boolean };
    const relay = (enabled?: boolean) => api<RelayStatus>("/v1/devices/relay", enabled === undefined ? {} : { body: { enabled } });
    const render = (state: RelayStatus) => {
      status.replaceChildren();
      if (!state.enabled) return;
      status.append(h("span", "hint", state.online ? tr("官方中继已连接", "Official Relay connected") : tr("正在重连官方中继", "Reconnecting to Relay")),
        confirmed("small", tr("关闭中继", "Disable Relay"), tr("再点一次关闭，重新开启后需重新配对", "Press again to disable. Pair again after enabling."), async () => {
          render(await relay(false));
          offer.replaceChildren();
        }));
    };
    if (local) void relay().then(render).catch(() => {});
    let revision = 0;
    async function create(official: boolean) {
      const request = ++revision;
      const access = scope;
      offer.replaceChildren();
      if (official) {
        const state = await relay(true);
        render(state);
        if (!state.online) throw new Error(tr("暂时连不上官方中继，请检查网络后重试。", "Cannot reach Relay. Check the network and try again."));
      }
      if (request !== revision) return;
      const result = await api<PairingOffer>("/v1/devices/code", { body: { scope: access, official } });
      if (request === revision) offer.replaceChildren(...offerNodes(result));
    }
    host.append(
      group(
        tr("手机扫码连接", "Connect a phone"),
        local ? tr("启用后，主机会持续连接官方中继。手机可跨网络访问，中继服务器可读取转发内容。", "Your host stays connected to the official Relay across networks. The relay server can read forwarded data.") : "",
        choice<Scope>("scope", tr("权限", "Access"), (["standard", "notify", "full"] as const).map((key) => [key, SCOPE[key]()[0]]), scope, (next) => {
          revision++;
          scope = next;
          note.textContent = SCOPE[next]()[1];
          // A code already on screen was made for the access chosen before.
          offer.replaceChildren();
        }),
        note,
        h("div", "tools", local && action("primary", tr("启用官方中继并生成二维码", "Enable Relay and show QR code"), () => create(true)),
          action(local ? "" : "primary", tr("生成普通配对码", "Create pairing code"), () => create(false))),
        offer, status,
      ),
      group(tr("已配对的设备", "Paired devices"), "", known),
      direct,
    );
    const list = loaded(known, () => api<Device[]>("/v1/devices"), (devices) => {
      const all = devices.filter(paired);
      if (!all.length) return h("p", "hint", tr("还没有别的设备。生成一个配对码，就能在手机上使用。", "No other devices yet. Create a pairing code to use VicBot on your phone."));
      return lines(
        ...all.map((device) => {
          const mine = device.id === data.meta?.you.device;
          const seen = tr(`最近使用 ${when(device.lastSeen!)}`, `Last used ${when(device.lastSeen!)}`);
          return line(
            device.name,
            [SCOPE[device.scope]()[0], seen, mine && tr("这台设备", "This device")].filter(Boolean).join(" · "),
            confirmed("small danger", tr("撤销", "Revoke"), mine ? tr("会退出这台设备，再点一次", "Signs this device out. Press again") : tr("再点一次撤销", "Press again to revoke"), async () => {
              await api(`/v1/devices/${device.id}/revoke`, { body: {} });
              await list.reload();
            }),
          );
        }),
      );
    });
    const account = loaded(direct, () => api<{ username: string | null; addresses?: string[] }>("/v1/devices/direct").catch(() => null), (value) =>
      value &&
      fold(
        tr("手机直连账号", "Direct sign-in for a phone"),
        value.addresses?.length ? tr("手机和主机在同一个网络时，可以用地址、用户名和密码登录，不需要配对码。", "On the same network a phone can sign in with an address, a username and a password, without a pairing code.") : tr("当前没有直连地址。让主机监听局域网地址后才能直连。", "There is no direct address yet. Let the host listen on a LAN address first."),
        !!value.addresses?.length && lines(...value.addresses.map((address) => h("li", "line", h("code", "", address)))),
        // Before there is an address to sign in to, an account would only be a promise.
        (!!value.addresses?.length || !!value.username) && form(
          [
            { name: "username", label: tr("用户名", "Username"), value: value.username ?? "", maxLength: 64, autocomplete: "username" },
            { name: "password", label: tr("密码", "Password"), type: "password", hint: tr("12 到 256 个字符", "12 to 256 characters"), maxLength: 256, autocomplete: "new-password" },
          ],
          value.username ? tr("更新账号", "Update account") : tr("保存账号", "Save account"),
          async ({ username, password }) => {
            if (password!.length < 12) throw new Error(tr("密码至少 12 个字符。", "Use at least 12 characters for the password."));
            await api("/v1/devices/direct", { body: { username, password } });
            await account.reload();
          },
        ),
      ),
    );
    return {
      destroy() {
        list.destroy();
        account.destroy();
      },
    };
  },
};

function offerNodes(offer: PairingOffer): HTMLElement[] {
  const qr = offer.qrDataUrl ? Object.assign(h("img", "qr"), { src: offer.qrDataUrl, alt: tr("设备配对二维码", "Pairing QR code") }) : null;
  return [
    h("div", "offer", qr, h("div", "", h("p", "code", offer.code), h("p", "hint", tr(`${clock(offer.expiresAt)} 前有效，只能用一次。`, `Valid until ${clock(offer.expiresAt)}, for one device.`)), qr && h("p", "hint", tr("用手机相机扫描，或复制配对链接到手机。", "Scan with your phone camera or copy the pairing link to your phone.")), offer.pairUrl && action("small", tr("复制配对链接", "Copy pairing link"), async () => toast((await copyToClipboard(offer.pairUrl!)) ? tr("已复制", "Copied") : tr("没能复制，请手动填写配对码。", "Could not copy. Enter the code by hand.")), "copy"))),
    ...(offer.warning ? [h("p", "form-error", offer.warning)] : []),
    ...(offer.addresses.length
      ? [h("details", "", h("summary", "", tr("主机地址", "Host addresses")), lines(...offer.addresses.map((address) => line(h("code", "", address.url), [address.label, !address.reachable && tr("手机连不到", "Not reachable from a phone"), address.note].filter(Boolean).join(" · ")))))]
      : []),
  ];
}

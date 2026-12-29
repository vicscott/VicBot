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
    host.append(
      group(tr("已配对的设备", "Paired devices"), "", known),
      fold(
        tr("配对新设备", "Pair a new device"),
        "",
        choice<Scope>("scope", tr("权限", "Access"), (["standard", "notify", "full"] as const).map((key) => [key, SCOPE[key]()[0]]), scope, (next) => {
          scope = next;
          note.textContent = SCOPE[next]()[1];
          // A code already on screen was made for the access chosen before.
          offer.replaceChildren();
        }),
        note,
        h("div", "tools", action("primary", tr("生成配对码", "Create a pairing code"), async () => offer.replaceChildren(...offerNodes(await api<PairingOffer>("/v1/devices/code", { body: { scope } }))))),
        offer,
      ),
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
    h("div", "offer", qr, h("div", "", h("p", "code", offer.code), h("p", "hint", tr(`${clock(offer.expiresAt)} 前有效，只能用一次。`, `Valid until ${clock(offer.expiresAt)}, for one device.`)), qr && h("p", "hint", tr("用手机相机扫描，或在手机的 VicBot 里填这个码。", "Scan it with a phone camera, or enter the code in VicBot on the phone.")), offer.pairUrl && action("small", tr("复制配对链接", "Copy pairing link"), async () => toast((await copyToClipboard(offer.pairUrl!)) ? tr("已复制", "Copied") : tr("没能复制，请手动填写配对码。", "Could not copy. Enter the code by hand.")), "copy"))),
    ...(offer.warning ? [h("p", "form-error", offer.warning)] : []),
    ...(offer.addresses.length
      ? [h("details", "", h("summary", "", tr("主机地址", "Host addresses")), lines(...offer.addresses.map((address) => line(h("code", "", address.url), [address.label, !address.reachable && tr("手机连不到", "Not reachable from a phone"), address.note].filter(Boolean).join(" · ")))))]
      : []),
  ];
}

import { folds } from "./folds";
import type { Device, PairingOffer } from "../../../src/types";
import type { NetworkMode, NetworkSettingsView } from "../../../src/network";
import { api } from "../../core/connection";
import { copyToClipboard } from "../../markdown";
import { button, clock, h, toast, tr, when } from "../../core/dom";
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
    const networkBox = h("div");
    const known = h("div");
    const offer = h("div", "pair-offer");
    const direct = h("div");
    let scope: Scope = "standard";
    const note = h("p", "hint", SCOPE[scope]()[1]);
    const local = data.meta?.you.device === "local";
    const status = h("div", "tools");
    type RelayStatus = { enabled: boolean; online: boolean };
    const relay = (enabled?: boolean) => api<RelayStatus>("/v1/devices/relay", enabled === undefined ? {} : { body: { enabled } });
    let channel: "lan" | "relay" = "lan";
    let relayState: RelayStatus = { enabled: false, online: false };
    let currentNetwork: NetworkSettingsView | null = null;
    const channelBody = h("div", "pair-channel-body");
    const drawChannel = () => {
      const isLoopback = currentNetwork?.mode === "loopback";
      if (channel === "lan") {
        const lanUrl = currentNetwork?.lanIps[0] ? `http://${currentNetwork.lanIps[0].address}:${currentNetwork.activePort}` : null;
        channelBody.replaceChildren(
          h(
            "p",
            "hint",
            isLoopback
              ? tr("当前仅监听本机回环地址。点击下方按钮将自动切换为局域网监听并生成二维码，无需手改环境变量。", "Currently bound to loopback only. Click below to switch to LAN listening and generate a QR code in one step.")
              : lanUrl
                ? tr(`同一 Wi-Fi 直连，数据不经过公网中继。当前局域网地址：${lanUrl}`, `Direct same-Wi-Fi connection, zero relay traffic. Detected LAN URL: ${lanUrl}`)
                : tr("同一 Wi-Fi 直连，数据不经过公网中继。", "Direct same-Wi-Fi connection with zero relay traffic."),
          ),
          h(
            "div",
            "tools",
            action(
              "primary",
              isLoopback
                ? tr("开启局域网监听并生成二维码", "Enable LAN & create QR code")
                : tr("生成局域网二维码 / 配对码", "Create LAN QR / pairing code"),
              async () => {
                if (isLoopback && local && !currentNetwork?.envHostLocked) {
                  await api("/v1/network", { body: { mode: "auto" } });
                  await new Promise((r) => setTimeout(r, 300));
                  await network.reload();
                }
                await create(false);
              },
              "qr",
            ),
          ),
        );
      } else {
        channelBody.replaceChildren(
          h(
            "p",
            "hint",
            tr("跨网络（蜂窝数据 / 异地 Wi-Fi）随时扫码访问本机。启用后主机会持续连接官方中继，中继服务器可读取转发内容。", "Scan and connect from any network (cellular / remote Wi-Fi). Your host maintains an outbound tunnel to the official Relay; the relay server can read forwarded traffic."),
          ),
          h(
            "div",
            "tools",
            local && action("primary", tr("启用官方中继并生成二维码", "Enable Relay & show QR code"), () => create(true), "cloud"),
            relayState.enabled &&
              confirmed("small", tr("关闭中继", "Disable Relay"), tr("再点一次关闭，重新开启后需重新配对", "Press again to disable. Pair again after enabling."), async () => {
                render(await relay(false));
                offer.replaceChildren();
              }),
          ),
        );
      }
    };
    const render = (state: RelayStatus) => {
      relayState = state;
      status.replaceChildren();
      if (state.enabled) {
        status.append(
          h("span", state.online ? "status ok" : "status warn", state.online ? tr("官方中继已连接", "Official Relay online") : tr("正在重连官方中继", "Reconnecting to Relay")),
        );
      }
      drawChannel();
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
    const channelPicker = local
      ? choice<"lan" | "relay">(
          "pair-channel",
          tr("连接方式", "Connection channel"),
          [
            ["lan", tr("同一 Wi-Fi（局域网直连）", "Same Wi-Fi (LAN)")],
            ["relay", tr("官方中继（跨网络）", "Official Relay (Remote)")],
          ],
          channel,
          (next) => {
            revision++;
            channel = next;
            offer.replaceChildren();
            drawChannel();
          },
        )
      : null;
    drawChannel();
    host.append(
      networkBox,
      group(
        tr("手机与多端扫码连接", "Scan-to-connect (Mobile & Remote)"),
        "",
        channelPicker,
        choice<Scope>("scope", tr("设备权限", "Device access"), (["standard", "notify", "full"] as const).map((key) => [key, SCOPE[key]()[0]]), scope, (next) => {
          revision++;
          scope = next;
          note.textContent = SCOPE[next]()[1];
          // A code already on screen was made for the access chosen before.
          offer.replaceChildren();
        }),
        note,
        channelBody,
        status,
        offer,
      ),
      group(tr("已配对的设备", "Paired devices"), "", known),
      direct,
    );
    const network = loaded(networkBox, () => api<NetworkSettingsView>("/v1/network").catch(() => null), (view) => {
      currentNetwork = view;
      drawChannel();
      if (!view) return null;
      let mode: NetworkMode = view.mode;
      const nameInput = Object.assign(h("input"), {
        type: "text",
        value: view.hostName,
        maxLength: 64,
        placeholder: view.defaultHostName,
      });
      const hostInput = Object.assign(h("input"), {
        type: "text",
        value: view.mode === "custom" ? view.host : (view.lanIps[0]?.address ?? view.activeHost),
        placeholder: "192.168.1.10",
        disabled: !local || view.envHostLocked,
      });
      const portInput = Object.assign(h("input"), {
        type: "number",
        min: "1",
        max: "65535",
        value: String(view.port),
        disabled: !local || view.envPortLocked,
      });
      const customWrap = h(
        "div",
        "network-custom",
        h("label", "", tr("自定义绑定地址", "Custom bind address"), hostInput),
        view.lanIps.length
          ? h(
              "div",
              "tools",
              ...view.lanIps.map((iface) =>
                button("small", `${iface.address} (${iface.name})`, () => {
                  hostInput.value = iface.address;
                }),
              ),
            )
          : null,
      );
      const syncCustom = () => {
        customWrap.hidden = mode !== "custom";
      };
      syncCustom();

      const addrItems = view.addresses.length
        ? lines(
            ...view.addresses.map((url) =>
              line(
                h("code", "", url),
                url === view.openUrl ? tr("默认访问地址", "Primary URL") : tr("可访问地址", "Reachable URL"),
                action("small", tr("复制", "Copy"), async () => {
                  toast((await copyToClipboard(url)) ? tr("已复制地址", "Copied") : tr("复制失败", "Copy failed"));
                }, "copy"),
              ),
            ),
          )
        : null;

      const saveNetwork = action("primary", tr("保存网络设置", "Save network settings"), async () => {
        const payload: Record<string, unknown> = { hostName: nameInput.value.trim() };
        if (local && !view.envHostLocked) {
          payload.mode = mode;
          if (mode === "custom") payload.host = hostInput.value.trim();
        }
        if (local && !view.envPortLocked) {
          const parsedPort = Number(portInput.value.trim());
          if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            throw new Error(tr("端口必须是 1 到 65535 的整数。", "Port must be an integer between 1 and 65535."));
          }
          payload.port = parsedPort;
        }
        const updated = await api<NetworkSettingsView & { rebinding?: boolean; nextUrl?: string }>("/v1/network", { body: payload });
        offer.replaceChildren();
        if (updated.rebinding && updated.nextUrl && updated.nextUrl !== location.origin) {
          toast(tr(`监听地址已切换，正在跳转到 ${updated.nextUrl}…`, `Listener rebound. Opening ${updated.nextUrl}…`));
          setTimeout(() => location.assign(updated.nextUrl!), 600);
          return;
        }
        toast(tr("网络与主机名称已保存", "Network settings saved"));
        await Promise.all([network.reload(), account.reload()]);
      });

      const envHint =
        view.envHostLocked || view.envPortLocked
          ? h("p", "hint", tr("当前由环境变量锁定监听地址或端口（VICBOT_HOST / VICBOT_PORT），如需在界面修改请取消该环境变量后重启。", "Bind host or port is overridden by environment variables (VICBOT_HOST / VICBOT_PORT)."))
          : null;

      return group(
        tr("本机网络与主机名称", "Host network & identity"),
        tr("默认自动识别本机局域网 IP 并监听所有网卡，方便手机与电脑多端协作；主机名称会显示在手机端工作区列表中。", "Auto-detects your machine LAN IP for multi-device access. The host name is shown in workspace lists instead of relay domains."),
        h("div", "network-form",
          h("label", "", tr("主机名称（多工作区显示名）", "Host display name"), nameInput),
          local && !view.envHostLocked
            ? choice<NetworkMode>(
                "network-mode",
                tr("监听模式", "Bind mode"),
                [
                  ["auto", tr("自动识别本机 IP（推荐）", "Auto-detect machine IP")],
                  ["loopback", tr("仅本机（127.0.0.1）", "Loopback only (127.0.0.1)")],
                  ["custom", tr("指定地址", "Custom IP")],
                ],
                mode,
                (next) => {
                  mode = next;
                  syncCustom();
                },
              )
            : null,
          local && !view.envHostLocked ? customWrap : null,
          local ? h("label", "", tr("监听端口", "Listen port"), portInput) : null,
          envHint,
          h("div", "tools", saveNetwork),
        ),
        addrItems,
      );
    });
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
        network.destroy();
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
    ...(offer.warning ? [h("p", offer.pairUrl ? "hint" : "form-error", offer.warning)] : []),
    ...(offer.addresses.length
      ? [h("details", "", h("summary", "", tr("主机地址", "Host addresses")), lines(...offer.addresses.map((address) => line(h("code", "", address.url), [address.label, !address.reachable && tr("手机连不到", "Not reachable from a phone"), address.note].filter(Boolean).join(" · ")))))]
      : []),
  ];
}

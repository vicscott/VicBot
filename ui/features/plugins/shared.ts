import "./plugins.css";
import type { XView } from "../../../src/x";
import { copyToClipboard } from "../../markdown";
import { api, ApiError } from "../../core/connection";
import { h, patch, toast, tr, type Entry, type Kid } from "../../core/dom";
import { action, form, group, line, lines, loaded, type Loaded } from "../../core/kit";
import { badAddress } from "./rules";

/**
 * A page drawn from one answer, block by block. A block is made again only when what it shows has
 * changed, so words half typed and a code on screen outlive a reload.
 */
export function blocks<T>(host: HTMLElement, get: () => Promise<T>, draw: (value: T) => (Entry | false)[]): Loaded {
  const body = h("div", "section");
  return loaded(host, get, (value) => {
    patch(body, draw(value).filter((entry): entry is Entry => !!entry));
    return body;
  });
}

/** The kit takes a 404 for an old host. From a route that exists, it means that the thing itself is gone. */
export const gone = (err: unknown): unknown => (err instanceof ApiError && err.status === 404 ? new Error(tr("它已经不在了，列表已刷新。", "It is no longer there. The list is up to date now.")) : err);

export const warning = (text: Kid): HTMLElement => h("p", "hint plug-warn", text);

export const qr = (src: string): HTMLElement => Object.assign(h("img", "qr"), { src, alt: tr("二维码", "QR code") });

/** What few people open: the contents of a pack, or something an administrator sets once. */
export const fold = (title: string, ...kids: Kid[]): HTMLDetailsElement => h("details", "plug-fold", h("summary", "", title), h("div", "plug-stack", ...kids));

/** Something to paste into a provider's console, and where it goes there. */
export const copyLine = (label: string, value: string, where: string): HTMLElement =>
  line(label, h("span", "", h("code", "", value), h("span", "plug-facts", where)), action("small", tr("复制", "Copy"), async () => toast((await copyToClipboard(value)) ? tr("已复制", "Copied") : tr("没能复制，请手动选中。", "Could not copy. Select it by hand.")), "copy"));

/** Where a provider's server reaches VicBot, and what follows from it. It describes the machine, so Feishu and X share one. */
export function address({ publicUrl, reach, pinnedByEnv }: Pick<XView, "publicUrl" | "reach" | "pinnedByEnv">, path: string, saved: () => unknown, https: boolean, ...copies: HTMLElement[]): HTMLElement {
  const note = pinnedByEnv
    ? tr(`${publicUrl} 由环境变量 VICBOT_PUBLIC_URL 指定，在这里改不了。`, `${publicUrl} comes from VICBOT_PUBLIC_URL and cannot be changed here.`)
    : reach === "loopback"
      ? tr(`现在用的是 ${publicUrl}，只有这台机器自己能访问。请填这台机器的公网地址、你的 VPS，或前面的隧道（Cloudflare Tunnel、Tailscale Funnel、frp）。`, `${publicUrl} is in use, and only this machine can reach it. Enter this machine's public address, your VPS, or a tunnel in front (Cloudflare Tunnel, Tailscale Funnel, frp).`)
      : reach === "private"
        ? tr(`现在用的是内网地址 ${publicUrl}，外网访问不到。如果前面有隧道或反向代理，请填那个对外的域名。`, `${publicUrl} is in use, a private address the internet cannot reach. If a tunnel or reverse proxy is in front, enter its public name.`)
        : badAddress(publicUrl, https);
  return group(
    tr("公网地址", "Public address"),
    tr("服务商的服务器从外网访问 VicBot 用的地址，飞书和 X 共用。下面的回调地址跟着它变。", "Where a provider's server reaches VicBot from outside. Feishu and X share it, and the callback below follows it."),
    !pinnedByEnv &&
      form(
        [{ name: "url", label: tr("服务商能访问到的地址", "The address the provider reaches"), type: "url", value: reach === "loopback" ? "" : publicUrl, placeholder: "https://vicbot.example.com", optional: true, hint: tr("留空就恢复为只有本机能访问。", "Leave it empty to go back to this machine only.") }],
        tr("保存地址", "Save address"),
        async ({ url }) => {
          const wrong = badAddress(url!, https);
          if (wrong) throw new Error(wrong);
          await api(path, { body: { type: "public-url", url } });
          await saved();
        },
      ),
    note && warning(note),
    lines(...copies),
  );
}

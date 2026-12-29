import "./plugins.css";
import type { LinkOffer, LinkResult } from "../../../src/link-session";
import { api } from "../../core/connection";
import { button, h, swap, tr } from "../../core/dom";
import { action, group, outside, problemText } from "../../core/kit";
import { follow } from "./rules";
import { qr } from "./shared";

interface Options {
  title: string;
  hint: string;
  /** Takes `scan-start`, `scan-status` and `scan-cancel`. */
  path: string;
  /** Mail keeps two sign-ins behind one path. */
  provider?: string;
  /** Why it cannot start yet. The button stays, because a missing one reads as "there is no scan here". */
  blocked?: string | false;
  /** The provider sends people back to this computer only, so a code for a phone could not work. */
  localOnly?: boolean;
  /** A sign-in the host still has open from before this page was drawn. */
  open?: LinkOffer;
  done(): unknown;
}

/** Signing in with a phone: the code, the wait, and what came of it. */
export function scan({ title, hint, path, provider, blocked, localOnly, open, done }: Options): HTMLElement {
  const stage = h("div");
  const note = h("p", "hint");
  note.role = "status";
  const node = group(title, blocked || hint, stage, note);
  const call = <T>(type: string, id?: string) => api<T>(path, { body: { type, provider, id } });

  const idle = (text = "") => {
    note.textContent = text;
    swap(stage, start);
  };
  const show = (offer: LinkOffer) => {
    const waiting = localOnly ? tr("请在运行 VicBot 的电脑上打开授权页并确认。完成后会自动更新。", "Open the page on the computer running VicBot and approve. This updates by itself afterwards.") : tr("请扫码，或在这台设备上打开授权页。完成后会自动更新。", "Scan the code, or open the page on this device. This updates by itself after you approve.");
    const stop = follow(
      node,
      () => call<LinkResult>("scan-status", offer.id),
      ({ state, detail }) => {
        // The note may still show why the last question failed.
        note.textContent = waiting;
        if (state === "pending") return true;
        idle(state === "done" ? tr("已连接。", "Connected.") : state === "expired" ? tr("二维码已过期，请重新生成。", "The code ran out. Show a new one.") : detail || tr("没有连上，请重试。", "That did not connect. Try again."));
        // The host forgets a finished sign-in once it has answered. If that answer got lost, "expired" can mean connected.
        if (state !== "error") void done();
        return false;
      },
      (err) => {
        note.textContent = problemText(err);
        return true;
      },
    );
    const page = outside(offer.url, tr("打开授权页", "Open the sign-in page"));
    page.className = localOnly ? "btn primary" : "btn";
    note.textContent = waiting;
    swap(
      stage,
      h(
        "div",
        "offer",
        !localOnly && qr(offer.qr),
        h(
          "div",
          "plug-side",
          !!offer.code && h("p", "hint", tr("在页面上输入这个码", "Enter this code on the page")),
          !!offer.code && h("p", "code", offer.code),
          // An address only an app can open, such as tg:, is for the phone.
          page instanceof HTMLAnchorElement && page,
          button("small", tr("取消", "Cancel"), () => {
            stop();
            idle();
            // Nobody waits for this one any more, and the host drops it by itself after a few minutes.
            void call("scan-cancel", offer.id).catch(() => {});
          }),
        ),
      ),
    );
  };
  const start = action("primary", localOnly ? tr("生成授权链接", "Get the sign-in link") : tr("显示二维码", "Show the QR code"), async () => {
    note.textContent = tr("正在准备…", "Getting ready…");
    try {
      show(await call<LinkOffer>("scan-start"));
      // The pressed button is gone, and the keyboard would start again at the top of the page.
      if (document.activeElement === document.body) stage.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
    } catch (err) {
      note.textContent = problemText(err);
    }
  });
  start.disabled = !!blocked;
  if (open) show(open);
  else idle();
  return node;
}

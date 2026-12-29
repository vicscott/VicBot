import "./plugins.css";
import type { TelegramDialogsView, TelegramUserAccountView, UserLoginStatus } from "../../../src/telegram-user-client";
import { api, ApiError } from "../../core/connection";
import { button, h, patch, swap, tr, type Kid } from "../../core/dom";
import type { View } from "../../core/feature";
import { action, ask, form, group, line, lines, loaded, outside, problemText, type Loaded } from "../../core/kit";
import { follow, problem } from "./rules";
import { BOT } from "./telegram-sources";
import { qr, warning } from "./shared";

const call = <T>(type: string, more: object = {}) => api<T>(`${BOT}/user`, { body: { type, ...more } });

/** The person's own account, for reading only. `changed` runs when sources come or go with it. */
export function ownAccount(host: HTMLElement, changed: () => unknown): View {
  const view: Loaded = loaded(host, () => api<{ account: TelegramUserAccountView; availability: { available: boolean; dependency: string | null } }>(`${BOT}/user`), ({ account, availability }) =>
    group(
      tr("我自己的 Telegram 账号（只读）", "My own Telegram account (read only)"),
      tr("新建一个只给 VicBot 用的登录，由官方 Telegram 扫码授权。不会读取你已有的登录，也不会在聊天里要验证码。授权后，只有你选中的频道和群组会被读取。", "Makes a new sign-in for VicBot alone, approved by a scan in the official Telegram app. Your existing sign-ins are not read, and no code is ever asked for in a chat. Only the channels and groups you select are read."),
      !availability.available && warning(availability.dependency ?? tr("现在不能用账号读取。", "Reading with an account is not possible right now.")),
      ...(account.authorized ? signedIn(account) : account.configured ? [signIn(view.reload)] : app()),
    ),
  );

  const app = (): Kid[] => [
    h("p", "hint", tr("先在 Telegram 的网站上创建一个应用，把 api_id 和 api_hash 填在这里。它们只保存在这台主机上，只用来登录。", "First create an application on Telegram's website and enter its api_id and api_hash here. They stay on this host and are used only to sign in.")),
    h("p", "", outside("https://my.telegram.org", tr("打开 my.telegram.org", "Open my.telegram.org"))),
    form(
      [
        { name: "apiId", label: "api_id", placeholder: "1234567" },
        { name: "apiHash", label: "api_hash", type: "password", hint: tr("32 个字符", "32 characters") },
      ],
      tr("保存", "Save"),
      async ({ apiId, apiHash }) => {
        await call("save-app", { apiId, apiHash });
        await view.reload();
      },
    ),
  ];

  const signedIn = ({ account, problem: missing }: TelegramUserAccountView): Kid[] => {
    const found = h("div");
    const show = (dialogs: TelegramDialogsView["dialogs"]): void =>
      swap(
        found,
        dialogs.length
          ? lines(
              ...dialogs.map((dialog) =>
                line(
                  dialog.title,
                  [dialog.type === "channel" ? tr("频道", "Channel") : tr("群组", "Group"), dialog.username && `@${dialog.username}`].filter(Boolean).join(" · "),
                  dialog.selected
                    ? h("span", "status ok", tr("已选中", "Selected"))
                    : action("small", tr("选中", "Select"), async () => {
                        await call("select", { peerId: dialog.id });
                        dialog.selected = true;
                        show(dialogs);
                        await changed();
                      }),
                ),
              ),
            )
          : h("p", "hint", tr("这个账号没有加入任何频道或群组。", "This account has joined no channel or group.")),
      );
    return [
      missing && warning(problem(missing)),
      lines(
        line(
          account?.name ?? tr("已登录", "Signed in"),
          account && [account.username && `@${account.username}`, account.id].filter(Boolean).join(" · "),
          action("small", tr("列出频道和群组", "List channels and groups"), async () => show((await call<{ dialogs: TelegramDialogsView }>("dialogs")).dialogs.dialogs)),
          action("small danger", tr("断开账号", "Disconnect"), async () => {
            if (!(await ask(tr("断开这个 Telegram 账号？", "Disconnect this Telegram account?"), tr("会删除这台主机上的登录、你选中的来源和它们的价格历史，并在 Telegram 那边注销这个登录。", "This deletes the sign-in on this host together with your selected sources and their price history, and ends the session on Telegram's side."), tr("断开", "Disconnect")))) return;
            await call("disconnect");
            await view.reload();
            await changed();
          }),
        ),
      ),
      found,
    ];
  };
  return view;
}

/** A code that Telegram renews every half minute, then for some accounts a password, then done. */
function signIn(done: () => unknown): HTMLElement {
  const stage = h("div", "plug-stack");
  const note = h("p", "hint");
  note.role = "status";
  const node = h("div", "plug-stack", stage, note);
  let stop = () => {};

  const idle = (text = "") => {
    note.textContent = text;
    patch(stage, [{ key: "start", sig: "", make: () => h("div", "tools", start) }]);
  };
  /** Returns whether there is more to wait for. */
  const show = ({ id, phase, qr: code, hint, error }: UserLoginStatus): boolean => {
    if (phase === "done") {
      void done();
      return false;
    }
    if (phase === "error" || phase === "cancelled") {
      idle(error ?? tr("没有登录成功，请重试。", "That did not sign in. Try again."));
      return false;
    }
    note.textContent =
      phase === "qr"
        ? tr("在官方 Telegram 里打开：设置 → 设备 → 扫描二维码。", "In the official Telegram app: Settings → Devices → Scan QR.")
        : phase === "password"
          ? hint
            ? tr(`这个账号开了两步验证。密码提示：${hint}`, `This account uses two-step verification. Password hint: ${hint}`)
            : tr("这个账号开了两步验证，请输入密码。", "This account uses two-step verification. Enter its password.")
          : tr("正在等 Telegram 回应…", "Waiting for Telegram…");
    patch(stage, [
      { key: phase, sig: code ?? "", make: () => (code ? qr(code) : phase === "password" ? password(id) : h("i", "ember")) },
      { key: "cancel", sig: "", make: () => h("div", "tools", cancel) },
    ]);
    return true;
  };
  const password = (id: string): HTMLElement => {
    const second = form([{ name: "password", label: tr("两步验证密码", "Two-step verification password"), type: "password", hint: tr("只用于这次登录，不会保存。", "Used for this sign-in only and never stored.") }], tr("继续", "Continue"), async () => {
      // As typed: the form trims what it hands over, and a password may end in a space.
      const { value } = second.elements.namedItem("password") as HTMLInputElement;
      show((await call<{ login: UserLoginStatus }>("login-password", { id, password: value })).login);
    });
    return second;
  };
  const start = action("primary", tr("用 Telegram 扫码登录", "Sign in by scanning with Telegram"), async () => {
    note.textContent = tr("正在连接 Telegram…", "Connecting to Telegram…");
    try {
      const { login } = await call<{ login: UserLoginStatus }>("login-start");
      if (!show(login)) return;
      stop = follow(
        node,
        async () => (await call<{ login: UserLoginStatus }>("login-status", { id: login.id })).login,
        show,
        (err) => {
          // The host answers 400 for a sign-in it no longer has. Anything else may be the connection, so ask again.
          const gone = err instanceof ApiError && err.status === 400;
          if (gone) idle(tr("这次登录已经失效，请重新开始。", "This sign-in is no longer open. Start again."));
          else note.textContent = problemText(err);
          return !gone;
        },
      );
    } catch (err) {
      note.textContent = problemText(err);
    }
  });
  const cancel = button("small", tr("取消", "Cancel"), () => {
    stop();
    idle();
    // If this gets lost, the next sign-in replaces the open one anyway.
    void call("login-cancel").catch(() => {});
  });
  idle();
  return node;
}

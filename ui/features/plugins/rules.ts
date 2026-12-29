import type { TelegramView } from "../../../src/telegram-plugin";
import type { TelegramSourceKind } from "../../../src/telegram-source";
import type { SourceWatch } from "../../../src/telegram-source-watch";
import { tr } from "../../core/dom";

/**
 * What the host says is missing. It says so in English, because the terminal and the log read the same
 * sentence. Anything not listed here is shown as the host wrote it, so no detail is lost.
 */
export const PROBLEMS: Record<string, string> = {
  "Feishu will not be accepted until a verification token or encrypt key is saved.": "保存验证令牌或加密密钥之前，飞书的事件一律会被拒绝。",
  "Set an OAuth 2.0 client id, then connect the account by scanning.": "填入 OAuth 2.0 客户端 ID，然后扫码连接账号。",
  "Approved client, no account connected yet.": "客户端已保存，还没有连接账号。",
  "Add a bot token from @BotFather to start the bridge.": "填入 @BotFather 给的机器人令牌才能启动桥接。",
  "The bridge needs at least one private chat; scan the QR to connect yours.": "桥接至少需要一个私聊会话，扫码即可连接你的。",
  "The stored session has no account metadata; disconnect and authorise again.": "保存的登录里没有账号信息，请断开后重新登录。",
};
export const problem = (text: string): string => tr(PROBLEMS[text] ?? text, text);

/** The refusal the host would give, but before sending and in the reader's language. Null means fine. */
export function badAddress(value: string, https: boolean): string | null {
  const host = URL.canParse(value) ? new URL(value).hostname.toLowerCase() : "";
  if (["127.0.0.1", "0.0.0.0", "[::1]", "localhost"].includes(host) || /\.local(host)?$/.test(host)) {
    return tr("这个地址只有这台机器自己能访问，服务商的服务器连不上。请填公网地址，或在前面加一层隧道。", "Only this machine can reach that address, so a provider's server cannot call it. Enter a public address, or put a tunnel in front.");
  }
  if (https && /^http:/i.test(value)) {
    return tr("X 只接受 https 回调地址。请填 https 域名，或在前面加一层隧道（Cloudflare Tunnel、Tailscale Funnel、frp）。", "X accepts only an https callback. Use an https domain, or put a tunnel in front (Cloudflare Tunnel, Tailscale Funnel, frp).");
  }
  return null;
}

/** What a personal account reads stays on full-access devices, so it never goes to the bot's chats. */
export const deliveryOf = (kind: TelegramSourceKind, bot: Pick<TelegramView, "configured" | "chats">): SourceWatch["delivery"] =>
  kind === "channel" && bot.configured && bot.chats.some((chat) => chat.private) ? "telegram" : "none";

/** A new mail account for the host. `typed` is the password as it was typed, because the form trims its values. */
export const mailAccount = ({ provider, label, email, password, imap, smtp }: Record<string, string>, typed: string) => ({
  type: "account-add",
  provider,
  label: label || undefined,
  email,
  // A field that is hidden now may still hold what was typed for another provider.
  password: password === undefined ? undefined : typed,
  imap: imap ? { host: imap, port: 993 } : undefined,
  smtp: smtp ? { host: smtp, port: 465 } : undefined,
});

/**
 * Asks the host again and again, but only while the node is on the page. Both listeners return whether to
 * go on, so one lost answer need not end a wait whose code is still on screen. The returned function ends
 * the wait, and with it an answer that is already on its way.
 */
export function follow<T>(node: Node, ask: () => Promise<T>, heard: (answer: T) => boolean, failed: (err: unknown) => boolean, every = 2500): () => void {
  let live = true;
  let timer: Timer | undefined;
  const wanted = () => live && node.isConnected;
  const turn = async () => {
    if (!wanted()) return;
    let more: boolean;
    try {
      const answer = await ask();
      if (!wanted()) return;
      more = heard(answer);
    } catch (err) {
      if (!wanted()) return;
      more = failed(err);
    }
    if (more && live) timer = setTimeout(turn, every);
  };
  timer = setTimeout(turn, every);
  return () => {
    live = false;
    clearTimeout(timer);
  };
}

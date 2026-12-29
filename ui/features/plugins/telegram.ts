import "./plugins.css";
import type { TelegramView } from "../../../src/telegram-plugin";
import { api } from "../../core/connection";
import { h, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { confirmed, form, group, line, lines, outside, type Loaded } from "../../core/kit";
import { problem } from "./rules";
import { scan } from "./scan";
import { blocks, warning } from "./shared";
import { ownAccount } from "./telegram-account";
import { BOT, compare, feeds } from "./telegram-sources";

export const telegram: Section = {
  id: "telegram",
  group: "plugins",
  title: () => "Telegram",
  when: (meta) => meta.plugins.telegram === true && meta.you.scope === "full",
  mount(host) {
    // The bot, the sources and the account ask for themselves, so a slow answer from Telegram holds up only its own part.
    const [bot, sources, own, watches] = [h("div"), h("div"), h("div"), h("div")];
    host.append(bot, sources, own, watches, compare());

    const chat = ({ id, private: alone }: TelegramView["chats"][number]) =>
      line(
        id,
        alone ? tr("私聊", "Private chat") : tr("群聊（不会回应）", "Group (never answered)"),
        confirmed("small danger", tr("断开", "Disconnect"), tr("它发来的消息不再处理，再点一次", "Ignored from then on. Press again"), async () => {
          await api(BOT, { body: { type: "chat-remove", chat: id } });
          await bridge.reload();
        }),
      );
    const bridge: Loaded = blocks(bot, () => api<TelegramView>(BOT), ({ configured, bot: who, chats, problem: missing }) => [
      !!missing && { key: "problem", sig: missing, make: () => warning(problem(missing)) },
      configured
        ? {
            key: "scan",
            sig: "",
            make: () => scan({ title: tr("连接一个聊天", "Connect a chat"), hint: tr("用手机相机扫码。Telegram 会打开和机器人的对话，按「开始」就连上了。", "Scan with the phone camera. Telegram opens the chat with your bot; press Start to connect it."), path: BOT, done: () => bridge.reload() }),
          }
        : {
            key: "token",
            sig: "",
            make: () =>
              group(
                tr("机器人", "Bot"),
                tr("在 Telegram 里找 @BotFather，发送 /newbot，把得到的令牌粘贴到这里。令牌加密保存在这台主机上，不会再显示出来。", "In Telegram, open @BotFather, send /newbot and paste the token it gives you. It is stored encrypted on this host and never shown again."),
                h("p", "", outside("https://t.me/BotFather", tr("打开 @BotFather", "Open @BotFather"))),
                form([{ name: "token", label: tr("机器人令牌", "Bot token"), type: "password", placeholder: "123456789:AAH…" }], tr("保存并验证", "Save and check"), async ({ token }) => {
                  await api(BOT, { body: { type: "token", token } });
                  await bridge.reload();
                }),
              ),
          },
      {
        key: "chats",
        sig: JSON.stringify([who, chats]),
        make: () => group(tr("已连接的聊天", "Connected chats"), who ? tr(`机器人 @${who.username}`, `Bot @${who.username}`) : "", chats.length ? lines(...chats.map(chat)) : h("p", "hint", tr("还没有连接聊天。", "No chat is connected yet."))),
      },
    ]);
    const feed = feeds(sources, watches);
    const account = ownAccount(own, feed.reload);
    return {
      destroy() {
        bridge.destroy();
        feed.destroy();
        account.destroy();
      },
    };
  },
};

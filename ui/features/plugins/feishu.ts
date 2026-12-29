import "./plugins.css";
import type { FeishuView } from "../../../src/feishu";
import { api } from "../../core/connection";
import { h, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { confirmed, form, group, line, lines, outside, type Loaded } from "../../core/kit";
import { problem } from "./rules";
import { scan } from "./scan";
import { address, blocks, copyLine, warning } from "./shared";

const PATH = "/v1/market/feishu";

export const feishu: Section = {
  id: "feishu",
  group: "plugins",
  title: () => tr("飞书", "Feishu"),
  when: (meta) => meta.plugins.feishu === true && meta.you.scope === "full",
  mount(host) {
    const view: Loaded = blocks(host, () => api<FeishuView>(PATH), ({ configured, bot, users, webhookUrl, redirectUrl, verification, problem: missing, publicUrl, reach, pinnedByEnv }) => {
      const where = { publicUrl, reach, pinnedByEnv };
      const either = verification ? tr("留空就保留已经保存的。", "Leave it empty to keep the saved one.") : tr("这一项和另一项至少填一个，否则收不到消息。", "Fill in this one or the other, or no message is accepted.");
      return [
        !!missing && { key: "problem", sig: missing, make: () => warning(problem(missing)) },
        {
          key: "app",
          sig: JSON.stringify([bot?.name, verification]),
          make: () =>
            group(
              tr("应用", "App"),
              bot ? tr(`机器人：${bot.name}`, `Bot: ${bot.name}`) : tr("飞书的机器人就是一个应用。在飞书开放平台建一个自建应用，开启机器人能力，再把凭证填在这里。", "A Feishu bot is an app. Create a custom app on the Feishu open platform, turn on its bot capability, then enter its credentials here."),
              h("p", "", outside("https://open.feishu.cn/app", tr("打开飞书开放平台", "Open the Feishu open platform"))),
              form(
                [
                  { name: "appId", label: "App ID", placeholder: "cli_a1b2c3d4e5f6g7h8" },
                  { name: "appSecret", label: "App Secret", type: "password" },
                  { name: "verificationToken", label: "Verification Token", type: "password", optional: true, hint: either },
                  { name: "encryptKey", label: "Encrypt Key", type: "password", optional: true, hint: either },
                ],
                tr("保存并验证", "Save and check"),
                async ({ appId, appSecret, verificationToken, encryptKey }) => {
                  await api(PATH, { body: { type: "save-app", appId, appSecret, verificationToken: verificationToken || undefined, encryptKey: encryptKey || undefined } });
                  await view.reload();
                },
              ),
            ),
        },
        {
          key: "address",
          sig: JSON.stringify([where, webhookUrl, redirectUrl]),
          make: () =>
            address(
              where,
              PATH,
              () => view.reload(),
              false,
              copyLine(tr("事件订阅地址", "Event subscription URL"), webhookUrl, tr("填到开放平台的「事件与回调」，并订阅 im.message.receive_v1。", "Goes under Events and Callbacks on the open platform. Subscribe to im.message.receive_v1 there.")),
              copyLine(tr("重定向 URL", "Redirect URL"), redirectUrl, tr("填到开放平台的「安全设置 → 重定向 URL」，扫码后会跳回这里。", "Goes under Security Settings → Redirect URLs. The scan comes back here.")),
            ),
        },
        {
          key: "scan",
          sig: String(configured),
          make: () =>
            scan({
              title: tr("绑定我的飞书账号", "Link my Feishu account"),
              hint: tr("用飞书扫码，在手机上批准。只有绑定过的账号能和 VicBot 对话。", "Scan with Feishu and approve on the phone. Only linked accounts can talk with VicBot."),
              blocked: !configured && tr("先在上面填好应用的 App ID 和 App Secret 并保存，然后就能扫码绑定。", "First save the app's App ID and App Secret above. Then you can link your account by scanning."),
              path: PATH,
              done: () => view.reload(),
            }),
        },
        {
          key: "users",
          sig: JSON.stringify(users),
          make: () =>
            group(
              tr("已绑定的账号", "Linked accounts"),
              "",
              users.length
                ? lines(
                    ...users.map(({ name, openId }) =>
                      line(
                        name,
                        openId,
                        confirmed("small danger", tr("解除绑定", "Unlink"), tr("之后不能再和 VicBot 对话，再点一次", "Ends its access. Press again"), async () => {
                          await api(PATH, { body: { type: "unbind", openId } });
                          await view.reload();
                        }),
                      ),
                    ),
                  )
                : h("p", "hint", tr("还没有绑定账号。", "No account is linked yet.")),
            ),
        },
      ];
    });
    return view;
  },
};

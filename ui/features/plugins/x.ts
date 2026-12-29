import "./plugins.css";
import type { XView } from "../../../src/x";
import { api } from "../../core/connection";
import { h, patch, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { confirmed, form, group, line, lines, outside, type Loaded } from "../../core/kit";
import { problem } from "./rules";
import { scan } from "./scan";
import { address, blocks, copyLine, fold, warning } from "./shared";

const PATH = "/v1/market/x";

export const x: Section = {
  id: "x",
  group: "plugins",
  title: () => "X",
  when: (meta) => meta.plugins.x === true && meta.you.scope === "full",
  mount(host) {
    const compose = () => {
      const sent = h("p", "hint");
      sent.role = "status";
      const node = form([{ name: "text", label: tr("内容", "Text"), rows: 3, maxLength: 2000, placeholder: tr("要发到 X 的内容", "What to post on X") }], tr("发送到 X", "Post to X"), async ({ text }) => {
        sent.replaceChildren();
        const { url } = await api<{ url: string }>(PATH, { body: { type: "post", text } });
        node.reset();
        sent.append(tr("已发布：", "Posted: "), outside(url, url));
      });
      return group(tr("发一条帖子", "Post something"), "", node, sent);
    };

    // The address has a block of its own, so saving it does not empty a client secret typed beside it.
    const callback = h("div");
    const setup = (open: boolean) =>
      Object.assign(
        fold(
          tr("管理员设置 · X 应用与回调地址", "Administrator settings · X app and callback"),
          h("p", "hint", tr("在 X 开发者后台建一个 OAuth 2.0 应用（公开客户端就行），登记下面的回调地址，再把 Client ID 填在这里。", "Create an OAuth 2.0 app in the X developer portal (a public client is enough), register the callback below there, then enter its client ID here.")),
          h("p", "", outside("https://developer.x.com/en/portal/dashboard", tr("打开 X 开发者后台", "Open the X developer portal"))),
          form(
            [
              { name: "clientId", label: "Client ID" },
              { name: "clientSecret", label: "Client Secret", type: "password", optional: true, hint: tr("公开客户端没有这一项。留空就保留已经保存的。", "A public client has none. Leave it empty to keep the saved one.") },
            ],
            tr("保存", "Save"),
            async ({ clientId, clientSecret }) => {
              await api(PATH, { body: { type: "save-client", clientId, clientSecret: clientSecret || undefined } });
              await view.reload();
            },
          ),
          callback,
        ),
        { open },
      );

    const view: Loaded = blocks(host, () => api<XView>(PATH), ({ configured, connected, user, callbackUrl, scopes, problem: missing, publicUrl, reach, pinnedByEnv }) => {
      const where = { publicUrl, reach, pinnedByEnv };
      const local = reach === "loopback";
      patch(callback, [
        {
          key: "address",
          sig: JSON.stringify([where, callbackUrl]),
          make: () => address(where, PATH, () => view.reload(), true, copyLine(tr("回调地址", "Callback URL"), callbackUrl, tr(`必须和开发者后台登记的完全一致。权限只需要 ${scopes.join("、")}。`, `Has to match the one registered in the portal exactly. The only permissions needed are ${scopes.join(", ")}.`))),
        },
      ]);
      return [
        !!missing && { key: "problem", sig: missing, make: () => warning(problem(missing)) },
        connected && {
          key: "account",
          sig: JSON.stringify(user),
          make: () =>
            group(
              tr("账号", "Account"),
              "",
              lines(
                line(
                  user ? `@${user.username}` : tr("已连接", "Connected"),
                  user?.name,
                  confirmed("small danger", tr("断开账号", "Disconnect"), tr("之后不能发帖，再点一次", "Posting stops. Press again"), async () => {
                    await api(PATH, { body: { type: "disconnect" } });
                    await view.reload();
                  }),
                ),
              ),
            ),
        },
        connected
          ? { key: "post", sig: "", make: compose }
          : {
              key: "scan",
              sig: `${configured}${local}`,
              make: () =>
                scan({
                  title: tr("连接 X 账号", "Connect an X account"),
                  hint: local ? tr("现在的回调地址只有本机能访问，所以不能用手机扫码。请在运行 VicBot 的电脑上打开授权页。", "The callback address works on this machine only, so a phone cannot scan. Open the approval page on the computer running VicBot.") : tr("用手机扫码，在 X 里批准。", "Scan with the phone and approve in X."),
                  blocked: !configured && tr("需要管理员先设置下面的 X 应用，然后就能连接账号。", "The host's administrator has to set up the X app below first."),
                  localOnly: local,
                  path: PATH,
                  done: () => view.reload(),
                }),
            },
        { key: "setup", sig: "", make: () => setup(!configured) },
      ];
    });
    return view;
  },
};

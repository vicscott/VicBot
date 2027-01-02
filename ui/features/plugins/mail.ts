import "./plugins.css";
import type { MailAccountView, MailProvider, MailScanView } from "../../../src/mailbox";
import { api } from "../../core/connection";
import { h, toast, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { action, confirmed, form, group, line, lines, outside, type Loaded } from "../../core/kit";
import { data } from "../../core/store";
import { mailAccount } from "./rules";
import { scan } from "./scan";
import { blocks, fold, gone } from "./shared";

export const MAIL = "/v1/mail";
export interface MailView {
  installed: boolean;
  accounts: MailAccountView[];
  outlookReady: boolean;
  /** Sign-ins still waiting for a phone. */
  scans?: MailScanView[];
}

type Typed = Exclude<MailProvider, "qq-oauth">;
/** Each provider's name, and what it wants before an account can be added. */
const PROVIDER: Record<Typed, () => [string, string]> = {
  qq: () => [tr("QQ 邮箱", "QQ Mail"), tr("先在 QQ 邮箱里开启 IMAP。密码填授权码，不是登录密码。", "Turn on IMAP in QQ Mail first. The password is an authorization code, not the one you sign in with.")],
  gmail: () => ["Gmail", tr("先开启两步验证。密码填应用专用密码。", "Turn on two-step verification first. The password is an app password.")],
  proton: () => ["Proton Mail", tr("通过这台主机上的 Proton Mail Bridge 收发，需要付费方案。密码填 Bridge 显示的那个，不是 Proton 账户密码；Bridge 的端口保持 1143 和 1025。", "Goes through Proton Mail Bridge on this host, which needs a paid plan. The password is the one Bridge shows, not your Proton password. Keep Bridge's ports 1143 and 1025.")],
  net163: () => [tr("163 邮箱", "163 Mail"), tr("先开启 IMAP/SMTP。密码填客户端授权密码。", "Turn on IMAP/SMTP first. The password is a client authorization password.")],
  net126: () => [tr("126 邮箱", "126 Mail"), tr("先开启 IMAP/SMTP。密码填客户端授权密码。", "Turn on IMAP/SMTP first. The password is a client authorization password.")],
  outlook: () => ["Outlook / Microsoft 365", tr("优先用上方的微软扫码连接。已在主机登录的账号可以直接添加。", "Use Microsoft sign-in above. If already signed in on the host, add that account here.")],
  custom: () => [tr("其他邮箱（IMAP）", "Another mailbox (IMAP)"), tr("填服务商给的 IMAP 和 SMTP 主机，端口用 993 和 465。密码一般是授权码或应用专用密码。", "Enter the IMAP and SMTP hosts your provider gives; the ports are 993 and 465. The password is usually an authorization code or app password.")],
};
export const providerName = (provider: string): string => (provider === "qq-oauth" ? tr("腾讯 Agent Mail", "Tencent Agent Mail") : (PROVIDER[provider as Typed]?.()[0] ?? provider));

export const mail: Section = {
  id: "mail",
  group: "plugins",
  title: () => tr("邮箱", "Mail"),
  // The host keeps mail from a read-only device.
  when: (meta) => meta.plugins.mail === true && meta.you.scope !== "notify",
  mount(host) {
    const full = data.meta!.you.scope === "full";
    const send = (body: object) => api(MAIL, { body });

    const account = ({ id, provider, label, email }: MailAccountView) => {
      const name = label || email;
      const by = providerName(provider);
      const run = async (type: string) => {
        try {
          await send({ type, account: id });
        } catch (err) {
          // Another device may have removed the account meanwhile.
          await view.reload();
          throw gone(err);
        }
      };
      return line(
        name,
        // A name often contains the provider or the address already.
        [!name.toLowerCase().includes(by.toLowerCase()) && by, email !== name && email].filter(Boolean).join(" · "),
        full &&
          action("small", tr("测试", "Test"), async () => {
            await run("test");
            toast(tr(`${name} 连接正常`, `${name} works`));
          }),
        full &&
          confirmed("small danger", tr("移除", "Remove"), tr("再点一次移除", "Press again to remove"), async () => {
            await run("account-remove");
            await view.reload();
          }),
      );
    };

    const add = () => {
      const needs = h("p", "hint");
      const password = ({ provider }: Record<string, string>) => provider !== "outlook";
      const hosts = ({ provider }: Record<string, string>) => provider === "custom";
      const node = form(
        [
          { name: "provider", label: tr("服务商", "Provider"), options: (Object.keys(PROVIDER) as Typed[]).map((key) => [key, PROVIDER[key]()[0]]) },
          { name: "email", label: tr("邮箱地址", "Email address"), type: "email", when: password },
          { name: "password", label: tr("授权码或应用专用密码", "Authorization code or app password"), type: "password", when: password },
          { name: "imap", label: tr("IMAP 主机", "IMAP host"), placeholder: "imap.example.com", when: hosts },
          { name: "smtp", label: tr("SMTP 主机", "SMTP host"), placeholder: "smtp.example.com", when: hosts },
          { name: "label", label: tr("显示名称", "Name to show"), optional: true },
        ],
        tr("添加账号", "Add account"),
        async (values) => {
          await send(mailAccount(values, (node.elements.namedItem("password") as HTMLInputElement).value));
          toast(tr("账号已添加", "Account added"));
          await view.reload();
        },
      );
      const provider = node.elements.namedItem('provider') as HTMLSelectElement;
      const address = node.elements.namedItem('email') as HTMLInputElement;
      const secret = node.elements.namedItem('password') as HTMLInputElement;
      const domains:Record<string,Typed> = {'qq.com':'qq','foxmail.com':'qq','gmail.com':'gmail','googlemail.com':'gmail','163.com':'net163','126.com':'net126','proton.me':'proton','protonmail.com':'proton','pm.me':'proton'};
      let manual = false;
      provider.onchange = () => { manual = true; secret.value = ''; };
      address.addEventListener('input',()=>{
        if (manual) return;
        const domain=address.value.trim().split('@')[1]?.toLowerCase() ?? '';
        const guessed=Object.hasOwn(domains,domain) ? domains[domain] : undefined;
        if (guessed && guessed!==provider.value) { provider.value=guessed; secret.value=''; }
      });
      const explain = () => {
        const key=provider.value as Typed;
        needs.replaceChildren(PROVIDER[key]()[1]);
        if(key==='gmail') needs.append(' ',outside('https://myaccount.google.com/apppasswords',tr('获取应用专用密码','Get an app password')));
        if(key==='proton') needs.append(' ',outside('https://proton.me/mail/bridge',tr('获取 Bridge','Get Bridge')));
      };
      node.addEventListener('input',explain);
      explain();
      secret.closest('label')?.before(needs);
      return group(tr('添加已有邮箱', 'Add an existing mailbox'), '', node);
    };

    const view: Loaded = blocks(host, () => api<MailView>(MAIL), ({ accounts, outlookReady, scans }) => {
      const signIn = (provider: MailScanView["provider"], title: string, hint: string, blocked?: string | false) => scan({ title, hint, path: MAIL, provider, blocked, open: scans?.findLast((offer) => offer.provider === provider), done: () => view.reload() });
      return [
        {
          key: "accounts",
          sig: JSON.stringify(accounts),
          make: () => group(tr("邮箱账号", "Accounts"), tr("VicBot 可以读取、搜索、标记、移动和发送这些邮箱里的邮件。", "VicBot can read, search, mark, move and send mail in these."), accounts.length ? lines(...accounts.map(account)) : h("p", "hint", tr("还没有账号。", "No accounts yet."))),
        },
        full && {
          key: "scan",
          sig: String(outlookReady),
          make: () =>
            group(
              tr("扫码连接", "Connect by scanning"),
              tr("在手机上打开授权页并确认，不用输入密码。", "Approve on your phone, without typing a password."),
              signIn("qq-oauth", providerName("qq-oauth"), tr("微信扫码开通一个独立的 Agent Mail 地址，不是你的 QQ 邮箱。要读自己的 QQ 邮箱，请在下面用授权码添加。", "WeChat opens a separate Agent Mail address for you; it is not your QQ Mail inbox. To read your own QQ Mail, add it below with an authorization code.")),
              signIn("outlook", "Outlook / Microsoft 365", tr("扫码后在手机上打开微软的登录页，输入显示的码并批准。", "Scan, open Microsoft's sign-in page on the phone, then enter the code shown and approve."), !outlookReady && tr("需要管理员先填写下面的 Microsoft 应用，然后就能扫码。", "The host's administrator has to fill in the Microsoft app below first.")),
              !outlookReady &&
                fold(
                  tr("管理员设置 · Microsoft 应用", "Administrator settings · Microsoft app"),
                  h("p", "hint", tr("在 Azure 门户注册一个应用：Microsoft Entra ID → 应用注册 → 新注册。在「身份验证」里把「允许公共客户端流」设为是，在「API 权限」里加上 User.Read、Mail.ReadWrite、Mail.Send 和 Calendars.ReadWrite，最后复制「应用程序（客户端）ID」。", "Register an app in the Azure portal: Microsoft Entra ID → App registrations → New registration. Under Authentication set Allow public client flows to Yes, under API permissions add User.Read, Mail.ReadWrite, Mail.Send and Calendars.ReadWrite, then copy the Application (client) ID.")),
                  h("p", "", outside("https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade", tr("打开 Azure 门户", "Open the Azure portal"))),
                  form([{ name: "clientId", label: tr("应用程序（客户端）ID", "Application (client) ID"), placeholder: "00000000-0000-0000-0000-000000000000" }], tr("保存并启用扫码", "Save and enable scanning"), async ({ clientId }) => {
                    await send({ type: "outlook-client", clientId });
                    await view.reload();
                  }),
                ),
            ),
        },
        full && { key: "add", sig: "", make: add },
      ];
    });
    return view;
  },
};

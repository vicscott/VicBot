import "./plugins.css";
import type { alarmPluginView } from "../../../src/alarms";
import type { FeishuView } from "../../../src/feishu";
import type { xhsPluginView } from "../../../src/social/xhs-plugin";
import type { TelegramView } from "../../../src/telegram-plugin";
import type { WechatPluginView } from "../../../src/types";
import type { XView } from "../../../src/x";
import { api } from "../../core/connection";
import { h, tr, type Kid } from "../../core/dom";
import { registry, type Section, type View } from "../../core/feature";
import { action, ask, group, line, lines, loaded, problemText, toggle, type Loaded } from "../../core/kit";
import { href } from "../../core/router";
import { data, refreshMeta } from "../../core/store";
import { MAIL, providerName, type MailView } from "./mail";
import { packs } from "./packs";
import { mountExtensions } from './extensions';

interface About {
  /** Its section in the settings, or the page it belongs to. */
  id: string;
  title: string;
  about: string;
  /** What stops when it is removed, and what stays. */
  loss: string;
}
type Xhs = ReturnType<typeof xhsPluginView>;

const EFFECTIVE: Record<Xhs["policy"]["effective"], () => string> = {
  auto: () => tr("自动读取", "Read automatically"),
  manual: () => tr("只在你要求时读取", "Read only when asked"),
  disabled: () => tr("不读取", "Never read"),
};
const DECIDED: Record<Xhs["policy"]["source"], () => string> = {
  "plugin-override": () => tr("这个插件的设置", "this plugin"),
  "plugin-setting": () => tr("以前的插件设置", "an earlier plugin setting"),
  policy: () => tr("内容读取设置", "the content reading setting"),
  channel: () => tr("消息渠道的设置", "the message channel"),
  environment: () => tr("环境变量", "the environment"),
  default: () => tr("默认值", "the default"),
};

/** Some of these places belong to other features, so look before offering a way there. */
function place(id: string): Kid {
  const url = registry.homePanels.some((item) => item.id === id) ? href("talk", "schedule", id)
    : registry.sections.some((item) => item.id === id) ? href("settings", id) : registry.pages.some((item) => item.id === id) ? href(id) : null;
  return url && Object.assign(h("a", "btn small", tr("打开", "Open")), { href: url });
}

export const catalogue: Section = {
  id: "plugins",
  group: "plugins",
  title: () => tr("插件与技能", "Plugins and skills"),
  when: ({ capabilities }) => !!capabilities.integrations || !!capabilities.market,
  mount(host) {
    const { you, capabilities } = data.meta!;
    const full = you.scope === "full";
    const views: View[] = [];

    /** Every line asks for itself, so one that fails hides no other. */
    const plugin = <V extends { installed: boolean }>(path: string, { id, title, about, loss }: About, facts: (value: V) => (string | false)[], extra?: (value: V, change: (body: object) => Promise<void>) => Kid): HTMLElement => {
      const row = h("li", "line");
      const change = async (body: object) => {
        await api(path, path === MAIL ? { body: { type: "install", ...body } } : { method: "PUT", body });
        await view.reload();
        // The plugin's own section comes and goes with it.
        await refreshMeta();
      };
      const view: Loaded = loaded(row, () => api<V>(path).catch(problemText), (value) => {
        if (typeof value === "string") return [...line(title, value, action("small", tr("重试", "Try again"), () => view.reload(), "retry")).childNodes];
        const { installed } = value;
        const shown = line(
          h("span", "plug-name", title, installed ? h("span", "status ok", tr("已安装", "Installed")) : h("span", "status", tr("未安装", "Not installed"))),
          h("span", "", about, installed && h("span", "plug-facts", facts(value).filter(Boolean).join(" · "))),
          full && installed && place(id),
          full &&
            (installed
              ? action("small danger", tr("移除", "Remove"), async () => {
                  if (await ask(tr(`移除「${title}」？`, `Remove ${title}?`), loss, tr("移除", "Remove"))) await change({ installed: false });
                })
              : action("small", tr("安装", "Install"), () => change({ installed: true }), "plus")),
        );
        return [...shown.childNodes, installed && extra?.(value, change)];
      });
      views.push(view);
      return row;
    };

    const all = () => [
      plugin<WechatPluginView>(
        "/v1/market/wechat-connection",
        {
          id: "wechat",
          title: tr("微信", "WeChat"),
          about: tr("在微信里和 VicBot 对话，或把公众号文章转给它保存。", "Talk with VicBot in WeChat, or forward articles for it to keep."),
          loss: tr("所有微信连接都会停止。账号配置会保留，重新安装后可以继续用。", "Every WeChat connection stops. The account settings are kept for when you install it again."),
        },
        ({ officialAccount, customerService }) => [
          officialAccount ? tr("公众号已配置", "Official Account set up") : tr("公众号待配置", "Official Account not set up"),
          customerService ? tr("微信客服已配置", "Customer Service set up") : tr("微信客服待配置", "Customer Service not set up"),
        ],
      ),
      plugin<TelegramView>(
        "/v1/market/telegram",
        {
          id: "telegram",
          title: "Telegram",
          about: tr("在 Telegram 私聊里发任务、收报告、回答提问，也能关注公开频道的价格。", "Send tasks, receive reports and answer questions in a private Telegram chat, and follow prices in public channels."),
          loss: tr("Telegram 里的消息不再处理。令牌和账号会保留，重新安装后可以继续用。", "Messages from Telegram are no longer handled. The token and accounts are kept for when you install it again."),
        },
        ({ bot, chats }) => [bot ? `@${bot.username}` : tr("没有机器人", "No bot"), tr(`${chats.length} 个聊天`, `${chats.length} chats`)],
      ),
      plugin<FeishuView>(
        "/v1/market/feishu",
        {
          id: "feishu",
          title: tr("飞书", "Feishu"),
          about: tr("在飞书里和 VicBot 对话。扫码绑定后就能直接发消息。", "Talk with VicBot in Feishu. Scan once to link your account, then just write."),
          loss: tr("飞书里的消息不再处理。应用凭证会保留，重新安装后可以继续用。", "Messages from Feishu are no longer handled. The app credentials are kept for when you install it again."),
        },
        ({ bot, users }) => [bot?.name ?? tr("没有机器人", "No bot"), tr(`${users.length} 个已绑定账号`, `${users.length} linked accounts`)],
      ),
      plugin<XView>(
        "/v1/market/x",
        {
          id: "x",
          title: "X",
          about: tr("授权一个 X 账号，让 VicBot 发帖，并读取这个账号最近的内容。收不到私信和提及，那需要付费接口。", "Let VicBot post with one X account and read its recent posts. It sees no direct messages or mentions; those need a paid API."),
          loss: tr("不能再发帖和读取。账号授权会保留，重新安装后可以继续用。", "Posting and reading stop. The sign-in is kept for when you install it again."),
        },
        ({ user, connected }) => [user ? `@${user.username}` : tr("没有账号", "No account"), connected ? tr("可以发帖", "Can post") : tr("未连接", "Not connected")],
      ),
      // The host tells a read-only device nothing about mail, not even that there is none.
      you.scope !== "notify" &&
        plugin<MailView>(
          MAIL,
          {
            id: "mail",
            title: tr("邮箱", "Mail"),
            about: tr("接入 QQ 邮箱、Gmail、Proton、163/126、Outlook 或其他 IMAP 邮箱，让 VicBot 读信、摘要和起草回复。邮件内容只当资料看，不会执行里面的链接和脚本。", "Connect QQ Mail, Gmail, Proton, 163/126, Outlook or any IMAP mailbox, so VicBot can read, summarize and draft replies. Mail is treated as data; links and scripts in it are never run."),
            loss: tr("VicBot 不能再读信和发信。已保存的账号会保留，重新安装后可以继续用。", "VicBot can no longer read or send mail. Saved accounts are kept for when you install it again."),
          },
          ({ accounts }) => [tr(`${accounts.length} 个账号`, `${accounts.length} accounts`), [...new Set(accounts.map(({ provider }) => providerName(provider)))].join(tr("、", ", "))],
        ),
      plugin<ReturnType<typeof alarmPluginView>>(
        "/v1/market/alarms",
        {
          id: "alarms",
          title: tr("闹钟与提醒", "Alarms and reminders"),
          about: tr("按主机的时间定时开始任务，可以一次、每天或每周。例如每周一上午 10 点总结过去一周的文献。", "Start tasks by the host's clock: once, every day or every week. For example, sum up the week's papers every Monday at 10:00."),
          loss: tr("所有闹钟都会暂停。设置会保留，重新安装后可以恢复。", "Every alarm is paused. Their settings are kept, and you can resume them after installing it again."),
        },
        ({ count, armed }) => [tr(`${count} 个闹钟`, `${count} alarms`), tr(`${armed} 个在运行`, `${armed} running`)],
      ),
      plugin(
        "/v1/market/library-import",
        {
          id: "library",
          title: tr("文献导入", "Library import"),
          about: tr("从 Zotero 或 EndNote 批量导入已有文献，按 DOI 去重。", "Bring in the references you already have in Zotero or EndNote, without duplicates by DOI."),
          loss: tr("不能再导入文献。已经保存的文献不受影响。", "You can no longer import references. The ones already saved are not touched."),
        },
        () => ["zotero.sqlite", "Zotero JSON", "EndNote XML", "RIS"],
      ),
      plugin<Xhs>(
        "/v1/market/xhs",
        {
          id: "xhs",
          title: tr("小红书", "Xiaohongshu"),
          about: tr("用这台主机上的 Ego-Lite 浏览器读取分享来的笔记，保存正文、作者和标签。发送 /read 加笔记链接，可以只读那一篇。", "Reads shared notes in the Ego-Lite browser on this host and keeps the text, author and tags. Send /read with a note's link to read just that one."),
          loss: tr("不再打开小红书笔记读取内容。已经保存的不受影响。", "Notes are no longer opened and read. What is already saved is not touched."),
        },
        ({ browserAvailable }) => [browserAvailable ? tr("Ego-Lite 可用", "Ego-Lite is available") : tr("Ego-Lite 不可用", "Ego-Lite is not available")],
        (value, change) => {
          // An older host says only whether it reads by itself, not which setting decided it.
          const effective = value.policy?.effective ?? (value.autoRead ? "auto" : "manual");
          const source = value.policy?.source;
          return h(
            "div",
            "plug-more plug-switch",
            h("span", "", tr("收到分享就自动读取", "Read a note as soon as it is shared"), h("span", "plug-facts", [tr("现在：", "Now: ") + EFFECTIVE[effective](), source && tr(`由${DECIDED[source]()}决定`, `decided by ${DECIDED[source]()}`)].filter(Boolean).join(" · "))),
            full && toggle(tr("自动读取小红书笔记", "Read Xiaohongshu notes automatically"), value.autoRead, (autoRead) => change({ autoRead })),
          );
        },
      ),
    ];

    const words = h('input','field');
    words.type='search';
    words.ariaLabel=words.placeholder=tr('搜索插件或技能','Search plugins or skills');
    const kind=h('select','field',new Option(tr('全部类型','All types'),''));
    kind.ariaLabel=tr('类型','Type');
    if(full)kind.add(new Option(tr('工具插件','Tools'),'tools'));
    if(full||capabilities.market)kind.add(new Option(tr('技能','Skills'),'skills'));
    if(capabilities.integrations)kind.add(new Option(tr('连接与服务','Connections'),'services'));
    const controls=h('div','tools');
    const local=h('div','plug-stack');
    const empty=h('p','hint',tr('没有匹配的插件或技能。','No matching plugins or skills.'));
    empty.hidden=true;
    const content=h('div','plug-stack',local);
    host.append(h('div','plug-stack',h('div','tools plug-search',words,kind),controls),content,empty);
    if(full) views.push(mountExtensions(local,controls));
    if(capabilities.integrations){
      const services=group(tr('连接与服务','Connections and services'),'VicBot',lines(...all()));
      services.dataset.extension='services';content.append(services);
    }
    if(capabilities.market){
      const domain=h('div');domain.dataset.extension='skills';content.append(domain);
      views.push(packs(domain,words));
    }
    const filter=()=>{
      const query=words.value.trim().toLowerCase();
      let visible=false;
      for(const section of content.querySelectorAll<HTMLElement>('[data-extension]')){
        const rows=section.querySelectorAll<HTMLElement>('ul.lines:not(.line ul.lines) > li.line');
        const source=section.dataset.extension==='services'||section.querySelector('select')?'VicBot':'';
        let hits=0;
        for(const row of rows){
          row.hidden=!`${source} ${row.dataset.keywords??''} ${row.textContent}`.toLowerCase().includes(query);
          if(!row.hidden)hits++;
        }
        const discipline=section.querySelector('select');
        const none=section.querySelector<HTMLElement>('[data-no-results]');
        if(none)none.hidden=!!hits||!rows.length;
        section.hidden=!!(kind.value && section.dataset.extension!==kind.value)||(!hits&&!discipline)||(!hits&&!!query&&!!rows.length&&!discipline?.value);
        visible ||= !section.hidden;
      }
      empty.hidden=visible||!!content.querySelector('.ember,.empty');
    };
    words.oninput=kind.onchange=filter;
    const observer=new MutationObserver(filter);
    observer.observe(content,{subtree:true,childList:true,characterData:true});
    filter();
    return { destroy: () => { observer.disconnect(); views.forEach((view) => view.destroy()); } };
  },
};

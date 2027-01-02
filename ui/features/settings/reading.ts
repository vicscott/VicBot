import type { ContentPolicyMode, ContentPolicyPatch, ContentPolicySource, ContentPolicyView } from "../../../src/content-policy";
import type { ReadingHandoffView } from "../../../src/reading-handoff";
import { ACADEMIC_ACCESS_PATH, academicVerifiedAt, normalizeAcademicAccess } from "../../academic-access";
import { api } from "../../core/connection";
import { h, toast, tr } from "../../core/dom";
import type { Section, View } from "../../core/feature";
import { action, confirmed, form, group, line, lines, loaded, problemText, select, type Loaded } from "../../core/kit";
import { data } from "../../core/store";
import { go } from "../../core/router";

export const MODE: Record<ContentPolicyMode, () => string> = {
  inherit: () => tr("跟随默认", "Follow the default"),
  auto: () => tr("自动读取", "Read automatically"),
  manual: () => tr("我要求时才读", "Only when I ask"),
  disabled: () => tr("不读取", "Never read"),
};
export const SOURCE: Record<ContentPolicySource, () => string> = {
  "plugin-override": () => tr("它自己的设置", "its own setting"),
  "plugin-setting": () => tr("仍在生效的旧插件设置", "an older plugin setting that still applies"),
  policy: () => tr("内容读取设置", "content reading settings"),
  channel: () => tr("通道的设置", "the channel's setting"),
  environment: () => tr("主机的环境变量", "the host's environment"),
  default: () => tr("内置的默认值", "the built-in default"),
};
/** A host newer than this page may read more kinds. Those show under their own id. */
const READER: Record<string, () => string> = {
  "wechat-article": () => tr("公众号文章", "WeChat articles"),
  web: () => tr("网页与 PDF", "Web pages and PDFs"),
  xiaohongshu: () => tr("小红书笔记", "Xiaohongshu notes"),
  x: () => tr("X 帖子", "X posts"),
};

function mountPolicy(host: HTMLElement, full: boolean): View {
  const box = loaded(host, () => api<ContentPolicyView>("/v1/content/policy"), (view) => {
    const pick = (label: string, value: ContentPolicyMode, inherit: string, patch: (mode: ContentPolicyMode) => ContentPolicyPatch) => {
      const nameOf = (mode: ContentPolicyMode) => (mode === "inherit" ? inherit : MODE[mode]());
      if (!full) return h("span", "status", nameOf(value));
      return select(label, (Object.keys(MODE) as ContentPolicyMode[]).map((mode): [ContentPolicyMode, string] => [mode, nameOf(mode)]), value, async (mode) => {
        await api("/v1/content/policy", { method: "PUT", body: patch(mode) });
        await box.reload();
      });
    };
    return group(
      tr("分享进来的内容", "What gets shared with VicBot"),
      tr("收到文章、网页或笔记时，是自动读、等你要求再读，还是不读。", "Whether an article, page or note is read when it arrives, only when you ask, or never.") + (full ? "" : tr("要修改，请用有完全权限的设备。", " Use a device with full access to change this.")),
      lines(
        line(tr("默认", "Default"), tr("没有单独设置的来源都按它来。", "For every source without a setting of its own."), pick(tr("默认", "Default"), view.mode, tr("沿用各通道的设置", "Use each channel's setting"), (mode) => ({ mode }))),
        ...view.readers.map((reader) => {
          const name = READER[reader.id]?.() ?? reader.id;
          // The host decides what applies and why. Working it out again here could only disagree with it.
          const notes = [
            reader.plugin ? tr("来自插件。", "From a plugin.") : tr("内置。", "Built in."),
            tr(`现在是“${MODE[reader.effective]()}”，依据是${SOURCE[reader.source]()}。`, `Now “${MODE[reader.effective]()}”, from ${SOURCE[reader.source]()}.`),
            (reader.source === "default" || reader.source === "environment") && tr("通道另有设置时，以通道的为准。", "A channel with a setting of its own goes by that."),
          ];
          return line(name, notes.filter(Boolean).join(tr("", " ")), pick(name, reader.override, MODE.inherit(), (mode) => ({ readers: { [reader.id]: mode } })));
        }),
      ),
    );
  });
  return box;
}

function mountAccess(host: HTMLElement): View {
  // A failure is drawn like any other answer: publishers seen before must not stay as if they were current.
  const box: Loaded = loaded(host, () => api<unknown>(ACADEMIC_ACCESS_PATH).then(normalizeAcademicAccess).catch((err: Error) => err), (view) => {
    const title = tr("机构访问", "Institutional access");
    const refresh = action("", tr("刷新", "Refresh"), () => box.reload(), "retry");
    if (view instanceof Error) return group(title, "", h("p", "form-error", problemText(view)), h("div", "tools", refresh));
    const { available, busy, publishers } = view;
    const state = busy ? h("span", "status run", tr("检查中…", "Checking…")) : available ? h("span", "status ok", tr("可用", "Available")) : h("span", "status bad", tr("不可用", "Unavailable"));
    const revoke = confirmed("danger", tr("撤销复用授权", "Revoke reuse"), tr("再点一次撤销", "Press again to revoke"), async () => {
      await api(ACADEMIC_ACCESS_PATH, { method: "DELETE" });
      await box.reload();
      toast(tr("已撤销。", "Revoked."));
    });
    revoke.disabled = busy || !publishers.length;
    return group(
      title,
      tr("VicBot 上次在这台主机上确认能读哪些出版社。这是当时的结果，不代表现在还登录着。", "Which publishers VicBot last confirmed it could read from this host. It records that check and does not prove you are signed in now."),
      lines(
        line(
          tr("这台主机", "This host"),
          !available
            ? tr("没有启用机构访问。阅读照常进行，可以用摘要、公开来源，或者自己上传 PDF。", "Institutional access is not set up. Reading goes on with abstracts, public sources, or a PDF you upload.")
            : !publishers.length && tr("还没有确认过任何出版社。", "No publisher has been confirmed yet."),
          state,
        ),
        ...publishers.map((item) => line(item.host, tr(`上次确认：${academicVerifiedAt(item.lastVerifiedAt)}`, `Last confirmed: ${academicVerifiedAt(item.lastVerifiedAt)}`))),
      ),
      h("div", "tools", refresh, revoke),
      h("p", "hint", tr("撤销后，VicBot 不能再复用这台主机上的机构登录。浏览器和学校 SSO 的登录不受影响，存下的资料和笔记也不会删除。", "Once revoked, VicBot can no longer reuse institutional access on this host. Your browser and university SSO stay signed in, and saved papers and notes are kept.")),
      h("p", "hint", tr("要登录，请在 Ego-Lite 浏览器里完成，同一浏览器配置下的任务共用登录。不要在聊天或这里写账号、密码或验证码。", "Sign in through the Ego-Lite browser. Tasks on the same browser profile share it. Never write an account, password or code in chat or here.")),
    );
  });
  return box;
}

const HANDOFF_STATE: Record<ReadingHandoffView["state"], () => string> = {
  offered: () => tr("等待另一台设备", "Waiting for the other device"),
  redeemed: () => tr("已接续", "Continued"),
  revoked: () => tr("已撤销", "Revoked"),
  expired: () => tr("已过期", "Expired"),
};

function mountHandoff(host: HTMLElement): View {
  const active = h("div");
  const list = loaded(active, () => api<{ handoffs: ReadingHandoffView[] }>("/v1/readings/handoffs"), (view) => {
    if (!view.handoffs.length) return h("p", "hint", tr("没有接续记录。", "No handoffs yet."));
    return lines(
      ...view.handoffs.slice(0, 10).map((item) => {
        const revoke = item.state === "offered" || item.state === "redeemed"
          ? confirmed("small danger", tr("撤销", "Revoke"), tr("再点一次撤销", "Press again to revoke"), async () => {
              await api(`/v1/readings/handoff/${item.id}/revoke`, { body: {} });
              toast(tr("已撤销这次接续。", "The handoff is revoked."));
              await list.reload();
            })
          : null;
        return line(
          tr(`阅读 ${item.taskId}`, `Reading ${item.taskId}`),
          [HANDOFF_STATE[item.state](), item.sourceDevice, item.targetDevice && `→ ${item.targetDevice}`, item.stale && tr("来源已更新，需重新接续", "source changed; hand off again")].filter(Boolean).join(" · "),
          revoke,
        );
      }),
    );
  });
  const view = group(
    tr("从另一台设备接续阅读", "Continue a reading from another device"),
    tr("在原设备的文献页点“在另一台设备继续”，把得到的一次性接续码填在这里。接续的是原来的任务、来源和已作出的决定，不是新开一份阅读。", "On the original device, choose Continue on another device on the source page, then enter its one-time code here. You continue the same task, source and decisions rather than starting a copy."),
    form(
      [{ name: "code", label: tr("接续码", "Handoff code"), placeholder: "ABCD2345", maxLength: 16, autocomplete: "one-time-code" }],
      tr("接手阅读", "Continue reading"),
      async ({ code }) => {
        const result = await api<{ task: { id: string } }>("/v1/readings/handoff/redeem", { body: { code } });
        toast(tr("已接手这次阅读。", "This reading is now yours to continue."));
        go("open", result.task.id);
      },
    ),
    active,
  );
  host.append(view);
  return { destroy() { list.destroy(); } };
}

export const reading: Section = {
  id: "reading",
  group: "skills",
  title: () => tr("内容读取", "Reading"),
  mount(host) {
    const full = data.meta?.you.scope === "full";
    const top = h("div");
    host.append(top);
    const views = [mountPolicy(top, full)];
    if (data.meta?.you.scope !== "notify") {
      const handoff = h("div");
      host.append(handoff);
      views.push(mountHandoff(handoff));
    }
    if (full) {
      const bottom = h("div");
      host.append(bottom);
      views.push(mountAccess(bottom));
    }
    return { destroy: () => views.forEach((view) => view.destroy()) };
  },
};

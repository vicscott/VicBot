import { getLang, isDevMode, setDevMode, setLang, type Lang } from "../../i18n";
import { h, patch, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { action, choice, line, lines, toggle } from "../../core/kit";
import { changed, data, subscribe } from "../../core/store";
import { brightness, setBrightness, type Brightness } from "../../core/theme";
import { nativeAppVersion } from "../../update-install";

/** The browser offers this once, before any page of settings is open. */
let offer: (Event & { prompt(): Promise<unknown> }) | null = null;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  offer = event as typeof offer;
  changed();
});
window.addEventListener("appinstalled", () => {
  offer = null;
  changed();
});
const installApp = async () => {
  const asked = offer;
  offer = null;
  changed();
  await asked?.prompt();
};

export const general: Section = {
  id: "general",
  group: "app",
  title: () => tr("通用", "General"),
  mount(host) {
    const facts = h("div", "group");
    host.append(
      choice<Brightness>("theme", tr("明暗", "Brightness"), [["auto", tr("跟随系统", "System")], ["light", tr("日间", "Day")], ["dark", tr("夜间", "Night")]], brightness(), setBrightness),
      choice<Lang>("lang", tr("语言", "Language"), [["zh", "中文"], ["en", "English"]], getLang(), setLang),
      lines(line(tr("开发者模式", "Developer mode"), tr("在任务里显示原始日志、运行记录和可以直接修改的验收标准。", "Shows the raw log, the run records and an editable contract inside a task."), toggle(tr("开发者模式", "Developer mode"), isDevMode(), setDevMode))),
      facts,
    );
    const draw = () => {
      const { meta, online } = data;
      const device = meta?.you.device === "local" ? tr("本机", "This computer") : (meta?.you.device ?? "");
      const appVer = nativeAppVersion();
      patch(facts, [
        ...(offer ? [{ key: "install", sig: "", make: () => lines(line(tr("安装为应用", "Install as an app"), tr("让 VicBot 在自己的窗口里打开。", "Opens VicBot in a window of its own."), action("small", tr("安装", "Install"), installApp))) }] : []),
        {
          key: "host",
          sig: `${online}${meta?.version}${appVer ?? ""}`,
          make: () =>
            h(
              "dl",
              "facts",
              h("dt", "", tr("主机", "Host")),
              h("dd", "", online ? tr("已连接", "Connected") : tr("连接中断", "Disconnected")),
              h("dt", "", tr("主机版本", "Host version")),
              h("dd", "", h("code", "", meta?.version ?? "")),
              ...(appVer ? [h("dt", "", tr("客户端版本", "App version")), h("dd", "", h("code", "", appVer))] : []),
              h("dt", "", tr("这台设备", "This device")),
              h("dd", "", device),
            ),
        },
      ]);
    };
    draw();
    const stop=subscribe(draw);
    return { destroy: stop };
  },
};

import { h, tr } from "../core/dom";
import { registry, usable, type Section } from "../core/feature";
import { board } from "./board/index";
import { brief } from "./brief/index";
import { appLinks, connection } from "./connect/index";
import { inbox } from "./inbox/index";
import { library } from "./library/index";
import { parts } from "./parts/index";
import { catalogue } from "./plugins/catalogue";
import { feishu } from "./plugins/feishu";
import { mail } from "./plugins/mail";
import { telegram } from "./plugins/telegram";
import { wechat } from "./plugins/wechat";
import { x } from "./plugins/x";
import { record } from "./record/index";
import { search } from "./search/index";
import { devices } from "./settings/devices";
import { engines } from "./settings/engines";
import { feedback } from "./settings/feedback";
import { followups } from './settings/followups';
import { general } from "./settings/general";
import { settings } from "./settings/index";
import { memory } from "./settings/memory";
import { profile } from "./settings/profile";
import { reading } from "./settings/reading";
import { system } from "./settings/system";
import { usage } from "./settings/usage";
import { alarms } from "./talk/alarms";
import { watches } from "./talk/watches";
import { share } from "./share/index";
import { talk } from "./talk/index";
import { task } from "./task/index";
import { evidence } from "./task/evidence";
import { delivery } from "./task/delivery";
import { update, updates } from "./updates/index";

function together(id: string, title: Section["title"], ...parts: Section[]): Section {
  return {
    id, group: "host", title,
    when: (meta) => parts.some((part) => part.when?.(meta) ?? true),
    mount(host) {
      const views = usable(parts).map((part) => {
        const slot = h("div", "section");
        host.append(slot);
        return part.mount(slot);
      });
      return { destroy: () => views.forEach((view) => view.destroy()) };
    },
  };
}

const access = together("devices", () => tr("设备与连接", "Devices and connections"), devices, connection);
const maintenance = together("system", () => tr("系统与更新", "System and updates"), update, system);

/**
 * Everything the app contains. To add a feature, write its folder and add one line here; to remove
 * one, delete both. Navigation, tabs and mobile bars all follow this list, in this order.
 */
registry.pages = [talk, task, inbox, library, settings];
registry.panels = [board, parts, brief, evidence, delivery, record];
registry.homePanels = [watches, alarms];
registry.sections = [general, profile, memory, usage, engines, reading, followups, catalogue, wechat, telegram, feishu, x, mail, access, maintenance, feedback];
registry.tools = [search];
registry.services = [updates, share, appLinks];

import "./settings.css";
import { h, icon, iconButton, patch, tr, type IconName } from "../../core/dom";
import { registry, usable, type Page, type Section, type View } from "../../core/feature";
import { go, href } from "../../core/router";
import { subscribe } from "../../core/store";
import { world } from "../../core/theme";

const GROUPS: [Section["group"], () => string][] = [
  ["app", () => tr("基本", "Basics")],
  ["skills", () => tr("能力", "Abilities")],
  ["plugins", () => tr("服务", "Services")],
  ["host", () => tr("主机", "Host")],
];

const SECTION_ICONS: Record<string, IconName> = {
  general: "settings",
  profile: "user",
  memory: "memory",
  engines: "cpu",
  reading: "book",
  followups: "globe",
  plugins: "plug",
  usage: "chart",
  devices: "devices",
  system: "shield",
  feedback: "talk",
};

/** A phone shows the list or one section; a desktop shows both. */
const phone = matchMedia("(max-width: 760px)");

export const settings: Page = {
  id: "settings",
  icon: "settings",
  corner: true,
  title: () => tr("设置", "Settings"),
  mount(host, path) {
    const list = h("div");
    const leave = iconButton("back", tr("返回", "Back"), () => go(world()));
    leave.classList.add("back");
    const side = h("nav", "settings-side", h("header", "bar", leave, h("h1", "", tr("设置", "Settings"))), list);
    side.ariaLabel = tr("设置分类", "Settings sections");
    const body = h("section", "settings-body");
    const root = h("div", "settings", side, body);
    host.append(root);
    let section: Section | undefined;
    let view: View | null = null;
    let wanted = path[0];

    const draw = () => {
      // A plugin's section exists only while the plugin does, and that can change from another device.
      const open = usable(registry.sections);
      const next = open.find((item) => item.id === wanted) ?? (phone.matches ? undefined : open[0]);
      if (next !== section) {
        view?.destroy();
        body.replaceChildren();
        body.scrollTop = 0;
        section = next;
        root.classList.toggle("on-section", !!next);
        if (next) {
          const nested=next.group==='plugins'&&next.id!=='plugins';
          const back = iconButton('back',nested?tr('返回连接与扩展','Back to connections and extensions'):tr('返回设置','Back to settings'),()=>nested?go('settings','plugins'):go('settings'));
          back.classList.add("back");
          const content = h("div", "section");
          body.append(h("header", "bar", back, h("h2", "", next.title())), content);
          view = next.mount(content);
        }
      }
      patch(list, GROUPS.flatMap(([group, label]) => {
        const items = open.filter(item=>item.group===group && (group!=='plugins'||item.id==='plugins'));
        const link = (item: Section) => {
          const glyph = SECTION_ICONS[item.id] ?? "settings";
          const node = h(
            "a",
            "",
            h("span", "settings-row-icon", icon(glyph)),
            h("span", "settings-row-label", item.title()),
            h("span", "settings-chevron", icon("chevron")),
          );
          node.href = href("settings", item.id);
          if (item === section || item.id==='plugins'&&section?.group==='plugins') node.ariaCurrent = 'page';
          return node;
        };
        return items.length ? [{ key: group, sig: [label(),section?.id, ...items.map((item) => `${item.title()}${item === section}`)].join(), make: () => h("section", "", h("h2", "", label()), h("div", "", ...items.map(link))) }] : [];
      }));
    };
    draw();
    const stop = subscribe(draw);
    phone.addEventListener("change", draw);
    return {
      go(next) {
        wanted = next[0];
        draw();
        return true;
      },
      destroy() {
        stop();
        phone.removeEventListener("change", draw);
        view?.destroy();
      },
    };
  },
};

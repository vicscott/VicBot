import { h, icon, patch, tr } from "../../core/dom";
import { registry, usable, type View } from "../../core/feature";
import { dialog } from "../../core/kit";
import { href } from "../../core/router";
import { data, subscribe } from "../../core/store";

/** The composer stays mounted when a schedule is opened, closed or reached with Back. */
export function schedules(host: HTMLElement, initial?: string, onClose?: () => void): View {
  let wanted = initial;
  let current: { id: string; scope: string; sheet: HTMLDialogElement; view: View } | undefined;
  const dismiss = () => {
    const old = current;
    current = undefined;
    old?.view.destroy();
    old?.sheet.close();
  };
  const draw = () => {
    const panels = usable(registry.homePanels);
    host.hidden = panels.length === 0;
    patch(host, panels.map((panel) => ({
      key: panel.id, sig: panel.title(), make: () => {
        const link = h("a", "", icon(panel.icon), h("span", "", panel.title()));
        link.href = href("talk", "schedule", panel.id);
        link.setAttribute("aria-haspopup", "dialog");
        return link;
      },
    })));
    const next = panels.find((p) => p.id === wanted);
    const scope = data.meta?.you.scope;
    if (current && current.id === next?.id && current.scope === scope) return;
    dismiss();
    if (!next || !scope) return;
    const body = h("div", "schedule-body");
    const sheet = dialog(next.title(), body);
    sheet.classList.add("schedule-sheet");
    current = { id: next.id, scope, sheet, view: next.mount(body) };
    sheet.addEventListener("close", () => {
      if (current?.sheet !== sheet) return;
      current.view.destroy();
      current = undefined;
      wanted = undefined;
      if (location.hash === href("talk", "schedule", next.id)) history.replaceState(null, "", href("talk"));
      onClose?.();
    });
  };
  host.ariaLabel = tr("定期关注和提醒", "Watches and alarms");
  draw();
  const stop = subscribe(draw);
  return {
    go(path) {
      if (path[0] && path[0] !== "schedule") return false;
      wanted = path[1];
      draw();
      return true;
    },
    destroy() { stop(); dismiss(); },
  };
}

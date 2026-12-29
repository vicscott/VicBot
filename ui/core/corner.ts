import { h, icon, iconButton } from "./dom";
import { registry, usable } from "./feature";
import { href } from "./router";

/** What the desktop rail offers everywhere and a phone has no rail for: search and settings. */
export function corner(): HTMLElement {
  return h(
    "div",
    "corner",
    ...usable(registry.tools).map((tool) => iconButton(tool.icon, tool.title(), () => tool.open())),
    ...usable(registry.pages.filter((page) => page.corner)).map((page) => {
      const link = h("a", "btn icon-only", icon(page.icon));
      link.href = href(page.id);
      link.title = link.ariaLabel = page.title();
      return link;
    }),
  );
}

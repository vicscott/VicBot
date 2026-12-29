import { h, type Kid } from "../../core/dom";
import { group } from "../../core/kit";

/** Keep expanded rows open when a save refreshes this section. */
export function folds() {
  const expanded = new Map<string, boolean>();
  return (title: string, hint: string, ...kids: Kid[]) => {
    const node = h("details", "setting-fold", h("summary", "", title), group("", hint, ...kids));
    const key = title.replace(/ · \d+.*$/, "");
    node.open = expanded.get(key) ?? false;
    node.ontoggle = () => expanded.set(key, node.open);
    return node;
  };
}

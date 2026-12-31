import type { Budget } from "../../../src/types";
import { h, tr } from "../../core/dom";

export interface Scale {
  label: string;
  text: string;
  /** Share of the limit, 0 to 1. Null when nobody reported a number. */
  share: number | null;
  left: string;
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes ? tr(`${minutes} 分 ${rest} 秒`, `${minutes}m ${rest}s`) : tr(`${rest} 秒`, `${rest}s`);
}
const minutes = (n: number) => Number(n.toFixed(2));
const money = (n: number) => `$${Number(n.toFixed(4))}`;

/** What a Task has used of each limit. Reaching any of them stops the work and asks the person. */
export function scales(used: Budget, limit: Budget): Scale[] {
  const share = (n: number, of: number) => (of > 0 ? Math.min(1, n / of) : 0);
  return [
    { label: tr('累计运行', 'Run time'), text: `${minutes(used.minutes)}/${minutes(limit.minutes)} ${tr('分钟', 'min')}`, share: share(used.minutes, limit.minutes), left: duration((limit.minutes - used.minutes) * 60_000 + 0.001) },
    { label: tr('工具调用', 'Tool calls'), text: `${used.toolCalls}/${limit.toolCalls} ${tr('次', 'calls')}`, share: share(used.toolCalls, limit.toolCalls), left: String(Math.max(0, limit.toolCalls - used.toolCalls)) },
    // An engine on a subscription reports no price. That is unknown, not free.
    { label: tr('费用', 'Cost'), text: `${used.cost ? money(used.cost) : '—'}/${money(limit.cost)}`, share: used.cost ? share(used.cost, limit.cost) : null, left: used.cost ? money(Math.max(0, limit.cost - used.cost)) : tr('未报告', 'Unreported') },
  ];
}

/** The limit that will be reached first. */
export const tightest = (list: Scale[]): Scale => list.reduce((a, b) => ((b.share ?? 0) > (a.share ?? 0) ? b : a));

export function gauge({ share }: Scale): HTMLElement {
  const fill = h("i");
  fill.style.width = `${(share ?? 0) * 100}%`;
  const node = h("span", `gauge${(share ?? 0) >= 0.8 ? " near" : ""}`, fill);
  node.setAttribute("aria-hidden", "true");
  return node;
}

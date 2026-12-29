import type { Status } from "../../src/types";
import { h, svg, tr } from "./dom";

export type Tone = "idle" | "run" | "ask" | "ok" | "warn" | "bad" | "off" | "hold";

const STATUS: Record<Status, [Tone, string, string]> = {
  needs_route: ["ask", "待分配", "Needs a route"],
  queued: ["idle", "排队中", "Queued"],
  working: ["run", "进行中", "Working"],
  waiting_approval: ["ask", "等你批准", "Needs approval"],
  waiting_input: ["ask", "等你回答", "Needs an answer"],
  waiting_child: ["run", "分头进行", "Parts running"],
  waiting_timer: ["idle", "定时等待", "Scheduled"],
  verifying: ["run", "核验中", "Checking"],
  done: ["ok", "已完成", "Done"],
  blocked: ["warn", "受阻", "Blocked"],
  failed: ["bad", "未完成", "Failed"],
  cancelled: ["off", "已取消", "Cancelled"],
};

/** Each tone has its own outline, so state never depends on colour alone. */
const SHAPE: Record<Tone, string> = {
  idle: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z",
  run: "M8 2.5A5.5 5.5 0 0 1 13.5 8",
  ask: "M8 1.8 14.2 8 8 14.2 1.8 8ZM8 5.4v3M8 10.6h.01",
  ok: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM5.4 8.2 7.2 10l3.5-3.8",
  warn: "M3 3h10v10H3zM5.6 8h4.8",
  bad: "M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8",
  off: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM4.2 11.8l7.6-7.6",
  hold: "M5.5 3.5v9M10.5 3.5v9",
};

export const toneOf = (status: Status, held = false): Tone => (held ? "hold" : (STATUS[status]?.[0] ?? "idle"));

export function statusText(status: Status, held = false): string {
  if (held) return tr("已按住", "Held");
  const entry = STATUS[status];
  return entry ? tr(entry[1], entry[2]) : status;
}

export function statusMark(status: Status, held = false, label = true): HTMLElement {
  const tone = toneOf(status, held);
  const mark = svg("svg", { viewBox: "0 0 16 16", "aria-hidden": "true" });
  // The quiet ring under a running arc keeps the glyph readable when motion is off.
  if (tone === "run") mark.append(svg("path", { d: SHAPE.idle, class: "ring" }));
  mark.append(svg("path", { d: SHAPE[tone] }));
  const text = statusText(status, held);
  const node = h("span", `status ${tone}`, mark, label && h("span", "", text));
  if (!label) {
    node.title = text;
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", text);
  }
  return node;
}

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clampPanelWidth } from "../ui/panel-resize";
import { messageIndexWindow } from "../ui/thread-index";

describe("message index window", () => {
  test("ends at the current message with ten before it", () => {
    expect(messageIndexWindow(60, 20)).toEqual({ start: 10, end: 21, current: 20 });
  });

  test("keeps the newest current message and clamps an out-of-range position", () => {
    expect(messageIndexWindow(60, 59)).toEqual({ start: 49, end: 60, current: 59 });
    expect(messageIndexWindow(8, 99)).toEqual({ start: 0, end: 8, current: 7 });
  });

  test("an empty thread has no current message", () => {
    expect(messageIndexWindow(0, 4)).toEqual({ start: 0, end: 0, current: -1 });
  });
});

describe("panel resize bounds", () => {
  test("sidebar stops at its own maximum and keeps room for the conversation", () => {
    expect(clampPanelWidth("sidebar", 900, 1440, 0)).toBe(460);
    expect(clampPanelWidth("sidebar", 400, 1200, 560)).toBe(284);
  });

  test("detail stops at its maximum and leaves the sidebar and conversation room", () => {
    expect(clampPanelWidth("detail", 1200, 1440, 276)).toBe(808);
    expect(clampPanelWidth("detail", 100, 1200, 276)).toBe(320);
  });
});

describe("the pull-to-refresh pill", () => {
  const css = readFileSync(join(import.meta.dir, "..", "ui", "style.css"), "utf8");
  const gestures = readFileSync(join(import.meta.dir, "..", "ui", "gestures.ts"), "utf8");

  test("is drawn only when it has something to say", () => {
    // It used to be display:block on every phone, and the empty box — a border, a radius and a shadow
    // around nothing — sat permanently across the header's edge.
    expect(css).toContain(".pull-indicator:not(:empty) { display: block; }");
    expect(css).not.toContain("  .pull-indicator { display: block; }");
  });

  test("is centred on the screen, and a pull composes with that", () => {
    const at = css.indexOf(".pull-indicator {");
    const rule = css.slice(at, at + 900);
    // left:50% alone puts its left edge on the centre line, so the pill sat to the right of centre.
    expect(rule).toContain("left: 50%");
    expect(rule).toContain("transform: translateX(-50%)");
    // The pull moves it down without losing the centring.
    expect(gestures).toContain("translate(-50%, ");
  });

  test("leaves nothing behind when the finger lets go", () => {
    // An empty pill is display:none, so clearing the text is the only thing that takes it away: a
    // path that forgot to would leave "Release to refresh" pinned over the header until a reload.
    expect(gestures).toContain('indicator.textContent = ""');
    const uses = gestures.split("hideIndicator()").length - 1;
    expect(uses).toBeGreaterThanOrEqual(3);
  });
});

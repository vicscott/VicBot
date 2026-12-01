import { describe, expect, test } from "bun:test";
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

import { changed } from "./store";
import type { World } from "./world";

/** Keep the saved brightness preference across upgrades. */
const KEY = "vicbot.appearance";
export type Brightness = "auto" | "light" | "dark";

const root = document.documentElement;
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const calm = matchMedia("(prefers-reduced-motion: reduce)");

export function brightness(): Brightness {
  try {
    const { theme } = JSON.parse(localStorage.getItem(KEY) ?? "{}") as { theme?: Brightness };
    return theme === "light" || theme === "dark" ? theme : "auto";
  } catch {
    return "auto";
  }
}

export const isDark = (): boolean => root.dataset.theme === "dark";

function paint(): void {
  const choice = brightness();
  root.dataset.theme = choice === "auto" ? (systemDark.matches ? "dark" : "light") : choice;
  // The phone's status bar follows the page.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(document.body).backgroundColor);
  // So does the switch that offers the other light.
  changed();
}
systemDark.addEventListener("change", paint);

export function setBrightness(next: Brightness): void {
  localStorage.setItem(KEY, JSON.stringify({ theme: next }));
  turn("dim", paint);
}

export const world = (): World => (root.dataset.mode === "task" ? "task" : "talk");

/** Changing world changes the light in the room. `draw` must finish before the new light is shown. */
export function enter(next: World, draw: () => void): void {
  const apply = () => {
    root.dataset.mode = next;
    paint();
    draw();
  };
  if (next === world() && root.dataset.lit) return draw();
  // The first paint has no earlier light to leave.
  if (!root.dataset.lit) {
    root.dataset.lit = "1";
    return apply();
  }
  turn(next, apply);
}

// The lamp comes on where the hand was.
window.addEventListener("pointerdown", ({ clientX, clientY }) => {
  root.style.setProperty("--from-x", `${clientX}px`);
  root.style.setProperty("--from-y", `${clientY}px`);
});

let latest: ViewTransition | null = null;
function turn(kind: World | "dim", apply: () => void): void {
  if (!document.startViewTransition || calm.matches || document.hidden) return apply();
  root.dataset.turn = kind;
  const own = document.startViewTransition(apply);
  latest = own;
  const settle = () => {
    if (latest === own) delete root.dataset.turn;
  };
  own.finished.then(settle, settle);
}

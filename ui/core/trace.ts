import { api } from "./connection";
import { subscribe } from "./store";

/**
 * How long a person waited until the answer could be read, told to the host's timing record. The clock
 * is the page's own steady one, and nothing is reported on a guess: the answer has to be on screen, in
 * front, and at least one line high.
 */
const asked = new Map<string, number>();

const eye = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting, intersectionRect } of entries) {
    const id = (target as HTMLElement).dataset.trace!;
    const from = asked.get(id);
    if (from === undefined) {
      eye.unobserve(target);
      continue;
    }
    // Scrolling it into view, or bringing the page to the front, asks again.
    if (document.hidden || !isIntersecting) continue;
    if (intersectionRect.width < 24 || intersectionRect.height < 8) {
      setTimeout(look, 250);
      continue;
    }
    asked.delete(id);
    const report = (stage: string, more = {}) => void api(`/v1/trace/${encodeURIComponent(id)}/${stage}`, { body: { clientMs: Math.round((performance.now() - from) * 100) / 100, ...more } }).catch(() => {});
    report("visible");
    // No event says when a frame has reached the glass, so the next frame stands in for it.
    requestAnimationFrame(() => report("painted", { estimate: true }));
  }
});

function look(): void {
  for (const id of asked.keys()) {
    const node = document.querySelector(`[data-trace="${CSS.escape(id)}"]`);
    if (!node) continue;
    // Only a fresh start makes the observer say where a row is that has not moved.
    eye.unobserve(node);
    eye.observe(node);
  }
}
// One frame later, when the thread has drawn what just arrived.
subscribe(() => asked.size > 0 && requestAnimationFrame(look));
document.addEventListener("visibilitychange", look);

/** A message was accepted under this name; `from` is when it was sent. The answer can already be here. */
export function sent(id: string, from: number): void {
  asked.set(id, from);
}

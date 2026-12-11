import { TIMERS } from "../config";
import { logEvent } from "../log";
import { feedbackTick } from "../feedback";
import { telemetryTick } from "../telemetry";
import { updateTick } from "../update";
import { watchTick } from "../watch";
import { alarmTick } from "../alarms";
import { db } from "../store";
import { kick } from "./kick";
import { runKeeper } from "./keeper";

let timer: Timer | null = null;
let telemetryCheckedAt = 0;
const TELEMETRY_CHECK_MS = 10 * 60 * 1000;

/** Timers only enqueue events; nothing runs inside the tick except the mechanical keeper. */
export function timerTick(now = Date.now()): number {
  const store = db();
  let fired = 0;
  for (const t of store.dueTimers(now)) {
    if (!store.fireTimer(t)) continue;
    fired += 1;
    if (t.payload.job === "keeper") {
      try {
        runKeeper();
      } catch (err) {
        console.error("keeper:", err);
        logEvent("error", "keeper.error", { error: err instanceof Error ? err.message : String(err) });
      }
    } else if (t.taskId) {
      // Resume only a task that is actually waiting on this timer. A task parked on a question or
      // a block is the person's turn; enqueuing anyway would start a run that ignores the card.
      if (!store.transition(t.taskId, ["waiting_timer", "done"], "queued", {}, "follow-up timer fired")) continue;
      store.enqueue(t.taskId, "timer", t.payload, `timer:${t.id}:${t.dueAt}`);
    }
  }
  if (fired) kick();
  return fired;
}

export function startTimers(): void {
  const store = db();
  if (!store.timers().some((t) => t.payload.job === "keeper")) {
    store.addTimer({ taskId: null, kind: "schedule", dueAt: Date.now() + 60_000, everyMinutes: TIMERS.keeperEveryMinutes, payload: { job: "keeper" } });
  }
  // Watches use their own durable table; the tick is only the wake mechanism.
  watchTick();
  timer ??= setInterval(() => {
    timerTick();
    watchTick();
    alarmTick();
    const now = Date.now();
    if (now - telemetryCheckedAt >= TELEMETRY_CHECK_MS) {
      telemetryCheckedAt = now;
      void telemetryTick(now);
      void feedbackTick(now).catch(() => undefined);
      void updateTick(now).catch(() => undefined);
    }
  }, TIMERS.tickMs);
}

export function stopTimers(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

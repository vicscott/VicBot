import { expect, test } from "bun:test";
import { shutdown } from "../src/daemon/lifecycle";
import { live, registerScan, scansBlocked } from "../src/engine/live";
import type { HarnessRun } from "../src/harness/types";
import { Store, useStore } from "../src/store";

test("shutdown waits for killed runs to leave the live map", async () => {
  useStore(new Store(":memory:"));
  let released = false;
  const handle = {
    events: (async function* () {})(),
    sessionId: () => null,
    kill: () => {
      setTimeout(() => live.delete("t1"), 400);
    },
  } as unknown as HarnessRun;
  live.set("t1", handle);

  const started = Date.now();
  let exitedAt = 0;
  let gateDuringService = false;
  let releaseService!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseService = resolve;
  });
  const shutting = shutdown("test", {
    server: { stop: () => {} },
    lock: { path: ":memory:", release: () => { released = true; } },
    services: [
      async () => {
        gateDuringService = scansBlocked();
        await held;
      },
    ],
    graceMs: 10,
    exit: () => {
      exitedAt = Date.now();
    },
  });

  // The service stop is deliberately pending. The gate and registration refusal must already be
  // in effect, before this promise is released.
  await Bun.sleep(10);
  expect(gateDuringService).toBe(true);
  expect(scansBlocked()).toBe(true);
  expect(registerScan("t_late", () => {})).toBeNull();
  releaseService();
  await shutting;

  expect(live.size).toBe(0);
  expect(released).toBe(true);
  expect(exitedAt - started).toBeGreaterThanOrEqual(350);
});

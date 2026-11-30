import { expect, test } from "bun:test";
import { abortScans, consumeShutdownAbort, interrupted, registerScan, resetScanGate, scansBlocked } from "../src/engine/live";

test("shutdown blocks new scans atomically, and a new lifetime can reset the gate", () => {
  const aborted: string[] = [];
  const unregister = registerScan("t_gate", () => aborted.push("stop"));
  expect(unregister).not.toBeNull();
  expect(scansBlocked()).toBe(false);

  abortScans();
  expect(aborted).toEqual(["stop"]);
  expect(scansBlocked()).toBe(true);
  expect(registerScan("t_late", () => {})).toBeNull();

  unregister!();
  interrupted.delete("t_gate");
  consumeShutdownAbort("t_gate");
  expect(resetScanGate()).toBe(true);
  expect(scansBlocked()).toBe(false);
  const again = registerScan("t_new", () => {});
  expect(again).not.toBeNull();
  again!();
});

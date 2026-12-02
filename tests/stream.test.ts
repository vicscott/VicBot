import { expect, test } from "bun:test";
import { replayThenFollow } from "../src/streams";
import type { BusMessage, ThreadRow } from "../src/types";

function thread(id: number): BusMessage {
  const row: ThreadRow = {
    id,
    ts: id,
    author: "host",
    kind: "say",
    text: `row ${id}`,
    taskId: null,
    cardId: null,
    pointer: null,
    delivery: "sent",
  };
  return { type: "thread", row };
}

function rowId(message: BusMessage): number | null {
  return message.type === "thread" ? message.row.id : null;
}

function source() {
  const listeners = new Set<(message: BusMessage) => void>();
  return {
    on(listener: (message: BusMessage) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(message: BusMessage) {
      for (const listener of listeners) listener(message);
    },
    size: () => listeners.size,
  };
}

test("a row written after the replay query is delivered instead of falling into the subscription gap", () => {
  const bus = source();
  const sent: BusMessage[] = [];

  const off = replayThenFollow(
    bus,
    0,
    () => {
      bus.emit(thread(2));
      return [thread(1)];
    },
    (message) => sent.push(message),
  );

  expect(sent.map(rowId)).toEqual([1, 2]);
  off();
  expect(bus.size()).toBe(0);
});

test("a row both replayed and buffered is sent once, and live events continue after replay", () => {
  const bus = source();
  const sent: BusMessage[] = [];

  const off = replayThenFollow(
    bus,
    1,
    () => {
      bus.emit(thread(2));
      return [thread(2), thread(3)];
    },
    (message) => sent.push(message),
  );
  bus.emit(thread(4));
  off();

  expect(sent.map(rowId)).toEqual([2, 3, 4]);
});

test("non-thread messages buffered during replay are not dropped", () => {
  const bus = source();
  const sent: BusMessage[] = [];
  const decisions: BusMessage = { type: "decisions" };

  const off = replayThenFollow(
    bus,
    0,
    () => {
      bus.emit(decisions);
      return [];
    },
    (message) => sent.push(message),
  );
  off();

  expect(sent).toEqual([decisions]);
});

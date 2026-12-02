import { expect, test } from "bun:test";
import { workState } from "../ui/work-state";
import type { Task } from "../src/types";

function task(id: string, status: Task["status"], rootId = id): Task {
  return { id, rootId, status } as Task;
}

test("a waiting root is busy while one of its parts is running", () => {
  const root = task("root", "waiting_child");
  const child = task("child", "working", "root");
  const state = workState(root, [root, child]);
  expect(state).toMatchObject({ pending: false, paused: false, busy: true });
  expect(state.activeParts.map((part) => part.id)).toEqual(["child"]);
});

test("an accepted message keeps a final task visibly pending", () => {
  const done = task("done", "done");
  expect(workState(done, [done], Date.now())).toMatchObject({ pending: true, paused: false, busy: true });
});

test("a task waiting for the person stays paused when no part or message is active", () => {
  const waiting = task("waiting", "waiting_input");
  expect(workState(waiting, [waiting])).toMatchObject({ pending: false, paused: true, busy: false });
});

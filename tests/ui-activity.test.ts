import { expect, test } from "bun:test";
import { articleProgress } from "../src/progress";
import { workState } from "../ui/work-state";

test("article progress follows the current reading request and yields to verification and final states", () => {
  const meta = { articleReading: "1", articleRequestId: "new", articlePreparing: "old", articlePrepared: "0" };
  expect(articleProgress({ meta, status: "queued" }, "zh")).toContain("排队");
  meta.articlePreparing = "new";
  expect(articleProgress({ meta, status: "queued" }, "zh")).toContain("读取正文");
  meta.articlePrepared = "1";
  expect(articleProgress({ meta, status: "working" }, "zh")).toContain("整理速览");
  expect(articleProgress({ meta, status: "verifying" }, "zh")).toBeNull();
  expect(articleProgress({ meta, status: "done" }, "zh")).toBeNull();
});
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

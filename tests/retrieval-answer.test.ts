import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { intake } from "../src/engine/tasks";
import { db } from "../src/store";
import { writePage } from "../src/wiki";
import { personalScope } from "../src/recent-topic";

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-l2-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  resetFlags();
});

const actor = { device: "test", scope: "full" as const };

/** A page the person can legitimately read, in the scope their own conversation holds. */
function seedPage(title: string, body: string) {
  return writePage({
    kind: "topics",
    title,
    body,
    scope: personalScope("local"),
    sources: [{ id: "t-source", kind: "task", version: "1" }],
    origin: "task-done",
  });
}

test("a knowledge question with no recent round is answered from the record, with its identifiers", () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  const result = intake("我们之前用的标准化口径是什么", {}, actor);
  const answer = result?.answer;
  expect(answer).toBeDefined();
  expect(answer!.text).toContain("标准化口径");
  // A citation, not a paraphrase: the reader can open the page from the answer.
  expect(answer!.text).toContain("来源：topics/");
  expect(answer!.text).toContain("整理结论");
  // No task was started for it: this is an answer, not work.
  expect(result!.task).toBeUndefined();
});

test("with continuity.retrieval off, the same question goes to the router instead", () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  setFlag("continuity.retrieval", false);
  const result = intake("我们之前用的标准化口径是什么", {}, actor);
  expect(result?.answer).toBeUndefined();
  // It becomes work rather than an answer built from an index nobody turned on.
  expect(result?.task).toBeDefined();
});

test("with retrieval.unified off, the unified entry point is not used", () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  setFlag("retrieval.unified", false);
  const result = intake("我们之前用的标准化口径是什么", {}, actor);
  expect(result?.answer).toBeUndefined();
  expect(result?.task).toBeDefined();
});

test("an L2 answer is not a guess: an empty record produces no answer at all", () => {
  const result = intake("我们之前用的标准化口径是什么", {}, actor);
  expect(result?.answer).toBeUndefined();
  expect(result?.task).toBeDefined();
});

test("a coder's turn cannot read the person's pages, so it gets no L2 answer from them", () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  const before = db().thread(0, 200).length;
  // A build conversation declares the coder role; its grant has no knowledge, so retrieval refuses.
  const result = intake("我们之前用的标准化口径是什么", { route: "build" }, actor);
  expect(result?.answer).toBeUndefined();
  expect(db().thread(0, 200).length).toBeGreaterThanOrEqual(before);
});

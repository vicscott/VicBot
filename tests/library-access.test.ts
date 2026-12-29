import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { buildBundle } from "../src/context/bundle";
import { createTask } from "../src/engine/create";
import { intake } from "../src/engine/tasks";
import { loadHarnesses } from "../src/harness/registry";
import { libraryView, saveSource } from "../src/library";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { idle, startWorker, stopWorker } from "../src/wake/worker";

const me = { device: "test", scope: "full" as const };

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
  startWorker();
});

afterAll(() => stopWorker());

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

function lastHostText(): string {
  return db().thread().filter((row) => row.author === "host").at(-1)?.text ?? "";
}

test("explicit /save and /library syntax shortcuts work immediately without starting a task", () => {
  const savedRes = intake("/save https://example.org/cohort-methods", {}, me);
  expect(savedRes.task).toBeUndefined();
  expect(db().tasks()).toHaveLength(0);
  const saved = libraryView("").items;
  expect(saved).toHaveLength(1);
  expect(saved[0]!.url).toBe("https://example.org/cohort-methods");
  expect(saved[0]!.originDetail).toBe("Saved from Home chat");
  expect(lastHostText()).toContain("Saved to the Library");

  const listRes = intake("/library cohort", {}, me);
  expect(listRes.task).toBeUndefined();
  expect(db().tasks()).toHaveLength(0);
  expect(lastHostText()).toContain("1 saved source match “cohort”");
  expect(lastHostText()).toContain("https://example.org/cohort-methods");
});

test("explicit /save on a WeChat article uses paper intake without starting a worker", async () => {
  const result = intake("/save https://mp.weixin.qq.com/s/example", {}, me);
  expect(result.task).toBeUndefined();
  for (let i = 0; i < 30 && !libraryView("").items.length; i++) await Bun.sleep(5);
  const saved = libraryView("").items;
  expect(saved).toHaveLength(1);
  expect(saved[0]!.url).toBe("https://mp.weixin.qq.com/s/example");
  expect(db().tasks()).toHaveLength(0);
  expect(lastHostText()).toContain("Saved to the Library");
});

test("natural-language Library save and inventory run through front-desk triage without regex word lists", async () => {
  intake("把这篇 https://example.org/mixed-intent 存进我的 Library #null:triage-save=https://example.org/mixed-intent", {}, me);
  await idle();
  expect(libraryView("").items).toHaveLength(1);
  expect(libraryView("").items[0]!.url).toBe("https://example.org/mixed-intent");
  expect(lastHostText()).toContain("Saved to the Library");

  intake("盘点一下我的知识库 #null:triage-list", {}, me);
  await idle();
  expect(lastHostText()).toContain("Your Library has 1 saved source");
  expect(lastHostText()).toContain("https://example.org/mixed-intent");
});

test("compound natural-language save + summarize saves to Library AND dispatches worker via triage", async () => {
  const res = intake(
    "把这篇存进知识库并帮我总结重点 https://example.org/energy-storage #null:triage-save=https://example.org/energy-storage #null:triage=dispatch:explore:quick",
    {},
    me,
  );
  await idle(15_000);
  expect(libraryView("").items).toHaveLength(1);
  expect(libraryView("").items[0]!.url).toBe("https://example.org/energy-storage");
  const task = db().task(res.task!.id)!;
  expect(task.status).toBe("done");
  expect(task.role).toBe("explore");
  expect(db().runs(task.id).map((r) => r.templateRole)).toEqual(["triage", "explore"]);
});

test("a mere Library mention does not write the Library", async () => {
  intake("I keep papers in my library for later", {}, me);
  await idle();
  expect(libraryView("").items).toHaveLength(0);
  expect(lastHostText()).not.toContain("Saved to the Library");
});

test("workers get a bounded relevant Library section; reviewers, chairs and triage do not", () => {
  for (let i = 1; i <= 5; i++) {
    saveSource({
      url: `https://example.org/cohort-${i}`,
      title: `Cohort retrieval source ${i}`,
      note: `ABCD cohort retrieval evidence ${i}.`,
      tags: ["cohort"],
    });
  }
  const task = createTask({
    title: "Cohort retrieval synthesis",
    goal: "Summarize the ABCD cohort retrieval evidence.",
    route: "explore",
    effort: "quick",
  });

  const worker = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "do it" });
  expect(worker.task).toContain("## Saved Library (worker only, read-only)");
  expect(worker.task).toContain("knowledge_query");
  expect(worker.task).not.toContain("vic library ls");
  expect(worker.task).toContain("Do not crawl the workspace or source files");
  expect(worker.task.match(/Cohort retrieval source/g)).toHaveLength(3);

  for (const role of ["verify", "chair", "triage"] as const) {
    const other = buildBundle({ task, template: pick(role), kind: "bundle", ask: "review it" });
    expect(other.task).not.toContain("Saved Library");
    expect(other.task).not.toContain("vic library");
    expect(other.task).not.toContain("Cohort retrieval source");
  }
});

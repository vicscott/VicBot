import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCapability } from "../src/capabilities/registry";
import { articleReadingCapability } from "../src/capabilities/article-reading";
import type { Capability } from "../src/capabilities/types";
import { intake } from "../src/engine/tasks";
import { team } from "../src/engine/team";
import { loadHarnesses } from "../src/harness/registry";
import { libraryView } from "../src/library";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory, longNotes } from "../src/wake/memory";
import { idle, startWorker, stopWorker } from "../src/wake/worker";

const actor = { device: "test", scope: "full" as const };
let previousMemory: string | undefined;
let memoryDir = "";

beforeAll(async () => {
  await loadHarnesses();
  startWorker();
});

afterAll(() => stopWorker());

beforeEach(() => {
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  memoryDir = mkdtempSync(join(tmpdir(), "vicbot-capability-"));
  process.env.VICBOT_MEMORY_DIR = memoryDir;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  registerCapability(articleReadingCapability);
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(memoryDir, { recursive: true, force: true });
});

test("a life capability shares preparation, delivery, memory commits and the Board", async () => {
  const life: Capability = {
    id: "life-followup",
    version: "1",
    permissions: { network: false, libraryWrite: false, memoryCandidate: true },
    recognize(text) {
      if (text !== "整理续租记录 #test:life") return null;
      return {
        id: this.id,
        version: this.version,
        permissions: this.permissions,
        request: {
          text,
          language: "zh",
          goal: "整理续租记录，找回已经谈定的事项和下一步。",
          delivery: "在聊天中给出简短进展，并保存一条生活范围记忆。",
          route: "explore",
          effort: "quick",
          web: false,
          shape: "single",
          meta: {
            capability: this.id,
            capabilityLanguage: "zh",
            capabilityGoal: "整理续租记录，找回已经谈定的事项和下一步。",
            capabilityInitialDeliverable: "一份简短的续租进展",
            capabilityDoneWhen: "整理已定事项、说明下一步、保存记忆",
            capabilityScopeLabel: "整理范围",
            capabilityScope: "本次续租对话中的房东回复和待办",
          },
        },
      };
    },
    ready(task) {
      return task.meta.capability === this.id && task.meta.capabilityPrepared !== "1";
    },
    async prepare(task) {
      return { task, context: { name: "life-record", text: "房东同意保留原租金，明天下午看房。" } };
    },
    deliver(task, _result, host) {
      host.proposeMemory(task.id, [{
        key: "lease-followup",
        subject: "续租进展",
        text: "房东同意保留原租金，明天下午看房；还等用户确认是否续租。",
        scope: "long",
        visibility: "project",
        area: "life",
        origin: "plugin",
        sourceRef: "test:lease-record",
        recall: true,
      }], "test:lease-record");
      return {
        result: "续租进展已整理：房东同意保留原租金，明天下午看房；下一步等你确认是否续租。记忆建议等待确认。",
        checks: [{ id: "life-memory", ok: true, detail: "host received a life memory candidate" }],
      };
    },
    steps(task, checks) {
      const remembered = checks.filter((check) => check.id === "life-memory").at(-1)?.ok === true;
      return [
        { key: "read", title: "读取记录", done: task.meta.capabilityPrepared === "1", reason: null },
        { key: "organize", title: "整理进展", done: task.status === "done", reason: null },
        { key: "remember", title: "保存生活记忆", done: remembered, reason: null },
      ];
    },
    view(task) {
      return {
        kind: "life",
        language: "zh",
        goal: task.meta.capabilityGoal ?? task.goal,
        initialDeliverable: task.meta.capabilityInitialDeliverable,
        doneWhen: task.meta.capabilityDoneWhen,
        scopeLabel: task.meta.capabilityScopeLabel,
        scope: task.meta.capabilityScope,
      };
    },
    start: (task) => `已开始整理 #${task.id}，先找回续租进展。`,
    status: (task) => `#${task.id} 正在整理续租记录。`,
    report: (task) => task.result,
  };
  registerCapability(life);
  const started = intake("整理续租记录 #test:life", {}, actor);
  await idle(15_000);
  const task = db().task(started.task!.id)!;
  expect(task).toMatchObject({ status: "done", meta: { capability: "life-followup", capabilityPrepared: "1" } });
  expect(task.result).toContain("下一步等你确认是否续租");
  expect(db().runs(task.id).map((run) => run.templateRole)).toEqual(["explore"]);
  expect(longNotes()).toEqual([]);
  expect(db().memoryCandidates()).toEqual([
    expect.objectContaining({ taskId: task.id, write: expect.objectContaining({ key: "lease-followup", area: "life", origin: "plugin", sourceRef: "test:lease-record" }) }),
  ]);
  expect(libraryView().total).toBe(0);
  expect(db().thread().some((row) => row.taskId === task.id && row.kind === "status" && row.text.includes("已开始整理"))).toBe(true);
  expect(db().thread().find((row) => row.taskId === task.id && row.kind === "report")?.text).toBe(task.result ?? undefined);
  const view = team(task.id);
  expect(view.board).toMatchObject({
    kind: "life", language: "zh", progress: { done: 3, total: 3, percent: 100 },
    capabilityInitialDeliverable: "一份简短的续租进展",
    capabilityDoneWhen: "整理已定事项、说明下一步、保存记忆",
    capabilityScopeLabel: "整理范围",
    capabilityScope: "本次续租对话中的房东回复和待办",
  });
  expect(view.board.parts.map((part) => [part.title, part.status])).toEqual([
    ["读取记录", "done"], ["整理进展", "done"], ["保存生活记忆", "done"],
  ]);
});

import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { capabilities, manageWorkflow, workflows, pinChoices } from "../src/workflows";
import { exploreIdea, ideaReports } from "../src/ideas";
import { readRegistry } from "../src/engine/read-registry";
import { inlineTextLocation, toolNameFailure, toolReceipts } from "../src/engine/tool-receipts";
import { createTask } from "../src/engine/create";
import { setProfessionalPluginInstalled } from "../src/professional/install";
import { applyEvent } from "../src/server";
import { makeRun, makeTask } from "./workspace-comm-support";
import type { Task } from "../src/types";
let dir: string;
let old: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vic-wf-"));
  old = process.env.VICBOT_PRO_DIR;
  process.env.VICBOT_PRO_DIR = dir;
  useStore(new Store(join(dir, "store")));
});
afterEach(() => {
  db().close();
  if (old === undefined) delete process.env.VICBOT_PRO_DIR;
  else process.env.VICBOT_PRO_DIR = old;
  rmSync(dir, { force: true, recursive: true });
});
const actor = { device: "local", scope: "full" as const };
const spec = {
  op: "save",
  name: "Revision",
  goal: "Check {{?paper}}",
  strategy: "single",
  effort: "standard",
  criteria: ["Preserve the original"],
  outputs: ["reply.txt"],
};
test("workflow persistence keeps only specifications and rejects stale changes", () => {
  manageWorkflow({ ...spec, web: true, cwd: "/private", actorScope: "full", command: "anything", unknown: 1 });
  db().close();
  useStore(new Store(join(dir, "store")));
  const first = workflows()[0]!;
  expect(first.revision).toBe(1);
  expect(first.outputs).toEqual(["reply.txt"]);
  for (const field of ["cwd", "web", "actorScope", "command", "unknown"]) expect(first).not.toHaveProperty(field);
  manageWorkflow({ ...first, op: "save", name: "Revision v2" });
  expect(workflows()[0]!.revision).toBe(2);
  expect(() => manageWorkflow({ ...first, op: "save" })).toThrow();
  expect(() => manageWorkflow({ ...first, op: "delete" })).toThrow();
  manageWorkflow({ ...first, op: "delete", revision: 2 });
  expect(workflows()).toHaveLength(0);
  expect(() => manageWorkflow({ ...spec, outputs: ["../x"] })).toThrow();
});
test("manual tool selection is a narrowing operation across task creation, replay, children and revocation", () => {
  setProfessionalPluginInstalled("documents", true);
  const key = capabilities().find((c) => c.source === "documents")!.key;
  const request = { type: "task.create", goal: "Compare", id: "custom-selection", choices: [key] };
  const { task } = applyEvent(request, actor) as { task: Task };
  const registry = (t: Task) => readRegistry({ task: t, run: makeRun(t.id), scope: "full", personal: true, web: false });
  expect(registry(task).catalog).toHaveLength(1);
  const child = createTask({ parent: task, goal: "part", route: "explore", effort: "standard", meta: { readChoices: "[]" } });
  expect(child.meta.readChoices).toBe(task.meta.readChoices);
  expect(registry({ ...task, meta: { ...task.meta, ...pinChoices([], false, false) } }).catalog).toHaveLength(0);
  const meta={...task.meta};
  delete meta.readChoices;
  const automatic = registry({...task,meta});
  expect(automatic.catalog.length).toBeGreaterThan(0);
  expect(registry({ ...task, meta: { ...task.meta, ...pinChoices([key], false, false) } }).catalog).toHaveLength(1);
  expect(() => applyEvent({ ...request, choices: [] }, actor)).toThrow();
  expect(() => applyEvent({ ...request, id: "standard" }, { ...actor, scope: "standard" })).toThrow();
  setProfessionalPluginInstalled("documents", false);
  expect(registry(task).catalog).toHaveLength(0);
  expect(() => pinChoices([key], false, false)).toThrow();
  setProfessionalPluginInstalled("documents", true);
  const replaced = capabilities().find((c) => c.source === "documents")!;
  expect(replaced.key).toBe(key);
});
test("research ideas require two distinct visible sources and reject a changed report during inference", async () => {
  const report = (id: string, project: string) =>
    db().putTask(
      makeTask({ id, status: "done", result: id + " contents", meta: { actorScope: "full", actorDevice: "local", project } }),
    );
  report("one", "A");
  report("two", "A");
  report("other", "B");
  db().patchTask("other", { meta: { ...db().task("other")!.meta, deliveryInvalid: "1" } });
  expect(ideaReports()).toHaveLength(2);
  const req = { ids: ["one", "two"] };
  const answer = await exploreIdea(req, "local", async (_, rows) => ({ reply: "question", used: rows }));
  expect(answer?.sources).toHaveLength(2);
  expect(await exploreIdea(req, "local", async (_, rows) => ({ reply: "question", used: rows.slice(0, 1) }))).toBeNull();
  await expect(
    exploreIdea(req, "local", async (_, rows) => {
      db().patchTask("two", { result: "different" });
      return { used: rows, reply: "obsolete" };
    }),
  ).rejects.toThrow("changed");
  report("two", "B");
  await expect(exploreIdea(req, "local")).rejects.toThrow("outside");
});
test('the verifier gets an exact locator only for a unique, current inline Pi input',()=>{
  const value='private sample\nrow two';
  const goal=`Count 「${value}」 please.`;
  const task=db().putTask(makeTask({id:'source',goal}));
  const run=db().putRun(makeRun(task.id,{attemptId:'here'}));
  const where=inlineTextLocation(goal,value)!;
  expect(goal.slice(where.start,where.end)).toBe(value);
  for(const text of ['', ' ', 'missing', 'sample\nrow two\n'])expect(inlineTextLocation(goal,text)).toBeUndefined();
  expect(inlineTextLocation(goal+value,value)).toBeUndefined();
  expect(inlineTextLocation('aaaa','aaa')).toBeUndefined();
  db().ledger({taskId:task.id,runId:run.id,action:'research.tool',initiator:'model',device:'local',
    detail:{name:'plugin_read',plugin:'pi',action:'lines',ok:true,textOnly:true,verbatimLines:2,location:where}});
  const evidence=toolReceipts(task.id,'here');
  expect(evidence).toContain(`goal[${where.start}:${where.end}]`);
  expect(evidence).toContain('complete quoted span');
  expect(evidence).not.toContain('private');
  expect(evidence).not.toContain(where.revision);
  expect(toolReceipts(task.id,'different')).toBe('');
  db().patchTask(task.id,{goal:goal.replace('private','another')});
  expect(toolReceipts(task.id,'here')).not.toContain('verifiedText');
});

test("review only receives successful tools from its own work attempt, excluding arguments", () => {
  const t = db().putTask(makeTask({ id: "root" }));
  const run = db().putRun(makeRun(t.id, { attemptId: "current" }));
  for (const ok of [false, true])
    db().ledger({
      taskId: t.id,
      runId: run.id,
      action: "research.tool",
      initiator: "model",
      device: "local",
      detail: { name: "plugin_read", plugin: "documents", action: ok ? "diff" : "failed", ok, args: ["PRIVATE"] },
    });
  db().ledger({taskId:t.id,runId:run.id,action:'research.tool',initiator:'model',device:'local',
    detail:{name:'plugin_read',plugin:'pi',action:'counter',ok:true,textOnly:true,verbatimLines:4,args:['PRIVATE']}});
  const activity = toolReceipts(t.id, "current");
  expect(toolNameFailure(t.id,'current','4, tool: first_line')).toContain('counter');
  expect(toolNameFailure(t.id,'current','4, tool: unrelated_counter')).toContain('counter');
  expect(toolNameFailure(t.id,'current','4, tool: counter.')).toBeNull();
  expect(toolNameFailure(t.id,'current','4, via plugin_read')).toBeNull();
  expect(toolNameFailure(t.id,'old','4, tool: first_line')).toBeNull();
  expect(activity).toContain('4 line(s), line breaks preserved');
  expect(activity).toContain('one JSON object string with text as the only field');
  expect(activity).toContain("diff");
  expect(activity).not.toContain("failed");
  expect(activity).not.toContain("PRIVATE");
  expect(toolReceipts(t.id, "old")).toBe("");
  expect(toolReceipts("other", "current")).toBe("");
});

import { readRegistry } from '../src/engine/read-registry';
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { browserChallenge, researchBridge, settleBrowserCheck } from "../src/engine/research-bridge";
import { makeRun, makeTask } from "./workspace-comm-support";
import { setProfessionalPluginInstalled } from "../src/professional/install";
import { searchListings, PiSearchLimited } from "../src/pi-ecosystem";
import type { RunSpec } from "../src/harness/types";
import { wireSpec } from "../src/harness/pi-protocol";
const spec = { policy: { web: true, maxToolCalls: 4, tools: "read" }, fallbackToken: "fallback-private" } as RunSpec;
test('read providers expose only the exact actions bound for the turn and reject collisions',()=>{
  const task=makeTask({id:'demo'}),run=makeRun(task.id);
  const context={task,run,scope:'standard' as const,personal:false,web:false};
  const provider=()=>[{offer:{plugin:'demo',action:'count',description:'Count',args:[]},execute:()=> 'ok'}];
  const registry=readRegistry(context,[provider]);
  expect(registry.catalog).toEqual([provider()[0]!.offer]);
  expect(registry.find('demo','count')).toBeFunction();
  expect(registry.find('demo','write')).toBeUndefined();
  expect(()=>readRegistry(context,[provider,provider])).toThrow('Duplicate');
});

test('private reads close outgoing research and Pi package calls before dispatch', async()=>{
  useStore(new Store(':memory:'));
  const task=db().putTask(makeTask({id:'withheld',role:'chat',web:true}));
  const run=makeRun(task.id,{harness:'pi',templateRole:'chat'});
  let privateData=false;
  const bridge=researchBridge(task,run,spec,()=>task,()=>privateData)!;
  expect(bridge.names).toContain('fetch_content');
  for(const source of [{privateInputs:true as const},{imageInputs:[{id:'image',textSha256:'receipt'}]}]){
    const initial=researchBridge(task,{...run,...source},spec,()=>task,()=>false)!;
    await expect(Promise.resolve(initial.call('paper_search',{query:'private item'}))).rejects.toThrow('private inputs');
  }
  privateData=true;
  await expect(Promise.resolve(bridge.call('fetch_content',{url:'https://example.invalid/private'}))).rejects.toThrow('private inputs');
  await expect(Promise.resolve(bridge.call('paper_search',{query:'private item'}))).rejects.toThrow('private inputs');
});

test("browser waits for automatic clearance before requesting one human handoff", async () => {
  const wait = { url: "https://example.org/", title: "Just a moment...", handoff: null };
  const clear = { ...wait, title: "Article" };
  const events: number[] = [];
  const handoff = async () => {
    events.push(-1);
  };
  expect(
    await settleBrowserCheck(
      wait,
      async (ms) => {
        events.push(ms);
        return clear;
      },
      handoff,
    ),
  ).toEqual(clear);
  expect(events).toEqual([1500]);
  events.length = 0;
  await expect(
    settleBrowserCheck(
      wait,
      async (ms) => {
        events.push(ms);
        return wait;
      },
      handoff,
    ),
  ).rejects.toThrow();
  expect(events).toEqual([1500, 3500, -1]);
  events.length = 0;
  expect(await settleBrowserCheck(clear, async () => wait, handoff)).toBe(clear);
  expect(events).toHaveLength(0);
});
test("search listings cannot promote empty responses, continuation hints or verification pages to evidence", () => {
  expect(() => searchListings("**Provider:** degoog\nNo results found.")).toThrow();
  expect(() => searchListings("Error: 429")).toThrow(PiSearchLimited);
  expect(searchListings("https://sqlite.org/\nFull search results are stored as responseId abc")).toBe("https://sqlite.org/");
  expect(browserChallenge("https://google.com.hk/sorry/index?x=123", "Search")).toBeTrue();
  expect(browserChallenge("https://sqlite.org/wal.html", "Write-Ahead Logging")).toBeFalse();
  expect(browserChallenge("https://example.org", "Robot Check")).toBeTrue();
  expect(JSON.stringify(wireSpec(spec, []))).not.toContain("fallback-private");
});
test("research bridge restricts grants to worker roles and refuses knowledge-only, review and notify calls", () => {
  const t = makeTask({ id: "r", web: true });
  const run = makeRun(t.id, { harness: "pi" });
  for (const change of [
    { purpose: "verify" as const },
    { templateRole: "chair" as const },
    { harness: "other" },
    { initiator: "model-call:probe" },
  ])
    expect(researchBridge(t, { ...run, ...change }, spec, () => t)).toBeNull();
  for (const key of ["readingSnapshot", "articleReading", "knowledgeMaintenance", "knowledgeOnly", "actorScope"])
    expect(researchBridge({ ...t, meta: { [key]: key === "actorScope" ? "notify" : "1" } }, run, spec, () => t)).toBeNull();
  expect(researchBridge(t, run, { ...spec, knowledgeOnly: true }, () => t)).toBeNull();
});
for (const role of ["chat", "explore"] as const)
  test(`Pi ${role} chooses only enabled inline reads, with per-call authorization and a bounded budget`, async () => {
    const prev = process.env.VICBOT_PRO_DIR;
    const dir = mkdtempSync(join(tmpdir(), "vic-research-bridge-"));
    process.env.VICBOT_PRO_DIR = dir;
    useStore(new Store(":memory:"));
    try {
      const task = db().putTask(makeTask({ id: "r", role, web: false }));
      const run = makeRun(task.id, { harness: "pi", templateRole: role });
      setProfessionalPluginInstalled("documents", true);
      let allowed = true;
      const bridge = researchBridge(task, run, spec, () => (allowed ? task : null))!;
      expect(bridge.names).toContain("plugin_read");
      expect(bridge.names).not.toContain("web_search");
      expect(bridge.names).not.toContain("ego_read");
      const args = { plugin: "documents", action: "diff", args: ["a", "b"] };
      expect(await bridge.call("plugin_read", args)).toContain("success");
      await expect(Promise.resolve(bridge.call("plugin_read", { ...args, action: "export" }))).rejects.toThrow();
      await expect(Promise.resolve(bridge.call("plugin_read", { ...args, path: "/tmp" }))).rejects.toThrow();
      allowed = false;
      await expect(Promise.resolve(bridge.call("plugin_read", args))).rejects.toThrow("authorization");
      allowed = true;
      setProfessionalPluginInstalled("documents", false);
      await expect(Promise.resolve(bridge.call("plugin_read", args))).rejects.toThrow();
      await expect(Promise.resolve(bridge.call("plugin_read", args))).rejects.toThrow("budget");
    } finally {
      db().close();
      if (prev === undefined) delete process.env.VICBOT_PRO_DIR;
      else process.env.VICBOT_PRO_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

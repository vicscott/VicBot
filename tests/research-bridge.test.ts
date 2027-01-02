import {publicQuery,publicLookupUrl} from '../src/engine/public-query';
import {allowDisclosure,disclosurePreview,sendConfirmedFile} from '../src/engine/disclosure';
import {answerCard} from '../src/engine/tasks';
import {issueDevice,revokeDevice} from '../src/auth';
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

test('one disclosure requires the exact private preview and expires on revocation',async()=>{
  useStore(new Store(':memory:'));
  const {device}=issueDevice('owner','full');
  const actor={device:device.id,scope:'full' as const};
  const task=db().putTask(makeTask({id:'mix',role:'chat',web:true,meta:{actorDevice:device.id,actorScope:'full'}}));
  const run=makeRun(task.id,{harness:'pi',templateRole:'chat'});
  for(const outcome of ['allow','deny','cancel','revoke']){
    let active=true;
    const wait=allowDisclosure(task,run,'test provider','private value',()=>active);
    const card=db().cards({open:true})[0]!;
    expect(JSON.stringify(card)).not.toContain('private value');
    expect(()=>disclosurePreview(card.id,{...actor,scope:'standard'})).toThrow();
    const preview=disclosurePreview(card.id,actor);
    expect(preview.payload).toBe('private value');
    expect(()=>answerCard(card.id,'allow','wrong',actor)).toThrow();
    if(outcome==='revoke')revokeDevice(device.id,{device:'local',scope:'full'});
    else if(outcome==='cancel')active=false;
    else answerCard(card.id,outcome,preview.token,actor);
    expect(await wait).toBe(outcome==='allow');
    expect(()=>answerCard(card.id,'allow',preview.token,actor)).toThrow();
    expect(JSON.stringify(db().card(card.id))).not.toContain(preview.token);
  }
});

test('a file decision binds recipient, filename, version and bytes and is consumed once',async()=>{
  useStore(new Store(':memory:'));
  const actor={device:'local',scope:'full' as const};
  const task=db().putTask(makeTask({id:'send',meta:{actorDevice:'local',actorScope:'full'}}));
  const run=makeRun(task.id,{harness:'pi'});
  const sent:string[]=[];
  for(const outcome of ['deny','edit','rename','version','allow']){
    const file={name:'stats.csv',version:'1',bytes:Buffer.from('a,b')};
    const wait=sendConfirmedFile(task,run,'fixture',()=>file,()=>true,async(to,name,data)=>{sent.push([to,name,Buffer.from(data).toString()].join('/'));});
    const card=db().cards({open:true})[0]!;
    const preview=disclosurePreview(card.id,actor);
    expect(preview.recipient).toBe('fixture');
    expect(JSON.parse(preview.payload)).toMatchObject({name:'stats.csv',version:'1',bytes:3});
    expect(preview.payload).not.toContain('a,b');
    if(outcome==='edit')file.bytes[0]=90;
    if(outcome==='rename')file.name='new.csv';
    if(outcome==='version')file.version='2';
    answerCard(card.id,outcome==='deny'?'deny':'allow',preview.token,actor);
    expect(await wait).toBe(outcome==='allow');
  }
  expect(sent).toEqual(['fixture/stats.csv/a,b']);
});

test('public queries after local reads use anonymous keywords and no approval card',async()=>{
  useStore(new Store(':memory:'));
  const actor={device:'local',scope:'full' as const};
  const task=db().putTask(makeTask({id:'review-paper',role:'chat',web:true,meta:{actorDevice:actor.device,actorScope:actor.scope}}));
  const run=makeRun(task.id,{harness:'pi',templateRole:'chat'});
  const bridge=researchBridge(task,run,spec,()=>task,()=>true)!;
  const call=(query:string)=>Promise.resolve(bridge.call('paper_search',{query},{script:true,current:()=>true}));
  expect(publicQuery('inventory control, 姓名：张三，单位：示例大学，电话：13812345678，key@example.org，密码:abc，密钥:xyz，10.0.0.1')).not.toMatch(/张三|示例|138|example|abc|xyz|10\.0/);
  expect(publicQuery('inventory control')).toBe('inventory control');
  expect(publicQuery('inventory control 我叫李明 微信号:lx_483 Dr. Jane Doe 密码为abc def')).toBe('inventory control');
  expect(publicQuery('MRI patient​@example.org')).toBe('MRI');
  expect(()=>publicQuery('contact user%40example.org')).toThrow('anonymous');
  expect(publicLookupUrl('https://example.org/paper')).toBe('https://example.org/paper');
  expect(()=>publicLookupUrl('https://example.org/?contact=user%2540example.org')).toThrow();
  await expect(call('密码:plainsecret')).rejects.toThrow('anonymous');
  expect(db().cards({open:true})).toHaveLength(0);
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
test('local inline material closes later external dispatch in the same run', async () => {
  const prev = process.env.VICBOT_PRO_DIR;
  const dir = mkdtempSync(join(tmpdir(), "vic-local-inline-"));
  process.env.VICBOT_PRO_DIR = dir;
  useStore(new Store(":memory:"));
  try {
    const task = db().putTask(makeTask({ id: "local-first", role: "chat", web: true }));
    const run = makeRun(task.id, { harness: "pi", templateRole: "chat" });
    setProfessionalPluginInstalled("documents", true);
    const bridge = researchBridge(task, run, spec, () => task)!;
    const version = readRegistry({task,run,scope:"standard",personal:false,web:true}).catalog.find(row=>row.plugin==="documents"&&row.action==="diff")?.version;
    await bridge.call("plugin_read", {plugin:"documents",action:"diff",version,args:["private draft","revision"]});
    await expect(Promise.resolve(bridge.call("fetch_content", {url:"https://example.invalid/public"}))).rejects.toThrow("private inputs");
  } finally {
    db().close();
    if (prev === undefined) delete process.env.VICBOT_PRO_DIR;
    else process.env.VICBOT_PRO_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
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
      const args = { plugin: "documents", action: "diff", version: readRegistry({task,run,scope:"standard",personal:false,web:false}).catalog.find(row=>row.plugin==="documents"&&row.action==="diff")?.version, args: ["a", "b"] };
      expect(args.version).toBeString();
      expect(await bridge.call("plugin_read", args)).toContain("success");
      await expect(Promise.resolve(bridge.call("plugin_read", { ...args, version: "stale" }))).rejects.toThrow();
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

import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const project = resolve(import.meta.dir, "..");
const bun = Bun.which("bun")!;

test("runPiAction executes two installed Pi native extensions and rechecks permission at delivery", async () => {
  const home = mkdtempSync(join(tmpdir(), "vic-pi-package-test-"));
  const packages = join(home, "packages");
  const config = join(home, "config");
  mkdirSync(packages);
  mkdirSync(config);
  const defs = [
    { name: "local-word-count", tool: "count_words", expression: "text.trim().split(/\\s+/).filter(Boolean).length" },
    { name: "local-line-count", tool: "count_lines", expression: "text.length ? text.split(/\\r?\\n/).length : 0" },
  ];
  const actions = [] as Array<Record<string, unknown>>;
  for (const [index, def] of defs.entries()) {
    const dir = join(packages, def.name);
    mkdirSync(dir);
    const source = `export default function (api) { api.registerTool({ name: ${JSON.stringify(def.tool)}, description: "Count local text", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, execute: async (_id, { text }, signal) => { if (signal.aborted) throw Error("cancelled"); ${index === 1 ? 'await new Promise((resolve) => setTimeout(resolve, 450));' : ""} return { content: [{ type: "text", text: String(${def.expression}) }] }; } }); }\n`;
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: def.name, version: "1.0.0", type: "module", pi: { extensions: ["./index.js"] } }));
    writeFileSync(join(dir, "index.js"), source);
    actions.push({ id: `count_${index}`, package: def.name, bin: "extension", sha256: createHash("sha256").update(source).digest("hex"), tool: def.tool, description: def.name, web: false });
  }
  const approvalPath = join(config, "pi-approved.json");
  writeFileSync(approvalPath, JSON.stringify(actions));
  const scriptPath = join(home, "invoke.mjs");
  writeFileSync(scriptPath, `
    const { runPiAction } = await import(${JSON.stringify(join(project, "src/pi-ecosystem.ts"))});
    const fs = await import('node:fs');
    const actionPath = process.env.TEST_APPROVAL;
    const mode = process.argv[2];
    if (mode==='codemode') {
      const load=name=>import(${JSON.stringify(project)}+'/'+name+'.ts');
      const {db,Store,useStore}=await load('src/store');
      const {makeRun,makeTask}=await load('tests/workspace-comm-support');
      const {researchBridge}=await load('src/engine/research-bridge');
      const {codeTool}=await load('src/harness/pi-codemode');
      useStore(new Store(':memory:'));
      const task=db().putTask(makeTask({id:'test-pi',role:'chat',web:false,meta:{actorDevice:'local',actorScope:'full'}}));
      const run=makeRun(task.id,{harness:'pi',templateRole:'chat'});
      const bridge=researchBridge(task,run,{policy:{web:false,maxToolCalls:5,tools:'read'}},()=>task);
      const tool=codeTool(bridge.names.filter(n=>n==='plugins__query'),async()=>{},async(_,name,input)=>
        JSON.parse(await bridge.call(name,input,{script:true,current:()=>true})));
      const code='const {actions}=(await tools.plugins.query({plugin:"pi"})).result;const counts=[];for(const {plugin,action,version} of actions){ const {result}=await tools.plugins.query({plugin,action,version,args:[JSON.stringify({text:"one two three"})]});counts.push(result.text);}return counts.join("/");';
      const result=await tool.execute('test',{code});
      console.log(result.content[0].text);
      process.exit(0);
    }
    if (mode==='registry') {
      const load=name=>import(${JSON.stringify(project)}+'/'+name+'.ts');
      const {db,Store,useStore}=await load('src/store');
      const {makeRun,makeTask}=await load('tests/workspace-comm-support');
      const {readRegistry}=await load('src/engine/read-registry');
      const {pinChoices,actionKey}=await load('src/workflows');
      const {strictResume}=await load('src/engine/session');
      const {researchBridge}=await load('src/engine/research-bridge');
      useStore(new Store(':memory:'));
      const rows=JSON.parse(fs.readFileSync(actionPath,'utf8'));
      const task=db().putTask(makeTask({id:'local',role:'chat',web:false,meta:{actorDevice:'local',actorScope:'full'}}));
      const run=makeRun(task.id,{harness:'pi',templateRole:'chat'});
      const context={task,run,scope:'full',personal:true,web:false};
      const offers=t=>readRegistry({...context,task:t}).catalog.filter(o=>o.plugin==='pi').map(o=>o.action);
      const choose=keys=>({...task,meta:{...task.meta,...pinChoices(keys,false,false)}});
      const pinned=choose([actionKey('pi',rows[1].id,rows[1].sha256)]);
      const auto=offers(task),none=offers(choose([])),chosen=offers(pinned);
      const harness={manifest:{id:'pi',capabilities:{resume:'cursor'}}};
      const original=strictResume(task,harness,true).session;
      db().putSession({...original,nativeId:'pinned-session',state:'live',readsTracked:true,reads:[]});
      const resumed=strictResume(task,harness,true).resume;
      const invoke=readRegistry({...context,task:pinned}).find('pi',rows[1].id);
      const args=[JSON.stringify({text:'one\\ntwo'})];
      const call={args,live:pinned,authorized:()=>pinned,signal:new AbortController().signal};
      const result=await invoke(call);
      const bridge=researchBridge(pinned,run,{policy:{web:false,maxToolCalls:3,tools:'read'}},()=>pinned,()=>true);
      let withheld=false,stale=false;
      try{await bridge.call('plugin_read',{plugin:'pi',action:rows[1].id,args});}catch(e){withheld=e.message.includes('private inputs');}
      fs.writeFileSync(actionPath,'[]');
      try{await invoke(call);}catch(e){stale=e.message.includes('approved');}
      const after=strictResume(task,harness,true).resume;
      const receipts=db().ledgerRows(task.id).filter(r=>r.action==='plugin.receipt').length;
      console.log(JSON.stringify({auto,none,chosen,result,resumed,withheld,stale,after,receipts}));
      process.exit(0);
    }
    if (mode === 'revoke') setTimeout(() => fs.writeFileSync(actionPath, '[]'), 120);
    if (mode === 'web') {
      const rows = JSON.parse(fs.readFileSync(actionPath, 'utf8')); rows[0].web = true; fs.writeFileSync(actionPath, JSON.stringify(rows));
    }
    try {
      const result = await runPiAction(mode === 'second' ? 'count_1' : 'count_0', { text: 'one two three' }, mode !== 'web', mode === 'cancel' ? AbortSignal.timeout(100) : new AbortController().signal);
      process.stdout.write('RESULT:' + result);
    } catch (error) { process.stdout.write('ERROR:' + error.message); }
  `);
  const run = async (mode: string) => {
    const proc = Bun.spawnSync([bun, scriptPath, mode], { cwd: project, env: { ...process.env, VICBOT_HOME: config, VICBOT_PI_PACKAGES_DIR: packages, TEST_APPROVAL: approvalPath }, timeout: 20_000 });
    return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  };
  try {
    const first = await run("first");
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("RESULT:3");
    const second = await run("second");
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("RESULT:1");

    const composed=await run('codemode');
    expect(composed.stderr).toBe('');
    expect(composed.stdout).toContain('3/1');
    const original = readFileSync(approvalPath, "utf8");
    const registry=await run('registry');
    expect(registry.stderr).toBe('');
    expect(JSON.parse(registry.stdout)).toEqual({auto:['count_0','count_1'],none:[],chosen:['count_1'],result:'2',resumed:'pinned-session',withheld:true,stale:true,after:null,receipts:1});
    writeFileSync(approvalPath,original);
    const rows = JSON.parse(original);
    rows[0].sha256 = "0".repeat(64);
    writeFileSync(approvalPath, JSON.stringify(rows));
    expect((await run("first")).stdout).toContain("ERROR:Pi tool disabled or package changed");
    writeFileSync(approvalPath, original);

    const entry = join(packages, defs[0]!.name, "index.js");
    const oldSource = readFileSync(entry, "utf8");
    writeFileSync(entry, oldSource + "// changed entry\n");
    expect((await run("first")).stdout).toContain("ERROR:Pi tool disabled or package changed");
    writeFileSync(entry, oldSource);

    const disabled = JSON.parse(original);
    writeFileSync(approvalPath, JSON.stringify(disabled.slice(1)));
    expect((await run("first")).stdout).toContain("ERROR:Pi tool disabled or package changed");
    writeFileSync(approvalPath, original);

    const web = await run("web");
    expect(web.stdout).toContain("ERROR:Pi tool disabled or package changed");
    writeFileSync(approvalPath, original);

    const revoked = await run("revoke");
    expect(revoked.stdout).toContain("ERROR:Pi tool disabled or package changed");
    writeFileSync(approvalPath, original);
    const cancelled = await run("cancel");
    expect(cancelled.stdout).toContain("ERROR:Pi extension did not return a valid text result");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

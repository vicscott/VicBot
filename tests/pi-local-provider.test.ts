import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnJsonl } from "../src/harness/proc";
import { piIsolation, modelEgress } from "../src/harness/isolation";
import { parseWorkerLine, line, wireSpec } from "../src/harness/pi-protocol";

// A real SDK session and a local, deterministic streaming provider. No inherited credentials.
for (const mode of ["read", "knowledge", "none"] as const) test(mode === "none" ? "Pi delivers the Chair system contract without tools on both planning turns" : mode === "knowledge" ? "Pi exposes only codemode and meters the script plus up to 14 nested reads" : "Pi persists a tool result, resumes it and accounts once per model request", async () => {
  const restricted = mode === "knowledge";
  const chair = mode === "none";
  const root = mkdtempSync(join(tmpdir(), "vic-pi-local-"));
  const agent = join(root, "agent");
  mkdirSync(agent);
  // Simulate a read-only credentials directory. A worker must never acquire this lock.
  writeFileSync(join(agent, "auth.json"), "{}");
  mkdirSync(join(agent, "auth.json.lock"));
  const home = join(root, "private");
  const sessionDir = join(root, "sessions");
  mkdirSync(home);
  mkdirSync(sessionDir);
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.text());
    const tool = !chair && requests.length === 1;
    const code=`let results=[]; for(let i=0;i<${restricted?17:1};i++){try{results.push(await tools.knowledge_query({query:'topic'}))}catch{break}}return results`;
    const delta = tool ? { role:'assistant',tool_calls:[{index:0,id:'call_vic0',type:'function',function:{name:'codemode',arguments:JSON.stringify({code})}}] } : {role:'assistant',content:`answer ${requests.length}`};
    const chunks = [{choices:[{index:0,delta,finish_reason:null}]}, {choices:[{index:0,delta:{},finish_reason:tool ? "tool_calls" : "stop"}], usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}}];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify({id:"local",object:"chat.completion.chunk",model:"mock",created:1,...chunk})}\n\n`).join("") + "data: [DONE]\n\n", {headers:{"Content-Type":"text/event-stream"}});
  }});
  writeFileSync(join(agent,"models.json"), JSON.stringify({providers:{fixture:{baseUrl:`http://127.0.0.1:${server.port}/v1`,api:"openai-completions",apiKey:"local-only",models:[{id:"mock",name:"mock",contextWindow:32000,maxTokens:1000}]}}}));
  const command = process.env.VIC_TEST_COMPILED ? [process.env.VIC_TEST_COMPILED, "__pi-worker"] : [process.execPath, "--no-env-file", join(import.meta.dir,"../src/harness/pi-worker.ts")];
  async function turn(resume: string | null) {
    const policy = {trust:"read",sandbox:"read-only",tools:mode,approvals:"never",thinking:"low",network:false,web:false,maxToolCalls:restricted ? 15 : 2,maxMinutes:1,maxCost:1} as const;
    const isolation = restricted && process.platform === "darwin" ? piIsolation(
      {runId:"mock", cwd:root, sessionDir, resume, system:"test", prompt:"lookup", policy},
      {home, agentDir:agent, egress:modelEgress({agentDir:agent,env:{}}).endpoints},
    ) : undefined;
    const proc = spawnJsonl(command, {cwd:home,keepStdin:true,exactEnv:true,isolation,env:{HOME:home,TMPDIR:home,PATH:process.env.PATH!,PI_CODING_AGENT_DIR:agent,VICBOT_HOME:root}});
    const timer = setTimeout(() => proc.kill(), 12000);
    try {
      proc.write(line({t:'start',spec:wireSpec({...(restricted ? {model:{provider:'fixture',id:'mock'}} : {}),runId:'mock',cwd:root,sessionDir:join(root,'sessions'),resume,system:'VicBot fixture goal 8bd9',prompt:resume?'continue':'lookup',policy},['knowledge_query'])}));
      let id = "";
      const output: string[] = [];
      const checks: string[] = [];
      let tokens = 0, calls = 0;
      for await (const raw of proc.lines) {
        const msg = parseWorkerLine(raw);
        if (msg?.t === "ready") { if(chair) expect(msg.tools).toEqual([]); if(!chair){expect(msg.tools).toEqual(['codemode']);proc.write(line({t:'accepted'}));} id = msg.session; expect(msg.resumed).toBe(!!resume); }
        if(msg?.t==='tool_request'){
          if(msg.name==='codemode'){proc.write(line({t:'tool_result',id:msg.id,ok:true,result:'{}'}));continue;}
          calls++;
          expect(msg.name).toBe('knowledge_query');
          expect(msg.parent).toBe('call_vic0');
          expect(msg.input).toEqual({query:'topic'});
          proc.write(line({t:'tool_result',id:msg.id,ok:true,result:JSON.stringify({ok:true,tool:msg.name,result:{text:'fixture evidence'}})}));
        }
        if (msg?.t === 'prompt_check') checks.push(msg.state);
        if (msg?.t === "event") {
          if (msg.event.kind === "error") throw new Error(msg.event.text);
          if (msg.event.kind === "text") output.push(msg.event.text);
          if (msg.event.kind === "usage") tokens += msg.event.input + msg.event.output;
        }
      }
      expect(await proc.exited, proc.stderr()).toBe(0);
      expect(output).toEqual([chair ? (resume ? "answer 2" : "answer 1") : resume ? "answer 3" : "answer 2"]);
      expect(checks).toEqual(['matched']);
      expect(tokens).toBe(resume || chair ? 12 : 24);
      expect(calls).toBe(resume || chair ? 0 : restricted ? 14 : 1);
      expect(id).toBeTruthy();
      return id;
    } finally { clearTimeout(timer); proc.kill(); await proc.exited; }
  }
  try {
    const id = await turn(null);
    expect(await turn(id)).toBe(id);
    expect(requests).toHaveLength(chair ? 2 : 3);
    for (const request of requests) expect(request).toContain("VicBot fixture goal 8bd9");
    if (chair) {
      for (const request of requests) expect(JSON.parse(request).tools ?? []).toEqual([]);
      return;
    }
    if(restricted){
      expect(requests[1]).toContain('did not complete all reads');
      expect(requests[1]).not.toContain('fixture evidence');
    }else expect(requests[1]).toContain('fixture evidence');
    expect(requests[2]).toContain("answer 2");
    if (restricted) expect(requests[1]).toContain("last tool call");
  } finally { server.stop(true); rmSync(root,{recursive:true,force:true}); }
}, 30000);

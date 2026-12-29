import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";

// Use the SDK of the operator's Pi installation, including its extension/module resolver.
// The process has no AgentSession, private conversation, model credentials or UI. It may
// invoke only a pinned package's stateless tool. Plugins with hooks need a full Pi session.
export function installedSdk() {
  const cli = Bun.which("pi");
  if (!cli) return null;
  try {
    const dir = dirname(realpathSync(cli));
    return [resolve(dir, "../index.js"), join(dir, "index.js")].find((file) => existsSync(file)) ?? null;
  } catch {
    return null;
  }
}
const runner = String.raw`
import {existsSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const [sdk,entry,tool]=process.argv.slice(1);
const {DefaultResourceLoader,SettingsManager}=await import(pathToFileURL(sdk));
const ai=['../node_modules/@earendil-works/pi-ai/dist/index.js','../../pi-ai/dist/index.js'].map(file=>resolve(dirname(sdk),file)).find(file=>existsSync(file));
const {validateToolArguments}=await import(pathToFileURL(ai));
const loader=new DefaultResourceLoader({cwd:process.cwd(),agentDir:process.env.PI_CODING_AGENT_DIR,
  settingsManager:SettingsManager.inMemory(),noExtensions:true,additionalExtensionPaths:[entry],
  noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true});
await loader.reload();
const {extensions,errors}=loader.getExtensions();
if(errors.length || extensions.length!==1) throw Error('Failed to load pinned extension');
const extension=extensions[0];
if(extension.handlers.size) throw Error('Session lifecycle required');
if(!tool){
 const tools=[...extension.tools.values()].map(({definition:d})=>({name:d.name,description:d.description,schema:d.parameters}));
 process.stdout.write(JSON.stringify({text:JSON.stringify(tools)}));
}else{
const def=extension.tools.get(tool)?.definition;
if(!def) throw Error('Unknown tool');
let body='';for await(const chunk of process.stdin) body+=chunk;
const args=validateToolArguments(def,{type:'toolCall',id:'vic',name:tool,arguments:JSON.parse(body)});
const signal=AbortSignal.timeout(14000);
const result=await def.execute('vic',args,signal,undefined,{cwd:process.cwd(),hasUI:false,signal});
if(result.isError) throw Error('Extension rejected call');
const text=result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').slice(0,18000);
process.stdout.write(JSON.stringify({text}));
}
`;
export function invokeNative(
  node: string,
  home: string,
  env: Record<string, string>,
  entry: string,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const sdk = installedSdk();
  if (!sdk) throw Error("Install the Pi SDK alongside the Pi CLI");
  return new Promise((done, fail) => {
    const child = execFile(
      node,
      ["--input-type=module", "-e", runner, sdk, entry, tool],
      { cwd: home, env, signal, timeout: 18000, killSignal: "SIGKILL", maxBuffer: 256000 },
      (error, output) => {
        if (!error)
          try {
            const result = JSON.parse(output);
            if (typeof result.text === "string" && result.text.trim()) return done(result.text.slice(0, 18000));
          } catch {
            /* Never expose extension diagnostics to the model. */
          }
        fail(Error("Pi extension did not return a valid text result"));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(args));
  });
}

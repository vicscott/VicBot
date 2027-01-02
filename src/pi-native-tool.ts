import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { COMPILED, ROOT } from "./config";

// Prefer an explicitly installed Pi SDK alongside the Pi CLI when present, and fall back to
// VicBot's embedded `@earendil-works/pi-coding-agent` SDK so standalone installs work without
// downloading an external Pi agent.
export function installedSdk(): string | null {
  const cli = Bun.which("pi");
  if (cli) {
    try {
      const dir = dirname(realpathSync(cli));
      const found = [resolve(dir, "../index.js"), join(dir, "index.js")].find((file) => existsSync(file));
      if (found) return found;
    } catch {}
  }
  if (COMPILED) return "embedded";
  try {
    const embedded = Bun.resolveSync("@earendil-works/pi-coding-agent", ROOT);
    if (embedded && existsSync(embedded)) return embedded;
  } catch {}
  const local = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  return existsSync(local) ? local : null;
}

/** In-process runner invoked by `vic __pi-native-tool` inside compiled standalone binaries. */
export async function runEmbeddedNativeTool(entry: string, tool: string): Promise<void> {
  const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { validateToolArguments } = await import("@earendil-works/pi-ai");
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.env.PI_CODING_AGENT_DIR ?? "",
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    additionalExtensionPaths: [entry],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  if (errors.length || extensions.length !== 1) throw Error("Failed to load pinned extension");
  const extension = extensions[0]!;
  if (extension.handlers.size) throw Error("Session lifecycle required");
  if (!tool) {
    const tools = [...extension.tools.values()].map(({ definition: d }) => ({
      name: d.name,
      description: d.description,
      schema: d.parameters,
    }));
    process.stdout.write(JSON.stringify({ text: JSON.stringify(tools) }));
    return;
  }
  const def = extension.tools.get(tool)?.definition;
  if (!def) throw Error("Unknown tool");
  let body = "";
  for await (const chunk of process.stdin) body += chunk;
  const args = validateToolArguments(def, { type: "toolCall", id: "vic", name: tool, arguments: JSON.parse(body) });
  const signal = AbortSignal.timeout(14000);
  const result = await def.execute("vic", args, signal, undefined, { cwd: process.cwd(), hasUI: false, signal } as never);
  if (result.isError) throw Error("Extension rejected call");
  const text = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").slice(0, 18000);
  process.stdout.write(JSON.stringify({ text }));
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
  if (!sdk) throw Error("Embedded Pi SDK is unavailable");
  const cmd = sdk === "embedded" ? process.execPath : node;
  const argv =
    sdk === "embedded"
      ? ["__pi-native-tool", entry, tool]
      : ["--input-type=module", "-e", runner, sdk, entry, tool];
  return new Promise((done, fail) => {
    const child = execFile(
      cmd,
      argv,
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

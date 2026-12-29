import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { HOME } from "./config";
import { installedSdk, invokeNative } from "./pi-native-tool";

// Only host configuration can name executables. Never discover a program in the task cwd.
export interface PiAction {
  id: string;
  package: string;
  bin: string;
  sha256: string;
  tool: string;
  description: string;
  web: boolean;
}
export function roots() {
  const override = process.env.VICBOT_PI_PACKAGES_DIR;
  if (override) return [resolve(override)];
  return [
    ...new Set(
      [process.env.VICBOT_PI_AGENT_DIR, join(HOME, "pi", "agent"), join(homedir(), ".pi", "agent")]
        .filter((dir): dir is string => !!dir)
        .map((dir) => join(dir, "npm", "node_modules")),
    ),
  ];
}
export function entry(pkg: string, bin: string) {
  if (!/^(?:@[a-z0-9_-]+\/)?[a-z0-9_-]+$/.test(pkg) || !/^[a-zA-Z0-9_-]+$/.test(bin)) return null;
  for (const root of roots()) {
    try {
      const base = realpathSync(join(root, pkg));
      if (!base.startsWith(realpathSync(root) + sep)) continue;
      const manifest = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
      const native = /^extension(?:_\d+)?$/.test(bin);
      const rel = native
        ? manifest.pi?.extensions?.[Number(bin.split("_")[1] ?? 0)]
        : typeof manifest.bin === "string" && bin === pkg
          ? manifest.bin
          : manifest.bin?.[bin];
      if (manifest.name !== pkg || typeof rel !== "string") continue;
      const path = resolve(base, rel);
      const file = realpathSync(native ? ([join(path, "index.js"), join(path, "index.ts")].find((p) => existsSync(p)) ?? path) : path);
      if (file.startsWith(base + sep) && (native ? /\.[cm]?[jt]s$/ : /\.[cm]?js$/).test(file)) return file;
    } catch {
      /* Not installed in this Pi agent. */
    }
  }
  return null;
}
export function piWebEntry() {
  if (process.env.VICBOT_PI_WEB === "0" || !Bun.which("node")) return null;
  return entry("pi-web-access", "pi-web-access-mcp");
}
export function piActions(): PiAction[] {
  const files = ["pi-tools.json", "pi-approved.json"].map((name) => join(HOME, name));
  if (!Bun.which("node")) return [];
  try {
    const rows: PiAction[] = files.flatMap((file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []));
    if (!Array.isArray(rows)) return [];
    return rows.filter(
      (r) =>
        r &&
        typeof r.id === "string" &&
        /^[a-z][a-z0-9_]{1,38}$/.test(r.id) &&
        typeof r.tool === "string" &&
        /^[\w.-]{1,80}$/.test(r.tool) &&
        typeof r.description === "string" &&
        r.description.length <= 5000 &&
        typeof r.web === "boolean" &&
        typeof r.package === "string" &&
        typeof r.bin === "string" &&
        r.package !== "pi-web-access" &&
        typeof r.sha256 === "string" &&
        /^[0-9a-f]{64}$/.test(r.sha256) &&
        (!/^extension(?:_\d+)?$/.test(r.bin) || installedSdk()) &&
        rows.filter((other) => other?.id === r.id).length === 1 &&
        approvedFile(r),
    );
  } catch {
    return [];
  }
}

function approvedFile(row: PiAction) {
  const file = entry(row.package, row.bin);
  if (!file) return null;
  return createHash("sha256").update(readFileSync(file)).digest("hex") === row.sha256 ? file : null;
}
function environment(home: string) {
  return {
    HOME: home,
    TMPDIR: home,
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  };
}
// A fresh MCP connection keeps server-side state, caches and tool names separate across calls.
// Third-party programs are trusted host code. A private cwd and a minimal env are not a sandbox.
async function invoke(file: string, tool: string, args: Record<string, unknown>, signal: AbortSignal, custom = false) {
  const node = Bun.which("node");
  if (!node || signal.aborted) throw Error("Pi tool unavailable");
  const home = mkdtempSync(join(tmpdir(), "vic-pi-tool-"));
  const client = new McpClient({ name: "vicbot", version: "1", connectTimeoutMs: 4000, requestTimeoutMs: 12000 });
  const transport = new StdioTransport({
    command: node,
    args: [file],
    cwd: home,
    inheritEnv: false,
    env: environment(home),
    maxMessageBytes: 2_000_000,
    maxStderrBytes: 4096,
    closeTimeoutMs: 500,
  });
  try {
    await client.connect(transport);
    const available = await client.listTools({ signal });
    if (custom && !tool)
      return JSON.stringify(
        available
          .filter((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint !== true)
          .map((t) => ({ name: t.name, description: t.description, schema: t.inputSchema })),
      );
    const selected = available.find((t) => t.name === tool);
    if (!selected || (custom && (selected.annotations?.readOnlyHint !== true || selected.annotations?.destructiveHint === true)))
      throw Error("No approved read-only tool");
    const result = await client.callTool(tool, args, { signal });
    const text = result.content
      .flatMap((c) => (c.type === "text" ? [c.text] : []))
      .join("\n")
      .trim();
    if (result.isError || !text) {
      if (/\b429\b|rate.limit|bot check|captcha|robot check/i.test(text)) throw new PiSearchLimited();
      throw Error("Pi tool returned no usable evidence");
    }
    return text.slice(0, 18000);
  } finally {
    try {
      await client.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}
export async function inspectPiEntry(file: string, native: boolean) {
  const signal = AbortSignal.timeout(20000);
  if (!native) return JSON.parse(await invoke(file, "", {}, signal, true));
  const home = mkdtempSync(join(tmpdir(), "vic-inspect-"));
  try {
    return JSON.parse(await invokeNative(Bun.which("node")!, home, environment(home), file, "", {}, signal));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
export async function runPiAction(id: string, args: Record<string, unknown>, web: boolean, signal: AbortSignal) {
  const action = piActions().find((row) => row.id === id);
  const file = action && approvedFile(action);
  if (!action || !file || (action.web && !web)) throw Error("Pi tool disabled or package changed");
  const checkResult = (text:string) => {
    if (signal.aborted) throw Error('Pi tool cancelled');
    const current=piActions().find(row=>row.id===id);
    if (!current || JSON.stringify(current)!==JSON.stringify(action) || approvedFile(current)!==file)
      throw Error('Pi tool disabled or package changed');
    return text;
  };
  if (/^extension(?:_\d+)?$/.test(action.bin)) {
    const home = mkdtempSync(join(tmpdir(), "vic-native-tool-"));
    try {
      return checkResult(await invokeNative(Bun.which("node")!, home, environment(home), file, action.tool, args, signal));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  return checkResult(await invoke(file, action.tool, args, signal, true));
}
export class PiSearchLimited extends Error {
  constructor() {
    super("Pi search provider rate limited or challenged the request");
  }
}
export async function piSearch(query: string, signal: AbortSignal) {
  const file = piWebEntry();
  if (!file) throw Error("Pi Web Access MCP is unavailable");
  // Provider choice, model settings, proxy, local media and credential access never come from the model.
  const provider = process.env.VICBOT_PI_SEARCH_PROVIDER || "exa";
  if (!["exa", "duckduckgo", "degoog"].includes(provider)) throw Error("Unsupported search provider");
  const text = await invoke(file, "web_search", { query, numResults: 5, provider, includeContent: false }, signal);
  return searchListings(text);
}
export function searchListings(text: string) {
  const listings = text.split("Full search results are stored as responseId")[0]!.trim();
  if (!/https?:\/\/[^\s]+/i.test(listings)) {
    if (/\b429\b|rate.limit|bot check|captcha|robot check/i.test(listings)) throw new PiSearchLimited();
    throw Error("No usable search listings");
  }
  return listings;
}

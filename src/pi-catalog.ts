import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { HOME } from "./config";
import { entry, roots, inspectPiEntry, piActions, type PiAction } from "./pi-ecosystem";
import { db } from "./store";
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const approved = join(HOME, "pi-approved.json");
function grants(): PiAction[] {
  if (!existsSync(approved)) return [];
  const rows = JSON.parse(readFileSync(approved, "utf8"));
  if (!Array.isArray(rows)) throw Error("Invalid Pi approvals");
  return rows;
}
function save(rows: PiAction[]) {
  mkdirSync(HOME, { recursive: true });
  const temp = approved + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(rows, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(temp, approved);
}
function names(dir: string) {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}
type Item = {
  id: string;
  package: string;
  bin: string;
  sha256: string;
  kind: "native" | "mcp" | "skill";
  description: string;
  file: string;
  version: string;
};
function inventory() {
  const items = new Map<string, Item>();
  function add(pkg: string, bin: string, kind: Item["kind"], file: string, description: string, version: string) {
    const id = "p" + hash(JSON.stringify([pkg, bin])).slice(0, 20);
    if (items.has(id)) return;
    items.set(id, {
      id,
      package: pkg,
      bin,
      kind,
      file,
      description: description.slice(0, 600),
      version,
      sha256: hash(readFileSync(file)),
    });
  }
  function skills(dir: string, source: string, version = "", base = dir, seen = new Set<string>()) {
    try {
      const path = realpathSync(dir);
      if (seen.has(path)) return;
      seen.add(path);
      if (statSync(path).isFile()) {
        if (!dir.endsWith(".md") || statSync(path).size > 256000) return;
        const text = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
        if (!text.startsWith("---\n")) return;
        const end = text.indexOf("\n---", 4);
        if (end < 0) return;
        const meta = Bun.YAML.parse(text.slice(4, end)) as Record<string, unknown>;
        if (typeof meta?.name !== "string" || typeof meta.description !== "string" || meta["disable-model-invocation"] === true)
          return;
        add(source, "skill:" + meta.name, "skill", path, meta.description, version);
        return;
      }
      if (existsSync(join(path, "SKILL.md"))) {
        skills(join(path, "SKILL.md"), source, version, base, seen);
        return;
      }
      for (const name of names(path))
        if (!name.startsWith(".") && name !== "node_modules" && (dir === base || name === "SKILL.md" || !name.includes(".")))
          skills(join(path, name), source, version, base, seen);
    } catch {
      /* malformed or inaccessible skill */
    }
  }
  const agents = process.env.VICBOT_PI_AGENT_DIR
    ? [process.env.VICBOT_PI_AGENT_DIR]
    : [join(HOME, "pi", "agent"), join(homedir(), ".pi", "agent")];
  for (const agent of agents) skills(join(agent, "skills"), "user");
  if (!process.env.VICBOT_PI_AGENT_DIR) skills(join(homedir(), ".agents", "skills"), "agents");
  for (const root of roots())
    for (const pkg of names(root).flatMap((n) => (n.startsWith("@") ? names(join(root, n)).map((x) => n + "/" + x) : [n]))) {
      if (pkg.startsWith(".")) continue;
      try {
        const base = realpathSync(join(root, pkg));
        if (!base.startsWith(realpathSync(root) + sep)) continue;
        const m = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
        if (m.name !== pkg) continue;
        const version = String(m.version ?? "");
        for (const rel of Array.isArray(m.pi?.skills) ? m.pi.skills : []) {
          const dir = resolve(base, rel);
          if (dir.startsWith(base + sep)) skills(dir, pkg, version);
        }
        if (pkg === "pi-web-access") continue;
        const bins = typeof m.bin === "string" ? [pkg] : Object.keys(m.bin ?? {});
        const native = Array.isArray(m.pi?.extensions)
          ? m.pi.extensions.map((_: unknown, i: number) => (i ? "extension_" + i : "extension"))
          : [];
        for (const bin of [...native, ...bins.filter((b) => b.includes("mcp") || pkg.includes("mcp"))]) {
          const file = entry(pkg, bin);
          if (file) add(pkg, bin, native.includes(bin) ? "native" : "mcp", file, String(m.description ?? ""), version);
        }
      } catch {
        /* missing package */
      }
    }
  return items;
}
export function piCatalog() {
  const actions = piActions();
  const active = new Set([...actions, ...enabledSkills()].map((a) => a.id));
  const saved = grants();
  const manual = actions.filter((a) => !saved.some((s) => s.id === a.id));
  return {
    items: [...inventory().values()].map(({ file, ...row }) => row),
    approved: [...saved, ...manual].map((a) => ({
      id: a.id,
      package: a.package,
      bin: a.bin,
      tool: a.tool,
      web: a.web,
      active: active.has(a.id),
      manual: manual.includes(a),
    })),
  };
}
export function enabledSkills() {
  const rows = grants().filter((a) => a.bin.startsWith("skill:"));
  if (!rows.length) return [];
  const all = inventory();
  return rows.filter((a) => all.get(a.id)?.sha256 === a.sha256);
}
export function readSkill(id: string, digest: string) {
  const item = inventory().get(id);
  if (!item || item.kind !== "skill" || !grants().some((a) => a.id === id && a.sha256 === digest)) throw Error("Skill revoked");
  const bytes = readFileSync(item.file);
  if (hash(bytes) !== digest) throw Error("Skill changed");
  return bytes.toString("utf8");
}
export async function managePi(input: Record<string, unknown>, device: string) {
  if (device !== "local") throw Error("Use the local VicBot host to approve code");
  const { op, id, sha256, tool, web } = input;
  if (typeof id !== "string" || !["install", "inspect", "approve", "revoke"].includes(String(op)))
    throw Error("Select an installed Pi entry");
  if (op === "install") {
    if (!/^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9_.-]*@[0-9]+\.[0-9]+\.[0-9]+$/.test(id))
      throw Error("Specify an npm package with exact version, e.g. pi-web-access@0.47.0");
    if (process.env.VICBOT_PI_PACKAGES_DIR) throw Error("Custom package directory configured. Install using its own Pi agent.");
    const pi = Bun.which("pi");
    if (pi) {
      const agent = process.env.VICBOT_PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
      try {
        await promisify(execFile)(pi, ["install", "npm:" + id, "--no-approve"], {
          cwd: homedir(),
          env: { HOME: homedir(), PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent },
          timeout: 120000,
        });
      } catch {
        throw Error("Pi could not install this npm package. Check the name, version and registry.");
      }
    } else {
      // Standalone install without external Pi CLI: install into VicBot's own Pi npm directory
      // so `roots()` in src/pi-ecosystem.ts discovers it automatically.
      const pkgDir = join(HOME, "pi", "agent", "npm");
      mkdirSync(pkgDir, { recursive: true, mode: 0o700 });
      const pkgJson = join(pkgDir, "package.json");
      if (!existsSync(pkgJson)) writeFileSync(pkgJson, '{"name":"vicbot-pi-packages","private":true}\n', { mode: 0o600 });
      const bunBin = Bun.which("bun");
      const npmBin = Bun.which("npm");
      if (!bunBin && !npmBin) {
        throw Error("No Pi CLI, bun, or npm found on PATH to install external npm packages.");
      }
      try {
        await promisify(execFile)(
          bunBin ?? npmBin!,
          bunBin ? ["add", "--exact", id] : ["install", "--no-save", "--exact", id],
          { cwd: pkgDir, env: { HOME: homedir(), PATH: process.env.PATH }, timeout: 120000 },
        );
      } catch {
        throw Error("Could not install this npm package. Check the name, version and registry.");
      }
    }
  } else if (op === "revoke") {
    save(grants().filter((a) => a.id !== id));
  } else {
    const item = inventory().get(id);
    if (!item || item.sha256 !== sha256 || typeof op !== "string") throw Error("Entry changed. Refresh the catalogue.");
    const skill = item.kind === "skill";
    const tools: { name: string; description: string; schema: unknown }[] = skill
      ? [{ name: item.bin.slice(6), description: item.description, schema: {} }]
      : await inspectPiEntry(item.file, item.kind === "native");
    if (!Array.isArray(tools) || inventory().get(id)?.sha256 !== sha256) throw Error("Invalid Pi tool list or entry changed");
    if (op === "inspect") return { tools };
    const selected = tools.find((t) => t.name === tool);
    if (op !== "approve" || !selected || typeof web !== "boolean" || (!skill && !/^[\w.-]{1,80}$/.test(selected.name)))
      throw Error("Select an offered read-only tool");
    if (
      !skill &&
      piCatalog().approved.some((a) => a.manual && a.package === item.package && a.bin === item.bin && a.tool === selected.name)
    )
      throw Error("This tool is already managed by pi-tools.json");
    const action: PiAction = {
      id: skill ? id : "t" + hash(JSON.stringify([id, tool])).slice(0, 20),
      package: item.package,
      bin: item.bin,
      tool: selected.name,
      sha256: item.sha256,
      description: skill
        ? item.description
        : `${selected.name} ${selected.description ?? ""} JSON ${JSON.stringify(selected.schema)}`.slice(0, 5000),
      web: !skill && web,
    };
    save([...grants().filter((a) => a.id !== action.id), action]);
  }
  db().ledger({ taskId: null, runId: null, action: "pi.approval", initiator: "person", device, detail: { op, id, tool } });
  return piCatalog();
}

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Resolved per call, so a test or an eval can point the home somewhere else at runtime. */
function home(): string {
  return process.env.VICBOT_HOME ?? join(homedir(), ".vicbot");
}

/**
 * Feature flags for the V2 rollout.
 *
 * The rule that matters: a flag chooses *behaviour*, never *permission*. Turning a flag off can make
 * the daemon fall back to the older path; it can never make a scope check pass. That is why the
 * authorization code has no flag in it at all.
 *
 * Order: an explicit environment value wins over \`$VICBOT_HOME/config/flags.json\`, which wins over the
 * default in this table. The order is recorded in \`flagView()\` so an operator can see which one applied.
 */

export interface FlagSpec {
  key: string;
  /** What the person sees change when this is on. */
  what: string;
  def: boolean;
  /** The older behaviour when off. */
  off: string;
}

export const FLAGS: readonly FlagSpec[] = [
  { key: "continuity.recall", what: "answer yesterday's round from short-term memory before queueing", def: true, off: "every message goes to the router, as before" },
  { key: "continuity.graded", what: "one lightweight follow-up turn (L1) on the short-term brief", def: true, off: "follow-ups take the ordinary route" },
  { key: "continuity.retrieval", what: "answer a knowledge question from wiki and evidence (L2)", def: true, off: "knowledge questions take the ordinary route" },
  { key: "wiki.write", what: "the Librarian writes accepted outcomes into the long-term wiki", def: true, off: "no wiki writes; raw records only" },
  { key: "wiki.read", what: "wiki pages are read when answering", def: true, off: "wiki pages are not read (writes still land)" },
  { key: "knowledge.graph", what: "bounded KAG traversal", def: true, off: "authorized direct retrieval only" },
  { key: "retrieval.unified", what: "one retrieval entry point across wiki, memory, library and conversations", def: true, off: "existing per-source retrieval only" },
  { key: "recall.dynamic", what: "a run may recall long-term notes when new tool content names a record it does not hold", def: true, off: "only the prompt's baseline recall runs" },
  { key: "bots.ephemeral", what: "temporary bots with their own grant, budget and expiry", def: true, off: "no new temporary bots; existing children still run" },
  { key: "execution.resolver", what: "bot/route/harness/model resolved independently before a run", def: true, off: "the harness list decides, as before" },
];

const known = new Map(FLAGS.map((flag) => [flag.key, flag]));
const overrides = new Map<string, boolean>();

function envKey(key: string): string {
  return `VICBOT_FLAG_${key.replace(/[.\-]/g, "_").toUpperCase()}`;
}

function configPath(): string {
  return join(home(), "config", "flags.json");
}

function readConfig(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parse(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const normal = value.trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(normal)) return true;
  if (["0", "false", "off", "no"].includes(normal)) return false;
  return null;
}

/** The effective value of one flag. */
export function flag(key: string): boolean {
  const spec = known.get(key);
  if (!spec) return false;
  const override = overrides.get(key);
  if (override !== undefined) return override;
  const fromEnv = parse(process.env[envKey(key)]);
  if (fromEnv !== null) return fromEnv;
  const fromFile = parse(typeof readConfig()[key] === "boolean" ? String(readConfig()[key]) : undefined);
  if (fromFile !== null) return fromFile;
  return spec.def;
}

/** Where the effective value came from, for an operator asking "why is this on?". */
export function flagSource(key: string): "override" | "env" | "file" | "default" | "unknown" {
  if (!known.has(key)) return "unknown";
  if (overrides.has(key)) return "override";
  if (parse(process.env[envKey(key)]) !== null) return "env";
  if (typeof readConfig()[key] === "boolean") return "file";
  return "default";
}

export function setFlag(key: string, value: boolean | null): void {
  if (value === null) overrides.delete(key);
  else overrides.set(key, value);
}

export function resetFlags(): void {
  overrides.clear();
}

export function flagView(): { key: string; value: boolean; source: string; what: string; off: string }[] {
  return FLAGS.map((spec) => ({ key: spec.key, value: flag(spec.key), source: flagSource(spec.key), what: spec.what, off: spec.off }));
}

/** Writes the defaults to \`config/flags.json\` without changing what is effectively on. */
export function writeFlagDefaults(): string {
  const path = configPath();
  mkdirSync(join(home(), "config"), { recursive: true, mode: 0o700 });
  const current = readConfig();
  for (const spec of FLAGS) if (typeof current[spec.key] !== "boolean") current[spec.key] = spec.def;
  writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  return path;
}

/**
 * Permission checks are not flags. This exists so the invariant is visible in one place: any code
 * asking "may this reader see this scope" must call the grant, and no flag may skip it.
 */
export const PERMISSION_IS_NOT_A_FLAG = true;

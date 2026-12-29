import { EFFORTS, ROUTES } from "../types";
import type { Manifest } from "./types";

const ROLES = ["worker", "verify", "chair", "tune", "plan"];

function fail(id: string, msg: string): never {
  throw new Error(`manifest ${id}: ${msg}`);
}

function strings(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

const SERVE_KEYS = ["route", "effort", "role"] as const;

/** A serve rule must be an object with known fields; a typo must not silently widen it to a wildcard. */
function parseServes(id: string, raw: unknown): Manifest["serves"] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail(id, "serves must be an array");
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(id, `serves[${index}] must be an object`);
    const rule = entry as Record<string, unknown>;
    for (const key of Object.keys(rule)) if (!SERVE_KEYS.includes(key as (typeof SERVE_KEYS)[number])) fail(id, `serves[${index}] has unknown field ${key}`);
    if (rule.route !== undefined && !(ROUTES as readonly string[]).includes(rule.route as string)) fail(id, `serves[${index}] has unknown route ${String(rule.route)}`);
    if (rule.effort !== undefined && !(EFFORTS as readonly string[]).includes(rule.effort as string)) fail(id, `serves[${index}] has unknown effort ${String(rule.effort)}`);
    if (rule.role !== undefined && !ROLES.includes(rule.role as string)) fail(id, `serves[${index}] has unknown role ${String(rule.role)}`);
    return rule as Manifest["serves"][number];
  });
}

/** Validates a harness.json. Protocol major must be 1; unknown manifest fields are ignored. */
export function parseManifest(raw: unknown): Manifest {
  if (!raw || typeof raw !== "object") throw new Error("manifest: not an object");
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(m.id) ? m.id : fail(String(m.id), "id must be lowercase [a-z0-9-]");
  if (typeof m.protocol !== "string" || m.protocol.split(".")[0] !== "1") fail(id, `unsupported protocol ${String(m.protocol)}`);
  const entry = m.entry as Record<string, unknown> | undefined;
  if (!entry || (entry.kind !== "in-process" && entry.kind !== "stdio")) fail(id, "entry.kind must be in-process or stdio");
  const MAX_TOKEN = 1024;
  if (!strings(entry.cmd) || entry.cmd.length === 0) fail(id, "entry.cmd must be a non-empty string array");
  if (entry.cmd.some((token) => token.length > MAX_TOKEN)) fail(id, `entry.cmd tokens must be at most ${MAX_TOKEN} characters`);
  if (entry.kind === "in-process" && typeof entry.module !== "string") fail(id, "in-process entry needs a module");
  const caps = (m.capabilities ?? {}) as Record<string, unknown>;
  const routes = strings(m.routes) ? m.routes : fail(id, "routes must be a string array");
  for (const r of routes) if (!(ROUTES as readonly string[]).includes(r)) fail(id, `unknown route ${r}`);
  const roles = m.roles === undefined ? ["worker"] : strings(m.roles) ? m.roles : fail(id, "roles must be a string array");
  if (!roles.length) fail(id, "roles must name at least one role");
  for (const r of roles) if (!ROLES.includes(r)) fail(id, `unknown role ${r}`);
  const probe = strings(m.probe) ? m.probe : ["--version"];
  if (probe.some((token) => token.length > MAX_TOKEN)) fail(id, `probe tokens must be at most ${MAX_TOKEN} characters`);
  const serves = parseServes(id, m.serves);
  return {
    id,
    name: typeof m.name === "string" ? m.name : id,
    protocol: m.protocol as string,
    entry: entry as Manifest["entry"],
    probe,
    capabilities: {
      approvals: caps.approvals === true,
      steering: caps.steering === true,
      resume: caps.resume === "cursor" ? "cursor" : "none",
      effort: strings(caps.effort) ? caps.effort : [],
      sandbox: strings(caps.sandbox) ? caps.sandbox : [],
      images: caps.images === true,
      system: caps.system === "append" ? "append" : "preamble",
      web: caps.web === true,
      hostTools: caps.hostTools === true,
      model: caps.model === true,
      usage: caps.usage === "per-request" ? "per-request" : caps.usage === "per-run" ? "per-run" : "none",
    },
    routes: routes as Manifest["routes"],
    serves,
    roles: roles as Manifest["roles"],
    rank: typeof m.rank === "number" ? m.rank : 100,
    cost: m.cost === "api" || m.cost === "free" ? m.cost : "subscription",
    test: m.test === true,
  };
}

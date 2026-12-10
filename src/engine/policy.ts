import { DEFAULT_TRUST } from "../config";
import { harnessHealth } from "../harness/health";
import { available, harness, harnesses, type Installed } from "../harness/registry";
import { preferenceKey, readHarnessState } from "../harness/state";
import type { HarnessPolicy, ServeRole } from "../harness/types";
import type { Effort, Route, Trust } from "../types";
import { TRUSTS } from "../types";
import type { Reserve } from "./budget";

const SANDBOX: Record<Trust, HarnessPolicy["sandbox"]> = { read: "read-only", workspace: "workspace-write", full: "danger-full-access" };
const TOOLS: Record<Trust, HarnessPolicy["tools"]> = { read: "read", workspace: "edit", full: "all" };
const THINKING: Record<Effort, HarnessPolicy["thinking"]> = { quick: "low", standard: "medium", deep: "high" };

export function defaultTrust(route: Route): Trust {
  return DEFAULT_TRUST[route];
}

/** A handoff or a child may lower trust, never raise it. */
export function lowerTrust(parent: Trust, wanted: Trust): Trust {
  return TRUSTS.indexOf(wanted) < TRUSTS.indexOf(parent) ? wanted : parent;
}

/** The one table that decides sandbox, tools and thinking. Adapters translate it into flags. */
export function policyFor(effort: Effort, trust: Trust, reserve: Reserve, web = false, tools?: HarnessPolicy["tools"]): HarnessPolicy {
  const toolMode = tools ?? TOOLS[trust];
  return {
    trust,
    sandbox: SANDBOX[trust],
    tools: toolMode,
    approvals: "never",
    thinking: THINKING[effort],
    network: toolMode !== "none" && trust !== "read",
    web: toolMode !== "none" && web,
    maxToolCalls: toolMode === "none" ? 0 : reserve.toolCalls,
    maxMinutes: reserve.minutes,
    maxCost: reserve.cost,
  };
}

/** The roughest eligibility test used by selection, and by explanations of why nothing was picked. */
function eligible(h: Installed, opts: { route: Route; effort: Effort; role: ServeRole }): boolean {
  return h.manifest.roles.includes(opts.role) && h.manifest.routes.includes(opts.route);
}

function matches(h: Installed, route: Route, effort: Effort, role: ServeRole): boolean {
  return h.manifest.serves.some((rule) => (rule.role ?? "worker") === role && (!rule.route || rule.route === route) && (!rule.effort || rule.effort === effort));
}

/** A broken state file must not stop routing; the settings endpoint surfaces that error separately. */
function preferredId(route: Route, effort: Effort): string | null {
  try {
    return readHarnessState().preferred[preferenceKey(route, effort)] ?? null;
  } catch {
    return null;
  }
}

function preferredRoleId(role: ServeRole): string | null {
  try {
    return readHarnessState().rolePreferred?.[role] ?? null;
  } catch {
    return null;
  }
}

/**
 * Picks a harness from the installed manifests: the lowest rank whose `serves` rules match,
 * then any harness that claims the route and role. A task that needs the web prefers harnesses
 * with web search and falls back to the rest. A worker preference overrides the serve ranks, but
 * never a designation, an unavailable harness or a required web capability.
 */
export function selectHarness(opts: { route: Route; effort: Effort; role: ServeRole; designated?: string | null; exclude?: string[]; strictExclude?: boolean; web?: boolean }, now = Date.now()): Installed | null {
  const pool = available(now);
  const exclude = new Set(opts.exclude ?? []);
  if (opts.designated) return pool.find((h) => h.manifest.id === opts.designated && (!opts.strictExclude || !exclude.has(h.manifest.id))) ?? null;
  const ranked = pool.filter((h) => eligible(h, opts));
  const preferred = ranked.filter((h) => !exclude.has(h.manifest.id));
  const id = opts.role === "worker" ? preferredId(opts.route, opts.effort) ?? preferredRoleId(opts.role) : preferredRoleId(opts.role);
  if (id) {
    const pick = id ? pool.find((h) => h.manifest.id === id) : null;
    if (pick && eligible(pick, opts) && !exclude.has(pick.manifest.id) && (!opts.web || pick.manifest.capabilities.web)) return pick;
  }
  const tiers = opts.web ? [preferred.filter((h) => h.manifest.capabilities.web), preferred] : [preferred];
  if (!opts.strictExclude) tiers.push(ranked);
  for (const tier of tiers) {
    const pick = tier.find((h) => matches(h, opts.route, opts.effort, opts.role)) ?? tier[0];
    if (pick) return pick;
  }
  return null;
}

function waitText(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`;
}

/**
 * Why selection returned nothing. A designated harness never silently fails over: the person is
 * told it is installed but paused (or its probe failed), not that no harness exists. Without a
 * designation, paused harnesses are named so a route is not reported as having no harness at all.
 */
export function noHarnessReason(opts: { route: Route; effort: Effort; role: ServeRole; designated?: string | null }, now = Date.now()): string {
  if (opts.designated) {
    const known = harness(opts.designated);
    if (!known) return `@${opts.designated} is not installed`;
    if (!known.available) return `@${opts.designated} is unavailable: ${known.problem ?? "its probe failed"}`;
    const health = harnessHealth(known, now);
    if (health.state === "blocked") {
      return `@${opts.designated} is paused after ${health.failures} start failures: ${health.problem}; retry in ${waitText(health.retryInMs)} or reload harnesses`;
    }
    return `@${opts.designated} cannot serve ${opts.route}/${opts.effort} as ${opts.role}`;
  }
  const paused = harnesses().filter((h) => h.available && eligible(h, opts) && harnessHealth(h, now).state === "blocked");
  if (paused.length) {
    const list = paused.map((h) => `${h.manifest.id} (${harnessHealth(h, now).problem ?? "start failed"})`).join(", ");
    return `no healthy harness serves ${opts.route}/${opts.effort}: ${list} ${paused.length === 1 ? "is" : "are"} paused after repeated start failures`;
  }
  return `no available harness serves ${opts.route}/${opts.effort}`;
}

/** The action that can actually help after noHarnessReason; null means the generic install hint. */
export function noHarnessHint(opts: { route: Route; effort: Effort; role: ServeRole; designated?: string | null }, now = Date.now()): string | null {
  if (opts.designated) {
    const known = harness(opts.designated);
    if (!known) return "Install it, or designate another harness.";
    if (!known.available) return "Fix or reinstall it, or designate another harness.";
    return harnessHealth(known, now).state === "blocked" ? "Retry after the cooldown, reload harnesses, or designate another harness." : null;
  }
  const paused = harnesses().some((h) => h.available && eligible(h, opts) && harnessHealth(h, now).state === "blocked");
  return paused ? "Retry after the cooldown, or reload harnesses." : null;
}

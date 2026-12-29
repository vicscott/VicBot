import { DEFAULT_TRUST } from "../config";
import { harnessHealth } from "../harness/health";
import { available, harness, harnesses, type Installed } from "../harness/registry";
import { preferenceKey, readHarnessState } from "../harness/state";
import type { HarnessPolicy, ServeRole } from "../harness/types";
import type { Effort, Route, Trust } from "../types";
import { TRUSTS } from "../types";
import type { Reserve } from "./budget";
import { flag } from "../flags";
import { botForRole, resolveExecution, type BotId, type ExecutionRequest } from "../bots/spec";
import type { Capability } from "../context/scope";
import { grantForTask } from "../context/scope";
import type { Task } from "../types";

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
    // A knowledge question is read-only even when the task carries a higher trust: it has no
    // filesystem tools and no shell, so a broader sandbox would only describe access it cannot use.
    sandbox: toolMode === "knowledge" ? "read-only" : SANDBOX[trust],
    tools: toolMode,
    approvals: "never",
    thinking: THINKING[effort],
    network: toolMode !== "none" && toolMode !== "knowledge" && trust !== "read",
    web: toolMode !== "none" && toolMode !== "knowledge" && web,
    maxToolCalls: toolMode === "none" ? 0 : reserve.toolCalls,
    maxMinutes: reserve.minutes,
    maxCost: reserve.cost,
  };
}

/**
 * The roles that can serve a request.
 *
 * Host planning is its own serve role. A manifest that declares `plan` is asked for it directly. An
 * older manifest never heard of the role; it declared `chair` for the same no-tools planning turn,
 * and that is the adapter it already promised, so it may serve a plan request instead of failing. A
 * manifest declaring neither has no planning adapter and cannot be given one.
 */
function serveRoles(role: ServeRole): ServeRole[] {
  return role === "plan" ? ["plan", "chair"] : [role];
}

/** The roughest eligibility test used by selection, and by explanations of why nothing was picked. */
function eligible(h: Installed, opts: { route: Route; effort: Effort; role: ServeRole }): boolean {
  return serveRoles(opts.role).some((role) => h.manifest.roles.includes(role)) && h.manifest.routes.includes(opts.route);
}

function matches(h: Installed, route: Route, effort: Effort, role: ServeRole): boolean {
  return serveRoles(role).some((served) =>
    h.manifest.serves.some((rule) => (rule.role ?? "worker") === served && (!rule.route || rule.route === route) && (!rule.effort || rule.effort === effort)),
  );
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
  // A declared `plan` adapter outranks a legacy chair adapter for a planning request: the fallback is
  // for manifests that cannot know the role, not a preference over one that can.
  const declared = opts.role === "plan" ? ranked.filter((h) => h.manifest.roles.includes("plan")) : ranked;
  const candidates = declared.length ? declared : ranked;
  const preferred = candidates.filter((h) => !exclude.has(h.manifest.id));
  const id = opts.role === "worker" ? preferredId(opts.route, opts.effort) ?? preferredRoleId(opts.role) : preferredRoleId(opts.role);
  if (id) {
    const pick = id ? pool.find((h) => h.manifest.id === id) : null;
    if (pick && eligible(pick, opts) && !exclude.has(pick.manifest.id) && (!opts.web || pick.manifest.capabilities.web)) return pick;
  }
  const tiers = opts.web ? [preferred.filter((h) => h.manifest.capabilities.web), preferred] : [preferred];
  if (!opts.strictExclude) tiers.push(candidates);
  for (const tier of tiers) {
    const pick = tier.find((h) => matches(h, opts.route, opts.effort, opts.role)) ?? tier[0];
    if (pick) return pick;
  }
  return null;
}

/** What a run asked for, before anything has been chosen. */
export interface RunRequest {
  route: Route;
  effort: Effort;
  role: ServeRole;
  designated?: string | null;
  exclude?: string[];
  strictExclude?: boolean;
  web?: boolean;
}

export interface HarnessChoice {
  /** The harness the run will use, or null when it cannot start. */
  h: Installed | null;
  /** The bot this run is for, when a task was supplied. */
  bot: BotId | null;
  /** Why nothing can run, in a sentence an operator can act on. */
  reason: string | null;
  /** Every constraint this environment could not meet. */
  unmet: string[];
  /** The harness that was asked for and refused, when a designation could not be honoured. */
  fallbackFrom: string | null;
}

/**
 * Picks the harness for a run, and says why.
 *
 * With `execution.resolver` off this is exactly `selectHarness`. With it on, the resolver decides
 * whether a harness *may* run — its route, its capabilities, the budget, the person's designation —
 * and the existing policy still decides *which* one, so there is one ranking rather than two that can
 * disagree. A blocked run carries the resolver's reasons instead of a generic sentence, because a
 * blocked run is the one place somebody needs to know what to install.
 */
export function chooseHarness(opts: RunRequest, task?: Task): HarnessChoice {
  const picked = selectHarness(opts);
  if (!flag("execution.resolver") || !task) {
    return { h: picked, bot: null, reason: null, unmet: [], fallbackFrom: null };
  }
  if (!picked && opts.strictExclude && opts.exclude?.length) {
    // The policy already refused because everything left was excluded. The resolver must not then
    // choose one of them by rank, which is exactly the defect the second review reproduced.
    return { h: null, bot: null, reason: `every available harness is excluded: ${opts.exclude.join(", ")}`, unmet: [`every available harness is excluded: ${opts.exclude.join(", ")}`], fallbackFrom: null };
  }
  const bot = botForRole(task.role);
  const required: Capability[] = [];
  // Web access is a preference, not a capability gate: the policy already prefers a harness with web
  // search and falls back to the rest, because a task can usually be done without it. Making it
  // required would refuse a run that worked before this resolver existed.
  if (opts.route === "build") required.push("write");
  const request: ExecutionRequest = {
    exclude: opts.exclude ?? [],
    strictExclude: !!opts.strictExclude,
    bot: bot.id,
    route: opts.route,
    skills: bot.skills,
    modelProfile: bot.profile,
    effort: opts.effort,
    shape: task.shape,
    designated: opts.designated ?? null,
    grant: grantForTask(task),
    requiredCapabilities: required,
    budget: {
      toolCalls: Math.max(0, task.budget.toolCalls - task.used.toolCalls),
      minutes: Math.max(0, task.budget.minutes - task.used.minutes),
      cost: Math.max(0, task.budget.cost - task.used.cost),
    },
    // A person naming a harness means it: a substitution would be a different run under the same name.
    strict: !!opts.designated,
  };
  const resolved = resolveExecution(request, available(), (pool) => (picked && pool.some((h) => h.manifest.id === picked.manifest.id) ? picked : null));
  if (!resolved.harness) {
    // A spent budget is not a harness problem: the engine's budget gate owns that decision and blocks
    // with a card the person can extend. Reporting it here as "no harness" would replace a card with a
    // dead end, so the resolver's sentence is kept and the choice is left to the policy.
    const budgetOnly = resolved.unmet.length > 0 && resolved.unmet.every((item) => item.includes("the budget for this run is spent"));
    if (budgetOnly) return { h: picked, bot: bot.id, reason: resolved.unmet.join("; "), unmet: [], fallbackFrom: null };
    return { h: null, bot: bot.id, reason: `no harness can run this: ${resolved.unmet.join("; ")}`, unmet: resolved.unmet, fallbackFrom: resolved.fallbackFrom };
  }
  const chosen = picked && picked.manifest.id === resolved.harness ? picked : harness(resolved.harness);
  return {
    h: chosen,
    bot: bot.id,
    reason: resolved.fallbackFrom ? `${resolved.fallbackFrom} could not serve: ${resolved.reasons.join("; ")}` : null,
    unmet: resolved.unmet,
    fallbackFrom: resolved.fallbackFrom,
  };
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

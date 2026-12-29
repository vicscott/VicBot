import { available, harnesses } from "../harness/registry";
import type { Installed } from "../harness/registry";
import type { Effort, Route, Shape } from "../types";
import type { ServeRole } from "../harness/types";
import type { Capability, Grant, RoleScope } from "../context/scope";

/**
 * Bots, routes, harnesses and models, decided separately.
 *
 * A bot is who is working. A route is what kind of work it is. A harness is the program that runs it.
 * A model profile is what sort of model the work wants. Folding any two of these together is how a
 * configuration ends up unable to say "the reviewer uses the careful model, the coder the fast one"
 * without inventing a route for it.
 */

export type BotId = "host" | "researcher" | "coder" | "operator" | "librarian" | "reviewer";

export type ModelProfile = "fast" | "reasoning" | "coding" | "extraction" | "verification";

export interface BotSpec {
  id: BotId;
  name: string;
  role: RoleScope;
  /** Routes this bot may take. A route outside the list is refused, not silently narrowed. */
  routes: readonly Route[];
  /** Default route when the request does not name one. */
  route: Route;
  skills: readonly string[];
  profile: ModelProfile;
  /** Whether the bot reads organized knowledge at all. Mirrors its grant. */
  knowledge: boolean;
}

/**
 * The five resident bots.
 *
 * Their grants come from `context/scope.ts`; this table only says what each is for, which routes it
 * may take, and what sort of model it wants. "Host" is what the old chat/triage/chair roles became;
 * The legacy `reviewer` model-selection key configures verify runs only. The
 * independent activity recorder in activity.ts never resolves a model or tools.
 */
export const RESIDENT_BOTS: readonly BotSpec[] = [
  { id: "host", name: "Host", role: "host", routes: ["explore"], route: "explore", skills: ["converse", "recall", "dispatch"], profile: "fast", knowledge: true },
  { id: "researcher", name: "Researcher", role: "researcher", routes: ["explore"], route: "explore", skills: ["read", "analyse", "cite", "tidy", "link"], profile: "reasoning", knowledge: true },
  { id: "coder", name: "Coder", role: "coder", routes: ["build"], route: "build", skills: ["edit", "test", "build"], profile: "coding", knowledge: false },
  { id: "operator", name: "Operator", role: "operator", routes: ["operate"], route: "operate", skills: ["run", "send", "external"], profile: "fast", knowledge: false },
  { id: "reviewer", name: "Verifier", role: "reviewer", routes: ["explore", "build", "operate"], route: "explore", skills: ["judge", "verify"], profile: "verification", knowledge: false },
];

export function bot(id: string): BotSpec {
  const spec = RESIDENT_BOTS.find(s => s.id === (id === 'librarian' ? 'researcher' : id));
  if (!spec) throw Error('unknown bot');
  return spec;
}

/**
 * The bot that serves an existing task's role.
 *
 * The conversion layer for old rows: `chat`/`triage`/`chair` are the host, `verify` is the reviewer,
 * `tune` uses the extraction preference for read-only analysis.
 */
export function botForRole(role: string): BotSpec {
  if (role === "chat" || role === "triage" || role === "chair" || role === "plan") return bot("host");
  if (role === "verify") return bot("reviewer");
  if (role === "build") return bot("coder");
  if (role === "operate") return bot("operator");
  if (role === 'tune' || role === 'librarian') return {...bot('researcher'),profile:'extraction'};
  return bot(role === 'explore' ? 'researcher' : role);
}

/**
 * The bot that actually performs one run.
 *
 * A review is the reviewer's work and a chair turn is the host's, whatever role the task itself
 * carries. Using the task role for those runs would attribute a reviewer's model choice to the
 * worker's bot and silently apply the wrong selection.
 */
export function botForRun(role: string, serve: ServeRole): BotSpec {
  if (serve === "verify") return bot("reviewer");
  // A Chair is a branch-local manager; host planning is the Host itself. Both use the host bot's
  // model configuration, but the run records its own identity and cost owner.
  if (serve === "chair") return bot("host");
  if (serve === "plan") return bot("host");
  if (serve === 'tune') return botForRole('tune');
  return botForRole(role);
}

export interface ExecutionRequest {
  bot: BotId;
  route: Route;
  skills: readonly string[];
  modelProfile: ModelProfile;
  effort: Effort;
  shape: Shape;
  /** A person naming a harness: honoured or refused, never replaced silently. */
  designated: string | null;
  /** Harnesses this run may not use, whatever their rank. */
  exclude?: readonly string[];
  /** Refuse rather than quietly choose an excluded harness when nothing else is left. */
  strictExclude?: boolean;
  grant: Grant;
  requiredCapabilities: readonly Capability[];
  budget: { toolCalls: number; minutes: number; cost: number };
  /** Refuse rather than fall back when the named harness cannot serve. */
  strict?: boolean;
}

export interface ResolvedExecution {
  bot: BotId;
  route: Route;
  harness: string | null;
  provider: string;
  model: string;
  profile: ModelProfile;
  /** Why this harness, in words an operator can check. */
  reasons: string[];
  /** The constraints this environment cannot meet. Empty means resolved. */
  unmet: string[];
  /** Set when a designated harness was replaced by a compatible one. */
  fallbackFrom: string | null;
}

const HARNESS_CAPS: Record<Capability, (h: Installed) => boolean> = {
  read: () => true,
  retrieve: () => true,
  cite: () => true,
  write: (h) => h.manifest.routes.includes("build") || h.manifest.capabilities.sandbox.length > 0,
  network: (h) => h.manifest.capabilities.web,
  external: (h) => h.manifest.routes.includes("operate"),
  handoff: () => true,
};

function canServe(h: Installed, request: ExecutionRequest): string[] {
  const missing: string[] = [];
  // An excluded harness cannot serve, and `strictExclude` does not make it a preference: the point of
  // naming an exclusion is that this run must not land there, so the check belongs with the
  // capabilities rather than in whichever caller remembered to pass it.
  if (request.exclude?.includes(h.manifest.id)) missing.push(`excluded by the request`);
  if (!h.manifest.routes.includes(request.route)) missing.push(`route ${request.route}`);
  for (const capability of request.requiredCapabilities) {
    if (!HARNESS_CAPS[capability](h)) missing.push(`capability ${capability}`);
  }
  // A manifest declares its own effort levels (`low/medium/high` for codex), and the engine has its
  // own words (`quick/standard/deep`). Comparing the two vocabularies refuses every real harness for
  // a spelling difference; what a resolver can honestly check is that the harness declares levels at
  // all, and the adapter translates the engine's choice into its flags.
  // Effort levels are not a gate. A manifest that declares none is not refusing to work; it is a
  // plugin that never had to answer the question, and the adapter maps the engine's effort onto
  // whatever its CLI understands. Refusing it would turn a missing declaration into a dead end.
  return missing;
}

/**
 * The resolution, and its reasons.
 *
 * Order: the bot must be allowed on the route, the harness must be able to do the work, the person's
 * designation outranks preference, and only then are availability, latency and cost used to choose.
 * A model is reported as the harness's default unless the CLI can be pinned — saying "sonnet" because
 * the profile is "reasoning" would be a claim about a run that nobody can verify.
 */
export function resolveExecution(
  request: ExecutionRequest,
  pool: Installed[] = available(),
  /**
   * How to rank the harnesses that can serve. Production passes its own chooser so that the resolver
   * decides *whether* a harness may run and the existing policy keeps deciding *which* one. Two
   * rankings that disagree is worse than one that is imperfect.
   */
  choose?: (pool: Installed[], request: ExecutionRequest) => Installed | null,
): ResolvedExecution {
  const spec = bot(request.bot);
  const reasons: string[] = [];
  const unmet: string[] = [];
  if (request.budget.cost <= 0 || request.budget.toolCalls <= 0 || request.budget.minutes <= 0) {
    unmet.push("the budget for this run is spent");
    return { bot: spec.id, route: request.route, harness: null, provider: "none", model: "none", profile: request.modelProfile, reasons, unmet, fallbackFrom: null };
  }
  if (!spec.routes.includes(request.route)) {
    unmet.push(`${spec.id} may not take route ${request.route}`);
    return { bot: spec.id, route: request.route, harness: null, provider: "none", model: "none", profile: request.modelProfile, reasons, unmet, fallbackFrom: null };
  }
  if (request.grant.role !== spec.role && request.grant.role !== "temporary") {
    reasons.push(`grant role ${request.grant.role} differs from bot ${spec.id}; the narrower of the two applies`);
  }
  const ready = pool.filter((h) => h.available);
  if (request.strictExclude && request.exclude?.length && !ready.some((h) => !request.exclude!.includes(h.manifest.id))) {
    // Every remaining harness is excluded. Saying so is the answer; picking one because its rank is
    // low would be the exclusion being ignored at the last step.
    unmet.push(`every available harness is excluded: ${request.exclude.join(", ")}`);
    return { bot: spec.id, route: request.route, harness: null, provider: "none", model: "none", profile: request.modelProfile, reasons, unmet, fallbackFrom: null };
  }
  if (request.designated) {
    // The pool is the environment this resolution runs against; the registry is the fallback so a
    // paused harness can still be named with its reason instead of reported as absent.
    const named = pool.find((h) => h.manifest.id === request.designated) ?? harnesses().find((h) => h.manifest.id === request.designated) ?? null;
    if (!named) {
      unmet.push(`${request.designated} is not installed`);
      return { bot: spec.id, route: request.route, harness: null, provider: "none", model: "none", profile: request.modelProfile, reasons, unmet, fallbackFrom: null };
    }
    const missing = canServe(named, request);
    if (!named.available) missing.push(named.problem ? `it is unavailable: ${named.problem}` : "it is paused");
    if (missing.length) {
      unmet.push(...missing.map((item) => `${request.designated}: ${item}`));
      if (request.strict) {
        return { bot: spec.id, route: request.route, harness: null, provider: "none", model: "none", profile: request.modelProfile, reasons, unmet, fallbackFrom: null };
      }
      reasons.push(`${request.designated} cannot serve: ${missing.join(", ")}; looking for a compatible harness`);
      const second = rank(ready.filter((h) => h.manifest.id !== request.designated), request, choose);
      if (!second) {
        return { bot: spec.id, route: request.route, harness: null, provider: "none", model: "none", profile: request.modelProfile, reasons, unmet, fallbackFrom: request.designated };
      }
      return { ...describe(second, request, reasons), fallbackFrom: request.designated };
    }
    reasons.push(`${request.designated} was named by the person`);
    return describe(named, request, reasons);
  }
  const chosen = rank(ready, request, choose);
  if (!chosen) {
    unmet.push(`no available harness can take route ${request.route} at ${request.effort} effort`);
    // Say which harness was looked at and what it lacked. "Nothing can do it" is not an explanation
    // an operator can act on, and a blocked run is the one place they need one.
    for (const h of ready.slice(0, 3)) {
      const missing = canServe(h, request);
      if (missing.length) unmet.push(`${h.manifest.id}: ${missing.join(", ")}`);
    }
    return { bot: spec.id, route: request.route, harness: null, provider: "none", model: "none", profile: request.modelProfile, reasons, unmet, fallbackFrom: null };
  }
  reasons.push(`chosen by route, capabilities, availability and rank for ${spec.id}`);
  return describe(chosen, request, reasons);
}

function rank(pool: Installed[], request: ExecutionRequest, choose?: (pool: Installed[], request: ExecutionRequest) => Installed | null): Installed | null {
  const capable = pool.filter((h) => canServe(h, request).length === 0);
  if (!capable.length) return null;
  if (choose) {
    const chosen = choose(capable, request);
    if (chosen && capable.some((h) => h.manifest.id === chosen.manifest.id)) return chosen;
    // A chooser that names something unable to serve is not allowed to override the check.
    return capable.sort((a, b) => a.manifest.rank - b.manifest.rank)[0] ?? null;
  }
  return pick(pool, request);
}

function pick(pool: Installed[], request: ExecutionRequest): Installed | null {
  const candidates = pool.filter((h) => canServe(h, request).length === 0);
  if (!candidates.length) return null;
  // Preference follows the profile: the coding profile wants a harness that can write, verification
  // wants one that can resume a session, everything else takes the highest-ranked available.
  const preferWrite = request.modelProfile === "coding" || request.requiredCapabilities.includes("write");
  const sorted = [...candidates].sort((a, b) => {
    if (preferWrite && HARNESS_CAPS.write(a) !== HARNESS_CAPS.write(b)) return HARNESS_CAPS.write(a) ? -1 : 1;
    return a.manifest.rank - b.manifest.rank;
  });
  return sorted[0] ?? null;
}

function describe(h: Installed, request: ExecutionRequest, reasons: string[]): ResolvedExecution {
  const pinned = (h.manifest as unknown as { model?: string }).model;
  return {
    bot: request.bot,
    route: request.route,
    harness: h.manifest.id,
    provider: h.manifest.id,
    // A CLI harness picks its own model. Reporting a profile as a model would be an unverifiable claim.
    model: typeof pinned === "string" && pinned ? pinned : "unknown (the CLI chooses)",
    profile: request.modelProfile,
    reasons: [...reasons, `${h.manifest.id} rank ${h.manifest.rank}, cost ${h.manifest.cost}, effort levels ${h.manifest.capabilities.effort.join("/")}`],
    unmet: [],
    fallbackFrom: null,
  };
}

/** The five model profiles and what each is for, for the Settings page and the tests. */
export function modelProfiles(): { profile: ModelProfile; use: string }[] {
  return [
    { profile: "fast", use: "host replies, status, classification" },
    { profile: "reasoning", use: "research and analysis" },
    { profile: "coding", use: "build and operate edits" },
    { profile: "extraction", use: "wiki maintenance, keyword and candidate work" },
    { profile: "verification", use: "review and judgment" },
  ];
}

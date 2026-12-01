import { BOUNDS } from "../config";
import { libraryView } from "../library";
import { pinPacks } from "../market";
import { db } from "../store";
import {
  EFFORTS,
  FINAL,
  ROUTES,
  TRIAGE_MODES,
  type Effort,
  type Route,
  type Scope,
  type Shape,
  type Task,
  type TriageDecision,
  type TriageLibraryAction,
} from "../types";
import { normalizeUrl } from "../urls";
import { isWechatArticleUrl } from "../wechat-article";
import { analyzeFrame, candidates as frameCandidates, conversationOf } from "./frame";

export const TRIAGE_MAX_CANDIDATES = 5;

const TASK_ID = /^t[0-9a-f]{10}$/;

function clip(s: string, max: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 2880) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
}

function parseLibraryAction(raw: unknown): TriageLibraryAction | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.action === "save") {
    if (typeof obj.url !== "string") return undefined;
    const url = normalizeUrl(obj.url.trim());
    if (!url || url.length > 2000) return undefined;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    } catch {
      return undefined;
    }
    return {
      action: "save",
      url,
      ...(obj.readWechat === true ? { readWechat: true } : {}),
    };
  }
  if (obj.action === "list") {
    const query = typeof obj.query === "string" ? clip(obj.query, 120) : "";
    return { action: "list", ...(query ? { query } : {}) };
  }
  return undefined;
}

/** Strict fail-closed validator for model-emitted triage decisions. */
export function normalizeTriage(raw: unknown): TriageDecision | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  if (typeof t.mode !== "string" || !TRIAGE_MODES.includes(t.mode as never)) return undefined;
  const out: TriageDecision = { mode: t.mode as TriageDecision["mode"] };
  if (typeof t.route === "string" && ROUTES.includes(t.route as never)) out.route = t.route as Route;
  if (typeof t.effort === "string" && EFFORTS.includes(t.effort as never)) out.effort = t.effort as Effort;
  if (t.web === true) out.web = true;
  else if (t.web === false) out.web = false;
  if (t.research === true) out.research = true;
  if (t.orchestrate === true) out.orchestrate = true;
  if (typeof t.frameTarget === "string") {
    const clean = t.frameTarget.trim().replace(/^#/, "");
    if (TASK_ID.test(clean)) out.frameTarget = clean;
  } else if (t.frameTarget === null) {
    out.frameTarget = null;
  }
  const lib = parseLibraryAction(t.library);
  if (lib) out.library = lib;
  if (typeof t.confirm === "string" && t.confirm.trim()) out.confirm = clip(t.confirm, 400);
  return out;
}

export interface TriageCandidate {
  id: string;
  title: string;
  status: string;
  touchedAgo: string;
  summary: string;
}

/**
 * Collects up to 5 bounded recent/lexically-related root conversations for the triage harness.
 * The candidate ids are pinned in task meta so triage can only attach to an offered conversation.
 */
export function collectTriageCandidates(text: string, excludeId?: string, now = Date.now()): TriageCandidate[] {
  const pool = frameCandidates(now, text).filter((c) => c.task.id !== excludeId);
  if (!pool.length) return [];
  const analysis = analyzeFrame({ text, now }, pool);
  const picked: { task: Task; touched: number }[] = [];
  const seen = new Set<string>();
  const add = (task: Task, touched: number) => {
    if (picked.length >= TRIAGE_MAX_CANDIDATES || seen.has(task.id) || task.id === excludeId) return;
    if (task.status === "cancelled" || task.meta.mergedInto) return;
    seen.add(task.id);
    picked.push({ task, touched });
  };
  for (const rel of analysis.related) add(rel.task, rel.touched);
  const byRecent = [...pool].sort((a, b) => b.touched - a.touched);
  for (const item of byRecent) add(item.task, item.touched);
  return picked.map(({ task, touched }) => ({
    id: task.id,
    title: clip(task.title, 100),
    status: task.status,
    touchedAgo: ago(now - touched),
    summary: task.result ? clip(task.result, 140) : "",
  }));
}

/** Bounded prompt context given to the front-desk triage harness (read-only metadata only). */
export function buildTriageContextText(task: Task, candidates: readonly TriageCandidate[]): string {
  const lines: string[] = [];
  const libCount = libraryView("").total;
  lines.push(`Library: ${libCount} saved source${libCount === 1 ? "" : "s"}.`);
  if (candidates.length) {
    lines.push("", "Candidate conversations (only use one of these exact ids in frameTarget if this message clearly continues it; otherwise omit frameTarget):");
    for (const c of candidates) {
      const tail = c.summary ? ` — last answer: ${c.summary}` : "";
      lines.push(`- ${c.id} [${c.status}, ${c.touchedAgo}] ${c.title}${tail}`);
    }
  } else {
    lines.push("", "Candidate conversations: none (this will start a new conversation).");
  }
  return lines.join("\n");
}

/** Validates a model-suggested frameTarget against the exact candidate list pinned for this triage turn. */
export function resolveTriageTarget(task: Task, requested: string | null | undefined): Task | null {
  if (!requested || task.meta.triageAllowFrame !== "1") return null;
  let allowed: string[] = [];
  try {
    const parsed = JSON.parse(task.meta.triageCandidates ?? "[]");
    if (Array.isArray(parsed)) allowed = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return null;
  }
  if (!allowed.includes(requested)) return null;
  const target = conversationOf(requested);
  if (!target || target.id === task.id || target.status === "cancelled" || target.meta.mergedInto) return null;
  return target;
}

export function actorFromTask(task: Task): { device: string; scope: Scope } {
  const scope: Scope = task.meta.actorScope === "full" || task.meta.actorScope === "notify" ? task.meta.actorScope : "standard";
  return { device: task.meta.actorDevice || "local", scope };
}

export function isWechatUrl(url: string): boolean {
  return isWechatArticleUrl(url);
}

export interface DispatchPlan {
  route: Route;
  effort: Effort;
  web: boolean;
  research: boolean;
  shape: Shape;
  addBudget: { toolCalls: number; minutes: number; cost: number };
  packs?: string;
}

/** Turns a validated triage dispatch decision into concrete, bounded engine parameters. */
export function resolveDispatchPlan(task: Task, decision: TriageDecision): DispatchPlan {
  const route: Route = decision.route ?? "explore";
  const research = decision.research === true && route === "explore";
  const orchestrate = decision.orchestrate === true && !research;
  const effort: Effort = research
    ? decision.effort === "quick"
      ? "standard"
      : "deep"
    : (decision.effort ?? "standard");
  const web = research || decision.web === true;
  const shape: Shape = research || orchestrate ? "orchestrated" : "single";
  const base = BOUNDS[effort];
  const pinned = !task.meta.packs ? pinPacks(task.goal) : [];
  return {
    route,
    effort,
    web,
    research,
    shape,
    addBudget: { toolCalls: base.toolCalls * 3, minutes: base.minutes * 3, cost: base.cost * 3 },
    ...(pinned.length ? { packs: JSON.stringify(pinned) } : {}),
  };
}

/** Upgrades a target conversation's capabilities when a triage-routed follow-up requires more than its prior turn. */
export function upgradeTargetTask(
  target: Task,
  plan: DispatchPlan,
  trustFor: (route: Route) => Task["trust"],
  contractFor: (goal: string, route: Route, effort: Effort, research: boolean) => Task["contract"],
): Task {
  const store = db();
  const effortOrder: Record<Effort, number> = { quick: 0, standard: 1, deep: 2 };
  const promoting = target.role === "triage" || target.role === "chat";
  const nextRoute: Route = promoting ? plan.route : (target.route ?? plan.route);
  const nextRole = promoting ? nextRoute : target.role;
  const nextEffort: Effort = promoting || effortOrder[plan.effort] > effortOrder[target.effort] ? plan.effort : target.effort;
  const nextWeb = !!(target.web || plan.web);
  const nextTrust = promoting ? trustFor(nextRoute) : target.trust;
  const needsContract = promoting && target.contract.acceptance.length === 0;
  const needsBudget = promoting || effortOrder[nextEffort] > effortOrder[target.effort] || FINAL.includes(target.status);
  const patch: Partial<Task> = {};
  if (nextRoute !== target.route) patch.route = nextRoute;
  if (nextRole !== target.role) patch.role = nextRole;
  if (nextEffort !== target.effort) patch.effort = nextEffort;
  if (nextWeb !== !!target.web) patch.web = nextWeb;
  if (nextTrust !== target.trust) patch.trust = nextTrust;
  if (needsContract) {
    patch.contract = contractFor(target.goal, nextRoute, nextEffort, plan.research);
    patch.contractTier = "auto";
  }
  if (needsBudget && (promoting || effortOrder[nextEffort] > effortOrder[target.effort])) {
    const add = BOUNDS[nextEffort];
    patch.budget = {
      toolCalls: target.budget.toolCalls + add.toolCalls * 3,
      minutes: target.budget.minutes + add.minutes * 3,
      cost: target.budget.cost + add.cost * 3,
    };
  }
  if (!Object.keys(patch).length) return target;
  return store.patchTask(target.id, patch) ?? target;
}

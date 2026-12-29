import { basename } from "node:path";
import { browserAvailable } from "../browser";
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
import { conversationState, conversationStateText } from "../conversation-state";
import { conversationName } from "../conversation-name";
import { estimateWorkload } from "../router";
import { analyzeFrame, candidates as frameCandidates, conversationOf, conversationStateMatches, framingTerms } from "./frame";
import { DISCUSSION_META } from "./discussion";
import { parseRoutingKeywords } from "./lexicon";
import { CUSTOM_CWD_META, findWorkspaceMatches, strongIdentifiers, taskWorkspaceFiles } from "./workspace-index";

export const TRIAGE_MAX_CANDIDATES = 12;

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
  if (t.browser === true) out.browser = true;
  if (typeof t.research === "boolean") out.research = t.research;
  if (t.orchestrate === true) out.orchestrate = true;
  if (t.discussionRequired === true) out.discussionRequired = true;
  if (typeof t.frameTarget === "string") {
    const clean = t.frameTarget.trim().replace(/^#/, "");
    if (TASK_ID.test(clean)) out.frameTarget = clean;
  } else if (t.frameTarget === null) {
    out.frameTarget = null;
  }
  if (t.locate === true) out.locate = true;
  if (Array.isArray(t.frameCandidates)) {
    const ids = [...new Set(t.frameCandidates.filter((id): id is string => typeof id === "string" && TASK_ID.test(id)))].slice(0, 3);
    if (ids.length) out.frameCandidates = ids;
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
  route: string;
  touchedAgo: string;
  summary: string;
  match?: { zh: string; en: string };
  displayName?: string;
  state?: string;
  cwd?: string;
  files?: string[];
  keywords?: string[];
}

/** Rebuild the exact offered choices without running a new search. */
export function pinnedTriageCandidates(task: Task): TriageCandidate[] {
  let ids: string[] = [];
  try {
    const raw = JSON.parse(task.meta.triageCandidates ?? "[]") as unknown;
    if (Array.isArray(raw)) ids = raw.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
  let views: TriageCandidate[] = [];
  try {
    const raw = JSON.parse(task.meta.triageCandidateViews ?? "[]") as unknown;
    if (Array.isArray(raw)) views = raw.filter((item): item is TriageCandidate => !!item && typeof item === "object" && typeof (item as TriageCandidate).id === "string" && typeof (item as TriageCandidate).title === "string");
  } catch {}
  const byId = new Map(views.map((item) => [item.id, item]));
  return ids.flatMap((id) => {
    const task = conversationOf(id);
    if (!task || task.status === "cancelled" || task.meta.mergedInto) return [];
    const saved = byId.get(id);
    return [{ ...(saved ?? { id: task.id, title: clip(task.title, 100), status: task.status, route: task.route ?? "explore", touchedAgo: "", summary: clip(task.goal, 220) }), displayName: conversationName(task) }];
  });
}

/**
 * Collects up to 12 bounded recent/related/workspace-matched root conversations for the triage harness.
 * The candidate ids are pinned in task meta so triage can only attach to an offered conversation.
 */
export function collectTriageCandidates(text: string, excludeId?: string, now = Date.now()): TriageCandidate[] {
  const source = excludeId ? db().task(excludeId) : null;
  const scope = source?.meta.parallel;
  const hint = source?.meta.contextHint;
  const eligible = (task: Task) => {
    if (task.id === excludeId) return false;
    if (!source || !scope) return true;
    // Simultaneous turns can only point backwards, including within the same millisecond.
    if (task.createdAt > source.createdAt || (task.meta.personRowId && Number(task.meta.personRowId) >= Number(source.meta.personRowId))) return false;
    if (scope === "client") return !task.meta.parallel || task.meta.parallel === scope;
    return task.meta.parallel === scope || task.id === hint;
  };
  const pool = frameCandidates(now, text).filter((c) => eligible(c.task));
  if (!pool.length && !hint) return [];
  const poolById = new Map(pool.map((c) => [c.task.id, c]));
  const analysis = analyzeFrame({ text, now }, pool);
  const picked: { task: Task; touched: number; match: NonNullable<TriageCandidate["match"]> }[] = [];
  const seen = new Set<string>();
  const add = (task: Task, touched: number, match: NonNullable<TriageCandidate["match"]>) => {
    if (picked.length >= TRIAGE_MAX_CANDIDATES || seen.has(task.id) || !eligible(task)) return;
    if (task.status === "cancelled" || task.meta.mergedInto) return;
    seen.add(task.id);
    picked.push({ task, touched, match });
  };

  const viewed = hint ? conversationOf(hint) : null;
  if (viewed) add(viewed, viewed.updatedAt, { zh: "当前会话，仅供参考", en: "Current view, relevance unconfirmed" });

  // 1. Exact workspace filename matches (e.g. "bedkit.py", "nextflow.config") always surface first.
  for (const match of findWorkspaceMatches(text, excludeId, now)) {
    const existing = poolById.get(match.task.id);
    add(match.task, existing?.touched ?? match.task.updatedAt, { zh: "提到了这段会话的项目文件", en: "Mentions a file from this conversation" });
  }

  // 2. Strong identifier or single distinctive-term overlap (handles single tool/file/project anchors
  //    that do not meet analyzeFrame's >=2-term threshold).
  const msgIds = new Set(strongIdentifiers(text));
  const msgTerms = framingTerms(text);
  const df = new Map<string, number>();
  for (const c of pool) {
    for (const term of c.topic) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const maxDf = Math.max(2, Math.floor(pool.length * 0.2));
  const idScored = pool
    .map((c) => {
      let score = 0;
      if (msgIds.size) {
        const files = taskWorkspaceFiles(c.task);
        const dirHint = c.task.meta[CUSTOM_CWD_META] === "1" ? basename(c.task.cwd) : "";
        const stored = parseRoutingKeywords(c.task.meta);
        const candIds = strongIdentifiers([c.task.title, c.task.goal, dirHint, ...files, ...stored].join("\n"));
        for (const id of candIds) {
          if (msgIds.has(id)) score += 6;
        }
      }
      for (const term of msgTerms) {
        if ((df.get(term) ?? 0) > maxDf) continue;
        if (c.keywords?.has(term)) score += 3;
        else if (c.topic.has(term)) score += 2;
      }
      return { c, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.c.touched - a.c.touched);
  for (const item of idScored) add(item.c.task, item.c.touched, { zh: "与本条消息有共同的名称或主题", en: "Shares a name or topic with this message" });

  // 3. Standard lexical/learned framing matches.
  for (const rel of analysis.related) add(rel.task, rel.touched, { zh: "与近期讨论相关", en: "Related to a recent discussion" });
  if (picked.length < TRIAGE_MAX_CANDIDATES) {
    for (const item of conversationStateMatches(text, TRIAGE_MAX_CANDIDATES)) {
      add(item.task, item.task.updatedAt, { zh: item.reason, en: "Matches the saved goal or recent requests" });
    }
  }

  // 4. Recency fill so up to 12 interleaved active topics remain visible to triage.
  const byRecent = [...pool].sort((a, b) => b.touched - a.touched);
  for (const item of byRecent) add(item.task, item.touched, { zh: "近期讨论过，主题仍待确认", en: "Discussed recently, topic match uncertain" });

  return picked.map(({ task, touched, match }) => {
    const files = taskWorkspaceFiles(task).slice(0, 6);
    const keywords = parseRoutingKeywords(task.meta).slice(0, 6);
    const showCwd = task.meta[CUSTOM_CWD_META] === "1" || (task.route === "build" && files.length > 0);
    return {
      id: task.id,
      title: clip(task.title, 100),
      status: task.status,
      route: task.route ?? "explore",
      touchedAgo: ago(now - touched),
      summary: clip([task.goal, task.result ?? ""].filter(Boolean).join(" · "), 220),
      match,
      displayName: conversationName(task),
      state: (() => {
        const saved = conversationState(task);
        return clip(conversationStateText(saved), 1200);
      })(),
      ...(showCwd ? { cwd: task.cwd } : {}),
      ...(files.length ? { files } : {}),
      ...(keywords.length ? { keywords } : {}),
    };
  });
}

/** Bounded prompt context given to the front-desk triage harness (read-only metadata only). */
export function buildTriageContextText(task: Task, candidates: readonly TriageCandidate[]): string {
  const lines: string[] = [];
  const libCount = libraryView("").total;
  lines.push(`Library: ${libCount} saved source${libCount === 1 ? "" : "s"}.`);
  if (task.meta.parallel) lines.push("Treat this as an independent request. A recent or running conversation alone is never evidence of continuity. Answer without waiting. Use frameTarget only for a clear continuation of the same work.");
  if (candidates.length) {
    lines.push("", "Candidate conversations (only use one of these exact ids in frameTarget if this message clearly continues it; otherwise omit frameTarget):");
    for (const c of candidates) {
      const ws = c.cwd
        ? ` · cwd: ${basename(c.cwd)}${c.files?.length ? ` (${c.files.slice(0, 5).join(", ")})` : ""}`
        : c.files?.length
          ? ` · files: ${c.files.slice(0, 5).join(", ")}`
          : "";
      const kw = c.keywords?.length ? ` · tags: ${c.keywords.join(", ")}` : "";
      const tail = c.summary ? ` — last: ${c.summary}` : "";
      const state = c.state ? `\n  state: ${c.state}` : "";
      lines.push(`- ${c.id} [${c.status}, ${c.route}, ${c.touchedAgo}] ${c.title}${ws}${kw}${tail}${state}`);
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
  browser: boolean;
  research: boolean;
  shape: Shape;
  addBudget: { toolCalls: number; minutes: number; cost: number };
  packs?: string;
}

/** Turns a validated triage dispatch decision into concrete, bounded engine parameters. */
export function resolveDispatchPlan(task: Task, decision: TriageDecision, currentRequest?: string): DispatchPlan {
  const route: Route = decision.route ?? "explore";
  const request = currentRequest?.trim() || task.meta.triageOriginal || task.goal;
  const workload = estimateWorkload(request);
  const browser = decision.browser === true && browserAvailable();
  const skipResearchHeuristics = decision.research === false && workload.research;
  // The fixed read-only research template (scope/evidence/critique) cannot drive a browser or run
  // operate parts. When triage asks for browser interaction or explicit chair orchestration, keep
  // `research` off so the chair plans mixed explore + operate parts instead.
  // Workload cues fill a missing research decision. An explicit false must be honoured: it is the
  // only way a follow-up can say "summarise this earlier research" without replaying a deep plan.
  const discussionRequired = decision.discussionRequired === true || task.meta[DISCUSSION_META.required] === "1";
  const wantsResearch = decision.research === true || (decision.research === undefined && workload.research);
  const research = wantsResearch && route === "explore" && !browser && decision.orchestrate !== true && !discussionRequired;
  const wantsOrchestration =
    decision.orchestrate === true || discussionRequired || workload.orchestrate || (!skipResearchHeuristics && workload.shape === "orchestrated") || (wantsResearch && browser);
  // A chair is expensive. Keep it for explicit split/parallel work, real research, or a genuinely
  // complex mixed browser/research task; a bounded request never becomes orchestrated by accident.
  const orchestrate =
    wantsOrchestration &&
    !research &&
    (decision.orchestrate === true ||
      discussionRequired ||
      workload.orchestrate ||
      (!skipResearchHeuristics && workload.level === "complex") ||
      decision.research === true);
  const order: Record<Effort, number> = { quick: 0, standard: 1, deep: 2 };
  let effort: Effort = decision.effort ?? (skipResearchHeuristics ? "quick" : workload.effort);
  // The model may see context the text alone does not, but it may not drop below the deterministic
  // floor, or turn a bounded request into deep work without an explicit request. A deliberate
  // `standard` choice is preserved because it may reflect history the current message does not show.
  if (!skipResearchHeuristics && order[effort] < order[workload.effort]) effort = workload.effort;
  if (!skipResearchHeuristics && effort === "deep" && order[workload.cap] < order.deep) effort = workload.cap;
  // Workspace writes and host/external actions need enough room to inspect, change and check a
  // result even when the request itself is terse.
  if ((route === "build" || route === "operate") && order[effort] < order.standard) effort = "standard";
  if (research) effort = decision.effort === "quick" ? "standard" : "deep";
  const web = research || decision.web === true || (decision.web === undefined && !skipResearchHeuristics && workload.web);
  const shape: Shape = research || orchestrate ? "orchestrated" : "single";
  const base = BOUNDS[effort];
  const pinned = !task.meta.packs ? pinPacks(task.goal) : [];
  return {
    route,
    effort,
    web,
    browser,
    research,
    shape,
    addBudget: { toolCalls: base.toolCalls * 3, minutes: base.minutes * 3, cost: base.cost * 3 },
    ...(pinned.length ? { packs: JSON.stringify(pinned) } : {}),
  };
}

/** Upgrades or retunes a target conversation when a triage-routed follow-up arrives. */
export function upgradeTargetTask(
  target: Task,
  plan: DispatchPlan,
  trustFor: (route: Route) => Task["trust"],
  contractFor: (goal: string, route: Route, effort: Effort, research: boolean) => Task["contract"],
  latestAsk?: string,
): Task {
  const store = db();
  const effortOrder: Record<Effort, number> = { quick: 0, standard: 1, deep: 2 };
  const promoting = target.role === "triage" || target.role === "chat";
  const settled = FINAL.includes(target.status);
  const nextRoute: Route = promoting ? plan.route : (target.route ?? plan.route);
  const nextRole = promoting ? nextRoute : target.role;
  // Keep higher effort/web during an active in-flight run, but once a prior turn has settled,
  // let the new turn's triage effort/web take effect instead of locking follow-ups at deep/web.
  const nextEffort: Effort =
    promoting || settled
      ? plan.effort
      : effortOrder[plan.effort] > effortOrder[target.effort]
        ? plan.effort
        : target.effort;
  const nextWeb = promoting || settled ? plan.web : !!(target.web || plan.web);
  const nextTrust = promoting ? trustFor(nextRoute) : target.trust;
  const hadResearchCitations =
    target.meta.research === "1" || target.contract.acceptance.some((c) => c.kind === "citations");
  const autoContract = target.contractTier === "auto";
  const retuneAutoContract =
    autoContract &&
    ((promoting && target.contract.acceptance.length === 0) ||
      (settled && (plan.research || hadResearchCitations || nextEffort !== target.effort)));
  const needsBudget = promoting || effortOrder[nextEffort] > effortOrder[target.effort];
  const patch: Partial<Task> = {};
  const nextMeta: Record<string, string> = { ...target.meta };
  let metaChanged = false;
  if (nextRoute !== target.route) patch.route = nextRoute;
  if (nextRole !== target.role) patch.role = nextRole;
  if (nextEffort !== target.effort) patch.effort = nextEffort;
  if (nextWeb !== !!target.web) patch.web = nextWeb;
  if (nextTrust !== target.trust) patch.trust = nextTrust;
  if (plan.browser && nextMeta.browser !== "1") {
    nextMeta.browser = "1";
    metaChanged = true;
  }
  if (retuneAutoContract) {
    patch.contract = contractFor(latestAsk?.trim() || target.goal, nextRoute, nextEffort, plan.research);
    patch.contractTier = "auto";
  }
  if (settled) {
    const offset = String(store.checks(target.id).length);
    if (nextMeta.turnCheckOffset !== offset) {
      nextMeta.turnCheckOffset = offset;
      metaChanged = true;
    }
    if (target.reworks !== 0) patch.reworks = 0;
    if (plan.research && nextMeta.research !== "1") {
      nextMeta.research = "1";
      metaChanged = true;
    }
    if (hadResearchCitations || plan.research) {
      const active = plan.research ? "1" : "0";
      if (nextMeta.researchTurnActive !== active) {
        nextMeta.researchTurnActive = active;
        metaChanged = true;
      }
    }
  }
  if (metaChanged) patch.meta = nextMeta;
  if (needsBudget) {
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

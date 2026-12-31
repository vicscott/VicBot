import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { BOUNDS, SNAPSHOT, WORK_DIR } from "../config";
import { pinPacks } from "../market";
import { db, newId } from "../store";
import type { Budget, Contract, Effort, Mode, Role, Route, Shape, Task, Trust } from "../types";
import { propose } from "./contract";
import { researchAccess } from './research-access';
import { defaultTrust } from "./policy";
import { CUSTOM_CWD_META, scanWorkspaceFiles, WORKSPACE_FILES_META } from "./workspace-index";
import { registerChild } from "../bots/child";
import { delegate, type DelegatableCapability } from "../context/delegation";
import { flag } from "../flags";

export interface NewTask {
  goal: string;
  title?: string;
  route: Route | null;
  effort: Effort;
  shape?: Shape;
  designated?: string | null;
  web?: boolean;
  /** Capture the working folder before each worker run. Children inherit their parent's choice. */
  snapshot?: boolean;
  cwd?: string;
  contract?: Contract;
  contractTier?: Task["contractTier"];
  parent?: Task;
  trust?: Trust;
  ceiling?: Trust;
  planKey?: string | null;
  dependsOn?: string[];
  visited?: Route[];
  role?: Role;
  mode?: Mode;
  meta?: Record<string, string>;
}

/** The capabilities a route needs, as something another task can lend. */
export function neededCapsFor(task: Task): DelegatableCapability[] {
  if (task.route === "build") return ["write"];
  if (task.route === "operate") return ["external"];
  return [];
}

export function resolveCwd(cwd: string | undefined, id: string): string {
  if (!cwd) {
    const dir = join(process.env.VICBOT_WORK_DIR ?? WORK_DIR, id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const path = resolve(cwd.replace(/^~(?=$|\/)/, homedir()));
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`working directory ${path} does not exist`);
  return path;
}

export function titleOf(goal: string): string {
  const line = goal.trim().split("\n")[0]!.replace(/\s+/g, " ");
  return line.length > 80 ? line.slice(0, 79) + "…" : line || "untitled";
}

/** Root budgets cover the work, one verdict follow-up, one review and one rework. */
const ROOT_FACTOR = 3;

/** The durable budget a root task gets for an effort. Shared with a semantic plan that reuses an intake task. */
export function budgetForEffort(effort: Effort): Budget {
  const base = BOUNDS[effort];
  return { toolCalls: base.toolCalls * ROOT_FACTOR, minutes: base.minutes * ROOT_FACTOR, cost: base.cost * ROOT_FACTOR };
}

export function createTask(input: NewTask): Task {
  const id = newId("t");
  const parent = input.parent;
  const currentParent = parent && db().task(parent.id);
  const access = currentParent && researchAccess(currentParent);
  const route = input.route;
  const trust = input.trust ?? (route ? defaultTrust(route) : "read");
  const base = BOUNDS[input.effort];
  const meta = { ...(input.meta ?? {}) };
  if (parent?.meta.workspaceOnly === '1') meta.workspaceOnly = '1';
  if (parent?.meta.conversationOnly === '1') meta.conversationOnly = '1';
  if(parent?.meta.readChoices!==undefined){
    meta.readChoices=parent.meta.readChoices;
    meta.packs=parent.meta.packs??'[]';
  }
  if (!meta.packs) {
    // A child inherits the parent's selection even when that selection is empty. Without the
    // explicit "[]", a pack installed after the parent started could enter through a child goal.
    if (parent) meta.packs = parent.meta.packs ?? "[]";
    else {
      const pinned = pinPacks(input.goal);
      if (pinned.length) meta.packs = JSON.stringify(pinned);
    }
  }
  // Work that belongs to a browser-enabled conversation keeps the capability unless the child
  // explicitly opts out (`browser: "0"`, e.g. a read-only explore part in a chair plan).
  if (parent?.meta.browser === "1" && meta.browser !== "0") {
    if (!meta.browser) meta.browser = "1";
    if (!meta.browserMode && parent.meta.browserMode) meta.browserMode = parent.meta.browserMode;
  }
  if (meta.browser === "0" || (parent && input.planKey && !access?.browser)) delete meta.browser;
  const cwd = input.cwd && parent && input.cwd === parent.cwd ? parent.cwd : resolveCwd(input.cwd, id);
  if ((input.cwd && !parent) || parent?.meta[CUSTOM_CWD_META] === "1") {
    meta[CUSTOM_CWD_META] = "1";
    if (!meta[WORKSPACE_FILES_META]) {
      const files = scanWorkspaceFiles(cwd);
      if (files.length) meta[WORKSPACE_FILES_META] = JSON.stringify(files);
    }
  }
  const task: Task = {
    id,
    title: input.title ?? titleOf(input.goal),
    goal: input.goal,
    contract: input.contract ?? propose(input.goal, route, input.effort),
    contractTier: input.contractTier ?? (input.contract ? "edited" : "auto"),
    shape: input.shape ?? "single",
    route,
    effort: input.effort,
    trust,
    ceiling: input.ceiling ?? parent?.ceiling ?? (trust === "full" ? "full" : "workspace"),
    mode: input.mode ?? parent?.mode ?? "interactive",
    role: input.role ?? route ?? "explore",
    status: route ? "queued" : "needs_route",
    statusReason: null,
    rootId: parent?.rootId ?? id,
    parentId: parent?.id ?? null,
    depth: parent ? parent.depth + 1 : 0,
    planKey: input.planKey ?? null,
    dependsOn: input.dependsOn ?? [],
    cwd,
    harness: null,
    designated: input.designated ?? null,
    web: parent ? !!access?.web && input.web !== false : input.web ?? false,
    snapshot: input.snapshot ?? parent?.snapshot ?? (SNAPSHOT.enabled || undefined),
    visited: input.visited ?? (route ? [route] : []),
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta,
    budget: budgetForEffort(input.effort),
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const saved = db().putTask(task);
  // A route says what the work needs; it never says what the work may do. A child that needs a
  // capability asks the task that already holds it for an explicit loan — named source, named target,
  // named capability, a workspace inside the source's own folder and a deadline. The loan may be
  // refused, and a refusal is the answer, not a reason to widen the child's role.
  if (parent) {
    const needs = neededCapsFor(saved);
    if (needs.length) {
      const lent = delegate({ from: parent, to: saved, caps: needs, reason: `the work from #${parent.id} needs ${needs.join(" and ")}` });
      if (!lent.ok) db().event(saved.id, null, { kind: "permit", action: "refused", reason: `no delegation: ${lent.reason}` });
    }
  }
  // A child is a temporary bot in the record, not only in the tests. Registration may refuse — four
  // siblings already running, a scope the parent does not hold, a budget with nothing left — and a
  // refusal must stop the child here: queueing it anyway produces exactly the run the refusal was
  // meant to prevent.
  if (parent && !flag("bots.ephemeral")) {
    // The feature is off, so there is no instance to register and nothing to refuse. A child created
    // while the machinery is disabled is an ordinary sub-task: blocking it would make turning an
    // experiment off into a way to stop work, and the review found exactly that.
    //
    // The mark is written down, not inferred later. When the feature is turned back on, a child with
    // no instance has three possible meanings — created while the feature was off, refused at
    // registration, or an instance that was revoked — and only the first may run. Reconstructing
    // which one it was from the current flag cannot tell them apart, so the creation writes it.
    db().patchTask(saved.id, { meta: { ...saved.meta, ephemeralLegacy: "1" } });
    db().event(saved.id, null, { kind: "bot", action: "ended", reason: "bots.ephemeral is off; this child runs as an ordinary sub-task" });
  } else if (parent) {
    try {
      const registered = registerChild(saved, parent);
      if (registered.bot) {
        db().event(saved.id, null, { kind: "bot", action: "registered", reason: `${registered.bot.instanceId} under ${parent.id}` });
      } else if (registered.problems.length) {
        const reason = `this helper was not authorised: ${registered.problems.join("; ")}`;
        db().event(saved.id, null, { kind: "bot", action: "not-registered", reason });
        const blocked = db().transition(saved.id, ["queued", "needs_route", "working"], "blocked", { statusReason: reason }, reason);
        return blocked ?? saved;
      }
    } catch (err) {
      const reason = `this helper could not be authorised: ${err instanceof Error ? err.message : String(err)}`;
      db().event(saved.id, null, { kind: "bot", action: "registration-failed", reason });
      const blocked = db().transition(saved.id, ["queued", "needs_route", "working"], "blocked", { statusReason: reason }, reason);
      return blocked ?? saved;
    }
  }
  return saved;
}

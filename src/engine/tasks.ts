import { checkMove, claimForTask, moveForTask, resolveForMessage } from "../attachments";
import { BOUNDS, LIMITS, ROUTE_THRESHOLD } from "../config";
import { route as decide } from "../router";
import { db, newId } from "../store";
import { FINAL, ROUTES, TRUSTS, type AttachmentRef, type Card, type Contract, type Effort, type Frame, type Mode, type Note, type Quote, type Route, type Scope, type Shape, type Task, type ThreadRow, type Trust } from "../types";
import { kick } from "../wake/kick";
import { archiveNote } from "../wake/keeper";
import { commitMemory, commitPersonMemory, stageMemory } from "../memory-commit";
import { validateContract, propose } from "./contract";
import { createTask, titleOf } from "./create";
import { conversationOf } from "./frame";
import { developGoal, ideaGoal } from "./intent";
import { hostSay, openCard, personSaid, started, statusSummary, taskStatus, withQuote } from "./host";
import { clearInterrupted, killRun, live, scanActive, takeReservedNotes } from "./live";
import { attachTriageToTarget, dispatchTriagePlan, rememberAccepted, reworkBlock } from "./loop";
import { defaultTrust, lowerTrust, selectHarness } from "./policy";
import { resumePausedTask } from "./pause";
import { createProposalTask, parseProposal, proposalFromData, proposalText } from "./proposal";
import { researchContract, researchSubquestions, researchTemplate } from "./research";
import { settle } from "./settle";
import { runLibraryIntent, runWechatLibraryIntent } from "./library-intent";
import { isWechatUrl } from "./triage";
import { captureContractAmendment, capturePlanAmendment, cancelPlanAmendmentForNote, cancelPlanAmendments, isProtectedPlanBoundary, pendingPlanAmendments, planAmendments, schedulePlanAmendmentReplan } from "./plan-amendment";
import { answerPluginCard } from "../harness/watch";
import { setTelemetry } from "../telemetry";
import { answerUpdateCard } from "../update";
import { recognizeCapability, resetCapabilityRequest } from "../capabilities/registry";
import type { CapabilityRequest } from "../capabilities/types";
import { articleConversationLanguage } from "../article-brief";
import { conversationName } from "../conversation-name";
import { conversationResume, conversationState } from "../conversation-state";

export interface Actor {
  device: string;
  scope: Scope;
}

export interface IntakeOptions {
  /** An explicit target: the message goes to this task, no framing. */
  taskId?: string;
  /** The conversation the person is looking at; framing leans towards it. */
  context?: string;
  /** The person chose to start a new conversation; framing is skipped. */
  fresh?: boolean;
  /** An earlier thread row being quoted, optionally just a selected part of it. */
  quote?: { rowId: number; text?: string };
  route?: Route;
  effort?: Effort;
  cwd?: string;
  mode?: Mode;
  interrupt?: boolean;
  /** Unclaimed upload ids to send with this message; bound to the task before it is announced. */
  attachments?: string[];
  /** Start the new conversation with the daemon-held browser enabled. Existing tasks use their own flag. */
  browser?: boolean;
  /** Start the browser visible instead of headless. Only meaningful with `browser`. */
  browserMode?: "headless" | "headful";
  /** Capture the target task's working folder before its next worker run. Omitted keeps the default. */
  snapshot?: boolean;
}

function need(id: string): Task {
  const task = db().task(id);
  if (!task) throw new Error(`no task ${id}`);
  return task;
}

/** The message path rejects cancelled tasks; check before any side effect such as a snapshot toggle. */
function writable(id: string): Task {
  const task = need(id);
  if (task.status === "cancelled") throw new Error(`#${id} was cancelled; start a new task instead`);
  return task;
}

function ledger(task: Task | null, action: string, actor: Actor, detail: Record<string, unknown> = {}): void {
  db().ledger({ taskId: task?.id ?? null, runId: null, action, initiator: "person", device: actor.device, detail });
}

/** Creates and routes a task. Below the router threshold it waits in needs_route with a card. */
export function submit(
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  extra: {
    quote?: Quote | null;
    onCreated?: (task: Task) => void;
    /** An engine-provided contract (a paper briefing, for example) wins over the router template. */
    contract?: Contract;
    /** Bounded, labeled context the first run receives. It is stored on the start event, not the goal. */
    context?: { name: string; text: string; source?: string }[];
    meta?: Record<string, string>;
    /** Override the router's web decision. */
    web?: boolean;
  } = {},
): Task {
  const d = decide(text);
  const quoted = extra.quote?.taskId ? conversationOf(extra.quote.taskId) : null;
  // A browser task cannot use the fixed read-only research plan: its whole point is to interact with
  // a live page. Keep it as one worker so the start cannot stall behind an approval gate.
  const research = !extra.contract && !opts.browser && d.research && opts.effort !== "quick" && (!opts.route || opts.route === "explore");
  const chat = !extra.contract && !opts.route && !opts.effort && d.chat && !research;
  const route = chat ? "explore" : (opts.route ?? (d.confidence >= ROUTE_THRESHOLD ? d.route : null) ?? quoted?.route ?? "explore");
  const effort = chat ? "quick" : (opts.effort ?? (quoted && !d.route ? quoted.effort : d.effort));
  // An explicit route/effort pin is the person's choice. It may still cause research when the request
  // and effort both warrant it, but it must not silently turn a pinned quick/single task into a chair.
  const shape: Shape = opts.browser ? "single" : (opts.route || opts.effort) && !research ? "single" : d.shape;
  const web = chat ? false : (extra.web ?? (d.web || (!d.route && !!quoted?.web)));
  const ask = d.text.trim() || text;
  const template = research ? researchTemplate({ goal: ask }) : null;
  const fanout = template?.key === "general" ? researchSubquestions(ask) : null;
  const meta: Record<string, string> = {
    ...(research
      ? {
          research: "1",
          researchTurnActive: "1",
          ...(template ? { researchPlan: template.key } : {}),
          ...(fanout ? { researchFanout: JSON.stringify(fanout) } : {}),
        }
      : {}),
    ...(opts.browser ? { browser: "1", ...(opts.browserMode ? { browserMode: opts.browserMode } : {}) } : {}),
    ...(extra.meta ?? {}),
  };
  const task = createTask({
    goal: withQuote(ask, extra.quote ?? null),
    title: titleOf(ask),
    route,
    effort,
    shape,
    designated: d.designated,
    web,
    snapshot: opts.snapshot,
    cwd: opts.cwd,
    mode: opts.mode,
    role: chat ? "chat" : undefined,
    contract: extra.contract ?? (chat ? { acceptance: [], constraints: [], artifacts: [] } : research ? researchContract() : undefined),
    contractTier: extra.contract || research || chat ? "auto" : undefined,
    meta: Object.keys(meta).length ? meta : undefined,
  });
  extra.onCreated?.(task);
  ledger(task, "task.create", actor, { route, effort, shape, confidence: d.confidence, research, chat });
  // The router now falls back to explore; a sent message never stops at a route card. assignRoute
  // remains for legacy needs_route tasks and an explicit person choice.
  const h = selectHarness({ route, effort, role: shape === "orchestrated" && !research ? "chair" : "worker", designated: d.designated, web });
  const inherited = !opts.route && route !== d.route && quoted;
  // The person spoke before the router answered; keep that order in the record and the discussion.
  db().event(task.id, null, { kind: "user", text: task.goal, via: actor.device });
  db().event(task.id, null, { kind: "route", route, effort, shape, harness: h?.manifest.id ?? "none", confidence: opts.route ? 1 : chat ? 0.7 : inherited ? 1 : d.confidence, reason: opts.route ? "chosen by you" : chat ? "light conversation: quick reply" : inherited ? `same route as quoted #${quoted.id}` : d.reason });
  db().enqueue(task.id, "start", { initiator: "person", ...(extra.context?.length ? { context: extra.context } : {}) }, `start:${task.id}`);
  kick();
  return task;
}

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const REPORT_HEADER = /^(?:Done|Idea|Blocked|Failed|Self-review): #t[0-9a-f]{10}\b/;

function resetCapabilityTask(target: Task, reading: CapabilityRequest, actor: Actor, capabilityMeta?: Record<string, string>): Task {
  const store = db();
  const meta: Record<string, string> = {
    ...target.meta,
    ...reading.meta,
    ...(capabilityMeta ?? {}),
    actorDevice: actor.device,
    actorScope: actor.scope,
    articlePrepared: "0",
    articleSourceId: "",
    articleUnderstanding: "",
    articleCheckOffset: String(Math.max(0, ...store.checks(target.id).map((check) => check.id))),
    articleEventOffset: String(Math.max(0, ...store.events(target.id).map((event) => event.seq))),
    capabilityEventOffset: String(Math.max(0, ...store.events(target.id).map((event) => event.seq))),
    capabilityCheckOffset: String(Math.max(0, ...store.checks(target.id).map((check) => check.id))),
  };
  for (const key of [
    "research", "researchTurnActive", "researchPlan", "researchFanout", "strictPlanReview", "synthesized",
    "pendingTriagePlan", "discussionRoundReview", "discussionId", "discussionRound", "discussionParticipant",
    "planAmendments", "planAmendmentReplan", "planAmendmentHold", "turnCheckOffset", "triageDone",
    "triageMode", "triageOriginal", "triageAllowFrame", "triageCandidates", "triageApproved",
    "triageLocating", "pendingMemory",
  ]) delete meta[key];
  for (const child of store.children(target.id)) {
    if (!FINAL.includes(child.status)) cancel(child.id, actor);
  }
  const stoppedRun = killRun(target.id);
  takeReservedNotes(target.id);
  if (!stoppedRun) clearInterrupted(target.id);
  for (const event of store.inbox(target.id)) {
    if (event.status !== "done" && ["recover", "rework", "continue", "verify"].includes(event.kind)) {
      store.finishInbox([event.id]);
    }
  }
  store.cancelTimers(target.id);
  store.expireCards(target.id);
  cancelPlanAmendments(target.id, "replaced by a capability request");
  store.patchTask(target.id, {
    title: titleOf(reading.goal),
    result: null,
    pause: null,
    statusReason: null,
  });
  return store.transition(target.id, "any", "queued", {
    goal: reading.goal,
    contract: reading.contract ?? { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    route: reading.route ?? "explore",
    role: reading.route ?? "explore",
    effort: reading.effort ?? "standard",
    shape: "single",
    visited: [reading.route ?? "explore"],
    reworks: 0,
    renewals: 0,
    loopTrips: 0,
    web: reading.web ?? true,
    meta,
  })!;
}

/** Quotes come from the store, not the client: a selected part must actually appear in that message. */
export function resolveQuote(q: { rowId: number; text?: string }): Quote {
  const store = db();
  const row = store.threadRow(Number(q.rowId));
  if (!row || row.delivery === "suppressed") throw new Error("that message is not in the thread");
  const own = row.kind === "report" && REPORT_HEADER.test(row.text) ? row.text.slice(row.text.indexOf("\n") + 1) : row.text;
  const part = (q.text ?? "").trim();
  if (part && squash(part)) {
    const sources = [row.text, row.taskId ? (store.task(row.taskId)?.result ?? "") : ""];
    if (!sources.some((s) => squash(s).includes(squash(part)))) throw new Error("the quoted text is not in that message");
  }
  const text = (part && squash(part) ? part : own).trim();
  return { rowId: row.id, author: row.author, taskId: row.taskId, text: text.length > LIMITS.quoteChars ? `${text.slice(0, LIMITS.quoteChars - 1)}…` : text };
}

export interface IntakeResult {
  task?: Task;
  note?: Note;
  row?: ThreadRow;
}

const MENTION_ID = /#(t[0-9a-f]{10})\b/;
const SLASH_STATUS = /^\s*(?:\/status|status)\s*$/i;
const SLASH_LIBRARY = /^\s*\/library(?:\s+(.*))?$/i;
const SLASH_SAVE = /^\s*\/save\s+(https?:\/\/[^\s<>"'`]+)\s*$/i;
const SLASH_IDEA = /^\s*\/idea\s+([\s\S]+)$/i;
const SLASH_NEW = /^\s*\/new\s+([\s\S]+)$/i;

/**
 * Everything the person says goes through here, and it always returns at once.
 *
 * Only explicit syntax (taskId, #task mention, active conversation context, `@harness`,
 * explicit route/effort pins, and `/status`, `/save`, `/library`, `/idea`, `/new` slash commands)
 * is interpreted locally. All natural-language intent, framing, light reply vs background dispatch,
 * web need, idea detection, and Library actions are decided by the front-desk `triage` harness.
 */
export function intake(text: string, opts: IntakeOptions, actor: Actor): IntakeResult {
  const clean = text.trim();
  if (!clean) throw new Error("empty message");
  const quote = opts.quote ? resolveQuote(opts.quote) : null;
  const body = withQuote(clean, quote);
  const mode = opts.interrupt ? "interrupt" : "push";
  // Validate every file before any write. A status shortcut or command must not silently drop files.
  const files = opts.attachments?.length ? resolveForMessage(opts.attachments, actor) : [];
  const bind = (taskId: string) => (files.length ? claimForTask(files, taskId, actor) : []);
  if (opts.taskId) {
    const target = writable(opts.taskId);
    const remembered = commitPersonMemory(target, clean, actor, target.id);
    if (remembered.length) hostSay(`已记住（${/论文|文献|科研|研究|实验|数据集/.test(clean) ? "科研" : /续租|租房|房东|旅行|机票|酒店|健身|食谱|家人|生活/.test(clean) ? "生活" : "通用"}范围）。`, target.id, "status");
    const capability = !files.length && !opts.route && !opts.effort ? recognizeCapability(clean, articleConversationLanguage(target)) : null;
    const reading = capability?.request ?? null;
    if (reading) {
      resetCapabilityTask(target, { ...reading, text: clean }, actor, capability ? resetCapabilityRequest(target, capability) : undefined);
    }
    const refs = bind(opts.taskId);
    if (typeof opts.snapshot === "boolean") setSnapshot(opts.taskId, opts.snapshot, actor);
    const note = message(opts.taskId, body, mode, actor, refs);
    if (reading && !db().inbox(opts.taskId).some((event) => event.status !== "done" && event.kind === "note" && event.payload.noteId === note.id)) {
      db().enqueue(opts.taskId, "note", { noteId: note.id, initiator: "person" });
      kick();
    }
    const row = personSaid(clean, opts.taskId, quote, { decision: "continue", taskId: opts.taskId, reason: "explicit", confidence: 1, alt: null, noteId: note.id }, refs);
    return { note, row };
  }
  if (!files.length && !quote && SLASH_STATUS.test(clean)) {
    const here = opts.context && !opts.fresh ? conversationOf(opts.context) : null;
    const row = personSaid(clean, here?.id ?? null);
    hostSay(here ? taskStatus(here) : statusSummary(), here?.id ?? null);
    return { row };
  }
  if (!files.length && !quote && !opts.route && !opts.effort && !opts.interrupt) {
    const saveCmd = SLASH_SAVE.exec(clean);
    if (saveCmd) {
      const url = saveCmd[1]!;
      const here = opts.context && !opts.fresh ? conversationOf(opts.context) : null;
      const row = personSaid(clean, here?.id ?? null);
      const intent = { kind: "save" as const, url, wechat: isWechatUrl(url), text: clean };
      if (intent.wechat) void runWechatLibraryIntent(intent, actor).then((reply) => hostSay(reply, here?.id ?? null));
      else hostSay(runLibraryIntent(intent, actor), here?.id ?? null);
      return { row };
    }
    const libCmd = SLASH_LIBRARY.exec(clean);
    if (libCmd) {
      const here = opts.context && !opts.fresh ? conversationOf(opts.context) : null;
      const row = personSaid(clean, here?.id ?? null);
      hostSay(runLibraryIntent({ kind: "list", query: (libCmd[1] ?? "").trim() }, actor), here?.id ?? null);
      return { row };
    }
  }

  const newCmd = SLASH_NEW.exec(clean);
  const askedFresh = !!newCmd;
  const textBody = newCmd ? newCmd[1]!.trim() : clean;
  const ideaCmd = !files.length && !opts.route && !opts.effort && !opts.interrupt ? SLASH_IDEA.exec(textBody) : null;

  // Structural framing only: #task mention or active conversation view (unless fresh/configured).
  const usable = (t: Task | null): t is Task => !!t && t.status !== "cancelled" && !t.meta.mergedInto;
  const configured = !!(opts.route || opts.effort);
  let target: { task: Task; reason: Frame["reason"] } | null = null;
  if (!opts.fresh && !askedFresh) {
    if (!target) {
      const mention = MENTION_ID.exec(textBody)?.[1];
      if (mention) {
        const t = conversationOf(mention);
        if (usable(t)) target = { task: t, reason: "mention" };
      }
    }
    if (!target && !configured && opts.context) {
      const t = conversationOf(opts.context);
      if (usable(t)) target = { task: t, reason: "context" };
    }
  }
  const capabilityMatch = !files.length && !opts.route && !opts.effort
    ? recognizeCapability(textBody, articleConversationLanguage(target?.task ?? { goal: textBody, meta: {} }))
    : null;
  const articleRequest = capabilityMatch?.request ?? null;
  // A quote is source material, not a destination. Only an opened conversation is explicit.
  if (target && articleRequest && !opts.context) target = null;
  if (target) {
    writable(target.task.id);
    if (articleRequest && capabilityMatch) {
      resetCapabilityTask(target.task, { ...articleRequest, text: clean }, actor, resetCapabilityRequest(target.task, capabilityMatch));
      const reset = db().task(target.task.id)!;
      const refs = bind(reset.id);
      if (typeof opts.snapshot === "boolean") setSnapshot(reset.id, opts.snapshot, actor);
      const note = message(reset.id, body, mode, actor, refs);
      if (!db().inbox(reset.id).some((event) => event.status !== "done" && event.kind === "note" && event.payload.noteId === note.id)) {
        db().enqueue(reset.id, "note", { noteId: note.id, initiator: "person" });
        kick();
      }
      const frame: Frame = { decision: "continue", taskId: reset.id, reason: target.reason, confidence: 1, alt: null, noteId: note.id };
      ledger(reset, "frame", actor, { ...frame });
      return { note, row: personSaid(clean, reset.id, quote, frame, refs) };
    }
    const remembered = commitPersonMemory(target.task, clean, actor, target.task.id);
    if (remembered.length) hostSay(`已记住（${/论文|文献|科研|研究|实验|数据集/.test(clean) ? "科研" : /续租|租房|房东|旅行|机票|酒店|健身|食谱|家人|生活/.test(clean) ? "生活" : "通用"}范围）。`, target.task.id, "status");
    if (ideaCmd && FINAL.includes(target.task.status)) {
      if (typeof opts.snapshot === "boolean") setSnapshot(target.task.id, opts.snapshot, actor);
      const ideaText = ideaCmd[1]!.trim();
      const note = message(target.task.id, withQuote(ideaText, quote), "fold", actor);
      const frame: Frame = { decision: "continue", taskId: target.task.id, reason: target.reason, confidence: target.reason === "context" ? 0.9 : 1, alt: null, noteId: note.id };
      ledger(target.task, "frame", actor, { ...frame });
      const row = personSaid(clean, target.task.id, quote, frame);
      openCard({
        taskId: target.task.id,
        kind: "idea",
        title: `Kept your idea in #${target.task.id}`,
        body: "It goes into this conversation's next turn. Nothing runs now.",
        options: [{ id: "work", label: "Work on it now" }, { id: "keep", label: "Just keep it" }],
        allowText: false,
      });
      return { note, row };
    }
    const refs = bind(target.task.id);
    if (typeof opts.snapshot === "boolean") setSnapshot(target.task.id, opts.snapshot, actor);
    const note = message(target.task.id, body, mode, actor, refs);
    const frame: Frame = { decision: "continue", taskId: target.task.id, reason: target.reason, confidence: target.reason === "context" ? 0.9 : 1, alt: null, noteId: note.id };
    ledger(target.task, "frame", actor, { ...frame });
    return { note, row: personSaid(clean, target.task.id, quote, frame, refs) };
  }

  const parsed = decide(textBody);
  const frameReason: Frame["reason"] = opts.fresh ? "chosen" : askedFresh || configured ? "asked-new" : "new";
  let row: ThreadRow | undefined;
  const onCreated = (t: Task) => {
    const refs = bind(t.id);
    row = personSaid(clean, t.id, quote, { decision: "new", taskId: t.id, reason: frameReason, confidence: 1, alt: null, noteId: null }, refs);
    if (!capabilityMatch && t.role !== "triage" && !ideaCmd) commitPersonMemory(t, textBody, actor, `row:${row.id}`);
  };
  if (ideaCmd) return { task: submitIdea(ideaCmd[1]!.trim(), opts, actor, quote, onCreated), row };
  // A bounded, self-contained ask needs one quick chat turn, not a triage turn followed by a worker.
  // Quoted, attached or browser-enabled requests still need contextual triage.
  if (parsed.chat && !articleRequest && !quote && !files.length && !opts.route && !opts.effort && !opts.browser) {
    const task = submit(textBody, opts, actor, { quote, onCreated });
    announce(task);
    return { task, row };
  }
  if (configured || parsed.designated) {
    const task = submit(textBody, opts, actor, { quote, onCreated });
    announce(task);
    return { task, row };
  }
  if (articleRequest) {
    if (!capabilityMatch) throw new Error("a capability match is required");
    const task = submit(articleRequest.goal, {
      ...opts,
      route: articleRequest.route ?? "explore",
      effort: articleRequest.effort ?? "standard",
    }, actor, {
      quote,
      onCreated,
      contract: articleRequest.contract ?? { acceptance: [], constraints: [], artifacts: [] },
      web: articleRequest.web ?? true,
      meta: { ...articleRequest.meta, ...resetCapabilityRequest(null, capabilityMatch), actorDevice: actor.device, actorScope: actor.scope },
    });
    announce(task);
    return { task, row };
  }
  const task = submitTriage(textBody, opts, actor, { allowFrame: !opts.fresh && !askedFresh, quote, onCreated });
  if (row) db().patchTask(task.id, { meta: { ...task.meta, personRowId: String(row.id) } });
  return { task, row };
}

/** Explicit `/idea <text>` syntax: records the idea immediately in memory and runs a quick reaction. */
function submitIdea(idea: string, opts: IntakeOptions, actor: Actor, quote: Quote | null, onCreated: (t: Task) => void): Task {
  const store = db();
  const task = createTask({
    goal: withQuote(ideaGoal(idea), quote),
    title: titleOf(idea),
    route: "explore",
    effort: "quick",
    web: false,
    snapshot: opts.snapshot,
    cwd: opts.cwd,
    mode: opts.mode,
    meta: { kind: "idea", idea },
  });
  onCreated(task);
  ledger(task, "task.create", actor, { route: "explore", effort: "quick", idea: true });
  commitMemory(task.id, [{ key: `idea-${task.id}`, subject: "ideas", text: idea, scope: "long", visibility: "global", area: "general" }], actor, { origin: "person", sourceRef: task.id, requireDone: false });
  const h = selectHarness({ route: "explore", effort: "quick", role: "worker" });
  store.event(task.id, null, { kind: "route", route: "explore", effort: "quick", shape: "single", harness: h?.manifest.id ?? "none", confidence: 1, reason: "an idea, not a task: a quick reaction, nothing heavy runs" });
  store.event(task.id, null, { kind: "user", text: idea, via: actor.device });
  store.enqueue(task.id, "start", { initiator: "person" }, `start:${task.id}`);
  hostSay(`Noted your idea as #${task.id}. ${h ? h.manifest.id : "A quick worker"} will react briefly; nothing heavy runs unless you ask.`, task.id, "status");
  kick();
  return task;
}

/**
 * Starts a lightweight front-desk triage turn (`role: "triage"`, zero tools, read trust).
 * Light messages get a direct natural reply in one turn; substantive work is dispatched by triage
 * to the right route, effort, web setting, or existing conversation under host-enforced trust.
 */
function submitTriage(
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  extra: { allowFrame: boolean; quote?: Quote | null; onCreated?: (task: Task) => void },
): Task {
  const store = db();
  const meta: Record<string, string> = {
    triageAllowFrame: extra.allowFrame ? "1" : "0",
    triageOriginal: text,
    actorDevice: actor.device,
    actorScope: actor.scope,
    ...(opts.browser ? { browser: "1", ...(opts.browserMode ? { browserMode: opts.browserMode } : {}) } : {}),
  };
  const task = createTask({
    goal: withQuote(text, extra.quote ?? null),
    title: titleOf(text),
    route: "explore",
    effort: "quick",
    shape: "single",
    designated: null,
    web: false,
    trust: "read",
    ceiling: "workspace",
    snapshot: opts.snapshot,
    cwd: opts.cwd,
    mode: opts.mode,
    role: "triage",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    meta,
  });
  extra.onCreated?.(task);
  ledger(task, "task.create", actor, { route: "explore", effort: "quick", shape: "single", triage: true });
  const h = selectHarness({ route: "explore", effort: "quick", role: "worker" });
  store.event(task.id, null, { kind: "user", text: task.goal, via: actor.device });
  store.event(task.id, null, { kind: "route", route: "explore", effort: "quick", shape: "single", harness: h?.manifest.id ?? "none", confidence: 1, reason: "front-desk triage" });
  store.enqueue(task.id, "start", { initiator: "person" }, `start:${task.id}`);
  kick();
  return task;
}

/** The person takes an idea further: the same conversation moves to a real route with a standard budget. */
export function developIdea(taskId: string, route: Route, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (task.meta.kind !== "idea") throw new Error(`#${taskId} is not an idea`);
  if (!FINAL.includes(task.status) || task.status === "cancelled") throw new Error(`#${taskId} is ${task.status.replace(/_/g, " ")}`);
  const effort: Effort = "standard";
  const idea = task.meta.idea ?? task.title;
  const goal = developGoal(idea, route);
  const add = BOUNDS[effort];
  const updated = store.transition(taskId, ["done", "failed", "blocked"], "queued", {
    route,
    effort,
    role: route,
    goal,
    trust: lowerTrust(task.ceiling, defaultTrust(route)),
    visited: [route],
    contract: propose(goal, route, effort),
    contractTier: "auto",
    web: decide(idea).web,
    reworks: 0,
    meta: { ...task.meta, kind: "idea-developed" },
    budget: { toolCalls: task.budget.toolCalls + add.toolCalls * 3, minutes: task.budget.minutes + add.minutes * 3, cost: task.budget.cost + add.cost * 3 },
  }, `developing the idea on ${route}`);
  if (!updated) throw new Error(`#${taskId} changed; try again`);
  const h = selectHarness({ route, effort, role: "worker", web: updated.web });
  store.event(taskId, null, { kind: "route", route, effort, shape: "single", harness: h?.manifest.id ?? "none", confidence: 1, reason: "you asked to take the idea further" });
  store.event(taskId, null, { kind: "user", text: goal, via: actor.device });
  store.enqueue(taskId, "start", { initiator: "person" }, `develop:${taskId}:${route}`);
  ledger(updated, "idea.develop", actor, { route });
  started(updated, h?.manifest.id ?? "?");
  kick();
  return updated;
}

function announce(task: Task): void {
  const h = db().events(task.id).find((e) => e.event.kind === "route")?.event;
  started(task, h?.kind === "route" ? h.harness : "?");
}

/**
 * The person moves a message to another conversation: "new" splits it into a new task, a task id merges
 * it into that conversation. The first placement is undone where it still can be: a queued note is
 * withdrawn, and a task the message started is stopped and hidden.
 */
export function reframe(rowId: number, to: string, actor: Actor): IntakeResult {
  const store = db();
  const row = store.threadRow(rowId);
  if (!row || row.author !== "person" || !row.frame) throw new Error("that message cannot be moved");
  const from: Frame = row.frame;
  const target = to === "new" ? null : conversationOf(to);
  if (to !== "new" && (!target || target.status === "cancelled" || target.meta.mergedInto)) throw new Error(`#${to} cannot take messages`);
  if (target && target.id === from.taskId) throw new Error("the message is already there");
  if (!target && from.decision === "new") throw new Error("the message already started its own task");
  const body = withQuote(row.text, row.quote ?? null);
  const own = from.noteId ? store.note(from.noteId) : null;
  // A withdrawn message no longer owns its files. Its row snapshot is history; moving it must not
  // take a file that a later message re-claimed, even in the same conversation.
  const files = !from.noteId || (own !== null && own.status !== "withdrawn") ? (row.attachments ?? []) : [];
  const source = store.task(from.taskId);
  const fromRoot = source?.rootId ?? from.taskId;
  const ownNote = from.noteId ?? "";
  // Check the destination before touching the source. A rejected move must leave the message where
  // it was, with its note still queued and its task still alive.
  if (target) checkMove(files, target.id, fromRoot, ownNote);
  if (from.decision === "new") {
    const made = store.task(from.taskId);
    if (made && !FINAL.includes(made.status)) cancel(made.id, actor);
    const now = store.task(from.taskId);
    if (now) store.putTask({ ...now, meta: { ...now.meta, mergedInto: target!.id } });
  } else if (from.noteId && store.note(from.noteId)?.status === "queued") {
    withdraw(from.noteId, actor);
  }
  ledger(target ?? store.task(from.taskId), "reframe", actor, { rowId, from: from.taskId, to });
  if (target) {
    const resume = conversationResume(target, row.text);
    const attached = moveForTask(files, target.id, fromRoot, ownNote);
    const note = message(target.id, body, "push", actor, attached);
    const moved = store.reframeRow(rowId, target.id, { decision: "continue", taskId: target.id, reason: "merged", confidence: 1, alt: null, noteId: note.id, resume }, attached)!;
    store.event(target.id, null, { kind: "notice", text: `已续接「${conversationName(target)}」` });
    conversationState(store.task(target.id) ?? target);
    return { note, row: moved };
  }
  let moved: ThreadRow | undefined;
  const task = submit(row.text, source?.snapshot === undefined ? {} : { snapshot: source.snapshot }, actor, {
    quote: row.quote ?? null,
    onCreated: (t) => {
      moveForTask(files, t.id, fromRoot, ownNote);
      moved = store.reframeRow(rowId, t.id, { decision: "new", taskId: t.id, reason: "split", confidence: 1, alt: null, noteId: null })!;
    },
  });
  announce(task);
  return { task, row: moved };
}

function recordPersonNote(task: Task, text: string, mode: "push" | "interrupt" | "fold", actor: Actor, attachments: AttachmentRef[] = []): Note {
  const store = db();
  const note = store.putNote({ id: newId("n_"), taskId: task.id, text: text.slice(0, 8000), mode, status: "queued", device: actor.device, createdAt: Date.now(), readAt: null, attachments });
  store.event(task.id, null, { kind: "steer", noteId: note.id, text: note.text, phase: "queued" });
  ledger(task, `note.${mode}`, actor, { noteId: note.id });
  return note;
}

/**
 * A message to a task. Push (default) queues it for the next turn; interrupt stops the current run
 * and continues at once with the message. Nothing is ever rejected because a run is busy.
 */
export function message(taskId: string, text: string, mode: "push" | "interrupt" | "fold", actor: Actor, attachments: AttachmentRef[] = []): Note {
  const store = db();
  const task = writable(taskId);
  const note = recordPersonNote(task, text, mode, actor, attachments);
  // A plan parent keeps the normal queued note and records the same text as a durable requirement
  // amendment. It is deliberately not applied to a running part.
  const amendment = capturePlanAmendment(taskId, note, actor);
  if (isProtectedPlanBoundary(task)) {
    if (!amendment) {
      store.event(taskId, null, {
        kind: "notice",
        text: "Message held for the next plan boundary; synthesis or review was not interrupted.",
      });
    }
    return note;
  }
  const running = live.has(taskId) || scanActive(taskId);
  if (mode === "fold") return note;
  if (running && mode === "interrupt") {
    killRun(taskId);
    store.enqueue(taskId, "note", { noteId: note.id, initiator: "person" });
  } else if (!running && task.status !== "waiting_child" && task.status !== "verifying") {
    // A new message also reopens a routing decision. Without this the conversation stayed in
    // needs_route forever and a later, independent request (a draft, a status question) was never
    // dispatched. The wake path turns it into a fresh front-desk triage turn.
    store.enqueue(taskId, "note", { noteId: note.id, initiator: "person" });
  }
  kick();
  return note;
}

/**
 * A withdrawn message must not keep steering the conversation, but a stale snapshot must not strip
 * a file that another live note or another conversation now owns.
 */
function releaseNoteFiles(note: Note): void {
  const store = db();
  const ids = note.attachments?.map((a) => a.id) ?? [];
  if (!ids.length) return;
  const task = store.task(note.taskId);
  if (!task) return;
  const shared = store.queuedNoteAttachmentIds(note.id);
  const free = ids.filter((id) => !shared.has(id));
  if (!free.length) return;
  store.releaseAttachments(free, task.rootId);
  store.attachmentChanged("released", free, task.rootId);
}

export function withdraw(noteId: string, actor: Actor): Note {
  const store = db();
  const target = store.note(noteId);
  const task = target && store.task(target.taskId);
  if (task && planAmendments(task).some((item) => item.noteId === noteId && item.state === "scheduled")) {
    throw new Error("the amendment is already part of the replanning brief. Send a new message to revise it");
  }
  const note = store.moveNote(noteId, "queued", "withdrawn");
  if (!note) throw new Error("that note was already delivered or withdrawn");
  cancelPlanAmendmentForNote(noteId, `note withdrawn by ${actor.device}`);
  releaseNoteFiles(note);
  store.event(note.taskId, null, { kind: "steer", noteId, text: note.text, phase: "withdrawn" });
  ledger(store.task(note.taskId), "note.withdraw", actor, { noteId });
  return note;
}

export function cancel(taskId: string, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  for (const kid of store.children(taskId)) if (!FINAL.includes(kid.status)) cancel(kid.id, actor);
  killRun(taskId);
  store.cancelTimers(taskId);
  store.expireCards(taskId);
  cancelPlanAmendments(taskId, `task cancelled by ${actor.device}`);
  // Queued notes have not been delivered. A read note is withdrawn only when this task's current
  // not-yet-started turn reserved it: historical read notes belong to earlier runs and their
  // attachments may be shared with other conversations.
  for (const n of store.notes(taskId, "queued")) {
    if (!store.moveNote(n.id, "queued", "withdrawn")) continue;
    releaseNoteFiles(n);
  }
  for (const id of takeReservedNotes(taskId)) {
    const note = store.note(id);
    if (!note || note.status !== "read") continue;
    if (!store.moveNote(id, "read", "withdrawn")) continue;
    releaseNoteFiles(note);
  }
  ledger(task, "task.cancel", actor);
  return settle(taskId, "cancelled", `stopped by you (${actor.device})`) ?? need(taskId);
}

/**
 * The hard stop. `cancel` leaves events and leases that were already queued for a task, so a task
 * that keeps blocking and re-queueing itself can come back. Terminate takes the same task down and
 * also clears everything that could wake it again: pending events, the worker lease, queued notes,
 * timers, cards and any pause that would resume it on the next tick.
 */
export function terminate(taskId: string, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  for (const kid of store.children(taskId)) if (!FINAL.includes(kid.status)) terminate(kid.id, actor);
  killRun(taskId);
  store.cancelTimers(taskId);
  store.expireCards(taskId);
  cancelPlanAmendments(taskId, `task terminated by ${actor.device}`);
  for (const n of store.notes(taskId, "queued")) {
    if (!store.moveNote(n.id, "queued", "withdrawn")) continue;
    releaseNoteFiles(n);
  }
  for (const id of takeReservedNotes(taskId)) {
    const note = store.note(id);
    if (!note || note.status !== "read") continue;
    if (!store.moveNote(id, "read", "withdrawn")) continue;
    releaseNoteFiles(note);
  }
  const swept = store.finishInboxFor(taskId);
  store.releaseJob(taskId);
  if (task.pause) store.patchTask(taskId, { pause: null });
  ledger(task, "task.terminate", actor);
  store.event(taskId, null, {
    kind: "notice",
    text: `Terminated: ${swept} pending event${swept === 1 ? "" : "s"} cleared, so this task cannot restart itself.`,
  });
  return settle(taskId, "cancelled", `terminated by you (${actor.device})`) ?? need(taskId);
}

export function assignRoute(taskId: string, route: Route, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (!ROUTES.includes(route)) throw new Error(`unknown route ${route}`);
  if (task.status !== "needs_route") throw new Error(`#${taskId} is already routed`);
  const contract = task.contractTier === "auto" ? propose(task.goal, route, task.effort) : task.contract;
  const trust = defaultTrust(route);
  const updated = store.transition(taskId, ["needs_route"], "queued", { route, trust, role: route, visited: [route], contract }, `routed to ${route} by you`);
  if (!updated) throw new Error("someone else routed it first");
  store.expireCards(taskId, "route");
  const h = selectHarness({ route, effort: task.effort, role: "worker", designated: task.designated, web: task.web });
  store.event(taskId, null, { kind: "route", route, effort: task.effort, shape: task.shape, harness: h?.manifest.id ?? "none", confidence: 1, reason: "chosen by you" });
  store.event(taskId, null, { kind: "user", text: task.goal, via: actor.device });
  store.enqueue(taskId, "start", { initiator: "person" }, `start:${taskId}`);
  ledger(updated, "task.route", actor, { route });
  kick();
  return updated;
}

export function editContract(taskId: string, raw: unknown, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (task.status === "working" || task.status === "verifying") {
    throw new Error(`#${taskId} has a run in flight; its brief is pinned. Wait for it to finish or stop it before editing the contract`);
  }
  if (FINAL.includes(task.status) && task.status !== "done") throw new Error(`#${taskId} is ${task.status}`);
  const contract: Contract = validateContract(raw);
  // cmd/test run through the platform shell; retrieval and support fetch from the host.
  // All three authorities need a full-scope device.
  if (actor.scope !== "full" && contract.acceptance.some((c) => c.kind === "cmd" || c.kind === "test" || c.kind === "retrieval" || c.kind === "support")) {
    throw new Error("cmd, test, retrieval and support checks act from the host; only a full-scope device can set them");
  }
  if (task.status === "waiting_child") {
    const planKids = store.children(taskId).filter((kid) => !!kid.planKey);
    if (!planKids.length) {
      throw new Error(`#${taskId} has a handoff in flight; its brief is pinned. Wait for it to finish or stop it before editing the contract`);
    }
    const amended = captureContractAmendment(taskId, contract, actor);
    if (!amended) throw new Error(`#${taskId} changed while the contract was being edited; try again`);
    ledger(task, "task.contract", actor, { checks: contract.acceptance.length, artifacts: contract.artifacts.length });
    return amended.task;
  }
  ledger(task, "task.contract", actor, { checks: contract.acceptance.length, artifacts: contract.artifacts.length });
  store.event(taskId, null, { kind: "notice", text: `Contract edited: ${contract.acceptance.length} check(s), ${contract.artifacts.length} artifact(s), ${contract.constraints.length} constraint(s).` });
  return store.patchTask(taskId, { contract, contractTier: "edited" })!;
}

/** Raising trust is the person's decision only. Full trust needs a full-scope device. */
export function grantTrust(taskId: string, trust: Trust, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (!TRUSTS.includes(trust)) throw new Error(`unknown trust ${trust}`);
  if (trust === "full" && actor.scope !== "full") throw new Error("full trust can only be granted from a full-scope device");
  const root = store.task(task.rootId) ?? task;
  if (TRUSTS.indexOf(trust) > TRUSTS.indexOf(root.ceiling)) store.patchTask(root.id, { ceiling: trust });
  ledger(task, "task.trust", actor, { from: task.trust, to: trust });
  store.event(taskId, null, { kind: "notice", text: `Trust set to ${trust} by you; it applies from the next run.` });
  return store.patchTask(taskId, { trust, ceiling: TRUSTS.indexOf(trust) > TRUSTS.indexOf(task.ceiling) ? trust : task.ceiling })!;
}

/**
 * Turns workspace capture on or off for future runs. It is not retroactive: a run already in flight
 * keeps the protection it started with, and an existing capture is never rewritten.
 */
export function setSnapshot(taskId: string, enabled: boolean, actor: Actor): Task {
  const task = need(taskId);
  if (task.snapshot === enabled) return task;
  ledger(task, "task.snapshot", actor, { enabled });
  db().event(taskId, null, { kind: "notice", text: `Workspace snapshots ${enabled ? "on" : "off"} from the next worker run.` });
  return db().patchTask(taskId, { snapshot: enabled })!;
}

/**
 * First answer wins, from any device. A task approval may be answered from a standard phone;
 * system-level irreversible cards (plugins, updates) still need full scope, and notify devices
 * cannot answer either kind.
 */
export function answerCard(cardId: string, option: string | null, text: string | null, actor: Actor): Card {
  const store = db();
  const card = store.card(cardId);
  if (!card) throw new Error("no such card");
  if (card.status !== "open") throw new Error("this card was already answered");
  const opt = option ? card.options.find((o) => o.id === option) : null;
  if (option && !opt) throw new Error(`unknown option ${option}`);
  if (!opt && !(card.allowText && text?.trim())) throw new Error("pick an option or write an answer");
  const taskApproval = card.kind === "approval" && card.taskId !== null;
  if (opt?.irreversible && actor.scope === "notify") throw new Error("a notify device cannot answer an irreversible option");
  if (opt?.irreversible && actor.scope !== "full" && !(actor.scope === "standard" && taskApproval)) {
    throw new Error("this option needs a full-scope device");
  }
  if (actor.scope === "notify" && card.kind !== "question" && card.kind !== "approval") throw new Error("a notify device can only answer questions");
  if (card.kind === "idea" && opt && ROUTES.includes(opt.id as Route)) {
    const t = card.taskId ? store.task(card.taskId) : null;
    if (!t || t.meta.kind !== "idea" || !FINAL.includes(t.status) || t.status === "cancelled") throw new Error("this idea cannot be taken further now");
  }
  if ((card.kind === "approval" || card.kind === "question") && card.taskId) {
    // These cards belong to the waiting_input state. A message or a stop can move the task on
    // before the card is answered; an answer now would be consumed by a run that never saw it.
    const t = store.task(card.taskId);
    if (!t || t.status !== "waiting_input") {
      store.expireCards(card.taskId, card.kind);
      throw new Error("this task is no longer waiting for your answer; the card is retired");
    }
  }
  if ((card.kind === "blocked" || card.kind === "budget") && card.taskId) {
    // A blocked or budget card acts on a blocked task. If the person resumed it with a message and
    // it moved on, the card is stale: Close must not cancel finished work and Extend must not fund
    // a new run from an old screen. Retire it instead of answering.
    const t = store.task(card.taskId);
    const live = card.kind === "budget" ? t?.status === "blocked" : t?.status === "blocked" || t?.status === "failed";
    if (!live) {
      store.expireCards(card.taskId, card.kind);
      throw new Error("this task is no longer blocked; the card is retired");
    }
  }
  const sourceTask = card.taskId ? store.task(card.taskId) : null;
  const hasSnapshot = typeof card.data?.proposal === "string" && card.data.proposal.length > 0;
  const snapshot = proposalFromData(card.data?.proposal);
  const proposalCreate = card.kind === "proposal" && opt?.id === "create";
  const proposalKeep = card.kind === "proposal" && opt?.id === "keep";
  // The snapshot is what the card displayed. The live result is only a fallback for cards created
  // before snapshots existed; a corrupt snapshot must not silently approve the current answer.
  const proposal = proposalCreate || proposalKeep ? (hasSnapshot ? snapshot : parseProposal(sourceTask?.result ?? null)) : null;
  if (proposalCreate) {
    // A card is actionable only while its review is done. A re-run, failure, block or cancellation
    // retires it (report()/settle()); its snapshot must not outlive that state.
    if (!sourceTask || sourceTask.meta.kind !== "self-review" || sourceTask.status !== "done") throw new Error("this review cannot start a task now");
    if (hasSnapshot && !snapshot) throw new Error("this card's proposal cannot be read");
    if (!proposal) throw new Error("this review did not name a checkable proposal");
    // The review's own link covers reviews created since it was recorded; the uncapped lookup also
    // covers legacy reviews and any review whose follow-up is older than the newest-200 window.
    if (sourceTask.meta.proposalTask || store.improvementFor(sourceTask.id)) throw new Error("this review already started a task");
  }
  if (proposalKeep && card.taskId) {
    // Write the durable note before answering. A failed memory write leaves the card open and
    // retryable; the key is the card id, so a retry overwrites rather than duplicates.
    if (hasSnapshot && !snapshot) throw new Error("this card's proposal cannot be read");
    const text = proposal ? proposalText(proposal) : (sourceTask?.result ?? "").trim().slice(0, 3000);
    if (text) commitMemory(card.taskId, [{ key: `proposal-${cardId}`, text, scope: "long", subject: "self-improvement proposal", area: "general", origin: "person" }], actor, { origin: "person", sourceRef: card.taskId });
  }
  const answer = { option: opt?.id ?? null, text: text?.trim() || null, device: actor.device };
  let proposalTask: Task | null = null;
  let answered: Card | null;
  if (proposalCreate && proposal) {
    // The answer and the follow-up task commit together. A crash or a failure while creating the
    // working folder therefore cannot leave an answered "create" with no task, or a task with no
    // recorded approval.
    const pair = store.tx(() => {
      const a = store.answerCard(cardId, answer);
      if (!a) return null;
      const source = need(card.taskId!);
      // Re-check inside the transaction: two cards pointing at one review must still make one task.
      if (source.meta.proposalTask || store.improvementFor(source.id)) throw new Error("this review already started a task");
      const task = createProposalTask(proposal, source, cardId);
      store.patchTask(source.id, { meta: { ...source.meta, proposalTask: task.id } });
      store.enqueue(task.id, "start", { initiator: "person" }, `proposal:${cardId}`);
      return { card: a, task };
    });
    answered = pair?.card ?? null;
    proposalTask = pair?.task ?? null;
  } else {
    answered = store.answerCard(cardId, answer);
  }
  if (!answered) throw new Error("this card was already answered");
  ledger(card.taskId ? store.task(card.taskId) : null, "card.answer", actor, { cardId, kind: card.kind, option: opt?.id ?? null });
  const taskId = card.taskId;
  switch (card.kind) {
    case "route":
      if (taskId && opt) assignRoute(taskId, opt.id as Route, actor);
      break;
    case "question":
      if (taskId) {
        store.enqueue(taskId, "answer", { cardId, ask: card.body, text: text ?? opt?.label ?? "", initiator: "person" }, `answer:${cardId}`);
        kick();
      }
      break;
    case "approval":
      if (!taskId) break;
      if (card.data?.triageWorkspacePick === "1") {
        const task = need(taskId);
        let pending: {
          plan: Parameters<typeof dispatchTriagePlan>[1];
          reason: string;
          origin?: "work" | "continue";
          latestAsk?: string;
          libraryReply?: string | null;
          matches?: string[];
        } | null = null;
        try {
          pending = task.meta.pendingTriagePlan ? JSON.parse(task.meta.pendingTriagePlan) : null;
        } catch {
          pending = null;
        }
        if (opt?.id.startsWith("use:")) {
          const targetId = opt.id.slice(4);
          const allowed = pending?.matches ?? [];
          const target = allowed.includes(targetId) ? conversationOf(targetId) : null;
          if (!pending?.plan || !target || target.status === "cancelled" || target.meta.mergedInto) {
            settle(taskId, "failed", "selected workspace conversation is no longer available");
          } else {
            const personRowId = task.meta.personRowId ? Number(task.meta.personRowId) : null;
            attachTriageToTarget(task, target, pending.plan, actor, {
              personRowId,
              latestAsk: pending.latestAsk ?? task.goal,
              libraryReply: pending.libraryReply,
              note: text,
            });
          }
        } else if (opt?.id === "fresh") {
          if (!pending?.plan) {
            settle(taskId, "failed", "workspace card had no pending dispatch plan");
          } else {
            const patched = store.patchTask(task.id, { meta: { ...task.meta, workspaceApproved: "1" } }) ?? task;
            dispatchTriagePlan(patched, pending.plan, pending.reason || "fresh workspace chosen by person", actor, {
              origin: pending.origin,
              latestAsk: pending.latestAsk,
              libraryReply: pending.libraryReply,
              note: text,
            });
          }
        } else {
          const nextMeta = { ...task.meta };
          delete nextMeta.pendingTriagePlan;
          settle(taskId, "cancelled", text ? `cancelled by you: ${text}` : "cancelled at workspace selection", { meta: nextMeta });
        }
        break;
      }
      if (card.data?.triageLocate === "1") {
        const task = need(taskId);
        let pending: { plan: Parameters<typeof dispatchTriagePlan>[1]; latestAsk?: string; candidates?: string[] } | null = null;
        try {
          pending = task.meta.pendingTriagePlan ? JSON.parse(task.meta.pendingTriagePlan) : null;
        } catch {
          pending = null;
        }
        const nextMeta = { ...task.meta };
        delete nextMeta.triageLocating;
        delete nextMeta.pendingTriagePlan;
        if (opt?.id === "new") {
          if (!pending?.plan) settle(taskId, "failed", "conversation choice had no pending plan", { meta: nextMeta });
          else {
            const personRowId = task.meta.personRowId ? Number(task.meta.personRowId) : null;
            const person = personRowId ? store.threadRow(personRowId) : null;
            if (person && task.meta.memoryNotice) commitPersonMemory({ ...task, meta: nextMeta }, person.text, actor, `row:${person.id}`);
            dispatchTriagePlan({ ...task, meta: nextMeta }, pending.plan, "new conversation chosen by person", actor, { origin: "work", latestAsk: pending.latestAsk ?? task.goal, note: task.meta.memoryNotice });
          }
        } else if (opt?.id?.startsWith("use:")) {
          const targetId = opt.id.slice(4);
          const target = pending?.candidates?.includes(targetId) ? conversationOf(targetId) : null;
          if (!pending?.plan || !target || target.status === "cancelled" || target.meta.mergedInto) {
            settle(taskId, "failed", "the selected conversation is no longer available", { meta: nextMeta });
          } else {
            const personRowId = task.meta.personRowId ? Number(task.meta.personRowId) : null;
            const person = personRowId ? store.threadRow(personRowId) : null;
            if (person && task.meta.memoryNotice) commitPersonMemory(target, person.text, actor, `row:${person.id}`);
            attachTriageToTarget(task, target, pending.plan, actor, { personRowId, latestAsk: pending.latestAsk ?? task.goal, notice: task.meta.memoryNotice || null });
          }
        } else {
          settle(taskId, "cancelled", text ? `cancelled by you: ${text}` : "cancelled at conversation selection", { meta: nextMeta });
        }
        break;
      }
      if (card.data?.triageConfirm === "1") {
        const task = need(taskId);
        if (opt?.id === "approve") {
          let pending: {
            plan: Parameters<typeof dispatchTriagePlan>[1];
            reason: string;
            origin?: "work" | "continue";
            latestAsk?: string;
            libraryReply?: string | null;
          } | null = null;
          try {
            pending = task.meta.pendingTriagePlan ? JSON.parse(task.meta.pendingTriagePlan) : null;
          } catch {
            pending = null;
          }
          if (!pending?.plan) {
            settle(taskId, "failed", "approved confirmation card had no pending dispatch plan");
          } else {
            dispatchTriagePlan(task, pending.plan, pending.reason || "approved by person", actor, {
              origin: pending.origin,
              latestAsk: pending.latestAsk,
              libraryReply: pending.libraryReply,
              approved: true,
              note: text,
            });
          }
        } else {
          const nextMeta = { ...task.meta };
          delete nextMeta.pendingTriagePlan;
          settle(taskId, "cancelled", text ? `cancelled by you: ${text}` : "cancelled at confirmation gate", { meta: nextMeta });
        }
        break;
      }
      if (opt?.id === "approve") {
        const current = need(taskId);
        if (pendingPlanAmendments(current).length) {
          const waiting = store.transition(taskId, ["waiting_input"], "waiting_child", {}, "replanning for a newer requirement");
          if (waiting) {
            store.enqueue(taskId, "child", { initiator: "person" });
            kick();
            break;
          }
        }
        const done = settle(taskId, "done", `approved by you${text ? `: ${text}` : ""}`);
        const accepted = store.runs(taskId).filter((r) => r.verdict).at(-1)?.verdict;
        if (done && accepted) rememberAccepted(taskId, accepted);
      } else {
        const task = need(taskId);
        store.addCheck({ taskId, runId: null, checkId: "person", kind: "human", ok: false, detail: text ?? "sent back", attempt: 1 });
        store.transition(taskId, ["waiting_input"], "queued", { reworks: task.reworks + 1 }, "sent back by you");
        store.enqueue(taskId, "rework", { block: reworkBlock(task, [{ id: "person", detail: text ?? "the person sent it back" }], task.result ?? ""), initiator: "person" });
        kick();
      }
      break;
    case "budget":
      if (taskId && opt?.id === "extend") {
        const task = need(taskId);
        const root = store.task(task.rootId) ?? task;
        const add = BOUNDS[task.effort];
        store.patchTask(root.id, { budget: { toolCalls: root.budget.toolCalls + add.toolCalls, minutes: root.budget.minutes + add.minutes, cost: root.budget.cost + add.cost } });
        if (card.data?.retryDiscussionRound === "1") {
          store.transition(taskId, ["blocked"], "waiting_child", {}, "retrying admission to the discussion round");
          store.enqueue(taskId, "child", { initiator: "person" });
          kick();
          break;
        }
        store.transition(taskId, ["blocked"], "queued", { loopTrips: 0 }, "budget extended by you");
        store.enqueue(taskId, "continue", { nudge: "", initiator: "person" });
        store.putNote({ id: newId("n_"), taskId, text: "Your budget was extended. Continue where you stopped.", mode: "push", status: "queued", device: actor.device, createdAt: Date.now(), readAt: null });
        kick();
      }
      break;
    case "blocked":
      if (!taskId) break;
      if (opt?.id === "close") settle(taskId, "cancelled", "closed by you");
      else if (card.data?.retryDiscussionRound === "1") {
        store.transition(taskId, ["blocked"], "waiting_child", {}, "retrying admission to the discussion round");
        store.enqueue(taskId, "child", { initiator: "person" });
        kick();
      }
      else if (card.data?.retryPlanReview === "1" || card.data?.retryPlanSynthesis === "1") {
        const current = need(taskId);
        let amendment: ReturnType<typeof capturePlanAmendment> = null;
        if (text?.trim()) {
          const note = recordPersonNote(current, text, "push", actor);
          amendment = capturePlanAmendment(taskId, note, actor, { allowBlocked: true });
          if (amendment) {
            // The existing synthesis was judged against the old requirements. Re-plan it instead
            // of asking a reviewer to bless stale output.
            schedulePlanAmendmentReplan(current, { allowBlocked: true });
            break;
          }
        }
        const synthesis = card.data.retryPlanSynthesis === "1";
        const reason = synthesis ? "retrying the final synthesis" : "retrying the plan review on the existing result";
        const retried = store.transition(taskId, ["blocked", "failed"], "queued", {}, reason);
        if (!retried) throw new Error(`#${taskId} changed while the retry was being prepared`);
        if (synthesis) store.enqueue(taskId, "start", { synthesis: true, initiator: "person", cardId }, `plan-synthesis-retry:${cardId}`);
        else store.enqueue(taskId, "verify", { initiator: "person", cardId }, `plan-review-retry:${cardId}`);
        kick();
      } else if (card.data?.retryChair === "1") {
        const current = need(taskId);
        // The note is intentional and stays in the normal pending-note flow. The chair start below
        // consumes it in the same wake, while a retry with no text remains text-free.
        if (text?.trim()) recordPersonNote(current, text, "push", actor);
        const retried = store.transition(taskId, ["blocked", "failed"], "queued", {}, "re-planning after a corrected chair plan");
        if (!retried) throw new Error(`#${taskId} changed while the chair retry was being prepared`);
        store.enqueue(taskId, "start", { chair: true, initiator: "person" }, `chair-retry:${cardId}`);
        kick();
      }
      else if (need(taskId).pause && !text?.trim() && opt?.id === "retry") {
        // A retry of an environmental pause resumes the phase that stopped, not the original work.
        resumePausedTask(need(taskId), "retry requested by you");
      }
      else {
        // A capture failure offers this explicit escape hatch. It is scoped to the task the card
        // belongs to, so a person cannot accidentally turn snapshots off for other conversations.
        if (opt?.id === "no-snapshot") store.patchTask(taskId, { snapshot: false });
        const current = store.task(taskId);
        const retryFreshTriage = current?.role === "triage" && current.meta.triageDone !== "1" && !text?.trim();
        store.transition(taskId, ["blocked", "failed"], "queued", { loopTrips: 0 }, "retry asked by you");
        if (retryFreshTriage) {
          store.enqueue(taskId, "start", { initiator: "person" });
        } else {
          store.putNote({
            id: newId("n_"),
            taskId,
            text: text?.trim() || (opt?.id === "no-snapshot" ? "Try again without a workspace snapshot." : "Try again, taking the reason you were blocked into account."),
            mode: "push",
            status: "queued",
            device: actor.device,
            createdAt: Date.now(),
            readAt: null,
          });
          store.enqueue(taskId, "note", { initiator: "person" });
        }
        kick();
      }
      break;
    case "contradiction":
      if (opt) for (const key of JSON.parse(card.body.split("\n").at(-1) ?? "[]") as string[]) if (key !== opt.id) archiveNote(key);
      break;
    case "idea":
      if (!taskId || !opt) break;
      if (opt.id === "work") {
        store.enqueue(taskId, "note", { initiator: "person" });
        kick();
      } else if (ROUTES.includes(opt.id as Route)) developIdea(taskId, opt.id as Route, actor);
      break;
    case "proposal":
      if (!taskId || !opt) break;
      {
        const source = need(taskId);
        if (opt.id === "create") {
          const task = proposalTask!;
          const brief = proposal!;
          ledger(task, "proposal.create", actor, { from: source.id, cardId, title: brief.title, route: brief.route, effort: brief.effort });
          hostSay(`Started #${task.id}: ${task.title} · ${task.route} · ${task.effort}. It has its own folder, a fresh budget and the approved done-when check.`, task.id, "status");
          kick();
        } else if (opt.id === "keep") {
          hostSay("Kept the self-review proposal as a long-term note.", source.id, "status");
        }
      }
      break;
    case "plugin":
      answerPluginCard(card, opt?.id ?? null, actor.device);
      break;
    case "update":
      answerUpdateCard(opt?.id ?? null);
      break;
    case "telemetry":
      if (!opt) break;
      setTelemetry(opt.id === "share");
      ledger(null, "telemetry.answer", actor, { enabled: opt.id === "share" });
      hostSay(opt.id === "share" ? "Thanks. VicBot will send one anonymous usage summary a day; `vic telemetry off` stops it." : "No usage statistics will be sent. `vic telemetry on` changes that.", null, "status");
      break;
    case "result":
      break;
  }
  return answered;
}

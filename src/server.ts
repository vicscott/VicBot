import type { Server } from "bun";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import index from "../ui/index.html";
import { allowedHosts, authenticate, createPairCode, redeemPairCode, revokeDevice } from "./auth";
import { officialRoute, officialStatus, resumeOfficial, setOfficial, stopOfficial } from "./daemon/official-relay";
import { pairingOffer } from "./pairing";
import { deliveredBytes } from './engine/task-delivery';
import { ATTACHMENTS, AttachmentError, attachmentPage, blobPath, indexRefs, previewAttachments, removeAttachment, searchAttachments, startupAttachments, taskAttachments, unclaimedView, uploadAttachment } from "./attachments";
import { SearchError, searchView, threadContext, threadPage } from "./search";
import { logTail, systemView, SystemLogError } from "./system";
import { refreshReadingAccessCards } from "./reading-flow";
import { academicStatus, clearAcademic, closeAcademic, probeAcademic } from "./academic-browser";
import { browserView, closeBrowsers, grantFor, runBrowserAction, setTaskBrowser, BrowserError } from "./browser";
import { mailGet, mailPost } from "./mailbox-http";
import { mailAccounts, mailboxInstalled } from "./mailbox";
import { alarmPluginView, alarmsInstalled, createAlarm, listAlarms, pauseAlarm, removeAlarm, resumeAlarm, setAlarmsInstalled } from "./alarms";
import { importBuffer, LIBRARY_IMPORT_MAX_BYTES, libraryImportInstalled, libraryImportView, LibraryImportError, setLibraryImportInstalled } from "./library-import";
import { reconcileReceipt } from './receipt-delivery';
import {clearTalkViews} from './workspace/talk-view';
import { adoptUnboundBranches } from './workspace/binding';
import { continueHome, memoryLinks } from './home-continuation';
import { attachTurn, createConversation, destination, deviceConversationPage, readConversationRows } from './conversations';
import { bus, deferBus } from "./bus";
import { BOUNDS, dailyCapUsd, HOST, LIMITS, PORT, ROUTE_THRESHOLD, SNAPSHOT, VERSION } from "./config";
import { acquireLock } from "./daemon/lock";
import { workflows, manageWorkflow, capabilities as workflowChoices } from './workflows';
import { objectives, objectiveHistory, changeObjective } from './objectives';
import { reviewedRequirements } from './engine/reviewed-requirements';
import { exploreIdea, ideaReports } from './ideas';
import {localExtensions,manageExtension} from './extensions';
import { followupView, updatePreferences } from './followups';
import { piActions, piWebEntry } from './pi-ecosystem';
import { watchDaemonControl, updateDaemonOwnerBinding } from "./daemon/control";
import { RELAY_HEADER, relayConfig, startRelay } from "./daemon/relay";
import { directConnectionInfo, loginDirect, setDirectLogin } from "./direct-login";
import { currentHost, currentPort, networkSettingsView, preferredOpenUrl, setActiveBinding, updateNetworkSettings } from "./network";
import { deletePiProvider, importFromUserPi, piProvidersView, upsertPiProvider } from "./bots/pi-providers";
import { startProjectIndexer } from './knowledge/background-index';
import { installLifecycle, restartDaemon, shutdown, shutdownSignal, stopping } from "./daemon/lifecycle";
import { analyzeFrame, conversationOf } from "./engine/frame";
import { applyOutboundProxy } from "./outbound";
import { markPainted, markVisible, messageDigest, recordRefusedIntake, traceByClientMessage, traceById, traceView } from "./trace";
import { checkConversationTarget, readingWritable as canWriteReading, traceReplayAllowed } from "./semantics/intake";
import { conversationName } from "./conversation-name";
import { controlMemory, setMemoryDeleted, correctMemory, memoryRevisions, reviewMemoryCandidate } from "./memory-commit";
import { openCard, withQuote } from "./engine/host";
import { eligibleHostPlanC, prepareHostPlanCStage2 } from "./engine/host-direct";
import { citationsFor } from "./citations";
import { addDecision, decideManual, decisionsView, dismissManual, moveDecision, setDecisionImportant } from "./engine/decisions";
import { annotateSaved, checkSource, exportLibrary, libraryView, removeSource, saveSource, updateSource } from "./library";
import { legacyReadingView, reprocessSavedReadings } from "./reading-reprocess";
import { contentPolicyView, parseContentPolicyPatch, setContentPolicy } from "./content-policy";
import { libraryCard, startLibraryCardBackfill, stopLibraryCardBackfill, pauseLibraryCardBackfill, resumeLibraryCardBackfill, libraryCardBackfillState, setLibraryCardOverride } from "./library-card";
import { backfillKnowledge } from "./knowledge/backfill";
import { backfillKnowledgeGraph, forgetKnowledgeSource, knowledgeSourceState } from "./knowledge/extract";
import { backfillKnowledgeRelations, extractKnowledgeRelations, knowledgeRelationQueueState } from "./knowledge/relations";
import { ingestKnowledgeGraph } from "./knowledge/ingest";
import { CONCEPT_KINDS } from "./knowledge/concepts";
import { addKnowledgeAlias, knowledgeCandidates, reviewKnowledgeCandidate, knowledgeMerges, knowledgeQuery, mergeKnowledgeNodes, splitKnowledgeNode } from "./knowledge/graph";
import { grantForContext } from "./context/scope";
import { answerProposal, backfillKeywordOffers, kgDetail, kgList, kgRebuild, kgUpdate } from "./kg";
import { startWikiMaintenance, wikiMaintenanceConflicts } from './wiki-maintenance-scheduler';
import { drainWikiQueue } from "./wiki";
import { permanentForget, previewForget, type ForgetTargetKind } from "./governance/forget";
import { rebuildDerivedKnowledge } from "./governance/rebuild";
import { sweepOrphans } from "./bots/ephemeral";
import { sweepAttempts } from "./engine/attempt";
import { lookupPapers, parseLookupQuery } from "./lookup";
import { wechatInbox } from "./wechat-intake";
import { articleDetail, understandArticle } from "./article-view";
import { wechatConfigured } from "./wechat-config";
import { referenceConnections, setReferenceConnection } from './reference-connections';
import { reviewDrafts, reviewDraft } from './connection-drafts';
import { safeWecomError, wecomKfConfigured } from "./wecom-kf-config";
import { activeWecomKfConfig, offerWecomKfPairing, unbindWecomKf, wecomKfBinding } from "./wecom-kf";
import { wechatPluginInstalled, wechatPluginRuntime, wechatPluginView } from "./wechat-plugin";
import { ReadingHandoffError, createReadingHandoff, readingHandoffAllows, readingHandoffAllowsConversation, readingHandoffsFor, redeemReadingHandoff, revokeReadingHandoff } from "./reading-handoff";
import { TRANSCRIPTION, TranscriptionError, transcribeRequest, transcriptionConfig } from "./transcribe";
import { evidenceBibTeX, evidenceRIS } from "./bibliography";
import { catalogEntry, installPack, marketView, previewPacks, refreshRemoteMarket, removePack, setPackEnabled } from "./market";
import { evidence, evidenceMarkdown, sourcesFor } from "./evidence";
import { evidenceReadingCopy } from "./reading-copy";
import { selectHarness } from "./engine/policy";
import { liveUsage } from "./engine/budget";
import { dailyCapSnapshot, reservedBudget } from "./engine/spend";
import { canAutoResumePaused } from "./engine/pause";
import { logEvent } from "./log";
import { markRoute, openApiDocument } from "./openapi";
import { pwaRoutes } from "./pwa";
import { answerCard, assignRoute, cancel, editContract, grantTrust, intake, reframe, repairParkedTriage, resolveQuote, setSnapshot, terminate, withdraw, type Actor, type IntakeOptions, type IntakeResult } from "./engine/tasks";
import { activateDeliveredRemoval } from './answer/removal-delivery';
import { acceptMessage, messageStatus, recoverMessages, reservedMessage, stillAuthorized } from './pending-say';
import { preflightIncoming, abandonIntakeTask, confirmationIntake, confirmationTokenOf, newCommandBody, planMessage, previewMessageSemantic, registerDeliveredHostAction } from "./engine/intake";
import { SemanticIntakeError, type SemanticPlan } from "./semantics/intake";
import { snapshotDetail, SnapshotError } from "./engine/snapshot";
import { previewRestore, RestoreBusyError } from "./engine/restore";
import { team } from "./engine/team";
import { handoffSheet } from "./engine/handoff-sheet";
import { harnessHealth } from "./harness/health";
import { harnesses, loadHarnesses, reloadHarnesses } from "./harness/registry";
import { route as decide } from "./router";
import { db } from "./store";
import { replayThenFollow, trackStream } from "./streams";
import { restartTelegram, startTelegram, stopTelegram } from "./telegram";
import { telegramReady } from "./telegram-config";
import { disconnectTelegramChat, connectTelegramBot, startTelegramBind, telegramInstalled, telegramViewWithBot, setTelegramInstalled, setTelegramRestart } from "./telegram-plugin";
import { addTelegramSource, addTelegramUserDialog, listTelegramSources, persistTelegramUserRead, refreshTelegramSource, removeTelegramSource, telegramSourceView, TELEGRAM_PUBLIC_ORIGIN, type RefreshResult } from "./telegram-source";
import { readAuthorizedUserSource, userReadAvailability } from "./telegram-user-read";
import { cancelUserLogin, disconnectUserAccount, listUserDialogs, pollUserLogin, saveUserAppCredentials, startUserLogin, submitUserPassword, userAccountView } from "./telegram-user-client";
import { compareTelegramItems, createSourceWatch, listSourceWatches, pauseSourceWatch, removeSourceWatch, removeSourceWatchesForSource, resumeSourceWatch, setSourceWatchThreshold } from "./telegram-source-watch";
import { botQueriesEnabled, telegramBotTargets } from "./telegram-bot-query";
import {
  bindFeishuByCode,
  feishuInstalled,
  feishuPlugin,
  feishuView,
  handleFeishuMessage,
  handleFeishuOauth,
  readFeishuEvent,
  saveFeishuApp,
  saveFeishuPublicUrl,
  setFeishuInstalled,
  startFeishuScan,
  unbindFeishuUser,
  FeishuError,
} from "./feishu";
import { disconnectX, handleXCallback, saveXClient, saveXPublicUrl, setXInstalled, startXScan, xInstalled, xPost, xReadPost, xTimeline, xView, XError } from "./x";
import { pollScanLink, cancelScanLink } from "./link-session";
import { setXhsPlugin, xhsPluginView } from "./social/xhs-plugin";
import { collectShared, handleXhsShareText, planReply, saveXPost, sendPlannedReply } from "./social";
import { sharesIn, type ShareKind } from "./share-intake";
import { handleIncomingMessage } from "./message-intake";
import { seedTemplates } from "./templates";
import { usageRequests, usageView } from "./usage";
import { hostId, workspaceSummary } from "./workspace-summary";
import { EFFORTS, ROUTES, TRUSTS, type BusMessage, type Effort, type Route, type Scope, type Trust } from "./types";
import { runKeeper } from "./wake/keeper";
import { deferWake } from "./wake/kick";
import { longNotes, deferMemoryEffects, ensureMemory, instructionsBody, memorySearchView, memoryView, runPendingMemoryEffects, setInstructions } from "./wake/memory";
import { listProposals, pendingProposalDetail, reviewProposal } from "./knowledge/proposals";
import { startTimers } from "./wake/timers";
import { harnessSettings, setDisabled, setHarnessPreference, setHarnessRolePreference, validHarnessId, type HarnessSettings } from "./harness/state";
import { ModelStateError, modelSettingsView, normalizeModelReference, setModelPreference, type ModelStateScope } from "./bots/models";
import { modelPolicyView } from './bots/model-manager';
import { scheduleWarmContext } from './context/manager';
import { enterForeground } from './wake/background';
import type { ServeRole } from "./harness/types";
import { submitFeedback } from "./feedback";
import { applyUpdate, blockedReason, checkForUpdate, checkPackages, lastUpdateStatus, offerUpdate, scheduleStartupUpdateCheck, setRestart, updateCheckEnabled } from "./update";
import { cancelInstall, installRunning, installState, startInstall, updateHostView } from "./update-install";
import { buildTelemetryReport, setTelemetry, shouldAskTelemetry, telemetryStatus } from "./telemetry";
import { refreshHarnesses, startHarnessWatch, stopHarnessWatch } from "./harness/watch";
import { createWatch, listWatches, pauseWatch, removeWatch, resumeWatch, setWatchDelivery, watchSourceMemory } from "./watch";
import { busy, settleOrphans, startWorker } from "./wake/worker";

/** One delivery id, one message. Said the same way wherever it is found. */
const DELIVERY_CONFLICT = "this delivery id was already used for a different message; nothing was executed";

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly deliveryCode?: "intake_timeout" | "intake_unavailable",
    readonly intakeReason?: SemanticIntakeError['reason'],
  ) {
    super(message);
  }
}

type Handler = (req: Request & { params: Record<string, string> }, actor: Actor) => unknown | Promise<unknown>;

/** Native mobile shell origins (Capacitor iOS/Android) allowed to talk to a paired VicBot host over CORS. */
const NATIVE_ORIGINS = new Set([
  "capacitor://localhost",
  "ionic://localhost",
  "http://localhost",
  "https://localhost",
]);

function extraAllowedOrigins(): Set<string> {
  const raw = process.env.VICBOT_ALLOW_ORIGIN ?? "";
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const clean = part.trim().replace(/\/+$/, "");
    if (clean) out.add(clean);
  }
  return out;
}

export function isAllowedCrossOrigin(origin: string | null): boolean {
  if (!origin) return false;
  return NATIVE_ORIGINS.has(origin) || extraAllowedOrigins().has(origin);
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);

/**
 * The page a phone lands on after approving an OAuth scan.
 *
 * It is deliberately plain and self-contained: a redirect page is shown in whatever browser opened
 * the consent screen, often a map or messenger webview with no session, and it must not load a
 * script or a font to say one sentence.
 */
function oauthPage(plugin: string, ok: boolean, detail: string): Response {
  const title = ok ? `${plugin} connected` : `${plugin} was not connected`;
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#f6f5f2;color:#1d1d1f}
main{max-width:34rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#4a4a4f}mark{background:#fde7a8}
@media (prefers-color-scheme:dark){body{background:#131315;color:#f2f2f4}p{color:#a9a9b0}}
</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`;
  return new Response(body, { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function withCors(req: Request, res: Response): Response {
  const origin = req.headers.get("origin");
  if (!origin || !isAllowedCrossOrigin(origin)) return res;
  const headers = new Headers(res.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("vary", "Origin");
  headers.set("access-control-allow-headers", "Authorization, Content-Type, X-Filename, X-Vicbot-Name");
  headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Exported for the preflight contract test; the daemon mounts it beside every API route. */
export function corsPreflight(req: Request): Response {
  const host = req.headers.get("host") ?? "";
  if (!allowedHosts().includes(host)) return new Response("Bad host", { status: 403 });
  const origin = req.headers.get("origin");
  if (!origin || (!isAllowedCrossOrigin(origin) && origin !== `http://${host}` && origin !== `https://${host}`)) {
    return new Response("Bad origin", { status: 403 });
  }
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": origin,
      vary: "Origin",
      "access-control-allow-headers": "Authorization, Content-Type, X-Filename, X-Vicbot-Name",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-max-age": "600",
    },
  });
}

/**
 * Host pins against DNS rebinding, Origin against CSRF, and every call needs an actor: the local
 * machine, or a paired device token. Mobile native shells (Capacitor) are permitted over CORS
 * while still requiring valid device-token authentication for remote callers.
 */
function guard(req: Request, server: Server<unknown>, open = false): Actor | Response {
  const host = req.headers.get("host") ?? "";
  if (!allowedHosts().includes(host)) return new Response("Bad host", { status: 403 });
  const origin = req.headers.get("origin");
  if (req.method !== "GET" && origin !== null && origin !== `http://${host}` && origin !== `https://${host}` && !isAllowedCrossOrigin(origin)) {
    return new Response("Bad origin", { status: 403 });
  }
  const actor = authenticate(req, server.requestIP(req)?.address ?? null);
  if (!actor && !open) return withCors(req, Response.json({ error: "pair this device first" }, { status: 401 }));
  return actor ?? { device: "anonymous", scope: "notify" };
}

/**
 * A client may pin the workspace it paired with by sending `_workspace=<hostId>:<device>`. A stale
 * value means the host identity or the device token changed underneath a cached credential, and the
 * client must re-read the workspace instead of acting on the old one. Omitting the parameter stays
 * compatible with every existing client.
 */
function workspaceChanged(req: Request, actor: Actor): Response | null {
  const pin = new URL(req.url).searchParams.get("_workspace");
  if (pin === null || pin === `${hostId()}:${actor.device}`) return null;
  return Response.json({ code: "workspace_changed", error: "Workspace changed" }, { status: 409 });
}

function api(fn: Handler, opts: { scope?: Scope; open?: boolean } = {}) {
  const handler = async (req: Request & { params: Record<string, string> }, server: Server<unknown>): Promise<Response> => {
    const actor = guard(req, server, opts.open);
    if (actor instanceof Response) return withCors(req, actor);
    if (!opts.open) {
      const changed = workspaceChanged(req, actor);
      if (changed) return withCors(req, changed);
    }
    if (opts.scope === "full" && actor.scope !== "full") return withCors(req, Response.json({ error: "needs a full-scope device" }, { status: 403 }));
    if (opts.scope === "standard" && actor.scope === "notify") return withCors(req, Response.json({ error: "needs a standard or full device" }, { status: 403 }));
    if (stopping() && req.method !== "GET") return withCors(req, Response.json({ error: "VicBot is shutting down" }, { status: 503 }));
    try {
      const result = await fn(req, actor);
      // A handler may need its own content type (the Markdown evidence export); everything else is JSON.
      return withCors(req, result instanceof Response ? result : Response.json(result));
    } catch (err) {
      const status =
        err instanceof HttpError || err instanceof ReadingHandoffError || err instanceof AttachmentError || err instanceof SearchError || err instanceof SystemLogError || err instanceof TranscriptionError || err instanceof LibraryImportError || err instanceof FeishuError || err instanceof XError
          ? err.status
          : 400;
      const code = err instanceof HttpError ? err.deliveryCode : undefined;
      return withCors(req, Response.json({ error: (err as Error).message, ...(code && { code }) }, { status }));
    }
  };
  // The OpenAPI document reads this metadata, so the contract cannot disagree with the served scope.
  return markRoute(handler, opts.open ? "open" : opts.scope === "full" ? "full" : opts.scope === "standard" ? "standard" : "paired");
}

async function body(req: Request): Promise<Record<string, unknown>> {
  if (!req.headers.get("content-type")?.includes("application/json")) throw new Error("expected application/json");
  const parsed: unknown = await req.json();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
  return parsed as Record<string, unknown>;
}

/**
 * A body that a client may legitimately omit.
 *
 * The two client reports are POSTs with no content, a JSON object, or a JSON object plus a measurement.
 * None of those is an error, and a report must never fail a send because of its envelope.
 */
async function optionalBody(req: Request): Promise<Record<string, unknown> | null> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return null;
  try {
    const parsed: unknown = await req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The client's own millisecond measurement, when it sent one. A number, or nothing at all. */
function clientMsOf(body: Record<string, unknown> | null): number | null {
  const value = body?.clientMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 3_600_000 ? Math.round(value * 100) / 100 : null;
}

function str(v: unknown, field: string): string {
  if (typeof v !== "string" || !v) throw new Error(`missing ${field}`);
  return v;
}

/** An explicit model is optional; when present it must be a non-empty, valid reference. */
function explicitModel(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !v.trim()) throw new Error("model must be a non-empty string");
  return normalizeModelReference(v);
}

/** Option labels for a manual decision; ids are assigned by the engine. */
function decisionOptions(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error("options must be a list of labels");
  return v.map((x) => {
    if (typeof x !== "string") throw new Error("each option must be text");
    return x;
  });
}

/** Attachment ids only: files are uploaded separately, so the event stays small JSON. */
function attachmentIdsOf(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new Error("attachments must be a list of ids");
  if (v.length > ATTACHMENTS.maxFilesPerMessage) throw new Error(`at most ${ATTACHMENTS.maxFilesPerMessage} files per message`);
  const ids = v.map((x) => {
    if (typeof x !== "string" || !/^a[0-9a-f]{10}$/.test(x)) throw new Error("unknown attachment id");
    return x;
  });
  return ids.length ? ids : undefined;
}

function quoteOf(v: unknown): IntakeOptions['quote'] {
  if (v === undefined || v === null) return undefined;
  const q = v as Record<string, unknown>;
  if (typeof q !== "object" || !Number.isInteger(q.rowId)) throw new Error("quote needs a rowId");
  if (q.revision!==undefined && q.revision!=='answer' && q.revision!=='verify') throw new HttpError(400,'invalid revision');
  return { rowId: q.rowId as number, ...(q.revision ? {revision:q.revision} : {}), text: typeof q.text === "string" ? q.text.slice(0, 20_000) : undefined };
}

function opt<T extends string>(v: unknown, values: readonly T[], field: string): T | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (!values.includes(v as T)) throw new Error(`unknown ${field} ${String(v)}`);
  return v as T;
}

/**
 * Browser actions are not part of the normal scope guard: the harness holds a per-run grant instead
 * of a device token. A paired device may also drive a task's browser by naming the task; its allowed
 * mode still comes from that task's trust, never from the device scope.
 */
async function browserAction(req: Request & { params: Record<string, string> }, server: Server<unknown>): Promise<Response> {
  const host = req.headers.get("host") ?? "";
  if (!allowedHosts().includes(host)) return new Response("Bad host", { status: 403 });
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== `http://${host}` && origin !== `https://${host}`) return new Response("Bad origin", { status: 403 });
  if (stopping()) return Response.json({ error: "VicBot is shutting down" }, { status: 503 });
  let input: Record<string, unknown>;
  try {
    input = await body(req);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }
  const grant = grantFor(req.headers.get("x-vicbot-browser"));
  const action = req.params.action ?? "";
  let actor: Actor | null = null;
  let task;
  let runId: string | null = null;
  let act: boolean;
  let originKind: "grant" | "device";
  if (grant) {
    task = db().task(grant.taskId);
    if (!task) return Response.json({ error: "the task for this browser grant no longer exists" }, { status: 404 });
    if (typeof input.taskId === "string" && input.taskId && input.taskId !== task.id) return Response.json({ error: "this browser token is bound to another task" }, { status: 403 });
    runId = grant.runId;
    act = grant.act;
    originKind = "grant";
  } else {
    actor = authenticate(req, server.requestIP(req)?.address ?? null);
    if (!actor) return Response.json({ error: "pair this device first" }, { status: 401 });
    if (actor.scope === "notify") return Response.json({ error: "needs a standard or full device" }, { status: 403 });
    const id = typeof input.taskId === "string" && input.taskId ? input.taskId : "";
    if (!id) return Response.json({ error: "name a taskId, or use this task's browser command" }, { status: 400 });
    task = db().task(id);
    if (!task) return Response.json({ error: "no such task" }, { status: 404 });
    act = task.trust !== "read";
    originKind = "device";
  }
  try {
    const resumeCard = action === "resume" && actor && task.status === "waiting_input"
      ? db().cards({ taskId: task.id, open: true }).find((card) => card.data?.browserHandoff)
      : undefined;
    if (input.cardId !== undefined && input.cardId !== resumeCard?.id) {
      throw new BrowserError("this browser handoff card is no longer active");
    }
    const handoff = resumeCard ? browserView().sessions.find((session) => session.taskId === task.id)?.handoff : null;
    if (handoff && String(handoff.requestedAt) !== resumeCard?.data?.browserHandoff) {
      throw new BrowserError("the browser is waiting at a different step");
    }
    const result = resumeCard && !handoff
      ? { ok: true, action, text: "The browser handoff expired. The task will reopen the page and check its state.", url: null, title: null, refs: 0, truncated: false, handoff: null }
      : await runBrowserAction({ action, input, task, runId, act, grant: grant ?? null, origin: originKind });
    if (resumeCard && actor && db().task(task.id)?.status === "waiting_input" && db().card(resumeCard.id)?.status === "open") {
      const text = handoff
        ? "The person completed the manual browser step. Inspect the page to verify the result before continuing."
        : "The browser session expired. Reopen the page and check its state before continuing. Do not assume the manual step succeeded.";
      answerCard(resumeCard.id, "resume-browser", text, actor);
    }
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: err instanceof BrowserError ? 400 : 500 });
  }
}

function harnessView() {
  return harnesses().map((h) => {
    const health = harnessHealth(h);
    return {
      id: h.manifest.id,
      name: h.manifest.name,
      // Available means selectable now: a probe-available harness paused by the start-failure
      // breaker is not. Probe state stays visible separately.
      available: h.available && health.state !== "blocked",
      probeAvailable: h.available,
      version: h.version,
      problem: h.problem,
      health,
      routes: h.manifest.routes,
      roles: h.manifest.roles,
      capabilities: h.manifest.capabilities,
      serves: h.manifest.serves,
    };
  });
}

function setTelemetryBy(enabled: boolean, actor: Actor) {
  setTelemetry(enabled);
  db().ledger({ taskId: null, runId: null, action: enabled ? "telemetry.enable" : "telemetry.disable", initiator: "person", device: actor.device, detail: {} });
  return telemetryStatus();
}

function askTelemetry(): void {
  if (!shouldAskTelemetry()) return;
  openCard({
    taskId: null,
    kind: "telemetry",
    title: "Share anonymous usage statistics?",
    body: "Once a day VicBot would send counts only: its version, OS and CPU type, how many devices are paired, which built-in agents and models ran, and how many runs and tasks passed or failed. No messages, prompts, titles, file paths, device names or keys. The server keeps the country and drops your IP address.\n\nRun `vic telemetry preview` to see the exact report. You can change your mind with `vic telemetry on|off`.",
    options: [
      { id: "share", label: "Share" },
      { id: "no", label: "Don't share" },
    ],
    allowText: false,
  });
}

async function toggleHarness(id: string, disabled: boolean, actor: Actor) {
  if (!validHarnessId(id)) throw new Error("invalid harness id");
  const state = setDisabled(id, disabled);
  db().ledger({ taskId: null, runId: null, action: disabled ? "harness.disable" : "harness.enable", initiator: "person", device: actor.device, detail: { id } });
  const r = await refreshHarnesses("person", actor.device);
  const view = harnessView();
  return { id, disabled: state.disabled, added: r.added, removed: r.removed, pending: r.pending.map((p) => p.id), harness: view, harnesses: view, mapping: harnessMapping() };
}

function harnessSettingsView(): HarnessSettings {
  try {
    return harnessSettings();
  } catch (err) {
    throw new HttpError(500, `could not read harness settings: ${(err as Error).message}`);
  }
}

function harnessMapping() {
  return Object.fromEntries(ROUTES.flatMap((r) => EFFORTS.map((e) => [`${r}/${e}`, selectHarness({ route: r, effort: e, role: "worker" })?.manifest.id ?? null])));
}

function meta(actor: Actor) {
  const view = harnessView();
  const wechatInstalled = wechatPluginInstalled();
  return {
    version: VERSION,
    you: actor,
    harness: view,
    // Cached shells and older CLIs read this key; both carry the same array while the rename ages.
    harnesses: view,
    mapping: harnessMapping(),
    bounds: BOUNDS,
    limits: { handoffHops: LIMITS.handoffHops, renewals: LIMITS.renewals, planChildren: LIMITS.planChildren, concurrency: LIMITS.concurrency },
    threshold: ROUTE_THRESHOLD,
    capabilities: {
      attachments: {
        enabled: true,
        maxFiles: ATTACHMENTS.maxFilesPerMessage,
        maxPerTask: ATTACHMENTS.maxFilesPerTask,
        maxFileBytes: ATTACHMENTS.maxFileBytes,
        accepted: [".pdf", ".md", ".markdown", ".txt", ".csv", ".json", ".zip"],
      },
      conversationReads: actor.scope !== 'notify',
      usage: true,
      decisions: true,
      models: true,
      search: true,
      snapshots: { enabled: SNAPSHOT.enabled },
      library: true,
      papers: true,
      market: true,
      integrations: true,
      watches: true,
      sources: true,
      citations: true,
      browser: (() => {
        const view = browserView();
        return { enabled: view.enabled, engine: view.engine, maxSessions: view.maxSessions, sessions: view.sessions.length };
      })(),
      transcription: (() => {
        const cfg = transcriptionConfig();
        return { enabled: !!cfg, maxBytes: cfg?.maxBytes ?? TRANSCRIPTION.defaultBytes, model: cfg?.model ?? null };
      })(),
    },
    // Installed services retain their individual settings and legacy deep links.
    plugins: {
      wechat: wechatInstalled,
      alarms: alarmsInstalled(),
      mail: mailboxInstalled(),
      libraryImport: libraryImportInstalled(),
      telegram: telegramInstalled(),
      feishu: feishuInstalled(),
      x: xInstalled(),
      xhs: xhsPluginView().installed,
    },
    telegram: telegramReady(),
    wechat: wechatInstalled && wechatConfigured(),
    wecomKf: wechatInstalled && wecomKfConfigured(),
    market: (() => {
      const installs = db().marketInstalls();
      return { installed: installs.length, enabled: installs.filter((i) => i.enabled).length };
    })(),
  };
}

function taskDetail(id: string) {
  const store = db();
  const task = store.task(id);
  if (!task) throw new HttpError(404, "no such task");
  const runs = store.runs(id);
  const cards = store.cards({ taskId: id });
  return {
    task,
    runs,
    /** Spend by runs still in flight; `task.used` and `task.cost` cover ended runs only. */
    live: liveUsage(runs),
    events: store.events(id),
    reviewedRequirements: reviewedRequirements(task),
    checks: store.checks(id),
    notes: store.notes(id),
    cards,
    sessions: store.sessions(id),
    children: store.children(id),
    parent: task.parentId ? store.task(task.parentId) : null,
    ledger: store.ledgerRows(id, 100),
    /** Machine-readable pause state plus the two no-model actions a client can offer. */
    pause: task.pause
      ? {
          ...task.pause,
          canResumeNow: canAutoResumePaused(task),
          retryCard: cards.find((card) => card.status === "open" && (card.kind === "blocked" || card.kind === "budget")) ?? null,
        }
      : null,
    spend: {
      dailyCap: dailyCapSnapshot(),
      rootReserved: reservedBudget(task.rootId),
    },
  };
}

/**
 * Applies one event. For an ordinary `say`, the idempotency lookup, the message/note/task rows and
 * the saved response are one SQLite transaction: a crash before commit leaves no message to
 * duplicate on retry, and a crash after it replays the stored response. Bus notifications and
 * worker wakeups raised by that write are released only after the commit. An interrupt is excluded
 * because it can stop a live run, which a transaction cannot undo.
 */
/** The options one `say` carries. Shared by the synchronous handler and its semantic preflight. */
export function sayOptions(b: Record<string, unknown>, actor: Actor): IntakeOptions {
  if(b.project!==undefined)throw new HttpError(400,'Choose a project when starting a Talk.');
  const id = typeof b.id === "string" && b.id ? `${actor.device}:${b.id.slice(0, 80)}` : null;
  const c = typeof b.conversationId==='string' ? destination(b.conversationId,actor) : null;
  if(!c && actor.scope!=='full' && [b.taskId,b.context].some(id=>typeof id==='string' && db().task(id)?.meta.projectBound==='1'))
    throw new HttpError(403,'full scope required for a project Talk');
  const readingAllowed = (taskId: string | undefined) => {
    const task = taskId ? db().task(taskId) : null;
    return !task || canWriteReading(task, actor);
  };
  if (!readingAllowed(typeof b.taskId === 'string' ? b.taskId : undefined) ||
      (!c && !readingAllowed(typeof b.context === 'string' ? b.context : undefined)))
    throw new HttpError(403, 'reading belongs to another device or channel');
  if (c && (!id || b.taskId || b.context || b.fresh || b.interrupt || b.cwd || (c.cwd && actor.scope!=='full'))) throw new HttpError(400,'use conversationId and id without routing overrides');
  if (c?.executionId) {
    const task = db().task(c.executionId);
    if (task?.meta.articleReading === '1') {
      // Local host and paired app devices continuing a host-owned reading work seamlessly;
      // external channels and distinct non-local paired devices require a redeemed handoff.
      if (!canWriteReading(task, actor) && !readingHandoffAllowsConversation(c.id, actor.device))
        throw new HttpError(403, 'reading belongs to another device or channel');
    }
  }
  if (c && b.quote && db().threadRow(Number((b.quote as {rowId:number}).rowId))?.conversationId!==c.id) throw new HttpError(403,'quote outside conversation');
  if(b.web!==undefined && (typeof b.web!=='boolean' || !c || c.kind!=='standalone' || b.browser || b.mode==='unattended' || b.share || b.read || typeof b.text!=='string' || b.text.trimStart().startsWith('/')))throw new HttpError(400,'Choose public search on an ordinary Talk message');
  if(b.connections!==undefined && (b.connections!==true || actor.scope!=='full' || !c || c.kind!=='standalone' || b.browser || b.mode==='unattended' || b.share || b.read || typeof b.text!=='string' || b.text.trimStart().startsWith('/')))throw new HttpError(400,'Choose connections on an ordinary Talk message');
  if(b.web===false && c?.executionId && db().task(c.executionId)?.meta.articleReading)throw new HttpError(409,'An active article reader requires a separate offline Talk');
  const quote=quoteOf(b.quote);
  if (quote?.revision && (!c || b.type!=='say' || typeof b.text!=='string' || b.text.trimStart().startsWith('/'))) throw new HttpError(400,'revision requires a conversation message');
  if (quote?.revision) {
    resolveQuote(quote);
    const task=c?.executionId && db().task(c.executionId);
    const standalone=c?.kind==='standalone' && !c.executionId && !c.cwd && !c.project && actor.scope==='full' && !db().threadRow(quote.rowId)?.taskId;
    if ((!standalone && (!task || task.role!=='chat' || task.parentId || task.trust!=='read' || task.meta.articleReading)) || b.browser || b.route || b.effort || b.mode || b.snapshot!==undefined)
      throw new HttpError(409,'revision requires a read-only Talk');
  }
  return {
    parallel: "client",
    taskId: typeof b.taskId === "string" && b.taskId ? b.taskId : undefined,
    context: typeof b.context === "string" && b.context ? b.context : undefined,
    fresh: b.fresh === true,
    quote,
    route: opt<Route>(b.route, ROUTES, "route"),
    effort: opt<Effort>(b.effort, EFFORTS, "effort"),
    cwd: typeof b.cwd === "string" && b.cwd.trim() ? b.cwd.trim() : undefined,
    mode: b.mode === "unattended" ? "unattended" : "interactive",
    interrupt: b.interrupt === true,
    attachments: attachmentIdsOf(b.attachments),
    // The client's own id for this message. It is the trace identity and the dedupe key: the HTTP
    // idempotency id when the client sends one, otherwise a value the client minted for the message.
    clientMsgId: typeof b.clientMsgId === "string" && b.clientMsgId ? b.clientMsgId : id ?? undefined,
    browser: b.browser === true,
    browserMode: b.browserMode === "headful" ? "headful" : b.browserMode === "headless" ? "headless" : undefined,
    snapshot: typeof b.snapshot === "boolean" ? b.snapshot : undefined,
    model: explicitModel(b.model),
    ...(b.connections===true?{connections:true}:{}),
    ...(typeof b.web==='boolean'?{web:b.web}:{}),
    ...(c ? {conversationId:c.id,context:c.executionId??undefined,fresh:!c.executionId,cwd:c.cwd??undefined} : {}),
  };
}

/** One in-flight decision per delivery identity. The second request waits for the first result. */
const semanticInflight = new Map<string, { digest: string; work: Promise<unknown> }>();

/**
 * Plan and commit one turn. A durable HTTP message can retry this read-only phase.
 * Explicit commands and existing deliveries bypass planning.
 */
export async function applyEventWithSemantics(b: Record<string, unknown>, actor: Actor, signal?: AbortSignal): Promise<unknown> {
  if (b.type !== "say" || actor.scope === "notify" || typeof b.text !== "string" || !b.text.trim()) {
    return applyEvent(b, actor);
  }
  // `/new <text>` is an explicit new conversation, not a reason to skip the semantic decision.
  const newBody = newCommandBody(b.text);
  const request = newBody ? { ...b, text: newBody, fresh: true, taskId: undefined, context: undefined } : b;
  if (!newBody && /^\s*\//.test(b.text)) {
    // A confirmation command is exact: `/confirm <token>` or the bare usage form. A lookalike such
    // as `/confirm-bogus` is an unknown command, not a natural-language message.
    if (/^\s*\/confirm/i.test(b.text) && confirmationTokenOf(b.text) === null) {
      throw new HttpError(400, "unknown command");
    }
    // Explicit commands keep their protocol path; an unknown slash command is not natural language
    // and must not fall through to the old continuity/triage rules.
    if (!/^\s*\/(?:read|paper|status|help|id|source|askbot|idea|library|save|start|reset|unbind|disconnect|ping|confirm)\b/i.test(b.text)) {
      throw new HttpError(400, "unknown command");
    }
    return applyEvent(request, actor);
  }
  const text = String(request.text);
  const options = sayOptions(request, actor);
  const id = typeof b.id === "string" && b.id ? `${actor.device}:${b.id.slice(0, 80)}` : null;
  const digest = messageDigest(text, options);
  // One logical message keeps one decision across delivery ids: a retry under a fresh HTTP id but
  // the same clientMsgId is replayed, and different content is a conflict before any model spend.
  const client = options.clientMsgId?.trim() || null;
  if (client) {
    const prior = traceByClientMessage(client);
    if (prior) {
      if (prior.digest && prior.digest !== digest) {
        // The admitted message keeps its trace. This attempt is refused under the same request
        // reference, so the rejection is measurable without making the retry a replay.
        recordRefusedIntake(null, { requestRef: client, digest, taskId: prior.taskId, originTrace: prior.traceId, status: "conflict" });
        throw new HttpError(409, DELIVERY_CONFLICT);
      }
      if (!traceReplayAllowed(prior.taskId, actor)) {
        recordRefusedIntake(null, { requestRef: client, digest, taskId: prior.taskId, originTrace: prior.traceId, status: "rejected" });
        throw new HttpError(409, DELIVERY_CONFLICT);
      }
      return applyEvent(request, actor);
    }
  }
  if (id) {
    const seen = db().delivery(id, digest);
    if (seen.state !== "new") return applyEvent(request, actor);
  }
  // Either identity may arrive first. Both name one message: a delivery id and the client's own id
  // across a fresh delivery id. A different digest under either is a conflict before any model call.
  const keys = [id, client ? `${actor.device}\u0000${client}` : null].filter((key): key is string => !!key);
  for (const key of keys) {
    const running = semanticInflight.get(key);
    if (running) {
      if (running.digest !== digest) throw new HttpError(409, DELIVERY_CONFLICT);
      return running.work;
    }
  }
  if (options.connections && !eligibleHostPlanC(text, options, actor)) throw new HttpError(409,'Connected services require a direct Talk message. Start a new Talk without files, quotes or routing options.');
  if (options.quote?.revision) {
    if (signal?.aborted || signal && !stillAuthorized(actor)) throw new HttpError(409,'revision cancelled');
    return applyEvent(request,actor);
  }
  // True Host Plan C (v10 §4): ordinary Talk messages skip serial `talk.understand`
  // JSON classification completely. Stage 2 runs fast local deterministic prep (<20ms, 0 LLM),
  // persists the message, and dispatches directly to Pi SDK Host.
  if (eligibleHostPlanC(text, options, actor)) {
    const planCWork = (async (): Promise<unknown> => {
      const releaseForeground = enterForeground();
      try {
        const { clues, allowRecall } = prepareHostPlanCStage2(text, options, actor, digest, signal);
        if (typeof request.conversationId === 'string') {
          const now = destination(request.conversationId, actor);
          if ((options.context ?? null) !== now.executionId) throw new HttpError(409, 'conversation changed during planning');
        }
        if (signal && (signal.aborted || !stillAuthorized(actor))) throw new HttpError(409, 'request cancelled or permission changed');
        return applyEvent(request, actor, undefined, { hostPlanC: true, planCAllowRecall: allowRecall, ...(clues ? { planCClues: clues } : {}) });
      } finally {
        releaseForeground();
      }
    })();
    if (!keys.length) return planCWork;
    for (const key of keys) semanticInflight.set(key, { digest, work: planCWork });
    try {
      return await planCWork;
    } finally {
      for (const key of keys) if (semanticInflight.get(key)?.work === planCWork) semanticInflight.delete(key);
    }
  }
  const work = (async (): Promise<unknown> => {
    const releaseForeground = enterForeground();
    let prepared: SemanticPlan;
    try {
      try {
        prepared = await planMessage(text, { ...options, signal }, actor);
      } catch (error) {
        // The queue translates this pre-commit error into a recoverable receipt.
        if (error instanceof SemanticIntakeError) throw new HttpError(503, error.message,
          error.reason === "timeout" ? "intake_timeout" : "intake_unavailable", error.reason);
        throw error;
      }
      try {
        if (typeof request.conversationId==='string') {
          const now=destination(request.conversationId,actor);
          if((options.context??null)!==now.executionId) throw new HttpError(409,'conversation changed during planning');
        }
        if (signal && (signal.aborted || !stillAuthorized(actor))) throw new HttpError(409,'request cancelled or permission changed');
        const result = applyEvent(request, actor, prepared);
        // The token becomes confirmable only after the answer row and delivery record are durable.
        // Registration is an in-process cache update, never part of the message's write transaction.
        try {
          registerDeliveredHostAction(prepared, result as IntakeResult, options, actor);
          activateDeliveredRemoval(prepared, (result as IntakeResult).answer, options, actor);
        } catch {
          // A delivered answer stays delivered; at worst its preview is not confirmable.
        }
        // A replayed delivery never uses the envelope; a promoted one no longer has the marker.
        abandonIntakeTask(prepared.ownerTaskId);
        return result;
      } catch (error) {
        // The decision envelope never became a conversation, and the message was refused before any
        // task of its own existed. Drop it so a retry starts from a clean record.
        abandonIntakeTask(prepared.ownerTaskId);
        throw error;
      }
    } finally {
      releaseForeground();
    }
  })();
  if (!keys.length) return work;
  for (const key of keys) semanticInflight.set(key, { digest, work });
  try {
    return await work;
  } finally {
    for (const key of keys) if (semanticInflight.get(key)?.work === work) semanticInflight.delete(key);
  }
}

export function applyEvent(b: Record<string, unknown>, actor: Actor, prepared?: SemanticPlan, directPlanC?: { hostPlanC: true; planCAllowRecall?: boolean; planCClues?: string }): unknown {
  const id = typeof b.id === "string" && b.id ? `${actor.device}:${b.id.slice(0, 80)}` : null;
  // A message is looked up by its delivery id *and* by what it was. Every other event type is what its
  // id says it is; a say is only the same say if the text and the options that change the work match,
  // and that digest is computed inside the case, where those options exist.
  if (['talk.create','task.create','talk.convert','talk.context.revoke','branch.pause','branch.resume','review.catchup','receipt.resolve'].includes(String(b.type))) {
    if ((b.type==='receipt.resolve' || b.knowledgeProject!==undefined || b.outputs!==undefined || b.project!==undefined || b.web!==undefined || b.cwd) && actor.scope!=='full') throw new HttpError(403,'full scope required');
    if (actor.scope==='notify') throw new HttpError(403,'read only');
    if(actor.scope!=='full' && typeof b.conversationId==='string' && db().db.query('SELECT 1 FROM conversation_project WHERE conversation_id=?').get(b.conversationId))
      throw new HttpError(403,'full scope required for a project Talk');
    if (!id || String(b.id).length>80) throw new HttpError(400,'delivery id required');
    if (b.citationSupport !== undefined && (typeof b.citationSupport !== 'boolean' || (b.type !== 'task.create' && b.type !== 'talk.convert'))) throw new HttpError(400,'Invalid citation support option');
    if (b.memoryScope !== undefined && (b.type !== 'talk.convert' || b.memoryScope !== 'conversation')) throw new HttpError(400,'Invalid conversion memory scope');
    const customized = b.choices!==undefined || b.effort!==undefined || b.strategy!==undefined || b.criteria!==undefined;
    if(customized && b.type!=='task.create' && b.type!=='talk.convert') throw new HttpError(400,'Task options require a task');
    if(b.effort==='deep' && actor.scope!=='full') throw new HttpError(403,'full scope required');
    const digest=messageDigest(JSON.stringify(b.type==='receipt.resolve' ? [b.type,b.conversationId,b.answerId,b.expectedAttempts,b.outcome,b.evidenceRef] : b.type==='talk.context.revoke' ? [b.type,b.conversationId,b.reason] : [b.type,b.conversationId,...(b.type==='talk.create' && b.home===true ? ['home'] : []),b.expectedRevision,b.goal,b.cwd,b.knowledgeProject,...(b.citationSupport === true ? [{citationSupport:true}] : []),...(b.memoryScope === undefined ? [] : [{memoryScope:b.memoryScope}]),...(b.outputs===undefined&&b.project===undefined&&b.web===undefined?[]:[b.outputs,b.project,b.web]),...(b.taskWorkspace===undefined?[]:[{taskWorkspace:b.taskWorkspace}]),...(customized?[{effort:b.effort,strategy:b.strategy,criteria:b.criteria,choices:b.choices}]:[])]));
    return deferBus(()=>deferWake(()=>deferMemoryEffects(()=>db().db.transaction(()=>{
      const seen=db().delivery(id,digest);
      if(seen.state==='conflict') throw new HttpError(409,DELIVERY_CONFLICT);
      if(seen.state==='replay') return seen.response;
      if (process.env.VICBOT_TALK_TASK_DRAIN==='1' && ['talk.create','task.create','talk.convert'].includes(String(b.type)))
        throw new HttpError(503,'new conversations and promotions paused during drain');
      const result=b.type==='receipt.resolve' ? reconcileReceipt(b,actor) : createConversation(b,actor);
      db().remember(id,result,digest);
      return result;
    }).immediate())));
  }
  if (id && b.type !== "say") {
    const prior = db().idempotent(id);
    if (prior !== undefined) return prior;
  }
  const writes = actor.scope !== "notify";
  const needWrite = () => {
    if (!writes) throw new HttpError(403, "a notify device can only answer cards");
  };
  let result: unknown;
  let recorded = false;
  switch (b.type) {
    case "say": {
      needWrite();
      const text = str(b.text, "text");
      const options: IntakeOptions = { ...sayOptions(b, actor), ...(prepared ? { semantic: prepared } : {}), ...(directPlanC ?? {}) };
      // One name, one request: the delivery id says which delivery this is, and the digest says which
      // message. A client that reused the id for different text, or for the same text with snapshot
      // turned on, meets a conflict instead of the first message's stored answer.
      const digest = messageDigest(text, options);
      // An explicit /confirm is a protocol command, not a semantic message: execute it inside the
      // same say transaction so replay/conflict handling and persisted delivery are identical.
      // Protocol-only messages bypass semantic planning and use the current execution.
      const execute = () => {
        const addressed = !prepared && options.conversationId && options.context
          ? {...options,taskId:options.context,context:undefined} : options;
        return confirmationTokenOf(text) !== null ? confirmationIntake(text, addressed, actor) : intake(text, addressed, actor);
      };
      if (id) {
        // A delivery id is a name for one message. Reused for different words or for an option that changes
        // the work, it is a conflict — not a replay, and not a new task under a new client id, which is what
        // falling through to `intake` used to do before `remember` replaced the first message's record.
        const seen = db().delivery(id, digest);
        if (seen.state === "replay") return seen.response;
        if (seen.state === "conflict") {
          recordRefusedIntake(null, { requestRef: options.clientMsgId ?? null, digest, status: "conflict" });
          throw new HttpError(409, DELIVERY_CONFLICT);
        }
      }
      if (id && b.interrupt !== true) {
        result = deferBus(() =>
          deferWake(() =>
            deferMemoryEffects(() =>
              db().tx(() => {
                const store = db();
                // Re-read inside the write transaction: two requests with the same id can both pass
                // the cheap lookup above before either reaches this point.
                // Re-read inside the write transaction: two requests with the same id can both pass the
                // lookup above before either reaches this point, and one of them is a different message.
                const seen = store.delivery(id, digest);
                if (seen.state === "replay") return seen.response;
                if (seen.state === "conflict") throw new HttpError(409, DELIVERY_CONFLICT);
                if (options.conversationId && prepared?.targetTaskId) checkConversationTarget(options, actor, prepared.targetTaskId);
                const out = execute();
                // A refused identity is not a stored outcome: remembering it would make the conflict
                // permanent for a delivery id that was never executed.
                if (typeof b.conversationId === 'string' && !out.conflict && !out.replayed) {
                  attachTurn(b.conversationId, out, actor);
                  // A typed URL can start a reading through the capability path, bypassing the
                  // share adapter. Bind it in this transaction so its own retries pass sayOptions.
                  const task = out.row?.taskId ? store.task(out.row.taskId) : null;
                  if (task?.meta.articleReading === '1' && task.meta.actorDevice === actor.device &&
                      !task.meta.readingOwner && !task.meta.readingChannel && !task.meta.readingConversationId) {
                    const updated = store.patchTask(task.id, { meta: { ...task.meta, readingOwner: actor.device,
                      readingConversationId: actor.device, readingChannel: 'app' } });
                    if (!updated) throw new HttpError(409, 'reading disappeared during intake');
                    if (out.task?.id === updated.id) out.task = updated;
                  }
                }
                if (!out.conflict) store.remember(id, out, digest);
                return out;
              }),
            ),
          ),
        );
        recorded = true;
      } else {
        result = execute();
      }
      break;
    }
    case "reframe":
      needWrite();
      result = reframe(Number(b.rowId), str(b.to, "to"), actor);
      break;
    case "route":
      needWrite();
      result = assignRoute(str(b.taskId, "taskId"), opt<Route>(b.route, ROUTES, "route") ?? (str(b.route, "route") as Route), actor);
      break;
    case "cancel":
      needWrite();
      result = cancel(str(b.taskId, "taskId"), actor);
      break;
    case "terminate":
      needWrite();
      result = terminate(str(b.taskId, "taskId"), actor);
      break;
    case "withdraw":
      needWrite();
      result = withdraw(str(b.noteId, "noteId"), actor);
      break;
    case "contract":
      needWrite();
      result = editContract(str(b.taskId, "taskId"), b.contract, actor);
      break;
    case "trust":
      needWrite();
      result = grantTrust(str(b.taskId, "taskId"), opt<Trust>(b.trust, TRUSTS, "trust") ?? "read", actor);
      break;
    case "snapshot": {
      needWrite();
      if (typeof b.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
      result = setSnapshot(str(b.taskId, "taskId"), b.enabled, actor);
      break;
    }
    case "answer": {
      const cardId = str(b.cardId, "cardId");
      if (db().card(cardId)?.data?.browserHandoff) throw new HttpError(400, "resume this handoff through the browser action");
      result = answerCard(cardId, typeof b.option === "string" && b.option ? b.option : null, typeof b.text === "string" ? b.text : null, actor);
      break;
    }
    case "decision-add":
      needWrite();
      result = addDecision({ title: str(b.title, "title"), detail: typeof b.detail === "string" ? b.detail : "", options: decisionOptions(b.options) }, actor);
      break;
    case "decision-important":
      needWrite();
      result = setDecisionImportant(str(b.key, "key"), b.important === true, actor);
      break;
    case "decision-move":
      needWrite();
      result = moveDecision(str(b.key, "key"), opt<"up" | "down">(b.dir, ["up", "down"], "direction") ?? (str(b.dir, "direction") as "up" | "down"), actor);
      break;
    case "decision-decide":
      needWrite();
      result = decideManual(str(b.key, "key"), str(b.decision, "decision"), actor);
      break;
    case "decision-dismiss":
      needWrite();
      result = dismissManual(str(b.key, "key"), actor);
      break;
    case "preview": {
      const text = str(b.text, "text");
      const q = quoteOf(b.quote);
      const quote = q ? resolveQuote(q) : null;
      const decided = decide(text);
      const pinnedRoute = opt<Route>(b.route, ROUTES, "route");
      const pinnedEffort = opt<Effort>(b.effort, EFFORTS, "effort");
      const context = typeof b.context === "string" && b.context ? b.context : null;
      const quoted = quote?.taskId ? conversationOf(quote.taskId) : null;
      const isIdeaCmd = /^\s*\/idea\s+\S/i.test(text);
      const isSlash = /^\s*\/(?:status|save|library|idea)\b/i.test(text) || /^\s*status\s*$/i.test(text);
      const triage = !pinnedRoute && !pinnedEffort && decided.triage && !quoted && !context && !isSlash;
      const route = triage ? "explore" : (pinnedRoute ?? decided.route ?? quoted?.route ?? "explore");
      const effort = triage ? "quick" : (pinnedEffort ?? (quoted && !decided.designated ? quoted.effort : decided.effort));
      const web = !triage && (decided.web || (!pinnedRoute && !decided.designated && !!quoted?.web));
      const harness = route
        ? selectHarness({ route, effort, role: "worker", designated: decided.designated, web })?.manifest.id ?? null
        : null;
      const goal = withQuote(decided.text.trim() || text, quote);
      const attachments = attachmentIdsOf(b.attachments);
      const analysis = analyzeFrame({
        text,
        quoteTask: quote?.taskId ?? null,
        context,
        fresh: b.fresh === true,
        configured: !!(pinnedRoute || pinnedEffort),
        preview: true,
      });
      result = {
        ...decided,
        route,
        effort,
        web,
        idea: isIdeaCmd,
        triage,
        harness,
        frame: analysis.decision,
        related: analysis.related.map((item) => ({
          id: item.task.id,
          title: conversationName(item.task),
          status: item.task.status,
          touched: item.touched,
          score: Math.round(item.score * 100) / 100,
          reason: item.reason,
          hint: "hint" in item ? item.hint : undefined,
        })),
        packs: previewPacks(goal),
        attachments: attachments ? previewAttachments(attachments, actor) : null,
      };
      break;
    }
    case "profile":
      if (actor.scope !== "full") throw new HttpError(403, "needs a full-scope device");
      result = { text: setInstructions(typeof b.text === "string" ? b.text : "") };
      break;
    case "keeper":
      if (actor.scope !== "full") throw new HttpError(403, "needs a full-scope device");
      result = runKeeper();
      break;
    default:
      throw new Error(`unknown event type ${String(b.type)}`);
  }
  if (id && !recorded && !(result as { conflict?: string } | null)?.conflict) db().remember(id, result);
  // A client message id reused for different content is refused, not executed: the first message's task,
  // spans and answer stay its own. 409 rather than 200, because nothing was accepted.
  if ((result as { conflict?: string } | null)?.conflict) throw new HttpError(409, String((result as { conflict: string }).conflict));
  return result;
}

/** The composer preview: semantic routing and packs, but no message, execution or memory. */
async function previewEvent(b: Record<string, unknown>, actor: Actor): Promise<unknown> {
  if (actor.scope === "notify") throw new HttpError(403, "a notify device can only answer cards");
  const text = str(b.text, "text");
  const opts = sayOptions(b, actor);
  const quote = opts.quote ? resolveQuote(opts.quote) : null;
  const attachments = opts.attachments?.length ? previewAttachments(opts.attachments, actor) : null;
  const body = newCommandBody(text);
  const preview = await previewMessageSemantic(body ?? text, body ? { ...opts, context: undefined, taskId: undefined, fresh: true } : opts, actor);
  if (!preview) throw new HttpError(503, "Semantic preview unavailable. Retry the preview.");
  const { plan } = preview;
  const designated = /^\s*@([a-z0-9][a-z0-9-]{0,31})\b/i.exec(body ?? text)?.[1]?.toLowerCase() ?? null;
  const web = opts.web!==false && (plan.execution.web || !!(quote?.taskId && conversationOf(quote.taskId)?.web));
  const harness = selectHarness({ route: plan.execution.route, effort: plan.execution.effort, role: "worker", designated, web })?.manifest.id ?? null;
  const packs = preview.packs.flatMap((selection) => {
    const install = db().marketInstall(selection.id);
    if (!install) return [];
    return [{
      id: selection.id,
      name: install.pack.name,
      version: install.pack.version,
      skills: selection.skills.map((id) => install.pack.skills.find((skill) => skill.id === id)?.name).filter((name): name is string => !!name),
    }];
  });
  const frame = plan.action === "followup" && plan.targetTaskId
    ? { decision: "continue", taskId: plan.targetTaskId, reason: "followup", confidence: 1, alt: null, noteId: null }
    : { decision: "new", taskId: plan.answerTaskId ?? "", reason: "new", confidence: 1, alt: null, noteId: null };
  return {
    text, designated, attachments,
    idea: /^\s*\/idea\s+\S/i.test(text),
    confidence: plan.understanding.intents[0]?.confidence ?? 0,
    reason: plan.reason,
    shape: plan.execution.shape,
    related: preview.relatedIds.flatMap(id => {
      const task = db().task(id);
      return task ? [{ id: task.id, title: conversationName(task), status: task.status, touched: task.updatedAt, score: 1, reason: "similar" }] : [];
    }),
    route: plan.execution.route,
    effort: plan.execution.effort,
    web,
    triage: false,
    harness,
    frame,
    packs,
    semantic: {
      action: plan.action,
      relation: plan.understanding.relation,
      language: plan.language,
      capabilityIds: plan.capabilityIds,
    },
  };
}

async function processSavedSay(b: Record<string,unknown>, actor: Actor, signal: AbortSignal, target: string|null) {
  const current = destination(String(b.conversationId),actor);
  if (target ? current.executionId !== target : current.kind !== 'standalone') throw new HttpError(409,'conversation changed');
  return applyEventWithSemantics(b,actor,signal);
}

export function savedSay(b: Record<string,unknown>, actor: Actor) {
  if (actor.scope==='notify' || typeof b.id!=='string' || !b.id.trim() || b.id.length>80) throw new HttpError(400,'invalid message identity');
  const id = `${actor.device}:${b.id}`;
  if (b.type==='say.status') {
    const result = messageStatus(id,actor,b.action,b.attempt,processSavedSay,c=>destination(c,actor));
    if (!result) throw new HttpError(404,'unknown message');
    return result;
  }
  const options = sayOptions(b,actor);
  const client = options.clientMsgId!.trim();
  if (!client || client.length>160 || !options.conversationId) throw new HttpError(400,'invalid message target');
  const text = str(b.text,'text');
  const digest = messageDigest(text,options);
  if (db().delivery(id,digest).state!=='new' || traceByClientMessage(client)) return applyEventWithSemantics(b,actor);
  const result=acceptMessage({id,client,digest,actor,conversation:options.conversationId,target:options.context??null,body:b},
    ()=>{preflightIncoming(options,actor); if(options.quote) resolveQuote(options.quote);},processSavedSay);
  if (!result) throw new HttpError(409,DELIVERY_CONFLICT);
  return result;
}

/** The one write endpoint. An idempotency id makes retries from flaky networks safe. */
async function postEvent(req: Request, actor: Actor): Promise<unknown> {
  const b = await body(req);
  // A mobile or desktop share-sheet item is an explicit bookmark choice. It goes through the same
  // message intake as WeCom and Telegram instead of becoming a new task. Older clients that only
  // minted a `share-…` id are recognised too, so an upgraded daemon does not change their meaning.
  const explicitShare = b.type === "say" && actor.scope !== "notify" &&
    (b.share === true || b.source === "share" || (typeof b.id === "string" && b.id.startsWith("share-")));
  const durableSay=b.type==='say' && !explicitShare && typeof b.conversationId==='string' && typeof b.text==='string' && !!b.text.trim() && !b.text.trimStart().startsWith('/');
  if (!durableSay && b.type!=='say.status' && typeof b.id==='string') {
    const key=`${actor.device}:${b.id.slice(0,80)}`;
    if (reservedMessage(key,b.type==='say' && typeof b.clientMsgId==='string' ? b.clientMsgId.trim() : key)) throw new HttpError(409,DELIVERY_CONFLICT);
  }
  const attachments = Array.isArray(b.attachments) ? b.attachments.length : 0;
  if (explicitShare && typeof b.text === "string" && b.text.trim() && !attachments) {
    const pinned=typeof b.conversationId==='string'?destination(b.conversationId,actor):null;
    if(pinned && (!b.id || b.taskId || b.context || b.fresh || pinned.kind==='branch')) throw new HttpError(400,'invalid share destination');
    const taskId = typeof b.taskId === "string" && b.taskId ? b.taskId : undefined;
    const context = typeof b.context === "string" && b.context ? b.context : undefined;
    const deliveryId = typeof b.id === "string" && b.id ? `${actor.device}:${b.id.slice(0, 80)}` : null;
    // A share has its own replay key. A client that retries an item first sent before this intake
    // existed still finds its old `applyEvent` response untouched; the new key files it once.
    const shareKey = deliveryId ? `share:${deliveryId}` : null;
    const digest = messageDigest(b.text, { conversationId:pinned?.id, taskId, context, fresh: b.fresh === true, source: "share", ...(pinned&&b.read===true?{route:'read'}:{}) });
    if (pinned && process.env.VICBOT_TALK_TASK_DRAIN==='1' && (!shareKey || db().delivery(shareKey,digest).state==='new'))
      throw new HttpError(503,'new conversation shares paused during drain');
    if (shareKey && db().delivery(shareKey, digest).state === "conflict") throw new HttpError(409, DELIVERY_CONFLICT);
    const outcome = await handleIncomingMessage(
      {
        channel: "app",
        conversationId: actor.device,
        messageId: deliveryId,
        sender: actor.device,
        text: b.text,
        source: "app-share",
      },
      {
        actor,
        pinnedConversationId:pinned?.id,
        conversation: pinned?.executionId ?? taskId ?? context ?? null,
        read: { article: !!pinned && b.read===true, xhs: false },
        language: /[\u3400-\u9fff]/u.test(b.text) ? "zh" : "en",
        deliveryId: shareKey,
        digest,
      },
    );
    if (outcome.handled) {
      if(pinned && !outcome.duplicate) db().tx(()=>attachTurn(pinned.id,{row:outcome.row??undefined,answer:outcome.answer??undefined},actor));
      return outcome;
    }
  }
  if (b.type === "preview") return previewEvent(b, actor);
  if (b.type==='say.status') return savedSay(b,actor);
  if (durableSay) {
    const accepted = await savedSay(b,actor);
    if (b.ack === true || !accepted || typeof accepted!=='object' || !('receipt' in accepted)) return accepted;
    // Legacy clients require the actual row. Disconnecting never aborts the durable work.
    while (!req.signal.aborted) {
      const result = await savedSay({type:'say.status',id:b.id},actor) as {receipt?:{state:string;reason?:string}};
      if (!result.receipt) return result;
      if (result.receipt.state==='failed' && result.receipt.reason==='revalidate') throw new HttpError(400,'message saved, target or input changed');
      if (result.receipt.state==='failed' || result.receipt.state==='cancelled') throw new HttpError(503,'message saved, processing interrupted');
      await Bun.sleep(250);
    }
    return accepted;
  }
  return applyEventWithSemantics(b, actor);
}

/** SSE. A cursor replays the thread rows the client missed, then the live bus follows. */
function stream(req: Request, server: Server<unknown>): Response {
  const actor = guard(req, server);
  if (actor instanceof Response) return actor;
  const changed = workspaceChanged(req, actor);
  if (changed) return withCors(req, changed);
  const cursor = Number(new URL(req.url).searchParams.get("cursor") ?? 0) || 0;
  const enc = new TextEncoder();
  let off = () => {};
  let untrack = () => {};
  let ping: Timer | undefined;
  let closed = false;
  let close = () => {};
  const out = new ReadableStream<Uint8Array>({
    start(ctl) {
      close = () => {
        if (closed) return;
        closed = true;
        off();
        clearInterval(ping);
        untrack();
        try {
          ctl.close();
        } catch {}
      };
      const send = (m: BusMessage) => {
        try {
          ctl.enqueue(enc.encode(`data: ${JSON.stringify(m)}\n\n`));
        } catch {
          close();
        }
      };
      ctl.enqueue(enc.encode(": ready\n\n"));
      // A row can be written between the replay query and bus.on(). Subscribe first and hold
      // those events, then replay from the cursor and flush only rows the replay did not cover.
      off = replayThenFollow(
        bus,
        cursor,
        function* () {
          if (cursor) for (const row of db().thread(cursor, 500)) yield { type: "thread" as const, row };
        },
        send,
      );
      ping = setInterval(() => {
        try {
          ctl.enqueue(enc.encode(": ping\n\n"));
        } catch {
          close();
        }
      }, 15000);
      untrack = trackStream(actor.device, close);
    },
    cancel() {
      close();
    },
  });
  return withCors(req, new Response(out, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } }));
}

function alarmId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, "invalid alarm id");
  return id;
}

function watchId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || !db().watch(id)) throw new HttpError(404, "no such watch");
  return id;
}

function savedSourceId(raw: string): string {
  if (!db().savedSource(raw)) throw new HttpError(404, "no such saved source");
  return raw;
}

function packId(raw: string): string {
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(raw)) throw new HttpError(404, "no such pack");
  return raw;
}

function checkNoteVersion(id: string, expected: unknown): void {
  if (expected === undefined) return;
  if (!Number.isSafeInteger(expected) || Number(expected) < 1) throw new HttpError(400, "invalid expectedVersion");
  if (longNotes().find(note => note.id === id)?.version !== expected) throw new HttpError(409, "memory changed, reload the current version");
}

export function routes(setWechatInstalled?: (installed: boolean) => void): Record<string, unknown> {
  return {
    ...pwaRoutes(),
    "/": index,
    /** For service managers and phones checking whether the daemon is up; reveals nothing private. */
    "/healthz": api(() => ({ ok: true, version: VERSION, pid: process.pid, uptimeSec: Math.round(process.uptime()), busy: busy() }), { open: true }),
    "/v1/meta": api((_req, actor) => meta(actor)),
    "/v1/workspace": api((_req, actor) => workspaceSummary(actor)),
    /** The client contract. Open because it contains only route shapes, never conversation data. */
    "/v1/openapi.json": api(() => openApiDocument(routes()), { open: true }),
    "/v1/system": api(() => systemView()),
    '/v1/connections': {
      GET: api(() => {
        const cfg=activeWecomKfConfig();
        const kf=cfg && wecomKfBinding(cfg);
        return {
          wechat:{connected:!!kf?.bound,problem:!!kf?.syncProblem,configured:wechatPluginView().customerService},
          telegram:{connected:telegramReady() || userAccountView().authorized}, x:{connected:xView().connected},
          feishu:{connected:!!feishuView().users.length},
          mail:{connected:mailAccounts().some(a=>a.connected)},
        };
      },{scope:'full'}),
    },
    '/v1/connections/references': {
      GET: api(() => referenceConnections(), {scope:'full'}),
      POST: api(async (req,actor) => {
        const {id,connected,token}=await body(req);
        if((id!=='zotero' && id!=='endnote') || typeof connected!=='boolean' || typeof token!=='string' || !token) throw new HttpError(400,'Invalid reference connection');
        let result;
        try { result=setReferenceConnection(id,connected,token); }
        catch { throw new HttpError(409,'本机文献库不可用，请检查软件版本、文件位置和读取权限。'); }
        db().ledger({taskId:null,runId:null,action:'connection.reference',device:actor.device,initiator:'person',detail:{id,connected}});
        return result;
      }, {scope:'full'}),
    },
    '/v1/connections/drafts': {
      GET: api((_req,actor) => ({drafts:reviewDrafts(actor.device)}), {scope:'full'}),
      POST: api(async (req,actor) => {
        const {id,version,send}=await body(req);
        if(typeof id!=='string' || typeof version!=='number' || !Number.isSafeInteger(version) || typeof send!=='boolean') throw new HttpError(400,'Invalid review');
        const result=await reviewDraft(actor.device,id,version,send);
        db().ledger({taskId:null,runId:null,action:'connection.review',device:actor.device,initiator:'person',detail:{id,version,state:result.state}});
        return result;
      }, {scope:'full'}),
    },
    "/v1/wecom-kf/pair": {
      GET: api(() => {
        const cfg = activeWecomKfConfig();
        return cfg ? wecomKfBinding(cfg) : { enabled: false, bound: false, expiresAt: null };
      }, { scope: "full" }),
      POST: api(async () => {
        const cfg = activeWecomKfConfig();
        if (!cfg?.pairAccount) throw new HttpError(503, "请先配置 VicBot 的微信客服账号。");
        try {
          const offer = await offerWecomKfPairing(cfg);
          const QRCode = (await import("qrcode")).default;
          return { ...offer, qrDataUrl: await QRCode.toDataURL(offer.url, { width: 256, margin: 3 }) };
        } catch (error) {
          throw new HttpError(502, safeWecomError(cfg, error));
        }
      }, { scope: "full" }),
      DELETE: api(() => {
        const cfg = activeWecomKfConfig();
        if (cfg) unbindWecomKf(cfg);
        return { bound: false };
      }, { scope: "full" }),
    },
    // The event log names task ids and failure reasons; only a full-scope device may read it.
    "/v1/system/logs": api((req) => logTail(new URL(req.url).searchParams.get("limit")), { scope: "full" }),
    /**
     * Re-scan manifests and re-probe harness commands, then publish the replacement registry.
     * The probes are third-party code with inherited credentials, so this needs full scope.
     */
    "/v1/harness/reload": {
      POST: api(async (_req, actor) => {
        const found = await reloadHarnesses();
        db().ledger({ taskId: null, runId: null, action: "harness.reload", initiator: "person", device: actor.device, detail: { ids: found.map((h) => h.manifest.id) } });
        const view = harnessView();
        return { reloadedAt: Date.now(), harness: view, harnesses: view, mapping: harnessMapping() };
      }, { scope: "full" }),
    },
    "/v1/models/providers": {
      GET: api(() => piProvidersView(), { scope: "full" }),
      POST: api(async (req) => {
        const input = await body(req);
        try {
          return upsertPiProvider({
            id: str(input.id, "id"),
            name: typeof input.name === "string" ? input.name : undefined,
            baseUrl: str(input.baseUrl, "baseUrl"),
            api: typeof input.api === "string" ? input.api : undefined,
            apiKey: typeof input.apiKey === "string" ? input.apiKey : undefined,
            models: Array.isArray(input.models) ? input.models : [],
            defaultModel: typeof input.defaultModel === "string" ? input.defaultModel : undefined,
            setDefault: input.setDefault === true,
          });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Invalid provider settings");
        }
      }, { scope: "full" }),
    },
    "/v1/models/providers/import": {
      POST: api((_req, actor) => {
        if (actor.device !== "local") throw new HttpError(403, "Import local Pi config on the host computer.");
        try {
          return importFromUserPi();
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Could not import Pi config");
        }
      }, { scope: "full" }),
    },
    "/v1/models/providers/:id": {
      DELETE: api((req) => {
        try {
          return deletePiProvider(req.params.id!);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Invalid provider id");
        }
      }, { scope: "full" }),
    },
    /** Provider/model choices per bot and per model profile. Paired devices read; full scope writes. */
    "/v1/models/policy": {
      GET: api((_req, actor) => modelPolicyView(actor.scope === 'full')),
      POST: api(async req => {
        const change = await body(req);
        try { return modelPolicyView(true, change); }
        catch (error) {
          if (error instanceof Error && error.message === 'Stale model policy') throw new HttpError(409, error.message);
          throw new HttpError(400, 'Invalid or unsupported model policy');
        }
      }, { scope: 'full' }),
    },
    "/v1/models": {
      GET: api(() => {
        try {
          return modelSettingsView();
        } catch (err) {
          throw new HttpError(500, `could not read model settings: ${(err as Error).message}`);
        }
      }),
      PUT: api(
        async (req) => {
          const b = await body(req);
          if (b.scope !== "bot" && b.scope !== "profile" && b.scope !== "all") throw new Error("scope must be bot, profile or all");
          if (typeof b.id !== "string" || !b.id) throw new Error("missing id");
          if (!Object.hasOwn(b, "model")) throw new Error("missing model");
          if (b.model !== null && typeof b.model !== "string") throw new Error("model must be a string or null");
          try {
            setModelPreference(b.scope as ModelStateScope, b.id, b.model === null || b.model.trim() === "" ? null : b.model);
            return modelSettingsView();
          } catch (err) {
            if (err instanceof ModelStateError) throw new HttpError(500, `could not update model settings: ${err.message}`);
            throw err;
          }
        },
        { scope: "full" },
      ),
    },
    "/v1/harness/settings": {
      GET: api(() => harnessSettingsView()),
      PUT: api(
        async (req) => {
          const b = await body(req);
          const route = opt<Route>(b.route, ROUTES, "route");
          if (!route) throw new Error("missing route");
          const effort = opt<Effort>(b.effort, EFFORTS, "effort");
          if (!effort) throw new Error("missing effort");
          if (!Object.hasOwn(b, "id")) throw new Error("missing id");
          const id = b.id === null ? null : str(b.id, "id");
          if (id !== null && !validHarnessId(id)) throw new Error("invalid harness id");
          try {
            const state = setHarnessPreference(route, effort, id);
            return harnessSettings(state);
          } catch (err) {
            throw new HttpError(500, `could not update harness settings: ${(err as Error).message}`);
          }
        },
        { scope: "full" },
      ),
    },
    "/v1/harness/roles": {
      GET: api(() => harnessSettingsView()),
      PUT: api(
        async (req) => {
          const b = await body(req);
          const role = opt<ServeRole>(b.role, ["worker", "chair", "verify", "tune"], "role");
          if (!role) throw new HttpError(400, "missing or invalid role");
          if (!Object.hasOwn(b, "id")) throw new Error("missing id");
          const id = b.id === null ? null : str(b.id, "id");
          if (id !== null && !validHarnessId(id)) throw new Error("invalid harness id");
          try {
            const state = setHarnessRolePreference(role, id);
            return harnessSettings(state);
          } catch (err) {
            throw new HttpError(500, `could not update harness role settings: ${(err as Error).message}`);
          }
        },
        { scope: "full" },
      ),
    },
    /**
     * Stop or start loading one harness by id, built-ins included, and hot-reload. Enabling a user
     * plugin whose current form was never allowed opens a card instead of loading it.
     */
    "/v1/harness/:id/disable": {
      POST: api((req, actor) => toggleHarness(req.params.id!, true, actor), { scope: "full" }),
    },
    "/v1/harness/:id/enable": {
      POST: api((req, actor) => toggleHarness(req.params.id!, false, actor), { scope: "full" }),
    },
    /** Feedback from the page to the maintainer's mailbox; see src/feedback.ts. */
    "/v1/feedback": {
      POST: api(async (req, actor) => submitFeedback((await body(req)) as { text: unknown; contact?: unknown; page?: unknown }, actor.device)),
    },
    /** Updates from the checkout's upstream branch: the last check, a fresh check, and a fast-forward plus restart. */
    "/v1/update": api(
      () => ({
        status: lastUpdateStatus(),
        enabled: updateCheckEnabled(),
        auto: process.env.VICBOT_AUTO_UPDATE === "1",
        // What this host could install, and how far the last attempt got: the banner needs both to
        // offer a button that would actually work here.
        host: updateHostView(),
        install: installState(),
      }),
      { scope: "standard" },
    ),
    "/v1/update/check": {
      POST: api(async (req) => {
        const trigger = new URL(req.url).searchParams.get('trigger');
        const status = trigger === 'open' || trigger === 'manual'
          ? await checkPackages(Date.now(), {}, trigger === 'manual')
          : await checkForUpdate();
        if (status.behind > 0 && !trigger) offerUpdate(status);
        return { status, blocked: blockedReason(status) };
      }, { scope: "full" }),
    },
    "/v1/update/apply": {
      POST: api(() => applyUpdate(), { scope: "full" }),
    },
    /**
     * Downloading and installing the published release, one click from the banner.
     *
     * Starting and cancelling share a route because they act on one attempt: a cancel cannot edit a
     * finished install, and a start cannot join one already running.
     */
    "/v1/update/install": {
      POST: api(async (req) => {
        const b = await body(req);
        if (b.action === "cancel") return { install: cancelInstall() };
        if (b.action !== undefined && b.action !== "start") throw new HttpError(400, "action must be start or cancel");
        if (installRunning()) throw new HttpError(409, "an install is already running");
        const selected = lastUpdateStatus();
        if (b.version !== undefined && (typeof b.version !== 'string' || selected?.channel !== 'release' || selected.latest !== b.version || !selected.behind)) {
          throw new HttpError(409, 'The offered version changed. Check for updates again.');
        }
        return { install: startInstall({ status: b.version ? selected : undefined, allowUnverified: b.allowUnverified === true }) };
      }, { scope: "full" }),
    },
    /** Usage statistics: the stored answer and the exact report that would be sent next. */
    "/v1/telemetry": api(() => ({ ...telemetryStatus(), preview: buildTelemetryReport() }), { scope: "full" }),
    "/v1/telemetry/enable": {
      POST: api((_req, actor) => setTelemetryBy(true, actor), { scope: "full" }),
    },
    "/v1/telemetry/disable": {
      POST: api((_req, actor) => setTelemetryBy(false, actor), { scope: "full" }),
    },
    "/v1/stream": markRoute(stream, "paired"),
    "/v1/thread": api((req) => indexRefs(db().thread(Number(new URL(req.url).searchParams.get("after") ?? 0) || 0, 300))),
    "/v1/conversations": api((req,actor)=>deviceConversationPage(new URL(req.url).searchParams,actor)),
    "/v1/conversations/memory": {
      GET: api((req,actor)=>memoryLinks(new URL(req.url).searchParams,actor),{scope:'standard'}),
      POST: api(async(req,actor)=>{
        const input=await body(req);
        return deferBus(()=>continueHome(input,actor));
      },{scope:'standard'}),
    },
    "/v1/conversations/read": {
      POST: api(async (req, actor) => {
        const input = await body(req);
        const result = readConversationRows(input, actor);
        if (typeof input.conversationId === 'string') {
          try {
            const dest = destination(input.conversationId, actor);
            if (dest.executionId) scheduleWarmContext(dest.executionId);
          } catch { /* Stage 1 warmup is best-effort */ }
        }
        return result;
      }, { scope: 'standard' }),
    },
    "/v1/thread/page": api((req) => threadPage(new URL(req.url).searchParams)),
    /**
     * Local search over conversations and messages, plus a bounded window around one message.
     * Both are read-only and open to paired devices; nothing leaves the host.
     */
    "/v1/search": api((req) => {
      const params = new URL(req.url).searchParams;
      return searchView(params.get("q") ?? "", params.get("limit"));
    }),
    "/v1/thread/:id/context": api((req) => {
      const params = new URL(req.url).searchParams;
      return threadContext(req.params.id, params.get("before"), params.get("after"));
    }),
    "/v1/tasks": api(() => db().tasks()),
    /** Recorded spend across every conversation. Read-only and honest about missing usage. */
    "/v1/usage": api(() => usageView()),
    /**
     * The Requests view: one row per run over a chosen window, plus that window's totals. Same
     * numbers as `/v1/usage`, opened up, because a total nobody can unpack has to be taken on faith.
     */
    /**
     * The trace of one request: receipts, attempts, runs, tools and the stages between them.
     *
     * Read by the Usage page, by the acceptance scripts and by the person asking "where did this go".
     * It carries ids, kinds, timings and counters — never a prompt, an answer or a file body.
     */
    "/v1/trace/:traceId": api((req) => {
      const view = traceView(String(req.params.traceId ?? ""));
      if (!view) throw new HttpError(404, "no such trace");
      return view;
    }),
    "/v1/trace/:traceId/visible": {
      POST: api(async (req) => {
        // The client telling us a person could read the answer, with its own monotonic measurement. Only
        // the first report wins, and only for a trace that exists: a UI that retries must not move the
        // number later.
        const traceId = String(req.params.traceId ?? "");
        if (!traceById(traceId)) throw new HttpError(404, "no such trace");
        const body = await optionalBody(req);
        markVisible(traceId, { clientMs: clientMsOf(body) });
        return { ok: true, traceId };
      }, { open: true }),
    },
    "/v1/trace/:traceId/painted": {
      POST: api(async (req) => {
        const traceId = String(req.params.traceId ?? "");
        if (!traceById(traceId)) throw new HttpError(404, "no such trace");
        const body = await optionalBody(req);
        // A browser cannot observe its own compositor, so this number is an estimate unless the client
        // says otherwise. The flag is stored, not implied.
        markPainted(traceId, { clientMs: clientMsOf(body), estimate: body?.estimate !== false });
        return { ok: true, traceId };
      }, { open: true }),
    },
    "/v1/usage/requests": api((req) => {
      const params = new URL(req.url).searchParams;
      return usageRequests({
        period: params.get("period"),
        q: params.get("q"),
        harness: params.get("harness"),
        outcome: params.get("outcome"),
        limit: params.get("limit"),
        offset: params.get("offset"),
      });
    }),
    "/v1/tasks/:id": api((req) => {
      const id = req.params.id!;
      scheduleWarmContext(id);
      return taskDetail(id);
    }),
    /**
     * The captured file list for one run. Contents and hashes stay on the daemon; a missing manifest
     * is reported as missing rather than reconstructed from the run summary.
     */
    "/v1/tasks/:id/snapshots/:runId": api((req) => {
      const taskId = req.params.id!;
      if (!db().task(taskId)) throw new HttpError(404, "no such task");
      const run = db().run(req.params.runId!);
      if (!run || run.taskId !== taskId || !run.snapshot) throw new HttpError(404, "no snapshot for that run");
      let detail;
      try {
        detail = snapshotDetail(taskId, run.id);
      } catch (err) {
        if (err instanceof SnapshotError) throw new HttpError(404, err.message);
        throw err;
      }
      return { snapshot: run.snapshot, ...detail };
    }),
    /**
     * A read-only preview of what restoring one capture would change. It never writes. A working
     * task is refused because its folder is moving; an incomplete capture, a moved folder, a
     * special file or an unusable blob is a blocker in the report rather than a partial plan.
     */
    "/v1/tasks/:id/snapshots/:runId/restore": api(async (req) => {
      if (stopping()) throw new HttpError(503, "VicBot is shutting down");
      const taskId = req.params.id!;
      const task = db().task(taskId);
      if (!task) throw new HttpError(404, "no such task");
      const run = db().run(req.params.runId!);
      if (!run || run.taskId !== taskId || !run.snapshot) throw new HttpError(404, "no snapshot for that run");
      // Compare the physical folders, not just equal strings: two tasks can name the same
      // directory with different relative or symlinked paths. Nested folders are still outside
      // this check, which is why the preview is explicitly not a lock.
      const real = (path: string): string => {
        try {
          return realpathSync(path);
        } catch {
          return resolve(path);
        }
      };
      const target = real(task.cwd);
      const busy = task.status === "working" || db().activeJobs().some((id) => {
        const other = db().task(id);
        return other ? real(other.cwd) === target : false;
      });
      if (busy) throw new HttpError(409, "a task is working in this folder; preview a restore after it stops");
      try {
        return await previewRestore(task, run.id, { signal: AbortSignal.any([req.signal, shutdownSignal()]) });
      } catch (err) {
        if (err instanceof RestoreBusyError) throw new HttpError(429, err.message);
        if (err instanceof SnapshotError) {
          // A stop is not a missing snapshot. A disconnected client will not read this, but a
          // shutdown or an aborted request must not be reported as a 404 to a caller still listening.
          if (stopping()) throw new HttpError(503, "VicBot is shutting down");
          if (req.signal.aborted) throw new HttpError(503, "the restore preview was stopped");
          throw new HttpError(404, err.message);
        }
        throw err;
      }
    }),
    /** Recorded spend for one conversation, summed from its runs (including review runs). */
    "/v1/tasks/:id/usage": api((req) => {
      const task = db().task(req.params.id!);
      if (!task) throw new HttpError(404, "no such task");
      return usageView(task.rootId);
    }),
    "/v1/tasks/:id/team": api((req) => {
      if (!db().task(req.params.id!)) throw new HttpError(404, "no such task");
      return team(req.params.id!);
    }),
    /** A deterministic handoff page from the task ledger. Read-only; no model call. */
    "/v1/tasks/:id/handoff": api((req) => {
      const sheet = handoffSheet(req.params.id!);
      if (!sheet) throw new HttpError(404, "no such task");
      return sheet;
    }),
    /** Observed source URLs for the task's whole conversation. Read-only; a notify device may read it. */
    "/v1/tasks/:id/sources": api((req) => {
      if (!db().task(req.params.id!)) throw new HttpError(404, "no such task");
      return sourcesFor(req.params.id!);
    }),
    /** Claim-level citation extraction from the conversation's final answer. Read-only; this view never fetches. */
    "/v1/tasks/:id/citations": api((req) => {
      if (!db().task(req.params.id!)) throw new HttpError(404, "no such task");
      return citationsFor(req.params.id!);
    }),
    /**
     * The reviewable evidence bundle. `?format=md|bibtex|ris` returns a real file response; the
     * default is pretty-printed JSON. All formats are built from the record and never fetch or call
     * a model. A bibliography excludes truncated URLs rather than exporting a link that cannot work.
     */
    '/v1/tasks/:id/delivery-file': {
      GET: api(req => {
        const task=db().task(req.params.id!);
        const name=new URL(req.url).searchParams.get('name');
        if(!task || !name)throw new HttpError(404,'No delivered file');
        try {
          return new Response(new Uint8Array(deliveredBytes(task,name)), {headers:{
            'content-type':'application/octet-stream','content-disposition':'attachment',
            'cache-control':'no-store','x-content-type-options':'nosniff',
          }});
        } catch {throw new HttpError(409,'No verified file matches the current task and delivery receipt');}
      }, {scope:'full'}),
    },
    "/v1/tasks/:id/evidence": api((req) => {
      if (!db().task(req.params.id!)) throw new HttpError(404, "no such task");
      const bundle = evidence(req.params.id!);
      const format = new URL(req.url).searchParams.get("format") ?? "json";
      if (format === "json") {
        return new Response(JSON.stringify(bundle, null, 2), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
      }
      let file: { body: string; ext: string; type: string } | null = null;
      if (format === "md") file = { body: evidenceMarkdown(bundle), ext: "md", type: "text/markdown; charset=utf-8" };
      else if (format === "bibtex" || format === "bib") file = { body: evidenceBibTeX(bundle), ext: "bib", type: "application/x-bibtex; charset=utf-8" };
      else if (format === "ris") file = { body: evidenceRIS(bundle), ext: "ris", type: "application/x-research-info-systems; charset=utf-8" };
      else if (format === "html") file = { body: evidenceReadingCopy(bundle), ext: "html", type: "text/html; charset=utf-8" };
      if (!file) throw new HttpError(400, "format must be json, md, html, bibtex or ris");
      const name = bundle.conversation.id.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "conversation";
      return new Response(file.body, {
        headers: {
          "content-type": file.type,
          "content-disposition": `attachment; filename="vicbot-evidence-${name}.${file.ext}"`,
          "cache-control": "no-store",
          ...(file.ext === "html"
            ? {
                "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                "x-content-type-options": "nosniff",
                "referrer-policy": "no-referrer",
              }
            : {}),
        },
      });
    }),
    "/v1/cards": api(async(req,actor) => {
      const params=new URL(req.url).searchParams;
      if(params.has('disclosure')){
        if(actor.scope!=='full')throw new HttpError(403,'Full scope required');
        const {disclosurePreview}=await import('./engine/disclosure');
        return Response.json(disclosurePreview(params.get('disclosure')!,actor),{headers:{'Cache-Control':'no-store'}});
      }
      return db().cards({open:params.get('open')==='1'});
    }),
    /** The person's queue over every open card and waiting task. Readable, but only writes reorder it. */
    "/v1/decisions": api(() => decisionsView()),
    /**
     * Saved sources: a durable library separate from the ledger. Reading is open to paired devices;
     * saving, editing and removing need a standard device; checking a URL is network egress from the
     * host and needs full scope. An export is built from the saved rows and never fetches.
     */

    /**
     * The concept graph. Reading needs any paired device; naming, hiding and rebuilding need
     * standard, because a rename is a preference and a rebuild only re-derives an index.
     */
    "/v1/kg": {
      GET: api((req) => {
        const params = new URL(req.url).searchParams;
        const sortParam = params.get("sort") ?? "recent";
        const sort = sortParam === "count" || sortParam === "label" ? sortParam : "recent";
        return kgList({
          q: params.get("q") ?? undefined,
          kind: params.get("kind") ?? undefined,
          sort,
          all: params.get("all") === "1",
          limit: params.get("limit") ? Number(params.get("limit")) : undefined,
        });
      }),
    },
    "/v1/kg/rebuild": {
      POST: api(() => {
        const legacy = kgRebuild();
        // The same user action also re-derives the note index and drops answer/brief copies. Both
        // are derived; neither can restore a permission or a permanently forgotten object.
        return { ...legacy, memory: rebuildDerivedKnowledge() };
      }, { scope: "standard" }),
    },
    /**
     * The graph's own management surface. Queries carry a task context so the same grant checks used
     * by retrieval apply; merges and splits are identity decisions, not ordinary edits.
     */
    "/v1/knowledge/query": {
      GET: api((req, actor) => {
        const params = new URL(req.url).searchParams;
        const query = (params.get("q") ?? "").trim();
        if (!query) throw new HttpError(400, "q is required");
        const grant = grantForContext(params.get("taskId") || null, actor.scope);
        const result = knowledgeQuery({ query, grant, includeStarts: true, limit: Math.max(1, Math.min(Number(params.get("limit") ?? 8), 20)) });
        return { available: result.available, starts: result.starts, paths: result.paths, incomplete: result.incomplete };
      }),
    },
    "/v1/knowledge/candidates": {
      GET: api((req, actor) => knowledgeCandidates(grantForContext(new URL(req.url).searchParams.get("taskId") || null, actor.scope)), { scope: "full" }),
      POST: api(async (req, actor) => {
        const b = await body(req);
        if ((b.kind !== "node" && b.kind !== "edge") || typeof b.accept !== "boolean" || typeof b.version !== "number" || !Number.isSafeInteger(b.version)) throw new HttpError(400, "kind, version and accept are required");
        const grant = grantForContext(typeof b.taskId === "string" ? b.taskId : null, actor.scope);
        const result = reviewKnowledgeCandidate(b.kind, str(b.id, "id"), b.version, b.accept, grant, {device: actor.device, scope: "full"});
        if (!result) throw new HttpError(409, "candidate changed or no longer available");
        return result;
      }, { scope: "full" }),
    },
    "/v1/knowledge/merges": {
      GET: api((req, actor) => {
        const params = new URL(req.url).searchParams;
        const grant = grantForContext(params.get("taskId") || null, actor.scope);
        return knowledgeMerges(params.get("nodeId") || undefined)
          .filter((merge) => merge.ownerId === grant.userId && grant.scopes.includes(merge.scope));
      }),
    },
    "/v1/knowledge/merge": {
      POST: api(async (req, actor) => {
        const b = await body(req);
        return mergeKnowledgeNodes({
          sourceId: str(b.sourceId, "sourceId"),
          targetId: str(b.targetId, "targetId"),
          confirm: true,
          reason: typeof b.reason === "string" ? b.reason.slice(0, 200) : undefined,
          actor: { device: actor.device, scope: actor.scope === "full" ? "full" : "notify" },
        });
      }, { scope: "standard" }),
    },
    "/v1/knowledge/split": {
      POST: api(async (req, actor) => {
        const b = await body(req);
        return splitKnowledgeNode(str(b.mergeId, "mergeId"), { actor: { device: actor.device, scope: actor.scope === "full" ? "full" : "notify" } });
      }, { scope: "standard" }),
    },
    "/v1/knowledge/backfill": {
      POST: api(async (req) => {
        const b = await optionalBody(req);
        const limit = typeof b?.limit === "number" ? b.limit : undefined;
        const graph = backfillKnowledgeGraph(limit === undefined ? {} : { limit });
        const materials = ingestKnowledgeGraph();
        return { ...graph, materials };
      }, { scope: "standard" }),
    },
    "/v1/knowledge/source": {
      GET: api((req) => {
        const params = new URL(req.url).searchParams;
        const kind = str(params.get("kind"), "kind");
        const id = str(params.get("id"), "id");
        if (!["message", "task", "note", "source"].includes(kind)) throw new HttpError(400, "unknown source kind");
        const state = knowledgeSourceState(kind as "message" | "task" | "note" | "source", id) ?? { sourceKind: kind, sourceId: id, indexed: false };
        return { ...state, relations: knowledgeRelationQueueState(kind, id) };
      }),
    },
    /**
     * Explicit route into the optional model extractor. One source runs now; a limit-only body
     * queues a bounded backfill of already-indexed sources for the background pump. The model can
     * only write proposed candidates; this route cannot review them.
     */
    "/v1/knowledge/extract": {
      POST: api(async (req) => {
        const b = await optionalBody(req);
        const kind = typeof b?.kind === "string" ? b.kind : undefined;
        const id = typeof b?.id === "string" ? b.id : undefined;
        if (kind || id) {
          if (!kind || !id) throw new HttpError(400, "kind and id are both required for one source");
          if (!["message", "note", "source"].includes(kind)) throw new HttpError(400, "unknown source kind");
          return extractKnowledgeRelations(kind, id);
        }
        const limit = typeof b?.limit === "number" ? b.limit : undefined;
        return backfillKnowledgeRelations({
          ...(limit === undefined ? {} : { limit }),
          ...(b?.force === true ? { force: true } : {}),
        });
      }, { scope: "full" }),
    },
    "/v1/knowledge/forget": {
      POST: api(async (req) => {
        const b = await body(req);
        const kind = str(b.kind, "kind");
        if (!["message", "task", "note", "source"].includes(kind)) throw new HttpError(400, "unknown source kind");
        return { purged: forgetKnowledgeSource(kind as "message" | "task" | "note" | "source", str(b.id, "id"), { permanent: b.permanent === true }) };
      }, { scope: "standard" }),
    },
    "/v1/knowledge/alias": {
      POST: api(async (req, actor) => {
        const b = await body(req);
        return addKnowledgeAlias(str(b.nodeId, "nodeId"), {
          alias: str(b.alias, "alias"),
          actor: { device: actor.device, scope: actor.scope === "full" ? "full" : "notify" },
        });
      }, { scope: "standard" }),
    },
    "/v1/kg/proposal/:id": {
      POST: api(
        async (req) => {
          const id = str(req.params.id, "id");
          if (!/^kp_[0-9a-f]{12}$/.test(id)) throw new HttpError(400, "invalid keyword offer id");
          const b = await body(req);
          const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((v) => String(v)).filter(Boolean).slice(0, 24) : []);
          const view = answerProposal(id, {
            selected: list(b.selected),
            custom: list(b.custom),
            explicit: list(b.explicit),
            skipped: b.skipped === true,
          });
          if (!view) throw new HttpError(404, "that keyword offer does not exist");
          return view;
        },
        { scope: "standard" },
      ),
    },
    "/v1/kg/:id": {
      GET: api((req) => {
        const detail = kgDetail(str(req.params.id, "id"));
        if (!detail) throw new HttpError(404, "no such concept");
        return detail;
      }),
      POST: api(
        async (req) => {
          const b = await body(req);
          const requestedKind = String(b.kind ?? "");
          const kind = (CONCEPT_KINDS as readonly string[]).includes(requestedKind) ? (requestedKind as Parameters<typeof kgUpdate>[1]["kind"]) : undefined;
          const node = kgUpdate(str(req.params.id, "id"), {
            label: typeof b.label === "string" ? b.label : undefined,
            pinned: typeof b.pinned === "boolean" ? b.pinned : undefined,
            hidden: typeof b.hidden === "boolean" ? b.hidden : undefined,
            confirmed: typeof b.confirmed === "boolean" ? b.confirmed : undefined,
            kind,
          });
          if (!node) throw new HttpError(404, "no such concept");
          return node;
        },
        { scope: "standard" },
      ),
    },
    "/v1/library": {
      GET: api((req) => {
        const params = new URL(req.url).searchParams;
        const view = libraryView(params.get("q") ?? "", params.get("tag") ?? "");
        const language = params.get("cards");
        if (language !== "zh" && language !== "en") return view;
        const cards = Object.fromEntries(view.items.slice(0, 200).map(item => {
          const { topics, kind, summary } = libraryCard(item, language);
          return [item.id, { topics, kind, summary }];
        }));
        return { ...view, cards };
      }),
      POST: api(
        async (req, actor) => {
          const b = await body(req);
          return saveSource(
            {
              url: b.url,
              articleUrl: b.articleUrl,
              title: b.title,
              note: b.note,
              tags: b.tags,
              taskId: b.taskId,
              origin: b.origin,
              originDetail: b.originDetail,
              authors: b.authors,
              year: b.year,
              venue: b.venue,
              doi: b.doi,
              metadataSource: b.metadataSource,
              articleMetadata: b.articleMetadata,
              articlePaper: b.articlePaper,
              articleEvidence: b.articleEvidence,
              articleContentPath: b.articleContentPath,
              articleRecovery: b.articleRecovery,
              articleUnderstanding: b.articleUnderstanding,
              understandingTaskId: b.understandingTaskId,
            },
            actor,
          );
        },
        { scope: "standard" },
      ),
    },
    /**
     * One-box paper lookup. A URL resolves locally and can be saved by a standard device; a title,
     * author, keyword phrase, topic or DOI is network egress from the host and needs full scope. The handler parses
     * first so a standard device cannot turn this route into a provider search.
     */
    "/v1/library/lookup": {
      POST: api(
        async (req, actor) => {
          const b = await body(req);
          const query = str(b.query, "query");
          const parsed = parseLookupQuery(query);
          if (parsed.kind !== "url" && actor.scope !== "full") {
            throw new HttpError(403, "finding a paper by title, author, keywords, topic, DOI or arXiv link needs a full-scope device; paste an ordinary public URL to save it directly");
          }
          const result = await lookupPapers(query);
          return { ...result, candidates: annotateSaved(result.candidates) };
        },
        { scope: "standard" },
      ),
    },
    /**
     * Paper inbox: one forwarded post becomes a durable library row plus a briefing task that gets
     * exact recalled records. A DOI or arXiv catalog call is network egress and needs full scope;
     * below full, the identifier URL is still saved and the lookup is reported as skipped.
     */
    "/v1/papers": {
      POST: api(
        async (req, actor) => {
          const b = await body(req);
          const text = str(b.text, "text");
          const result = await wechatInbox(
            text,
            {
              cwd: typeof b.cwd === "string" && b.cwd.trim() ? b.cwd.trim() : undefined,
              effort: opt<Effort>(b.effort, EFFORTS, "effort"),
              // Paper intake is itself the explicit request to resolve this identifier. The copy is
              // saved either way; a catalog failure only leaves the identifier row without metadata.
              allowCatalog: true,
              allowRecovery: actor.scope === "full",
              brief: b.brief !== false,
            },
            actor,
            { readArticle: b.read === true },
          );
          const { blocks: _blocks, ...rest } = result;
          return {
            ...rest,
            article: rest.article
              ? (({ html: _html, text: _text, record: _record, ...view }) => view)(rest.article)
              : null,
          };
        },
        { scope: "standard" },
      ),
    },
    "/v1/library/export": api((req) => {
      const format = new URL(req.url).searchParams.get("format") ?? "bibtex";
      const out = exportLibrary(format);
      return new Response(out.body, {
        headers: {
          "content-type": out.contentType,
          "content-disposition": `attachment; filename="${out.filename}"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }),
    "/v1/library/cards": {
      GET: api(() => libraryCardBackfillState(), { scope: "standard" }),
      POST: api(async req => {
        const { action } = await body(req);
        if (action === "pause") return pauseLibraryCardBackfill();
        if (action !== "resume" && action !== "retry") throw new HttpError(400, "invalid card action");
        void resumeLibraryCardBackfill({ retryFailed: action === "retry" });
        return libraryCardBackfillState();
      }, { scope: "full" }),
    },
    "/v1/library/:id/update": {
      POST: api(
        async (req, actor) => {
          const id = savedSourceId(req.params.id!);
          const b = await body(req);
          const topics = b.topics;
          if (topics !== undefined && (!Array.isArray(topics) || topics.length > 8 || topics.some(t => typeof t !== "string" || !t.trim() || t.length > 100))) throw new HttpError(400, "invalid topics");
          return db().tx(() => {
            const item = updateSource(id, { title: b.title, note: b.note, tags: b.tags, authors: b.authors, year: b.year, venue: b.venue, doi: b.doi }, actor);
            if (topics === undefined) return item;
            return setLibraryCardOverride(id, { topics: topics.length ? topics : undefined }) ?? item;
          });
        },
        { scope: "standard" },
      ),
    },
    "/v1/library/:id/delete": {
      POST: api(
        (req, actor) => {
          const id = savedSourceId(req.params.id!);
          return { removed: removeSource(id, actor) };
        },
        { scope: "standard" },
      ),
    },
    "/v1/library/:id/check": {
      POST: api(
        (req, actor) => checkSource(savedSourceId(req.params.id!), actor),
        { scope: "full" },
      ),
    },
    "/v1/library/:id/article": {
      GET: api((req) => articleDetail(savedSourceId(req.params.id!))),
    },
    /**
     * The selectable reprocess list for saved links from before the unified reading task.
     *
     * Reading is a GET-free view: the list only classifies stored rows. Posting ids starts the same
     * durable task a share starts, and a repeated post joins or reports the task already there.
     */
    "/v1/library/reprocess": {
      GET: api((_req, actor) => legacyReadingView(actor)),
      POST: api(async (req, actor) => {
        const b = await body(req);
        const result = reprocessSavedReadings(b.ids, actor);
        db().ledger({
          taskId: null,
          runId: null,
          action: "reading.reprocess",
          initiator: "person",
          device: actor.device,
          detail: {
            requested: result.requested,
            started: result.started,
            retried: result.retried,
            reused: result.reused,
            skipped: result.skipped,
            sources: result.items.map((item) => ({ id: item.sourceId, state: item.state })),
          },
        });
        return result;
      }, { scope: "standard" }),
    },
    /** One content-reading policy for every door, with per-reader overrides. */
    "/v1/content/policy": {
      GET: api(() => contentPolicyView()),
      PUT: api(async (req, actor) => {
        const patch = parseContentPolicyPatch(await body(req));
        const view = setContentPolicy(patch);
        db().ledger({
          taskId: null,
          runId: null,
          action: "content.policy",
          initiator: "person",
          device: actor.device,
          detail: { mode: view.mode, readers: patch.readers ?? {} },
        });
        return view;
      }, { scope: "full" }),
    },
    "/v1/library/:id/article/understand": {
      POST: api(
        async (req, actor) => {
          const id = savedSourceId(req.params.id!);
          const b = await body(req);
          return understandArticle(id, actor, opt<Effort>(b.effort, EFFORTS, "effort"), b.force === true);
        },
        { scope: "standard" },
      ),
    },
    /**
     * Local attachments. Bytes are stored under VICBOT_HOME and never leave the host. Reading,
     * searching and downloading are open to paired devices; uploading and deleting need standard
     * scope. A file is person-provided and untrusted: it is never a source, evidence or check.
     */
    "/v1/attachments": {
      GET: api(() => unclaimedView()),
      POST: api(async (req, actor) => ({ attachment: await uploadAttachment(req, actor) }), { scope: "standard" }),
    },
    "/v1/attachments/search": api((req) => searchAttachments(new URL(req.url).searchParams.get("q") ?? "")),
    /**
     * One recording in, text out. The raw audio body is capped and transcribed by the configured
     * OpenAI-compatible service; VicBot stores neither the recording nor the transcript.
     */
    "/v1/transcribe": {
      POST: api((req) => transcribeRequest(req), { scope: "standard" }),
    },
    "/v1/attachments/:id": {
      GET: api(async (req) => {
        const a = db().storedAttachment(req.params.id!);
        if (!a) throw new HttpError(404, "no such file");
        const file = Bun.file(blobPath(a.sha256));
        if (!(await file.exists())) throw new HttpError(404, "the stored file is missing");
        const ascii = a.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
        return new Response(file, {
          headers: {
            "content-type": a.mime,
            "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(a.name)}`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }),
    },
    /** One page of one file, as text, for the person to check against their copy. */
    "/v1/attachments/:id/pages/:page": api((req) => attachmentPage(req.params.id!, req.params.page!)),
    "/v1/attachments/:id/delete": {
      POST: api((req) => ({ removed: removeAttachment(req.params.id!) }), { scope: "standard" }),
    },
    "/v1/tasks/:id/attachments": api((req) => taskAttachments(req.params.id!)),
    /**
     * Domain packs: declarative bot personas, skills, reading and tool links. Reading is open to paired
     * devices; installing, enabling and removing need a standard device. No pack executes code, fetches
     * a URL or changes trust, budget or checks. Executable harness plugins stay on /v1/harness/reload.
     */
    "/v1/market": api(async (req) => {
      await refreshRemoteMarket();
      const params = new URL(req.url).searchParams;
      return marketView(params.get("q") ?? "", params.get("discipline") ?? "");
    }),
    "/v1/market/wechat-connection": {
      GET: api(() => wechatPluginView()),
      PUT: api(async (req, actor) => {
        const { installed } = await body(req);
        if (typeof installed !== "boolean") throw new Error("installed must be true or false");
        if (!setWechatInstalled) throw new HttpError(503, "WeChat plugin runtime is unavailable");
        if (installed !== wechatPluginInstalled()) {
          setWechatInstalled(installed);
          db().ledger({ taskId: null, runId: null, action: installed ? "plugin.install" : "plugin.remove", initiator: "person", device: actor.device, detail: { plugin: "wechat-connection" } });
        }
        return wechatPluginView();
      }, { scope: "full" }),
    },
    /**
     * The three connection plugins share one shape: GET is the view, PUT is installation, and POST
     * carries the actions (save credentials, start a scan, poll it, disconnect). Keeping them
     * identical is what lets the market card and the plugin page stay generic.
     */
    "/v1/market/telegram": {
      GET: api(() => telegramViewWithBot()),
      PUT: api(async (req, actor) => {
        const { installed } = await body(req);
        if (typeof installed !== "boolean") throw new Error("installed must be true or false");
        if (installed !== telegramInstalled()) {
          setTelegramInstalled(installed);
          if (installed) restartTelegram();
          else stopTelegram();
          db().ledger({ taskId: null, runId: null, action: installed ? "plugin.install" : "plugin.remove", initiator: "person", device: actor.device, detail: { plugin: "telegram" } });
        }
        return telegramViewWithBot();
      }, { scope: "full" }),
      POST: api(async (req) => {
        const input = await body(req);
        const type = String(input.type ?? "");
        if (type === "token") {
          const bot = await connectTelegramBot(String(input.token ?? ""));
          // A token saved into an already-installed plugin must start the poll here: installation
          // happened when there was nothing to poll with, so nothing would ever retry on its own.
          restartTelegram();
          return { bot, view: await telegramViewWithBot() };
        }
        if (type === "scan-start") return startTelegramBind();
        if (type === "scan-status") return pollScanLink("telegram", String(input.id ?? ""));
        if (type === "scan-cancel") return { cancelled: cancelScanLink("telegram", String(input.id ?? "")) };
        if (type === "chat-remove") {
          disconnectTelegramChat(String(input.chat ?? ""));
          return { view: await telegramViewWithBot() };
        }
        throw new Error(`unknown Telegram action: ${type}`);
      }, { scope: "full" }),
    },
    /**
     * Public Telegram channel sources. Reading is the anonymous preview page, so a refresh never uses
     * the bot token, an account session or a private chat. Add/remove/refresh need a full-scope device.
     */
    "/v1/market/telegram/sources": {
      GET: api((_req, actor) => {
        const full = actor.scope === "full";
        return {
          sources: listTelegramSources({ includePersonal: full }),
          // Personal account state and selected sources are full-scope data. A standard or notify
          // device sees only the public channel list and a neutral unavailable note.
          userRead: full
            ? userReadAvailability()
            : { available: false, dependency: "personal Telegram account sources require a full-scope device", client: "full-scope device only" },
          botQuery: { enabled: botQueriesEnabled(), targets: telegramBotTargets() },
          publicOrigin: TELEGRAM_PUBLIC_ORIGIN,
        };
      }),
      POST: api(
        async (req, actor) => {
          const input = await body(req);
          const type = String(input.type ?? "");
          if (type === "add") {
            const added = addTelegramSource(str(input.url, "url"));
            let refreshed: RefreshResult | null = null;
            let refreshError: string | null = null;
            if (input.refresh !== false) {
              try {
                refreshed = await refreshTelegramSource(added.source.id);
              } catch (error) {
                refreshError = (error as Error).message;
              }
            }
            db().ledger({ taskId: null, runId: null, action: added.created ? "source.add" : "source.add_existing", initiator: "person", device: actor.device, detail: { source: added.source.id, channel: added.source.handle } });
            return { source: refreshed?.source ?? added.source, created: added.created, refresh: refreshed ? { addedPosts: refreshed.addedPosts, skippedPosts: refreshed.skippedPosts, recordedPrices: refreshed.recordedPrices } : null, refreshError };
          }
          if (type === "refresh") {
            const result = await refreshTelegramSource(str(input.id, "id"));
            db().ledger({ taskId: null, runId: null, action: "source.refresh", initiator: "person", device: actor.device, detail: { source: result.source.id, addedPosts: result.addedPosts } });
            return { source: result.source, refresh: { addedPosts: result.addedPosts, skippedPosts: result.skippedPosts, recordedPrices: result.recordedPrices }, refreshError: null };
          }
          if (type === "remove") {
            const id = str(input.id, "id");
            const removed = removeTelegramSource(id);
            if (removed) removeSourceWatchesForSource(id, actor);
            db().ledger({ taskId: null, runId: null, action: "source.remove", initiator: "person", device: actor.device, detail: { source: id, removed } });
            return { removed, sources: listTelegramSources({ includePersonal: true }) };
          }
          throw new Error(`unknown Telegram source action: ${type}`);
        },
        { scope: "full" },
      ),
    },
    "/v1/market/telegram/user": {
      GET: api(() => ({ account: userAccountView(), availability: userReadAvailability() }), { scope: "full" }),
      POST: api(
        async (req, actor) => {
          const input = await body(req);
          const type = String(input.type ?? "");
          if (type === "save-app") {
            const view = saveUserAppCredentials(input.apiId, input.apiHash);
            db().ledger({ taskId: null, runId: null, action: "source.user_app", initiator: "person", device: actor.device, detail: { configured: view.configured } });
            return { account: view, availability: userReadAvailability() };
          }
          if (type === "login-start") return { login: await startUserLogin() };
          if (type === "login-status") return { login: pollUserLogin(str(input.id, "id")) };
          if (type === "login-password") return { login: submitUserPassword(str(input.id, "id"), str(input.password, "password")) };
          if (type === "login-cancel") {
            await cancelUserLogin();
            return { account: userAccountView(), availability: userReadAvailability() };
          }
          if (type === "dialogs") return { dialogs: await listUserDialogs() };
          if (type === "select") {
            const dialogs = await listUserDialogs();
            const peerId = str(input.peerId, "peerId");
            const dialog = dialogs.dialogs.find((entry) => entry.id === peerId);
            if (!dialog) throw new Error("that channel or group is not in your account's dialog list");
            const added = addTelegramUserDialog({ peerId: dialog.id, title: dialog.title, username: dialog.username });
            db().ledger({ taskId: null, runId: null, action: "source.user_select", initiator: "person", device: actor.device, detail: { source: added.source.id, peerId: dialog.id } });
            return { source: added.source, created: added.created, dialogs };
          }
          if (type === "read") {
            const sourceId = str(input.id, "id");
            const read = await readAuthorizedUserSource(sourceId);
            const result = persistTelegramUserRead(sourceId, read);
            db().ledger({ taskId: null, runId: null, action: "source.user_read", initiator: "person", device: actor.device, detail: { source: sourceId, addedPosts: result.addedPosts, recordedPrices: result.recordedPrices } });
            return { source: result.source, refresh: { addedPosts: result.addedPosts, skippedPosts: result.skippedPosts, recordedPrices: result.recordedPrices } };
          }
          if (type === "disconnect") {
            const userSourceIds = new Set(listTelegramSources({ includePersonal: true }).filter((source) => source.kind === "user-read").map((source) => source.id));
            for (const watch of listSourceWatches()) if (userSourceIds.has(watch.sourceId)) removeSourceWatch(watch.id, actor);
            const account = await disconnectUserAccount();
            db().ledger({ taskId: null, runId: null, action: "source.user_disconnect", initiator: "person", device: actor.device, detail: { account: account.authorized } });
            return { account, availability: userReadAvailability(), sources: listTelegramSources({ includePersonal: true }) };
          }
          throw new Error(`unknown Telegram user action: ${type}`);
        },
        { scope: "full" },
      ),
    },
    "/v1/market/telegram/source-watches": {
      GET: api((_req, actor) => ({ watches: listSourceWatches({ includePersonal: actor.scope === "full" }) })),
      POST: api(
        async (req, actor) => {
          const input = await body(req);
          const type = String(input.type ?? "");
          if (type === "create") {
            const cadence = str(input.cadence, "cadence");
            if (cadence !== "daily" && cadence !== "weekly") throw new Error("cadence must be daily or weekly");
            const result = createSourceWatch({
              sourceId: str(input.sourceId, "sourceId"),
              cadence,
              at: str(input.at, "at"),
              weekday: input.weekday,
              dropPercent: input.dropPercent,
              delivery: input.delivery,
            }, actor);
            return { watch: result.watch, created: result.created };
          }
          if (type === "threshold") return { watch: setSourceWatchThreshold(Number(input.id), input.percent, actor) };
          if (type === "pause") return { watch: pauseSourceWatch(Number(input.id), actor) };
          if (type === "resume") return { watch: resumeSourceWatch(Number(input.id), actor) };
          if (type === "remove") return { removed: removeSourceWatch(Number(input.id), actor) };
          if (type === "compare") {
            return compareTelegramItems(String(input.query ?? ""), { includePersonal: true });
          }
          throw new Error(`unknown Telegram source-watch action: ${type}`);
        },
        { scope: "full" },
      ),
    },
    "/v1/market/feishu": {
      GET: api(() => feishuView()),
      PUT: api(async (req, actor) => {
        const { installed } = await body(req);
        if (typeof installed !== "boolean") throw new Error("installed must be true or false");
        if (installed !== feishuInstalled()) {
          feishuPlugin.setInstalled(installed);
          db().ledger({ taskId: null, runId: null, action: installed ? "plugin.install" : "plugin.remove", initiator: "person", device: actor.device, detail: { plugin: "feishu" } });
        }
        return feishuView();
      }, { scope: "full" }),
      POST: api(async (req) => {
        const input = await body(req);
        const type = String(input.type ?? "");
        if (type === "save-app") {
          const bot = await saveFeishuApp({
            appId: String(input.appId ?? ""),
            appSecret: String(input.appSecret ?? ""),
            verificationToken: typeof input.verificationToken === "string" ? input.verificationToken : undefined,
            encryptKey: typeof input.encryptKey === "string" ? input.encryptKey : undefined,
          });
          return { bot, view: feishuView() };
        }
        if (type === "scan-start") return startFeishuScan();
        if (type === "scan-status") {
          const result = await pollScanLink("feishu", String(input.id ?? ""));
          return { ...result, view: result.state === "done" ? feishuView() : undefined };
        }
        if (type === "scan-cancel") return { cancelled: cancelScanLink("feishu", String(input.id ?? "")) };
        // The address Feishu calls back on, saved from the page: a loopback URL is refused here
        // rather than printed and rejected later by Feishu.
        if (type === "public-url") return { ...saveFeishuPublicUrl(typeof input.url === "string" ? input.url : null), view: feishuView() };
        if (type === "bind-code") {
          const user = await bindFeishuByCode(String(input.code ?? ""));
          return { user, view: feishuView() };
        }
        if (type === "unbind") {
          unbindFeishuUser(String(input.openId ?? ""));
          return { view: feishuView() };
        }
        throw new Error(`unknown Feishu action: ${type}`);
      }, { scope: "full" }),
    },
    "/v1/market/x": {
      GET: api(() => xView()),
      PUT: api(async (req, actor) => {
        const { installed } = await body(req);
        if (typeof installed !== "boolean") throw new Error("installed must be true or false");
        if (installed !== xInstalled()) {
          setXInstalled(installed);
          db().ledger({ taskId: null, runId: null, action: installed ? "plugin.install" : "plugin.remove", initiator: "person", device: actor.device, detail: { plugin: "x" } });
        }
        return xView();
      }, { scope: "full" }),
      POST: api(async (req, actor) => {
        const input = await body(req);
        const type = String(input.type ?? "");
        const ref = String(input.ref ?? input.url ?? "").trim();
        const side = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
        const list = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : undefined);
        if (type === "save-client") {
          await saveXClient({ clientId: String(input.clientId ?? ""), clientSecret: typeof input.clientSecret === "string" ? input.clientSecret : undefined });
          return { view: xView() };
        }
        if (type === "scan-start") return startXScan();
        if (type === "scan-status") {
          const result = await pollScanLink("x", String(input.id ?? ""));
          return { ...result, view: result.state === "done" ? xView() : undefined };
        }
        if (type === "scan-cancel") return { cancelled: cancelScanLink("x", String(input.id ?? "")) };
        // X refuses a plain-http redirect URI, so this one insists on https.
        if (type === "public-url") return { ...saveXPublicUrl(typeof input.url === "string" ? input.url : null), view: xView() };
        if (type === "disconnect") {
          disconnectX();
          return { view: xView() };
        }
        if (type === "post") return xPost(String(input.text ?? ""));
        if (type === "timeline") return { posts: await xTimeline(Number(input.limit ?? 10) || 10) };
        // Reading one post is the first half of saving it: the author and the address come from X,
        // not from whatever the sharer's link said. `save` is that read plus one library row.
        if (type === "read") {
          if (!ref) throw new XError("a post link or status id is required", 400);
          return { post: await xReadPost(ref) };
        }
        if (type === "save") {
          if (!ref) throw new XError("a post link or status id is required", 400);
          const post = await xReadPost(ref);
          const saved = saveXPost(post, { note: side(input.note), tags: list(input.tags), ...(typeof input.taskId === "string" ? { taskId: input.taskId } : {}), actor });
          return { item: saved.item, created: saved.created, mergedBy: saved.mergedBy, target: { id: post.id, url: post.url, author: post.author } };
        }
        // A reply is planned and confirmed, never composed and sent in one call.
        if (type === "reply-plan") {
          if (!ref) throw new XError("a post link or status id is required", 400);
          return planReply(ref, String(input.text ?? ""));
        }
        if (type === "reply") {
          if (!ref) throw new XError("a post link or status id is required", 400);
          return sendPlannedReply({ ref, text: String(input.text ?? ""), confirm: String(input.confirm ?? "") });
        }
        throw new Error(`unknown X action: ${type}`);
      }, { scope: "full" }),
    },
    /**
     * The one bookmark method for a forwarded social post.
     *
     * A channel hands over exactly the message the person sent: the paste is parsed by the shared
     * `share-intake` vocabulary, X posts are read with the connected account and saved with the
     * author and canonical address X reports, and Xiaohongshu notes are saved from the shared link
     * and text without ever opening the page. Re-sharing the same post lands on the same row.
     *
     * Reading an X post is network egress, so a paste that carries one needs a full-scope device;
     * a Xiaohongshu-only paste saves locally at standard scope.
     */
    "/v1/social": {
      POST: api(async (req, actor) => {
        const b = await body(req);
        const text = str(b.text, "text");
        const action = typeof b.action === "string" ? b.action : "save";
        if (action !== "save" && action !== "read") throw new HttpError(400, "action must be save or read");
        const tags = Array.isArray(b.tags) ? b.tags.map((tag) => String(tag)) : undefined;
        // `read` is the one explicit Xiaohongshu reader door. It saves the bookmark first and may
        // then open the page through the independent reader; it never starts a model triage turn.
        if (action === "read") {
          return handleXhsShareText(text, {
            mode: "read",
            tags,
            note: typeof b.note === "string" ? b.note : undefined,
            title: typeof b.title === "string" ? b.title : undefined,
            titleSource: typeof b.title === "string" && b.title.trim() ? "person" : "share",
            taskId: typeof b.taskId === "string" ? b.taskId : undefined,
            actor,
          });
        }
        const kinds = Array.isArray(b.kinds) ? (b.kinds.map((kind) => String(kind)) as ShareKind[]) : undefined;
        const readsX = (!kinds || kinds.includes("x")) && sharesIn(text).some((share) => share.kind === "x");
        if (readsX && actor.scope !== "full") {
          throw new HttpError(403, "reading an X post is network egress and needs a full-scope device; a Xiaohongshu link is saved locally");
        }
        const only = Array.isArray(b.only) ? b.only.map((value) => Number(value)) : undefined;
        const outcome = await collectShared(text, {
          only,
          kinds,
          tags,
          note: typeof b.note === "string" ? b.note : undefined,
          title: typeof b.title === "string" ? b.title : undefined,
          taskId: typeof b.taskId === "string" ? b.taskId : undefined,
          actor,
        });
        return outcome;
      }, { scope: "standard" }),
    },
    /**
     * Feishu's event webhook.
     *
     * Open at the transport level because Feishu has no device token, and closed at the content
     * level: the handler refuses every event until a verification token or encrypt key is saved, and
     * only serves people who bound themselves by scanning an authorization code.
     */
    "/v1/feishu/event": {
      POST: api(async (req) => {
        const payload = await body(req);
        const parsed = await readFeishuEvent(payload);
        if (parsed.challenge) return { challenge: parsed.challenge };
        if (parsed.message) {
          // Feishu retries a slow callback; answering first keeps its delivery log clean.
          void handleFeishuMessage(parsed.message).catch((error: unknown) => console.warn(`Feishu: ${(error as Error).message}`));
        }
        return { ok: true };
      }, { open: true }),
    },
    /** Where Feishu lands after the scan. It renders a page, not JSON, because a phone browser shows it. */
    "/v1/feishu/oauth/callback": {
      GET: api(async (req) => {
        const params = new URL(req.url).searchParams;
        const error = params.get("error_description") ?? params.get("error");
        if (error) return oauthPage("Feishu", false, error);
        try {
          const user = await handleFeishuOauth(params.get("code") ?? "", params.get("state") ?? "");
          return oauthPage("Feishu", true, `${user.name} is connected. You can close this page.`);
        } catch (err) {
          return oauthPage("Feishu", false, (err as Error).message);
        }
      }, { open: true }),
    },
    "/v1/x/oauth/callback": {
      GET: api(async (req) => {
        const params = new URL(req.url).searchParams;
        const error = params.get("error_description") ?? params.get("error");
        if (error) return oauthPage("X", false, error);
        try {
          const user = await handleXCallback(params.get("code") ?? "", params.get("state") ?? "");
          return oauthPage("X", true, `@${user.username} is connected. You can close this page.`);
        } catch (err) {
          return oauthPage("X", false, (err as Error).message);
        }
      }, { open: true }),
    },
    "/v1/market/alarms": {
      GET: api(() => alarmPluginView()),
      PUT: api(async (req, actor) => {
        const { installed } = await body(req);
        if (typeof installed !== "boolean") throw new Error("installed must be true or false");
        if (installed !== alarmPluginView().installed) {
          setAlarmsInstalled(installed);
          db().ledger({ taskId: null, runId: null, action: installed ? "plugin.install" : "plugin.remove", initiator: "person", device: actor.device, detail: { plugin: "alarms" } });
        }
        return alarmPluginView();
      }, { scope: "full" }),
    },
    "/v1/market/xhs": {
      GET: api(() => xhsPluginView()),
      PUT: api(async (req, actor) => {
        const { installed, autoRead } = await body(req);
        if ((installed === undefined && autoRead === undefined) || (installed !== undefined && typeof installed !== "boolean") || (autoRead !== undefined && typeof autoRead !== "boolean")) throw new HttpError(400, "expected installed or autoRead boolean");
        const view = setXhsPlugin({ installed, autoRead });
        db().ledger({ taskId: null, runId: null, action: "plugin.configure", initiator: "person", device: actor.device, detail: { plugin: "xhs", installed, autoRead } });
        return view;
      }, { scope: "full" }),
    },
    "/v1/market/library-import": {
      GET: api(() => libraryImportView()),
      PUT: api(async (req, actor) => {
        const { installed } = await body(req);
        if (typeof installed !== "boolean") throw new Error("installed must be true or false");
        if (installed !== libraryImportInstalled()) {
          setLibraryImportInstalled(installed);
          db().ledger({ taskId: null, runId: null, action: installed ? "plugin.install" : "plugin.remove", initiator: "person", device: actor.device, detail: { plugin: "library-import" } });
        }
        return libraryImportView();
      }, { scope: "full" }),
    },
    "/v1/library/import": {
      // Raw bytes with the file name in the query, so a large zotero.sqlite is not inflated by base64.
      POST: api(async (req) => {
        if (!libraryImportInstalled()) throw new LibraryImportError("the Library import plugin is not installed. Choose Settings → Connections and extensions → Import references first", 403);
        const name = new URL(req.url).searchParams.get("name")?.trim() || "import";
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.byteLength > LIBRARY_IMPORT_MAX_BYTES) throw new LibraryImportError("the export is larger than 64 MB", 413);
        if (bytes.byteLength === 0) throw new LibraryImportError("the export is empty");
        return importBuffer(name, bytes);
      }, { scope: "full" }),
    },
    "/v1/alarms": {
      GET: api(() => ({ alarms: listAlarms(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })),
      POST: api(async (req, actor) => {
        const b = await body(req);
        return createAlarm({ title: str(b.title, "title"), goal: str(b.goal, "goal"), cadence: opt(b.cadence, ["once", "daily", "weekly"] as const, "cadence") ?? "weekly", at: str(b.at, "at"), weekday: b.weekday, route: opt(b.route, ["explore", "build", "operate"] as const, "route"), effort: opt(b.effort, ["quick", "standard", "deep"] as const, "effort") }, actor);
      }, { scope: "full" }),
    },
    "/v1/alarms/:id/pause": { POST: api((req, actor) => pauseAlarm(alarmId(req.params.id!), actor), { scope: "full" }) },
    "/v1/alarms/:id/resume": { POST: api((req, actor) => resumeAlarm(alarmId(req.params.id!), actor), { scope: "full" }) },
    "/v1/alarms/:id/delete": { POST: api((req, actor) => { removeAlarm(alarmId(req.params.id!), actor); return { removed: true }; }, { scope: "full" }) },
    "/v1/market/:id/install": {
      POST: api(
        async (req, actor) => {
          await refreshRemoteMarket();
          const id = packId(req.params.id!);
          if (!catalogEntry(id)) throw new HttpError(404, "no such pack");
          const install = installPack(id);
          db().ledger({ taskId: null, runId: null, action: "market.install", initiator: "person", device: actor.device, detail: { pack: id, version: install.pack.version, origin: install.origin } });
          return { install, market: marketView() };
        },
        { scope: "standard" },
      ),
    },
    "/v1/market/:id/remove": {
      POST: api(
        (req, actor) => {
          const id = packId(req.params.id!);
          const prior = db().marketInstall(id);
          if (!prior) throw new HttpError(404, "pack is not installed");
          removePack(id);
          db().ledger({ taskId: null, runId: null, action: "market.remove", initiator: "person", device: actor.device, detail: { pack: id, version: prior.pack.version } });
          return { removed: true, market: marketView() };
        },
        { scope: "standard" },
      ),
    },
    "/v1/market/:id/enable": {
      POST: api(
        async (req, actor) => {
          const id = packId(req.params.id!);
          const b = await body(req);
          if (typeof b.enabled !== "boolean") throw new Error("enabled must be true or false");
          if (!db().marketInstall(id)) throw new HttpError(404, "pack is not installed");
          const install = setPackEnabled(id, b.enabled);
          db().ledger({ taskId: null, runId: null, action: b.enabled ? "market.enable" : "market.disable", initiator: "person", device: actor.device, detail: { pack: id } });
          return { install, market: marketView() };
        },
        { scope: "standard" },
      ),
    },
    "/v1/templates": api(() => db().templates()),
    "/v1/profile": api(() => ({ text: instructionsBody() })),
    /** Note files stay authoritative; the host alone commits model and plugin candidates. */
    "/v1/memory": api(() => memoryView()),
    "/v1/memory/search": api((req) => {
      const q = new URL(req.url).searchParams.get("q") ?? "";
      if (!q.trim()) throw new HttpError(400, "q is required");
      return memorySearchView(q, 5);
    }),
    /** Preview and execute the one operation that removes rather than hides. */
    "/v1/memory/forget": {
      GET: api((req, actor) => {
        void actor;
        const params = new URL(req.url).searchParams;
        const kind = opt(params.get("kind") ?? undefined, ["note", "knowledge-node", "knowledge-edge", "source", "wiki", "conversation"] as const, "kind");
        const id = str(params.get("id") ?? undefined, "id");
        if (!kind) throw new HttpError(400, "kind is required");
        try {
          return previewForget({ kind, id });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new HttpError(message.startsWith("no such") || message.startsWith("unknown forget target") ? 404 : 400, message);
        }
      }, { scope: "full" }),
      POST: api(async (req, actor) => {
        const b = await body(req);
        const kind = opt(b.kind, ["note", "knowledge-node", "knowledge-edge", "source", "wiki", "conversation"] as const, "kind");
        const id = str(b.id, "id");
        const digest = str(b.digest, "digest");
        if (!kind) throw new HttpError(400, "kind is required");
        if (b.confirm !== true) throw new HttpError(400, "permanent delete needs confirm: true");
        try {
          return permanentForget({ target: { kind: kind as ForgetTargetKind, id }, digest, confirm: true }, actor);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("scope changed")) throw new HttpError(409, message);
          if (message.includes("full access")) throw new HttpError(403, message);
          throw new HttpError(400, message);
        }
      }, { scope: "full" }),
    },
    "/v1/memory/inbox/:id": {
      POST: api(async (req, actor) => {
        const id = str(req.params.id, "id");
        if (!/^mc_[0-9a-f]{32}$/.test(id)) throw new HttpError(400, "invalid memory suggestion id");
        const b = await body(req);
        const action = opt(b.action, ["accept", "reject"] as const, "action");
        if (!action) throw new HttpError(400, "action is required");
        reviewMemoryCandidate(id, {
          action, text: b.text === undefined ? undefined : str(b.text, "text"),
          area: opt(b.area, ["research", "life", "general"] as const, "area"),
          visibility: opt(b.visibility, ["project", "global"] as const, "visibility"),
        }, actor);
        return memoryView();
      }, { scope: "standard" }),
    },
    "/v1/memory/:id/correct": {
      POST: api(async (req, actor) => {
        const b = await body(req);
        const id = str(req.params.id, "id");
        if (!/^[a-z0-9_-]+$/i.test(id)) throw new HttpError(400, "invalid memory id");
        checkNoteVersion(id, b.expectedVersion);
        correctMemory(id, str(b.text, "text"), actor);
        return memoryView();
      }, { scope: "standard" }),
    },
    "/v1/memory/:id/control": {
      POST: api(async (req, actor) => {
        const b = await body(req);
        const id = str(req.params.id, "id");
        if (!/^[a-z0-9_-]+$/i.test(id)) throw new HttpError(400, "invalid memory id");
        checkNoteVersion(id, b.expectedVersion);
        if (b.deleted !== undefined) {
          if (actor.scope !== "full") throw new HttpError(403, "full access required");
          if (typeof b.deleted !== "boolean" || b.expectedVersion === undefined || Object.keys(b).some(k => !["deleted", "expectedVersion"].includes(k))) throw new HttpError(400, "send deleted and expectedVersion together without other changes");
          setMemoryDeleted(id, b.deleted, actor);
          return memoryView();
        }
        controlMemory(id, {
          recall: typeof b.recall === "boolean" ? b.recall : undefined,
          visibility: b.visibility === "global" || b.visibility === "project" ? b.visibility : undefined,
          area: b.area === "research" || b.area === "life" || b.area === "general" ? b.area : undefined,
        }, actor);
        return memoryView();
      }, { scope: "standard" }),
    },
    "/v1/memory/:id/revisions": api((req) => {
      const id = str(req.params.id, "id");
      if (!/^[a-z0-9_-]+$/i.test(id)) throw new HttpError(400, "invalid memory id");
      return { revisions: memoryRevisions(id) };
    }),
    "/v1/memory/proposals": api((req, actor) => {
      const status = new URL(req.url).searchParams.get("status");
      const wanted = status === "pending" || status === "approved" || status === "rejected" ? status : undefined;
      return { proposals: listProposals({ ...(wanted ? { status: wanted } : {}), limit: 100 }),
        ...(actor.scope === 'full' && wanted === 'pending' ? {conflicts:wikiMaintenanceConflicts()} : {}) };
    }),
    "/v1/memory/proposals/:id/review": {
      GET: api((req) => {
        const detail = pendingProposalDetail(str(req.params.id, 'id'));
        if (!detail) throw new HttpError(404, 'No pending proposal');
        return detail;
      }, { scope: 'full' }),
      POST: api(async (req, actor) => {
        const id = str(req.params.id, "id");
        if (!/^ap_[0-9a-f]{24}$/.test(id)) throw new HttpError(400, "invalid proposal id");
        const b = await body(req);
        const action = opt(b.action, ["accept", "reject"] as const, "action");
        if (!action) throw new HttpError(400, "action is required");
        const note = b.note === undefined ? undefined : str(b.note, "note");
        return reviewProposal(id, action, actor, note);
      }, { scope: "standard" }),
    },
    '/v1/objectives': {
      GET:api((req,actor)=>{
        if(actor.device!=='local')throw new HttpError(403,'Use the local VicBot host');
        const id=new URL(req.url).searchParams.get('history');
        return id?{history:objectiveHistory(id)}:{objectives:objectives()};
      },{scope:'full'}),
      POST:api(async(req,actor)=>{
        const origin=req.headers.get('origin');
        if(actor.device!=='local'||(origin&&origin!==new URL(req.url).origin))throw new HttpError(403,'Use the local VicBot host');
        return changeObjective(await body(req));
      },{scope:'full'}),
    },
    '/v1/workflows': {
      GET:api(()=>({workflows:workflows(),choices:workflowChoices()}),{scope:'full'}),
      POST:api(async req=>manageWorkflow(await body(req)),{scope:'full'}),
    },
    '/v1/ideas': {
      GET:api(()=>({reports:ideaReports()}),{scope:'full'}),
      POST:api(async(req,actor)=>({idea:await exploreIdea(await body(req),actor.device)}),{scope:'full'}),
    },
    '/v1/extensions': {
      GET:api((_req,actor)=>({...localExtensions(),local:actor.device==='local'}),{scope:'full'}),
      POST:api(async(req,actor)=>{
        const origin=req.headers.get('origin');
        if(actor.device!=='local'||(origin&&origin!==new URL(req.url).origin))throw new HttpError(403,'Use the local VicBot host');
        return manageExtension(await body(req),actor.device);
      },{scope:'full'}),
    },
    '/v1/followups': {
      GET: api(() => ({...followupView(),piWeb:!!piWebEntry(),piTools:piActions().map(a=>a.id)}), {scope:'full'}),
      PUT: api(async (req,actor) => {
        updatePreferences(await body(req),actor.device);
        return followupView();
      }, {scope:'full'}),
    },
    "/v1/watches": {
      GET: api(() => listWatches()),
      POST: api(
        async (req, actor) => {
          const b = await body(req);
          return createWatch(
            {
              goal: str(b.goal, "goal"),
              cadence: opt(b.cadence, ["daily", "weekly"] as const, "cadence") ?? "weekly",
              at: str(b.at, "at"),
              weekday: b.weekday,
              delivery: opt(b.delivery, ["none", "telegram"] as const, "delivery"),
            },
            actor,
          );
        },
        { scope: "full" },
      ),
    },
    /** Cited-source memory across recent completed runs; read-only and never fetches a page. */
    "/v1/watches/:id/sources": { GET: api((req) => watchSourceMemory(watchId(req.params.id!))) },
    "/v1/watches/:id/pause": { POST: api((req, actor) => pauseWatch(watchId(req.params.id!), actor), { scope: "full" }) },
    "/v1/watches/:id/resume": { POST: api((req, actor) => resumeWatch(watchId(req.params.id!), actor), { scope: "full" }) },
    "/v1/watches/:id/delivery": {
      POST: api(
        async (req, actor) => {
          const b = await body(req);
          return setWatchDelivery(watchId(req.params.id!), str(b.delivery, "delivery"), actor);
        },
        { scope: "full" },
      ),
    },
    "/v1/watches/:id/delete": {
      POST: api((req, actor) => {
        const id = watchId(req.params.id!);
        return { removed: removeWatch(id, actor) };
      }, { scope: "full" }),
    },
    /** Browser sessions held by the daemon. Read-only; the token-bearing action surface is below. */
    "/v1/academic-access": {
      GET: api(() => probeAcademic(), { scope: "full" }),
      DELETE: api(async (_req, actor) => {
        try { await clearAcademic(); }
        catch { throw new HttpError(409, "无法撤销本机机构访问授权，请稍后重试。"); }
        refreshReadingAccessCards();
        db().ledger({ taskId: null, runId: null, action: "academic.clear", initiator: "person", device: actor.device, detail: {} });
        return academicStatus();
      }, { scope: "full" }),
    },
    "/v1/browser": api(() => browserView()),
    "/v1/browser/:action": { POST: markRoute(browserAction, "paired") },
    /** Enable or disable the browser for one task. This is the person's switch; trust still decides act vs read. */
    "/v1/tasks/:id/browser": {
      POST: api(
        async (req, actor) => {
          const task = db().task(req.params.id!);
          if (!task) throw new HttpError(404, "no such task");
          const b = await body(req);
          if (typeof b.enabled !== "boolean") throw new Error("enabled must be true or false");
          if (b.mode !== undefined && b.mode !== "headless" && b.mode !== "headful") throw new Error("mode must be headless or headful");
          const next = setTaskBrowser(task.id, b.enabled, b.mode);
          db().ledger({ taskId: task.id, runId: null, action: b.enabled ? "browser.enable" : "browser.disable", initiator: "person", device: actor.device, detail: { mode: b.mode ?? null } });
          return { task: next, browser: browserView() };
        },
        { scope: "standard" },
      ),
    },
    "/v1/mail": {
      GET: api((req, actor) => mailGet(new URL(req.url).searchParams, actor), { scope: "standard" }),
      POST: api(async (req, actor) => mailPost(await body(req), actor), { scope: "full" }),
    },
    "/v1/events": { POST: api(postEvent) },
    "/v1/network": {
      GET: api(() => networkSettingsView(), { scope: "full" }),
      POST: api(async (req, actor) => {
        const input = await body(req);
        try {
          const result = updateNetworkSettings(input, actor.device === "local");
          const nextUrl = preferredOpenUrl(result.nextHost, result.nextPort);
          if (result.rebindRequired && activeRebind) {
            const rebind = activeRebind;
            setTimeout(() => rebind(result.nextHost, result.nextPort), 150);
          }
          return { ...result.view, rebinding: result.rebindRequired && !!activeRebind, nextUrl };
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Invalid network settings";
          throw new HttpError(msg.includes("host computer") ? 403 : 400, msg);
        }
      }, { scope: "full" }),
    },
    "/v1/devices": api(() => db().devices(), { scope: "full" }),
    "/v1/devices/relay": {
      GET: api(() => officialStatus(), { scope: "full" }),
      POST: api(async (req, actor) => {
        if (actor.device !== "local") throw new HttpError(403, "Change Relay on the host computer.");
        const { enabled } = await body(req);
        if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be boolean");
        return setOfficial(enabled);
      }, { scope: "full" }),
    },
    "/v1/devices/code": {
      POST: api(
        async (req) => {
          const input = await body(req);
          const route = input.official === true ? officialRoute() : null;
          if (input.official === true && !route) throw new HttpError(503, "官方中继未连接，请稍后重试。");
          const code = createPairCode(opt<Scope>(input.scope, ["full", "standard", "notify"], "scope") ?? "standard");
          return pairingOffer(req, code, route);
        },
        { scope: "full" },
      ),
    },
    "/v1/devices/pair": {
      POST: api(
        async (req) => {
          const b = await body(req);
          return redeemPairCode(str(b.code, "code"), typeof b.name === "string" ? b.name : "device");
        },
        { open: true },
      ),
    },
    "/v1/devices/direct": {
      GET: api(() => directConnectionInfo(), { scope: "full" }),
      POST: api(async (req) => {
        const input = await body(req);
        return setDirectLogin(str(input.username, "username"), str(input.password, "password"));
      }, { scope: "full" }),
    },
    "/v1/devices/login": {
      POST: api(async (req) => {
        if (req.headers.has(RELAY_HEADER)) throw new HttpError(404, "Use a Relay pairing link.");
        const input = await body(req);
        return loginDirect(str(input.username, "username"), str(input.password, "password"), typeof input.name === "string" ? input.name : "phone");
      }, { open: true }),
    },
    "/v1/devices/:id/revoke": { POST: api((req, actor) => revokeDevice(req.params.id!, actor), { scope: "full" }) },
    /**
     * Explicit cross-device continuation for one reading. Offer needs the owning device; redeem
     * needs a different paired device and its own token; revocation works from either side.
     */
    "/v1/readings/handoffs": api((_req, actor) => ({ handoffs: readingHandoffsFor(actor) }), { scope: "standard" }),
    "/v1/readings/handoff": {
      POST: api(async (req, actor) => {
        const b = await body(req);
        return createReadingHandoff(str(b.taskId, "taskId"), actor, {
          expiresInMs: typeof b.expiresInMs === "number" ? b.expiresInMs : undefined,
        });
      }, { scope: "standard" }),
    },
    "/v1/readings/handoff/redeem": {
      POST: api(async (req, actor) => redeemReadingHandoff(str((await body(req)).code, "code"), actor), { scope: "standard" }),
    },
    "/v1/readings/handoff/:id/revoke": {
      POST: api(async (req, actor) => {
        const b = await optionalBody(req);
        return revokeReadingHandoff(req.params.id!, actor, typeof b?.reason === "string" ? b.reason : "withdrawn");
      }, { scope: "standard" }),
    },
  };
}

function addrInUse(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === "EADDRINUSE" || /EADDRINUSE|address already in use/i.test((err as Error).message ?? "");
}

/** A replacement started by a restart waits for the old daemon to release the lock. */
async function acquireLockWaiting() {
  const deadline = Date.now() + (Number(process.env.VICBOT_WAIT_LOCK_MS) || 0);
  for (;;) {
    try {
      return acquireLock();
    } catch (err) {
      if (Date.now() >= deadline || (err as { exitCode?: number }).exitCode !== 2) throw err;
      await Bun.sleep(250);
    }
  }
}

/** Wraps API routes with CORS preflight OPTIONS handlers without altering `routes()` for OpenAPI. */
function servedRoutes(setWechatInstalled: (installed: boolean) => void): Record<string, unknown> {
  const base = routes(setWechatInstalled);
  const out: Record<string, unknown> = {};
  for (const [path, entry] of Object.entries(base)) {
    if (path !== "/healthz" && !path.startsWith("/v1/")) {
      out[path] = entry;
      continue;
    }
    if (typeof entry === "function") {
      out[path] = { GET: entry, OPTIONS: corsPreflight };
    } else if (entry && typeof entry === "object") {
      out[path] = { ...(entry as Record<string, unknown>), OPTIONS: corsPreflight };
    } else {
      out[path] = entry;
    }
  }
  return out;
}

import { startHostPublisher } from './engine/host-publisher';

let activeRebind: ((host: string, port: number) => void) | null = null;

export async function serve() {
  // Before any outbound request: a host behind a local proxy cannot reach the network without this,
  // and every connector would fail with a certificate error that names no cause.
  try {
    const proxy = applyOutboundProxy();
    if (proxy) console.log(`Outbound HTTPS goes through ${proxy}.`);
  } catch (error) {
    console.warn(`Ignoring the outbound proxy: ${(error as Error).message}`);
  }
  // Refuse a bad guard value instead of starting without the limit the operator asked for.
  const cap = dailyCapUsd();
  if (cap.problem) throw new Error(cap.problem);
  const relaySettings = relayConfig();
  // Ownership first: a second daemon must not recover, mutate, or claim anything.
  const lock = await acquireLockWaiting();
  logEvent("info", "daemon.starting", { version: VERSION, port: PORT });
  type Served = { stop(force?: boolean): void; url: URL };
  let server: Served | null = null;
  let telegram: { stop(): void } | null = null;
  const wechat = wechatPluginRuntime(relaySettings);
  let relay: { stop(): void } | null = null;
  let stopUpdateCheck: (() => void) | null = null;
  let stopProjectIndexer: (() => void) | undefined;
  let stopHostPublisher:(()=>void)|undefined;
  let stopWikiMaintenance: (() => void) | undefined;
  // Handlers go in before the first await: harness probes are third-party commands and can hang, and a
  // stop during startup must still release the lock and exit 0.
  let closeControl: (() => void) | undefined;
  const lifecycle = {
    server: { stop: (force?: boolean) => server?.stop(force) },
    lock: { path: lock.path, release: () => { try { closeControl?.(); } finally { lock.release(); } } },
    services: [() => stopHostPublisher?.(), () => stopWikiMaintenance?.(), () => stopProjectIndexer?.(), () => stopLibraryCardBackfill(), () => stopHarnessWatch(), () => stopUpdateCheck?.(), () => telegram?.stop(), wechat.stop, feishuPlugin.stop, stopOfficial, () => relay?.stop(), () => closeAcademic(), () => closeBrowsers()],
  };
  installLifecycle(lifecycle);
  try {
    closeControl = watchDaemonControl(() => void shutdown("vicbot stop", lifecycle));
    ensureMemory();
    // Repair memory writes that committed with an accepted message but were never materialized.
    // This runs before the worker starts, so no task can race the files it is about to read. A
    // journal read failure is reported and retried by the keeper instead of blocking startup.
    try {
      const effects = runPendingMemoryEffects();
      if (effects.applied || effects.pending || effects.skipped || effects.remaining === null) {
        const more = effects.remaining === null
          ? ", backlog unknown"
          : effects.remaining > effects.pending
            ? `, ${effects.remaining - effects.pending} more waiting for the next replay`
            : "";
        console.log(`Memory effects: ${effects.applied} applied, ${effects.pending} still pending, ${effects.skipped} skipped${more}.`);
      }
    } catch (err) {
      console.error("VicBot: memory effect replay failed; memory files may lag accepted messages:", err instanceof Error ? err.message : err);
    }
    for (const w of seedTemplates()) console.warn(`template: ${w}`);
    stopHostPublisher=startHostPublisher();
    clearTalkViews();
    const {adopted} = adoptUnboundBranches();
    if (adopted) logEvent('info','workspace.chairs.adopted',{count:adopted});
    const attachments = startupAttachments();
    if (attachments.failed || attachments.removed || attachments.temp || attachments.orphans) {
      console.log(
        `Attachments: ${attachments.removed} interrupted upload(s) discarded, ${attachments.failed} marked failed, ${attachments.temp} temporary file(s) and ${attachments.orphans} unreferenced blob(s) removed.`,
      );
    }
    void startLibraryCardBackfill({ pollMs: 60_000 });
    const found = await loadHarnesses();
    const orphans = settleOrphans();
    refreshReadingAccessCards();
    // Answers given while the offer was missing from some branches are already on screen and cannot be
    // asked again. Bounded and insert-once, so a restart is not a new set of pickers every time.
    try {
      const caught = backfillKeywordOffers();
      const indexed = backfillKnowledge();
      if (indexed.reports || indexed.articles) console.log(`Indexed automatic keywords: ${indexed.reports} from reports, ${indexed.articles} from articles.`);
      if (caught) console.log(`Keyword offers: ${caught} earlier answer(s) caught up.`);
      // Bounded and versioned: an unchanged source is skipped and an edited one is rebuilt from its
      // current evidence. This is the only place history is caught up automatically.
      const graph = backfillKnowledgeGraph({ limit: 100 });
      const material = ingestKnowledgeGraph();
      if (graph.indexed || material.nodes || material.edges) {
        console.log(`Knowledge graph: ${graph.indexed} source(s) indexed; materials ${material.nodes} node(s), ${material.edges} edge(s), ${material.evidence} evidence row(s).`);
      }
    } catch (err) {
      console.warn("VicBot: could not catch up earlier keyword offers:", err instanceof Error ? err.message : err);
    }
    // A question an earlier release parked at the front desk without marking its triage finished is
    // in the record and invisible to the client, which hides an unfinished triage. The question cannot
    // be asked again; the flag can be written now.
    try {
      const parked = repairParkedTriage();
      if (parked) console.log(`Parked triage: ${parked} earlier question(s) made visible again.`);
    } catch (err) {
      console.warn("VicBot: could not repair earlier parked triage:", err instanceof Error ? err.message : err);
    }
    // A queue that filled while the daemon was down is not a lost queue: it is work waiting for a
    // process. Bounded, so a large queue is drained across restarts rather than in one boot.
    // A child whose parent is gone must not stay running and billable across a restart.
    try {
      const orphans = sweepOrphans();
      if (orphans) console.log(`Temporary bots: ${orphans} ended because their parent is gone or their deadline passed.`);
      // An execution attempt is a permission issued by a process. After a restart no process holds
      // one, so every attempt left open is expired before the queue resumes: a resumed task opens a
      // new attempt, and a late event cannot present the old one as authorisation.
      const stale = sweepAttempts();
      if (stale) console.log(`Execution attempts: ${stale} expired because the process that issued them is gone.`);
    } catch (err) {
      console.warn("VicBot: could not sweep temporary bots:", err instanceof Error ? err.message : err);
    }
    try {
      const wiki = drainWikiQueue(3);
      if (wiki.applied || wiki.remaining) console.log(`Wiki queue: ${wiki.applied} applied, ${wiki.conflicts} conflict(s), ${wiki.remaining} waiting.`);
    } catch (err) {
      console.warn("VicBot: could not drain the wiki queue:", err instanceof Error ? err.message : err);
    }
    const bindHost = currentHost();
    const bindPort = currentPort();
    const serveOptions = (hostname: string, port: number) => ({
      hostname,
      port,
      idleTimeout: 0,
      // The library-import upload is raw bytes and is the largest body this daemon accepts.
      maxRequestBodySize: Math.max(ATTACHMENTS.maxRequestBytes, transcriptionConfig()?.maxBytes ?? 0, LIBRARY_IMPORT_MAX_BYTES) + 1024,
      routes: servedRoutes(wechat.setInstalled) as never,
      fetch: (req: Request) => (req.method === "OPTIONS" ? corsPreflight(req) : new Response("Not found", { status: 404 })),
      // Explicit: Bun defaults `development` to true when NODE_ENV is unset, which turns on the dev
      // server and its error pages. Production is the default here; VICBOT_DEV=1 opts in.
      development: process.env.VICBOT_DEV === "1" ? { hmr: true } : false,
    });
    server = Bun.serve(serveOptions(bindHost, bindPort));
    setActiveBinding(bindHost, bindPort);
    updateDaemonOwnerBinding(bindHost, bindPort);
    activeRebind = (nextHost: string, nextPort: number) => {
      const prevHost = currentHost();
      const prevPort = currentPort();
      if (nextHost === prevHost && nextPort === prevPort) return;
      try {
        server?.stop(false);
        server = Bun.serve(serveOptions(nextHost, nextPort));
        setActiveBinding(nextHost, nextPort);
        updateDaemonOwnerBinding(nextHost, nextPort);
        logEvent("info", "daemon.rebound", { host: nextHost, port: nextPort });
        console.log(`VicBot ${VERSION} rebound to ${preferredOpenUrl(nextHost, nextPort)} (bind ${nextHost}:${nextPort})`);
      } catch (err) {
        logEvent("error", "daemon.rebind_failed", { host: nextHost, port: nextPort, error: err instanceof Error ? err.message : String(err) });
        try {
          server = Bun.serve(serveOptions(prevHost, prevPort));
          setActiveBinding(prevHost, prevPort);
          updateDaemonOwnerBinding(prevHost, prevPort);
        } catch (rollbackErr) {
          console.error("VicBot: rebind rollback failed:", rollbackErr);
        }
      }
    };
    startWorker();
    for(const card of db().cards({open:true}))if(card.data?.disclosure)db().putCard({...card,status:'expired'});
    recoverMessages(processSavedSay);
    stopProjectIndexer = startProjectIndexer();
    stopWikiMaintenance = startWikiMaintenance();
    startTimers();
    startHarnessWatch();
    relay = startRelay(relaySettings);
    resumeOfficial();
    askTelemetry();
    setRestart(restartDaemon);
    // A newly connected chat needs the bridge rebuilt; the plugin page has no other way to apply it.
    setTelegramRestart(restartTelegram);
    telegram = startTelegram();
    wechat.start();
    feishuPlugin.start();
    stopUpdateCheck = scheduleStartupUpdateCheck();
    const openUrl = preferredOpenUrl(bindHost, bindPort);
    console.log(`VicBot ${VERSION} on ${openUrl}${bindHost === "0.0.0.0" || bindHost === "::" ? ` (listening on ${bindHost}:${bindPort})` : ""}`);
    for (const h of found) console.log(`  ${h.available ? "✓" : "✗"} ${h.manifest.id}${h.version ? ` (${h.version})` : ""}${h.problem ? ` — ${h.problem}` : ""}`);
    if (orphans) console.log(`Recovering ${orphans} task(s) that were running when VicBot stopped.`);
    if (bindHost !== "127.0.0.1" && bindHost !== "localhost") console.log("Listening beyond loopback: remote clients need a paired device token (vic pair).");
    logEvent("info", "daemon.started", { version: VERSION, count: found.filter((h) => h.available).length, recovered: orphans });
    return server;
  } catch (err) {
    logEvent("error", "daemon.start_failed", { error: err instanceof Error ? err.message : String(err) });
    lifecycle.lock.release();
    if (addrInUse(err)) {
      const e = new Error(`port ${PORT} is already in use`) as Error & { exitCode: number };
      e.exitCode = 2;
      throw e;
    }
    throw err;
  }
}

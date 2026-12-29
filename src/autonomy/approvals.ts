/**
 * The question a parked step asks the person, and what an answer is allowed to release.
 *
 * An approval is about one version of one result. The card carries that identity, so answering it
 * later cannot authorize whatever the subject has become in the meantime: a newer version makes the
 * answer stale, and a stale answer releases nothing. The same question raised by several steps is one
 * card, and a rejection is recorded as the answer to that conflict so the person is not asked again.
 */
import { hostSay, openCard } from "../engine/host";
import { db } from "../store";
import type { Card, Scope, Task } from "../types";
import { releaseWait } from "./release";
import { confirmedVersion, currentVersion, decideVersion, partLabel, staleResults, versionLine, waitReasonFor, type ResultVersion } from "./versions";
import { activeWaits, bindCard, retargetWait, suppressWait, waitOf, type StepWait } from "./waits";

/** The actor shape an answer carries here. Decoupled from the engine's own type on purpose. */
export interface ConfirmationActor {
  device: string;
  scope: Scope;
}

/** Card data keys. Kept explicit: the answer path reads them back by name, never by position. */
export const CARD_ROOT = "autonomyRoot";
export const CARD_SUBJECT = "autonomySubject";
export const CARD_VERSION = "autonomyVersion";
export const CARD_WAITS = "autonomyWaits";

function autonomyData(card: Card): { rootId: string; subject: string; version: number; waitIds: string[] } | null {
  const rootId = card.data?.[CARD_ROOT];
  const subject = card.data?.[CARD_SUBJECT];
  const version = Number(card.data?.[CARD_VERSION] ?? "");
  if (!rootId || !subject || !Number.isInteger(version) || version <= 0) return null;
  const waitIds = (card.data?.[CARD_WAITS] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  return { rootId, subject, version, waitIds };
}

/** True when this approval card belongs to the autonomy queue rather than to a task's own gate. */
export function isConfirmationCard(card: Card): boolean {
  return card.kind === "approval" && autonomyData(card) !== null;
}

/** The open card asking about exactly this root, subject and version, if one exists. */
export function confirmationCard(rootId: string, subject: string, version: number): Card | null {
  for (const card of db().cards({ open: true })) {
    if (card.kind !== "approval") continue;
    const data = autonomyData(card);
    if (!data) continue;
    if (data.rootId === rootId && data.subject === subject && data.version === version) return card;
  }
  return null;
}

function stepName(task: Task): string {
  if (!task.planKey) return `#${task.id}`;
  return task.planKey.split(":").slice(1).join(":") || task.planKey;
}

function confirmedLabel(root: Task, subject: string): string {
  const confirmed = confirmedVersion(root, subject);
  return confirmed ? `v${confirmed.version}` : "the earlier version";
}

function cardBody(root: Task, subject: string, version: ResultVersion, reason: string, waits: StepWait[]): string {
  const waiting = waits.map((wait) => {
    const task = db().task(wait.taskId);
    return task ? stepName(task) : wait.taskId;
  });
  return [
    reason,
    "",
    versionLine(subject, version),
    `Last version you confirmed: ${confirmedLabel(root, subject)}.`,
    waiting.length ? `Waiting on this answer: ${waiting.join(", ")}.` : "No step is waiting on this answer yet.",
    "The other parts of this task keep going; nothing runs on the new version until you choose.",
  ].join("\n");
}

export interface ConfirmationInput {
  root: Task;
  subject: string;
  version: ResultVersion;
  reason: string;
  waits: StepWait[];
  now?: number;
}

/**
 * Opens or extends the one card for this subject and version.
 *
 * Several steps can be blocked by the same unconfirmed result; they share one question. A card for an
 * older version of the same subject is retired first — it can no longer be answered into an approval,
 * and leaving it on screen would offer the person a choice that does not apply any more.
 */
export function ensureConfirmation(input: ConfirmationInput): Card | null {
  const store = db();
  const now = input.now ?? Date.now();
  if (input.version.decision !== "unconfirmed") return null;
  const current = currentVersion(input.root, input.subject);
  if (!current || current.version !== input.version.version) return null;
  const existing = confirmationCard(input.root.id, input.subject, input.version.version);
  const ids = input.waits.map((wait) => wait.id);
  if (existing) {
    const known = (existing.data?.[CARD_WAITS] ?? "").split(",").filter(Boolean);
    const merged = [...new Set([...known, ...ids])];
    if (merged.length !== known.length) {
      const updated: Card = { ...existing, data: { ...(existing.data ?? {}), [CARD_WAITS]: merged.join(",") } };
      store.putCard(updated);
      for (const wait of input.waits) bindCard(wait, existing.id);
      return updated;
    }
    return existing;
  }
  retireConfirmation(input.root.id, input.subject, input.version.version, now);
  const first = input.waits[0];
  const taskId = first ? first.taskId : input.root.id;
  const card = openCard({
    taskId,
    kind: "approval",
    title: `Use ${partLabel(input.subject)} v${input.version.version}?`,
    body: cardBody(input.root, input.subject, input.version, input.reason, input.waits),
    options: [
      { id: "approve", label: `Use v${input.version.version}` },
      { id: "reject", label: `Keep ${confirmedLabel(input.root, input.subject)}` },
    ],
    allowText: false,
    data: {
      [CARD_ROOT]: input.root.id,
      [CARD_SUBJECT]: input.subject,
      [CARD_VERSION]: String(input.version.version),
      [CARD_WAITS]: ids.join(","),
    },
  });
  for (const wait of input.waits) bindCard(wait, card.id);
  store.ledger({
    taskId: input.root.id,
    runId: null,
    action: "autonomy.approval",
    initiator: "engine",
    device: null,
    detail: { cardId: card.id, subject: input.subject, version: input.version.version, waits: ids },
  });
  return card;
}

/** Retires every open card of this subject that asks about a different version. */
export function retireConfirmation(rootId: string, subject: string, exceptVersion: number, now = Date.now()): number {
  const store = db();
  let retired = 0;
  for (const card of store.cards({ open: true })) {
    const data = autonomyData(card);
    if (!data || data.rootId !== rootId || data.subject !== subject) continue;
    if (data.version === exceptVersion) continue;
    store.putCard({ ...card, status: "expired", answeredAt: now });
    retired += 1;
  }
  return retired;
}

function releaseAll(waitIds: string[], decision: "approved" | "rejected", version: number, reason: string, now: number): number {
  const wanted = new Set(waitIds);
  let released = 0;
  for (const { wait } of activeWaits()) {
    if (!wanted.has(wait.id)) continue;
    if (releaseWait({ wait, decision, version, reason, now })) released += 1;
  }
  return released;
}

/**
 * Handles one answer to a confirmation card.
 *
 * The answer is checked against the subject's current version before anything else happens. When the
 * record moved on, the card is retired, the refusal is recorded with both versions, and the current
 * version gets its own question — the person's earlier intent is not extended to a result they never
 * saw. Approving releases every step the card names, once. Rejecting answers the conflict: the version
 * is recorded as rejected, and the steps continue on the last confirmed version instead of asking
 * again.
 */
export function answerConfirmation(card: Card, option: string | null, text: string | null, actor: ConfirmationActor, now = Date.now()): void {
  const store = db();
  const data = autonomyData(card);
  if (!data) return;
  const root = store.task(data.rootId);
  if (!root) return;
  const current = currentVersion(root, data.subject);
  const answered = { subject: data.subject, version: data.version, option, cardId: card.id, text: text?.slice(0, 200) ?? null };
  if (!current || current.version !== data.version) {
    // The approval is for a version that is no longer the subject's current one. Nothing is released.
    store.ledger({
      taskId: data.rootId,
      runId: null,
      action: "autonomy.approval.stale",
      initiator: "person",
      device: actor.device,
      detail: { ...answered, currentVersion: current?.version ?? null, currentDecision: current?.decision ?? null },
    });
    store.putCard({ ...card, status: "expired", answeredAt: now });
    const task = card.taskId ? store.task(card.taskId) : null;
    const wait = task ? waitOf(task) : null;
    if (current && wait && wait.state === "waiting" && wait.subject === data.subject) {
      // Move the wait to the version that is actually current and ask about that one. The refused
      // answer released nothing, and the step is still parked.
      refreshConfirmation(root, wait, now);
    }
    return;
  }
  if (option === "reject") {
    decideVersion(data.rootId, data.subject, data.version, "rejected", now);
    store.ledger({ taskId: data.rootId, runId: null, action: "autonomy.approval.rejected", initiator: "person", device: actor.device, detail: answered });
    const fallback = confirmedVersion(root, data.subject);
    if (fallback) {
      // The rejection answers the conflict, not the work: the steps continue on the version the person
      // already confirmed, and the rejected version is not asked about again.
      const released = releaseAll(data.waitIds, "rejected", fallback.version, `you rejected ${partLabel(data.subject)} v${data.version}; continuing on v${fallback.version}`, now);
      store.ledger({
        taskId: data.rootId,
        runId: null,
        action: "autonomy.approval.fallback",
        initiator: "person",
        device: actor.device,
        detail: { subject: data.subject, rejected: data.version, version: fallback.version, released },
      });
      return;
    }
    // Nothing was confirmed before this version, so there is no safe version to run on. The steps stay
    // parked and the question is suppressed: repeating it would only re-ask a decided conflict.
    for (const { wait } of activeWaits()) {
      if (!data.waitIds.includes(wait.id)) continue;
      suppressWait(wait, `you rejected ${partLabel(data.subject)} v${data.version}; there is no confirmed version to continue on`, now);
    }
    return;
  }
  if (option !== "approve") return;
  decideVersion(data.rootId, data.subject, data.version, "confirmed", now);
  const released = releaseAll(data.waitIds, "approved", data.version, `you confirmed ${partLabel(data.subject)} v${data.version}`, now);
  store.ledger({
    taskId: data.rootId,
    runId: null,
    action: "autonomy.approval.approved",
    initiator: "person",
    device: actor.device,
    detail: { ...answered, released },
  });
  // The decision is what unblocks the step; what it does *not* fix is any result that was already
  // computed from an older version. Saying so once, where the decision was made, is what lets the
  // deliverable name the parts that still need a re-run instead of presenting them as current.
  const stale = staleResults(root, data.subject);
  if (stale.length) {
    const parts = stale.map((entry) => partLabel(entry.subject)).join(", ");
    const used = [...new Set(stale.map((entry) => `v${entry.usedInput.version}`))].join(", ");
    hostSay(`Still to re-run on ${partLabel(data.subject)} v${data.version}: ${parts} (computed from ${used}). The decision does not change what was already computed.`, data.rootId, "status");
  }
}

export interface RefreshResult {
  /** The card now asking about the subject's current version, when that version needs an answer. */
  card: Card | null;
  /** The wait after retargeting, or the same wait when it already named the current version. */
  wait: StepWait | null;
  /** True when the wait was moved from an older version to the current one. */
  retargeted: boolean;
}

/**
 * Brings one wait up to the subject's current version.
 *
 * This is the proactive half of the feature: a correction can land while an older version is still on
 * screen, and the record — not a clock or a reminder — says the question changed. The old card is
 * retired, the wait names the new version, and one new question is opened if the new version is still
 * unconfirmed. It reports whether anything moved so the caller can claim a one-time notice.
 */
export function refreshConfirmation(root: Task, wait: StepWait, now = Date.now()): RefreshResult {
  const current = currentVersion(root, wait.subject);
  if (!current) return { card: null, wait: null, retargeted: false };
  if (current.version === wait.version) {
    return { card: confirmationCard(root.id, wait.subject, wait.version), wait, retargeted: false };
  }
  const retired = retireConfirmation(root.id, wait.subject, current.version, now);
  const reason = waitReasonFor(wait.subject, current, confirmedVersion(root, wait.subject));
  const next = retargetWait(wait, current.version, reason, now);
  if (!next) return { card: null, wait: null, retargeted: false };
  db().ledger({
    taskId: root.id,
    runId: null,
    action: "autonomy.approval.invalidated",
    initiator: "engine",
    device: null,
    detail: { waitId: wait.id, subject: wait.subject, from: wait.version, to: current.version, retired },
  });
  const card = current.decision === "unconfirmed"
    ? ensureConfirmation({ root, subject: wait.subject, version: current, reason, waits: [next], now })
    : null;
  return { card, wait: next, retargeted: true };
}

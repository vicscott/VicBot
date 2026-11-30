import { db, newId } from "../store";
import type { Card, DecisionItem, DecisionOption, DecisionRow, DecisionView, Scope, Status, Task } from "../types";

/**
 * The person's decision queue.
 *
 * Open cards and tasks waiting on a person are derived from the record on every read; the queue
 * table only stores the person's order, their stars, and manual decisions they added themselves.
 * Reordering therefore can never hide a real bot question. Nothing here enters a prompt, a check,
 * an evidence bundle, or a citation: it is supervision metadata, not an input to the work.
 */

export const NEED_STATUS: Partial<Record<Status, string>> = {
  needs_route: "Waiting for you to pick a route",
  waiting_approval: "Waiting for your approval",
  waiting_input: "Waiting for your answer",
  blocked: "Blocked",
  failed: "Failed",
};

export const NEED_STATUSES = Object.keys(NEED_STATUS) as Status[];

export interface DecisionActor {
  device: string;
  scope: Scope;
}

/** Every cap is stated in the view rather than silently implying the queue is complete. */
const TASK_CAP = 300;
const MANUAL_CAP = 500;
const RECENT_CAP = 10;
/** Positions are renumbered in whole thousands after a move, leaving room for manual inserts. */
const STEP = 1000;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function contextOf(store: ReturnType<typeof db>, taskId: string | null): { taskId: string | null; rootId: string | null; rootTitle: string | null } {
  const task = taskId ? store.task(taskId) : null;
  if (!task) return { taskId: null, rootId: null, rootTitle: null };
  const root = store.task(task.rootId) ?? task;
  return { taskId: task.id, rootId: root.id, rootTitle: root.title };
}

function cardItem(store: ReturnType<typeof db>, card: Card): DecisionItem {
  const where = contextOf(store, card.taskId);
  return {
    key: `card:${card.id}`,
    kind: "card",
    ref: card.id,
    title: card.title,
    detail: card.body ?? "",
    options: card.options.map((o) => ({ id: o.id, label: o.label, ...(o.irreversible ? { irreversible: true } : {}) })),
    allowText: card.allowText,
    ...where,
    source: card.kind,
    important: false,
    position: card.createdAt,
    createdAt: card.createdAt,
    updatedAt: card.createdAt,
    decision: null,
  };
}

function statusItem(store: ReturnType<typeof db>, task: Task): DecisionItem {
  const where = contextOf(store, task.id);
  return {
    key: `task:${task.id}`,
    kind: "task",
    ref: task.id,
    title: task.statusReason ?? NEED_STATUS[task.status] ?? task.status,
    detail: task.title,
    options: [],
    allowText: false,
    ...where,
    source: task.status,
    important: false,
    // The task's last write, an approximation of when it started waiting. A person's move pins the
    // item, so later task writes no longer affect its place.
    position: task.updatedAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    decision: null,
  };
}

function manualItem(row: DecisionRow): DecisionItem {
  return {
    key: row.key,
    kind: "manual",
    ref: null,
    title: row.data.title?.trim() || "Untitled decision",
    detail: row.data.detail ?? "",
    options: row.data.options ?? [],
    allowText: true,
    taskId: null,
    rootId: null,
    rootTitle: null,
    source: "manual",
    important: row.priority > 0,
    position: row.position,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    decision: row.status === "open" ? null : (row.data.decision ?? null),
  };
}

/**
 * Everything waiting for the person, in the person's order. Important items come first; within a
 * group, position decides. Untouched derived items use their creation (card) or the task's last
 * write, so new needs append at the bottom until the person deliberately moves them.
 */
export function decisionsView(): DecisionView {
  const store = db();
  const cards = store.cards({ open: true });
  const cardTotal = store.openCardCount();
  // After you answer a question card it closes immediately, but the task stays `waiting_input`
  // until the worker consumes the queued answer. That is not another decision for you: do not
  // replace the answered card with a false "Waiting for your answer" status item.
  const answered = store.tasksWithQueuedAnswer();
  const waitingAll = store.tasksIn(NEED_STATUSES).filter((t) => !t.meta.mergedInto && !(t.status === "waiting_input" && answered.has(t.id)));
  // If the cap bites, keep the most recently changed waits; the view states that it is partial.
  const waiting = waitingAll.length > TASK_CAP ? [...waitingAll].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, TASK_CAP) : waitingAll;
  const manualRows = store.decisionRows({ status: "open", kind: "manual", limit: MANUAL_CAP });
  const manualTotal = store.decisionCount({ status: "open", kind: "manual" });

  const items: DecisionItem[] = cards.map((c) => cardItem(store, c));
  const withCard = new Set(items.map((i) => i.taskId).filter((id): id is string => !!id));
  for (const task of waiting) {
    // A task with a card is represented by the card. Checking the task itself avoids a duplicate
    // when its card fell outside the card-scan cap.
    if (withCard.has(task.id)) continue;
    if (store.cards({ taskId: task.id, open: true }).length) continue;
    items.push(statusItem(store, task));
  }
  for (const row of manualRows) items.push(manualItem(row));

  // Ask only about keys in this view: old overrides accumulate as cards and tasks resolve, and
  // loading every row would eventually let stale data crowd out a current mark.
  const derivedKeys = items.filter((i) => i.kind !== "manual").map((i) => i.key);
  const overrides = new Map(store.decisionRowsFor(derivedKeys).map((r) => [r.key, r]));
  for (const item of items) {
    if (item.kind === "manual") continue;
    const row = overrides.get(item.key);
    if (!row) continue;
    item.important = row.priority > 0;
    item.position = row.position;
  }
  items.sort((a, b) => Number(b.important) - Number(a.important) || a.position - b.position || a.createdAt - b.createdAt || a.key.localeCompare(b.key));

  const recent = store.recentDecisionRows(RECENT_CAP).map(manualItem);

  return {
    items,
    recent,
    truncated: cardTotal > cards.length || waitingAll.length > waiting.length || manualTotal > manualRows.length,
    basis:
      "Open cards and tasks waiting for a person, in your order, plus decisions you added. This queue is your metadata: it is never sent to a model, a check, or an evidence bundle. Reordering or starring cannot remove a real bot question.",
  };
}

function ledger(action: string, actor: DecisionActor, detail: Record<string, unknown>): void {
  db().ledger({ taskId: null, runId: null, action, initiator: "person", device: actor.device, detail });
}

/** An override row for a derived item, or the manual row itself. */
function rowFor(item: DecisionItem): DecisionRow {
  const existing = db().decisionRow(item.key);
  if (existing) {
    existing.status = "open";
    return existing;
  }
  return {
    key: item.key,
    kind: item.kind,
    ref: item.ref,
    status: "open",
    priority: item.important ? 1 : 0,
    position: item.position,
    data: {},
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export interface NewDecision {
  title: string;
  detail?: string;
  /** Labels from the person, in display order. Ids are assigned here. */
  options?: string[];
}

function cleanOptions(options: string[] | undefined): DecisionOption[] {
  return (options ?? [])
    .map((label) => label.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((label, i) => ({ id: `o${i + 1}`, label: clip(label, 120) }));
}

export function addDecision(input: NewDecision, actor: DecisionActor): DecisionView {
  const title = input.title.trim();
  if (!title) throw new Error("write what the decision is about");
  const view = decisionsView();
  const top = view.items.reduce((m, i) => Math.max(m, i.position), 0);
  const row: DecisionRow = {
    key: `manual:${newId()}`,
    kind: "manual",
    ref: null,
    status: "open",
    priority: 0,
    position: top + STEP,
    data: {
      title: clip(title, 200),
      detail: clip((input.detail ?? "").trim(), 4000),
      options: cleanOptions(input.options),
      decision: null,
      decidedAt: null,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  db().putDecisionRow(row);
  ledger("decision.add", actor, { key: row.key, title: row.data.title });
  return decisionsView();
}

export function setDecisionImportant(key: string, important: boolean, actor: DecisionActor): DecisionView {
  const view = decisionsView();
  const item = view.items.find((i) => i.key === key);
  if (!item) throw new Error("no such open decision");
  const row = rowFor(item);
  row.priority = important ? 1 : 0;
  db().putDecisionRow(row);
  db().pruneDerivedDecisions(view.items.filter((i) => i.kind !== "manual").map((i) => i.key));
  ledger("decision.important", actor, { key, important });
  return decisionsView();
}

/**
 * Move one step within its group. An unstarred item cannot cross into the starred group by moving:
 * stars are the explicit grouping, so the boundary is a no-op rather than a surprise unstar.
 * Positions are renumbered and pinned for every open item, so later defaults cannot interleave.
 */
export function moveDecision(key: string, direction: "up" | "down", actor: DecisionActor): DecisionView {
  const view = decisionsView();
  const index = view.items.findIndex((i) => i.key === key);
  if (index < 0) throw new Error("no such open decision");
  const item = view.items[index]!;
  const target = direction === "up" ? index - 1 : index + 1;
  const other = view.items[target];
  if (!other || other.important !== item.important) return view;

  const order = [...view.items];
  order.splice(index, 1);
  order.splice(target, 0, item);
  const rows = order.map((entry, i) => {
    const row = rowFor(entry);
    row.position = (i + 1) * STEP;
    row.priority = entry.important ? 1 : 0;
    return row;
  });
  db().putDecisionRows(rows);
  db().pruneDerivedDecisions(rows.filter((r) => r.kind !== "manual").map((r) => r.key));
  ledger("decision.move", actor, { key, direction });
  return decisionsView();
}

export function decideManual(key: string, decision: string, actor: DecisionActor): DecisionView {
  const store = db();
  const row = store.decisionRow(key);
  if (!row || row.kind !== "manual") throw new Error("no such manual decision");
  if (row.status !== "open") throw new Error("this decision is already closed");
  const text = decision.trim();
  if (!text) throw new Error("pick an option or write the decision");
  const option = row.data.options?.find((o) => o.id === text) ?? null;
  const label = option?.label ?? text;
  row.status = "decided";
  row.data = { ...row.data, option: option?.id ?? null, decision: clip(label, 2000), decidedAt: Date.now() };
  store.putDecisionRow(row);
  ledger("decision.decide", actor, { key, decision: row.data.decision });
  return decisionsView();
}

export function dismissManual(key: string, actor: DecisionActor): DecisionView {
  const store = db();
  const row = store.decisionRow(key);
  if (!row || row.kind !== "manual") throw new Error("no such manual decision");
  if (row.status !== "open") throw new Error("this decision is already closed");
  row.status = "dismissed";
  row.data = { ...row.data, option: null, decision: null, decidedAt: null };
  store.putDecisionRow(row);
  ledger("decision.dismiss", actor, { key });
  return decisionsView();
}

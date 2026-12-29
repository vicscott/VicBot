import { db, type Store } from "../store";
import { permissionDigest, type Grant } from "../context/scope";
import { statesChange } from "../recent-topic";
import type { ThreadRow } from "../types";
import type { Actor, IntakeOptions } from "../engine/tasks";

// Only the last explicit correction in a live channel. Never create a profile fact.
const active = new WeakMap<Store, Map<string, number>>();

/**
 * How long a correction stays the conversation's current one.
 *
 * The live map is per process, so a restart loses it. The transcript is the durable record of the
 * same correction: reading it back is what lets a question asked after a restart quote the person's
 * own words instead of answering "no opinion found". A day is long enough for that restart and
 * short enough that an old preference does not silently become today's.
 */
const CORRECTION_RETENTION_MS = 24 * 60 * 60_000;

export function correctionKey(grant: Grant, actor: Actor, opts: IntakeOptions, context: string | null, epoch: string | null) {
  return JSON.stringify([permissionDigest(grant), actor.device, actor.scope, opts.parallel ?? null, context, epoch]);
}

export function bindCorrection(key: string, row: ThreadRow) {
  if (row.author !== "person" || row.delivery !== "sent") return;
  const store = db();
  const map = active.get(store) ?? new Map<string, number>();
  map.delete(key);
  map.set(key, row.id);
  if (map.size > 128) map.delete(map.keys().next().value!);
  active.set(store, map);
}

function liveRow(row: ThreadRow | null, context: string | null, now: number): row is ThreadRow {
  return !!row &&
    row.taskId === context &&
    row.author === "person" &&
    row.delivery === "sent" &&
    !!row.text.trim() &&
    now - row.ts <= CORRECTION_RETENTION_MS &&
    !db().withdrawnBeforeDelivery([row]).has(row.id);
}

/** The same rule the live binding uses, applied to the durable rows after a restart. */
function correctionRow(row: ThreadRow | null, context: string | null, now: number): row is ThreadRow {
  return liveRow(row, context, now) && row.kind === "say" && statesChange(row.text);
}

/** The newest person correction in this conversation, read from the transcript when the live map is cold. */
function storedCorrection(context: string | null, now: number): ThreadRow | null {
  if (!context) return null;
  let rows: ThreadRow[] = [];
  try {
    rows = db().threadFor([context], 80);
  } catch {
    return null;
  }
  for (const row of rows.slice().reverse()) {
    if (correctionRow(row, context, now)) return row;
  }
  return null;
}

export function currentCorrection(key: string, context: string | null, reset = false) {
  const store = db();
  const map = active.get(store);
  if (reset) {
    map?.delete(key);
    return null;
  }
  const now = Date.now();
  const id = map?.get(key);
  const row = id ? store.threadRow(id) : null;
  if (liveRow(row, context, now)) return row;
  // No live binding (a restart, another process, or a correction that was recorded as memory rather
  // than as a profile answer) does not mean there was no correction. The transcript is durable.
  return storedCorrection(context, now);
}

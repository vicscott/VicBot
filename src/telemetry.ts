import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { COMPILED, HOME, VERSION } from "./config";
import { builtInIds, harnesses } from "./harness/registry";
import { db } from "./store";
import { telegramReady } from "./telegram-config";
import type { Run } from "./types";
import { wechatReady } from "./wechat-config";

/**
 * Anonymous usage statistics. Off until the person says yes, never sent when DO_NOT_TRACK=1 or
 * VICBOT_TELEMETRY=0, and limited to the fields in `TelemetryReport`: counts, versions, harness ids
 * and model names. Message text, prompts, titles, paths, device names, tokens and IP addresses are
 * never part of it; the receiving server derives a country from the connection and drops the IP.
 */
export interface TelemetryReport {
  schema: 1;
  installId: string;
  version: string;
  compiled: boolean;
  host: { os: string; osRelease: string; arch: string; cpus: number; memoryGb: number; runtime: string };
  period: { from: number; to: number };
  devices: { paired: number; active: number; full: number; standard: number; notify: number };
  channels: { telegram: boolean; wechat: boolean };
  /** Third-party plugin ids are not sent; they count toward `plugins`. */
  harnesses: { id: string; version: string | null; available: boolean }[];
  plugins: number;
  runs: { harness: string; model: string | null; runs: number; pass: number; fail: number; other: number; minutes: number; input: number; output: number; cacheRead: number; cost: number }[];
  tasks: { created: number; done: number; failed: number; blocked: number; cancelled: number };
}

export interface TelemetryState {
  /** null until the person answers. */
  enabled: boolean | null;
  installId: string;
  lastSentAt: number | null;
  askedAt: number | null;
}

export type TelemetrySink = (report: TelemetryReport) => Promise<void>;

const DAY_MS = 24 * 60 * 60 * 1000;
const file = () => process.env.VICBOT_TELEMETRY_STATE ?? join(HOME, "telemetry.json");

/**
 * The project's collector (the Worker in telemetry/). Empty until it is deployed; then set this to
 * its https://…/v1/report URL. VICBOT_TELEMETRY_URL overrides it, and an empty override disables it.
 */
export const DEFAULT_TELEMETRY_URL = "";

/** Where reports go. Empty means nowhere: nothing is sent and nobody is asked. */
export function telemetryUrl(): string {
  return process.env.VICBOT_TELEMETRY_URL ?? DEFAULT_TELEMETRY_URL;
}

/** An environment opt-out wins over any stored answer. */
export function telemetryBlocked(): boolean {
  return process.env.DO_NOT_TRACK === "1" || process.env.VICBOT_TELEMETRY === "0";
}

export function readTelemetryState(): TelemetryState {
  try {
    const raw = JSON.parse(readFileSync(file(), "utf8")) as Partial<TelemetryState>;
    if (typeof raw.installId === "string" && /^[0-9a-f-]{36}$/.test(raw.installId)) {
      return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : null,
        installId: raw.installId,
        lastSentAt: typeof raw.lastSentAt === "number" ? raw.lastSentAt : null,
        askedAt: typeof raw.askedAt === "number" ? raw.askedAt : null,
      };
    }
  } catch {}
  const fresh: TelemetryState = { enabled: null, installId: crypto.randomUUID(), lastSentAt: null, askedAt: null };
  writeTelemetryState(fresh);
  return fresh;
}

function writeTelemetryState(state: TelemetryState): void {
  const path = file();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function setTelemetry(enabled: boolean): TelemetryState {
  const state = { ...readTelemetryState(), enabled };
  writeTelemetryState(state);
  return state;
}

function markAsked(now = Date.now()): void {
  writeTelemetryState({ ...readTelemetryState(), askedAt: now });
}

function bucket(outcome: string | null): "pass" | "fail" | "other" {
  if (outcome === "pass") return "pass";
  if (!outcome || outcome === "fail" || outcome.endsWith("error") || ["budget", "cost", "time", "usage", "auth", "loop"].includes(outcome)) return "fail";
  return "other";
}

const round = (n: number, places = 4) => Math.round(n * 10 ** places) / 10 ** places;

/** The exact report that would be sent now; `vic telemetry preview` prints it. */
export function buildTelemetryReport(now = Date.now(), state = readTelemetryState()): TelemetryReport {
  const from = state.lastSentAt ?? now - DAY_MS;
  const store = db();
  const builtIn = new Set(builtInIds());
  const loaded = harnesses();
  const name = (id: string) => (builtIn.has(id) ? id : "plugin");

  const runRows = store.db
    .query("SELECT data FROM runs WHERE status = 'ended' AND json_extract(data, '$.endedAt') >= ? AND json_extract(data, '$.endedAt') < ?")
    .all(from, now) as { data: string }[];
  const groups = new Map<string, TelemetryReport["runs"][number]>();
  for (const row of runRows) {
    const run = JSON.parse(row.data) as Run;
    const harness = name(run.harness);
    const model = run.model ?? null;
    const key = `${harness}\u0000${model ?? ""}`;
    const g = groups.get(key) ?? { harness, model, runs: 0, pass: 0, fail: 0, other: 0, minutes: 0, input: 0, output: 0, cacheRead: 0, cost: 0 };
    g.runs += 1;
    g[bucket(run.outcome)] += 1;
    if (run.endedAt) g.minutes += Math.max(0, run.endedAt - run.startedAt) / 60_000;
    g.input += run.usage?.input ?? 0;
    g.output += run.usage?.output ?? 0;
    g.cacheRead += run.usage?.cacheRead ?? 0;
    if (Number.isFinite(run.usage?.cost)) g.cost += run.usage.cost;
    groups.set(key, g);
  }

  const taskRows = store.db
    .query("SELECT status, json_extract(data, '$.createdAt') AS created FROM tasks WHERE updated_at >= ?")
    .all(from) as { status: string; created: number | null }[];
  const tasks = { created: 0, done: 0, failed: 0, blocked: 0, cancelled: 0 };
  for (const t of taskRows) {
    if (t.created !== null && t.created >= from && t.created < now) tasks.created += 1;
    if (t.status === "done" || t.status === "failed" || t.status === "blocked" || t.status === "cancelled") tasks[t.status] += 1;
  }

  const devices = store.devices().filter((d) => !d.revoked);
  return {
    schema: 1,
    installId: state.installId,
    version: VERSION,
    compiled: COMPILED,
    host: { os: platform(), osRelease: release(), arch: arch(), cpus: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30), runtime: `bun ${Bun.version}` },
    period: { from, to: now },
    devices: {
      paired: devices.length,
      active: devices.filter((d) => (d.lastSeen ?? 0) >= from).length,
      full: devices.filter((d) => d.scope === "full").length,
      standard: devices.filter((d) => d.scope === "standard").length,
      notify: devices.filter((d) => d.scope === "notify").length,
    },
    channels: { telegram: telegramReady(), wechat: wechatReady() },
    harnesses: loaded.filter((h) => builtIn.has(h.manifest.id)).map((h) => ({ id: h.manifest.id, version: h.version?.slice(0, 40) ?? null, available: h.available })),
    plugins: loaded.filter((h) => !builtIn.has(h.manifest.id)).length,
    runs: [...groups.values()].map((g) => ({ ...g, minutes: round(g.minutes, 2), cost: round(g.cost) })),
    tasks,
  };
}

async function postReport(report: TelemetryReport): Promise<void> {
  const url = telemetryUrl();
  if (!url) throw new Error("no telemetry endpoint is configured");
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": `VicBot/${VERSION}` },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`telemetry endpoint answered ${res.status}`);
}

let sink: TelemetrySink | null = null;

/** Replaces where reports go, for example a hosted product's own collector. null restores the default. */
export function setTelemetrySink(next: TelemetrySink | null): void {
  sink = next;
}

/** True when a report can go anywhere: a custom sink or a configured endpoint. */
export function telemetryConfigured(): boolean {
  return !!sink || !!telemetryUrl();
}

export function telemetryStatus() {
  const state = readTelemetryState();
  const configured = telemetryConfigured();
  const blocked = telemetryBlocked();
  return { enabled: state.enabled, active: state.enabled === true && configured && !blocked, blocked, configured, installId: state.installId, lastSentAt: state.lastSentAt };
}

let sending = false;

/** Sends at most one report a day. Failures are silent and retried on a later tick. */
export async function telemetryTick(now = Date.now()): Promise<boolean> {
  if (sending || telemetryBlocked() || !telemetryConfigured()) return false;
  const state = readTelemetryState();
  if (state.enabled !== true) return false;
  if (state.lastSentAt !== null && now - state.lastSentAt < DAY_MS) return false;
  sending = true;
  try {
    await (sink ?? postReport)(buildTelemetryReport(now, state));
    writeTelemetryState({ ...readTelemetryState(), lastSentAt: now });
    return true;
  } catch {
    return false;
  } finally {
    sending = false;
  }
}

/** True once: when reports could be sent and the person has never been asked. */
export function shouldAskTelemetry(): boolean {
  if (telemetryBlocked() || !telemetryConfigured()) return false;
  const state = readTelemetryState();
  if (state.enabled !== null || state.askedAt !== null) return false;
  markAsked();
  return true;
}

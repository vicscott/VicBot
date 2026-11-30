/**
 * VicBot's telemetry collector: a Cloudflare Worker backed by D1.
 *
 * POST /v1/report  accepts one VicBot TelemetryReport (schema 1). Every field is validated and the
 *                  stored record is rebuilt from the known fields, so a client cannot store anything
 *                  else. The IP address is never stored; only Cloudflare's country code is kept.
 *                  One report per install per 6 hours; extra reports are acknowledged and dropped.
 * GET  /v1/summary aggregates for the last N days (default 30). Needs `Authorization: Bearer ADMIN_TOKEN`.
 */

interface D1Result<T> {
  results: T[];
}
interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<D1Result<T>>;
  run(): Promise<{ meta: { last_row_id: number } }>;
}
interface D1Database {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<unknown>;
}
interface Env {
  DB: D1Database;
  ADMIN_TOKEN?: string;
}

const MAX_BODY = 32 * 1024;
const MIN_GAP_MS = 6 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9._\/:@+-]{1,80}$/;

type Json = Record<string, unknown>;

class Invalid extends Error {}

const obj = (v: unknown, name: string): Json => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Invalid(`${name} must be an object`);
  return v as Json;
};
const num = (v: unknown, name: string, max = 1e12): number => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) throw new Invalid(`${name} must be a number`);
  return v;
};
const int = (v: unknown, name: string, max = 1e12): number => Math.round(num(v, name, max));
const bool = (v: unknown, name: string): boolean => {
  if (typeof v !== "boolean") throw new Invalid(`${name} must be a boolean`);
  return v;
};
const token = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !TOKEN.test(v)) throw new Invalid(`${name} is not a short identifier`);
  return v;
};
const maybeToken = (v: unknown, name: string): string | null => (v === null || v === undefined ? null : token(v, name));
const list = (v: unknown, name: string, max: number): unknown[] => {
  if (!Array.isArray(v) || v.length > max) throw new Invalid(`${name} must be a list of at most ${max}`);
  return v;
};

/** Rebuilds a report from the allowlisted fields; anything else in the body is discarded. */
function clean(body: unknown) {
  const r = obj(body, "report");
  if (r.schema !== 1) throw new Invalid("unsupported schema");
  if (typeof r.installId !== "string" || !UUID.test(r.installId)) throw new Invalid("installId must be a UUID");
  const host = obj(r.host, "host");
  const period = obj(r.period, "period");
  const devices = obj(r.devices, "devices");
  const channels = obj(r.channels, "channels");
  const tasks = obj(r.tasks, "tasks");
  return {
    schema: 1,
    installId: r.installId,
    version: token(r.version, "version"),
    compiled: bool(r.compiled, "compiled"),
    host: {
      os: token(host.os, "host.os"),
      osRelease: token(host.osRelease, "host.osRelease"),
      arch: token(host.arch, "host.arch"),
      cpus: int(host.cpus, "host.cpus", 4096),
      memoryGb: int(host.memoryGb, "host.memoryGb", 65536),
      runtime: typeof host.runtime === "string" && /^bun [0-9A-Za-z.+-]{1,40}$/.test(host.runtime) ? host.runtime : "unknown",
    },
    period: { from: int(period.from, "period.from", 1e14), to: int(period.to, "period.to", 1e14) },
    devices: {
      paired: int(devices.paired, "devices.paired", 1e4),
      active: int(devices.active, "devices.active", 1e4),
      full: int(devices.full, "devices.full", 1e4),
      standard: int(devices.standard, "devices.standard", 1e4),
      notify: int(devices.notify, "devices.notify", 1e4),
    },
    channels: { telegram: bool(channels.telegram, "channels.telegram"), wechat: bool(channels.wechat, "channels.wechat") },
    harnesses: list(r.harnesses, "harnesses", 50).map((h, i) => {
      const x = obj(h, `harnesses[${i}]`);
      return { id: token(x.id, "harness id"), version: typeof x.version === "string" ? x.version.slice(0, 40) : null, available: bool(x.available, "harness available") };
    }),
    plugins: int(r.plugins, "plugins", 1000),
    runs: list(r.runs, "runs", 200).map((g, i) => {
      const x = obj(g, `runs[${i}]`);
      return {
        harness: token(x.harness, "run harness"),
        model: maybeToken(x.model, "run model"),
        runs: int(x.runs, "runs"),
        pass: int(x.pass, "pass"),
        fail: int(x.fail, "fail"),
        other: int(x.other, "other"),
        minutes: num(x.minutes, "minutes"),
        input: int(x.input, "input"),
        output: int(x.output, "output"),
        cacheRead: int(x.cacheRead, "cacheRead"),
        cost: num(x.cost, "cost", 1e7),
      };
    }),
    tasks: {
      created: int(tasks.created, "tasks.created"),
      done: int(tasks.done, "tasks.done"),
      failed: int(tasks.failed, "tasks.failed"),
      blocked: int(tasks.blocked, "tasks.blocked"),
      cancelled: int(tasks.cancelled, "tasks.cancelled"),
    },
  };
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function report(req: Request, env: Env): Promise<Response> {
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return json({ error: "too large" }, 413);
  const text = await req.text();
  if (text.length > MAX_BODY) return json({ error: "too large" }, 413);
  let data;
  try {
    data = clean(JSON.parse(text));
  } catch (err) {
    return json({ error: err instanceof Invalid ? err.message : "invalid JSON" }, 400);
  }
  const now = Date.now();
  const last = await env.DB.prepare("SELECT received_at FROM reports WHERE install_id = ? ORDER BY received_at DESC LIMIT 1").bind(data.installId).first<{ received_at: number }>();
  if (last && now - last.received_at < MIN_GAP_MS) return json({ ok: true, stored: false });
  const country = (req as Request & { cf?: { country?: string } }).cf?.country ?? null;
  const inserted = await env.DB.prepare("INSERT INTO reports (received_at, install_id, version, os, arch, country, payload) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(now, data.installId, data.version, data.host.os, data.host.arch, country && /^[A-Z]{2}$/.test(country) ? country : null, JSON.stringify(data))
    .run();
  const id = inserted.meta.last_row_id;
  if (data.runs.length) {
    await env.DB.batch(
      data.runs.map((g) =>
        env.DB.prepare("INSERT INTO runs (report_id, received_at, harness, model, runs, pass, fail, minutes, input, output, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(id, now, g.harness, g.model, g.runs, g.pass, g.fail, g.minutes, g.input, g.output, g.cost),
      ),
    );
  }
  return json({ ok: true, stored: true });
}

function authorized(req: Request, env: Env): boolean {
  const want = env.ADMIN_TOKEN;
  const got = req.headers.get("authorization") ?? "";
  if (!want || got.length !== want.length + 7) return false;
  let diff = 0;
  const expected = `Bearer ${want}`;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

async function summary(req: Request, env: Env): Promise<Response> {
  if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
  const days = Math.min(365, Math.max(1, Number(new URL(req.url).searchParams.get("days") ?? 30) || 30));
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  const q = <T>(sql: string) => env.DB.prepare(sql).bind(since).all<T>().then((r) => r.results);
  const [installs, versions, systems, countries, agents] = await Promise.all([
    q<{ installs: number; reports: number }>("SELECT COUNT(DISTINCT install_id) AS installs, COUNT(*) AS reports FROM reports WHERE received_at >= ?"),
    q("SELECT version, COUNT(DISTINCT install_id) AS installs FROM reports WHERE received_at >= ? GROUP BY version ORDER BY installs DESC"),
    q("SELECT os, arch, COUNT(DISTINCT install_id) AS installs FROM reports WHERE received_at >= ? GROUP BY os, arch ORDER BY installs DESC"),
    q("SELECT country, COUNT(DISTINCT install_id) AS installs FROM reports WHERE received_at >= ? GROUP BY country ORDER BY installs DESC"),
    q("SELECT harness, model, SUM(runs) AS runs, SUM(pass) AS pass, SUM(fail) AS fail, ROUND(SUM(minutes), 1) AS minutes, SUM(input) AS input, SUM(output) AS output, ROUND(SUM(cost), 2) AS cost FROM runs WHERE received_at >= ? GROUP BY harness, model ORDER BY runs DESC"),
  ]);
  return json({ days, ...installs[0], versions, systems, countries, agents });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method === "POST" && pathname === "/v1/report") return report(req, env);
    if (req.method === "GET" && pathname === "/v1/summary") return summary(req, env);
    return json({ error: "not found" }, 404);
  },
};

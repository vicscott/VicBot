/**
 * A self-hosted telemetry collector for a small Linux host.
 *
 * It intentionally reuses the Cloudflare Worker's request handler and schema so both
 * deployments accept exactly the same reports. The only adapter here is a tiny D1-shaped
 * facade over bun:sqlite plus an HTTP listener bound to loopback for Caddy.
 */
import { Database, type Statement } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import worker from "./src/index";

type BindValue = string | number | bigint | boolean | null | Uint8Array;

interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { last_row_id: number } }>;
}

class SqliteStatement implements D1StatementLike {
  private values: unknown[] = [];

  constructor(private readonly statement: Statement) {}

  bind(...values: unknown[]): D1StatementLike {
    this.values = values;
    return this;
  }

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...(this.values as BindValue[])) as T | null | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.statement.all(...(this.values as BindValue[])) as T[] };
  }

  async run(): Promise<{ meta: { last_row_id: number } }> {
    return this.runSync();
  }

  runSync(): { meta: { last_row_id: number } } {
    const result = this.statement.run(...(this.values as BindValue[]));
    return { meta: { last_row_id: Number(result.lastInsertRowid) } };
  }
}

class SqliteD1 {
  constructor(private readonly database: Database) {}

  prepare(sql: string): SqliteStatement {
    return new SqliteStatement(this.database.prepare(sql));
  }

  batch(statements: SqliteStatement[]): void {
    this.database.transaction(() => {
      for (const statement of statements) statement.runSync();
    })();
  }
}

const host = process.env.VICBOT_TELEMETRY_HOST ?? "127.0.0.1";
const port = Number(process.env.VICBOT_TELEMETRY_PORT ?? 8787);
const dbPath = process.env.VICBOT_TELEMETRY_DB ?? join(process.env.VICBOT_HOME ?? "/var/lib/vicbot-telemetry", "telemetry.db");

mkdirSync(dirname(dbPath), { recursive: true });
const database = new Database(dbPath, { create: true });
database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
database.exec(readFileSync(join(import.meta.dir, "schema.sql"), "utf8"));

const env = {
  DB: new SqliteD1(database),
  ADMIN_TOKEN: process.env.ADMIN_TOKEN,
};

const buckets = new Map<string, { count: number; resetAt: number }>();
const MAX_REQUESTS_PER_MINUTE = Number(process.env.VICBOT_TELEMETRY_RATE_LIMIT ?? 60);

function clientIp(req: Request, server: Bun.Server<unknown>): string {
  // Caddy appends the peer it saw; use the last hop so a client-supplied prefix cannot choose
  // its own rate-limit bucket.
  const forwarded = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return forwarded || server.requestIP(req)?.address || "unknown";
}

function allowed(ip: string, now = Date.now()): boolean {
  const prior = buckets.get(ip);
  if (!prior || prior.resetAt <= now) {
    buckets.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (prior.count >= MAX_REQUESTS_PER_MINUTE) return false;
  prior.count += 1;
  if (buckets.size > 10_000) {
    for (const [key, value] of buckets) if (value.resetAt <= now) buckets.delete(key);
  }
  return true;
}

const respond = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

const server = Bun.serve({
  hostname: host,
  port,
  fetch(req, bunServer) {
    const { pathname } = new URL(req.url);
    if (pathname === "/healthz") return respond({ ok: true, service: "vicbot-telemetry", time: Date.now() });
    if (pathname === "/v1/report" && req.method === "POST" && !allowed(clientIp(req, bunServer))) {
      return respond({ error: "too many requests" }, 429);
    }
    return worker.fetch(req, env);
  },
});

console.log(`vicbot-telemetry listening on http://${host}:${server.port} (db ${dbPath})`);

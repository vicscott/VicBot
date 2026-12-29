/**
 * The experiment's own total, enforced before every request.
 *
 * A daily cap is a budget for a machine and it admits again after midnight; a per-run reservation
 * bounds one run. Neither is a total for one experiment made of many runs, retries and cancellations.
 * This ledger is that total, and it is the only thing in this repository that can refuse the *next*
 * request because the experiment has spent what it was allowed.
 *
 * What it can and cannot promise, stated here because the distinction is the point:
 *
 * - It bounds **what this repository admits**. A request is refused before it is sent when
 *   `spent + this request's ceiling` would cross the total. Nothing is sent, so nothing is billed.
 * - It bounds a request by the **ceiling the caller states**. A request whose price is unknown has no
 *   ceiling, and is refused: an unbounded request cannot be totalled.
 * - It cannot bound what a provider bills for a request already sent. A harness can under-report, a
 *   provider can charge more than the harness reported, and a bill can arrive after the experiment
 *   looks finished. Those arrive as `bill()` lines and true-ups; the ledger then records the overage,
 *   marks the experiment breached and refuses every later request. The excess already spent stays
 *   spent — this is a control on the next request, not a reversal of the last one.
 *
 * Durability: a SQLite file, one row per request, every mutation in `BEGIN IMMEDIATE`. Two processes
 * pointing at one ledger therefore cannot both take the last of the total, a retry cannot hold twice,
 * and a restart in mid-flight leaves the hold in place — an unresolved request keeps its ceiling
 * reserved at the *higher* of what it reserved and what it reported, exactly like an orphaned run.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const EPS = 1e-9;
const MAX_USD = 1_000_000;

const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

/** A dollar amount this ledger will accept as a ceiling or a charge. */
function amount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_USD) return null;
  return round6(value);
}

export type RequestState = "held" | "settled" | "released";

export interface RequestRecord {
  requestId: string;
  state: RequestState;
  /** The ceiling the request was admitted with. */
  reservedUsd: number;
  /** What was charged at settlement; zero while held. */
  chargedUsd: number;
  /** False when the report was missing, partial or cost-silent: the charge is a ceiling, not a bill. */
  complete: boolean;
  /** How far the reported charge went past the ceiling. Never negative. */
  overReserveUsd: number;
  /** When the reservation was taken. */
  at: number;
  /** When the request was settled; null while held or released. */
  settledAt: number | null;
}

export interface BillRecord {
  reference: string;
  usd: number;
  at: number;
  note: string | null;
}

export interface LedgerState {
  totalUsd: number;
  /** Settled charges, before any bill. */
  chargedUsd: number;
  /** Ceilings of unresolved requests. They occupy quota until settled or released. */
  heldUsd: number;
  /** Bill lines, matched and unmatched. */
  billedUsd: number;
  /**
   * The conservative total: per request `max(charged, bill)` plus unmatched bills plus held ceilings.
   * A later bill never refunds an earlier charge, and an unreported request never frees its ceiling.
   */
  spentUsd: number;
  /** What a new request may still reserve. Never negative. */
  remainingUsd: number;
  /** How far `spentUsd` went past the total. */
  overageUsd: number;
  breached: boolean;
  closed: boolean;
  requests: number;
  held: number;
  unconfirmed: number;
  /** Requests that are still occupying quota, newest first. */
  unresolved: string[];
}

export type RefusalReason =
  | "total"
  | "closed"
  | "unknown-price"
  | "invalid-amount"
  | "duplicate-amount"
  | "unknown-request"
  | "released";

export interface ReserveResult {
  ok: boolean;
  reason: "ok" | RefusalReason;
  detail: string;
  requestId: string;
  /** The ceiling now held for this request; null on a refusal. */
  reserveUsd: number | null;
  /** True when this call found an existing reservation and changed nothing. */
  duplicate: boolean;
  /**
   * True only when this call created the hold. A caller that may *execute* a request must require it:
   * a retry, a replay after a settlement or a call on a closed experiment all leave it false.
   */
  fresh: boolean;
  /** The request's own row state after this call, or null when it has none. */
  requestState: RequestState | null;
  state: LedgerState;
}

export interface SettleResult {
  ok: boolean;
  reason: "ok" | RefusalReason;
  detail: string;
  requestId: string;
  chargedUsd: number;
  /** True when the charged amount is a ceiling (missing or partial report), not a bill. */
  unconfirmed: boolean;
  /** True when this call found the request already settled and changed nothing. */
  duplicate: boolean;
  state: LedgerState;
}

export interface ReleaseResult {
  ok: boolean;
  reason: "ok" | RefusalReason;
  detail: string;
  requestId: string;
  duplicate: boolean;
  state: LedgerState;
}

export interface BillResult {
  ok: boolean;
  reason: "ok" | RefusalReason;
  detail: string;
  reference: string;
  /** True when the reference was already on file: a duplicated bill line is counted once. */
  duplicate: boolean;
  /** The overage this line created, if it made the experiment spend more than its total. */
  overageUsd: number;
  state: LedgerState;
}

export interface LedgerOptions {
  /** The most this experiment may spend in total. Required: there is no default and no limit by omission. */
  totalUsd: number;
}

interface RequestRow {
  request_id: string;
  state: string;
  reserved_usd: number;
  charged_usd: number;
  complete: number;
  over_reserve_usd: number;
  at: number;
  settled_at: number | null;
}

interface BillRow {
  reference: string;
  usd: number;
  at: number;
  note: string | null;
}

/**
 * One experiment's ledger. Opening an existing file resumes it; the total on disk wins, so a caller
 * cannot raise the ceiling by passing a larger one to a second process.
 */
export class ExperimentLedger {
  private readonly db: Database;

  private constructor(
    readonly path: string,
    db: Database,
  ) {
    this.db = db;
  }

  static open(path: string, options: LedgerOptions): ExperimentLedger {
    const total = amount(options.totalUsd);
    if (total === null || total <= 0) {
      throw new Error(`an experiment needs a positive total in dollars, not ${String(options.totalUsd)}`);
    }
    mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path, { create: true, strict: true });
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS experiment (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        total_usd REAL NOT NULL,
        closed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS request (
        request_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        reserved_usd REAL NOT NULL,
        charged_usd REAL NOT NULL DEFAULT 0,
        complete INTEGER NOT NULL DEFAULT 1,
        over_reserve_usd REAL NOT NULL DEFAULT 0,
        at INTEGER NOT NULL,
        settled_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS bill (
        reference TEXT PRIMARY KEY,
        usd REAL NOT NULL,
        at INTEGER NOT NULL,
        note TEXT
      );
      PRAGMA user_version = 1;
    `);
    db.query("INSERT INTO experiment (id, total_usd, closed, created_at) VALUES (1, $total, 0, $now) ON CONFLICT(id) DO NOTHING").run({
      total: total,
      now: Date.now(),
    });
    // A stored total that is not a positive amount is corruption, not a default: refuse to guess.
    const stored = db.query("SELECT total_usd FROM experiment WHERE id = 1").get() as { total_usd: number } | null;
    if (!stored || amount(stored.total_usd) === null || stored.total_usd <= 0) {
      db.close();
      throw new Error(`the ledger at ${path} has no readable total; refusing to invent one`);
    }
    return new ExperimentLedger(path, db);
  }

  /** Closes this handle. The file keeps every row: another process resumes from it unchanged. */
  dispose(): void {
    try {
      this.db.close();
    } catch {}
  }

  /** One write transaction. The decision and the row it produces share it. */
  private write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  private total(): number {
    const row = this.db.query("SELECT total_usd FROM experiment WHERE id = 1").get() as { total_usd: number } | null;
    if (!row) throw new Error("the ledger has no experiment row");
    return row.total_usd;
  }

  private closedFlag(): boolean {
    const row = this.db.query("SELECT closed FROM experiment WHERE id = 1").get() as { closed: number } | null;
    return row ? row.closed === 1 : false;
  }

  requests(): RequestRecord[] {
    const rows = this.db.query("SELECT * FROM request ORDER BY at ASC, request_id ASC").all() as RequestRow[];
    return rows.map((row) => ({
      requestId: row.request_id,
      state: row.state as RequestState,
      reservedUsd: row.reserved_usd,
      chargedUsd: row.charged_usd,
      complete: row.complete === 1,
      overReserveUsd: row.over_reserve_usd,
      at: row.at,
      settledAt: row.settled_at,
    }));
  }

  bills(): BillRecord[] {
    const rows = this.db.query("SELECT * FROM bill ORDER BY at ASC, reference ASC").all() as BillRow[];
    return rows.map((row) => ({ reference: row.reference, usd: row.usd, at: row.at, note: row.note }));
  }

  private requestRow(requestId: string): RequestRow | null {
    return (this.db.query("SELECT * FROM request WHERE request_id = $id").get({ id: requestId }) as RequestRow | null) ?? null;
  }

  /**
   * The conservative total. For each request the charge is the greater of what was settled and what
   * the bill says for that reference; an unmatched bill is added whole; an unresolved request adds its
   * ceiling. Read inside the caller's transaction.
   */
  private compute(): LedgerState {
    const requests = this.requests();
    const bills = this.bills();
    const billedBy = new Map<string, number>();
    for (const bill of bills) billedBy.set(bill.reference, (billedBy.get(bill.reference) ?? 0) + bill.usd);
    let charged = 0;
    let held = 0;
    let matchedBilled = 0;
    let spent = 0;
    let unconfirmed = 0;
    const unresolved: string[] = [];
    const counted = new Set<string>();
    for (const request of requests) {
      const bill = billedBy.get(request.requestId) ?? 0;
      // Every bill line that names a request on file is billed money, whatever state the request is in.
      if (bill > 0) matchedBilled += bill;
      counted.add(request.requestId);
      if (request.state === "settled") {
        charged += request.chargedUsd;
        if (!request.complete) unconfirmed += 1;
        spent += Math.max(request.chargedUsd, bill);
      } else if (request.state === "held") {
        held += request.reservedUsd;
        unresolved.push(request.requestId);
        spent += Math.max(request.reservedUsd, bill);
      } else {
        // Released: the request never started, so it holds nothing. A bill for a released reference is
        // still money the provider says it took, and is counted rather than argued with.
        spent += bill;
      }
    }
    let unmatchedBilled = 0;
    for (const [reference, usd] of billedBy) if (!counted.has(reference)) unmatchedBilled += usd;
    spent += unmatchedBilled;
    const totalUsd = this.total();
    const spentUsd = round6(spent);
    const overageUsd = round6(Math.max(0, spentUsd - totalUsd));
    return {
      totalUsd,
      chargedUsd: round6(charged),
      heldUsd: round6(held),
      billedUsd: round6(matchedBilled + unmatchedBilled),
      spentUsd,
      remainingUsd: round6(Math.max(0, totalUsd - spentUsd)),
      overageUsd,
      breached: spentUsd > totalUsd + EPS,
      closed: this.closedFlag(),
      requests: requests.length,
      held: unresolved.length,
      unconfirmed,
      unresolved: unresolved.reverse(),
    };
  }

  state(): LedgerState {
    return this.compute();
  }

  /**
   * Takes this request's ceiling out of the total, or refuses it.
   *
   * The check and the insert are one transaction, so the last of the total goes to exactly one caller
   * even when two processes ask at the same instant. A retry for a request already on file returns the
   * hold it already has: it can neither take a second share nor enlarge the first, because a retry that
   * could raise its own ceiling would be a way around the total.
   */
  reserve(input: { requestId: string; maxUsd: unknown; at?: number }): ReserveResult {
    const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
    if (!requestId) throw new Error("a reservation needs a request id");
    return this.write((): ReserveResult => {
      const existing = this.requestRow(requestId);
      const state = this.compute();
      if (existing && (existing.state === "held" || existing.state === "settled")) {
        return {
          ok: true,
          reason: "ok",
          detail:
            existing.state === "settled"
              ? "this request was already settled; the row is unchanged and a retry cannot spend again"
              : "this request already holds a share; the row is unchanged and a retry cannot take more",
          requestId,
          reserveUsd: existing.reserved_usd,
          duplicate: true,
          // The hold exists already: this call authorised nothing new, so nothing may run again.
          fresh: false,
          requestState: existing.state as RequestState,
          state,
        };
      }
      const ceiling = amount(input.maxUsd);
      if (ceiling === null) {
        return {
          ok: false,
          reason: "unknown-price",
          detail: `this request has no usable ceiling (${String(input.maxUsd)}), so the experiment total cannot bound it`,
          requestId,
          reserveUsd: null,
          duplicate: false,
          fresh: false,
          requestState: existing ? (existing.state as RequestState) : null,
          state,
        };
      }
      if (state.closed) {
        return {
          ok: false,
          reason: "closed",
          detail: "this experiment is closed; no further request may reserve from its total",
          requestId,
          reserveUsd: null,
          duplicate: false,
          fresh: false,
          requestState: existing ? (existing.state as RequestState) : null,
          state,
        };
      }
      if (state.spentUsd + ceiling > state.totalUsd + EPS) {
        return {
          ok: false,
          reason: "total",
          detail: `$${ceiling.toFixed(4)} does not fit: the experiment has $${state.totalUsd.toFixed(4)} in total, $${state.spentUsd.toFixed(4)} spent or held, $${state.remainingUsd.toFixed(4)} left`,
          requestId,
          reserveUsd: null,
          duplicate: false,
          fresh: false,
          requestState: existing ? (existing.state as RequestState) : null,
          state,
        };
      }
      const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
      this.db
        .query(
          "INSERT INTO request (request_id, state, reserved_usd, charged_usd, complete, over_reserve_usd, at, settled_at) VALUES ($id, 'held', $reserve, 0, 1, 0, $at, NULL) ON CONFLICT(request_id) DO UPDATE SET state = 'held', reserved_usd = excluded.reserved_usd, charged_usd = 0, complete = 1, over_reserve_usd = 0, at = excluded.at, settled_at = NULL",
        )
        .run({ id: requestId, reserve: ceiling, at });
      return {
        ok: true,
        reason: "ok",
        detail: `held $${ceiling.toFixed(4)} for this request; $${Math.max(0, round6(state.totalUsd - state.spentUsd - ceiling)).toFixed(4)} of the total remains`,
        requestId,
        reserveUsd: ceiling,
        duplicate: false,
        fresh: true,
        requestState: "held",
        state: this.compute(),
      };
    });
  }

  /**
   * Charges the request. A complete report is charged as reported — including a report above the
   * ceiling, because that is what the provider said it spent. An absent, rejected or cost-silent report
   * is charged at the greater of what it reported and the ceiling it held: "no dollars" is not "free".
   * Settling twice is a no-op.
   */
  settle(input: { requestId: string; reportedUsd?: unknown; complete?: boolean; at?: number }): SettleResult {
    const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
    if (!requestId) throw new Error("a settlement needs a request id");
    return this.write((): SettleResult => {
      const row = this.requestRow(requestId);
      const state = this.compute();
      if (!row) {
        return {
          ok: false,
          reason: "unknown-request",
          detail: "this request was never admitted by this ledger, so there is nothing to settle",
          requestId,
          chargedUsd: 0,
          unconfirmed: true,
          duplicate: false,
          state,
        };
      }
      if (row.state === "settled") {
        return {
          ok: true,
          reason: "ok",
          detail: "this request was already settled; nothing was charged a second time",
          requestId,
          chargedUsd: row.charged_usd,
          unconfirmed: row.complete !== 1,
          duplicate: true,
          state,
        };
      }
      const reported = amount(input.reportedUsd);
      const complete = input.complete === true && reported !== null;
      const charged = complete ? (reported as number) : round6(Math.max(reported ?? 0, row.reserved_usd));
      const over = round6(Math.max(0, charged - row.reserved_usd));
      const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
      this.db
        .query("UPDATE request SET state = 'settled', charged_usd = $charged, complete = $complete, over_reserve_usd = $over, settled_at = $at WHERE request_id = $id")
        .run({ id: requestId, charged, complete: complete ? 1 : 0, over, at });
      return {
        ok: true,
        reason: "ok",
        detail: complete
          ? `charged $${charged.toFixed(4)} as reported`
          : `the usage report is incomplete, so the ceiling $${charged.toFixed(4)} is held instead of a bill`,
        requestId,
        chargedUsd: charged,
        unconfirmed: !complete,
        duplicate: false,
        state: this.compute(),
      };
    });
  }

  /** Gives back a ceiling for a request that never ran. A settled request cannot be released. */
  release(input: { requestId: string; at?: number }): ReleaseResult {
    const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
    if (!requestId) throw new Error("a release needs a request id");
    return this.write((): ReleaseResult => {
      const row = this.requestRow(requestId);
      const state = this.compute();
      if (!row) {
        return { ok: false, reason: "unknown-request", detail: "this request was never admitted by this ledger", requestId, duplicate: false, state };
      }
      if (row.state === "settled") {
        return { ok: false, reason: "released", detail: "this request was settled; its charge cannot be released", requestId, duplicate: true, state };
      }
      if (row.state === "released") {
        return { ok: true, reason: "ok", detail: "already released; nothing changed", requestId, duplicate: true, state };
      }
      const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
      this.db.query("UPDATE request SET state = 'released', charged_usd = 0, settled_at = $at WHERE request_id = $id").run({ id: requestId, at });
      return { ok: true, reason: "ok", detail: "the ceiling is no longer held", requestId, duplicate: false, state: this.compute() };
    });
  }

  /**
   * Records one provider bill line. Idempotent by reference: a duplicated line is counted once, because
   * counting it twice would invent spending the provider never reported either.
   *
   * A line whose reference is a request is matched at settlement time by `compute()`, which takes the
   * greater of the charge and the bill. Any other reference is unmatched and added whole: money the
   * provider says it took, which this repository cannot attribute to a request, is still spent.
   */
  bill(input: { reference: string; usd: unknown; at?: number; note?: string | null }): BillResult {
    const reference = typeof input.reference === "string" ? input.reference.trim() : "";
    if (!reference) throw new Error("a bill line needs a reference");
    return this.write((): BillResult => {
      const state = this.compute();
      const seen = this.db.query("SELECT reference FROM bill WHERE reference = $ref").get({ ref: reference });
      if (seen) {
        return {
          ok: true,
          reason: "ok",
          detail: "this bill line is already on file; it was counted once",
          reference,
          duplicate: true,
          overageUsd: state.overageUsd,
          state,
        };
      }
      const usd = amount(input.usd);
      if (usd === null) {
        return {
          ok: false,
          reason: "invalid-amount",
          detail: `a bill line must be a finite, non-negative dollar amount, not ${String(input.usd)}`,
          reference,
          duplicate: false,
          overageUsd: state.overageUsd,
          state,
        };
      }
      const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
      this.db.query("INSERT INTO bill (reference, usd, at, note) VALUES ($ref, $usd, $at, $note)").run({
        ref: reference,
        usd,
        at,
        note: input.note ?? null,
      });
      const after = this.compute();
      return {
        ok: true,
        reason: "ok",
        detail: after.breached
          ? `the bill took the experiment $${after.overageUsd.toFixed(4)} past its $${after.totalUsd.toFixed(4)} total; every further request is refused`
          : `recorded $${usd.toFixed(4)}; $${after.remainingUsd.toFixed(4)} of the total remains`,
        reference,
        duplicate: false,
        overageUsd: after.overageUsd,
        state: after,
      };
    });
  }

  /**
   * Closes the experiment to new requests. Settlement, bills and true-ups still land: a bill that
   * arrives after the work stopped is exactly the case a close must not hide.
   */
  close(): LedgerState {
    return this.write(() => {
      this.db.query("UPDATE experiment SET closed = 1 WHERE id = 1").run();
      return this.compute();
    });
  }
}

/** Opens (or resumes) an experiment ledger. */
export function openExperimentLedger(path: string, options: LedgerOptions): ExperimentLedger {
  return ExperimentLedger.open(path, options);
}

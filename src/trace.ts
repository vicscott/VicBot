import { AsyncLocalStorage } from 'node:async_hooks';
import { db, newId } from "./store";

/**
 * End-to-end traces: one row per request, one row per span inside it.
 *
 * The problem this exists for is not "we have no numbers" — it is that the numbers we had could not be
 * attributed. A request is answered before the work it queued has run, so a single "current request"
 * counter reported a model call that had not happened, or dropped one that had. Two conversations in
 * flight at once shared that counter. A retry re-ran the same work and looked like new work.
 *
 * So the identity is explicit and it is a column, not a variable:
 *
 *   request (client message id, or a request reference when refused) → task → attempt → run → tool / model
 *
 * A card answer is a request of its own: it records the card and the trace that displayed it, and the
 * turn it enqueues charges its attempt and runs to that answer. A refusal has no admitted client
 * message, so it keeps the logical request reference instead and never claims the delivery identity.
 *
 * Nothing here keeps a "current span". `traceForTask(taskId)` is how a boundary that only knows its task
 * finds its trace, and it is scoped to that task — two tasks cannot see each other's spans, which is the
 * whole of "no global active span".
 *
 * What is stored is deliberately thin: ids, kinds, timestamps, counters, and a short identifier string
 * (a harness id, a purpose, a reason). **Never** a prompt, an answer, a file body or a secret — the report
 * is a measurement, not a transcript.
 */

export type SpanKind = "attempt" | "run" | "model" | "retrieval" | "tool";

export interface TraceRow {
  traceId: string;
  clientMsgId: string | null;
  /**
   * The logical request this row measures.
   *
   * An accepted message's `clientMsgId` is its request identity. A request refused before admission
   * has no admitted client message to bind, so it keeps the same reference here instead: the retry
   * can start without inheriting a refused delivery, and the failure remains attributable to the
   * request the person sent.
   */
  requestRef: string | null;
  /** The card this request came from or was answered by, when it did. Never the card's text. */
  cardId: string | null;
  /** The request that produced the card or request this one continues. */
  originTrace: string | null;
  /** A digest of the logical message. Same id and same digest is the same request; same id and a
   *  different digest is a different message borrowing an identity, which is refused. */
  digest: string | null;
  /** The row that answered this request directly, when it never became a task. */
  answerRow: number | null;
  taskId: string | null;
  /** Wall-clock milliseconds. */
  receivedAt: number;
  enqueueAt: number | null;
  answerAt: number | null;
  visibleAt: number | null;
  paintedAt: number | null;
  endedAt: number | null;
  status: string | null;
  path: string | null;
  /** The client's own monotonic measurement, in milliseconds from its send to the moment it could read
   *  the answer. Kept apart from `visibleAt`, which is when the server received the report. */
  visibleClientMs: number | null;
  paintedClientMs: number | null;
  /** 1 when the paint time is an estimate (the next frame after the row was readable), not an
   *  observation: a browser cannot report the compositor's paint. */
  paintedEstimate: boolean;
  /**
   * When a turn took this request up, and under which attempt.
   *
   * A request that arrived while another run was in flight is *waiting*, not answered: it used to be
   * ended by the first settle of its task with a status it never reached, which is how a message sent
   * during a run was reported as answered by work that predated it. Only a consumed request can be
   * ended by the ending of the work that consumed it.
   */
  consumedAt: number | null;
  consumedAttempt: string | null;
}

export interface SpanRow {
  spanId: string;
  traceId: string;
  parentSpan: string | null;
  kind: SpanKind;
  taskId: string | null;
  attemptId: string | null;
  runId: string | null;
  startedAt: number;
  endedAt: number | null;
  status: string | null;
  /** A short identifier: a harness id, a tool name, a purpose. Never content. */
  detail: string | null;
  /** True only for a harness that is a real model (a fake or null adapter is not one). */
  real: boolean;
  /** For a run span: 1 once the harness produced evidence that it started, 0 when it never did. */
  started: boolean;
  /**
   * Whether this span carries the run's counters, or only says which run answered the request.
   *
   * A batch of messages can be consumed by one execution. The run happened once, so its model calls,
   * tokens and cost are recorded once — on the request that is charged for it. The other requests in
   * the same batch carry the same run id with charged false, which is a link, not a second bill.
   */
  charged: boolean;
  /** When the harness was observed to be alive, or null when the adapter gave no such signal. */
  startAt: number | null;
  /** When the adapter said a model request *started*, or null when it only reported completions. */
  requestStartAt: number | null;
  /** Observable model requests, or NULL when the adapter could not tell us. */
  modelRequests: number | null;
  tokens: number | null;
  cost: number | null;
}

/**
 * The tables, guaranteed before the first write on a handle.
 *
 * `store.ts` also creates them, at open, outside any transaction. This pass exists for the case a
 * module-level "already done" flag gets wrong: DDL is transactional in SQLite, so a table created
 * inside a transaction that then rolled back is a table that is not there — while the flag still says
 * it is, and the retried request meets `no such table: trace`. A catalog lookup before each write costs
 * less than being wrong once, and it does not depend on remembering anything.
 */
const migrated = new WeakSet<object>();
function handle() {
  const store = db();
  // Once per store handle, not once per write and not once per process: a reopened database is a new
  // handle and is repaired again, which is what keeps a test that swaps the store from meeting a column
  // the previous schema never had. The statements inside are idempotent either way.
  if (!migrated.has(store.db)) {
    store.db.run(`CREATE TABLE IF NOT EXISTS trace (
      trace_id TEXT PRIMARY KEY,
      client_msg_id TEXT,
      request_ref TEXT,
      card_id TEXT,
      origin_trace TEXT,
      task_id TEXT,
      received_at INTEGER NOT NULL,
      enqueue_at INTEGER,
      answer_at INTEGER,
      visible_at INTEGER,
      painted_at INTEGER,
      ended_at INTEGER,
      status TEXT,
      path TEXT,
      digest TEXT,
      answer_row INTEGER,
      visible_client_ms REAL,
      painted_client_ms REAL,
      painted_estimate INTEGER NOT NULL DEFAULT 0,
      consumed_at INTEGER,
      consumed_attempt TEXT
    )`);
    // Columns added after the table existed. Additive on purpose: an old row reads as "no digest", which
    // claims nothing about identity rather than pretending to match. Run unconditionally after the create,
    // because the table may have been made by `store.ts` with an older column set.
    // One client message is one trace. A retried request with the same id finds its own row instead of
    // starting a second one, which is what makes "deduplicated across retries" a property of the record.
    store.db.run("CREATE UNIQUE INDEX IF NOT EXISTS trace_client ON trace (client_msg_id) WHERE client_msg_id IS NOT NULL");
    store.db.run("CREATE INDEX IF NOT EXISTS trace_task ON trace (task_id, received_at DESC)");
    store.db.run(`CREATE TABLE IF NOT EXISTS trace_span (
      span_id TEXT PRIMARY KEY,
      trace_id TEXT NOT NULL,
      parent_span TEXT,
      kind TEXT NOT NULL,
      task_id TEXT,
      attempt_id TEXT,
      run_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      status TEXT,
      detail TEXT,
      real INTEGER NOT NULL DEFAULT 0,
      model_requests INTEGER,
      tokens INTEGER,
      cost REAL,
      started INTEGER NOT NULL DEFAULT 0,
      charged INTEGER NOT NULL DEFAULT 1,
      start_at INTEGER,
      request_start_at INTEGER
    )`);
    const spanHave = new Set((store.db.query("PRAGMA table_info(trace_span)").all() as { name: string }[]).map((row) => row.name));
    if (!spanHave.has("started")) store.db.run("ALTER TABLE trace_span ADD COLUMN started INTEGER NOT NULL DEFAULT 0");
    if (!spanHave.has("charged")) store.db.run("ALTER TABLE trace_span ADD COLUMN charged INTEGER NOT NULL DEFAULT 1");
    if (!spanHave.has("start_at")) store.db.run("ALTER TABLE trace_span ADD COLUMN start_at INTEGER");
    if (!spanHave.has("request_start_at")) store.db.run("ALTER TABLE trace_span ADD COLUMN request_start_at INTEGER");
    const have = new Set((store.db.query("PRAGMA table_info(trace)").all() as { name: string }[]).map((row) => row.name));
    if (!have.has("request_ref")) store.db.run("ALTER TABLE trace ADD COLUMN request_ref TEXT");
    if (!have.has("card_id")) store.db.run("ALTER TABLE trace ADD COLUMN card_id TEXT");
    if (!have.has("origin_trace")) store.db.run("ALTER TABLE trace ADD COLUMN origin_trace TEXT");
    if (!have.has("digest")) store.db.run("ALTER TABLE trace ADD COLUMN digest TEXT");
    if (!have.has("answer_row")) store.db.run("ALTER TABLE trace ADD COLUMN answer_row INTEGER");
    if (!have.has("visible_client_ms")) store.db.run("ALTER TABLE trace ADD COLUMN visible_client_ms REAL");
    if (!have.has("painted_client_ms")) store.db.run("ALTER TABLE trace ADD COLUMN painted_client_ms REAL");
    if (!have.has("painted_estimate")) store.db.run("ALTER TABLE trace ADD COLUMN painted_estimate INTEGER NOT NULL DEFAULT 0");
    if (!have.has("consumed_at")) store.db.run("ALTER TABLE trace ADD COLUMN consumed_at INTEGER");
    if (!have.has("consumed_attempt")) store.db.run("ALTER TABLE trace ADD COLUMN consumed_attempt TEXT");
    store.db.run("CREATE INDEX IF NOT EXISTS trace_request ON trace (request_ref, received_at DESC)");
    store.db.run("CREATE INDEX IF NOT EXISTS trace_span_trace ON trace_span (trace_id, started_at)");
    store.db.run("CREATE INDEX IF NOT EXISTS trace_span_task ON trace_span (task_id, kind)");
    // A table created inside a transaction that later rolls back is a table that is not there. Marking
    // the handle while a transaction is open would turn that rollback into a permanent "already
    // repaired" and the retry would meet "no such table".
    if (!store.db.inTransaction) migrated.add(store.db);
  }
  return store;
}

function traceRow(input: Record<string, unknown>): TraceRow {
  const at = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return {
    traceId: String(input.trace_id),
    clientMsgId: input.client_msg_id === null || input.client_msg_id === undefined ? null : String(input.client_msg_id),
    requestRef: input.request_ref === null || input.request_ref === undefined ? null : String(input.request_ref),
    cardId: input.card_id === null || input.card_id === undefined ? null : String(input.card_id),
    originTrace: input.origin_trace === null || input.origin_trace === undefined ? null : String(input.origin_trace),
    digest: input.digest === null || input.digest === undefined ? null : String(input.digest),
    answerRow: input.answer_row === null || input.answer_row === undefined ? null : Number(input.answer_row),
    taskId: input.task_id === null || input.task_id === undefined ? null : String(input.task_id),
    receivedAt: Number(input.received_at),
    enqueueAt: at(input.enqueue_at),
    answerAt: at(input.answer_at),
    visibleAt: at(input.visible_at),
    paintedAt: at(input.painted_at),
    endedAt: at(input.ended_at),
    status: input.status === null || input.status === undefined ? null : String(input.status),
    path: input.path === null || input.path === undefined ? null : String(input.path),
    visibleClientMs: input.visible_client_ms === null || input.visible_client_ms === undefined ? null : Number(input.visible_client_ms),
    paintedClientMs: input.painted_client_ms === null || input.painted_client_ms === undefined ? null : Number(input.painted_client_ms),
    paintedEstimate: input.painted_estimate === 1 || input.painted_estimate === true,
    consumedAt: at(input.consumed_at),
    consumedAttempt: input.consumed_attempt === null || input.consumed_attempt === undefined ? null : String(input.consumed_attempt),
  };
}

function spanRow(input: Record<string, unknown>): SpanRow {
  const at = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return {
    spanId: String(input.span_id),
    traceId: String(input.trace_id),
    parentSpan: input.parent_span === null || input.parent_span === undefined ? null : String(input.parent_span),
    kind: String(input.kind) as SpanKind,
    taskId: input.task_id === null || input.task_id === undefined ? null : String(input.task_id),
    attemptId: input.attempt_id === null || input.attempt_id === undefined ? null : String(input.attempt_id),
    runId: input.run_id === null || input.run_id === undefined ? null : String(input.run_id),
    startedAt: Number(input.started_at),
    endedAt: at(input.ended_at),
    status: input.status === null || input.status === undefined ? null : String(input.status),
    detail: input.detail === null || input.detail === undefined ? null : String(input.detail),
    real: Number(input.real) === 1,
    started: Number(input.started) === 1,
    charged: input.charged === null || input.charged === undefined ? true : Number(input.charged) === 1,
    startAt: at(input.start_at),
    requestStartAt: at(input.request_start_at),
    modelRequests: at(input.model_requests),
    tokens: at(input.tokens),
    cost: at(input.cost),
  };
}

/**
 * A detail string is an identifier, never content.
 *
 * The rule is enforced here rather than trusted: a value long enough to be a sentence, or carrying a
 * newline, a key-shaped token or a URL with a query, is cut down to its first identifier-like word. A
 * measurement that quietly stores what the person wrote is a transcript with a different name.
 */
export function safeDetail(value: string | null | undefined): string | null {
  if (!value) return null;
  // Refuse the whole value when it looks like a credential, before narrowing it: a key that happens to be
  // the second word of a sentence is still a key, and keeping the first word would hide the refusal.
  if (/(sk-|api[_-]?key|token|secret|password|bearer)/i.test(value)) return "redacted";
  const first = value.split(/[\s\n]/)[0] ?? "";
  const clean = first.replace(/[^\w.:#/-]/g, "");
  if (!clean) return null;
  return clean.slice(0, 64);
}

function ref(value: string | null | undefined): string | null {
  const trimmed = value?.trim() || null;
  return trimmed ? trimmed.slice(0, 128) : null;
}

/** Opens the trace for a request, or returns the one its client message id already owns. */
export function openTrace(input: {
  clientMsgId?: string | null;
  /** The logical request identity when the message was not admitted (a refusal, a card answer). */
  requestRef?: string | null;
  /** The card this request answers. */
  cardId?: string | null;
  /** The request that produced the card, when the answer is a follow-up to that request. */
  originTrace?: string | null;
  /** The content identity, so two attempts at one request remain distinguishable without the text. */
  digest?: string | null;
  now?: number;
} = {}): string {
  const store = handle();
  const now = input.now ?? Date.now();
  const clientMsgId = input.clientMsgId?.trim() || null;
  if (clientMsgId) {
    const found = store.db.query("SELECT trace_id FROM trace WHERE client_msg_id = ?").get(clientMsgId) as { trace_id: string } | null;
    if (found) return found.trace_id;
  }
  const traceId = `tr_${newId().slice(0, 12)}`;
  store.db
    .query("INSERT INTO trace (trace_id, client_msg_id, request_ref, card_id, origin_trace, digest, task_id, received_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)")
    .run(traceId, clientMsgId, ref(input.requestRef) ?? clientMsgId, ref(input.cardId), ref(input.originTrace), input.digest ?? null, now);
  return traceId;
}

export type ClaimState = "new" | "same" | "conflict";

export interface Claim {
  traceId: string;
  state: ClaimState;
  /** The task this message already became, when it did. */
  taskId: string | null;
  /** The row that answered it directly, when it never became a task. */
  answerRow: number | null;
  endedAt: number | null;
  status: string | null;
}

// Planning happens before the transactional claim. Buffer only measurements for
// that async decision, never the provider input or output. Failed decisions leave
// no accepted identity. Matching by plan object and digest excludes sibling sends.
type IntakeRun = {
  taskId:string; attemptId:string; runId:string; harness:string;
  began:number; ended:number; status:string; real:boolean; started:boolean; startAt:number|null;
  model?:{at:number; status:string; modelRequests:number|null; tokens:number|null; cost:number|null};
};
type PendingIntake = {digest:string; receivedAt:number; runs:IntakeRun[]; closed:boolean};
const measuring = new AsyncLocalStorage<PendingIntake>();
const preparedTiming = new WeakMap<object,PendingIntake>();
// A decision that fails still made the runs that were observed while it ran. Keeping the buffered
// timing on the error lets the failure trace name those runs without guessing by task or time.
const failedTiming = new WeakMap<object,PendingIntake>();

export async function measureIntake<T extends {plan:object}>(digest:string, work:()=>Promise<T>):Promise<T> {
  const timing:PendingIntake={digest,receivedAt:Date.now(),runs:[],closed:false};
  try {
    const result=await measuring.run(timing,work);
    preparedTiming.set(result.plan,timing);
    return result;
  } catch (error) {
    if (error && typeof error === "object") failedTiming.set(error, timing);
    throw error;
  } finally { timing.closed=true; }
}

export function observeIntakeRun(run:IntakeRun):void {
  const active=measuring.getStore();
  if(active && !active.closed)active.runs.push(run);
}

function recordPreparation(traceId:string,timing:PendingIntake):void {
  for(const run of timing.runs) {
    const base={traceId,taskId:run.taskId,attemptId:run.attemptId,runId:run.runId,detail:run.harness};
    const id=startSpan({...base,kind:'run',now:run.began});
    endSpan(id,{now:run.ended,status:run.status,real:run.real,started:run.started,startAt:run.startAt});
    if(run.model){
      const {at,...model}=run.model;
      endSpan(startSpan({...base,kind:'model',now:at}),{...model,real:run.real,now:at});
    }
  }
}

/**
 * Claims a request identity, or reports that it is already claimed.
 *
 * A trace used to be found by client message id and reused silently, so a second message under the
 * same id inherited the first one's task link and its spans — and `linkTrace` overwrote the owner,
 * which turned a duplicate into a reassignment. Two facts were missing: what the message *is*, and
 * whether it has already been executed.
 *
 * `digest` answers the first. Same id and same digest is the same logical message, however many
 * delivery ids a client retried it under; same id and a different digest is a different message
 * wearing an identity, and that is refused instead of silently replacing the record. `state === "same"`
 * answers the second: the caller must not execute it again.
 *
 * A row written before digests existed, or a caller that cannot say what the message was, counts as the
 * same message. The alternative — refusing on a missing digest — would turn every retry from an older
 * client into a 409 about content nobody disagreed on.
 */
export function claimTrace(input: { clientMsgId?: string | null; digest?: string | null; now?: number; preparation?:object } = {}): Claim {
  const store = handle();
  const pending=input.preparation && preparedTiming.get(input.preparation);
  const timing=pending && pending.digest===input.digest ? pending : undefined;
  const now = timing?.receivedAt ?? input.now ?? Date.now();
  const clientMsgId = input.clientMsgId?.trim() || null;
  const digest = input.digest ?? null;
  if (clientMsgId) {
    const found = store.db
      .query("SELECT trace_id, task_id, answer_row, ended_at, status, digest FROM trace WHERE client_msg_id = ?")
      .get(clientMsgId) as { trace_id: string; task_id: string | null; answer_row: number | null; ended_at: number | null; status: string | null; digest: string | null } | null;
    if (found) {
      const same = found.digest === null || digest === null || found.digest === digest;
      return {
        traceId: found.trace_id,
        state: same ? "same" : "conflict",
        taskId: found.task_id,
        answerRow: found.answer_row === null ? null : Number(found.answer_row),
        endedAt: found.ended_at === null ? null : Number(found.ended_at),
        status: found.status,
      };
    }
  }
  const traceId = `tr_${newId().slice(0, 12)}`;
  store.db.query("INSERT INTO trace (trace_id, client_msg_id, request_ref, digest, task_id, received_at) VALUES (?, ?, ?, ?, NULL, ?)").run(traceId, clientMsgId, clientMsgId, digest, now);
  if(timing){
    recordPreparation(traceId,timing);
    preparedTiming.delete(input.preparation!);
  }
  return { traceId, state: "new", taskId: null, answerRow: null, endedAt: null, status: null };
}

/**
 * What a message *is*, for identity purposes.
 *
 * The client message id says "this delivery is the same message as that one". The digest says what the
 * message was, so an id reused for different content is a conflict instead of a silent reassignment of
 * the first message's task, spans and answer. Only fields that change the work are included: the text,
 * the destination, the route and effort pins, the folder, the mode, and the quoted row or files that
 * make the same words a different request.
 */
export function messageDigest(text: string, options: object = {}): string {
  const source = options as Record<string, unknown>;
  const pick = (key: string) => {
    const value = source[key];
    if (value === undefined || value === null || value === false || value === "") return "";
    if (Array.isArray(value)) return value.join(",");
    return String(value);
  };
  const quote = source.quote as { rowId?: number; text?: string; revision?:string } | undefined;
  const parts = [
    text.trim(),
    pick('conversationId') ? `conversation:${pick('conversationId')}` : pick("taskId"),
    // An addressed Talk can gain a default execution or be promoted between retries.
    pick('conversationId') ? '' : pick('context'),
    pick("route"),
    pick("effort"),
    pick("cwd"),
    pick("mode"),
    pick("interrupt"),
    pick('conversationId') ? '' : pick("fresh"),
    // Options that change what the run may do. A message re-sent under the same identity with snapshot
    // turned on is a different request: one of them writes a baseline of the folder and the other does
    // not, so replaying the first answer would answer a question the person did not ask twice.
    pick("snapshot"),
    ...(source.connections===true ? ['connections:once'] : []),
    ...(typeof source.web==='boolean' ? [`web:${source.web}`] : []),
    pick("browser"),
    pick("browserMode"),
    pick("model"),
    quote ? `quote:${quote.rowId ?? ""}:${quote.text ?? ""}${quote.revision ? `:revision=${quote.revision}` : ''}` : "",
    pick("attachments"),
  ];
  return new Bun.CryptoHasher("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

let scoped: string | null = null;

/**
 * Runs `work` with the trace that caused it in scope.
 *
 * This is how a row written three layers down records which request produced it, without every writer
 * growing a trace parameter. It is scoped, synchronous and restored — the mistake this replaces was a
 * *global* "current request" that a second conversation overwrote and a queued run could not reach.
 */
export function withTrace<T>(traceId: string | null | undefined, work: () => T): T {
  const previous = scoped;
  scoped = traceId ?? previous;
  try {
    return work();
  } finally {
    scoped = previous;
  }
}

/** The trace in scope, if any. Only set by `withTrace`, never inferred. */
export function currentTrace(): string | null {
  return scoped;
}

export function traceById(traceId: string): TraceRow | null {
  const found = handle().db.query("SELECT * FROM trace WHERE trace_id = ?").get(traceId) as Record<string, unknown> | null;
  return found ? traceRow(found) : null;
}

export function traceByClientMessage(clientMsgId: string): TraceRow | null {
  const found = handle().db.query("SELECT * FROM trace WHERE client_msg_id = ?").get(clientMsgId) as Record<string, unknown> | null;
  return found ? traceRow(found) : null;
}

/**
 * Every attempt at one logical request, newest first.
 *
 * A retried delivery keeps its one admitted trace. A request refused before admission has no
 * `client_msg_id` — retrying must not replay a refusal as if it were an answer — so it is found by
 * `request_ref` instead and sits beside the trace the retry later admitted.
 */
export function tracesForRequest(requestRef: string, limit = 50): TraceRow[] {
  const reference = ref(requestRef);
  if (!reference) return [];
  const rows = handle()
    .db.query("SELECT * FROM trace WHERE client_msg_id = ? OR request_ref = ? ORDER BY received_at DESC, rowid DESC LIMIT ?")
    .all(reference, reference, limit) as Record<string, unknown>[];
  return rows.map(traceRow);
}

/** Every trace a card produced: its answer attempts and their terminal states. */
export function tracesForCard(cardId: string, limit = 50): TraceRow[] {
  const id = ref(cardId);
  if (!id) return [];
  const rows = handle()
    .db.query("SELECT * FROM trace WHERE card_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?")
    .all(id, limit) as Record<string, unknown>[];
  return rows.map(traceRow);
}

/**
 * The request that displayed a card, read from the card's own message row.
 *
 * `openCard` writes that row inside the request that produced the card, so its trace is the exact
 * origin. A card created outside a request has no such row, and null is the honest answer.
 */
export function traceForCardMessage(cardId: string): string | null {
  const id = ref(cardId);
  if (!id) return null;
  const row = handle().db.query("SELECT trace_id FROM thread WHERE card_id = ? AND kind = 'card' AND trace_id IS NOT NULL ORDER BY id DESC LIMIT 1").get(id) as { trace_id: string } | null;
  return row?.trace_id ?? null;
}

export interface RefusedRequest {
  /** The client's logical request id, retained even though no delivery was admitted. */
  requestRef?: string | null;
  digest?: string | null;
  taskId?: string | null;
  cardId?: string | null;
  originTrace?: string | null;
  /** A terminal status: rejected, conflict, timeout, cancelled, budget, failed. */
  status: string;
  now?: number;
}

/**
 * Records a request that produced no task and no answer row, and still has to be traceable.
 *
 * The trace is deliberately not bound to `client_msg_id`: the delivery was refused, so a retry with
 * the same id must reach the decision again rather than replaying this row. Runs the failed decision
 * already made are still recorded, from the timing buffered by `measureIntake`; the status is the
 * terminal result a reader can act on.
 */
export function recordRefusedIntake(error: unknown, input: RefusedRequest): string {
  const now = input.now ?? Date.now();
  const timing = error && typeof error === "object" ? failedTiming.get(error) : undefined;
  // The trace starts when the person's request reached the decision, not when it failed: its run
  // spans then have a truthful relative time instead of all being clamped to zero.
  const traceId = openTrace({
    requestRef: input.requestRef,
    cardId: input.cardId,
    originTrace: input.originTrace,
    digest: input.digest,
    now: timing?.receivedAt ?? now,
  });
  if (input.taskId) linkTrace(traceId, input.taskId);
  if (timing) recordPreparation(traceId, timing);
  endTrace(traceId, safeDetail(input.status) ?? "rejected", now);
  return traceId;
}

/** The trace a task belongs to: its open request, else the most recent one. Scoped to that task. */
export function traceForTask(taskId: string): string | null {
  const store = handle();
  const open = store.db.query("SELECT trace_id FROM trace WHERE task_id = ? AND ended_at IS NULL ORDER BY received_at DESC LIMIT 1").get(taskId) as { trace_id: string } | null;
  if (open) return open.trace_id;
  const latest = store.db.query("SELECT trace_id FROM trace WHERE task_id = ? ORDER BY received_at DESC LIMIT 1").get(taskId) as { trace_id: string } | null;
  return latest?.trace_id ?? null;
}

/**
 * Binds a trace to the task it became, once.
 *
 * A trace that already names a task keeps it: the second message under one identity is a retry, and a
 * retry may not reassign what the first one produced. Returns whether this call was the one that bound
 * it, so a caller can tell "the work is mine" from "someone already owns this".
 *
 * A message that answers without a task (recall, a clarification) keeps its trace with no task: the
 * measurement of that path is the answer itself, and inventing a task for it would be a lie with a
 * primary key.
 */
export function linkTrace(traceId: string, taskId: string): boolean {
  const res = handle().db.query("UPDATE trace SET task_id = ? WHERE trace_id = ? AND task_id IS NULL").run(taskId, traceId);
  return res.changes > 0;
}

/** Records the row that answered a request without a task, so a retry replays the answer, not the work. */
export function setTraceAnswerRow(traceId: string, rowId: number): void {
  handle().db.query("UPDATE trace SET answer_row = COALESCE(answer_row, ?) WHERE trace_id = ?").run(rowId, traceId);
}

/**
 * Records that this row answered this request — used for a reply several messages share.
 *
 * When one turn consumes two messages, the reply is written once. Pointing both requests at that row is
 * what makes "merged" a recorded fact instead of an inference: each request can name the row it was
 * answered by, and the row is still rendered once.
 */
export function linkAnswerRow(traceId: string, rowId: number): void {
  handle().db.query("UPDATE trace SET answer_row = COALESCE(answer_row, ?) WHERE trace_id = ?").run(rowId, traceId);
}

/** The requests one attempt took up, charged or linked, oldest first. */
export function consumedTracesForAttempt(attemptId: string): string[] {
  const rows = handle().db.query("SELECT trace_id FROM trace WHERE consumed_attempt = ? ORDER BY received_at ASC").all(attemptId) as { trace_id: string }[];
  return rows.map((row) => row.trace_id);
}

/**
 * A client says it could read the answer, with its own monotonic measurement.
 *
 * The server timestamp and the client duration are both kept because they answer different questions:
 * "when did we hear about it" and "how long did the person wait". A report that used only the first
 * would call a delayed report a slow answer.
 */
export function markVisible(traceId: string, input: { clientMs?: number | null; now?: number } = {}): void {
  handle()
    .db.query("UPDATE trace SET visible_at = COALESCE(visible_at, ?), visible_client_ms = COALESCE(visible_client_ms, ?) WHERE trace_id = ?")
    .run(input.now ?? Date.now(), input.clientMs === null || input.clientMs === undefined ? null : input.clientMs, traceId);
}

/** The same report for paint. `estimate` is the truth about the number: a browser cannot see its own compositor. */
export function markPainted(traceId: string, input: { clientMs?: number | null; estimate?: boolean; now?: number } = {}): void {
  handle()
    .db
    .query("UPDATE trace SET painted_at = COALESCE(painted_at, ?), painted_client_ms = COALESCE(painted_client_ms, ?), painted_estimate = MAX(painted_estimate, ?) WHERE trace_id = ?")
    .run(input.now ?? Date.now(), input.clientMs === null || input.clientMs === undefined ? null : input.clientMs, input.estimate ? 1 : 0, traceId);
}

export function markTrace(traceId: string, mark: "enqueue" | "answer" | "visible" | "painted", now = Date.now()): void {
  const column = { enqueue: "enqueue_at", answer: "answer_at", visible: "visible_at", painted: "painted_at" }[mark];
  // The first mark wins: a second answer on the same trace is not a later first answer.
  handle().db.query(`UPDATE trace SET ${column} = COALESCE(${column}, ?) WHERE trace_id = ?`).run(now, traceId);
}

export function setTracePath(traceId: string, path: string): void {
  handle().db.query("UPDATE trace SET path = COALESCE(path, ?) WHERE trace_id = ?").run(path, traceId);
}

/** Ends a trace once: a retry or a restart must not write a second ending. */
export function endTrace(traceId: string, status: string, now = Date.now()): void {
  handle().db.query("UPDATE trace SET ended_at = COALESCE(ended_at, ?), status = COALESCE(status, ?) WHERE trace_id = ?").run(now, status, traceId);
}

export function startSpan(input: {
  traceId: string;
  kind: SpanKind;
  taskId?: string | null;
  attemptId?: string | null;
  runId?: string | null;
  parentSpan?: string | null;
  detail?: string | null;
  /** For a run span: whether the harness has produced evidence that it started. */
  started?: boolean;
  /** False for a run span that links another request's run to this one. It carries no counters. */
  charged?: boolean;
  /** When the run was observed alive, or when a model request was observed to begin. */
  startAt?: number | null;
  /** When an adapter said a model request started. Nothing infers it from a completion. */
  requestStartAt?: number | null;
  now?: number;
}): string {
  const store = handle();
  const spanId = `sp_${newId().slice(0, 12)}`;
  store.db
    .query("INSERT INTO trace_span (span_id, trace_id, parent_span, kind, task_id, attempt_id, run_id, started_at, detail, started) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      spanId,
      input.traceId,
      input.parentSpan ?? null,
      input.kind,
      input.taskId ?? null,
      input.attemptId ?? null,
      input.runId ?? null,
      input.now ?? Date.now(),
      safeDetail(input.detail),
      input.started ? 1 : 0,
    );
    if (input.charged === false || input.startAt != null || input.requestStartAt != null) {
      store.db
        .query("UPDATE trace_span SET charged = ?, start_at = ?, request_start_at = ? WHERE span_id = ?")
        .run(input.charged === false ? 0 : 1, input.startAt ?? null, input.requestStartAt ?? null, spanId);
    }
  return spanId;
}

export function endSpan(
  spanId: string,
  patch: {
    status?: string | null;
    real?: boolean;
    started?: boolean;
    modelRequests?: number | null;
    tokens?: number | null;
    cost?: number | null;
    /** When the run was first observed alive. Written once; a later end cannot move it. */
    startAt?: number | null;
    /** When the adapter said its first model request started. Nothing else can fill this in. */
    requestStartAt?: number | null;
    now?: number;
  } = {},
): void {
  handle()
    .db.query(
      "UPDATE trace_span SET ended_at = COALESCE(ended_at, ?), status = COALESCE(status, ?), real = ?, started = MAX(started, ?), model_requests = ?, tokens = ?, cost = ?, start_at = COALESCE(start_at, ?), request_start_at = COALESCE(request_start_at, ?) WHERE span_id = ?",
    )
    .run(
      patch.now ?? Date.now(),
      patch.status ?? null,
      patch.real ? 1 : 0,
      patch.started ? 1 : 0,
      patch.modelRequests === undefined ? null : patch.modelRequests,
      patch.tokens === undefined ? null : patch.tokens,
      patch.cost === undefined ? null : patch.cost,
      patch.startAt ?? null,
      patch.requestStartAt ?? null,
      spanId,
    );
}

export function spansFor(traceId: string): SpanRow[] {
  const rows = handle().db.query("SELECT * FROM trace_span WHERE trace_id = ? ORDER BY started_at ASC").all(traceId) as Record<string, unknown>[];
  return rows.map(spanRow);
}

interface IntakeAttempt {
  attempt: number;
  queued: number;
  started: number;
  ended: number | null;
  state: string;
  reason: string | null;
}

export interface TraceView extends TraceRow {
  /** All saved attempts for this logical message, including pre-admission failures. */
  intakeAttempts: IntakeAttempt[];
  spans: SpanRow[];
  /** Milliseconds from receipt to the first of each mark that exists. */
  stages: Record<string, number | null>;
}

/**
 * Everything one request recorded, as stages.
 *
 * The distinction the report has to keep is which stage is a real observation: `attempt` is a permission,
 * `run` is a process, `model` is a request the adapter actually told us about. An adapter that cannot say
 * leaves `modelRequests` NULL and the report says "unknown" rather than counting the run as one call.
 */
export function traceView(traceId: string): TraceView | null {
  const trace = traceById(traceId);
  if (!trace) return null;
  const spans = spansFor(traceId);
  const firstOf = (filter: (span: SpanRow) => boolean, pick: (span: SpanRow) => number = (span) => span.startedAt): number | null =>
    spans.filter(filter).map(pick).sort((a, b) => a - b)[0] ?? null;
  const at = (kind: SpanKind) => firstOf((span) => span.kind === kind && span.charged);
  const stage = (mark: number | null) => (mark === null ? null : Math.max(0, mark - trace.receivedAt));
  const attemptAt = at("attempt");
  // A run that was spawned and a run that started answering are two facts: a harness that dies on
  // startup produced no answer, and calling that "the run started" hides every launch failure.
  const runAt = firstOf((span) => span.kind === "run" && span.charged);
  // When the harness was first seen alive. This used to be the run's own start time, which is when we
  // *asked* it to start — the same number twice, presented as two facts. An adapter that says nothing
  // until it is finished leaves this null rather than echoing the attempt.
  const runStartedAt = firstOf((span) => span.kind === "run" && span.startAt !== null, (span) => span.startAt!);
  // Only a model request the adapter actually reported as *starting*. A usage event is a completion:
  // recording its time as the start reported a 494 ms first request in a run that answered at 141 ms.
  const modelAt = firstOf((span) => span.kind === "model" && span.real && span.requestStartAt !== null, (span) => span.requestStartAt!);
  /** The first usage the adapter reported — a completion time, named as one. */
  const usageAt = firstOf((span) => span.kind === "model" && span.real, (span) => span.startedAt);
  const retrievalAt = at("retrieval");
  const toolAt = at("tool");
  // Do not attribute a conflicting reuse of a client id to the admitted message.
  const intakeAttempts = trace.requestRef && trace.digest ? handle().db.query(`
    SELECT a.attempt,a.queued,a.started,a.ended,a.state,a.reason FROM pending_say_attempt a
    JOIN pending_say p ON p.id=a.message WHERE p.client=? AND p.digest=? ORDER BY a.attempt
  `).all(trace.requestRef,trace.digest) as IntakeAttempt[] : [];
  return {
    ...trace,
    intakeAttempts,
    spans,
    stages: {
      queued: stage(trace.enqueueAt),
      attemptIssued: attemptAt === null ? null : Math.max(0, attemptAt - trace.receivedAt),
      runAttempted: runAt === null ? null : Math.max(0, runAt - trace.receivedAt),
      runStarted: runStartedAt === null ? null : Math.max(0, runStartedAt - trace.receivedAt),
      firstModelRequest: modelAt === null ? null : Math.max(0, modelAt - trace.receivedAt),
      firstUsage: usageAt === null ? null : Math.max(0, usageAt - trace.receivedAt),
      firstRetrieval: retrievalAt === null ? null : Math.max(0, retrievalAt - trace.receivedAt),
      firstTool: toolAt === null ? null : Math.max(0, toolAt - trace.receivedAt),
      firstAnswer: stage(trace.answerAt),
      visible: stage(trace.visibleAt),
      painted: stage(trace.paintedAt),
      ended: stage(trace.endedAt),
    },
  };
}


/**
 * Records that a turn took these requests up, and under which attempt.
 *
 * This is the difference between "the task rested" and "this message was answered". A request that
 * arrived while another run was in flight used to be ended by the first settle of its task, with a
 * status it had never reached and an answer produced before it was even written. Consuming is what a
 * turn does to a request; only a consumed request can be ended by the ending of the work that consumed
 * it, and a trace already consumed by an earlier attempt keeps that attempt.
 *
 * Returns how many were newly claimed, so a caller can tell "this turn is mine" from "someone else took
 * it" without a second read.
 */
export function consumeTraces(
  traceIds: readonly (string | null | undefined)[],
  attemptId: string,
  now = Date.now(),
  opts: { taskId?: string | null } = {},
): number {
  const store = handle();
  let claimed = 0;
  for (const traceId of new Set(traceIds.filter((id): id is string => typeof id === "string" && !!id))) {
    const res = store.db
      .query("UPDATE trace SET consumed_at = ?, consumed_attempt = ? WHERE trace_id = ? AND consumed_at IS NULL AND ended_at IS NULL")
      .run(now, attemptId, traceId);
    claimed += res.changes;
    if (!res.changes && opts.taskId) {
      // A request that a task's earlier turn took up and published nothing for is still that task's
      // request. When the engine hands the same request to a later turn of the same task — the
      // synthesis after a plan, a re-plan, the verification of a finished plan — the turn that will
      // publish is the one that owns it, and the record has to say so. Three conditions keep this from
      // becoming a reassignment: the request has no answer row, it has not ended, and it belongs to this
      // task. A different message's turn never receives this trace id, so it can never take it over.
      const adopted = store.db
        .query(
          "UPDATE trace SET consumed_at = ?, consumed_attempt = ? WHERE trace_id = ? AND ended_at IS NULL AND answer_row IS NULL AND consumed_at IS NOT NULL AND (task_id = ? OR task_id IS NULL)",
        )
        .run(now, attemptId, traceId, opts.taskId);
      claimed += adopted.changes;
    }
  }
  return claimed;
}

/**
 * The requests a turn consumed that are not the one paying for its run.
 *
 * A batch of messages can be answered by one execution. The run is recorded once, with its model calls
 * and its cost, on the request that is charged for it; the other requests need to be able to say which
 * run answered them, so the executor mirrors the run's *identity* — same run id, same start and end,
 * no counters — onto each of them. That is a link, not a second bill, and the report sums a run once.
 */
export function mirrorTracesForAttempt(attemptId: string, chargedTrace: string | null): string[] {
  const rows = handle()
    .db.query("SELECT trace_id FROM trace WHERE consumed_attempt = ? AND (ended_at IS NULL) ORDER BY received_at ASC")
    .all(attemptId) as { trace_id: string }[];
  return rows.map((row) => row.trace_id).filter((id) => id !== chargedTrace);
}

/**
 * The requests this task answered, and has not yet closed.
 *
 * Only consumed ones: a request that arrived during a run and has not been taken up by a turn is still
 * waiting, and closing it here would report an answer that was written before it existed. `settle` uses
 * this instead of every open trace of the task.
 */
export function restingTracesForTask(taskId: string): TraceRow[] {
  const rows = handle()
    .db.query("SELECT * FROM trace WHERE task_id = ? AND ended_at IS NULL AND consumed_at IS NOT NULL ORDER BY received_at ASC")
    .all(taskId) as Record<string, unknown>[];
  return rows.map(traceRow);
}

/** Every request still open on a task, consumed or not. A cancellation is a decision about all of them. */
export function allOpenTracesForTask(taskId: string): TraceRow[] {
  const rows = handle()
    .db.query("SELECT * FROM trace WHERE task_id = ? AND ended_at IS NULL ORDER BY received_at ASC")
    .all(taskId) as Record<string, unknown>[];
  return rows.map(traceRow);
}

/**
 * The requests still waiting on a task.
 *
 * Read by SQL on the task, not by filtering the newest few hundred traces of the whole host: a busy
 * daemon could leave a waiting request outside that window, and a global list is the wrong place to
 * look for one task's requests in the first place.
 */
export function openTracesForTask(taskId: string): TraceRow[] {
  const rows = handle()
    .db.query("SELECT * FROM trace WHERE task_id = ? AND ended_at IS NULL ORDER BY received_at ASC")
    .all(taskId) as Record<string, unknown>[];
  return rows.map(traceRow);
}

/** Every trace, newest first. Used by the report and by the tests. */
export function traces(limit = 500): TraceRow[] {
  const rows = handle().db.query("SELECT * FROM trace ORDER BY received_at DESC LIMIT ?").all(limit) as Record<string, unknown>[];
  return rows.map(traceRow);
}

export function allSpans(limit = 5000): SpanRow[] {
  const rows = handle().db.query("SELECT * FROM trace_span ORDER BY started_at DESC LIMIT ?").all(limit) as Record<string, unknown>[];
  return rows.map(spanRow);
}

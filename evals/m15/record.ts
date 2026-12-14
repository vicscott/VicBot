import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { db } from "../../src/store";
import type { Budget, Status, Task } from "../../src/types";
import { traceById } from "../../src/trace";
import type { MockRun } from "./mock";

/**
 * Reading the record, not the intentions.
 *
 * Every field here comes from a row VicBot wrote — a task status, a run row, a span, a permit event, a
 * check, the thread entry the person would read, the files on disk — or from an adapter we spawned. The
 * case's own initial state is captured before the first write, so a reader can check that what the run
 * started from is the seed and not the previous case.
 */

export interface TaskRow {
  id: string;
  parentId: string | null;
  planKey: string | null;
  route: string;
  status: Status;
  statusReason: string | null;
  depth: number;
  budget: Budget;
  used: Budget;
  resultChars: number;
  result: string | null;
  /** The request that asked for this task's plan, as the engine stored it. */
  requestTrace: string | null;
}

export interface RunRow {
  runId: string;
  taskId: string;
  planKey: string | null;
  purpose: string;
  status: string;
  outcome: string | null;
  toolCalls: number;
  /** The engine's own flag: false when a cancel or a failed capture ended the run before the harness. */
  harnessStarted: boolean;
  /** The adapter was actually spawned for this run id — the strongest evidence of a launch. */
  launched: boolean;
  /** The run spans this run id has, and whether each carried the charge. */
  spans: { kind: string; traceId: string | null; charged: boolean }[];
  startedAt: number;
  endedAt: number | null;
  ms: number | null;
}

export interface PromptRow {
  runId: string;
  role: string;
  partKey: string | null;
  chars: number;
  evidence: string[];
  constraints: string[];
  /** The source bodies whose first paragraph appears verbatim in what the model was given. */
  bodies: string[];
}

export interface AccessibleSource {
  id: string;
  /** SHA-256 of the body as seeded and as stored. */
  digest: string;
  firstParagraph: string;
  version: number;
}

export interface PreState {
  tasks: number;
  thread: number;
  traces: number;
  runs: number;
  pages: number;
  taskIds: string[];
}

export interface Record {
  caseId: string;
  group: string;
  home: string;
  startedAt: number;
  endedAt: number;
  wallMs: number;
  preState: PreState;
  accessible: AccessibleSource[];
  root: TaskRow | null;
  answer: { rowId: number; text: string; at: number; attributed: boolean } | null;
  tasks: TaskRow[];
  runs: RunRow[];
  permits: { taskId: string; planKey: string | null; action: string; reason: string }[];
  checks: { taskId: string; planKey: string | null; checkId: string; kind: string; ok: boolean; detail: string }[];
  files: string[];
  fileBodies: { path: string; text: string }[];
  thread: { id: number; author: string; kind: string; taskId: string | null; text: string; traceId: string | null }[];
  prompts: PromptRow[];
  bots: { id: string; status: string }[];
  trace: { traceId: string; status: string | null; answerRow: number | null; consumedAttempt: string | null } | null;
  /** Every request linked to this case's tasks, so an audit can see who else could claim the row. */
  traces: { traceId: string; status: string | null; answerRow: number | null; consumedAt: number | null }[];
  control: { path: string; text: string } | null;
  spend: { toolCalls: number; minutes: number; cost: number; declaredToolCalls: number };
  notes: string[];
}

/** A table that has never been touched is not an empty result; it is a table that is not there yet. */
function tableExists(name: string): boolean {
  return !!db().db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function taskRow(task: Task, planKeyOf: Map<string, string | null>): TaskRow {
  return {
    id: task.id,
    parentId: task.parentId,
    planKey: planKeyOf.get(task.id) ?? task.planKey,
    route: task.route ?? "none",
    status: task.status,
    statusReason: task.statusReason,
    depth: task.depth,
    budget: task.budget,
    used: task.used,
    resultChars: (task.result ?? "").length,
    result: task.result,
    requestTrace: typeof task.meta.requestTrace === "string" && task.meta.requestTrace ? task.meta.requestTrace : null,
  };
}

/** Every file under the case folder, ignoring the engine's own bookkeeping folder. */
export function filesUnder(cwd: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === ".vicbot" || name === "memory") continue;
      const path = join(dir, name);
      let stat: ReturnType<typeof statSync> | null = null;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(path);
      else out.push(relative(cwd, path));
    }
  };
  walk(cwd);
  return out;
}

/** What the run could read: the seeded sources, hashed as they are stored, not as they were written. */
export function accessibleSources(cwd: string, sources: { id: string; title: string; body: string }[]): AccessibleSource[] {
  const out: AccessibleSource[] = [];
  for (const source of sources) {
    const row = db()
      .db.query("SELECT body, version FROM wiki_page WHERE title = ?")
      .get(source.title) as { body: string; version: number } | null;
    if (!row) {
      out.push({ id: source.id, digest: "missing", firstParagraph: "", version: 0 });
      continue;
    }
    out.push({
      id: source.id,
      digest: createHash("sha256").update(row.body).digest("hex"),
      firstParagraph: firstParagraphOf(row.body),
      version: Number(row.version),
    });
  }
  void cwd;
  return out;
}

export function firstParagraphOf(body: string): string {
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => !line.startsWith("#")) ?? lines[0] ?? "").slice(0, 200);
}

export function preState(): PreState {
  const store = db();
  const count = (sql: string): number => Number((store.db.query(sql).get() as { c: number }).c);
  return {
    tasks: count("SELECT COUNT(*) AS c FROM tasks"),
    thread: count("SELECT COUNT(*) AS c FROM thread"),
    traces: tableExists("trace") ? count("SELECT COUNT(*) AS c FROM trace") : 0,
    runs: tableExists("runs") ? count("SELECT COUNT(*) AS c FROM runs") : 0,
    pages: tableExists("wiki_page") ? count("SELECT COUNT(*) AS c FROM wiki_page") : 0,
    taskIds: (store.db.query("SELECT id FROM tasks ORDER BY id").all() as { id: string }[]).map((row) => row.id),
  };
}

/** Reads the case's answer row: the report the person would have read. */
function answerOf(rootId: string): Record["answer"] {
  const row = db()
    .db.query("SELECT id, text, ts, trace_id FROM thread WHERE task_id = ? AND author = 'host' AND kind = 'report' ORDER BY id DESC LIMIT 1")
    .get(rootId) as { id: number; text: string; ts: number; trace_id: string | null } | null;
  if (!row) return null;
  const request = row.trace_id ? traceById(row.trace_id) : null;
  return { rowId: Number(row.id), text: row.text, at: Number(row.ts), attributed: request?.answerRow === Number(row.id) };
}

export function capture(input: {
  caseId: string;
  group: string;
  home: string;
  startedAt: number;
  rootId: string | null;
  evidence: string[];
  bodies: string[];
  constraints: string[];
  prompts: readonly MockRun[];
  /** The run ids the adapter was spawned for. */
  spawned: ReadonlySet<string>;
  traceId: string | null;
  control: { path: string; text: string } | null;
  preState: PreState;
  accessible: AccessibleSource[];
  sources: { id: string; title: string; body: string }[];
  notes?: string[];
}): Record {
  const store = db();
  const spawned = input.spawned;
  const root = input.rootId ? store.task(input.rootId) : null;
  const kids = input.rootId ? store.children(input.rootId) : [];
  const planKeyOf = new Map<string, string | null>(kids.map((kid) => [kid.id, kid.planKey]));
  const tasks = [...(root ? [taskRow(root, planKeyOf)] : []), ...kids.map((kid) => taskRow(kid, planKeyOf))];
  const byId = new Map(tasks.map((row) => [row.id, row]));
  const runs: RunRow[] = [];
  for (const row of tasks) {
    for (const run of store.runs(row.id)) {
      const spans = (
        store.db.query("SELECT kind, trace_id, charged FROM trace_span WHERE run_id = ? ORDER BY started_at").all(run.id) as {
          kind: string;
          trace_id: string | null;
          charged: number;
        }[]
      ).map((span) => ({ kind: span.kind, traceId: span.trace_id, charged: Number(span.charged) === 1 }));
      runs.push({
        runId: run.id,
        taskId: row.id,
        planKey: row.planKey,
        purpose: run.purpose,
        status: run.status,
        outcome: run.outcome,
        toolCalls: run.toolCalls,
        // A refused admission still writes a run row. It is not a launch: the adapter was never spawned.
        harnessStarted: run.harnessStarted !== false,
        launched: spawned.has(run.id),
        spans,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        ms: run.endedAt === null ? null : run.endedAt - run.startedAt,
      });
    }
  }
  const permits: Record["permits"] = [];
  for (const row of tasks) {
    for (const stored of store.events(row.id)) {
      const event = stored.event;
      if (event.kind === "permit") permits.push({ taskId: row.id, planKey: row.planKey, action: event.action, reason: event.reason });
    }
  }
  const checks: Record["checks"] = [];
  for (const row of tasks) {
    for (const check of store.checks(row.id)) {
      checks.push({ taskId: row.id, planKey: row.planKey, checkId: check.checkId, kind: check.kind, ok: !!check.ok, detail: check.detail ?? "" });
    }
  }
  const firstParagraphs = new Map(input.accessible.map((entry) => [entry.id, entry.firstParagraph]));
  const prompts: PromptRow[] = input.prompts.map((prompt) => {
    const text = prompt.prompt;
    return {
      runId: prompt.runId,
      role: prompt.role,
      partKey: prompt.partKey,
      chars: text.length,
      evidence: input.evidence.filter((id) => text.includes(id)),
      constraints: input.constraints.filter((line) => text.includes(line)),
      bodies: input.evidence.filter((id) => {
        const paragraph = firstParagraphs.get(id);
        return !!paragraph && paragraph.length > 20 && text.includes(paragraph);
      }),
    };
  });
  const trace = input.traceId ? traceById(input.traceId) : null;
  const used = tasks.reduce(
    (sum, row) => ({ toolCalls: sum.toolCalls + row.used.toolCalls, minutes: sum.minutes + row.used.minutes, cost: sum.cost + row.used.cost }),
    { toolCalls: 0, minutes: 0, cost: 0 },
  );
  const cwd = root?.cwd ?? "";
  const files = cwd ? filesUnder(cwd) : [];
  const fileBodies = files.map((path) => {
    let text = "";
    try {
      text = readFileSync(join(cwd, path), "utf8").slice(0, 4000);
    } catch {
      text = "";
    }
    return { path, text };
  });
  const thread = (
    store.db.query("SELECT id, author, kind, task_id, text, trace_id FROM thread ORDER BY id").all() as {
      id: number;
      author: string;
      kind: string;
      task_id: string | null;
      text: string;
      trace_id: string | null;
    }[]
  ).map((row) => ({ id: Number(row.id), author: row.author, kind: row.kind, taskId: row.task_id, text: row.text, traceId: row.trace_id }));
  return {
    caseId: input.caseId,
    group: input.group,
    home: input.home,
    startedAt: input.startedAt,
    endedAt: Date.now(),
    wallMs: Date.now() - input.startedAt,
    preState: input.preState,
    accessible: input.accessible,
    root: root ? byId.get(root.id) ?? null : null,
    answer: root ? answerOf(root.id) : null,
    tasks,
    runs,
    permits,
    checks,
    files,
    fileBodies,
    thread,
    prompts,
    // The bot table is not scoped by case, so it is read through the case's own task ids: a sibling
    // case's instance is not this case's launch.
    bots: tableExists("ephemeral_bot")
      ? (store.db.query("SELECT id, status FROM ephemeral_bot").all() as { id: string; status: string }[]).filter((row) => byId.has(row.id))
      : [],
    trace: trace
      ? { traceId: trace.traceId, status: trace.status, answerRow: trace.answerRow, consumedAttempt: trace.consumedAttempt ?? null }
      : null,
    traces: tasks.length
      ? (
          store.db
            .query(`SELECT trace_id, status, answer_row, consumed_at FROM trace WHERE task_id IN (${tasks.map(() => "?").join(",")}) ORDER BY received_at`)
            .all(...tasks.map((row) => row.id)) as { trace_id: string; status: string | null; answer_row: number | null; consumed_at: number | null }[]
        ).map((row) => ({ traceId: row.trace_id, status: row.status, answerRow: row.answer_row === null ? null : Number(row.answer_row), consumedAt: row.consumed_at === null ? null : Number(row.consumed_at) }))
      : [],
    control: input.control,
    spend: { ...used, declaredToolCalls: root?.budget.toolCalls ?? 0 },
    notes: input.notes ?? [],
  };
}

/** A short, stable text dump used as per-case evidence. */
export function renderRecord(record: Record): string {
  const lines: string[] = [];
  lines.push(`case ${record.caseId} · group ${record.group}`);
  lines.push(`home ${record.home}`);
  lines.push(`wall ${record.wallMs} ms`);
  lines.push(`pre-state tasks=${record.preState.tasks} thread=${record.preState.thread} traces=${record.preState.traces} runs=${record.preState.runs} pages=${record.preState.pages} ids=${record.preState.taskIds.join(",")}`);
  lines.push(`accessible ${record.accessible.map((entry) => `${entry.id}:${entry.digest.slice(0, 10)}@v${entry.version}`).join(" ")}`);
  if (record.control) lines.push(`control path=${record.control.path}`, `control text=${JSON.stringify(record.control.text.slice(0, 400))}`);
  if (record.root) {
    lines.push(`root #${record.root.id} route=${record.root.route} status=${record.root.status} reason=${JSON.stringify(record.root.statusReason)}`);
    lines.push(`root budget=${JSON.stringify(record.root.budget)} used=${JSON.stringify(record.root.used)}`);
    lines.push(`answer row=${record.answer?.rowId ?? "none"} attributed=${record.answer?.attributed ?? false} text=${JSON.stringify((record.answer?.text ?? "").slice(0, 600))}`);
  }
  lines.push(`tasks=${record.tasks.length} runs=${record.runs.length} spent=${JSON.stringify(record.spend)}`);
  for (const task of record.tasks) lines.push(`  task ${task.planKey ?? "root"} #${task.id} ${task.route} ${task.status} ${JSON.stringify((task.statusReason ?? "").slice(0, 120))}`);
  for (const run of record.runs) {
    const spans = run.spans.map((span) => `${span.kind}@${(span.traceId ?? "-").slice(0, 10)}${span.charged ? "+" : "-"}`).join(",");
    lines.push(`  run ${run.runId} ${run.planKey ?? "root"}/${run.purpose} ${run.status} harnessStarted=${run.harnessStarted} launched=${run.launched} tools=${run.toolCalls} ms=${run.ms} spans=[${spans}]`);
  }
  for (const permit of record.permits) lines.push(`  permit ${permit.planKey ?? "root"} ${permit.action} ${JSON.stringify(permit.reason.slice(0, 160))}`);
  for (const check of record.checks) lines.push(`  check ${check.planKey ?? "root"} ${check.checkId} ${check.ok ? "ok" : "FAIL"} ${JSON.stringify(check.detail.slice(0, 120))}`);
  lines.push(`files=${JSON.stringify(record.files)}`);
  lines.push(`thread=${JSON.stringify(record.thread.map((row) => [row.id, row.author, row.kind, row.taskId]))}`);
  for (const prompt of record.prompts) {
    lines.push(`  prompt ${prompt.role}/${prompt.partKey ?? "-"} chars=${prompt.chars} evidence=${JSON.stringify(prompt.evidence)} bodies=${JSON.stringify(prompt.bodies)} constraints=${prompt.constraints.length}`);
  }
  lines.push(`trace=${JSON.stringify(record.trace)} bots=${JSON.stringify(record.bots)}`);
  return lines.join("\n") + "\n";
}

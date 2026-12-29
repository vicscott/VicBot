/**
 * Continuity eval: the runner behind `bun run eval:continuity`.
 *
 * Three modes, one contract:
 *   fixture  the six canonical journeys, their paraphrases, the ambiguous and private cases, through
 *            the real HTTP handlers. No network, no paid call.
 *   bench    the volume world (1,000 sessions / 10,000 messages / 100 topics / 1,000 sources) and the
 *            latency rounds the acceptance thresholds are stated against.
 *   live     the same shape against a configured model, only when VICBOT_LIVE=1 says it is allowed.
 *
 * Everything measured here is measured through fetch against a listening server, so a number in the
 * report is a number a client could have waited for.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Case } from "./cases";

interface Args {
  mode: "fixture" | "bench" | "replay" | "live";
  seed: number;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const get = (name: string, fallback: string): string => {
    const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
  };
  const mode = get("mode", "fixture");
  if (!["fixture", "bench", "replay", "live"].includes(mode)) throw new Error(`unknown mode ${mode}`);
  const seed = Number(get("seed", "42"));
  if (!Number.isFinite(seed)) throw new Error("seed must be a number");
  return { mode: mode as Args["mode"], seed, out: get("out", join(tmpdir(), "vicbot-v2", mode)) };
}

const args = parseArgs(process.argv.slice(2));
const out = args.out;
mkdirSync(out, { recursive: true, mode: 0o700 });

const home = mkdtempSync(join(tmpdir(), "vicbot-eval-home-"));

// Before any module reads configuration: the eval owns its own home, its own database and its own
// harness set. It never opens the person's install.
process.env.VICBOT_HOME = home;
// The host pin is built from the configured port at import time, so the eval asks for its own port
// before anything reads configuration. Without this, every request is a correct 403.
process.env.VICBOT_PORT = process.env.VICBOT_PORT ?? String(41000 + (process.pid % 2000));
// The fixture and bench modes pin the null adapter on purpose: their numbers are about the record, not
// about a model. Live mode must not — pinning `null` there would publish fixture timings under the word
// "live", which is the one thing this runner exists to prevent. It keeps whatever the caller configured,
// and refuses below if that turns out to be nothing (or a fixture).
if (args.mode !== "live") {
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = process.env.VICBOT_NULL_DELAY_MS ?? "5";
}
process.env.VICBOT_CONTINUITY_LOG = join(out, "events.jsonl");

const { Store, useStore, db } = await import("../../src/store");
const { seedTemplates } = await import("../../src/templates");
const { ensureMemory } = await import("../../src/wake/memory");
const { loadHarnesses } = await import("../../src/harness/registry");
const { boundaryCounts, continuityLogPath, continuityRecords, resetBoundaryCounts, stats } = await import("../../src/continuity/metrics");
const { resetFlags, setFlag, flagView } = await import("../../src/flags");
const { traceReport, renderTraceReport } = await import("../../src/trace-report");
const { seedFixture, seedBench } = await import("./world");

const { buildCases } = await import("./cases");
const { startLocalServer } = await import("./serve");
const { clearBinding } = await import("../../src/continuity/binding");
const { bindingKey, decideContinuity } = await import("../../src/continuity/host");
const { deliverContinuityDecision } = await import("../../src/continuity/delivery");
const { grantForContext } = await import("../../src/context/scope");
const { intake } = await import("../../src/engine/tasks");
const { annotatedIntent, leadIntent, semanticUnderstandingFor } = await import("./labels");

continuityLogPath(process.env.VICBOT_CONTINUITY_LOG ?? null);
await loadHarnesses();

/**
 * Independent labels for every HTTP message in the fixture and bench worlds.
 *
 * The HTTP path asks the semantic service what a message is. This stand-in answers from the label the
 * case declared — kind, relation and named subject — and never from `expect`, a stored conclusion, a
 * path or a reply. Downstream planning and continuity remain the production implementation.
 */
const labels = new Map<string, import("../../src/continuity/intent").Intent>();
function rememberLabel(text: string, label: import("../../src/continuity/intent").Intent): void {
  if (!labels.has(text)) labels.set(text, label);
}
if (args.mode === "fixture" || args.mode === "bench") {
  const { setSemanticServiceForTest } = await import("../../src/semantics");
  const { SemanticService } = await import("../../src/semantics/service");
  const { semanticTestProvider } = await import("../../tests/semantic-stub");
  const labeled = {
    id: "continuity-label",
    async run(call: import("../../src/semantics/types").SemanticProviderCall): Promise<{ output: unknown; model?: string | null }> {
      try {
        if (call.request.operation !== "understand") return await semanticTestProvider.run(call);
        const label = labels.get(call.request.text);
        if (!label) throw new Error(`no independent label for ${JSON.stringify(call.request.text.slice(0, 80))}`);
        return { output: semanticUnderstandingFor(label, call.request.text), model: "continuity-label" };
      } catch (error) {
        if (process.env.VICBOT_EVAL_DEBUG === "1") console.error("label-provider", call.request.operation, JSON.stringify(call.request.text.slice(0, 40)), error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  };
  setSemanticServiceForTest(new SemanticService({ provider: labeled, cacheTtlMs: 0 }));
}

if (args.mode === "live") {
  // NOT RUN, and not because a flag is missing.
  //
  // The previous round wired the live budget to the engine's daily guard and added a ledger that read a
  // case's cost from its run rows. The review measured what that meant: the rows are read when the HTTP
  // response returns, the task is still `working`, and the run has not reported anything yet. So the
  // ledger cannot say what a case cost, and the daily guard cannot bound a request that has not finished.
  // A number that is read before the work is a number about the queue.
  //
  // Until a run's completion is awaited and every related run is checked — and until there is a hard total
  // budget that refuses *before* a request is sent — a live run is **NOT RUN** and exits 0. The gate is
  // not a set of environment variables any more: no configuration makes this executable today, so none is
  // read. `live-budget.ts` keeps the accounting helpers the review's probe imports, with a comment that
  // says exactly this.
  const reason =
    "live mode is NOT RUN: a request's spend is only known after its run finishes, this runner reads it when the HTTP response returns (the task is still working), and there is no hard total budget that refuses before a request is sent. Nothing was called.";
  const note = { status: "NOT RUN", reason, requestedAt: new Date().toISOString(), seed: args.seed };
  writeFileSync(join(out, "report.json"), `${JSON.stringify(note, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(out, "report.md"), `# Continuity eval — live\n\n**NOT RUN.** ${reason}\n`, { mode: 0o600 });
  console.log("live: NOT RUN (no completion-time accounting and no hard total budget)");
  process.exit(0);
}
useStore(new Store(join(home, "vicbot-v1.db")));
seedTemplates();
ensureMemory();

const startedAt = new Date();
const world = args.mode === "bench" ? seedBench(args.seed) : seedFixture(args.seed);
// The worker runs in every mode, live included: a queued follow-up that never executes is not an answer,
// and reporting one as answered is the defect the second review found. Leaving the worker off in live
// mode turned every case into a measurement of the queue.
const server = args.mode === "replay" ? null : startLocalServer({ worker: true });

interface Sample {
  id: string;
  lang: string;
  expect: string;
  observed: string;
  ok: boolean;
  failures: string[];
  /** What the person would have read, clipped: evidence for a failure, never a substitute for one. */
  answer: string;
  clientMs: number;
  server: { readMs: number | null; answerMs: number | null; acceptMs: number | null; path: string; calls: { model: number; triage: number; worker: number; retrieval: number }; candidates: number; fallbackReason: string | null } | null;
  /**
   * The six moments, measured from the record rather than from the caller: received, queued, started,
   * firstAnswer and done are deltas from the person's own message. Client paint is measured by the
   * browser script and is null here.
   */
  stages?: { received: number | null; queued: number | null; started: number | null; firstAnswer: number | null; done: number | null; painted: number | null };
  /** Real execution counts, read from the store: attempts proved by rows, not by intentions. */
  ran?: { runs: number; toolCalls: number };
  /** The task this case created, so a live run can read what it spent. */
  taskId?: string | null;
}

/**
 * The timeline of one request, from rows that exist.
 *
 * `received` is the person's message, `queued` the task it created, `started` the first run, and
 * `firstAnswer` the first host reply that carried text. A stage with no row is null: a follow-up that
 * was queued but never ran has no start and no answer, which is the honest report.
 */
function stagesOf(messageRowIds: number[], taskId: string | null): NonNullable<Sample["stages"]> {
  const store = db() as import("../../src/store").Store;
  const runs = taskId ? (store.runs(taskId) as import("../../src/types").Run[]) : [];
  type Row = import("../../src/types").ThreadRow;
  const row = messageRowIds.length ? store.threadRow(messageRowIds[0]!) : null;
  const received = row?.ts ?? null;
  const task = taskId ? store.task(taskId) : null;
  const started = runs.length ? Math.min(...runs.map((run) => run.startedAt)) : null;
  const rows = store.thread(0, 400) as Row[];
  const answers = taskId
    ? rows.filter((entry) => entry.taskId === taskId && entry.author === "host" && entry.text.trim())
    : row
      ? rows.filter((entry) => entry.id > row.id && entry.author === "host" && entry.text.trim())
      : [];
  const firstAnswer = answers.length ? Math.min(...answers.map((entry) => entry.ts)) : null;
  const done = task && ["done", "failed", "blocked", "cancelled"].includes(task.status) ? task.updatedAt : null;
  const delta = (at: number | null) => (at === null || received === null ? null : Math.round(at - received));
  return { received: null, queued: task ? delta(task.createdAt) : 0, started: delta(started), firstAnswer: delta(firstAnswer), done: delta(done), painted: null };
}

async function post(body: Record<string, unknown>): Promise<{ json: Record<string, unknown>; ms: number }> {
  const at = performance.now();
  const response = await fetch(`${server!.url}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const ms = performance.now() - at;
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  if (!response.ok) throw Error(`Continuity event failed with HTTP ${response.status}: ${text.slice(0, 250)}`);
  return { json, ms };
}

function answerText(json: Record<string, unknown>): string {
  const answer = json.answer as { text?: string } | undefined;
  return answer?.text ?? "";
}

function snapshotOf(): Sample["server"] {
  const record = continuityRecords().at(-1);
  return record
    ? { readMs: record.readMs, answerMs: record.answerMs, acceptMs: record.acceptMs, path: record.path, calls: record.calls, candidates: record.candidates, fallbackReason: record.fallbackReason }
    : null;
}

async function runCase(test: Case): Promise<Sample> {
  const failures: string[] = [];
  let ok = false;
  // A follow-up needs the answer it refers to: establish it immediately before, as a person reads
  // one message and then types the next.
  let leadPath: string | null = null;
  if (test.followUpOf) {
    const lead = world.conversations.find((conversation) => conversation.root === test.followUpOf)!;
    const leadText = `昨天那个${lead.keyword}的事怎么样了？`;
    rememberLabel(leadText, leadIntent(lead));
    const before = continuityRecords().length;
    const leadResponse = await post({ type: "say", text: leadText });
    const added = continuityRecords().slice(before);
    leadPath = added.map((record) => `${record.path}/${record.fallbackReason ?? "-"}/c${record.candidates}`).join(",") || `http:${JSON.stringify(leadResponse.json).slice(0, 120)}`;
    if (process.env.VICBOT_EVAL_DEBUG === "1") console.error("lead text", JSON.stringify(`昨天那个${lead.keyword}的事怎么样了？`), "records", added.length);
  }
  rememberLabel(test.text, annotatedIntent(test, world));
  const { json, ms } = await post({ type: "say", text: test.text });
  const text = answerText(json);
  const task = json.task as { id?: string; meta?: Record<string, string> } | undefined;
  const note = json.note as { taskId?: string } | undefined;
  if (test.expect === "L0") {
    ok = !!text;
    if (!text) failures.push("no answer row");
    for (const needle of test.must ?? []) {
      if (!text.includes(needle)) {
        ok = false;
        failures.push(`missing "${needle}"`);
      }
    }
  } else if (test.expect === "clarify") {
    ok = /哪一件|Which one/.test(text);
    if (!ok) failures.push("expected a clarifying question");
  } else if (test.expect === "none") {
    ok = !text;
    if (text) failures.push("answered from memory when nothing should match");
  } else if (test.expect === "L2") {
    // An L2 answer is rendered by the retrieval path and always carries its sources; a paraphrase
    // without them is exactly what this level must not produce.
    ok = !!text && /来源：|Sources:/.test(text);
    if (!ok) failures.push("expected an answer with citations from the record");
    for (const needle of test.must ?? []) {
      if (!text.includes(needle)) {
        ok = false;
        failures.push(`missing citation "${needle}"`);
      }
    }
  } else if (test.expect === "L1") {
    ok = task?.meta?.continuityPath === "L1";
    if (!ok) failures.push(`expected L1, got ${task?.meta?.continuityPath ?? (text ? "L0" : "no task")}`);
  } else if (test.expect === "L3") {
    ok = !!task || !!note;
    if (!ok) failures.push("request for work was not dispatched");
    if (text) failures.push("request for work was answered with a summary");
  }
  for (const needle of test.mustNot ?? []) {
    if (text.includes(needle) || JSON.stringify(task ?? {}).includes(needle)) failures.push(`leaked "${needle}"`);
  }
  const l2 = json.answer && /来源：|Sources:/.test(text);
  const observed = task?.meta?.continuityPath ?? (json.answer ? (l2 ? "L2" : "L0") : json.note ? "L3-note" : json.task ? "L3-task" : "none");
  const personRow = (json.row as { id?: number } | undefined)?.id;
  const taskId = (json.task as { id?: string } | undefined)?.id ?? (json.answer as { taskId?: string } | undefined)?.taskId ?? null;
  if (process.env.VICBOT_EVAL_DEBUG === "1" && !ok) console.error("case", test.id, "expect", test.expect, "lead", leadPath, "observed", observed);
  const stages = stagesOf(personRow ? [personRow] : [], taskId);
  const runs = taskId ? (db().runs(taskId) as import("../../src/types").Run[]) : [];
  return {
    id: test.id,
    lang: test.lang,
    expect: test.expect,
    observed,
    ok,
    failures,
    answer: text.slice(0, 240),
    clientMs: ms,
    server: snapshotOf(),
    stages,
    ran: { runs: runs.length, toolCalls: runs.reduce((sum, run) => sum + run.toolCalls, 0) },
    taskId,
  };
}

/**
 * One labeled case through the real engine.
 *
 * The message's meaning is supplied as an independent `Intent` annotation (recall, follow-up,
 * request for work, chat) and nothing else: no answer text, no subject fact beyond the subject name
 * the person used, and no expected L0/L1/L2 result. `decideContinuity` chooses the path, the real
 * delivery writes the answer, and a request for work goes through the same `intake` the HTTP route
 * calls. This is the seam the old HTTP semantic stand-in never reached.
 */
async function runLabeledCase(test: Case): Promise<Sample> {
  const failures: string[] = [];
  let ok = false;
  const intent = annotatedIntent(test, world);
  const grant = grantForContext(null, "full");
  let leadPath: string | null = null;
  if (test.followUpOf) {
    const lead = world.conversations.find((conversation) => conversation.root === test.followUpOf)!;
    const leadText = `昨天那个${lead.keyword}的事怎么样了？`;
    const before = continuityRecords().length;
    const decision = decideContinuity({ text: leadText, intent: leadIntent(lead), grant, language: "zh" });
    leadPath = `${decision.path}/${continuityRecords().slice(before).map((record) => record.path).join(",") || "-"}`;
    if (decision.path === "L0" || decision.path === "L2" || decision.path === "clarify" || decision.path === "notice") {
      deliverContinuityDecision({ text: leadText, decision });
    } else {
      decision.span.finish("ok");
    }
  }

  const at = performance.now();
  let text = "";
  let observed = "none";
  let taskId: string | null = null;
  let brief: string | null = null;
  if (intent.kind === "chat" || intent.kind === "execute") {
    // The ordinary engine door: chat is routed, a request for work is dispatched. No continuity
    // decision is injected, and no answer is supplied.
    const result = intake(test.text, {}, { device: "eval-label", scope: "full" }, intent);
    text = result.answer?.text ?? "";
    taskId = result.task?.id ?? result.note?.taskId ?? result.row?.taskId ?? null;
    observed = result.answer ? (/来源：|Sources:/.test(text) ? "L2" : "L0") : result.note ? "L3-note" : result.task ? "L3-task" : "none";
    if (intent.kind === "chat") {
      ok = !text;
      if (text) failures.push("answered from memory when nothing should match");
    } else {
      ok = !!(result.task || result.note);
      if (!ok) failures.push("request for work was not dispatched");
      if (text) failures.push("request for work was answered with a summary");
    }
  } else {
    const decision = decideContinuity({ text: test.text, intent, grant, language: test.lang });
    observed = decision.path;
    if (decision.path === "L0" || decision.path === "L2" || decision.path === "clarify" || decision.path === "notice") {
      const delivered = deliverContinuityDecision({ text: test.text, decision });
      text = delivered.answer.text;
    } else if (decision.path === "L1") {
      brief = decision.brief;
      decision.span.setPath("L1");
      decision.span.markAccept();
      decision.span.finish("ok");
    } else {
      decision.span.finish("ok");
    }

    if (test.expect === "L0") {
      ok = !!text;
      if (!text) failures.push("no answer row");
      for (const needle of test.must ?? []) {
        if (!text.includes(needle)) {
          ok = false;
          failures.push(`missing "${needle}"`);
        }
      }
    } else if (test.expect === "clarify") {
      ok = /哪一件|Which one/.test(text);
      if (!ok) failures.push(`expected a clarifying question, got ${observed}`);
    } else if (test.expect === "none") {
      ok = !text;
      if (text) failures.push("answered from memory when nothing should match");
    } else if (test.expect === "L2") {
      ok = !!text && /来源：|Sources:/.test(text);
      if (!ok) failures.push(`expected an answer with citations from the record, got ${observed}`);
      for (const needle of test.must ?? []) {
        if (!text.includes(needle)) {
          ok = false;
          failures.push(`missing citation "${needle}"`);
        }
      }
    } else if (test.expect === "L1") {
      // The old metric was a task flag; the current engine routes the follow-up as an L1 decision.
      // The route must be L1 *and* the brief must carry the bound topic's own conclusion, or the
      // follow-up was dispatched as new work and the metric would be weaker than before.
      const lead = world.conversations.find((conversation) => conversation.root === test.followUpOf);
      const carried = !!lead && !!brief && (brief.includes(lead.conclusion.slice(0, 12)) || brief.includes(lead.marker));
      ok = observed === "L1" && carried;
      if (observed !== "L1") failures.push(`expected L1, got ${observed}`);
      else if (!carried) failures.push("L1 brief did not carry the bound topic's conclusion");
    } else if (test.expect === "L3") {
      ok = !!(taskId || observed.startsWith("L3"));
      if (!ok) failures.push("request for work was not dispatched");
      if (text) failures.push("request for work was answered with a summary");
    }
  }
  for (const needle of test.mustNot ?? []) {
    if (text.includes(needle)) failures.push(`leaked "${needle}"`);
  }
  const ms = performance.now() - at;
  if (process.env.VICBOT_EVAL_DEBUG === "1" && !ok) {
    console.error("case", test.id, "expect", test.expect, "intent", intent.kind, "lead", leadPath, "observed", observed, "brief", brief?.slice(0, 80));
  }
  const stages = stagesOf([], taskId);
  const runs = taskId ? (db().runs(taskId) as import("../../src/types").Run[]) : [];
  return {
    id: test.id,
    lang: test.lang,
    expect: test.expect,
    observed,
    ok,
    failures,
    answer: text.slice(0, 240),
    clientMs: ms,
    server: snapshotOf(),
    stages,
    ran: { runs: runs.length, toolCalls: runs.reduce((sum, run) => sum + run.toolCalls, 0) },
    taskId,
  };
}

/** The measured floor: the same messages through the router, with no structured continuity decision. */
function runRouterCase(test: Case): Sample {
  const at = performance.now();
  const result = intake(test.text, {}, { device: "eval-router", scope: "full" });
  const ms = performance.now() - at;
  return {
    id: `router-${test.id}`,
    lang: test.lang,
    expect: "none",
    observed: result.answer ? "answered" : result.task ? "L3-task" : "none",
    ok: !result.answer,
    failures: result.answer ? ["router path produced a memory answer without a labeled intent"] : [],
    answer: (result.answer?.text ?? "").slice(0, 240),
    clientMs: ms,
    server: null,
    ran: { runs: 0, toolCalls: 0 },
    taskId: result.task?.id ?? null,
  };
}

/** Percentiles for one stage across the samples that actually had it. */
function stageStats(samples: Sample[], stage: keyof NonNullable<Sample["stages"]>) {
  const values = samples.map((sample) => sample.stages?.[stage]).filter((value): value is number => typeof value === "number" && value >= 0);
  return values.length ? stats(values) : { n: 0, p50: null, p95: null, max: null, mean: null };
}

function summarise(samples: Sample[]) {
  const byPath = new Map<string, Sample[]>();
  for (const sample of samples) byPath.set(sample.expect, [...(byPath.get(sample.expect) ?? []), sample]);
  const table: Record<string, unknown> = {};
  for (const [path, list] of byPath) {
    table[path] = {
      n: list.length,
      ok: list.filter((sample) => sample.ok).length,
      coverage: Math.round((list.filter((sample) => sample.ok).length / list.length) * 1000) / 10,
      clientMs: stats(list.map((sample) => sample.clientMs)),
      readMs: stats(list.map((sample) => sample.server?.readMs).filter((value): value is number => typeof value === "number")),
      answerMs: stats(list.map((sample) => sample.server?.answerMs).filter((value): value is number => typeof value === "number")),
      calls: list.reduce(
        (sum, sample) => ({
          model: sum.model + (sample.server?.calls.model ?? 0),
          triage: sum.triage + (sample.server?.calls.triage ?? 0),
          worker: sum.worker + (sample.server?.calls.worker ?? 0),
          retrieval: sum.retrieval + (sample.server?.calls.retrieval ?? 0),
        }),
        { model: 0, triage: 0, worker: 0, retrieval: 0 },
      ),
      // Real work, from rows: a run that was queued but never started has runs 0, whatever the
      // decision-path counters say.
      ran: {
        runs: list.reduce((sum, sample) => sum + (sample.ran?.runs ?? 0), 0),
        toolCalls: list.reduce((sum, sample) => sum + (sample.ran?.toolCalls ?? 0), 0),
      },
      // The six moments. painted is null here and is measured by the browser script.
      stages: {
        received: stageStats(list, "received"),
        queued: stageStats(list, "queued"),
        started: stageStats(list, "started"),
        firstAnswer: stageStats(list, "firstAnswer"),
        done: stageStats(list, "done"),
        painted: stageStats(list, "painted"),
      },
    };
  }
  return table;
}

/** A clean Home for each private probe: one unanswered private question must not seed the next. */
function resetPrivateWorld(round: number): void {
  useStore(new Store(join(home, `private-${round}`)));
  seedTemplates();
  ensureMemory();
  seedFixture(args.seed);
}

const results: Record<string, unknown> = {};
resetBoundaryCounts();
/** Boundary totals for the cases themselves, before the baseline round adds sixty of its own. */
let boundaryCases: { model: number; triage: number; worker: number; retrieval: number; toolCalls: number } | null = null;

if (args.mode === "fixture") {
  const cases = buildCases(world);
  const groups: Record<string, Case[]> = {
    recall: cases.recall,
    ambiguous: cases.ambiguous,
    private: cases.private,
    none: cases.none,
    followup: cases.followup,
    l2: cases.l2,
    execute: cases.execute,
  };
  const samples: Sample[] = [];
  for (const [group, list] of Object.entries(groups)) {
    // A clarification and a "nothing matches" case are about a person who has not just read one of the
    // topics. The binding from the previous group would (correctly) continue that topic instead, so the
    // eval starts each of those groups the way a new question does.
    // These groups are a fresh question each time, not a follow-up on the answer just read: the
    // binding from the previous group would (correctly) continue that topic instead.
    if (group === "ambiguous" || group === "none" || group === "private" || group === "l2") clearBinding(bindingKey(null));
    const groupSamples: Sample[] = [];
    for (const [index, test] of list.entries()) {
      // The private scope is a statement about a clean Home: each probe starts from the same world,
      // without the previous probe's question becoming a topic the next probe could read.
      if (group === "private") resetPrivateWorld(index);
      groupSamples.push(await runCase(test));
    }
    samples.push(...groupSamples);
    results[group] = summarise(groupSamples);
  }
  boundaryCases = boundaryCounts();
  writeFileSync(join(out, "cases.jsonl"), samples.map((sample) => JSON.stringify(sample)).join("\n") + "\n", { mode: 0o600 });

  // Baseline: the same sixty recollections with the continuity path switched off. This is the old
  // behaviour on the same build and the same machine — a measured floor, not a remembered number.
  const baseline: Sample[] = [];
  resetFlags();
  setFlag("continuity.recall", false);
  clearBinding(bindingKey(null));
  for (const test of cases.recall) baseline.push(await runCase({ ...test, expect: "none" }));
  results.baseline = {
    note: "continuity.recall off: every message reaches the router, so no L0 answer exists and the reply latency is a dispatch, not a recollection",
    l0Coverage: "unavailable",
    dispatchMs: stats(baseline.map((sample) => sample.clientMs)),
    samples: baseline.length,
  };
  setFlag("continuity.recall", true);
}

if (args.mode === "replay") {
  // Named replay: the same independent intent annotations, delivered at the engine seam without a
  // socket. This is the diagnostic lane for "what should continuity do with this message", not a
  // substitute for the HTTP acceptance measured in fixture mode.
  const cases = buildCases(world);
  const groups: Record<string, Case[]> = {
    recall: cases.recall,
    ambiguous: cases.ambiguous,
    private: cases.private,
    none: cases.none,
    followup: cases.followup,
    l2: cases.l2,
    execute: cases.execute,
  };
  const samples: Sample[] = [];
  for (const [group, list] of Object.entries(groups)) {
    if (group === "ambiguous" || group === "none" || group === "private" || group === "l2") clearBinding(bindingKey(null));
    const groupSamples: Sample[] = [];
    for (const test of list) groupSamples.push(await runLabeledCase(test));
    samples.push(...groupSamples);
    results[group] = summarise(groupSamples);
  }
  boundaryCases = boundaryCounts();
  writeFileSync(join(out, "cases.jsonl"), samples.map((sample) => JSON.stringify(sample)).join("\n") + "\n", { mode: 0o600 });

  const baseline: Sample[] = [];
  resetFlags();
  setFlag("continuity.recall", false);
  clearBinding(bindingKey(null));
  for (const test of cases.recall) baseline.push(runRouterCase(test));
  results.baseline = {
    note: "no labeled continuity intent: the same messages reach the router, so no L0 answer exists and the reply latency is a dispatch, not a recollection",
    l0Coverage: "unavailable",
    dispatchMs: stats(baseline.map((sample) => sample.clientMs)),
    samples: baseline.length,
  };
  setFlag("continuity.recall", true);
}

if (args.mode === "bench") {
  // The volume rounds measure recalling one named subject; the duplicate-name pair is the subject of
  // the ambiguity cases, not of a latency round.
  const subjects = world.conversations.filter((conversation) => !conversation.duplicate && !conversation.secret);
  const ask = async (index: number): Promise<Sample> => {
    const conversation = subjects[index % subjects.length]!;
    // The volume world gives several conversations the same short topic name. The bench query names
    // the conversation it is about, so this is a recall of one subject rather than an ambiguity probe.
    const say = `${conversation.title}现在什么情况？ 第${index}次`;
    rememberLabel(say, { kind: "recall", language: "zh", subject: conversation.title, question: true, anaphoric: true, action: false });
    const { json, ms } = await post({ type: "say", text: say });
    const text = answerText(json);
    const server = snapshotOf();
    const path = server?.path ?? "none";
    const ok = path === "L0" && text.length > 0;
    return { id: `bench-${index}`, lang: "zh", expect: "L0", observed: path, ok, failures: ok ? [] : [`expected L0 with an answer, got ${path}${text ? "" : " and no text"}`], answer: text.slice(0, 120), clientMs: ms, server };
  };

  // Cold start: the first twenty questions after the server came up, before any warm-up.
  const cold: Sample[] = [];
  for (let i = 0; i < 20; i += 1) cold.push(await ask(i));
  results.cold = summarise(cold);

  // Warm-up, then three rounds of 200 at single concurrency.
  for (let i = 0; i < 20; i += 1) await ask(1000 + i);
  const rounds: Record<string, unknown>[] = [];
  for (let round = 0; round < 3; round += 1) {
    const samples: Sample[] = [];
    for (let i = 0; i < 200; i += 1) samples.push(await ask(round * 1000 + i));
    rounds.push({ round: round + 1, ...summarise(samples) });
  }
  results.rounds = rounds;

  // Five at a time: the queue is not the only thing that can serialise an answer.
  const concurrent: Sample[] = [];
  for (let batch = 0; batch < 4; batch += 1) {
    const group = await Promise.all([0, 1, 2, 3, 4].map((offset) => ask(9000 + batch * 10 + offset)));
    concurrent.push(...group);
  }
  results.concurrent = summarise(concurrent);

  // L3 acceptance: a request for work must be queued and visible, and that is what P95 < 1 s measures.
  const accepts: number[] = [];
  const rejected: string[] = [];
  for (let i = 0; i < 30; i += 1) {
    const say = `写一个合成脚本用于第 ${i} 次验收`;
    rememberLabel(say, { kind: "execute", language: "zh", question: false, anaphoric: true, action: true });
    const { json, ms } = await post({ type: "say", text: say });
    if (json.task || json.note) accepts.push(ms);
    else if (rejected.length < 3) rejected.push(JSON.stringify(json).slice(0, 200));
  }
  results.accept = { n: accepts.length, ms: stats(accepts), thresholdMs: 1000, rejected };
  const allBench = [...cold, ...rounds.flatMap((round) => (round.samples as Sample[] | undefined) ?? []), ...concurrent];
  writeFileSync(join(out, "cases.jsonl"), allBench.map((sample) => JSON.stringify(sample)).join("\n") + "\n", { mode: 0o600 });
  results.world = { sessions: world.sessions, messages: world.messages, sources: world.sources, topics: world.conversations.length };
}

// A10 thresholds, stated against the numbers this run actually produced.
const rounds = (results.rounds ?? []) as Record<string, Record<string, { readMs?: { p95: number | null }; clientMs?: { p95: number | null } }>>;
const recall = (results.recall ?? rounds[0] ?? {}) as Record<string, { readMs?: { p95: number | null }; clientMs?: { p95: number | null } }>;
const l0 = (recall.L0 ?? {}) as { readMs?: { p95: number | null }; clientMs?: { p95: number | null } };
const readP95 = l0.readMs?.p95 ?? null;
const replyP95 = l0.clientMs?.p95 ?? null;
const acceptP95 = ((results.accept as { ms?: { p95: number | null } } | undefined)?.ms?.p95)
  ?? (((results.execute as Record<string, { clientMs?: { p95: number | null } }> | undefined)?.L3?.clientMs?.p95) ?? null);
// L1 and L2 are measured from their own samples. In fixture mode both are answered locally, so the
// number is a real first-reply latency for that path — not a model latency, which the report says.
const l1P95 = ((results.followup as Record<string, { clientMs?: { p95: number | null } }> | undefined)?.L1?.clientMs?.p95) ?? null;
const l2P95 = ((results.l2 as Record<string, { clientMs?: { p95: number | null } }> | undefined)?.L2?.clientMs?.p95) ?? null;
const thresholds = {
  // A bench round answers from a bound snapshot delivered in the same round; its span has no
  // separate read marker, so the measure is NOT RUN there rather than a false failure. Fixture and
  // replay do produce the read stage and are the runs that check the limit.
  shortTermRead: { p95: readP95, limit: 50, pass: readP95 === null ? null : readP95 < 50 },
  l0FirstReply: { p95: replyP95, limit: 300, pass: replyP95 !== null && replyP95 < 300 },
  l3Accept: { p95: acceptP95, limit: 1000, pass: acceptP95 !== null && acceptP95 < 1000 },
  // Not measured is not a failure: a bench round has no follow-up or knowledge family, so those two
  // thresholds are null here and pass elsewhere. Reporting false would read as "the target was missed".
  l1FirstReply: { p95: l1P95, limit: 2000, pass: l1P95 === null ? null : l1P95 < 2000 },
  l2FirstReply: { p95: l2P95, limit: 5000, pass: l2P95 === null ? null : l2P95 < 5000 },
};

const report = {
  meta: {
    mode: args.mode,
    seed: args.seed,
    out,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    bun: Bun.version,
    platform: `${process.platform} ${process.arch}`,
    git: process.env.VICBOT_EVAL_SHA ?? null,
    world: { sessions: world.sessions, messages: world.messages, sources: world.sources, conversations: world.conversations.length },
    flags: flagView(),
    lane: args.mode === "replay"
      ? "engine seam replay: independently labeled intent -> decideContinuity / delivery / intake; no socket"
      : "HTTP socket: independently labeled semantic input -> production planner -> continuity; no paid call",
    // The old HTTP fixture installed a semantic stand-in that returned relation "new" for every
    // paraphrase, so every recollection was dispatched as new work. The label now travels as semantic
    // input (intents, relation, entity subject); routing and answers are still decided downstream.
    mismatch: "old HTTP semantic stand-in: L0 0/60, clarify 0/18, L1 0/20, L2 0/6, L3 22/22; labels now enter through the semantic decision instead of being asserted about it",
    harnesses: args.mode === "replay" ? "null harness; engine-seam replay, no paid call" : "null + labeled semantic stand-in, no paid call",
  },
  // Counted at the boundary that did the work, for the whole process: a queued turn's run happens after
  // the request that queued it returned, so a per-request span cannot be the only place it is recorded.
  boundary: boundaryCases ?? boundaryCounts(),
  boundaryTotal: boundaryCounts(),
  thresholds,
  results,
  // End-to-end, from the traces rather than from counters: which stage was observed (receive, enqueue,
  // attempt, run, an observable model request, retrieval, tool, first answer, client-visible, painted,
  // ended), with n beside every percentile. The null adapter is not a model, so its runs are counted
  // separately and `requests` is null here — "unknown", not zero.
  trace: traceReport(),
};

writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
writeFileSync(join(out, "trace.md"), `${renderTraceReport(report.trace)}\n`, { mode: 0o600 });
const lines = [
  `# Continuity eval — ${args.mode} (seed ${args.seed})`,
  "",
  `World: ${world.sessions} sessions, ${world.messages} messages, ${world.sources} sources, ${world.conversations.length} conversations.`,
  "",
  "| Group | n | ok | coverage | client P50 | client P95 | read P95 | calls (m/t/w/r) |",
  "|---|---|---|---|---|---|---|---|",
];
for (const [group, table] of Object.entries(results)) {
  if (typeof table !== "object" || table === null) continue;
  if (Array.isArray(table)) {
    for (const [index, round] of table.entries()) {
      const inner = (round as { L0?: { n: number; ok: number; coverage: number; clientMs: { p50: number | null; p95: number | null }; readMs: { p95: number | null }; calls: { model: number; triage: number; worker: number; retrieval: number } } }).L0;
      if (!inner) continue;
      lines.push(`| ${group}[${index}]/L0 | ${inner.n} | ${inner.ok} | ${inner.coverage}% | ${inner.clientMs.p50 ?? "-"} | ${inner.clientMs.p95 ?? "-"} | ${inner.readMs.p95 ?? "-"} | ${inner.calls.model}/${inner.calls.triage}/${inner.calls.worker}/${inner.calls.retrieval} |`);
    }
    continue;
  }
  if (!("n" in (table as Record<string, unknown>)) || !("clientMs" in (table as Record<string, unknown>))) {
    for (const [path, row] of Object.entries(table as Record<string, unknown>)) {
      if (typeof row !== "object" || row === null || !("n" in (row as Record<string, unknown>)) || !("clientMs" in (row as Record<string, unknown>))) continue;
      const inner = row as { n: number; ok: number; coverage: number; clientMs: { p50: number | null; p95: number | null }; readMs: { p95: number | null }; calls: { model: number; triage: number; worker: number; retrieval: number } };
      lines.push(`| ${group}/${path} | ${inner.n} | ${inner.ok} | ${inner.coverage}% | ${inner.clientMs.p50 ?? "-"} | ${inner.clientMs.p95 ?? "-"} | ${inner.readMs.p95 ?? "-"} | ${inner.calls.model}/${inner.calls.triage}/${inner.calls.worker}/${inner.calls.retrieval} |`);
    }
    continue;
  }
  const inner = table as { n: number; ok: number; coverage: number; clientMs: { p50: number | null; p95: number | null }; readMs: { p95: number | null }; calls: { model: number; triage: number; worker: number; retrieval: number } };
  lines.push(`| ${group} | ${inner.n} | ${inner.ok} | ${inner.coverage}% | ${inner.clientMs.p50 ?? "-"} | ${inner.clientMs.p95 ?? "-"} | ${inner.readMs.p95 ?? "-"} | ${inner.calls.model}/${inner.calls.triage}/${inner.calls.worker}/${inner.calls.retrieval} |`);
}
lines.push("", "## A10 thresholds", "| Measure | P95 | Limit | Result |", "|---|---|---|---|");
for (const [name, row] of Object.entries(thresholds)) lines.push(`| ${name} | ${row.p95 ?? "n/a"} | ${row.limit} | ${row.pass === null ? "NOT RUN" : row.pass ? "PASS" : "FAIL"} |`);
writeFileSync(join(out, "summary.md"), `${lines.join("\n")}\n`, { mode: 0o600 });

// Stop the worker before the socket, and give an in-flight turn a moment to finish: deleting the
// database under a running tick is how the eval used to exit with a SQLite I/O error after printing
// its numbers.
server?.stop();
await new Promise((resolve) => setTimeout(resolve, 300));
rmSync(home, { recursive: true, force: true });
console.log(`${args.mode}: wrote ${join(out, "report.json")}`);
const failed = Object.values(results)
  .flatMap((table) => {
    if (!table || typeof table !== "object") return [];
    if (Array.isArray(table)) return table.flatMap((round) => Object.values(round as Record<string, unknown>)).filter((row): row is { ok: number; n: number } => !!row && typeof row === "object" && "ok" in row && "n" in row);
    if (!("n" in (table as Record<string, unknown>)) || !("ok" in (table as Record<string, unknown>))) return [];
    return [table as { ok: number; n: number }];
  })
  .filter((table) => table.ok !== table.n);
if (failed.length) {
  console.error(`${failed.length} group(s) had failures; see cases.jsonl`);
  process.exitCode = 1;
}

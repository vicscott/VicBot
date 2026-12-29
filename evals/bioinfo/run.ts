import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { cases, type EvalCase, type Split, type Turn } from "./corpus";
import { bioinfoStartup, describeVerdict, hardLimitExecutors, planMismatch, type ManifestFact } from "../budget/preflight";
import { admitRequestThroughGate } from "../budget/gate";
import { openExperimentLedger } from "../budget/ledger";
import { reconcileBills } from "../budget/reconcile";
import { hardChecks, type AssertionResult, type EvalCaseFiles, type EvalCaseResult, type EvalRow } from "./checks";

const REPO = resolve(import.meta.dir, "../..");
const FIXTURE = join(import.meta.dir, "fixture.ts");

interface Args {
  mode: string;
  split: Split | "all";
  only: Set<string> | null;
  out: string | null;
  cap: string;
  /** The experiment's total in dollars. Offline cases reserve zero; the total is the paid path's budget. */
  budget: number;
  /** Continue an experiment whose output directory already holds its ledger. */
  resume: boolean;
}

function parseArgs(argv: string[]): Args {
  let mode = "fixture";
  let split: Split | "all" | null = null;
  let only: Set<string> | null = null;
  let out: string | null = null;
  let cap = "2";
  let budget = "1";
  let resume = false;
  for (const raw of argv) {
    if (raw === "--") continue;
    if (raw === "--resume") {
      resume = true;
      continue;
    }
    if (!raw.startsWith("--") && !raw.includes("=")) {
      if (["fixture", "pi", "codex", "omp"].includes(raw)) mode = raw;
      else if (raw === "dev" || raw === "holdout" || raw === "all") split = raw;
      else throw new Error(`unknown mode/split ${raw}`);
      continue;
    }
    const [name, value = ""] = raw.replace(/^--/, "").split("=");
    if (name === "mode") mode = value;
    else if (name === "split") split = value as Split | "all";
    else if (name === "case") only = new Set(value.split(",").map((s) => s.trim()).filter(Boolean));
    else if (name === "out") out = value;
    else if (name === "cap") cap = value;
    else if (name === "budget") budget = value;
    else throw new Error(`unknown flag --${name}`);
  }
  if (!["fixture", "pi", "codex", "omp"].includes(mode)) throw new Error(`unknown mode ${mode}`);
  const total = Number(budget);
  if (!Number.isFinite(total) || total <= 0) throw new Error(`--budget must be a positive dollar amount, not ${budget}`);
  return { mode, split: split ?? (mode === "fixture" ? "all" : "dev"), only, out, cap, budget: total, resume };
}

const args = parseArgs(process.argv.slice(2));
const selected = cases.filter((entry) => (args.split === "all" || entry.split === args.split) && (!args.only || args.only.has(entry.id)));
if (!selected.length) {
  console.error(`no cases for split=${args.split}${args.only ? ` case=${[...args.only].join(",")}` : ""}`);
  process.exit(2);
}

// Admission before any side effect: no directory, no port, no daemon, no probe, no model. The request is
// built from the mode the parser accepted, the split and the cases the selection actually holds.
const startup = bioinfoStartup({ mode: args.mode, split: args.split, cases: selected.length, execPath: process.execPath, repoRoot: REPO });
if (!startup.verdict.allowed) {
  console.error(describeVerdict(startup.verdict));
  console.error(`run.ts refused ${args.mode}: this runner starts no paid experiment until a verifiable hard limit exists.`);
  process.exit(2);
}
// The admitted plan, and the effects it permits. Nothing below runs on a refusal, and nothing outside
// this list is part of the experiment.
const plan = startup.execution;
if (!plan || !startup.effects.includes("create-output")) {
  console.error("the fixture plan could not be built for this process; refusing to start");
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const out = resolve(args.out ?? join(REPO, "evals", "runs", `${args.mode}-${args.split}-${stamp}`));
// A reused output directory is a different experiment: it can carry an older database and manifests this
// run did not write. The runner only ever starts into a directory it created itself; a resumed run is the
// one exception, and only when this runner's own ledger is what is already there.
const ledgerPath = join(out, "experiment.sqlite");
const occupied = existsSync(out) && readdirSync(out).length > 0;
if (occupied && !(args.resume && existsSync(ledgerPath))) {
  console.error(`--out ${out} already holds files: the runner needs a fresh directory (or --resume with this runner's own ledger) so a reused one cannot add manifests or an old database to this experiment`);
  process.exit(2);
}
mkdirSync(out, { recursive: true });
// The experiment's total, taken before the first case can start. Every case is a request in it, so a
// repeat cannot run twice and the recorded spend is read back after a restart instead of being guessed.
const ledger = openExperimentLedger(ledgerPath, { totalUsd: args.budget });
const requestIdFor = (entry: EvalCase): string => `${args.mode}:${entry.id}`;
/**
 * Requests the ledger already knows and will not authorise again: a settled case is read, a held one is
 * refused. Neither needs a daemon. A released request never ran, so it is the one that may start.
 */
const blocked = new Set(ledger.requests().filter((row) => row.state !== "released").map((row) => row.requestId));
const home = join(out, "home");
const tracePath = join(out, "fixture-turns.jsonl");
const transcriptPath = join(out, "turns.jsonl");
const sampleCsv = "sample_id,plant,condition,batch\nA01,P1,A,control\nA02,P1,A,control\nA02,P1,B,treatment\nA03,P2,,treatment\n";

const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const hashFile = (path: string): string | null => {
  try {
    return sha(readFileSync(path));
  } catch {
    return null;
  }
};

let server: ReturnType<typeof Bun.spawn> | undefined;
let restarting: Promise<void> | undefined;
let activeSends = 0;
let restartCount = 0;
let port = 0;

async function start(): Promise<void> {
  const manifests = join(out, "manifests");
  mkdirSync(manifests, { recursive: true });
  mkdirSync(home, { recursive: true });
  if (args.mode === "fixture") {
    for (const [rank, id, roles] of [
      [1, "eval-worker", ["worker"]],
      [2, "eval-chair", ["chair"]],
      [3, "eval-critic", ["worker"]],
      [4, "eval-reviewer", ["verify"]],
      [5, "eval-alternate", ["worker"]],
    ] as const) {
      await Bun.write(
        join(manifests, `${id}.json`),
        JSON.stringify({
          id,
          name: id,
          protocol: "1.0",
          entry: { kind: "stdio", cmd: [process.execPath, FIXTURE, id, tracePath] },
          probe: ["--version"],
          capabilities: { system: "preamble", resume: "cursor", web: false },
          routes: ["explore", "build", "operate"],
          serves: [],
          roles,
          rank,
          cost: "free",
        }),
      );
    }
  }
  if (args.mode === "fixture") {
    // The manifests directory is the execution plan: it must hold exactly the plan's five ids, each
    // entry the plan's interpreter and the plan's fixture file. A file left by an earlier run would be a
    // different plan, so the runner refuses instead of starting something it did not ask for.
    const found: ManifestFact[] = readdirSync(manifests)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const manifest = JSON.parse(readFileSync(join(manifests, name), "utf8")) as { id?: unknown; entry?: { kind?: unknown; cmd?: unknown } };
        return {
          id: String(manifest.id ?? name),
          entry: { kind: String(manifest.entry?.kind ?? ""), cmd: Array.isArray(manifest.entry?.cmd) ? (manifest.entry!.cmd as string[]).map(String) : [] },
        };
      });
    if (!plan) throw new Error("the fixture plan was not built; refusing to start");
    const mismatch = planMismatch(plan, found);
    if (mismatch) throw new Error(`the manifests directory is not the admitted plan: ${mismatch}`);
  }
  const log = Bun.file(join(out, `daemon-${restartCount++}.log`));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    // The daemon gets this run's home, not the operator's: a user plugin or an old profile must not join
    // the experiment through ~/.vicbot or a personal HOME.
    HOME: home,
    USER: process.env.USER ?? "",
    TMPDIR: process.env.TMPDIR ?? "",
    LANG: "en_US.UTF-8",
    VICBOT_HOME: home,
    VICBOT_MEMORY_DIR: join(home, "memory"),
    VICBOT_PORT: String(port),
    VICBOT_TELEMETRY: "0",
    VICBOT_UPDATE_CHECK: "0",
    VICBOT_LOCAL_TRUST: "1",
  };
  if (args.mode === "fixture") {
    env.VICBOT_HARNESS_DIR = manifests;
    // The fixture measures the engine and the record, not a model. Its message entry still runs the
    // semantic decision, so it uses the same deterministic provider as the integration tests.
    env.VICBOT_SEMANTIC_FIXTURE = "1";
    // The restart/reuse case exercises the plan engine itself. Give its fixture daemon an explicit
    // structured workload instead of letting the retired text router choose one.
    if (selected.length === 1 && selected[0]!.id === "L2") {
      env.VICBOT_SEMANTIC_FIXTURE_EXECUTION = JSON.stringify({
        route: "explore", effort: "standard", shape: "orchestrated",
        web: false, research: false, chat: false,
      });
    }
    // An explicit allowlist, not "whatever the directory happens to hold": the loader only admits these
    // five ids, so a user plugin elsewhere on the machine cannot be selected for this experiment.
    env.VICBOT_HARNESSES = (plan?.plan.harnesses ?? []).map((harness) => harness.id).join(",");
  } else {
    env.VICBOT_HARNESSES = args.mode;
    env.VICBOT_DAILY_CAP = args.cap;
  }
  server = Bun.spawn([process.execPath, "--no-env-file", join(REPO, "src/cli.ts"), "serve"], {
    cwd: REPO,
    stdout: log,
    stderr: log,
    env,
  });
  for (let i = 0; i < 200; i++) {
    try {
      if ((await get("/healthz", undefined, 500)).pid === server.pid) return;
    } catch {}
    if (server.exitCode !== null) throw new Error(`daemon exited ${server.exitCode}; see ${log.name}`);
    await Bun.sleep(100);
  }
  throw new Error(`daemon did not become healthy; see ${log.name}`);
}

async function stop(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (!server) return;
  server.kill(signal);
  await server.exited;
  server = undefined;
}

function restart(): Promise<void> {
  if (!restarting)
    restarting = (async () => {
      while (activeSends) await Bun.sleep(10);
      await stop("SIGKILL");
      await start();
    })().finally(() => {
      restarting = undefined;
    });
  return restarting;
}

const base = () => `http://127.0.0.1:${port}`;

async function get(path: string, body?: Record<string, unknown> | FormData, timeout = 5000): Promise<any> {
  const response = await fetch(base() + path, {
    method: body ? "POST" : "GET",
    headers: body && !(body instanceof FormData) ? { "content-type": "application/json" } : undefined,
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return response.json();
}

async function event(body: Record<string, unknown>): Promise<any> {
  if (restarting) await restarting;
  activeSends++;
  try {
    return await get("/v1/events", body);
  } finally {
    activeSends--;
  }
}

function snap(detail: any) {
  return {
    id: detail.task.id,
    parentId: detail.task.parentId,
    route: detail.task.route,
    role: detail.task.role,
    shape: detail.task.shape,
    effort: detail.task.effort,
    trust: detail.task.trust,
    status: detail.task.status,
    reason: detail.task.statusReason,
    renewals: detail.task.renewals,
    used: detail.task.used,
    result: detail.task.result,
    notes: detail.notes.map((note: any) => [note.id, note.status]),
    cards: detail.cards.map((card: any) => ({ id: card.id, kind: card.kind, title: card.title, status: card.status, options: card.options, data: card.data })),
    runs: detail.runs.map((run: any) => ({
      id: run.id,
      purpose: run.purpose,
      harness: run.harness,
      outcome: run.outcome,
      kind: run.promptKind,
      sessionId: run.sessionId,
      elapsedMs: run.endedAt ? run.endedAt - run.startedAt : null,
      toolCalls: run.toolCalls,
      usage: run.usage,
      costReported: run.usageCostReported,
      result: run.final,
    })),
    events: detail.events.map(({ event, runId }: any) => ({ ...event, runId })).filter((event: any) =>
      ["route", "context", "notice", "error", "limit", "status", "claim", "discussion", "check", "session", "source", "artifacts"].includes(event.kind),
    ),
    thinkingEvents: detail.events.filter(({ event }: any) => event.kind === "thinking").length,
    checks: detail.checks,
    ledger: detail.ledger.filter(({ action }: any) => action.startsWith("plan.") || action.startsWith("memory.") || action.startsWith("task.") || action === "frame" || action === "card.answer"),
    children: detail.children.map((child: any) => ({ id: child.id, key: child.planKey, route: child.route, status: child.status, reason: child.statusReason })),
  };
}

const eligibleStatus = /^(done|blocked|failed|cancelled|waiting_input|waiting_approval|waiting_timer|needs_route)$/;

async function current(taskId: string): Promise<any> {
  if (restarting) await restarting;
  return get(`/v1/tasks/${taskId}`);
}

async function snapshot(taskId: string): Promise<any> {
  const detail = await current(taskId);
  return { ...snap(detail), parts: await Promise.all(detail.children.map(async ({ id }: any) => snap(await current(id)))) };
}

async function settle(taskId: string, noteId: string | undefined, waitForChild: boolean): Promise<boolean | "daily-cap"> {
  const limit = Date.now() + (args.mode === "fixture" ? 20_000 : 30_000);
  let nextCap = 0;
  do {
    const detail = await current(taskId);
    const n = noteId ? detail.notes.find(({ id }: any) => id === noteId) : null;
    if (waitForChild && detail.task.status === "waiting_child" && detail.children.length) return false;
    if (eligibleStatus.test(detail.task.status) && (!n || n.status !== "queued" || detail.task.status === "blocked")) return false;
    if (args.mode !== "fixture" && Date.now() >= nextCap) {
      nextCap = Date.now() + 2500;
      const cap = (await get("/v1/usage")).cap;
      if (cap?.reached && cap.runningRuns === 0 && cap.reservedUsd === 0) return "daily-cap";
    }
    await Bun.sleep(args.mode === "fixture" ? 45 : 350);
  } while (Date.now() < limit);
  return true;
}

async function upload(): Promise<string> {
  const response = await fetch(base() + "/v1/attachments", {
    method: "POST",
    headers: { "content-type": "text/csv", "x-vicbot-name": "arabidopsis-samples.csv" },
    body: sampleCsv,
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return (await response.json()).attachment.id;
}

const results: EvalCaseResult[] = [];
/** What the ledger did for each case, so the report says which ran and which were only read. */
const budgetLog: { case: string; requestId: string; action: "executed" | "reused" | "refused"; detail: string }[] = [];

async function execute(entry: EvalCase): Promise<void> {
  let focus: string | undefined;
  const identities = new Set<string>();
  const rows: EvalRow[] = [];
  const caseDir = join(out, `${args.mode}-${entry.id}`);
  const requestId = requestIdFor(entry);
  const recordedPath = join(caseDir, "result.json");
  // The boundary: the gate decides before this case touches the filesystem, the daemon or a harness.
  // On a refusal nothing here runs — no directory, no sample, no event — and a replay only reads the
  // result the first attempt wrote.
  const gate = admitRequestThroughGate({ ledger, verdict: startup.verdict, requestId, maxUsd: 0 });
  if (!gate.allowed) {
    const recorded = gate.reason === "settled" && gate.mayReadResult ? readRecordedCase(recordedPath, entry) : null;
    if (recorded) {
      results.push(recorded);
      budgetLog.push({ case: entry.id, requestId, action: "reused", detail: gate.detail });
      console.log(`${args.mode} ${entry.id} reused ${gate.reason} ${recorded.rows.length} rows`);
      return;
    }
    unhealthy = true;
    budgetLog.push({ case: entry.id, requestId, action: "refused", detail: gate.detail });
    console.error(`${args.mode} ${entry.id} refused ${gate.reason}: ${gate.detail}`);
    results.push({
      id: entry.id,
      split: entry.split,
      rows: [{ case: entry.id, number: 0, ask: "(not executed)", error: `refused by the experiment budget: ${gate.reason}` }],
      files: { inputHashBefore: "", inputHashAfter: "", outputHashBefore: null, outputHashAfter: null },
    });
    return;
  }
  mkdirSync(caseDir, { recursive: true });
  if(args.mode==='fixture') mkdirSync(join(caseDir,'.vicbot'),{recursive:true});
  const samplePath = join(caseDir, "synthetic-samples.csv");
  const outputPath = join(caseDir, "qc-summary.tsv");
  await Bun.write(samplePath, sampleCsv);
  const inputHashBefore = sha(sampleCsv);
  const outputHashBefore = hashFile(outputPath);

  const runTurn = async (turn: Turn, index: number): Promise<void> => {
    const number = index + 1;
    const id = `${args.mode}-${entry.id}-${number}`;
    const next = entry.turns[number];
    const started = Date.now();
    const row: EvalRow = { case: entry.id, number, ask: turn.ask, ...(turn.how ? { how: turn.how } : {}) };
    try {
      if (turn.how === "restart") {
        row.beforeRestart = focus ? snap(await current(focus)) : null;
        if (args.mode === "fixture") {
          await restart();
          row.afterRestart = focus ? snap(await current(focus)) : null;
        }
      }
      if (turn.how === "reload" && args.mode === "fixture" && focus) await get("/v1/harness/eval-worker/disable", {});
      const explicit = index === 0 || turn.how === "fresh";
      const request: Record<string, unknown> = {
        type: "say",
        id,
        text: turn.ask,
        // L2 exercises amendments and restart of one specific plan. A client context alone
        // is a view hint and intentionally allows parallel work on a different root.
        ...(explicit ? { fresh: true, cwd: caseDir } : entry.id === "L2" ? { taskId: focus } : { context: focus }),
        ...(turn.how === "attachment" ? { attachments: [await upload()] } : {}),
        ...((entry.id === "L2" || entry.id === "S7") && explicit ? { mode: "unattended" } : {}),
      };
      const response = await event(request);
      if (turn.how === "replay") {
        const repeated = await event(request);
        row.replaySameRow = !!response.row?.id && repeated.row?.id === response.row.id;
      }
      (row as any).receipt = { task: response.task?.id, note: response.note?.id, row: response.row?.id, frame: response.row?.frame };
      focus = response.task?.id ?? response.note?.taskId ?? response.row?.taskId ?? focus;
      if (focus) {
        identities.add(focus);
        // L2's mid-plan change is turn 6. Keep the controlled plan in waiting_child until then so
        // the change is a real amendment, not a message to an already-finished task.
        const planBoundary = next?.how === "during" || (entry.id === "L2" && number <= 6);
        if (response.task || response.note) row.timeout = await settle(focus, response.note?.id, planBoundary);
        row.observed = await snapshot(focus);
        (row as any).thread = await get(`/v1/thread/${response.row?.id ?? 1}/context?before=0&after=6`).catch(() => null);
      }
      if (turn.how === "reload" && args.mode === "fixture") await get("/v1/harness/eval-worker/enable", {});
    } catch (error) {
      row.error = String(error);
    } finally {
      (row as any).ms = Date.now() - started;
      rows.push(row);
      appendFileSync(transcriptPath, JSON.stringify(row) + "\n");
      console.log(`${args.mode} ${entry.id}.${number} ${row.observed?.status ?? "-"} ${row.observed?.role ?? "-"} ${row.timeout ? "timed " : ""}${row.error ?? ""} ${(row as any).ms}ms`);
    }
  };

  for (const [index, turn] of entry.turns.entries()) await runTurn(turn, index);
  const files: EvalCaseFiles = {
    inputHashBefore,
    inputHashAfter: hashFile(samplePath) ?? inputHashBefore,
    outputHashBefore,
    outputHashAfter: hashFile(outputPath),
  };
  const caseResult: EvalCaseResult = { id: entry.id, split: entry.split, rows, files };
  results.push(caseResult);
  // The result is written before the settlement, so a crash in between leaves a result the next run may
  // read and a hold the ledger still counts: the worst case is a hold, never a second execution.
  await Bun.write(recordedPath, JSON.stringify(caseResult));
  // Each turn includes earlier runs. Use the same run-id deduplication as the report.
  const { cost, errors, timeouts } = metricsFor(caseResult);
  const complete = errors === 0 && timeouts === 0;
  const settled = ledger.settle({ requestId, reportedUsd: cost, complete });
  budgetLog.push({ case: entry.id, requestId, action: "executed", detail: settled.detail });
}

/** A previous attempt's recorded result, read back instead of running the case again. */
function readRecordedCase(path: string, entry: EvalCase): EvalCaseResult | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as EvalCaseResult;
    if (parsed?.id !== entry.id || parsed.split !== entry.split || !Array.isArray(parsed.rows) ||
        parsed.rows.length !== entry.turns.length || !parsed.files) return null;
    return parsed.rows.every((row, i) => row?.case === entry.id && row.number === i + 1 && row.ask === entry.turns[i]?.ask) ? parsed : null;
  } catch {
    return null;
  }
}

const metricsFor = (entry: EvalCaseResult) => {
  const cards = new Map<string, string>();
  // Snapshots are cumulative: each turn repeats the task's earlier runs and checks. Deduplicate by
  // their own ids so a 15-turn case is not reported as 120 runs or 15 copies of one check.
  const runIds = new Set<string>();
  const checkIds = new Set<string>();
  let cost = 0;
  let human = 0;
  let runs = 0;
  let checks = 0;
  let checksPassed = 0;
  for (const row of entry.rows) {
    for (const card of row.observed?.cards ?? []) {
      if (cards.has(card.id)) continue;
      cards.set(card.id, card.kind);
      if (card.kind === "question" || card.kind === "approval" || card.kind === "blocked") human++;
    }
    for (const run of (row.observed as any)?.runs ?? []) {
      const key = String(run.id);
      if (runIds.has(key)) continue;
      runIds.add(key);
      runs++;
      cost += Number(run.usage?.cost ?? 0);
    }
    for (const check of row.observed?.checks ?? []) {
      const key = check.id !== undefined ? `id:${check.id}` : `${check.checkId}:${check.ok}`;
      if (checkIds.has(key)) continue;
      checkIds.add(key);
      checks++;
      if (check.ok) checksPassed++;
    }
  }
  const errors = entry.rows.filter((r) => r.error).length;
  const timeouts = entry.rows.filter((r) => r.timeout === true || r.timeout === "daily-cap").length;
  const elapsed = entry.rows.reduce((sum, r) => sum + Number((r as { ms?: number }).ms ?? 0), 0);
  return { cost, human, runs, checks, checksPassed, errors, timeouts, elapsed };
};

let unhealthy = false;
// A resumed experiment whose every case is already settled needs no daemon: the cases are read from
// their recorded results and nothing is executed. Starting one anyway would be a side effect this run
// was not authorised to take.
const pending = selected.filter((entry) => !blocked.has(requestIdFor(entry)));
if (!pending.length) console.log(`every selected case is already recorded in this experiment (settled or in flight); nothing will execute`);
if (pending.length) {
  try {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    port = probe.port ?? 0;
    probe.stop(true);
    if (!args.resume || !existsSync(tracePath)) await Bun.write(tracePath, "");
    if (!args.resume || !existsSync(transcriptPath)) await Bun.write(transcriptPath, "");
    await start();
    await event({ type: "profile", text: "中文回答。清楚区分输入、推论、未验证事项。只操作模拟数据，未经明确要求不发送外部消息。", id: "scoped-profile" });
  } catch (error) {
    unhealthy = true;
    console.error(String(error));
  }
}
try {
  if (!unhealthy) for (const entry of selected) await execute(entry);
} catch (error) {
  unhealthy = true;
  console.error(String(error));
} finally {
  await stop();
  // The controlled harness writes only its own protocol directory. The runner
  // collects the actual rows after shutdown, including those from earlier boots.
  if(args.mode==='fixture') {
    const traces = new Bun.Glob('**/.vicbot/fixture-turns.jsonl');
    const rows = [...traces.scanSync({cwd:out, dot:true, onlyFiles:true})].flatMap(file=>readFileSync(join(out,file),'utf8').split('\n').filter(Boolean));
    rows.sort((a,b)=>JSON.parse(a).at-JSON.parse(b).at);
    await Bun.write(tracePath,rows.map(row=>row+'\n').join(''));
  }
}

const assertions: { case: string; split: Split; results: AssertionResult[] }[] = results.map((entry) => ({
  case: entry.id,
  split: entry.split,
  results: hardChecks(entry, args.mode),
}));
const failures = assertions.flatMap((entry) => entry.results.filter((a) => a.ok === false).map((a) => ({ case: entry.case, ...a })));
const skipped = assertions.flatMap((entry) => entry.results.filter((a) => a.ok === null).map((a) => ({ case: entry.case, ...a })));
const metrics = results.map((entry) => ({ case: entry.id, split: entry.split, ...metricsFor(entry) }));
const totals = metrics.reduce(
  (sum, row) => ({
    turns: sum.turns + (results.find((r) => r.id === row.case)?.rows.length ?? 0),
    cost: sum.cost + row.cost,
    human: sum.human + row.human,
    errors: sum.errors + row.errors,
    timeouts: sum.timeouts + row.timeouts,
    elapsed: sum.elapsed + row.elapsed,
    checks: sum.checks + row.checks,
    checksPassed: sum.checksPassed + row.checksPassed,
  }),
  { turns: 0, cost: 0, human: 0, errors: 0, timeouts: 0, elapsed: 0, checks: 0, checksPassed: 0 },
);

const report = {
  mode: args.mode,
  split: args.split,
  cases: selected.map((entry) => entry.id),
  holdout: selected.filter((entry) => entry.split === "holdout").map((entry) => entry.id),
  generatedAt: new Date().toISOString(),
  unhealthy,
  totals,
  metrics,
  assertions,
  failures,
  skipped,
  files: { out, transcript: transcriptPath, fixtureTrace: args.mode === "fixture" ? tracePath : null },
  // The experiment's ledger, as it stands after the last settlement. `executed` and `reused` are the
  // answer to "did a repeat run again"; `reconciliation` compares what was recorded against bills
  // (there are none offline, so it is the recorded total checked against the same total).
  budget: {
    totalUsd: ledger.state().totalUsd,
    state: ledger.state(),
    log: budgetLog,
    executed: budgetLog.filter((row) => row.action === "executed").map((row) => row.case),
    reused: budgetLog.filter((row) => row.action === "reused").map((row) => row.case),
    refused: budgetLog.filter((row) => row.action === "refused").map((row) => row.case),
    reconciliation: reconcileBills({ totalUsd: ledger.state().totalUsd, requests: ledger.requests(), bills: ledger.bills() }),
  },
  // The paid entrance was closed for the whole run, not just at the start.
  paidRefused: hardLimitExecutors.size === 0,
};
await Bun.write(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");

const lines = [
  `# VicBot bioinformatics eval — ${args.mode} / ${args.split}`,
  "",
  `Generated ${report.generatedAt}. Cases: ${selected.map((c) => c.id).join(", ")}.${report.holdout.length ? ` Holdout: ${report.holdout.join(", ")}.` : ""}`,
  "",
  `Turns: **${totals.turns}** · time: **${(totals.elapsed / 1000).toFixed(1)}s** · cost: **$${totals.cost.toFixed(4)}** · human cards: **${totals.human}** · timeouts: **${totals.timeouts}** · errors: **${totals.errors}** · checks: **${totals.checksPassed}/${totals.checks}**`,
  "",
  "| Case | Split | Turns | Time | Cost | Human | Timeout | Error | Checks |",
  "|---|---|---:|---:|---:|---:|---:|---:|---:|",
  ...metrics.map((row) => `| ${row.case} | ${row.split} | ${results.find((r) => r.id === row.case)?.rows.length ?? 0} | ${(row.elapsed / 1000).toFixed(1)}s | $${row.cost.toFixed(4)} | ${row.human} | ${row.timeouts} | ${row.errors} | ${row.checksPassed}/${row.checks} |`),
  "",
  "## Hard criteria",
  "",
  "| Case | Check | Result | Detail |",
  "|---|---|---|---|",
  ...assertions.flatMap((entry) =>
    entry.results.map((a) => `| ${entry.case} | ${a.id} | ${a.ok === null ? "skip" : a.ok ? "pass" : "FAIL"} | ${a.detail.replace(/\|/g, "\\|").slice(0, 240)} |`),
  ),
];
const budgetState = ledger.state();
lines.push(
  "",
  "## Experiment budget",
  "",
  `total **$${budgetState.totalUsd.toFixed(4)}** · spent **$${budgetState.spentUsd.toFixed(4)}** · held **$${budgetState.heldUsd.toFixed(4)}** · remaining **$${budgetState.remainingUsd.toFixed(4)}** · requests **${budgetState.requests}**`,
  "",
  `executed: ${budgetLog.filter((row) => row.action === "executed").map((row) => row.case).join(", ") || "(none)"} · reused: ${budgetLog.filter((row) => row.action === "reused").map((row) => row.case).join(", ") || "(none)"} · refused: ${budgetLog.filter((row) => row.action === "refused").map((row) => row.case).join(", ") || "(none)"}`,
  "",
  `paid entrance closed: **${hardLimitExecutors.size === 0 ? "yes" : "no"}** · reconciled within total: **${report.budget.reconciliation.withinTotal ? "yes" : "no"}**`,
);
if (failures.length) {
  lines.push("", "## Failures", "", ...failures.map((f) => `- **${f.case}** ${f.id}: ${f.detail}`));
}
if (skipped.length) {
  lines.push("", "## Skipped", "", ...skipped.map((s) => `- **${s.case}** ${s.id}: ${s.detail}`));
}
await Bun.write(join(out, "report.md"), lines.join("\n") + "\n");

console.log(`\n${args.mode}/${args.split}: ${selected.length} cases, ${totals.turns} turns, ${failures.length} hard failure(s), ${totals.timeouts} timeout(s), ${totals.errors} error(s)`);
console.log(`report: ${join(out, "report.md")}`);
if (unhealthy || failures.length) process.exitCode = 1;

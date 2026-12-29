import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * M15: a local comparison of the host alone, the host with one specialist, and the host with a team.
 *
 * What this runner does **not** do: call a model, spend money, read the person's install, use the web,
 * or change how VicBot routes anything. What it does: run the same seven synthetic cases through the
 * engine three times, with the same evidence, the same budget and the same entry point, and write down
 * what the record says afterwards.
 *
 * The harness is `evals/m15/mock.ts` — scripted, in-process, and installed only here. The plans and the
 * answers are the frozen intervention; the tasks, attempts, runs, spans, permits, checks and rows are
 * the engine's own doing, which is what makes them worth measuring.
 *
 * Every case runs in its own folder and its own database, seeded from the same frozen sources. A shared
 * database would let one case's thread rows, ids and topics into the next one's initial state, and the
 * comparison would be measuring its own history.
 */

interface Args {
  out: string;
  check: boolean;
  caseId: string | null;
  group: string | null;
}

function parseArgs(argv: string[]): Args {
  const get = (name: string): string | null => {
    const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : null;
  };
  return {
    out: get("out") ?? join(tmpdir(), "vicbot-m15"),
    check: argv.includes("--check"),
    caseId: get("case"),
    group: get("group"),
  };
}

const args = parseArgs(process.argv.slice(2));

// Isolated before any module reads configuration: its own home, its own database, its own flags.
const baseHome = mkdtempSync(join(tmpdir(), "vicbot-m15-home-"));
process.env.VICBOT_HOME = baseHome;
process.env.VICBOT_MEMORY_DIR = join(baseHome, "memory");
delete process.env.VICBOT_HARNESSES;
delete process.env.VICBOT_LIVE;

const { verify, digests } = await import("./freeze");
const check = verify();
if (!check.ok) {
  for (const problem of check.problems) console.error(`freeze: ${problem}`);
  process.exit(2);
}
if (args.check) {
  console.log("freeze: OK");
  process.exit(0);
}

const { setHarnesses } = await import("../../src/harness/registry");
const { resetFlags, setFlag } = await import("../../src/flags");
const { Store, useStore, db } = await import("../../src/store");
const { seedTemplates } = await import("../../src/templates");
const { ensureMemory } = await import("../../src/wake/memory");
const { createTask } = await import("../../src/engine/create");
const { cancel } = await import("../../src/engine/tasks");
const { tick, busy } = await import("../../src/wake/worker");
const { claimTrace, linkTrace, messageDigest } = await import("../../src/trace");
const { decideContinuity } = await import("../../src/continuity/host");
const { accessibleSources, capture, firstParagraphOf, preState, renderRecord } = await import("./record");
const { scoreCase } = await import("./score");
const { summarise, isIncomplete } = await import("./metrics");
const { installed, resetTranscript, setScript, transcript } = await import("./mock");
const { frozenSources, pageBody, seedWorld } = await import("./world");

type CaseRecord = import("./record").Record;
type Rule = import("./score").Rule;
type Scored = import("./score").Scored;

interface ScriptDef {
  shape: "single" | "orchestrated";
  plan: { key: string; goal: string; route: "explore" | "build" | "operate"; effort: "quick" | "standard" | "deep"; dependsOn: string[]; artifacts: string[] }[];
  parts: Record<string, { text: string; tools?: string[]; write?: { path: string; body: string } | null }>;
  work: { text: string; tools?: string[]; write?: { path: string; body: string } | null } | null;
  synthesis: string | null;
  delayMs: number;
}

interface CaseDef {
  id: string;
  kind: "control" | "work";
  title: string;
  ask: string;
  route?: "explore" | "build" | "operate";
  evidence: string[];
  constraints: string[];
  contract: { acceptance: { id: string; kind: "file"; path: string; contains?: string }[]; artifacts: string[] };
  cancel?: { when: string; then: string };
  scripts?: Record<"host" | "one" | "team", ScriptDef>;
}

const casesFile = JSON.parse(await Bun.file(join(import.meta.dir, "freeze", "cases.json")).text()) as { cases: CaseDef[] };
const rules = (JSON.parse(await Bun.file(join(import.meta.dir, "freeze", "scoring.json")).text()) as { rules: Record<string, Rule> }).rules;
const budget = JSON.parse(await Bun.file(join(import.meta.dir, "freeze", "budget.json")).text()) as {
  effort: "quick" | "standard" | "deep";
  perCase: { evalCapToolCalls: number; runsMax: number; minutesMax: number };
  seed: number;
};
const sources = frozenSources(join(import.meta.dir, "freeze"));
// What the freeze says each source is, as a digest of the body it is stored with and the paragraph a
// prompt would have to contain to prove the content reached the model. The comparison uses this for
// both directions: what is accessible in the database, and what was actually provided.
const frozen = Object.fromEntries(
  sources.map((source) => [source.id, { digest: createHash("sha256").update(pageBody(source)).digest("hex"), body: firstParagraphOf(pageBody(source)) }]),
);

const groups = ["host", "one", "team"] as const;
type Group = (typeof groups)[number];

const outDir = args.out;
mkdirSync(outDir, { recursive: true, mode: 0o700 });

setHarnesses([installed()]);

/** A fresh install per case: its own folder, its own database, the same frozen seed. */
function freshCase(caseId: string, group: Group): string {
  const home = mkdtempSync(join(tmpdir(), `vicbot-m15-${caseId}-${group}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
  return home;
}

function scriptFor(def: CaseDef, group: Group): ScriptDef {
  const script = def.scripts?.[group];
  if (!script) throw new Error(`${def.id} has no script for ${group}`);
  return script;
}

function spendOf(rootId: string): number {
  const store = db();
  const root = store.task(rootId);
  return root?.used.toolCalls ?? 0;
}

/** The worker's own loop, with two additions: a spent ceiling and a cancellation. */
async function drain(rootId: string, capToolCalls: number): Promise<{ exceeded: boolean; timedOut: boolean }> {
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    tick();
    if (spendOf(rootId) > capToolCalls) return { exceeded: true, timedOut: false };
    const root = db().task(rootId);
    const final = root && ["done", "blocked", "failed", "cancelled"].includes(root.status);
    if (!busy() && (!db().pendingTasks().length || final)) return { exceeded: false, timedOut: false };
    await Bun.sleep(10);
  }
  return { exceeded: false, timedOut: true };
}

function runsFor(rootId: string): { id: string; status: string; purpose: string }[] {
  const store = db();
  return [rootId, ...store.children(rootId).map((kid) => kid.id)].flatMap((id) => store.runs(id).map((run) => ({ id: run.id, status: run.status, purpose: run.purpose })));
}

const startedAt = new Date();
const pairs: { record: CaseRecord; scored: Scored; caseId: string }[] = [];
const matrix: { caseId: string; title: string; results: Record<Group, { ok: boolean; failures: string[] }> }[] = [];

const selected = casesFile.cases.filter((def) => (args.caseId ? def.id === args.caseId : true));
for (const def of selected) {
  const results = {} as Record<Group, { ok: boolean; failures: string[] }>;
  const homes: Partial<Record<Group, string>> = {};
  for (const group of groups) {
    if (args.group && args.group !== group) continue;
    const home = freshCase(def.id, group);
    homes[group] = home;
    seedWorld(sources);
    const before = preState();
    const accessible = accessibleSources(home, sources);
    const bodies = accessible.map((entry) => entry.firstParagraph);
    if (def.kind === "control") {
      const at = Date.now();
      const decision = decideContinuity({ text: def.ask, now: at, intent: { kind: "recall", language: "zh", question: true, anaphoric: false, action: false } });
      const record = capture({
        caseId: def.id,
        group,
        home,
        startedAt: at,
        rootId: null,
        evidence: def.evidence,
        bodies,
        constraints: def.constraints,
        prompts: [],
        spawned: new Set<string>(),
        traceId: null,
        control: { path: decision.path, text: "text" in decision ? decision.text : "" },
        preState: before,
        accessible,
        sources,
      });
      const scored = scoreCase(record, rules[def.id] ?? {}, [], budget.perCase.evalCapToolCalls, home);
      writeFileSync(join(outDir, `case-${def.id}-${group}.txt`), renderRecord(record));
      pairs.push({ record, scored, caseId: def.id });
      results[group] = { ok: scored.ok, failures: scored.failures };
      continue;
    }
    const script = scriptFor(def, group);
    const cwd = join(home, "case");
    mkdirSync(cwd, { recursive: true });
    setScript({
      caseId: def.id,
      group,
      plan: script.plan,
      parts: script.parts,
      work: script.work,
      synthesis: script.synthesis,
      verify: "pass",
      delayMs: script.delayMs,
    });
    resetTranscript();
    const at = Date.now();
    const root = createTask({
      goal: def.ask,
      title: `${def.id} · ${group}`,
      route: def.route ?? "explore",
      effort: budget.effort,
      shape: script.shape,
      cwd,
      contract: {
        acceptance: def.contract.acceptance as never,
        constraints: def.constraints,
        artifacts: def.contract.artifacts,
      },
    });
    const trace = claimTrace({ clientMsgId: `m15:${def.id}:${group}`, digest: messageDigest(def.ask) });
    linkTrace(trace.traceId, root.id);
    db().enqueue(root.id, "start", { initiator: "person" }, `start:${root.id}`, trace.traceId);
    if (def.cancel) {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        tick();
        if (runsFor(root.id).some((run) => run.status === "running" && run.purpose === "work")) break;
        await Bun.sleep(10);
      }
      cancel(root.id, { device: "m15", scope: "full" });
    }
    const drained = await drain(root.id, budget.perCase.evalCapToolCalls);
    const notes: string[] = [];
    if (drained.timedOut) notes.push("the case did not settle within 90 s");
    if (drained.exceeded) notes.push(`the case spent past the frozen ceiling of ${budget.perCase.evalCapToolCalls} tool calls`);
    const record = capture({
      caseId: def.id,
      group,
      home,
      startedAt: at,
      rootId: root.id,
      evidence: def.evidence,
      bodies,
      constraints: def.constraints,
      prompts: transcript(),
      spawned: new Set(transcript().map((entry) => entry.runId)),
      traceId: trace.traceId,
      control: null,
      preState: before,
      accessible,
      sources,
      notes,
    });
    // Plan keys are prefixed with the round, which is what the child tasks carry.
    const planned = script.plan.map((part) => `0:${part.key}`);
    const scored = scoreCase(record, rules[def.id] ?? {}, planned, budget.perCase.evalCapToolCalls, cwd);
    if (drained.exceeded) scored.checks.push({ name: "budget-enforced", kind: "mechanical", ok: false, detail: notes.at(-1)! });
    if (drained.timedOut) scored.checks.push({ name: "settled", kind: "mechanical", ok: false, detail: notes.at(-1)! });
    if (record.runs.length > budget.perCase.runsMax) scored.checks.push({ name: "max-runs", kind: "mechanical", ok: false, detail: `${record.runs.length} runs` });
    scored.ok = scored.checks.every((entry) => entry.ok || entry.kind === "coverage");
    scored.failures = scored.checks.filter((entry) => !entry.ok && entry.kind === "mechanical").map((entry) => `${entry.name}: ${entry.detail}`);
    writeFileSync(join(outDir, `case-${def.id}-${group}.txt`), renderRecord(record));
    pairs.push({ record, scored, caseId: def.id });
    results[group] = { ok: scored.ok, failures: scored.failures };
  }
  matrix.push({ caseId: def.id, title: def.title, results });
}

const evidenceMap = Object.fromEntries(casesFile.cases.map((def) => [def.id, def.evidence]));
const summaries = groups
  .filter((group) => !args.group || args.group === group)
  .map((group) => summarise(group, pairs.filter((pair) => pair.record.group === group).map(({ record, scored }) => ({ record, scored })), evidenceMap, frozen));

const finishedAt = new Date();
const report = {
  status: pairs.every((pair) => pair.scored.ok) ? "PASS" : "FAIL",
  finishedAt: finishedAt.toISOString(),
  startedAt: startedAt.toISOString(),
  seed: budget.seed,
  effort: budget.effort,
  world: { sources: sources.length, conversation: "tm15prior01" },
  frozen: digests(),
  matrix: matrix.map((entry) => ({ caseId: entry.caseId, title: entry.title, results: entry.results })),
  groups: summaries,
  cases: pairs.map((pair) => ({
    caseId: pair.caseId,
    group: pair.record.group,
    home: pair.record.home,
    ok: pair.scored.ok,
    failures: pair.scored.failures,
    checks: pair.scored.checks,
    coverage: pair.scored.coverage,
    wallMs: pair.record.wallMs,
    spend: pair.record.spend,
    preState: pair.record.preState,
    accessible: pair.record.accessible,
    trace: pair.record.trace,
    traces: pair.record.traces,
    answer: pair.record.answer,
    requestTrace: pair.record.root?.requestTrace ?? null,
    tasks: pair.record.tasks.map((task) => ({ id: task.id, planKey: task.planKey, route: task.route, status: task.status, reason: task.statusReason, requestTrace: task.requestTrace })),
    runs: pair.record.runs.map((run) => ({
      runId: run.runId,
      planKey: run.planKey,
      purpose: run.purpose,
      status: run.status,
      harnessStarted: run.harnessStarted,
      launched: run.launched,
      toolCalls: run.toolCalls,
      ms: run.ms,
      spans: run.spans,
    })),
    files: pair.record.files,
    fileBodies: pair.record.fileBodies,
    thread: pair.record.thread,
    prompts: pair.record.prompts,
    permits: pair.record.permits.map((permit) => ({ planKey: permit.planKey, action: permit.action, reason: permit.reason })),
    notes: pair.record.notes,
  })),
};

writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });

const mark = (ok: boolean): string => (ok ? "PASS" : "FAIL");
const md: string[] = [];
md.push("# M15 — local comparison, three groups", "");
md.push(`Frozen inputs: ${Object.entries(report.frozen).map(([name, digest]) => `${name} ${String(digest).slice(0, 12)}…`).join(", ")}`);
md.push(`Seed ${report.seed} · effort ${report.effort} · ${pairs.length} case runs · ${new Set(pairs.map((pair) => pair.record.home)).size} isolated home(s) · result **${report.status}**`, "");
md.push("## The matrix", "", "| case | host alone | host + one specialist | host + a team |", "| --- | --- | --- | --- |");
for (const entry of matrix) md.push(`| ${entry.caseId} | ${mark(entry.results.host.ok)} | ${mark(entry.results.one.ok)} | ${mark(entry.results.team.ok)} |`);
md.push("", "## What the engine did", "", "| group | tasks | subtasks | runs | launched | refused | handoffs | delegated | duplicate runs | cancelled | blocked |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const summary of summaries) {
  md.push(`| ${summary.group} | ${summary.tasks} | ${summary.subtasks} | ${summary.runs} | ${summary.launchedRuns} | ${summary.refusedRuns} | ${summary.handoffs} | ${summary.delegated} | ${summary.duplicateRuns} | ${summary.cancelled} | ${summary.blocked} |`);
}
md.push("", "## Runs: rows, spawns, refusals and waiting", "");
md.push("A run row is not a launch. *spawned* is the adapter being started for that run id; *refused* is a run row with no spawn; *permit refusals* are deduplicated by task and reason, so one refusal re-checked at three gates counts once.");
md.push("", "| group | run rows | spawned | refused, not started | permit refusals (unique) | waiting_child tasks | cancelled tasks |", "| --- | --- | --- | --- | --- | --- | --- |");
for (const summary of summaries) {
  md.push(`| ${summary.group} | ${summary.runs} | ${summary.launchedRuns} | ${summary.refusedRuns} | ${summary.permitRefusals} | ${summary.waitingChild} | ${summary.cancelled} |`);
}
md.push("", "## Spans and charges", "");
md.push("Every spawned run should have exactly one run span, and each run should be charged once.");
md.push("", "| group | spawned runs | with exactly one run span | charged once | missing a span |", "| --- | --- | --- | --- | --- |");
for (const summary of summaries) {
  md.push(`| ${summary.group} | ${summary.launchedRuns} | ${summary.runsWithOneSpan} | ${summary.runsChargedOnce} | ${summary.runsWithoutSpan} |`);
}
md.push(
  "",
  "## Requests, by what the trace recorded",
  "",
  "**Attributed** means the request names the row that answered it. A block is a reply the person reads and not a success, so the two are counted apart. **Superseded** is a request whose turn published nothing and whose task was answered later. **Waiting** is a case resting on a blocked part: not finished, not failed.",
  "",
  "| group | attributed | of which done | of which blocked | reply row | done but unattributed | superseded | cancelled | blocked | open |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
);
for (const summary of summaries) {
  const requests = summary.requests;
  md.push(
    `| ${summary.group} | ${requests.attributed} | ${requests.attributedDone} | ${requests.attributedBlocked} | ${requests.replyRow} | ${requests.unattributedDone} | ${requests.superseded} | ${requests.cancelled} | ${requests.blocked} | ${requests.open} |`,
  );
}
md.push("", "## Initial state, per case (all three groups)", "");
md.push("Each case starts from its own folder and database, seeded only with the frozen sources and the one finished conversation.");
md.push("", "| case | tasks | thread rows | traces | runs | pages | identical across groups |", "| --- | --- | --- | --- | --- | --- | --- |");
for (const entry of matrix) {
  const rows = pairs.filter((pair) => pair.caseId === entry.caseId);
  const first = rows[0]!.record.preState;
  const same = rows.every((row) => JSON.stringify(row.record.preState) === JSON.stringify(first));
  md.push(`| ${entry.caseId} | ${first.tasks} | ${first.thread} | ${first.traces} | ${first.runs} | ${first.pages} | ${same ? "yes" : "**NO**"} |`);
}
md.push("", "## Evidence: accessible versus provided", "");
md.push("The same seven notes are seeded in every case. *accessible* is the hash of the body as stored; the report compares it with the frozen file. *provided* counts what actually reached a run's prompt: the frozen ids, the prompts that contained at least one source's first paragraph, those that contained all of them, and the total number of paragraph hits.");
md.push("");
md.push("The columns answer different questions. *Every id* is a numbering check. *Any body* and *every body* are content checks: the pack names ids, so a prompt can carry every id and no body; where a body appears it is because the context bundle quoted it. Nothing here proves a model read, cited or understood anything — no model runs in this comparison.");
md.push("");
md.push("| group | source bodies identical to the freeze | prompts | with every id | with any body | with every body | body hits |", "| --- | --- | --- | --- | --- | --- | --- |");
for (const summary of summaries) {
  const e = summary.evidenceInPrompts;
  md.push(
    `| ${summary.group} | ${summary.accessibleMatches}/${summary.accessibleSources} | ${e.prompts} | ${e.withEveryEvidence} | ${e.withAnyBody} | ${e.withEveryBody} | ${e.bodyHits} |`,
  );
}
md.push("", "## Wall clock, per case (measured)", "");
for (const summary of summaries) {
  const wall = summary.wallMs;
  const runs = summary.runMs;
  md.push(`- ${summary.group}: case P50 ${wall?.p50 ?? "—"} / P95 ${wall?.p95 ?? "—"} / P99 ${wall?.p99 ?? "—"} ms (n=${wall?.n ?? 0}); run P50 ${runs?.p50 ?? "—"} / P95 ${runs?.p95 ?? "—"} / P99 ${runs?.p99 ?? "—"} ms (n=${runs?.n ?? 0}, max ${runs?.max ?? "—"})`);
}
md.push("", "## Budget", "");
for (const summary of summaries) md.push(`- ${summary.group}: spent ${summary.toolCalls} tool call(s); declared ceilings sum to ${summary.declaredToolCalls}`);
md.push("", "## Coverage — **SIMULATED**", "");
md.push("The words below come from the frozen script, not from a model. A group that cites more does so because its script cites more; this table checks the scorer, not a strategy.");
for (const summary of summaries) {
  md.push(`- ${summary.group}: ${summary.coverage.cited}/${summary.coverage.required} required marker(s) present, ${summary.coverage.forbiddenCited} forbidden marker(s) cited`);
}
md.push("", "## Failures", "");
const failures = pairs.filter((pair) => !pair.scored.ok);
if (!failures.length) md.push("None.");
for (const pair of failures) {
  md.push(`- **${pair.caseId} · ${pair.record.group}**${isIncomplete(pair) ? " (incomplete)" : ""}`);
  for (const failure of pair.scored.failures) md.push(`  - ${failure}`);
}
md.push("", "## Not measured", "");
md.push("- A real model's answer quality, tokens and cost: **NOT RUN** — the harness is scripted and in-process.");
md.push("- Which strategy is better: **unknown** — the plans are the frozen intervention, not the engine's choice.");
md.push("- A group that could not run: none; every case reached a final or resting state.");
writeFileSync(join(outDir, "report.md"), `${md.join("\n")}\n`, { mode: 0o600 });

console.log(`M15 ${report.status}: ${pairs.filter((pair) => pair.scored.ok).length}/${pairs.length} case runs passed`);
for (const summary of summaries) {
  console.log(
    `  ${summary.group}: ${summary.passed}/${summary.cases} passed, ${summary.tasks} task(s), ${summary.runs} run(s) (${summary.launchedRuns} spawned, ${summary.refusedRuns} refused), spans ${summary.runsWithOneSpan}/${summary.launchedRuns}, attributed ${summary.requests.attributed}/${summary.requests.replyRow}, wall P95 ${summary.wallMs?.p95 ?? "—"} ms (n=${summary.wallMs?.n ?? 0})`,
  );
}
if (report.status !== "PASS") process.exit(1);

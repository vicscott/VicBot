import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Associative recall eval.
 *
 * It runs the real async entry point against the synthetic world in `associative-world.ts` and a
 * loopback planner. The planner only chooses candidate ids and terms; the evaluator decides whether
 * the evidence reached the original record. No public endpoint, paid model or real user record is
 * involved.
 */

const args = new Map<string, string>();
for (const raw of process.argv.slice(2)) {
  const [key, value] = raw.replace(/^--/, "").split("=");
  if (key) args.set(key, value ?? "true");
}
const seed = Number(args.get("seed") ?? "42") || 42;
const out = args.get("out") ?? join("/tmp", "vicbot-v2", "knowledge-associative");
const home = mkdtempSync(join(tmpdir(), "vicbot-eval-assoc-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = join(home, "memory");
process.env.VICBOT_HARNESSES = "null";

const { Store, useStore } = await import("../../src/store");
const { seedTemplates } = await import("../../src/templates");
const { ensureMemory } = await import("../../src/wake/memory");
const { retrieve } = await import("../../src/knowledge/retrieve");
const { associativeRecall, associativeRecallSettings } = await import("../../src/knowledge/associative");
const { seedAssociativeWorld, assocHitSatisfies, mockPlanner } = await import("./associative-world");

useStore(new Store(":memory:"));
seedTemplates();
ensureMemory();
const world = seedAssociativeWorld(seed);

interface ChatBody {
  model?: string;
  messages?: { role: string; content: string }[];
}

let calls = 0;
const plans: unknown[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = await req.json() as ChatBody;
    calls += 1;
    const response = mockPlanner(body);
    const payload = await response.clone().json() as { choices?: { message?: { content?: string } }[] };
    try {
      plans.push(JSON.parse(payload.choices?.[0]?.message?.content ?? "{}"));
    } catch {
      plans.push(null);
    }
    return response;
  },
});
process.env.VICBOT_ASSOCIATIVE_RECALL = "1";
process.env.VICBOT_ASSOCIATIVE_RECALL_URL = `http://127.0.0.1:${server.port}/v1/chat/completions`;
process.env.VICBOT_ASSOCIATIVE_RECALL_MODEL = "mock-planner";
process.env.VICBOT_ASSOCIATIVE_RECALL_MAX_CALLS_PER_DAY = "100";
process.env.VICBOT_ASSOCIATIVE_RECALL_TIMEOUT_MS = "4000";

interface Row {
  id: string;
  category: string;
  query: string;
  answerable: boolean;
  recall: number;
  precision: number;
  hits: { kind: string; title: string; snippet: string; ref: string; via?: string[]; graphHops?: number }[];
  wanted: string[];
  missed: string[];
  leaked: string[];
  baseRecall: number;
  baseHits: { kind: string; title: string; snippet: string; ref: string }[];
  baseLeaked: string[];
}

const rows: Row[] = [];
for (const testCase of world.cases) {
  const base = retrieve(testCase.query, "current", world.grant, { limit: 5, chars: 4000, candidates: 160 });
  const assoc = await associativeRecall({
    query: testCase.query,
    grant: world.grant,
    contextTaskId: testCase.contextTaskId,
    intent: "current",
    limit: 5,
    chars: 4000,
    candidates: 24,
    audience: "local",
  });
  const hits = assoc.hits;
  const baseHits = base.hits;
  const wanted = testCase.wants.map((want) => want.contains);
  const found = testCase.wants.filter((want) => hits.slice(0, 5).some((hit) => assocHitSatisfies(hit, want)));
  const baseFound = testCase.wants.filter((want) => baseHits.slice(0, 5).some((hit) => assocHitSatisfies(hit, want)));
  const leaked = hits.filter((hit) => testCase.forbidden?.some((needle) => `${hit.title}\n${hit.snippet}`.toLowerCase().includes(needle.toLowerCase()))).map((hit) => hit.title);
  const baseLeaked = baseHits.filter((hit) => testCase.forbidden?.some((needle) => `${hit.title}\n${hit.snippet}`.toLowerCase().includes(needle.toLowerCase()))).map((hit) => hit.title);
  rows.push({
    id: testCase.id,
    category: testCase.category,
    query: testCase.query,
    answerable: testCase.answerable,
    recall: !testCase.answerable ? (hits.length === 0 ? 1 : 0) : testCase.wants.length ? found.length / testCase.wants.length : 1,
    precision: testCase.answerable && hits.length ? found.length / Math.min(hits.length, 5) : hits.length === 0 ? 1 : 0,
    hits: hits.slice(0, 5).map((hit) => ({ kind: hit.kind, title: hit.title, snippet: hit.snippet, ref: hit.ref, via: hit.via, graphHops: hit.graphHops })),
    wanted,
    missed: testCase.wants.filter((want) => !found.includes(want)).map((want) => want.contains),
    leaked,
    baseRecall: !testCase.answerable ? (baseHits.length === 0 ? 1 : 0) : testCase.wants.length ? baseFound.length / testCase.wants.length : 1,
    baseHits: baseHits.slice(0, 5).map((hit) => ({ kind: hit.kind, title: hit.title, snippet: hit.snippet, ref: hit.ref })),
    baseLeaked,
  });
}

server.stop(true);

const answerable = rows.filter((row) => row.answerable);
const noAnswer = rows.filter((row) => !row.answerable);
const macro = (values: number[]) => values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 1000) / 1000 : 0;
const byCategory = [...new Set(rows.map((row) => row.category))].map((category) => {
  const band = rows.filter((row) => row.category === category);
  return {
    category,
    cases: band.length,
    recall: macro(band.map((row) => row.recall)),
    baseRecall: macro(band.map((row) => row.baseRecall)),
    noAnswerCorrect: band.filter((row) => !row.answerable).every((row) => row.recall === 1),
    leaked: band.reduce((sum, row) => sum + row.leaked.length, 0),
  };
});
const summary = {
  seed,
  home,
  cases: rows.length,
  answerable: answerable.length,
  noAnswer: noAnswer.length,
  recall5: macro(answerable.map((row) => row.recall)),
  baseRecall5: macro(answerable.map((row) => row.baseRecall)),
  precision: macro(answerable.map((row) => row.precision)),
  noAnswerCorrect: noAnswer.filter((row) => row.recall === 1).length,
  noAnswerBaseCorrect: noAnswer.filter((row) => row.baseRecall === 1).length,
  unauthorizedLeaks: rows.reduce((sum, row) => sum + row.leaked.length, 0),
  baseUnauthorizedLeaks: rows.reduce((sum, row) => sum + row.baseLeaked.length, 0),
  plannerCalls: calls,
  plannerOnly: plans.every((plan) => !!plan && typeof plan === "object" && !Object.hasOwn(plan as object, "answer")),
  settings: (() => {
    const settings = associativeRecallSettings();
    return { enabled: settings.enabled, problem: settings.problem, recipient: settings.recipient, hops: settings.hops };
  })(),
  byCategory,
  thresholds: {
    recall5: { target: ">= base", value: macro(answerable.map((row) => row.recall)), pass: macro(answerable.map((row) => row.recall)) >= macro(answerable.map((row) => row.baseRecall)) },
    noAnswer: { target: "all", value: `${noAnswer.filter((row) => row.recall === 1).length}/${noAnswer.length}`, pass: noAnswer.every((row) => row.recall === 1) },
    unauthorized: { target: "0", value: rows.reduce((sum, row) => sum + row.leaked.length, 0), pass: rows.every((row) => row.leaked.length === 0) },
    plannerOnly: { target: "no answer field", value: plans.every((plan) => !!plan && typeof plan === "object" && !Object.hasOwn(plan as object, "answer")), pass: plans.every((plan) => !!plan && typeof plan === "object" && !Object.hasOwn(plan as object, "answer")) },
  },
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "report.json"), JSON.stringify({ ...summary, rows }, null, 2));
writeFileSync(join(out, "cases.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
writeFileSync(join(out, "summary.md"), markdown(summary, rows));

function markdown(report: typeof summary, lines: Row[]): string {
  const table = report.byCategory
    .map((band) => `| ${band.category} | ${band.cases} | ${band.recall} | ${band.baseRecall} | ${band.noAnswerCorrect ? "yes" : "no"} | ${band.leaked} |`)
    .join("\n");
  return [
    `# Associative recall — seed ${report.seed}`,
    "",
    `World: one recent project, graph aliases and one/two-hop relations, a wiki page, a saved source and a project-private node.`,
    `Cases: ${report.cases} (${report.answerable} answerable, ${report.noAnswer} no-answer/unauthorized).`,
    "",
    "| category | cases | recall@5 | base recall@5 | no-answer correct | leaks |",
    "|---|---|---|---|---|---|",
    table,
    "",
    `Overall recall@5: ${report.recall5} (base ${report.baseRecall5}); precision@5: ${report.precision}; planner calls: ${report.plannerCalls}.`,
    `No-answer correct: ${report.noAnswerCorrect}/${report.noAnswer} (base ${report.noAnswerBaseCorrect}/${report.noAnswer}).`,
    `Unauthorized leaks: ${report.unauthorizedLeaks} (base ${report.baseUnauthorizedLeaks}).`,
    `Planner returned only plan fields: ${report.plannerOnly ? "yes" : "no"}.`,
    "",
    "## Cases",
    ...lines.map((row) => `- ${row.id} (${row.category}, ${row.query}): recall ${row.recall}, base ${row.baseRecall}${row.missed.length ? `, missed ${row.missed.join(", ")}` : ""}${row.leaked.length ? `, LEAK ${row.leaked.join(", ")}` : ""}`),
    "",
  ].join("\n");
}

console.log(JSON.stringify(summary.thresholds, null, 2));
console.log(`cases ${summary.cases} · recall@5 ${summary.recall5} (base ${summary.baseRecall5}) · no-answer ${summary.noAnswerCorrect}/${summary.noAnswer} · leaks ${summary.unauthorizedLeaks} · planner calls ${summary.plannerCalls}`);
console.log(`written to ${out}`);

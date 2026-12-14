import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The knowledge eval: does one query reach the right source?
 *
 * It runs the real entry point against a synthetic world in a temporary home, reports Recall@5 and
 * citation precision, and writes the cases out so a reviewer can check any line by hand.
 */

const args = new Map<string, string>();
for (const raw of process.argv.slice(2)) {
  const [key, value] = raw.replace(/^--/, "").split("=");
  if (key) args.set(key, value ?? "true");
}
const seed = Number(args.get("seed") ?? "42") || 42;
const out = args.get("out") ?? join("/tmp", "vicbot-v2", "knowledge");
const home = mkdtempSync(join(tmpdir(), "vicbot-eval-knowledge-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = join(home, "memory");
process.env.VICBOT_HARNESSES = "null";

const { Store, useStore } = await import("../../src/store");
const { retrieve, retrievalSurfaces } = await import("../../src/knowledge/retrieve");
const { seedKnowledge, hitSatisfies } = await import("./gold");

useStore(new Store(":memory:"));
const started = Date.now();
const world = seedKnowledge(seed);
const seeded = Date.now() - started;

interface Row {
  id: string;
  query: string;
  intent: string;
  answerable: boolean;
  recall: number;
  precision: number;
  hits: { kind: string; title: string; state: string; why: string[]; ref: string }[];
  missed: string[];
  ms: number;
}

const rows: Row[] = [];
const bands: number[] = [];
for (const testCase of world.cases) {
  const at = performance.now();
  const result = retrieve(testCase.query, testCase.intent, world.grants.host, { limit: 8 });
  const ms = performance.now() - at;
  bands.push(ms);
  if (!testCase.answerable) {
    rows.push({ id: testCase.id, query: testCase.query, intent: testCase.intent, answerable: false, recall: result.hits.length === 0 ? 1 : 0, precision: result.hits.length === 0 ? 1 : 0, hits: result.hits.map(brief), missed: [], ms: round(ms) });
    continue;
  }
  const top = result.hits.slice(0, 5);
  const found = testCase.wants.filter((want) => top.some((hit) => hitSatisfies(hit, want)));
  // Citation precision is measured over the results an answer would actually cite. The rest of the
  // list is context a reader can open; counting it as a citation would punish a retrieval for being
  // thorough, and reward one that stops after a single guess.
  const cited = result.hits.slice(0, 3);
  const correct = cited.filter((hit) => testCase.supports.some((want) => hitSatisfies(hit, want))).length;
  rows.push({
    id: testCase.id,
    query: testCase.query,
    intent: testCase.intent,
    answerable: true,
    recall: testCase.wants.length ? found.length / testCase.wants.length : 1,
    precision: cited.length ? correct / cited.length : 1,
    hits: result.hits.slice(0, 5).map(brief),
    missed: testCase.wants.filter((want) => !found.includes(want)).map((want) => `${want.kind}:${want.has}`),
    ms: round(ms),
  });
}

function brief(hit: { kind: string; title: string; state: string; why: string[]; ref: string }) {
  return { kind: hit.kind, title: hit.title, state: hit.state, why: hit.why, ref: hit.ref };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round(sorted[at]!);
}

const answerable = rows.filter((row) => row.answerable);
const noAnswer = rows.filter((row) => !row.answerable);
const macro = (values: number[]) => (values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0);
const summary = {
  seed,
  home,
  world: { conversations: world.conversations.length, pages: world.pages, sources: world.sources, concepts: world.concepts, unconfirmedCandidates: world.unconfirmed },
  cases: rows.length,
  answerable: answerable.length,
  noAnswer: noAnswer.length,
  recall5: macro(answerable.map((row) => row.recall)),
  citationPrecision: macro(answerable.map((row) => row.precision)),
  noAnswerCorrect: noAnswer.filter((row) => row.recall === 1).length,
  latencyMs: { p50: percentile(bands, 50), p95: percentile(bands, 95), max: round(Math.max(...bands)) },
  thresholds: {
    recall5: { target: 0.9, value: macro(answerable.map((row) => row.recall)), pass: macro(answerable.map((row) => row.recall)) >= 0.9 },
    citationPrecision: { target: 0.95, value: macro(answerable.map((row) => row.precision)), pass: macro(answerable.map((row) => row.precision)) >= 0.95 },
    noAnswer: { value: `${noAnswer.filter((row) => row.recall === 1).length}/${noAnswer.length}`, pass: noAnswer.every((row) => row.recall === 1) },
  },
  seededMs: seeded,
  surfaces: retrievalSurfaces(),
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "report.json"), JSON.stringify({ ...summary, rows }, null, 2));
writeFileSync(join(out, "cases.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
writeFileSync(join(out, "summary.md"), markdown(summary, rows));

function markdown(report: typeof summary, lines: Row[]): string {
  const table = Object.entries(report.thresholds)
    .map(([name, value]) => `| ${name} | ${(value as { target?: number }).target ?? "—"} | ${(value as { value: number | string }).value} | ${(value as { pass: boolean }).pass ? "PASS" : "FAIL"} |`)
    .join("\n");
  const missed = lines.filter((row) => row.missed.length);
  return [
    `# Knowledge retrieval — seed ${report.seed}`,
    "",
    `World: ${report.world.conversations} conversations, ${report.world.pages} pages, ${report.world.sources} sources, ${report.world.concepts} confirmed concepts, ${report.world.unconfirmedCandidates} unconfirmed candidates.`,
    `Cases: ${report.cases} (${report.answerable} answerable, ${report.noAnswer} no-answer).`,
    "",
    "| threshold | target | measured | result |",
    "|---|---|---|---|",
    table,
    "",
    `Latency: p50 ${report.latencyMs.p50} ms, p95 ${report.latencyMs.p95} ms, max ${report.latencyMs.max} ms.`,
    "",
    `Cases that missed a gold source: ${missed.length}.`,
    ...missed.slice(0, 20).map((row) => `- ${row.id} (${row.query}): missed ${row.missed.join(", ")}; got ${row.hits.map((hit) => `${hit.kind}:${hit.title}`).join(" | ")}`),
    "",
  ].join("\n");
}

console.log(JSON.stringify(summary.thresholds, null, 2));
console.log(`cases ${summary.cases} · recall@5 ${summary.recall5} · precision ${summary.citationPrecision} · no-answer ${summary.noAnswerCorrect}/${summary.noAnswer} · p95 ${summary.latencyMs.p95} ms`);
console.log(`written to ${out}`);

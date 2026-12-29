import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { createTask } from "../src/engine/create";
import { personSaid } from "../src/engine/host";
import { ensureMemory } from "../src/wake/memory";
import { indexKnowledgeMessage } from "../src/knowledge/extract";
import { extractKnowledgeRelations } from "../src/knowledge/relations";
import { knowledgeCandidates } from "../src/knowledge/graph";
import { grantForTask } from "../src/context/scope";

const ENV_KEYS = [
  "VICBOT_KAG_LLM",
  "VICBOT_KAG_LLM_URL",
  "VICBOT_KAG_LLM_MODEL",
  "VICBOT_KAG_LLM_TOKEN",
  "VICBOT_KAG_LLM_KINDS",
  "VICBOT_KAG_LLM_SCOPES",
  "VICBOT_KAG_LLM_REMOTE",
  "VICBOT_KAG_LLM_MAX_INPUT_CHARS",
  "VICBOT_KAG_LLM_MAX_OUTPUT_CHARS",
  "VICBOT_KAG_LLM_MAX_RELATIONS",
  "VICBOT_KAG_LLM_TIMEOUT_MS",
  "VICBOT_KAG_LLM_MAX_CALLS_PER_DAY",
  "VICBOT_KAG_LLM_MAX_COST_USD",
  "VICBOT_KAG_LLM_CALL_COST_USD",
  "VICBOT_LOCAL_CHAT_PORT",
  "VICBOT_LOCAL_CHAT_MODEL",
] as const;
const ORIGINAL = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const ORIGINAL_HOME = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };

let home = "";
let server: ReturnType<typeof Bun.serve> | null = null;
let requests: { body: { messages?: { role: string; content: string }[] } }[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-concept-model-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  for (const key of ENV_KEYS) delete process.env[key];
  requests = [];
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  server?.stop(true);
  server = null;
  for (const key of ENV_KEYS) {
    const value = ORIGINAL[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const [key, value] of Object.entries(ORIGINAL_HOME)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function startModel(relations: unknown[]): void {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push({ body: await req.json() as { messages?: { role: string; content: string }[] } });
      return Response.json({
        model: "mock-extractor",
        choices: [{ message: { role: "assistant", content: JSON.stringify({ relations }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 },
      });
    },
  });
  process.env.VICBOT_KAG_LLM = "1";
  process.env.VICBOT_KAG_LLM_URL = `http://127.0.0.1:${server.port}/v1/chat/completions`;
  process.env.VICBOT_KAG_LLM_MODEL = "mock-extractor";
}

test("the existing optional request returns entities and relations together, and the noise gate filters both", async () => {
  const t = createTask({ title: "图结构泛基因组", goal: "图结构泛基因组", route: "explore", effort: "standard" });
  const row = personSaid("PiggyBac 转座元件影响物种形成。论文标题有缺口。", t.id);
  indexKnowledgeMessage(row.id, { force: true });
  // The write only queues the optional pass; no model is called yet.
  expect(requests).toHaveLength(0);

  startModel([
    { subject: "PiggyBac", relation: "uses", object: "物种形成", quote: "PiggyBac 转座元件影响物种形成。" },
    { subject: "论文标题", relation: "uses", object: "缺口", quote: "论文标题有缺口。" },
  ]);
  const report = await extractKnowledgeRelations("message", String(row.id));
  // One request carried both endpoint entities and the relation; the field label pair was rejected
  // by the same noise rules the keyword picker applies, never repaired into a node.
  expect(requests).toHaveLength(1);
  expect(report).toMatchObject({ status: "written", relations: 1, written: 1, rejected: 1, call: true });
  expect(report.rejectedReasons).toContain("entity-noise");

  const grant = grantForTask(db().task(t.id)!);
  const candidates = knowledgeCandidates(grant);
  expect(candidates.some((item) => item.kind === "node" && item.label === "PiggyBac")).toBe(true);
  expect(candidates.some((item) => item.kind === "node" && item.label === "论文标题")).toBe(false);
  expect(candidates.some((item) => item.kind === "node" && item.label === "缺口")).toBe(false);
  // The endpoint entities keep their classification and stay reviewable; the edge is proposed too.
  const piggy = db().db.query("SELECT kind, verification, status FROM kag_node WHERE label = 'PiggyBac'").get() as { kind: string; verification: string; status: string };
  expect(piggy).toEqual({ kind: "gene", verification: "proposed", status: "active" });
  expect((db().db.query("SELECT COUNT(*) AS n FROM kag_edge").get() as { n: number }).n).toBe(1);
});

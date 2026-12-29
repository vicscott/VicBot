import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { literalExpansion, matchedClauseCount, matchesClauses } from "../src/answer/topic";
import { intentCapabilities } from "../src/capabilities/intents";
import { runLibraryIntent } from "../src/engine/library-intent";
import { knowledgeOnlyTask } from "../src/knowledge/intent";
import { route } from "../src/router";
import { libraryView } from "../src/library";
import { Store, useStore } from "../src/store";
import type { Task } from "../src/types";

const root = join(import.meta.dir, "..");
const source = (path: string) => readFileSync(join(root, path), "utf8");

const TARGET_FILES = [
  "src/router.ts",
  "src/engine/library-intent.ts",
  "src/knowledge/intent.ts",
  "src/capabilities/intents.ts",
  "src/answer/topic.ts",
];

function productionSources(dir = "src"): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...productionSources(path));
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

let previousMemoryDir: string | undefined;
let memoryDir: string;

beforeAll(() => {
  previousMemoryDir = process.env.VICBOT_MEMORY_DIR;
  memoryDir = mkdtempSync(join(tmpdir(), "vicbot-semantic-audit-"));
  process.env.VICBOT_MEMORY_DIR = memoryDir;
});

afterAll(() => {
  if (previousMemoryDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemoryDir;
  rmSync(memoryDir, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
});

describe("semantic decision inventory", () => {
  test("the targeted modules contain no local question parser or synonym table", () => {
    const code = Object.fromEntries(TARGET_FILES.map((path) => [path, source(path)]));

    expect(code["src/router.ts"]).not.toMatch(/\b(?:ASK|FOLLOW_UP|HISTORY|HOST_LOOKUP)\b/);
    expect(code["src/engine/library-intent.ts"]).not.toMatch(
      /\b(?:parseLibraryIntent|SAVE_EN|SAVE_ZH|LIST_EN|LIST_ZH|STOPWORDS|GENERIC_LIST_QUERIES)\b/,
    );
    expect(code["src/knowledge/intent.ts"]).not.toMatch(/\.(?:test|exec)\(/);
    expect(code["src/answer/topic.ts"]).not.toMatch(/\b(?:ALIASES|TOPIC_DEFINITIONS|FRAME|stripFrame|PHRASES|SYNONYMS)\b/);
    expect(code["src/capabilities/intents.ts"]).not.toMatch(/\bCovers\b|例如|比如|such as|\be\.g\./i);
  });

  test("routing never turns an ordinary question into direct chat without explicit caller syntax", () => {
    const questions = [
      "What tasks are running?",
      "Can you log into Outlook?",
      "请部署这个服务可以吗？",
      "帮我看看任务进度",
      "今天上海天气怎么样？",
      "Deep research the policy evidence",
      "the thing from the meeting",
    ];
    for (const text of questions) {
      const decision = route(text);
      expect(decision).toMatchObject({ route: "explore", chat: false, triage: true, designated: null });
      expect(decision.reason).toContain("triage by harness");
    }

    expect(route("用两句话解释 CAP 定理", "direct")).toMatchObject({ chat: true, triage: false });
    expect(route("@pi 用两句话解释 CAP 定理")).toMatchObject({
      designated: "pi",
      shape: "designated",
      triage: false,
      text: "用两句话解释 CAP 定理",
    });
    expect(route("?")).toMatchObject({ route: null, triage: false, chat: false });
  });

  test("capability descriptions state purpose only and carry no model-facing utterance examples", () => {
    const capabilities = intentCapabilities();
    expect(capabilities.length).toBeGreaterThan(0);
    const ids = new Set<string>();
    for (const capability of capabilities) {
      expect(ids.has(capability.id)).toBeFalse();
      ids.add(capability.id);
      expect(capability.description.trim()).toBe(capability.description);
      expect(capability.description.endsWith(".")).toBeTrue();
      expect(capability.description).not.toMatch(/\bCovers\b|例如|比如|such as|\be\.g\./i);
      expect(capability.description).not.toMatch(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u);
    }
  });

  test("lexical topic matching uses only the caller's terms and never expands a synonym", () => {
    const expansion = literalExpansion("psychiatry");
    expect(expansion.terms).toEqual(["psychiatry"]);
    expect(expansion.expanded).toEqual([]);
    expect(expansion.phrases).toEqual([]);
    expect(expansion.fragments).toEqual([]);
    expect(expansion.all).toEqual(["psychiatry"]);

    expect(matchedClauseCount("精神疾病研究", [["psychiatry"]])).toBe(0);
    expect(matchedClauseCount("psychiatric risk", [["psychiatry", "精神医学"]])).toBe(0);
    expect(matchesClauses("精神疾病研究", [["精神疾病", "psychiatry"]])).toBeTrue();
  });

  test("knowledge-only follows the structured decision, not the goal wording", () => {
    const base = {
      goal: "Have I read this paper before?",
      parentId: null,
      route: "explore",
      role: "chat",
      meta: {},
    } as unknown as Task;

    expect(knowledgeOnlyTask({ ...base, meta: { semanticKnowledgeOnly: "1" } })).toBeTrue();
    expect(knowledgeOnlyTask({ ...base, meta: { semanticKnowledgeOnly: "0" } })).toBeFalse();
    expect(knowledgeOnlyTask({ ...base, meta: { knowledgeOnly: "1" } })).toBeTrue();
    expect(knowledgeOnlyTask({ ...base, route: "build" })).toBeFalse();
    expect(knowledgeOnlyTask({ ...base, goal: "Summarize the literature", role: "explore" })).toBeFalse();
  });

  test("Library intents are typed operations and a read-only device cannot write", () => {
    const intentCode = source("src/engine/library-intent.ts");
    expect(intentCode).toContain("export type LibraryIntent");
    expect(intentCode).not.toMatch(/\b(?:parseLibraryIntent|SAVE_EN|SAVE_ZH|LIST_EN|LIST_ZH|STOPWORDS)\b/);

    const reply = runLibraryIntent(
      { kind: "save", url: "https://example.org/synthetic-audit", wechat: false, text: "synthetic audit" },
      { device: "audit-device", scope: "notify" },
    );
    expect(reply).toContain("read-only");
    expect(libraryView("").items).toHaveLength(0);
  });

  test("host actions stay behind a host binding and an explicit confirmation", () => {
    const actions = source("src/answer/host-actions.ts");
    const plan = source("src/answer/personal-plan.ts");
    const query = source("src/answer/personal-query.ts");
    const validator = source("src/semantics/validate.ts");
    const provider = source("src/semantics/pi-provider.ts");

    expect(actions).toContain("export function previewHostAction");
    expect(actions).toContain("export function confirmHostAction");
    expect(actions).toContain("HOST_ACTION_CONFIRM_TTL_MS");
    const previewSource = actions.slice(
      actions.indexOf("export function previewHostAction"),
      actions.indexOf("export function confirmHostAction"),
    );
    // The read-only half must not reach the executor or any writer it wraps.
    expect(previewSource).not.toMatch(/\bhostAction\s*\(/);
    expect(previewSource).not.toMatch(/\b(?:saveSource|submit|rememberSnapshot|rememberAction)\s*\(/);

    // The semantic entry may only plan a preview; the model-facing plan never calls the executor.
    expect(plan).toContain("previewHostAction");
    expect(plan).not.toMatch(/\bhostAction\s*\(/);
    expect(plan).not.toMatch(/\b(?:submit|saveSource|rememberSnapshot)\s*\(/);

    // The model contract names no internal id: only collect/select/expand and a position.
    expect(query).toContain("PersonalQueryHostAction");
    expect(query).not.toMatch(/\b(?:confirmedRow|snapshotId|rowId|sourceId|taskId)\b/);
    expect(validator).toContain("PERSONAL_QUERY_HOST_ACTION_KEYS");
    expect(validator).toContain("is not a host-action field");

    expect(provider).toContain('"hostAction"');
    expect(provider).toContain("<conversation_context>");

    const callers = productionSources()
      .filter((path) => path !== "src/answer/host-actions.ts")
      .filter((path) => /\bhostAction\s*\(/.test(source(path)));
    expect(callers).toEqual([]);
    for (const path of ["src/semantics/intake.ts", "src/semantics/types.ts", "src/engine/tasks.ts", "src/answer/index.ts"]) {
      expect(source(path)).not.toMatch(/\bhostAction\s*\(/);
    }
    expect(actions).not.toMatch(/\b(?:parse|classify|synonym|utterance)\b/i);
    expect(actions).not.toContain("new RegExp");
  });
});

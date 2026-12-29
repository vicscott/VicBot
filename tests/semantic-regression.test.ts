import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const source = (path: string) => readFileSync(join(root, path), "utf8");

describe("semantic decision regression checks", () => {
  test("every chat channel enters the semantic decision instead of the synchronous legacy intake", () => {
    for (const file of ["src/telegram.ts", "src/wechat.ts", "src/wecom-kf.ts", "src/feishu.ts"]) {
      const text = source(file);
      expect(text).toContain("intakeMessage");
      expect(text).not.toMatch(/\bintake\(/);
    }
  });

  test("personal knowledge never reinstates subject dictionaries or local utterance routing", () => {
    const paths = ["answer/personal-plan", "answer/topic", "answer/plan", "answer/decide", "engine/library-intent", "continuity/intent", "continuity/recall", "library-card", "semantics/pi-provider"];
    const code = paths.map(path => source("src/" + path + ".ts")).join("\n");
    for (const symbol of ["TOPIC_DEFINITIONS", "const ALIASES", "FRAME_PHRASES", "EN_HISTORY", "isReadingHistoryQuestion", "parseLibraryQuestion", "parseLibraryIntent", "classifyIntent(", "planContent("]) {
      expect(code).not.toContain(symbol);
    }
    const prompt = source("src/semantics/pi-provider.ts");
    for (const term of ["schizophrenia", "脑图谱", "psychiatry", "Illustrator"]) expect(prompt).not.toContain(term);
    expect(source("src/answer/personal-plan.ts")).not.toContain(".test(");
  });

  test("the Telegram-specific natural-language status rule stays retired", () => {
    expect(source("src/telegram-plugin.ts")).not.toContain("asksTelegramStatus");
    expect(source("src/engine/tasks.ts")).not.toContain("asksTelegramStatus");
  });

  test("production content classification does not consult the old lexical plan", () => {
    const text = source("src/content-plan-semantic.ts");
    expect(text).not.toContain("planContent(");
    expect(text).toContain("READING_IMAGE_LIMIT");
    expect(text).toContain(".classify(");
  });

  test("record answers are rank + answer, with explicit evidence ids", () => {
    const text = source("src/answer/semantic-record.ts");
    expect(text).toContain(".rank(");
    expect(text).toContain(".answer(");
    expect(text).toContain("usedIds");
    expect(text).toContain("answerFromRecord");
    expect(source("src/engine/tasks.ts")).toContain("semanticGaps");
  });

  test("semantic plans carry memory and answer structures through the HTTP entry", () => {
    expect(source("src/semantics/types.ts")).toContain('"answer"');
    expect(source("src/semantics/types.ts")).toContain("memory?: SemanticMemory");
    expect(source("src/server.ts")).toContain("applyEventWithSemantics");
    expect(source("src/server.ts")).toContain("planMessage");
  });

  test("the semantic path does not decide memory or article type from the old keyword helpers", () => {
    const tasks = source("src/engine/tasks.ts");
    expect(tasks).toContain("commitSemanticPersonMemory");
    expect(tasks.split("\n").filter((line) => line.includes("commitSemanticPersonMemory(")).every((line) => line.includes("understanding"))).toBeTrue();
    expect(tasks).not.toContain("commitPersonMemory(");
    expect(tasks).not.toContain("personMemoryRequest(");
    expect(tasks).not.toContain("memoryNotice");
  });

  test("no production fallback turns a semantic failure or omission into a memory write", () => {
    const intake = source("src/engine/intake.ts");
    expect(intake).not.toContain("explicitMemoryFallback");
    expect(intake).not.toContain("personMemoryRequest");
    expect(intake).not.toContain("RECOVERABLE_DECISION_FAILURES");
    expect(intake).toContain("semanticMemoryPlan");
    const loop = source("src/engine/loop.ts");
    expect(loop).not.toContain("commitPersonMemory");
    expect(loop).not.toContain("personMemoryRequest");
    expect(loop).not.toContain("memoryNotice");
    // The legacy exported functions remain for old callers and direct tests, but no channel or
    // engine path may use the keyword rule to decide a write.
    const producers = ["src/telegram.ts", "src/wechat.ts", "src/wecom-kf.ts", "src/feishu.ts", "src/server.ts", "src/engine/tasks.ts", "src/engine/intake.ts", "src/engine/loop.ts"];
    for (const path of producers) {
      expect(source(path)).not.toContain("personMemoryRequest(");
      expect(source(path)).not.toContain("commitPersonMemory(");
    }
  });
});

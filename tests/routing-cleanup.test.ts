import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planContent, contentPlanFor } from "../src/content-plan";
import { createTask } from "../src/engine/create";
import { DISCUSSION_META } from "../src/engine/discussion";
import { preparePlanDiscussion } from "../src/engine/plan-discussion";
import { intake } from "../src/engine/tasks";
import { normalizeTriage, resolveDispatchPlan } from "../src/engine/triage";
import { estimateWorkload, route } from "../src/router";
import { db, Store, useStore } from "../src/store";
import { ensureMemory, longNotes } from "../src/wake/memory";
import type { ArticleRecord } from "../src/types";

const root = join(import.meta.dir, "..");
const source = (path: string) => readFileSync(join(root, path), "utf8");
const actor = { device: "routing-cleanup", scope: "full" as const };

let previousMemoryDir: string | undefined;
let memoryDir: string;

beforeAll(() => {
  previousMemoryDir = process.env.VICBOT_MEMORY_DIR;
  memoryDir = mkdtempSync(join(tmpdir(), "vicbot-routing-cleanup-"));
  process.env.VICBOT_MEMORY_DIR = memoryDir;
});

afterAll(() => {
  if (previousMemoryDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemoryDir;
  rmSync(memoryDir, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
});

function article(title: string, body = ""): ArticleRecord {
  return {
    metadata: { title, description: null, accountName: null, accountAlias: null, author: null, publishedAt: null, coverImage: null, articleType: "post", copyright: null },
    paper: null,
    content: { textChars: body.length, htmlChars: 0, excerpt: body, truncated: false },
    evidence: body ? [{ id: "e1", section: "body", text: body, sourceUrl: "https://example.test/article" }] : [],
  } as ArticleRecord;
}

describe("router cleanup", () => {
  test("the router no longer contains workload or question keyword tables", () => {
    const text = source("src/router.ts");
    for (const name of [
      "ASK", "FOLLOW_UP", "HISTORY", "HOST_LOOKUP", "RESEARCH", "DEEP_REQUEST", "QUICK_REQUEST",
      "EXTERNAL_ACTION", "MAIL_ACTION", "DRAFT", "BUILD_WORK", "REMINDER", "HIGH_STAKES", "COMPARE",
      "DESIGN", "MULTI", "CURRENT_TIME", "CURRENT_FACT", "EXPLICIT_WEB", "ORCHESTRATE", "DISCUSS",
    ]) {
      expect(text).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(text).toContain("neutral fallback");
  });

  test("workload and discussion inference ignore every wording class", () => {
    for (const text of [
      "deep research the policy evidence",
      "今天上海天气怎么样？",
      "Fix the parser and run its tests",
      "帮我把这份 30 页 PDF 分成三部分并行总结",
      "请让多个子代理讨论后做深度研究",
      "What is the latest price?",
    ]) {
      expect(estimateWorkload(text)).toEqual({
        level: "light",
        effort: "quick",
        cap: "deep",
        shape: "single",
        research: false,
        web: false,
        orchestrate: false,
        direct: false,
        signals: ["neutral fallback"],
      });
      expect(route(text)).toMatchObject({ effort: "quick", shape: "single", research: false, web: false, triage: true });
    }
  });

  test("explicit syntax still decides designation, direct reply and empty input", () => {
    expect(route("@pi review the file")).toMatchObject({ designated: "pi", shape: "designated", effort: "quick", triage: false, text: "review the file" });
    expect(route("any text", "direct")).toMatchObject({ chat: true, triage: false, effort: "quick", shape: "single" });
    expect(route("???")).toMatchObject({ route: null, triage: false, chat: false });
  });
});

describe("content plan cleanup", () => {
  test("the lexical rule table is gone and content text is not classified", () => {
    const text = source("src/content-plan.ts");
    for (const name of ["RULES", "scoreRules", "leadingBonus", "isDatasetContent", "PRIMARY_THRESHOLD", "TAG_THRESHOLD", "TUTORIAL_FRAMING", "REVIEW_FRAMING"]) {
      expect(text).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    for (const [title, body] of [
      ["多文献综述与资源汇总", "逐篇比较 12 项研究。"],
      ["从零开始安装与配置 Bun 的教程", "步骤：安装、配置。"],
      ["2026年度基金项目申报通知", "截止时间为 2026 年 3 月 1 日。"],
      ["京都三日旅行攻略", "包含行程和酒店。"],
    ] as const) {
      expect(planContent(article(title, body))).toMatchObject({ primary: "general", tags: [], searchPaper: false });
    }
  });

  test("structured labels and explicit identifiers still drive the plan", () => {
    const withDoi = article("A short project update", "Reference DOI: 10.1038/s41586-026-00001-2");
    expect(planContent(withDoi)).toMatchObject({ primary: "paper", searchPaper: true });
    expect(contentPlanFor("tutorial", ["resources", "tutorial"], false)).toMatchObject({ primary: "tutorial", tags: ["resources"], searchPaper: false });
  });
});

describe("structured workload decisions", () => {
  test("a typed discussion flag has a validated producer without making every orchestration a discussion", () => {
    expect(source("src/types.ts")).toContain("discussionRequired?: boolean");
    expect(source("src/engine/loop.ts")).toContain("proposed.discussionRequired === true");
    expect(source("src/engine/loop.ts")).toContain('[DISCUSSION_META.required]: "1"');
    expect(source("templates/triage.md")).toContain("discussionRequired");
    const decision = normalizeTriage({ mode: "dispatch", effort: "deep", orchestrate: true, discussionRequired: true });
    expect(decision).toEqual({ mode: "dispatch", effort: "deep", orchestrate: true, discussionRequired: true });

    const ordinary = createTask({ goal: "neutral request", route: "explore", effort: "quick" });
    expect(preparePlanDiscussion(ordinary, undefined)).toEqual({ state: null });
    expect(resolveDispatchPlan(ordinary, decision!)).toMatchObject({ shape: "orchestrated", research: false });

    const flagged = createTask({ goal: "neutral request", route: "explore", effort: "quick", meta: { [DISCUSSION_META.required]: "1" } });
    expect(preparePlanDiscussion(flagged, undefined)).toEqual({ state: null, error: "this plan requires a structured discussion cast" });
    expect(resolveDispatchPlan(flagged, decision!)).toMatchObject({ shape: "orchestrated", research: false });
  });

  test("the neutral workload cap never downgrades a validated deep effort", () => {
    const task = createTask({ goal: "neutral request", route: "explore", effort: "quick" });
    expect(resolveDispatchPlan(task, { mode: "dispatch", route: "explore", effort: "deep" })).toMatchObject({ effort: "deep", research: false, web: false });
  });
});

describe("synchronous intake cleanup", () => {
  test("legacy free-text memory is not committed to long-term memory", () => {
    const text = "请记住我的实验模板是 QW-v2";
    const created = intake(text, { route: "explore", effort: "quick" }, actor);
    expect(created.task).toBeDefined();
    const target = createTask({ goal: "existing conversation", route: "explore", effort: "quick" });
    intake(text, { taskId: target.id }, actor);
    expect(longNotes().some((note) => note.text.includes("QW-v2"))).toBe(false);
    expect(db().task(target.id)).toBeDefined();
  });

  test("the explicit article-reading protocol still creates a reading task", () => {
    const result = intake("记住 https://example.org/routing-cleanup-paper", { fresh: true }, actor);
    expect(result.task?.meta.articleReading).toBe("1");
    expect(result.task?.meta.articleUrl).toBe("https://example.org/routing-cleanup-paper");
  });

  test("deterministic slash commands and explicit route pins remain", () => {
    const status = intake("/status", {}, actor);
    expect(status.task).toBeUndefined();
    const pinned = intake("neutral request", { route: "build", effort: "standard" }, actor);
    expect(pinned.task).toMatchObject({ route: "build", effort: "standard", shape: "single" });
  });
});

import { expect, test } from "bun:test";
import type { Team } from "../src/engine/team";
import { boardProblem, linkReadingGoal, liveTotals, normalizeTeam, sourceState } from "../ui/board-model";

test("link reading goals use delivery intent and keep the original link out of the sentence", () => {
  const task = { route: "explore" as const, goal: "An internal goal", meta: { articleReading: "1", articleLanguage: "zh", articleUrl: "https://example.org/article" } };
  expect(linkReadingGoal(task, "en")).toEqual({
    goal: "阅读并理解链接内容，总结后回复，并按记忆设置收录要点。",
    url: task.meta.articleUrl, zh: true, legacy: false,
  });
  expect(linkReadingGoal({ ...task, meta: { ...task.meta, articleDelivery: "save" } }, "en")?.goal)
    .toBe("阅读链接内容，将要点和出处保存到知识库。");
  expect(linkReadingGoal({ ...task, meta: { ...task.meta, articleDelivery: "summarize" } }, "en")?.goal)
    .toBe("阅读并理解链接内容，整理要点并回复。");
  expect(linkReadingGoal({ ...task, meta: { ...task.meta, articleUrl: "javascript:alert(1)" } }, "en")).toBeNull();
});

test("older forwarded cards get a concise goal while amendments and custom requests keep their wording", () => {
  const url = "https://example.org/article";
  const card = `文章标题\n转发卡片的正文摘录。\n${url}`;
  const task = { route: "explore" as const, goal: card, meta: { triageOriginal: card, actorDevice: "wecom-kf:test" } };
  expect(linkReadingGoal(task, "en")).toMatchObject({ url, zh: true, legacy: true });
  expect(linkReadingGoal({ ...task, goal: `仅检查这个网站是否可用 ${url}` }, "en")).toBeNull();
  expect(linkReadingGoal({ ...task, meta: { triageOriginal: card, actorDevice: "web:test" } }, "en")).toBeNull();
});

/** A `/team` answer from a daemon started before `board.packs` existed. */
const legacy = {
  rootId: "t1",
  discussion: [],
  board: {
    goal: "Compare two cohorts",
    status: "done",
    route: "explore",
    effort: "quick",
    owner: "pi",
    bots: ["Explore bot · pi"],
    doneWhen: [],
    parts: [],
    findings: [],
    files: [],
    open: [],
    checks: [],
    budget: { used: { toolCalls: 2, minutes: 1, cost: 0 }, limit: { toolCalls: 40, minutes: 20, cost: 1 } },
  },
} as unknown as Team;

test("a legacy board without packs normalizes to an empty list instead of throwing", () => {
  const tm = normalizeTeam(legacy);
  expect(tm.board.packs).toEqual([]);
  expect(tm.board.roster).toEqual([]);
  expect(tm.board.needs).toEqual([]);
  expect(tm.board.truncated).toBe(false);
  expect(tm.board.goal).toBe("Compare two cohorts");
  expect(boardProblem(tm.board)).toBeNull();
});

test("missing collection fields become empty lists, while a present non-list is reported", () => {
  const tm = normalizeTeam({
    rootId: "t2",
    discussion: null,
    board: { goal: "g", status: "done", findings: "not a list", roster: "nope", truncated: "yes" },
  } as unknown as Team);
  expect(tm.discussion).toEqual([]);
  expect(tm.board.bots).toEqual([]);
  expect(tm.board.parts).toEqual([]);
  expect(tm.board.findings).toEqual([]);
  expect(tm.board.checks).toEqual([]);
  expect(tm.board.packs).toEqual([]);
  expect(tm.board.roster).toEqual([]);
  expect(tm.board.needs).toEqual([]);
  expect(tm.board.truncated).toBe(false);
  expect(boardProblem(tm.board)).toContain("findings");
  expect(boardProblem(tm.board)).toContain("roster");
  expect(boardProblem(tm.board)).toContain("truncated");
});

test("a board without identity fields is reported, not invented", () => {
  const tm = normalizeTeam({ rootId: "t3", discussion: [], board: { effort: "quick" } } as unknown as Team);
  expect(boardProblem(tm.board)).toContain("goal");
  expect(boardProblem(normalizeTeam({ board: { goal: "g" } } as unknown as Team).board)).toContain("status");
});

test("a missing source endpoint is not an empty source ledger", () => {
  expect(sourceState(null, false)).toBe("empty");
  expect(sourceState(null, true)).toBe("unavailable");
  expect(sourceState({ sources: [] }, true)).toBe("unavailable");
  expect(sourceState({ sources: [{}] }, false)).toBe("present");
});

test("a live run adds to the drawer totals only while it is in flight", () => {
  const task = { used: { toolCalls: 2, minutes: 1, cost: 0.1 }, tokens: 100, inputTokens: 80, cacheRead: 20, cost: 0.05 };
  expect(liveTotals(task, null)).toEqual({ toolCalls: 2, minutes: 1, cost: 0.05, tokens: 100, inputTokens: 80, cacheRead: 20 });
  expect(liveTotals(task, { toolCalls: 3, minutes: 0.5, cost: 0.02, input: 40, output: 10, cacheRead: 30 })).toEqual({
    toolCalls: 5,
    minutes: 1.5,
    cost: 0.07,
    tokens: 150,
    inputTokens: 120,
    cacheRead: 50,
  });
});

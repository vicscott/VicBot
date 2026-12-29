import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTE_THRESHOLD } from "../src/config";
import { buildBundle } from "../src/context/bundle";
import { createTask } from "../src/engine/create";
import { isWechatUrl, normalizeTriage, resolveDispatchPlan, resolveTriageTarget, upgradeTargetTask } from "../src/engine/triage";
import { defaultTrust, lowerTrust } from "../src/engine/policy";
import { propose } from "../src/engine/contract";
import { intake } from "../src/engine/tasks";
import { estimateWorkload, route } from "../src/router";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory, remember } from "../src/wake/memory";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

test("router: syntax-only parser handles @harness designation without keyword word lists", () => {
  const designated = route("@codex fix this bug");
  expect(designated.designated).toBe("codex");
  expect(designated.shape).toBe("designated");
  expect(designated.triage).toBe(false);
  expect(designated.text).toBe("fix this bug");
  expect(designated.route).toBe("explore");
  expect(designated.effort).toBe("quick");
  expect(designated.confidence).toBe(1);

  const piDesignated = route("@pi-fast quick check");
  expect(piDesignated.designated).toBe("pi-fast");
  expect(piDesignated.triage).toBe(false);
  expect(piDesignated.text).toBe("quick check");
});

test("router: non-bounded natural-language requests still defer semantic routing to front-desk triage", () => {
  for (const text of [
    "Can you fix this bug?",
    "请部署这个服务可以吗？",
    "孕期环境对神经发育的影响",
    "今天带教老师又否定我，感觉压力很大，想找人说说话",
    "30字晚安提醒，写给女朋友",
    "deep research the policy evidence",
    "今天上海天气怎么样？",
    "the thing from the meeting",
    "Quel est l'effet de l'environnement prénatal sur le neurodéveloppement",
  ]) {
    const decision = route(text);
    expect(decision.triage).toBe(true);
    expect(decision.chat).toBe(false);
    expect(decision.designated).toBeNull();
    expect(decision.route).toBe("explore");
    expect(decision.confidence).toBeGreaterThanOrEqual(ROUTE_THRESHOLD);
    expect(decision.confidence).toBeLessThanOrEqual(1);
    expect(decision.text).toBe(text);
  }
});

test("router: bounded Chinese and English asks take one direct quick chat turn", () => {
  for (const text of [
    "用两句话通俗解释什么是电力系统的鸭子曲线（Duck Curve）",
    "帮我写一封 80 词的英文延期邮件草稿",
    "推荐 2 部周五晚上放松的电影",
    "Quickly explain what a monad is in two sentences.",
    "Draft a short note asking my advisor to move our meeting.",
  ]) {
    expect(route(text).triage).toBe(true);
    const decision = route(text, "direct");
    expect(decision).toMatchObject({ route: "explore", effort: "quick", shape: "single", chat: true, triage: false, web: false, research: false });
    expect(decision.reason).toContain("direct quick reply");
  }
  expect(route("@pi 用两句话解释 CAP 定理")).toMatchObject({ designated: "pi", effort: "quick", shape: "designated", triage: false });
});

test("workload: a neutral fallback never infers effort, web or research from wording", () => {
  const texts = [
    "用两句话解释 CAP 定理",
    "今天上海天气怎么样？",
    "What is the latest price for the Lite plan?",
    "在工作目录修复 parser.ts 并运行测试",
    "Fix the parser and run its tests",
    "帮我把这份 30 页 PDF 分成三部分并行总结",
    "系统综述 2021–2026 年 GLP-1 对心血管结局的影响",
    "Deep research the policy evidence",
    "Systematically compare GCAM, MESSAGEix and TIMES/MARKAL for industrial decarbonization",
    "请让多个子代理讨论后做深度研究",
  ];
  for (const text of texts) {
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
  }
  expect(estimateWorkload("用两句话解释 CAP 定理", "direct")).toMatchObject({ level: "light", effort: "quick", shape: "single", direct: true });
});

test("structured triage decisions still choose research, web and orchestration", () => {
  const task = createTask({ goal: "neutral request", route: "explore", effort: "quick" });
  expect(resolveDispatchPlan(task, { mode: "dispatch", route: "explore", research: true })).toMatchObject({
    shape: "orchestrated", research: true, web: true, effort: "deep",
  });
  expect(resolveDispatchPlan(task, { mode: "dispatch", route: "explore", effort: "deep", web: true })).toMatchObject({
    shape: "single", research: false, web: true, effort: "deep",
  });
  expect(resolveDispatchPlan(task, { mode: "dispatch", route: "explore", orchestrate: true })).toMatchObject({
    shape: "orchestrated", research: false,
  });
});

test("intake: a bounded ask starts chat directly, while explicit effort still wins", () => {
  const direct = intake("用两句话解释 CAP 定理", {}, { device: "test", scope: "full" }, {kind:"chat", language:"zh", question:true, anaphoric:false, action:false});
  expect(direct.task).toMatchObject({ route: "explore", effort: "quick", shape: "single", role: "chat", web: false });
  expect(direct.task?.meta.triageOriginal).toBeUndefined();

  const pinned = intake("用两句话解释 CAP 定理", { effort: "deep" }, { device: "test", scope: "full" });
  expect(pinned.task).toMatchObject({ route: "explore", effort: "deep", role: "explore" });

  const quick = intake("系统综述对照试验", { effort: "quick" }, { device: "test", scope: "full" });
  expect(quick.task).toMatchObject({ effort: "quick", shape: "single" });
  expect(quick.task?.meta.research).toBeUndefined();
});

test("router: account, host status and tentative ideas stay with front-desk triage", () => {
  for (const request of [
    "请帮我查收件箱",
    "Can you log into Outlook?",
    "请看一下这个项目",
    "What tasks are running?",
    "帮我看看任务进度",
    "What if we used a different study design?",
  ]) {
    expect(route(request)).toMatchObject({ chat: false, triage: true });
  }
});

test("triage: only the validated decision raises the neutral envelope", () => {
  const triage = (goal: string) =>
    createTask({
      goal,
      route: "explore",
      effort: "quick",
      role: "triage",
      meta: { triageOriginal: goal },
    });

  const neutral = resolveDispatchPlan(triage("用两句话解释 CAP 定理"), { mode: "dispatch", route: "explore" });
  expect(neutral).toMatchObject({ route: "explore", effort: "quick", shape: "single", web: false, research: false });

  const explicit = resolveDispatchPlan(triage("neutral request"), { mode: "dispatch", route: "explore", effort: "standard", web: true });
  expect(explicit).toMatchObject({ route: "explore", effort: "standard", shape: "single", web: true, research: false });

  const deepResearch = resolveDispatchPlan(triage("neutral request"), { mode: "dispatch", route: "explore", research: true });
  expect(deepResearch).toMatchObject({ route: "explore", effort: "deep", shape: "orchestrated", web: true, research: true });
});

test("triage: a follow-up uses the current request with the same neutral fallback", () => {
  const discussion = createTask({
    goal: "neutral earlier request",
    route: "explore",
    effort: "quick",
    role: "triage",
    meta: { triageOriginal: "neutral earlier request" },
  });
  const current = resolveDispatchPlan(discussion, { mode: "dispatch" }, "用两句话总结上一轮的结论");
  expect(current).toMatchObject({ effort: "quick", shape: "single", web: false, research: false });

  const citedTitle = resolveDispatchPlan(
    discussion,
    normalizeTriage({ mode: "dispatch", research: false })!,
    "把刚才那篇系统综述提炼成五条结论",
  );
  expect(citedTitle).toMatchObject({ effort: "quick", shape: "single", web: false, research: false });
});

test("router: empty or punctuation-only input returns null route with bounded confidence", () => {
  for (const text of ["", "   ", "?", "???", "!!!"]) {
    const d = route(text);
    expect(d.route).toBeNull();
    expect(d.triage).toBe(false);
    expect(Number.isFinite(d.confidence)).toBe(true);
    expect(d.confidence).toBeGreaterThanOrEqual(0);
    expect(d.confidence).toBeLessThanOrEqual(1);
  }
});

test("triage: normalizeTriage validates modes, routes, efforts, frameTarget and library actions fail-closed", () => {
  expect(normalizeTriage(null)).toBeUndefined();
  expect(normalizeTriage({ mode: "unknown" })).toBeUndefined();
  expect(normalizeTriage({ mode: "reply" })).toEqual({ mode: "reply" });
  expect(
    normalizeTriage({
      mode: "dispatch",
      route: "build",
      effort: "standard",
      web: true,
      research: false,
      orchestrate: true,
      frameTarget: "#t0123456789",
      library: { action: "save", url: "https://mp.weixin.qq.com/s/abc123", readWechat: true },
    }),
  ).toEqual({
    mode: "dispatch",
    route: "build",
    effort: "standard",
    web: true,
    research: false,
    orchestrate: true,
    frameTarget: "t0123456789",
    library: { action: "save", url: "https://mp.weixin.qq.com/s/abc123", readWechat: true },
  });

  // Invalid fields are stripped, never trusted: non-http URLs, malformed task ids, bogus routes.
  const sanitized = normalizeTriage({
    mode: "dispatch",
    route: "root-shell",
    effort: "infinite",
    frameTarget: "not-a-task-id",
    library: { action: "save", url: "file:///etc/passwd" },
  });
  expect(sanitized).toEqual({ mode: "dispatch" });
});

test("triage: resolveTriageTarget is fail-closed against pinned candidate ids", () => {
  const existing = createTask({ goal: "existing conversation", route: "explore", effort: "standard" });
  const hidden = createTask({ goal: "unoffered conversation", route: "explore", effort: "standard" });
  const incoming = createTask({
    goal: "follow-up question",
    route: "explore",
    effort: "quick",
    role: "triage",
    meta: { triageAllowFrame: "1", triageCandidates: JSON.stringify([existing.id]) },
  });

  expect(resolveTriageTarget(incoming, existing.id)?.id).toBe(existing.id);
  expect(resolveTriageTarget(incoming, hidden.id)).toBeNull();
  expect(resolveTriageTarget(incoming, incoming.id)).toBeNull();
  expect(resolveTriageTarget({ ...incoming, meta: { ...incoming.meta, triageAllowFrame: "0" } }, existing.id)).toBeNull();
});

test("triage: resolveDispatchPlan and upgradeTargetTask respect research defaults and host trust ceilings", () => {
  const triageTask = createTask({
    goal: "Compare energy storage dispatch papers",
    route: "explore",
    effort: "quick",
    role: "triage",
    trust: "read",
    ceiling: "workspace",
  });
  const researchPlan = resolveDispatchPlan(triageTask, { mode: "dispatch", route: "explore", research: true });
  expect(researchPlan).toMatchObject({ route: "explore", effort: "deep", web: true, research: true, shape: "orchestrated" });

  const buildPlan = resolveDispatchPlan(triageTask, { mode: "dispatch", route: "build", effort: "standard", web: false });
  expect(buildPlan).toMatchObject({ route: "build", effort: "standard", web: false, research: false, shape: "single" });

  // Promoting a triage conversation to build applies lowerTrust(ceiling, defaultTrust(route)).
  const upgraded = upgradeTargetTask(
    triageTask,
    buildPlan,
    (r) => lowerTrust(triageTask.ceiling, defaultTrust(r)),
    (g, r, e) => propose(g, r, e),
  );
  expect(upgraded.route).toBe("build");
  expect(upgraded.role).toBe("build");
  expect(upgraded.effort).toBe("standard");
  expect(upgraded.trust).toBe("workspace");
  expect(db().task(triageTask.id)!.role).toBe("build");

  // A read-capped ceiling can never be elevated to workspace by triage.
  const readOnly = createTask({
    goal: "read only triage",
    route: "explore",
    effort: "quick",
    role: "triage",
    trust: "read",
    ceiling: "read",
  });
  const capped = upgradeTargetTask(
    readOnly,
    buildPlan,
    (r) => lowerTrust(readOnly.ceiling, defaultTrust(r)),
    (g, r, e) => propose(g, r, e),
  );
  expect(capped.trust).toBe("read");
  expect(isWechatUrl("https://mp.weixin.qq.com/s/test-article")).toBe(true);
  expect(isWechatUrl("https://example.org/paper")).toBe(false);
  expect(normalizeTriage({ mode: "dispatch", route: "operate", confirm: "  Send email to advisor  " })).toEqual({
    mode: "dispatch",
    route: "operate",
    confirm: "Send email to advisor",
  });
});

test("triage bundle injects long-term memory into volatile while keeping stable prefix byte-identical", () => {
  const memDir = mkdtempSync(join(tmpdir(), "vicbot-triage-mem-"));
  const prev = process.env.VICBOT_MEMORY_DIR;
  process.env.VICBOT_MEMORY_DIR = memDir;
  try {
    ensureMemory();
    seedTemplates();
    const tpl = pick("triage");
    const t1 = createTask({ goal: "你还记得我的研究方向吗？", route: "explore", effort: "quick", role: "triage" });
    const before = buildBundle({ task: t1, template: tpl, kind: "bundle", ask: "triage" });
    remember(t1.id, { key: "phd-profile", subject: "profile", text: "能源环境在读博士生，用 PyPSA-China 做电力系统优化。", scope: "long" });
    const after = buildBundle({ task: t1, template: tpl, kind: "bundle", ask: "triage" });
    // System prefix stays byte-identical for prompt caching.
    expect(after.stable).toBe(before.stable);
    expect(after.memory).toBe(before.memory);
    // Volatile carries the catalog & matching long-term note so direct replies never suffer split-brain memory.
    expect(after.volatile).toContain("phd-profile");
    expect(after.volatile).toContain("PyPSA-China");
  } finally {
    if (prev === undefined) delete process.env.VICBOT_MEMORY_DIR;
    else process.env.VICBOT_MEMORY_DIR = prev;
    rmSync(memDir, { recursive: true, force: true });
  }
});

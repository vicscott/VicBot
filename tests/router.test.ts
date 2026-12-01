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
import { route } from "../src/router";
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
  expect(designated.effort).toBe("standard");
  expect(designated.confidence).toBe(1);

  const piDesignated = route("@pi-fast quick check");
  expect(piDesignated.designated).toBe("pi-fast");
  expect(piDesignated.triage).toBe(false);
  expect(piDesignated.text).toBe("quick check");
});

test("router: all natural-language requests defer semantic routing to front-desk triage", () => {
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
    expect(decision.designated).toBeNull();
    expect(decision.route).toBe("explore");
    expect(decision.effort).toBe("quick");
    expect(decision.web).toBe(false);
    expect(decision.research).toBe(false);
    expect(decision.chat).toBe(false);
    expect(decision.confidence).toBeGreaterThanOrEqual(ROUTE_THRESHOLD);
    expect(decision.confidence).toBeLessThanOrEqual(1);
    expect(decision.text).toBe(text);
  }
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

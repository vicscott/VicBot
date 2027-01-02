import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browserEnabled,
  closeBrowsers,
  formatSnapshot,
  grantBrowser,
  grantFor,
  runBrowserAction,
  setBrowserDriverFactory,
  setTaskBrowser,
  type Driver,
  type RawSnapshot,
  type RefTarget,
} from "../src/browser";
import { BROWSER, ROOT } from "../src/config";
import { createTask } from "../src/engine/create";
import { isQuotaError } from "../src/engine/execute";
import { handoff } from "../src/engine/handoff";
import { PERSON, delegate } from "../src/context/delegation";
import { dispatchTriagePlan, wake } from "../src/engine/loop";
import { coordinate, createChildren } from "../src/engine/plan";
import { answerCard } from "../src/engine/tasks";
import { normalizeTriage, resolveDispatchPlan } from "../src/engine/triage";
import { normalize } from "../src/engine/verdict";
import { setHarnesses } from "../src/harness/registry";
import type { Adapter, Manifest } from "../src/harness/types";
import type { VEvent } from "../src/types";
import { installPack, matchPacks, packBlock, parsePack } from "../src/market";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory, memoryCatalog } from "../src/wake/memory";

let dir = "";
let prevMemoryDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-dataset-wf-"));
  prevMemoryDir = process.env.VICBOT_MEMORY_DIR;
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  if (!BROWSER.allowedHosts.includes("example.com")) BROWSER.allowedHosts.push("example.com");
});

afterEach(async () => {
  await closeBrowsers();
  setBrowserDriverFactory(null);
  const index = BROWSER.allowedHosts.indexOf("example.com");
  if (index >= 0) BROWSER.allowedHosts.splice(index, 1);
  delete process.env.VICBOT_WORK_DIR;
  if (prevMemoryDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = prevMemoryDir;
  rmSync(dir, { recursive: true, force: true });
});

test("triage, handoff, and chair plans propagate browser and web capabilities", () => {
  const triage = normalizeTriage({
    mode: "dispatch",
    route: "operate",
    effort: "standard",
    web: true,
    browser: true,
    research: false,
    orchestrate: true,
  });
  expect(triage?.browser).toBe(true);

  const root = createTask({ goal: "Discover and apply to developmental brain imaging cohorts", route: "explore", effort: "quick", role: "triage" });
  const plan = resolveDispatchPlan(root, triage!);
  expect(plan.browser).toBe(true);
  expect(plan.web).toBe(true);
  expect(plan.shape).toBe("orchestrated");

  dispatchTriagePlan(root, plan, "needs portal browser", { device: "local", scope: "full" }, { approved: true });
  const updated = db().task(root.id)!;
  expect(browserEnabled(updated)).toBe(true);
  expect(updated.web).toBe(true);

  // Even if triage sets both research: true and browser/orchestrate: true, resolveDispatchPlan
  // must NOT swallow orchestrate into the read-only literature template.
  const mixed = resolveDispatchPlan(root, {
    mode: "dispatch",
    route: "explore",
    effort: "standard",
    web: true,
    browser: true,
    research: true,
    orchestrate: true,
  });
  expect(mixed.research).toBe(false);
  expect(mixed.shape).toBe("orchestrated");
  expect(mixed.browser).toBe(true);
  expect(mixed.effort).toBe("standard");

  // Handoff brief with browser: true enables browser on the operate child.
  const explorer = createTask({ goal: "Explore cohorts", route: "explore", effort: "standard" });
  expect(browserEnabled(explorer)).toBe(false);
  const v = normalize({
    decision: "handoff",
    reason: "User wants portal registration",
    route: "operate",
    brief: {
      goal: "Open portal and prepare registration",
      done_when: "Form inspected and tracker written",
      constraints: ["Do not submit password"],
      artifacts: ["application-tracker.md"],
      tried: [],
      open_questions: [],
      browser: true,
    },
  })!;
  expect(v.brief?.browser).toBe(true);
  // An operate step needs external reach, which a research conversation does not hold. The engine asks
  // the person rather than granting it because the route says "operate", and the handoff completes once
  // they allow it — the same two-step a real conversation goes through.
  handoff(explorer, v);
  const ask = db().cards({ open: true, taskId: explorer.id }).find((card) => card.kind === "approval")!;
  expect(ask.title).toContain("reach outside");
  expect(db().children(explorer.id)).toHaveLength(0);
  const lent = delegate({ from: PERSON, to: db().task(explorer.id)!, caps: ["external"], workspace: db().task(explorer.id)!.cwd, by: "person" });
  expect(lent.ok).toBe(true);
  handoff(db().task(explorer.id)!, v);
  const handoffChild = db().children(explorer.id)[0]!;
  expect(handoffChild.route).toBe("operate");
  expect(browserEnabled(handoffChild)).toBe(true);

  // A plan can select the capabilities the person already granted on the root.
  const orchestrated = createTask({ goal: "Multi-stage dataset pipeline", route: "explore", effort: "standard", shape: "orchestrated", web: true, meta: { browser: '1' } });
  const pv = normalize({
    decision: "pass",
    reason: "planned 2 parts",
    plan: [
      { key: "discover", goal: "Audit developmental brain cohorts", route: "explore", effort: "standard", dependsOn: [], artifacts: ["cohorts.md"], web: true, browser: false },
      { key: "apply", goal: "Open portals and build tracker", route: "operate", effort: "standard", dependsOn: ["discover"], artifacts: ["application-tracker.md"], web: false, browser: true },
    ],
  })!;
  expect(createChildren(orchestrated, pv.plan!)).toBeNull();
  const kids = db().children(orchestrated.id);
  const discover = kids.find((k) => k.planKey === "0:discover")!;
  const apply = kids.find((k) => k.planKey === "0:apply")!;
  expect(discover.web).toBe(true);
  expect(browserEnabled(discover)).toBe(false);
  expect(discover.contract.artifacts).toEqual([]);
  expect(browserEnabled(apply)).toBe(true);
  expect(apply.contract.artifacts).toEqual(["application-tracker.md"]);
});

test("coordinate passes completed upstream part results into downstream dependsOn parts", () => {
  const parent = createTask({ goal: "Find cohorts and apply", route: "explore", effort: "standard", shape: "orchestrated" });
  const err = createChildren(parent, [
    { key: "a", goal: "Discover cohorts", route: "explore", effort: "quick", dependsOn: [], artifacts: [], web: true },
    { key: "b", goal: "Apply to portals", route: "operate", effort: "standard", dependsOn: ["a"], artifacts: ["application-tracker.md"], browser: true },
  ]);
  expect(err).toBeNull();

  const kids = db().children(parent.id);
  const partA = kids.find((k) => k.planKey === "0:a")!;
  const partB = kids.find((k) => k.planKey === "0:b")!;
  db().patchTask(partA.id, { status: "done", result: "Tier 0: OpenNeuro, HBN S3, BrainSpan. Tier 1: HBN REDCap DUA (redcap.link/HBN_DUA)." });

  coordinate(db().task(parent.id)!);

  const inbox = db().inbox(partB.id);
  const startJob = inbox.find((e) => e.kind === "start");
  expect(startJob).toBeDefined();
  const ctx = startJob!.payload.context as { name: string; text: string; source: string }[];
  expect(Array.isArray(ctx)).toBe(true);
  expect(ctx[0]!.name).toBe("upstream-a");
  expect(ctx[0]!.text).toContain("OpenNeuro");
  expect(ctx[0]!.text).toContain("redcap.link/HBN_DUA");
});

test("browser snapshot shows select options/required flags and legacy mode selection preserves the visible Ego-Lite session", async () => {
  const snapshot: RawSnapshot = {
    url: "https://example.com/register",
    title: "Dataset Registration",
    frames: [
      {
        url: "https://example.com/register",
        text: "Institutional registration form",
        elements: [
          {
            index: 0,
            tag: "input",
            type: "email",
            label: "Academic Email",
            text: "",
            href: null,
            placeholder: "name@university.edu",
            filled: false,
            sensitive: null,
            disabled: false,
            checked: null,
            required: true,
          },
          {
            index: 1,
            tag: "select",
            type: "select",
            label: "Country / Region",
            text: "",
            href: null,
            placeholder: null,
            filled: true,
            sensitive: null,
            disabled: false,
            checked: null,
            required: true,
            selected: "Select one",
            options: ["Select one", "China", "Hong Kong SAR", "United Kingdom", "United States"],
            optionCount: 195,
          },
        ],
        truncated: false,
      },
    ],
  };
  const formatted = formatSnapshot(snapshot, { act: true });
  expect(formatted.text).toContain('required');
  expect(formatted.text).toContain('selected="Select one"');
  expect(formatted.text).toContain('options=[Select one | China | Hong Kong SAR | United Kingdom | United States (+190 more)]');

  // A legacy mode change must leave the current Space and registration form intact.
  const launches: { taskId: string; gotos: string[]; closed: boolean }[] = [];
  setBrowserDriverFactory(async ({ taskId }) => {
    const rec = { taskId, gotos: [] as string[], closed: false };
    launches.push(rec);
    const driver: Driver = {
      async goto(url) {
        rec.gotos.push(url);
        return { status: 200 };
      },
      async snapshot() {
        return { ...snapshot, url: rec.gotos.at(-1) ?? "about:blank" };
      },
      async click(_ref: RefTarget) {},
      async fill() {},
      async select() {},
      async press() {},
      async back() { return true; },
      async reload() {},
      async waitForText() { return true; },
      async screenshot() { return { width: 1280, height: 900 }; },
      async status() { return { url: rec.gotos.at(-1) ?? "about:blank", title: "Dataset Registration", pages: [] }; },
      async switchTo() {},
      async close() { rec.closed = true; },
    };
    return driver;
  });

  const t = createTask({ goal: "Register on portal", route: "operate", effort: "standard", meta: { browser: "1" } });
  const g1 = grantBrowser({ taskId: t.id, runId: "r_1", act: true, limit: 10 })!;
  await runBrowserAction({ action: "open", input: { url: "https://example.com/register" }, task: db().task(t.id)!, runId: "r_1", act: true, grant: grantFor(g1.token), origin: "grant" });
  expect(launches).toHaveLength(1);
  expect(launches[0]!.taskId).toBe(t.id);
  const updatedTask = setTaskBrowser(t.id, true, "headless");
  expect(updatedTask.meta.browserMode).toBe("headful");
  await runBrowserAction({ action: "snapshot", input: {}, task: db().task(t.id)!, runId: "r_1", act: true, grant: grantFor(g1.token), origin: "grant" });
  expect(launches).toHaveLength(1);
  expect(launches[0]!.closed).toBe(false);
  expect(launches[0]!.gotos).toEqual(["https://example.com/register"]);
});

test("provider 402 quota errors block cleanly with a retryable card instead of silent fallback or verdict retry", async () => {
  expect(isQuotaError("402 Mistral: API budget exhausted. (out of its allowance: not asked again before 14:35 UTC+8)")).toBe(true);
  expect(isQuotaError("insufficient_quota: billing limit reached")).toBe(true);
  expect(isQuotaError("Normal research answer about 402 subjects in a brain cohort")).toBe(false);

  let spawns = 0;
  const manifest: Manifest = {
    id: "quota-test",
    name: "QuotaTest",
    protocol: "1.0",
    entry: { kind: "in-process", module: "null", cmd: [] },
    probe: [],
    capabilities: { approvals: false, steering: false, resume: "none", effort: ["low", "medium", "high"], sandbox: ["read-only", "workspace-write"], images: false, system: "preamble", web: true },
    routes: ["explore", "build", "operate"],
    serves: [{ role: "worker" }, { role: "verify" }, { role: "chair" }],
    roles: ["worker", "verify", "chair"],
    rank: 1,
    cost: "free",
  };
  const adapter: Adapter = {
    manifest,
    spawn() {
      spawns += 1;
      const sid = `s_${spawns}`;
      async function* events(): AsyncGenerator<VEvent> {
        yield { kind: "session", id: sid, state: "live" };
        yield { kind: 'error', text: spawns === 4 ? 'harouter: {"code":"upstream_busy","message":"RAW_PRIVATE"}' : spawns === 3 ? '403 permission_error RAW_PRIVATE' : '429: {"code":"insufficient_quota","message":"RAW_PRIVATE https://example.com/offer"}' };
        yield { kind: "exit", code: 1 };
      }
      return { events: events(), kill() {}, sessionId: () => sid };
    },
  };
  setHarnesses([{ manifest, adapter, available: true, version: "1.0", problem: null }]);

  // 1. Triage task hitting 402 blocks immediately (1 spawn, NOT falling back to explore/standard).
  const triageTask = createTask({ goal: "Apply for developmental brain imaging datasets", route: "explore", effort: "quick", role: "triage" });
  await wake(triageTask.id, [{ id: 1, taskId: triageTask.id, kind: "start", payload: {}, dedupe: null, status: "claimed", createdAt: Date.now() }]);
  const afterTriage = db().task(triageTask.id)!;
  expect(spawns).toBe(1);
  expect(afterTriage.status).toBe("blocked");
  expect(afterTriage.statusReason).toContain("quota:");
  const card = db().cards({ open: true }).find((c) => c.taskId === triageTask.id)!;
  expect(card.kind).toBe("blocked");
  expect(card.title).toContain("quota exhausted");
  expect(JSON.stringify([card,afterTriage.statusReason,afterTriage.pause])).not.toContain('RAW_PRIVATE');
  for (const title of ['额度','访问','繁忙']) {
    const task=createTask({goal:'请汇总这份调查',route:'explore',effort:'quick',role:'chat'});
    await wake(task.id,[{id:spawns+1,taskId:task.id,kind:'start',payload:{},dedupe:null,status:'claimed',createdAt:Date.now()}]);
    const paused=db().cards({open:true}).find(c=>c.taskId===task.id)!;
    expect(paused.title).toContain(title);
    expect(paused.options[0]?.label).toBe('重试');
    const report=db().threadFor([task.id],20).find(row=>row.kind==='report')!;
    expect(report.text).toContain(title);
    if(title==='繁忙') {
      expect(paused.options.map(o=>o.id)).toEqual(['retry','close']);
      expect(report.text).not.toMatch(/预算|额度/);
      answerCard(paused.id,'retry',null,{device:'local',scope:'full'});
      expect(db().task(task.id)?.status).toBe('queued');
    }
    expect(JSON.stringify([paused,report.text,db().task(task.id)?.statusReason])).not.toMatch(/RAW_PRIVATE|example\.com|permission_error|insufficient_quota|缺少输入/);
  }

  // A silent time ceiling must keep its time outcome and never add budget on retry.
  const silent=createTask({goal:'帮忙比较两个小组的降幅',route:'explore',effort:'quick',role:'chat',web:false});
  const budget={...silent.budget,minutes:0.06};
  db().patchTask(silent.id,{budget});
  adapter.spawn=()=>{
    const stop=Promise.withResolvers<void>();
    async function* events():AsyncGenerator<VEvent>{
      yield {kind:'session',id:'silent-turn',state:'live'};
      await stop.promise;
      yield {kind:'usage',input:0,output:0,cacheRead:0,cost:0,costReported:true};
      yield {kind:'exit',code:0};
    }
    return {events:events(),kill(){stop.resolve()},sessionId:()=> 'silent-turn'};
  };
  await wake(silent.id,[{id:9,taskId:silent.id,kind:'start',payload:{},dedupe:null,status:'claimed',createdAt:Date.now()}]);
  const retry=db().cards({open:true}).find(c=>c.taskId===silent.id)!;
  expect(retry.title).toContain('超时');
  expect(retry.options.map(o=>o.id)).toEqual(['retry','close']);
  expect(db().runs(silent.id).some(r=>r.outcome==='time')).toBeTrue();
  answerCard(retry.id,'retry',null,{device:'local',scope:'full'});
  expect(db().task(silent.id)?.budget).toEqual(budget);
  expect(db().task(silent.id)?.status).toBe('queued');

  // 2. Answering "Try again" on a blocked fresh triage task enqueues a clean start (no synthetic retry note).
  answerCard(card.id, "retry", null, { device: "local", scope: "full" });
  expect(db().task(triageTask.id)!.status).toBe("queued");
  expect(db().notes(triageTask.id, "queued")).toHaveLength(0);
  expect(db().inbox(triageTask.id).some((e) => e.kind === "start")).toBe(true);
});

test("triage dispatch persists person-shared long-term memory facts and shows Browser in confirmation card", async () => {
  const manifest: Manifest = {
    id: "triage-mem-test",
    name: "TriageMemTest",
    protocol: "1.0",
    entry: { kind: "in-process", module: "null", cmd: [] },
    probe: [],
    capabilities: { approvals: false, steering: false, resume: "none", effort: ["low", "medium", "high"], sandbox: ["read-only", "workspace-write"], images: false, system: "preamble", web: true },
    routes: ["explore", "build", "operate"],
    serves: [{ role: "worker" }, { role: "verify" }, { role: "chair" }],
    roles: ["worker", "verify", "chair"],
    rank: 1,
    cost: "free",
  };
  const adapter: Adapter = {
    manifest,
    spawn() {
      async function* events(): AsyncGenerator<VEvent> {
        yield { kind: "session", id: "s_triage", state: "live" };
        yield {
          kind: "text",
          text: `<verdict>${JSON.stringify({
            decision: "pass",
            reason: "Discover developmental brain imaging + multi-omics cohorts and apply via portals",
            remember: [
              {
                key: "researcher-brain-dev",
                subject: "profile",
                text: "Research field: brain development; Academic email: researcher@example.edu (Example University)",
                scope: "long",
              },
            ],
            triage: {
              mode: "dispatch",
              route: "operate",
              effort: "standard",
              web: true,
              browser: true,
              orchestrate: true,
              confirm: "Discover eligible developmental brain imaging + multi-omics cohorts and open portals to assist with applications using researcher@example.edu.",
            },
          })}</verdict>`,
        };
        yield { kind: "exit", code: 0 };
      }
      return { events: events(), kill() {}, sessionId: () => "s_triage" };
    },
  };
  setHarnesses([{ manifest, adapter, available: true, version: "1.0", problem: null }]);

  const t = createTask({
    goal: "我的研究领域是脑发育，需要发育阶段脑影像队列和组学数据，邮箱 researcher@example.edu，帮我申请",
    route: "explore",
    effort: "quick",
    role: "triage",
  });
  await wake(t.id, [{ id: 1, taskId: t.id, kind: "start", payload: {}, dedupe: null, status: "claimed", createdAt: Date.now() }]);

  const card = db().cards({ taskId: t.id, open: true })[0]!;
  expect(card.kind).toBe("approval");
  expect(card.body).toContain("Browser: enabled");
  expect(JSON.parse(db().task(t.id)?.meta.pendingMemory ?? "{}")).toMatchObject({ writes: [{ key: "researcher-brain-dev" }] });
  expect(memoryCatalog()).not.toContain("researcher-brain-dev");
});

test("upgraded brain-mri pack validates and matches developmental multi-omics cohort application requests", () => {
  const raw = JSON.parse(readFileSync(join(ROOT, "packs", "brain-mri", "pack.json"), "utf8"));
  const pack = parsePack(raw);
  expect(pack.id).toBe("brain-mri");
  expect(pack.skills.some((s) => s.id === "developmental-cohort-access")).toBe(true);

  installPack("brain-mri");
  const goal = '我的研究领域是脑发育，现在需要发育阶段的脑影像队列，最好还有一些其他组学的数据，我有学术邮箱：“researcher@example.edu”，你帮我尽可能多的申请到可用的数据集';
  const pinned = matchPacks(goal, db().marketInstalls()).map((match) => ({ id: match.install.pack.id, version: match.install.pack.version, skills: match.skills.map((skill) => skill.id) }));
  expect(pinned.some((p) => p.id === "brain-mri")).toBe(true);
  const brainPin = pinned.find((p) => p.id === "brain-mri")!;
  expect(brainPin.skills).toContain("developmental-cohort-access");

  const t = createTask({ goal, route: "explore", effort: "standard", meta: { packs: JSON.stringify(pinned) } });
  const block = packBlock(t);
  expect(block).toContain("Developmental and multi-omics cohort access");
  expect(block).toContain("NOT-OD-25-083");
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask, type Grant } from "../src/context/scope";
import { historyAccess } from "../src/answer/access";
import { setMemoryEpochSource } from "../src/answer/epoch";
import {
  generateResearchDigest,
  listResearchDigests,
  pauseResearchDigest,
  previewResearchDigest,
  readResearchDigest,
  researchDigestPeriodStart,
  researchDigestTick,
  resumeResearchDigest,
  revokeResearchDigest,
  subscribeResearchDigest,
  type ResearchDigestAccess,
} from "../src/answer/research-digest";
import { personalScope, projectScope } from "../src/recent-topic";
import { Store, db, useStore } from "../src/store";
import type { SavedSource, Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * Acceptance coverage for the local research digest's window, traceability and invalidation rules.
 * Everything here is synthetic; the CLI subprocess reads only the temporary home created below.
 */
const WEEK_NOW = new Date(2026, 0, 21, 10, 0, 0, 0).getTime(); // Wednesday, local time
const WEEK_EARLIER = new Date(2026, 0, 21, 8, 0, 0, 0).getTime();
const MONTH_NOW = new Date(2026, 0, 31, 20, 0, 0, 0).getTime();
const MONTH_PREVIEW = new Date(2026, 0, 2, 10, 0, 0, 0).getTime();
const LAST_MONTH = new Date(2025, 11, 15, 12, 0, 0, 0).getTime();
const THIS_WEEK = new Date(2026, 0, 20, 12, 0, 0, 0).getTime();
const PREVIOUS_WEEK = new Date(2026, 0, 18, 12, 0, 0, 0).getTime();
const MONTH_LAST_DAY = new Date(2026, 0, 31, 18, 0, 0, 0).getTime();
const CREATED = new Date(2026, 0, 1, 9, 0, 0, 0).getTime();

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-accept-digest-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  setMemoryEpochSource(() => "epoch-7");
});

afterEach(() => {
  setMemoryEpochSource(null);
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
  rmSync(home, { recursive: true, force: true });
});

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    userId: "local",
    device: "test-device",
    role: "host",
    scopes: [personalScope("local")],
    caps: { read: true, retrieve: true, cite: true, write: true, network: false, external: false, handoff: false },
    knowledge: true,
    taskId: null,
    parentTaskId: null,
    revision: 4,
    ...overrides,
  };
}

function access(overrides: Partial<Grant> = {}, here: Task | null = null): ResearchDigestAccess {
  const current = grant(overrides);
  const { allowed } = historyAccess(here, { device: current.device, scope: "full" });
  return { grant: current, actor: { device: current.device }, allowTask: allowed, trustedLocal: true };
}

function task(id: string, project: string | null = null): Task {
  return {
    id,
    title: id === "t_alpha" ? "Alpha cohort" : id,
    goal: id === "t_alpha" ? "Alpha cohort" : id,
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: null,
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "working",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: home,
    harness: null,
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: project ? { project } : {},
    budget: { toolCalls: 20, minutes: 20, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: CREATED,
    updatedAt: CREATED,
  };
}

function source(over: Partial<SavedSource> = {}): SavedSource {
  return {
    id: "lib_digest",
    url: "https://example.org/synthetic-sleep",
    title: "Synthetic sleep cohort",
    note: "Synthetic note about the cohort.",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: THIS_WEEK,
    updatedAt: THIS_WEEK,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...over,
  };
}

function subscribeWeekly(current = access(), now = WEEK_EARLIER) {
  const preview = previewResearchDigest({ period: "weekly", at: "09:00", weekday: 3 }, current, now);
  return subscribeResearchDigest({ period: "weekly", at: "09:00", weekday: 3 }, current, preview.authorization, now);
}

function digestRows(): number {
  return (db().db.query("SELECT COUNT(*) AS n FROM research_digest").get() as { n: number }).n;
}

describe("calendar window", () => {
  test("a monthly digest includes records on the final calendar day", async () => {
    db().putSavedSource(source({ id: "lib_month", title: "January final-day cohort", url: "https://example.org/jan-final", createdAt: MONTH_LAST_DAY, updatedAt: MONTH_LAST_DAY }));
    const current = access();
    const preview = previewResearchDigest({ period: "monthly", at: "09:00", day: 1 }, current, MONTH_PREVIEW);
    const subscription = subscribeResearchDigest({ period: "monthly", at: "09:00", day: 1 }, current, preview.authorization, MONTH_PREVIEW);

    const generated = await generateResearchDigest(subscription.id, current, MONTH_NOW);
    expect(generated.digest.counts.items).toBe(1);
    expect(generated.digest.text).toContain("January final-day cohort");
    expect(generated.digest.periodStart).toBe(researchDigestPeriodStart(MONTH_NOW, "monthly"));
  });

  test("a weekly digest keeps only activities inside the current week and never counts last week", async () => {
    db().putSavedSource(source({ id: "lib_old", title: "Previous week cohort", url: "https://example.org/old", createdAt: PREVIOUS_WEEK, updatedAt: PREVIOUS_WEEK }));
    db().putSavedSource(source({ id: "lib_now", title: "This week cohort", url: "https://example.org/now", createdAt: THIS_WEEK, updatedAt: THIS_WEEK }));

    const current = access();
    const subscription = subscribeWeekly(current);
    const generated = await generateResearchDigest(subscription.id, current, WEEK_NOW);

    expect(generated.digest.text).toContain("This week cohort");
    expect(generated.digest.text).not.toContain("Previous week cohort");
    expect(generated.digest.counts.items).toBe(1);
    expect(generated.digest.itemKeys).toHaveLength(1);
    expect(generated.digest.sources).toContain("https://example.org/now");
    expect(generated.digest.sources).not.toContain("https://example.org/old");
  });
});

describe("traceable associations", () => {
  test("stores reopenable source locators, item keys and evidence ids rather than reader names", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);
    const generated = await generateResearchDigest(subscription.id, current, WEEK_NOW);

    expect(generated.digest.sources).toContain("https://example.org/synthetic-sleep");
    expect(generated.digest.sources).not.toContain("source");
    expect(generated.digest.sources).not.toContain("message");
    expect(generated.digest.sources).not.toContain("note");
    expect(generated.digest.itemKeys.length).toBe(generated.digest.counts.items);
    expect(generated.digest.evidenceIds.length).toBe(generated.digest.counts.evidence);

    const read = readResearchDigest(subscription.id, current, 6, WEEK_NOW);
    expect(read.digests[0]?.id).toBe(generated.digest.id);
    expect(read.digests[0]?.sources).toEqual(generated.digest.sources);
    expect(read.digests[0]?.itemKeys).toEqual(generated.digest.itemKeys);
  });
});

describe("duplicates and missing sources", () => {
  test("unchanged output dedupes even when an older, out-of-window record changes", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);
    const first = await generateResearchDigest(subscription.id, current, WEEK_NOW);
    expect(first.deduped).toBe(false);

    db().putSavedSource(source({ id: "lib_old", title: "Old record outside this week", url: "https://example.org/old", createdAt: LAST_MONTH, updatedAt: LAST_MONTH }));
    const second = await generateResearchDigest(subscription.id, current, WEEK_NOW + 3_600_000);
    expect(second.deduped).toBe(true);
    expect(second.digest.id).toBe(first.digest.id);
    expect(digestRows()).toBe(1);
  });

  test("two local generations racing on the same input write one row", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);

    const [left, right] = await Promise.all([
      generateResearchDigest(subscription.id, current, WEEK_NOW),
      generateResearchDigest(subscription.id, current, WEEK_NOW),
    ]);
    expect(digestRows()).toBe(1);
    expect(left.digest.id).toBe(right.digest.id);
    expect([left.deduped, right.deduped].sort()).toEqual([false, true]);
  });

  test("a changed in-window source writes a new retained row instead of a false dedupe", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);
    const first = await generateResearchDigest(subscription.id, current, WEEK_NOW);

    db().putSavedSource(source({ updatedAt: THIS_WEEK + 60_000 }));
    const second = await generateResearchDigest(subscription.id, current, WEEK_NOW + 3_600_000);
    expect(second.deduped).toBe(false);
    expect(second.digest.id).not.toBe(first.digest.id);
    expect(digestRows()).toBe(2);
  });

  test("a source deleted during the read is a missing record, so nothing is published", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);

    queueMicrotask(() => db().deleteSavedSource("lib_digest"));
    await expect(generateResearchDigest(subscription.id, current, WEEK_NOW)).rejects.toThrow(/missing or no longer readable|no longer readable|removed/);
    expect(digestRows()).toBe(0);
  });
});

describe("pause, revoke and concurrent invalidation", () => {
  test("a pause during the evidence read invalidates the generation", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);

    queueMicrotask(() => pauseResearchDigest(subscription.id, current, WEEK_NOW));
    await expect(generateResearchDigest(subscription.id, current, WEEK_NOW)).rejects.toThrow(/paused/);
    expect(digestRows()).toBe(0);
  });

  test("a source version that moves during the evidence read invalidates the generation", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);

    queueMicrotask(() => db().putSavedSource(source({ updatedAt: THIS_WEEK + 60_000 })));
    await expect(generateResearchDigest(subscription.id, current, WEEK_NOW)).rejects.toThrow(/changed|no longer readable/);
    expect(digestRows()).toBe(0);
  });

  test("a revoke during the evidence read invalidates the generation", async () => {
    db().putSavedSource(source());
    const current = access();
    const subscription = subscribeWeekly(current);

    queueMicrotask(() => revokeResearchDigest(subscription.id, current, WEEK_NOW));
    await expect(generateResearchDigest(subscription.id, current, WEEK_NOW)).rejects.toThrow(/revoked/);
    expect(digestRows()).toBe(0);
  });

  test("a cancelled project conversation invalidates list, read and generation", async () => {
    const alpha = task("t_alpha", "alpha");
    db().putTask(alpha);
    db().putSavedSource(source({ id: "lib_alpha", rootId: alpha.id, title: "Alpha cohort paper", url: "https://example.org/alpha" }));
    const projectAccess = access({ scopes: [personalScope("local"), projectScope("alpha")], taskId: alpha.id }, alpha);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, WEEK_EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, preview.authorization, WEEK_EARLIER);
    expect(listResearchDigests(projectAccess, WEEK_NOW)[0]?.authorization.state).toBe("current");

    db().patchTask(alpha.id, { status: "cancelled" });
    const view = listResearchDigests(projectAccess, WEEK_NOW)[0]!;
    expect(view.authorization.state).toBe("changed");
    expect(view.authorization.reason).toMatch(/project conversation/);
    expect(view.due).toBe(false);
    expect(view.lastDigest).toBeNull();
    expect(readResearchDigest(subscription.id, projectAccess, 6, WEEK_NOW).digests).toEqual([]);
    await expect(generateResearchDigest(subscription.id, projectAccess, WEEK_NOW)).rejects.toThrow(/project conversation|no longer readable/);
  });

  test("the timer pauses a project subscription whose conversation was cancelled", () => {
    const alpha = task("t_alpha", "alpha");
    db().putTask(alpha);
    db().putSavedSource(source({ id: "lib_alpha", rootId: alpha.id, title: "Alpha cohort paper", url: "https://example.org/alpha" }));
    const projectAccess = access({ scopes: [personalScope("local"), projectScope("alpha")], taskId: alpha.id }, alpha);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", weekday: 3, project: "alpha" }, projectAccess, WEEK_EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", weekday: 3, project: "alpha" }, projectAccess, preview.authorization, WEEK_EARLIER);

    db().patchTask(alpha.id, { status: "cancelled" });
    expect(researchDigestTick(WEEK_NOW)).toBe(1);
    const view = listResearchDigests(projectAccess, WEEK_NOW)[0]!;
    expect(view.subscription.id).toBe(subscription.id);
    expect(view.subscription.status).toBe("paused");
    expect(view.subscription.lastNote).toMatch(/context conversation/);
  });
});

describe("due markers and authorization", () => {
  test("a stale grant is not due even when the stored slot has passed", () => {
    const current = access();
    const subscription = subscribeWeekly(current);
    expect(listResearchDigests(current, WEEK_NOW)[0]?.due).toBe(true);

    const changed = access({ revision: 5 });
    const view = listResearchDigests(changed, WEEK_NOW)[0]!;
    expect(view.subscription.id).toBe(subscription.id);
    expect(view.authorization.state).toBe("changed");
    expect(view.due).toBe(false);
  });

  test("pause and resume remain a local management action with a current authorization", () => {
    const current = access();
    const subscription = subscribeWeekly(current);
    const paused = pauseResearchDigest(subscription.id, current, WEEK_NOW);
    expect(paused.status).toBe("paused");
    expect(paused.lastNote).toContain("paused");
    expect(resumeResearchDigest(subscription.id, current, WEEK_NOW).status).toBe("armed");
  });

  test("the timer records one local due marker and creates no digest or delivery", () => {
    const current = access();
    const subscription = subscribeWeekly(current);
    const tasksBefore = (db().db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

    expect(researchDigestTick(WEEK_NOW)).toBe(1);
    expect(digestRows()).toBe(0);
    expect((db().db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(tasksBefore);
    const view = listResearchDigests(current, WEEK_NOW)[0]!;
    expect(view.subscription.lastDuePeriod).toBe(`weekly:${researchDigestPeriodStart(subscription.nextAt, "weekly")}`);
    expect(view.due).toBe(false);
  });
});

describe("local CLI", () => {
  async function runDigest(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn([process.execPath, "src/cli.ts", "digest", ...args], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        VICBOT_HOME: home,
        VICBOT_MEMORY_DIR: join(home, "memory"),
        VICBOT_URL: "http://127.0.0.1:1",
        VICBOT_LOCAL_TRUST: "1",
        VICBOT_OWNER: "local",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  }

  test("lists a project subscription under its conversation grant and exposes JSON locators", async () => {
    setMemoryEpochSource(null);
    useStore(new Store(join(home, "vicbot-v1.db")));
    const alpha = task("t_alpha", "alpha");
    db().putTask(alpha);
    db().putSavedSource(source({ id: "lib_alpha", rootId: alpha.id, title: "Alpha cohort paper", url: "https://example.org/alpha" }));
    const base = grantForTask(alpha, "full");
    const projectAccess = access({ ...base, device: "local", scopes: base.scopes.filter((scope) => scope !== personalScope("local")) }, alpha);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, WEEK_EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, preview.authorization, WEEK_EARLIER);
    const generated = await generateResearchDigest(subscription.id, projectAccess, WEEK_NOW);
    db().checkpoint();

    const listed = await runDigest(["ls"]);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toContain("project alpha");
    expect(listed.out).toContain("last digest #");

    const shown = await runDigest(["show", String(subscription.id), "--json"]);
    expect(shown.code, shown.err).toBe(0);
    const read = JSON.parse(shown.out) as { digests: { id: number; sources: string[]; itemKeys: string[]; evidenceIds: string[] }[] };
    expect(read.digests[0]?.id).toBe(generated.digest.id);
    expect(read.digests[0]?.sources).toContain("https://example.org/alpha");
    expect(read.digests[0]?.itemKeys.length).toBe(1);
    expect(Array.isArray(read.digests[0]?.evidenceIds)).toBe(true);
  });
});

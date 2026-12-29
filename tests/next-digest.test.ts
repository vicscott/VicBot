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
  nextResearchDigestAt,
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
 * The digest is a local-only reader. These tests use an isolated in-memory database and a temporary
 * memory root; they create no timer, no service definition and no subscription outside the store.
 */

const NOW = new Date(2026, 0, 21, 10, 0, 0, 0).getTime(); // Wednesday, local time
const EARLIER = new Date(2026, 0, 21, 8, 0, 0, 0).getTime();
const CREATED = new Date(2026, 0, 20, 9, 0, 0, 0).getTime(); // Tuesday
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-research-digest-"));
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

function access(overrides: Partial<Grant> = {}, trustedLocal = true, here: Task | null = null): ResearchDigestAccess {
  const current = grant(overrides);
  const { allowed } = historyAccess(here, { device: current.device, scope: "full" });
  return { grant: current, actor: { device: current.device }, allowTask: allowed, trustedLocal };
}

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    goal: id,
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
    meta: {},
    budget: { toolCalls: 20, minutes: 20, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...over,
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
    createdAt: CREATED,
    updatedAt: CREATED,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...over,
  };
}

describe("default-off and trusted-local subscription", () => {
  test("does nothing until a trusted local caller previews and confirms the exact subscription", () => {
    const current = access();
    expect(listResearchDigests(current, NOW)).toEqual([]);
    expect(researchDigestTick(NOW)).toBe(0);
    expect(() => previewResearchDigest({ period: "weekly", at: "09:00" }, access({}, false))).toThrow(/trusted local/);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    expect(preview.authorization).toMatch(/^[a-f0-9]{64}$/);
    expect(() => subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, "0".repeat(64), EARLIER)).toThrow(/does not match/);
    expect(listResearchDigests(current, NOW)).toEqual([]);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);
    expect(subscription.status).toBe("armed");
    expect(subscription.device).toBe("test-device");
    expect(listResearchDigests(current, NOW)).toHaveLength(1);
  });

  test("binds the subscription to the project scope the preview held", () => {
    const projectAccess = access({ scopes: [projectScope("alpha")] });
    expect(() => previewResearchDigest({ period: "weekly", at: "09:00", project: "beta" }, projectAccess, EARLIER)).toThrow(/proj:beta/);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, preview.authorization, EARLIER);
    expect(subscription.project).toBe("alpha");
  });
});

describe("current authorization and version recheck", () => {
  test("refuses generation after the device, grant revision, memory epoch or project scope changes", async () => {
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);

    await expect(generateResearchDigest(subscription.id, access({ device: "other-device" }), NOW)).rejects.toThrow(/another device/);
    await expect(generateResearchDigest(subscription.id, access({ revision: 5 }), NOW)).rejects.toThrow(/permission digest changed|revision changed/);
    setMemoryEpochSource(() => "epoch-8");
    await expect(generateResearchDigest(subscription.id, access(), NOW)).rejects.toThrow(/memory revision changed/);
    setMemoryEpochSource(() => "epoch-7");
    await expect(generateResearchDigest(subscription.id, access({ scopes: [projectScope("alpha")] }), NOW)).rejects.toThrow(/permission digest changed|does not hold personal:local/);
  });

  test("pause stops generation; resume rechecks the same authorization", async () => {
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);
    pauseResearchDigest(subscription.id, current);
    await expect(generateResearchDigest(subscription.id, current, NOW)).rejects.toThrow(/paused/);
    expect(() => resumeResearchDigest(subscription.id, access({ revision: 9 }), NOW)).toThrow(/permission digest changed|revision changed/);
    expect(resumeResearchDigest(subscription.id, current, NOW).status).toBe("armed");
  });

  test("a stale schema version is refused for generation and paused by the timer", async () => {
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", weekday: 3 }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", weekday: 3 }, current, preview.authorization, EARLIER);
    db().db.query("UPDATE research_digest_subscription SET version = ? WHERE id = ?").run(99, subscription.id);
    await expect(generateResearchDigest(subscription.id, current, NOW)).rejects.toThrow(/schema version/);
    expect(researchDigestTick(subscription.nextAt)).toBe(1);
    expect(listResearchDigests(current, NOW)[0]?.subscription.status).toBe("paused");
    expect(listResearchDigests(current, NOW)[0]?.authorization.reason).toMatch(/schema version/);
  });

  test("revocation is terminal", async () => {
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);
    revokeResearchDigest(subscription.id, current, NOW);
    await expect(generateResearchDigest(subscription.id, current, NOW)).rejects.toThrow(/revoked/);
    expect(researchDigestTick(nextResearchDigestAt(NOW, "weekly", 9 * 60, 3, null))).toBe(0);
    expect(listResearchDigests(current, NOW)[0]?.subscription.status).toBe("revoked");
  });
});

describe("local on-demand generation, dedupe and reminders", () => {
  test("generates a derived digest from authorized records and returns the same row for unchanged input", async () => {
    db().putSavedSource(source());
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);
    const first = await generateResearchDigest(subscription.id, current, NOW);
    expect(first.deduped).toBe(false);
    expect(first.digest.basis).toBe("derived");
    expect(first.digest.text).toContain("Synthetic sleep cohort");
    expect(first.digest.text).toContain("not an assertion of fact");
    expect(first.digest.counts.items).toBe(1);
    const second = await generateResearchDigest(subscription.id, current, NOW);
    expect(second.deduped).toBe(true);
    expect(second.digest.id).toBe(first.digest.id);
    expect(db().db.query("SELECT COUNT(*) AS n FROM research_digest").get()).toMatchObject({ n: 1 });
    // The digest is separate derived data: it did not become a note or a second saved source.
    expect(db().db.query("SELECT COUNT(*) AS n FROM notes").get()).toMatchObject({ n: 0 });
    expect(db().db.query("SELECT COUNT(*) AS n FROM library").get()).toMatchObject({ n: 1 });
  });

  test("a digest generated before its slot suppresses that period's reminder, and a second tick claims nothing", async () => {
    db().putSavedSource(source());
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", weekday: 3 }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", weekday: 3 }, current, preview.authorization, EARLIER);
    await generateResearchDigest(subscription.id, current, EARLIER + 30 * 60_000);
    const slot = subscription.nextAt;
    expect(researchDigestTick(slot)).toBe(1);
    const after = listResearchDigests(current, slot)[0]!;
    expect(after.subscription.lastDuePeriod).toBeNull();
    expect(after.subscription.lastNote ?? "").not.toContain("due for");
    expect(researchDigestTick(slot)).toBe(0);
  });

  test("the timer records one due marker for the next period and the local window starts at the calendar period", async () => {
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);
    const slot = subscription.nextAt;
    const nextSlot = nextResearchDigestAt(slot, "weekly", 9 * 60, 3, null);
    expect(researchDigestTick(nextSlot)).toBe(1);
    const after = listResearchDigests(current, nextSlot)[0]!;
    expect(after.subscription.lastDuePeriod).toBe(`weekly:${researchDigestPeriodStart(nextSlot, "weekly")}`);
    expect(after.subscription.lastNote ?? "").toContain("digest due for");
    expect(researchDigestTick(nextSlot)).toBe(0);
  });
});

describe("stale authorization exposes management metadata only", () => {
  test("a changed grant hides the digest body from list and read while keeping subscription metadata", async () => {
    db().putSavedSource(source());
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);
    const generated = await generateResearchDigest(subscription.id, current, NOW);

    const changed = access({ revision: 5 });
    const view = listResearchDigests(changed, NOW)[0]!;
    expect(view.subscription.id).toBe(subscription.id);
    expect(view.subscription.lastDigestId).toBe(generated.digest.id);
    expect(view.authorization.state).toBe("changed");
    expect(view.authorization.reason).toMatch(/permission digest changed|revision changed/);
    expect(view.lastDigest).toBeNull();

    const read = readResearchDigest(subscription.id, changed, 6, NOW);
    expect(read.subscription.id).toBe(subscription.id);
    expect(read.authorization.state).toBe("changed");
    expect(read.digests).toEqual([]);

    setMemoryEpochSource(() => "epoch-8");
    const changedEpoch = readResearchDigest(subscription.id, access(), 6, NOW);
    expect(changedEpoch.authorization.state).toBe("changed");
    expect(changedEpoch.authorization.reason).toBe("the memory revision changed");
    expect(changedEpoch.digests).toEqual([]);
  });

  test("a revoked subscription keeps metadata but not its historical bodies", async () => {
    db().putSavedSource(source());
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);
    const generated = await generateResearchDigest(subscription.id, current, NOW);
    revokeResearchDigest(subscription.id, current, NOW);

    const view = listResearchDigests(current, NOW)[0]!;
    expect(view.subscription.lastDigestId).toBe(generated.digest.id);
    expect(view.authorization.state).toBe("revoked");
    expect(view.lastDigest).toBeNull();
    expect(readResearchDigest(subscription.id, current, 6, NOW).digests).toEqual([]);
  });
});

describe("post-collection authorization and record revalidation", () => {
  test("refuses a grant revision change that happens while evidence is collected", async () => {
    db().putSavedSource(source());
    const live = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, live, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, live, preview.authorization, EARLIER);

    queueMicrotask(() => {
      live.grant = { ...live.grant, revision: live.grant.revision + 1 };
    });
    await expect(generateResearchDigest(subscription.id, live, NOW)).rejects.toThrow(/permission digest changed|revision changed/);
    expect(db().db.query("SELECT COUNT(*) AS n FROM research_digest").get()).toMatchObject({ n: 0 });
  });

  test("refuses a memory epoch change that happens while evidence is collected", async () => {
    db().putSavedSource(source());
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);

    queueMicrotask(() => setMemoryEpochSource(() => "epoch-8"));
    await expect(generateResearchDigest(subscription.id, current, NOW)).rejects.toThrow(/memory revision changed/);
    expect(db().db.query("SELECT COUNT(*) AS n FROM research_digest").get()).toMatchObject({ n: 0 });
  });

  test("refuses to publish when the subscription disappears while evidence is collected", async () => {
    db().putSavedSource(source());
    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);

    queueMicrotask(() => {
      db().db.query("DELETE FROM research_digest_subscription WHERE id = ?").run(subscription.id);
    });
    await expect(generateResearchDigest(subscription.id, current, NOW)).rejects.toThrow(/no longer exists/);
    expect(db().db.query("SELECT COUNT(*) AS n FROM research_digest").get()).toMatchObject({ n: 0 });
  });

  test("refuses a source whose conversation is cancelled while evidence is collected", async () => {
    const alpha = task("t_alpha", { title: "Alpha cohort", goal: "Alpha cohort", meta: { project: "alpha" } });
    db().putTask(alpha);
    db().putSavedSource(source({ id: "lib_alpha", rootId: alpha.id, title: "Alpha cohort paper", url: "https://example.org/alpha" }));

    const projectAccess = access({ scopes: [personalScope("local"), projectScope("alpha")] }, true, alpha);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, preview.authorization, EARLIER);

    queueMicrotask(() => db().patchTask(alpha.id, { status: "cancelled" }));
    await expect(generateResearchDigest(subscription.id, projectAccess, NOW)).rejects.toThrow(/cancelled|no longer readable/);
    expect(db().db.query("SELECT COUNT(*) AS n FROM research_digest").get()).toMatchObject({ n: 0 });
  });

  test("refuses a message that is withdrawn while evidence is collected", async () => {
    const general = task("t_general");
    db().putTask(general);
    db().putSavedSource(source({ rootId: general.id }));
    db().putNote({
      id: "n_withdraw",
      taskId: general.id,
      text: "Synthetic sleep cohort message",
      mode: "push",
      status: "queued",
      device: "test-device",
      createdAt: CREATED,
      readAt: null,
    });
    db().addThread(
      {
        author: "person",
        kind: "say",
        text: "Synthetic sleep cohort message",
        taskId: general.id,
        cardId: null,
        pointer: `task:${general.id}`,
        delivery: "sent",
        frame: { decision: "continue", taskId: general.id, reason: "explicit", confidence: 1, alt: null, noteId: "n_withdraw" },
      },
      "lib_digest",
    );

    const current = access();
    const preview = previewResearchDigest({ period: "weekly", at: "09:00" }, current, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00" }, current, preview.authorization, EARLIER);

    queueMicrotask(() => db().moveNote("n_withdraw", "queued", "withdrawn"));
    await expect(generateResearchDigest(subscription.id, current, NOW)).rejects.toThrow(/withdrawn/);
    expect(db().db.query("SELECT COUNT(*) AS n FROM research_digest").get()).toMatchObject({ n: 0 });
  });
});

describe("project isolation", () => {
  test("a project digest contains only that project's sources, never personal or another project", async () => {
    const alpha = task("t_alpha", { title: "Alpha cohort", goal: "Alpha cohort", meta: { project: "alpha" } });
    const beta = task("t_beta", { title: "Beta cohort", goal: "Beta cohort", meta: { project: "beta" } });
    db().putTask(alpha);
    db().putTask(beta);
    db().putSavedSource(source({ id: "lib_alpha", rootId: alpha.id, title: "Alpha cohort paper", url: "https://example.org/alpha" }));
    db().putSavedSource(source({ id: "lib_beta", rootId: beta.id, title: "Beta cohort paper", url: "https://example.org/beta" }));
    db().putSavedSource(source({ id: "lib_personal", title: "Personal sleep diary", url: "https://example.org/personal" }));

    const projectAccess = access({ scopes: [personalScope("local"), projectScope("alpha")] }, true, alpha);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, preview.authorization, EARLIER);
    const generated = await generateResearchDigest(subscription.id, projectAccess, NOW);

    expect(generated.digest.text).toContain("Alpha cohort paper");
    expect(generated.digest.text).not.toContain("Beta cohort paper");
    expect(generated.digest.text).not.toContain("Personal sleep diary");
    expect(generated.digest.sources).toContain("https://example.org/alpha");
    expect(generated.digest.sources).not.toContain("https://example.org/beta");
    expect(generated.digest.sources).not.toContain("https://example.org/personal");
    expect(generated.digest.itemKeys).toHaveLength(1);
  });
});

describe("local CLI show", () => {
  async function runDigestShow(id: number): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn([process.execPath, "src/cli.ts", "digest", "show", String(id)], {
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

  test("shows a project digest with the current project grant and fails closed when the conversation is gone", async () => {
    setMemoryEpochSource(null);
    useStore(new Store(join(home, "vicbot-v1.db")));
    const alpha = task("t_alpha", { title: "Alpha cohort", goal: "Alpha cohort", meta: { project: "alpha" } });
    db().putTask(alpha);
    db().putSavedSource(source({ id: "lib_alpha", rootId: alpha.id, title: "Alpha cohort paper", url: "https://example.org/alpha" }));
    // Match the CLI exactly: grantForTask, personal scope removed, acting device local.
    const taskGrant = grantForTask(alpha, "full");
    const projectAccess = access({ ...taskGrant, device: "local", scopes: taskGrant.scopes.filter((scope) => scope !== personalScope("local")) }, true, alpha);
    const preview = previewResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, EARLIER);
    const subscription = subscribeResearchDigest({ period: "weekly", at: "09:00", project: "alpha" }, projectAccess, preview.authorization, EARLIER);
    await generateResearchDigest(subscription.id, projectAccess, NOW);
    db().checkpoint();

    const shown = await runDigestShow(subscription.id);
    expect(shown.code, shown.err).toBe(0);
    expect(shown.out).toContain("Alpha cohort paper");

    db().patchTask(alpha.id, { status: "cancelled" });
    db().checkpoint();
    const missing = await runDigestShow(subscription.id);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no readable project conversation");
  });
});

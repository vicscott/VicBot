import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { personSaid } from "../src/engine/host";
import { requestsSeveralValues, matchesPreviousValue } from "../src/answer/talk-semantic";
import {
  warmConversationContext,
  readWarmContext,
  invalidateContextCache,
  prepareTurnParallelContext,
  organizeCodeModeEvidence,
} from "../src/context/manager";
import {
  enqueueBackgroundJob,
  enterForeground,
  foregroundBusy,
  pumpBackgroundJobs,
  schedulePostDeliveryJobs,
} from "../src/wake/background";
import { ensureMemory, remember, setLongNoteBackend } from "../src/wake/memory";
import { resolveMemoryCorrectionOutcome } from "../src/semantics/intake";
import { reviewerHarnessFor } from "../src/engine/pause";
import { harnesses, setHarnesses, type Installed } from "../src/harness/registry";

let dir: string;
const prevFixture = process.env.VICBOT_SEMANTIC_FIXTURE;
const prevMemDir = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  process.env.VICBOT_SEMANTIC_FIXTURE = "1";
  dir = mkdtempSync(join(tmpdir(), "vicbot-four-stages-"));
  process.env.VICBOT_MEMORY_DIR = dir;
  useStore(new Store(":memory:"));
  ensureMemory();
  setLongNoteBackend("sqlite");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (prevFixture === undefined) delete process.env.VICBOT_SEMANTIC_FIXTURE;
  else process.env.VICBOT_SEMANTIC_FIXTURE = prevFixture;
  if (prevMemDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = prevMemDir;
});

function chatTask(goal: string) {
  return createTask({
    goal,
    role: "chat",
    route: "explore",
    effort: "quick",
    trust: "read",
    meta: { actorScope: "full", actorDevice: "local" },
  });
}

describe("Four-stage parallel architecture & oral fixes", () => {
  test("Stage 1: warmConversationContext caches by composite stamp and invalidates on memory/context changes", () => {
    const task = chatTask("筛选了84份，7份没过");
    personSaid("筛选了84份，7份没过", task.id);
    const warm1 = warmConversationContext(task.id);
    expect(warm1).not.toBeNull();
    expect(warm1?.focusExcerpt).toContain("84份");

    const hit = readWarmContext(task.id);
    expect(hit?.stamp).toBe(warm1?.stamp);

    // Adding a new message changes conversation revision and invalidates the warm cache.
    personSaid("总数改70", task.id);
    expect(readWarmContext(task.id)).toBeNull();

    const warm2 = warmConversationContext(task.id);
    expect(warm2?.stamp).not.toBe(warm1?.stamp);
    expect(warm2?.focusExcerpt).toContain("总数改70");

    // Mutating long-term memory changes memoryEpoch and invalidates the cache.
    remember(task.id, { scope: "long", key: "spruce", text: "《云杉回声》复核完剩51份", visibility: "project", origin: "person" });
    expect(readWarmContext(task.id)).toBeNull();
    invalidateContextCache();
  });

  test("Stage 2: prepareTurnParallelContext reuses warm cache and retrieves authorized memory without leaking disabled notes", () => {
    const task = chatTask("记录云杉回声");
    personSaid("记录云杉回声", task.id);
    remember(task.id, { scope: "long", key: "spruce", text: "《云杉回声》，初筛是63份，复核完剩51份", visibility: "project", origin: "person" });
    warmConversationContext(task.id);

    const prep = prepareTurnParallelContext({
      text: "云杉回声最后留下来多少份",
      target: task,
      requestDigest: "req-1",
      modelVersion: "mv-1",
      actorScope: "full",
      actorDevice: "local",
      conversationId: null,
      project: "general",
      allowRecall: true,
    });
    expect(prep.cacheHit).toBe(true);
    expect(prep.versionValid).toBe(true);
    expect(prep.memoryHits.some(h => h.snippet.includes("51份"))).toBe(true);

    // When recall is explicitly denied, zero personal hits are returned.
    const denied = prepareTurnParallelContext({
      text: "这次别查以前的记录，云杉回声多少份",
      target: task,
      requestDigest: "req-2",
      modelVersion: "mv-1",
      actorScope: "full",
      actorDevice: "local",
      conversationId: null,
      project: "general",
      allowRecall: false,
    });
    expect(denied.memoryHits).toHaveLength(0);
    expect(denied.knowledgeHits).toHaveLength(0);
    expect(denied.relatedConversations).toHaveLength(0);
  });

  test("Stage 3: organizeCodeModeEvidence deduplicates sources and surfaces gaps", () => {
    const out = organizeCodeModeEvidence(
      {
        hits: [
          { kind: "note", id: "mn_1", version: 2, title: "云杉回声" },
          { kind: "note", id: "mn_1", version: 2, title: "云杉回声" },
        ],
        gap: "missing-appendix",
      },
      [{ name: "memory_search", status: "ok", sources: [
        {kind:'note',id:'mn_1',version:'2'}, {kind:'note',id:'mn_1',version:'2'},
      ] }],
      null,
      16_000,
    );
    expect(out.organized.sources).toHaveLength(1);
    expect(out.organized.sources[0]?.id).toBe("mn_1");
    expect(out.organized.gaps).toContain("missing-appendix");
    expect(out.text).toContain("_context");
  });

  test("Stage 4: persistent background jobs deduplicate, drop superseded versions, and yield to foreground", async () => {
    const task = chatTask("筛选了84份，7份没过");
    personSaid("筛选了84份，7份没过", task.id);

    enqueueBackgroundJob({ kind: "prepare-next-context", taskId: task.id, conversationId: "c1", sourceVersion: "v1" });
    enqueueBackgroundJob({ kind: "prepare-next-context", taskId: task.id, conversationId: "c1", sourceVersion: "v2" });

    const rows = db().db.query("SELECT source_version, state FROM background_jobs ORDER BY source_version").all() as Array<{ source_version: string; state: string }>;
    expect(rows).toEqual([
      { source_version: "v1", state: "dropped" },
      { source_version: "v2", state: "queued" },
    ]);

    // Foreground active blocks background pump.
    const release = enterForeground();
    expect(foregroundBusy()).toBe(true);
    expect(await pumpBackgroundJobs()).toBe(0);
    release();

    // Once foreground is idle, post-delivery jobs execute cleanly.
    db().patchTask(task.id, { status: "done", result: "8.3%" });
    schedulePostDeliveryJobs(task.id, "c1");
    const ran = await pumpBackgroundJobs();
    expect(ran).toBeGreaterThanOrEqual(1);
  });

  test("A4 fix: requestsSeveralValues recognizes Chinese multi-value queries mixing current and original values", () => {
    const ask = "现在总数、原来总数和没过的各是多少？";
    expect(requestsSeveralValues(ask, "原来总数", undefined)).toBe(true);
    expect(matchesPreviousValue("现在总数是70份，原来总数是84份，没过的是7份。", { number: "84", revision: "r1", alongsideOthers: true })).toBe(true);
    // Single-value historical ask still enforces exact single number.
    expect(requestsSeveralValues("原来的总数是多少？", "原来的总数", undefined)).toBe(false);
    expect(matchesPreviousValue("84份", { number: "84", revision: "r1" })).toBe(true);
  });

  test("B4 fix: deterministic fast path updates unique conversation-owned memory preserving sibling fields", async () => {
    const task = chatTask("记录《云杉回声》");
    const first = personSaid("昨天聊的那篇我给它起个外号叫《云杉回声》，初筛是63份，复核完剩51份，帮我记住哈，下次还要用", task.id);
    remember(task.id, {
      scope: "long",
      key: "spruce-echo",
      text: "昨天聊的那篇我给它起个外号叫《云杉回声》，初筛是63份，复核完剩51份",
      sourceRef: `row:${first.id}`,
      visibility: "project",
      origin: "person",
    });

    const outcome = await resolveMemoryCorrectionOutcome(
      "刚又数了一遍，云杉回声复核完是49份，不是51了，帮我把记忆改了哈",
      { context: task.id },
      { device: "local", scope: "full" },
      task,
      task,
      {
        storageRequest: "帮我把记忆改了哈",
        text: "云杉回声复核完是49份，不是51了",
        scope: "long",
        area: "general",
        visibility: "project",
        correction: true,
      },
      false,
    );
    expect(outcome.kind).toBe("matched");
    if (outcome.kind === "matched") {
      expect(outcome.target.updatedText).toContain("《云杉回声》");
      expect(outcome.target.updatedText).toContain("初筛是63份");
      expect(outcome.target.updatedText).toContain("复核完剩49份");
      expect(outcome.target.updatedText).not.toContain("51份");
      expect(outcome.target.baseVersion).toBe(1);
    }
  });

  test("Principle 1 fix: strictPlanReview falls back to isolated Pi session when Pi is the sole product harness", () => {
    const fakePi: Installed = {
      manifest: {
        id: "pi",
        name: "Pi",
        protocol: "1.0",
        rank: 1,
        cost: "subscription",
        entry: { kind: "in-process", module: "pi", cmd: ["pi"] },
        probe: ["--version"],
        routes: ["explore", "build", "operate"],
        serves: [{ role: "worker" }, { role: "verify" }, { role: "chair" }, { role: "tune" }],
        capabilities: { web: false, sandbox: [], model: true, resume: "cursor", effort: ["low", "medium", "high"], approvals: false, steering: false, images: false, system: "append", usage: "per-request" },
        roles: ["worker", "verify", "chair", "tune"],
      } as unknown as Installed["manifest"],
      adapter: {} as Installed["adapter"],
      available: true,
      version: "1.10.0",
      problem: null,
    };
    const prior = harnesses();
    setHarnesses([fakePi]);
    try {
      const task = createTask({
        goal: "Strict plan review",
        role: "explore",
        route: "explore",
        effort: "standard",
        trust: "read",
        meta: { strictPlanReview: "1" },
      });
      db().patchTask(task.id, { harness: "pi" });
      const reviewer = reviewerHarnessFor(db().task(task.id)!);
      expect(reviewer?.manifest.id).toBe("pi");
    } finally {
      setHarnesses(prior);
    }
  });
});

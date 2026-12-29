import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_PRIOR_ROOT_SCAN,
  CONVERSATION_TARGET_WINDOW_TTL_MS,
  captureConversationTargets,
  conversationRequestTargets,
  conversationTargetByCode,
  conversationTargetCandidates,
  revalidateConversationTarget,
  resolvedConversationTargetWindow,
  withRevalidatedConversationTarget,
  type ConversationTargetWindow,
} from "../src/answer/conversation-targets";
import { setMemoryEpochSource } from "../src/answer/epoch";
import type { Actor } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";
import type { AttachmentRef, Contract, SavedSource, Task, ThreadRow } from "../src/types";

/**
 * Cross-root WeChat history is tested over an isolated synthetic store.
 *
 * Two consecutive forwards are two root tasks with the same WeChat customer-service device and
 * parallel lane. The test never reads a real home, database, source, attachment, network, model or
 * message. Every task, transcript row, note and saved source is created here; each test gets a fresh
 * VICBOT_HOME and VICBOT_MEMORY_DIR.
 */

const ACTOR: Actor = { device: "wecom-kf:wx-customer", scope: "standard" };
const PARALLEL = "kf:scene-alpha";
const EPOCH = "cross-root-epoch";
const NOW = 1_700_000_000_000;
const CONTRACT: Contract = { acceptance: [], constraints: [], artifacts: [] };

let home = "";
let previousHome: string | undefined;
let previousMemory: string | undefined;

beforeEach(() => {
  previousHome = process.env.VICBOT_HOME;
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vic-media-cross-root-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setMemoryEpochSource(() => EPOCH);
});

afterEach(() => {
  setMemoryEpochSource(null);
  rmSync(home, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
});

function task(id: string, over: Partial<Task> = {}): Task {
  const base: Task = {
    id,
    title: "Synthetic WeChat conversation",
    goal: "a private goal that must never become a candidate label",
    contract: CONTRACT,
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp/vic-media-cross-root",
    harness: null,
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {
      actorDevice: ACTOR.device,
      actorScope: ACTOR.scope,
      parallel: PARALLEL,
      project: "alpha",
    },
    budget: { toolCalls: 10, minutes: 10, cost: 0 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { ...base, ...over, meta: { ...base.meta, ...(over.meta ?? {}) } };
}

function put(value: Task): Task {
  return db().putTask(value);
}

let sourceSeq = 0;

function images(count: number, from = 1): string[] {
  return Array.from({ length: count }, (_, index) => `https://img.example/private/${from + index}.jpg`);
}

function savedSource(title: string, imageUrls: string[] = [], over: Partial<SavedSource> = {}): SavedSource {
  const id = over.id ?? `source_${++sourceSeq}`;
  return {
    id,
    url: `https://example.org/${id}`,
    articleUrl: null,
    title,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: NOW,
    updatedAt: NOW,
    status: "reachable",
    checkedAt: null,
    httpStatus: 200,
    contentType: "text/html",
    bytes: 100,
    checkError: null,
    articleMetadata: {
      title,
      accountName: null,
      accountAlias: null,
      author: null,
      description: null,
      publishedAt: null,
      coverImage: null,
      articleType: "post",
      copyright: null,
      source: "page",
      images: imageUrls,
    },
    ...over,
  };
}

function addPost(root: Task, source: SavedSource): ThreadRow {
  db().putSavedSource({ ...source, taskId: root.id, rootId: root.id });
  return db().addThread({
    author: "host",
    kind: "say",
    text: "delivered preview body that must never become a label",
    taskId: root.id,
    cardId: null,
    pointer: `task:${root.id}`,
    delivery: "sent",
    quote: null,
    frame: null,
    attachments: null,
  }, source.id);
}

function imageRef(id: string): AttachmentRef {
  return {
    id,
    name: `/Users/someone/private/${id}.jpg`,
    mime: "image/jpeg",
    bytes: 100,
    status: "ready",
    pages: null,
    textChars: 0,
    textTruncated: false,
    createdAt: NOW,
  };
}

function addImageMessage(root: Task, attachments: AttachmentRef[], noteId: string): ThreadRow {
  return db().addThread({
    author: "person",
    kind: "say",
    text: "message body that must never become a label",
    taskId: root.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId: root.id, reason: "followup", confidence: 0.9, alt: null, noteId },
    attachments,
  });
}

function putNote(root: Task, id: string, status: "queued" | "read" | "withdrawn"): void {
  db().putNote({
    id,
    taskId: root.id,
    text: "message body that must never become a label",
    mode: "push",
    status,
    device: ACTOR.device,
    createdAt: NOW,
    readAt: null,
    attachments: null,
  });
}

function captureFor(
  root: Task,
  over: { context?: string; taskId?: string; parallel?: string } = {},
  actor: Actor = ACTOR,
  now = NOW,
): ConversationTargetWindow {
  const result = captureConversationTargets(
    { context: root.id, parallel: PARALLEL, ...over },
    actor,
    { now: () => now },
  );
  if (result.kind !== "captured") throw new Error(`capture refused: ${result.reason}`);
  return result.window;
}

function codes(window: ConversationTargetWindow): string[] {
  return window.targets.map((target) => target.code);
}

function revalidate(window: ConversationTargetWindow, code: string, current: Task, now = NOW + 1000, actor: Actor = ACTOR) {
  return revalidateConversationTarget(window, code, { context: current.id, parallel: PARALLEL }, actor, { now: () => now });
}

describe("WeChat consecutive forwards", () => {
  test("the previous forward remains an independent ten-image target while the current one keeps nine", () => {
    const previous = put(task("t_previous_root", { createdAt: NOW - 10_000 }));
    const current = put(task("t_current_root", { createdAt: NOW }));
    const previousSource = savedSource("Previous article with ten originals", images(10, 1), { id: "source_previous" });
    const currentSource = savedSource("Current article with nine originals", images(9, 101), { id: "source_current" });
    addPost(previous, previousSource);
    addPost(current, currentSource);

    const window = captureFor(current);
    expect(codes(window)).toEqual(["c1", "p1", "h1"]);
    expect(window.currentCode).toBe("p1");
    expect(window.previousCode).toBe("h1");

    const latest = conversationTargetByCode(window, "p1")!;
    expect(latest.taskId).toBe(current.id);
    expect(latest.sourceId).toBe(currentSource.id);
    expect(latest.mediaOrdinals).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(latest.current).toBeTrue();
    expect(latest.previous).toBeFalse();

    const previousTarget = conversationTargetByCode(window, "h1")!;
    expect(previousTarget.taskId).toBe(previous.id);
    expect(previousTarget.sourceId).toBe(previousSource.id);
    expect(previousTarget.kind).toBe("post");
    expect(previousTarget.origin).toBe("forwarded-post");
    expect(previousTarget.delivered).toBeTrue();
    expect(previousTarget.current).toBeFalse();
    expect(previousTarget.previous).toBeTrue();
    expect(previousTarget.mediaOrdinals).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(previousTarget.title).toBe("previous · Previous article with ten originals");
    // History is readable only: no cross-task removal or write permission.
    expect(previousTarget.removable).toBeFalse();

    const hostTargets = conversationRequestTargets(window);
    const priorHostTarget = hostTargets.find((target) => target.code === "h1")!;
    expect(priorHostTarget.taskId).toBe(previous.id);
    expect(priorHostTarget.sourceId).toBe(previousSource.id);
    expect(priorHostTarget.removable).toBeFalse();

    const candidates = conversationTargetCandidates(window);
    expect(candidates.map((candidate) => candidate.id)).toEqual(["c1", "p1", "h1"]);
    const serialized = JSON.stringify(candidates);
    for (const hidden of [previous.id, current.id, previousSource.id, currentSource.id, "private", "/Users/"]) {
      expect(serialized).not.toContain(hidden);
    }
    expect(serialized).toContain("Previous article with ten originals");
    expect(serialized).not.toContain("delivered preview body");
    expect(serialized).not.toContain("private goal");
  });

  test("a local second post stays the previous slot while h1 remains an independent history target", () => {
    const previous = put(task("t_local_prev_article", { createdAt: NOW - 10_000 }));
    const current = put(task("t_local_two_posts", { createdAt: NOW }));
    addPost(previous, savedSource("Earlier independent article", images(3), { id: "source_earlier_independent" }));
    addPost(current, savedSource("First current post", images(2), { id: "source_first_current" }));
    addPost(current, savedSource("Second current post", images(2), { id: "source_second_current" }));

    const window = captureFor(current);
    expect(codes(window)).toEqual(["c1", "p1", "p2", "h1"]);
    expect(window.currentCode).toBe("p1");
    expect(window.previousCode).toBe("p2");
    expect(conversationTargetByCode(window, "p2")!.previous).toBeTrue();
    const history = conversationTargetByCode(window, "h1")!;
    expect(history.taskId).toBe(previous.id);
    expect(history.previous).toBeFalse();
    expect(history.current).toBeFalse();
  });

  test("selection follows creation order, not the last completion or edit time", () => {
    const first = put(task("t_first_forward", { createdAt: NOW - 20_000, status: "done" }));
    const second = put(task("t_second_forward", { createdAt: NOW - 10_000, status: "failed" }));
    const current = put(task("t_current_forward", { createdAt: NOW }));
    const firstSource = savedSource("First forwarded article", images(2), { id: "source_first" });
    const secondSource = savedSource("Second forwarded article", images(3), { id: "source_second" });
    const currentSource = savedSource("Current forwarded article", images(4), { id: "source_current" });
    addPost(first, firstSource);
    addPost(second, secondSource);
    addPost(current, currentSource);

    // Make the older root look like the most recently completed task. The projection must not use
    // this completion/edit clock to choose the previous article.
    db().db.query("UPDATE tasks SET updated_at = ? WHERE id = ?").run(Date.now() + 60_000, first.id);
    db().db.query("UPDATE tasks SET updated_at = ? WHERE id = ?").run(Date.now() - 60_000, second.id);

    const window = captureFor(current);
    const previousTarget = conversationTargetByCode(window, "h1")!;
    expect(previousTarget.taskId).toBe(second.id);
    expect(previousTarget.sourceId).toBe(secondSource.id);
    expect(previousTarget.mediaOrdinals).toEqual([1, 2, 3]);
    expect(window.currentCode).toBe("p1");
    expect(window.previousCode).toBe("h1");
  });

  test("another parallel lane, project or device never becomes the previous target", () => {
    const wrongLane = put(task("t_wrong_lane", { createdAt: NOW - 4_000, meta: { parallel: "kf:another-scene" } }));
    const wrongProject = put(task("t_wrong_project", { createdAt: NOW - 3_000, meta: { project: "beta" } }));
    const wrongDevice = put(task("t_wrong_device", { createdAt: NOW - 2_000, meta: { actorDevice: "wecom-kf:another-customer" } }));
    const current = put(task("t_current_isolation", { createdAt: NOW }));
    for (const [root, title] of [[wrongLane, "Wrong lane source"], [wrongProject, "Wrong project source"], [wrongDevice, "Wrong device source"]] as const) {
      addPost(root, savedSource(title, images(2), { id: `source_${root.id}` }));
    }
    addPost(current, savedSource("Current isolation source", images(1), { id: "source_current_isolation" }));

    expect(codes(captureFor(current))).toEqual(["c1", "p1"]);

    // Repairing the project makes that root eligible; its own grant revision is still the original.
    const repaired = db().task(wrongProject.id)!;
    db().patchTask(wrongProject.id, { meta: { ...repaired.meta, project: "alpha" } });
    const withProject = captureFor(current);
    expect(conversationTargetByCode(withProject, "h1")!.taskId).toBe(wrongProject.id);
    expect(conversationTargetByCode(withProject, "h1")!.sourceId).toBe(`source_${wrongProject.id}`);

    // A different grant revision is a different authorization, even on the same device/lane/project.
    const changed = db().task(wrongProject.id)!;
    db().patchTask(wrongProject.id, { meta: { ...changed.meta, grantRev: "2" } });
    expect(codes(captureFor(current))).toEqual(["c1", "p1"]);
  });

  test("only an external WeChat turn opens the bounded previous-root scan", () => {
    const localActor: Actor = { device: "local", scope: "standard" };
    const local = put(task("t_scan_local", {
      createdAt: NOW,
      meta: { actorDevice: "local", actorScope: "standard", parallel: "client", project: "alpha" },
    }));
    addPost(local, savedSource("Local scan source", images(1), { id: "source_scan_local" }));
    const limits: number[] = [];
    const deps = {
      priorRoots: (_current: Task, limit: number) => {
        limits.push(limit);
        return db().tasks(limit);
      },
    };
    const localResult = captureConversationTargets({ context: local.id, parallel: "client" }, localActor, {
      ...deps,
      now: () => NOW,
    });
    expect(localResult.kind).toBe("captured");
    expect(limits).toEqual([]);

    const wechat = put(task("t_scan_wechat", { createdAt: NOW + 1000 }));
    addPost(wechat, savedSource("WeChat scan source", images(1), { id: "source_scan_wechat" }));
    const wechatResult = captureConversationTargets({ context: wechat.id, parallel: PARALLEL }, ACTOR, {
      ...deps,
      now: () => NOW + 1000,
    });
    expect(wechatResult.kind).toBe("captured");
    expect(limits).toEqual([CONVERSATION_PRIOR_ROOT_SCAN]);
  });

  test("non-WeChat and single-root projections keep their existing shape", () => {
    const localActor: Actor = { device: "local", scope: "standard" };
    const localPrevious = put(task("t_local_previous", {
      createdAt: NOW - 1_000,
      meta: { actorDevice: "local", actorScope: "standard", parallel: "client", project: "alpha" },
    }));
    const localCurrent = put(task("t_local_current", {
      createdAt: NOW,
      meta: { actorDevice: "local", actorScope: "standard", parallel: "client", project: "alpha" },
    }));
    addPost(localPrevious, savedSource("Local previous source", images(3), { id: "source_local_previous" }));
    addPost(localCurrent, savedSource("Local current source", images(2), { id: "source_local_current" }));

    const localWindow = captureConversationTargets(
      { context: localCurrent.id, parallel: "client" },
      localActor,
      { now: () => NOW },
    );
    expect(localWindow.kind).toBe("captured");
    if (localWindow.kind === "captured") {
      expect(codes(localWindow.window)).toEqual(["c1", "p1"]);
      expect(localWindow.window.previousCode).toBeNull();
    }

    const single = put(task("t_single_wechat_root", { createdAt: NOW + 10_000 }));
    addPost(single, savedSource("Single WeChat source", images(2), { id: "source_single" }));
    const singleWindow = captureFor(single);
    expect(codes(singleWindow)).toEqual(["c1", "p1"]);
    expect(singleWindow.previousCode).toBeNull();
    expect(conversationTargetByCode(singleWindow, "h1")).toBeNull();
  });
});

describe("cross-root de-duplication and gaps", () => {
  test("repeated hostSay bindings for one source are one previous target", () => {
    const previous = put(task("t_repeat_previous", { createdAt: NOW - 10_000 }));
    const current = put(task("t_repeat_current", { createdAt: NOW }));
    const repeated = savedSource("Repeated preview article", images(10), { id: "source_repeated" });
    const firstRow = addPost(previous, repeated);
    const secondRow = addPost(previous, repeated);
    addPost(current, savedSource("Current distinct article", images(1), { id: "source_current_distinct" }));

    const window = captureFor(current);
    expect(codes(window)).toEqual(["c1", "p1", "h1"]);
    const previousTarget = conversationTargetByCode(window, "h1")!;
    expect(previousTarget.taskId).toBe(previous.id);
    expect(previousTarget.sourceId).toBe(repeated.id);
    expect(previousTarget.rowId).toBe(secondRow.id);
    expect(previousTarget.rowId).not.toBe(firstRow.id);
    expect(window.targets.filter((target) => target.sourceId === repeated.id)).toHaveLength(1);
    expect(window.targets.filter((target) => target.code === "h1")).toHaveLength(1);
  });

  test("a current duplicate does not replace the previous task's own h1 target", () => {
    const previous = put(task("t_same_previous", { createdAt: NOW - 10_000 }));
    const current = put(task("t_same_current", { createdAt: NOW }));
    const same = savedSource("Same saved article", images(10), { id: "source_same" });
    addPost(previous, same);
    addPost(previous, same);
    addPost(current, same);

    const window = captureFor(current);
    expect(codes(window)).toEqual(["c1", "p1", "h1"]);
    const previousTarget = conversationTargetByCode(window, "h1")!;
    const currentTarget = conversationTargetByCode(window, "p1")!;
    expect(previousTarget.taskId).toBe(previous.id);
    expect(currentTarget.taskId).toBe(current.id);
    expect(previousTarget.sourceId).toBe(same.id);
    expect(currentTarget.sourceId).toBe(same.id);
    expect(previousTarget.rowId).not.toBe(currentTarget.rowId);
    expect(previousTarget.current).toBeFalse();
    expect(previousTarget.previous).toBeTrue();
    expect(previousTarget.removable).toBeFalse();
    expect(window.previousCode).toBe("h1");
    expect(window.targets.filter((target) => target.code === "h1")).toHaveLength(1);
  });

  test("a withdrawn previous image message leaves h1 absent instead of promoting an older post", () => {
    const previous = put(task("t_withdraw_previous", { createdAt: NOW - 10_000 }));
    const current = put(task("t_withdraw_current", { createdAt: NOW }));
    addImageMessage(previous, [imageRef("img_withdraw_old")], "note_old");
    putNote(previous, "note_old", "queued");
    const withdrawn = addImageMessage(previous, [imageRef("img_withdraw_new")], "note_new");
    putNote(previous, "note_new", "withdrawn");
    addPost(current, savedSource("Current article after withdrawal", images(1), { id: "source_after_withdrawal" }));

    const window = captureFor(current);
    expect(codes(window)).toEqual(["c1", "p1"]);
    expect(conversationTargetByCode(window, "h1")).toBeNull();
    expect(window.previousCode).toBeNull();

    // A queued note revives the actual newest slot; the older image is still not promoted ahead of it.
    putNote(previous, "note_new", "queued");
    const revived = captureFor(current);
    const target = conversationTargetByCode(revived, "h1")!;
    expect(target.rowId).toBe(withdrawn.id);
    expect(target.mediaOrdinals).toEqual([1]);
    expect(revived.previousCode).toBe("h1");

    putNote(previous, "note_new", "withdrawn");
    expect(revalidate(revived, "h1", current)).toEqual({ kind: "refused", reason: "message-withdrawn" });
    const afterWithdrawal = captureFor(current);
    expect(codes(afterWithdrawal)).toEqual(["c1", "p1"]);
    expect(afterWithdrawal.previousCode).toBeNull();
  });
});

describe("revalidation after model inference", () => {
  test("h1 rechecks its own previous task and source and never becomes removable", () => {
    const previous = put(task("t_revalidate_previous", { createdAt: NOW - 10_000 }));
    const current = put(task("t_revalidate_current", { createdAt: NOW }));
    const previousSource = savedSource("Previous revalidation article", images(10), { id: "source_revalidate_previous" });
    addPost(previous, previousSource);
    addPost(current, savedSource("Current revalidation article", images(9), { id: "source_revalidate_current" }));

    const window = captureFor(current);
    const resolved = revalidate(window, "h1", current);
    expect(resolved.kind).toBe("resolved");
    if (resolved.kind === "resolved") {
      expect(resolved.target.taskId).toBe(previous.id);
      expect(resolved.target.sourceId).toBe(previousSource.id);
      expect(resolved.target.mediaOrdinals).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(resolved.target.removable).toBeFalse();
      const updated = withRevalidatedConversationTarget(window, resolved.target);
      expect(conversationRequestTargets(updated).find((target) => target.code === "h1")!.taskId).toBe(previous.id);
      expect(conversationRequestTargets(updated).find((target) => target.code === "h1")!.removable).toBeFalse();
    }

    // A source edit after the projection is refused with the specific reason, not redirected to p1.
    db().putSavedSource({ ...previousSource, title: "Edited previous article" });
    expect(revalidate(window, "h1", current, NOW + 2000)).toEqual({ kind: "refused", reason: "source-changed" });

    const afterEdit = captureFor(current);
    expect(conversationTargetByCode(afterEdit, "h1")!.title).toBe("previous · Edited previous article");
    db().deleteSavedSource(previousSource.id);
    expect(revalidate(afterEdit, "h1", current, NOW + 3000)).toEqual({ kind: "refused", reason: "source-missing" });

    const afterDelete = captureFor(current);
    expect(codes(afterDelete)).toEqual(["c1", "p1"]);
    expect(afterDelete.previousCode).toBeNull();
  });

  test("expiry, task replacement and authorization changes refuse h1", () => {
    const previous = put(task("t_auth_previous", { createdAt: NOW - 10_000 }));
    const current = put(task("t_auth_current", { createdAt: NOW }));
    addPost(previous, savedSource("Previous authorization article", images(3), { id: "source_auth_previous" }));
    addPost(current, savedSource("Current authorization article", images(2), { id: "source_auth_current" }));

    const window = captureFor(current);
    expect(revalidate(window, "h1", current, NOW + CONVERSATION_TARGET_WINDOW_TTL_MS + 1))
      .toEqual({ kind: "refused", reason: "authorization-expired" });

    const later = captureFor(current);
    const prior = db().task(previous.id)!;
    db().patchTask(previous.id, { meta: { ...prior.meta, grantRev: "2" } });
    expect(revalidate(later, "h1", current)).toEqual({ kind: "refused", reason: "grant-changed" });

    db().patchTask(previous.id, { meta: { ...db().task(previous.id)!.meta, grantRev: "1" } });
    const third = captureFor(current);
    const currentTask = db().task(current.id)!;
    db().patchTask(current.id, { meta: { ...currentTask.meta, grantRev: "2" } });
    expect(revalidate(third, "h1", current)).toEqual({ kind: "refused", reason: "grant-changed" });

    db().patchTask(current.id, { meta: { ...db().task(current.id)!.meta, grantRev: "1" } });
    const fourthWindow = captureFor(current);
    const latestPrior = db().task(previous.id)!;
    db().patchTask(previous.id, { meta: { ...latestPrior.meta, parallel: "kf:changed-scene" } });
    expect(revalidate(fourthWindow, "h1", current)).toEqual({ kind: "refused", reason: "channel-changed" });

    db().patchTask(previous.id, { meta: { ...db().task(previous.id)!.meta, parallel: PARALLEL } });
    const fifthWindow = captureFor(current);
    db().patchTask(previous.id, { status: "cancelled" });
    expect(revalidate(fifthWindow, "h1", current)).toEqual({ kind: "refused", reason: "task-replaced" });
  });

  test("moving the previous row is refused and does not re-point at the current conversation", () => {
    const previous = put(task("t_move_previous", { createdAt: NOW - 10_000 }));
    const current = put(task("t_move_current", { createdAt: NOW }));
    addPost(previous, savedSource("Previous moving article", images(2), { id: "source_move_previous" }));
    addPost(current, savedSource("Current moving article", images(2), { id: "source_move_current" }));

    const window = captureFor(current);
    const target = conversationTargetByCode(window, "h1")!;
    db().db.query("UPDATE thread SET task_id = ? WHERE id = ?").run(current.id, target.rowId!);
    expect(revalidate(window, "h1", current)).toEqual({ kind: "refused", reason: "message-moved" });
    expect(conversationTargetByCode(window, "h1")!.taskId).toBe(previous.id);
  });
});

describe("resolved sub-window", () => {
  test("a resolved target exposes its own task and stays read-only", () => {
    const previous = put(task("t_sub_previous", { createdAt: NOW - 10_000 }));
    const current = put(task("t_sub_current", { createdAt: NOW }));
    const previousSource = savedSource("Previous sub-window article", images(4), { id: "source_sub_previous" });
    addPost(previous, previousSource);
    addPost(current, savedSource("Current sub-window article", images(2), { id: "source_sub_current" }));

    const window = captureFor(current);
    const target = conversationTargetByCode(window, "h1")!;
    const sub = resolvedConversationTargetWindow(window, target);
    expect(sub.taskId).toBe(previous.id);
    expect(sub.rootTaskId).toBe(previous.id);
    expect(sub.currentCode).toBe("h1");
    expect(sub.previousCode).toBeNull();
    expect(sub.targets).toEqual([target]);
    expect(conversationRequestTargets(sub).find((entry) => entry.code === "h1")!.removable).toBeFalse();

    const resolved = revalidateConversationTarget(
      sub,
      "h1",
      { taskId: previous.id, context: previous.id, parallel: PARALLEL },
      ACTOR,
      { now: () => NOW + 1000 },
    );
    expect(resolved.kind).toBe("resolved");
    if (resolved.kind === "resolved") {
      expect(resolved.target.taskId).toBe(previous.id);
      expect(resolved.target.sourceId).toBe(previousSource.id);
      expect(resolved.target.mediaOrdinals).toEqual([1, 2, 3, 4]);
      expect(resolved.target.removable).toBeFalse();
    }
  });
});

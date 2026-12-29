import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONVERSATION_TARGET_WINDOW_TTL_MS,
  captureConversationTargets,
  captureConversationTargetWindow,
  conversationRequestTargets,
  conversationTargetByCode,
  conversationTargetCandidates,
  revalidateConversationTarget,
  withRevalidatedConversationTarget,
  type ConversationTargetWindow,
} from "../src/answer/conversation-targets";
import { setMemoryEpochSource } from "../src/answer/epoch";
import type { Actor } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";
import type { AttachmentRef, Contract, SavedSource, Task, ThreadRow } from "../src/types";

/**
 * The host target projection is tested over an isolated synthetic store.
 *
 * Every task, transcript row, note and saved source here is created by the test. The DB is in memory,
 * the memory epoch is scripted, no network or model is called, and a fresh VICBOT_HOME and
 * VICBOT_MEMORY_DIR are made per test so nothing outside this file is read or written.
 */

const ACTOR: Actor = { device: "wechat:wx-alpha", scope: "standard" };
const PARALLEL = "wechat:scene-alpha";
const EPOCH = "targets-epoch";
const NOW = 1_700_000_000_000;
const CONTRACT: Contract = { acceptance: [], constraints: [], artifacts: [] };

let home = "";
let root: Task;
let previousHome: string | undefined;
let previousMemory: string | undefined;

beforeEach(() => {
  previousHome = process.env.VICBOT_HOME;
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vic-media-targets-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setMemoryEpochSource(() => EPOCH);
  root = task("t_target_root");
  db().putTask(root);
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
  return {
    id,
    title: "Synthetic conversation",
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
    cwd: "/tmp/vic-media-targets",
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
    ...over,
  };
}

let sourceSeq = 0;

function savedSource(title: string | null, over: Partial<SavedSource> = {}): SavedSource {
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
    taskId: root.id,
    rootId: root.id,
    createdAt: NOW,
    updatedAt: NOW,
    status: "reachable",
    checkedAt: null,
    httpStatus: 200,
    contentType: "text/html",
    bytes: 100,
    checkError: null,
    articleMetadata: { title, accountName: null, accountAlias: null, author: null, description: null, publishedAt: null, coverImage: null, articleType: "post", copyright: null, source: "page", images: [] },
    ...over,
  };
}

function addPost(source: SavedSource, over: Partial<SavedSource> = {}): ThreadRow {
  db().putSavedSource({ ...source, ...over });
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

function imageRef(id: string, over: Partial<AttachmentRef> = {}): AttachmentRef {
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
    ...over,
  };
}

function addImageMessage(attachments: AttachmentRef[], noteId: string | null = null): ThreadRow {
  return db().addThread({
    author: "person",
    kind: "say",
    text: "message body that must never become a label",
    taskId: root.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: noteId
      ? { decision: "continue", taskId: root.id, reason: "followup", confidence: 0.9, alt: null, noteId }
      : null,
    attachments,
  });
}

function pointerNote(id: string, status: "queued" | "read" | "withdrawn" = "queued"): void {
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

function options(over: { taskId?: string; context?: string; fresh?: boolean; parallel?: string } = {}) {
  return { context: root.id, parallel: PARALLEL, ...over };
}

function captured(opts = options(), now = NOW, actor: Actor = ACTOR): ConversationTargetWindow {
  const result = captureConversationTargets(opts, actor, { now: () => now });
  if (result.kind !== "captured") throw new Error(`capture refused: ${result.reason}`);
  return result.window;
}

function titles(window: ConversationTargetWindow): string[] {
  return window.targets.map((target) => target.title);
}

function codes(window: ConversationTargetWindow): string[] {
  return window.targets.map((target) => target.code);
}

function revalidate(window: ConversationTargetWindow, code: string, opts = options(), now = NOW + 1000, actor: Actor = ACTOR) {
  return revalidateConversationTarget(window, code, opts, actor, { now: () => now });
}

describe("capture refusals", () => {
  test("fresh, notify, missing context and a closed task never become an empty projection", () => {
    const none = captureConversationTargets({}, ACTOR, { now: () => NOW });
    expect(none).toEqual({ kind: "refused", reason: "no-context" });

    const fresh = captureConversationTargets(options({ fresh: true }), ACTOR, { now: () => NOW });
    expect(fresh).toEqual({ kind: "refused", reason: "fresh" });

    const notify = captureConversationTargets(options(), { ...ACTOR, scope: "notify" }, { now: () => NOW });
    expect(notify).toEqual({ kind: "refused", reason: "notify" });

    const missing = captureConversationTargets(options({ context: "t_missing" }), ACTOR, { now: () => NOW });
    expect(missing).toEqual({ kind: "refused", reason: "context-missing" });

    db().patchTask(root.id, { status: "cancelled" });
    const closed = captureConversationTargets(options(), ACTOR, { now: () => NOW });
    expect(closed).toEqual({ kind: "refused", reason: "task-replaced" });
    expect(captureConversationTargetWindow(options(), ACTOR, { now: () => NOW })).toBeNull();
  });
});

describe("wechat channel, project and recent-forward projection", () => {
  test("a target window is bound to the actor device, parallel lane, project and current task", () => {
    const source = savedSource("Cerulean paper notes", {
      articleMetadata: { title: "Cerulean paper notes", accountName: null, accountAlias: null, author: null, description: null, publishedAt: null, coverImage: null, articleType: "post", copyright: null, source: "page", images: ["https://img.example/one.jpg"] },
    });
    addPost(source);
    const window = captured();
    expect(window.actorDevice).toBe(ACTOR.device);
    expect(window.actorScope).toBe("standard");
    expect(window.parallel).toBe(PARALLEL);
    expect(window.projectId).toBeTruthy();
    expect(window.taskId).toBe(root.id);
    expect(window.rootTaskId).toBe(root.id);

    expect(revalidate(window, "p1", options(), NOW + 1, { ...ACTOR, device: "wechat:wx-beta" }))
      .toEqual({ kind: "refused", reason: "channel-changed" });
    expect(revalidate(window, "p1", options({ parallel: "wechat:scene-beta" })))
      .toEqual({ kind: "refused", reason: "channel-changed" });
    expect(revalidate(window, "p1", options(), NOW + 1, { ...ACTOR, scope: "full" }))
      .toEqual({ kind: "refused", reason: "channel-changed" });

    const deviceTask = db().task(root.id)!;
    db().patchTask(root.id, { meta: { ...deviceTask.meta, actorDevice: "" } });
    expect(revalidate(window, "p1")).toEqual({ kind: "refused", reason: "channel-changed" });

    const projectTask = db().task(root.id)!;
    db().patchTask(root.id, { meta: { ...projectTask.meta, project: "beta" } });
    expect(revalidate(window, "p1")).toEqual({ kind: "refused", reason: "project-changed" });
  });

  test("an unrelated conversation and its source never enter the projection or candidates", () => {
    const other = task("t_other_root", {
      goal: "other private goal",
      meta: { actorDevice: "wechat:wx-beta", actorScope: "standard", parallel: "wechat:scene-beta", project: "alpha" },
    });
    db().putTask(other);
    const otherSource = savedSource("Other conversation source", { id: "source_other", taskId: other.id, rootId: other.id });
    db().putSavedSource(otherSource);
    db().addThread({
      author: "host",
      kind: "say",
      text: "other body",
      taskId: other.id,
      cardId: null,
      pointer: `task:${other.id}`,
      delivery: "sent",
      quote: null,
      frame: null,
      attachments: null,
    }, otherSource.id);

    const window = captured();
    expect(codes(window)).toEqual(["c1"]);
    const candidates = conversationTargetCandidates(window);
    expect(candidates.map((candidate) => candidate.id)).toEqual(["c1"]);
    const serialized = JSON.stringify(candidates);
    for (const hidden of [other.id, otherSource.id, "Other conversation source", "other body", "other private goal"]) {
      expect(serialized).not.toContain(hidden);
    }
  });

  test("posts are ordered by transcript row id, not by task or source updatedAt", () => {
    const older = savedSource("Older source", { id: "source_old", updatedAt: NOW + 999_999 });
    const newer = savedSource("Newer source", { id: "source_new", updatedAt: NOW });
    addPost(older);
    addPost(newer);
    // Make every edit clock contradict the row order. The projection must still use row ids.
    db().db.query("UPDATE tasks SET updated_at = ? WHERE id = ?").run(NOW + 500_000, root.id);
    db().db.query("UPDATE thread SET ts = ts + 100000 WHERE id = (SELECT MIN(id) FROM thread)").run();
    const window = captured();
    expect(codes(window)).toEqual(["c1", "p1", "p2"]);
    expect(titles(window)).toEqual(["current conversation", "Newer source", "Older source"]);
    expect(window.currentCode).toBe("p1");
    expect(window.previousCode).toBe("p2");
  });

  test("image ordinals keep the source's original positions and an invalid source leaves a gap", () => {
    const older = savedSource("Older illustrated post", {
      id: "source_old",
      articleMetadata: { title: "Older illustrated post", accountName: null, accountAlias: null, author: null, description: null, publishedAt: null, coverImage: null, articleType: "post", copyright: null, source: "page", images: ["https://img.example/1.jpg", "", "https://img.example/3.jpg"] },
    });
    const newer = savedSource("Newer illustrated post", {
      id: "source_new",
      articleMetadata: { title: "Newer illustrated post", accountName: null, accountAlias: null, author: null, description: null, publishedAt: null, coverImage: null, articleType: "post", copyright: null, source: "page", images: ["https://img.example/a.jpg", "https://img.example/b.jpg"] },
    });
    addPost(older);
    // This row is a real post slot but its source is missing. It must consume p2, not be skipped.
    db().addThread({
      author: "host",
      kind: "say",
      text: "invalid source preview",
      taskId: root.id,
      cardId: null,
      pointer: `task:${root.id}`,
      delivery: "sent",
      quote: null,
      frame: null,
      attachments: null,
    }, "source_missing");
    addPost(newer);

    const window = captured();
    expect(codes(window)).toEqual(["c1", "p1", "p3"]);
    expect(conversationTargetByCode(window, "p2")).toBeNull();
    const newest = conversationTargetByCode(window, "p1")!;
    const oldest = conversationTargetByCode(window, "p3")!;
    expect(newest.mediaOrdinals).toEqual([1, 2]);
    expect(oldest.mediaOrdinals).toEqual([1, 3]);
    expect(newest.current).toBeTrue();
    // The newest post is p1 and the second slot is invalid, so there is no previous post.
    expect(window.previousCode).toBeNull();
    expect(oldest.current).toBeFalse();
    expect(oldest.previous).toBeFalse();
  });
});

describe("direct image messages", () => {
  test("a person's image message is a post target with original attachment positions and no body", () => {
    const pdf: AttachmentRef = { id: "file_pdf", name: "/tmp/private/paper.pdf", mime: "application/pdf", bytes: 10, status: "ready", pages: 2, textChars: 20, textTruncated: false, createdAt: NOW };
    const first = imageRef("img_one");
    const second = imageRef("img_two", { mime: "image/png" });
    const row = addImageMessage([pdf, first, second], "note_image");
    pointerNote("note_image");

    const window = captured();
    expect(codes(window)).toEqual(["c1", "p1"]);
    const target = conversationTargetByCode(window, "p1")!;
    expect(target.origin).toBe("image-message");
    expect(target.delivered).toBeFalse();
    expect(target.sourceId).toBeNull();
    expect(target.mediaOrdinals).toEqual([1, 2]);
    expect(target.title).toBe("image message");
    expect(window.currentCode).toBe("p1");
    expect(JSON.stringify(conversationTargetCandidates(window))).not.toContain("message body");
    expect(JSON.stringify(conversationTargetCandidates(window))).not.toContain("/tmp/private");

    // A later vision note changes processing state, not the image positions the person saw.
    db().db.query("UPDATE thread SET attachments = ? WHERE id = ?").run(
      JSON.stringify([{ ...pdf, status: "empty" }, { ...first, status: "empty" }, { ...second, status: "empty" }]),
      row.id,
    );
    const afterVision = revalidate(window, "p1");
    expect(afterVision.kind).toBe("resolved");
    if (afterVision.kind === "resolved") expect(afterVision.target.mediaOrdinals).toEqual([1, 2]);
  });

  test("a non-image attachment does not shift picture numbers, but a missing image keeps its gap", () => {
    const pdf: AttachmentRef = { id: "file_pdf", name: "/tmp/private/paper.pdf", mime: "application/pdf", bytes: 10, status: "ready", pages: 2, textChars: 20, textTruncated: false, createdAt: NOW };
    const broken = imageRef("");
    addImageMessage([pdf, imageRef("img_one"), broken, imageRef("img_two")]);
    const window = captured();
    const target = conversationTargetByCode(window, "p1")!;
    expect(target.mediaOrdinals).toEqual([1, 3]);
    expect(target.title).toBe("image message");
  });

  test("a changed attachment set and a withdrawn message are refused without falling back", () => {
    addImageMessage([imageRef("img_one"), imageRef("img_two")], "note_image");
    pointerNote("note_image");
    const window = captured();
    const first = conversationTargetByCode(window, "p1")!;
    expect(first.rowId).not.toBeNull();

    db().db.query("UPDATE thread SET attachments = ? WHERE id = ?").run(JSON.stringify([imageRef("img_one")]), first.rowId!);
    expect(revalidate(window, "p1")).toEqual({ kind: "refused", reason: "message-changed" });

    // The code is not re-pointed at a neighbouring target after a refusal.
    expect(conversationTargetByCode(window, "p1")!.rowId).toBe(first.rowId);
    pointerNote("note_image", "withdrawn");
    expect(revalidate(window, "p1")).toEqual({ kind: "refused", reason: "message-withdrawn" });
  });

  test("a withdrawn newest image message does not promote the next post to current", () => {
    addImageMessage([imageRef("img_old")], "note_old");
    pointerNote("note_old");
    addImageMessage([imageRef("img_new")], "note_new");
    pointerNote("note_new");
    const window = captured();
    expect(codes(window)).toEqual(["c1", "p1", "p2"]);
    pointerNote("note_new", "withdrawn");
    expect(revalidate(window, "p1")).toEqual({ kind: "refused", reason: "message-withdrawn" });
    const older = revalidate(window, "p2");
    expect(older.kind).toBe("resolved");
    if (older.kind === "resolved") {
      expect(older.target.code).toBe("p2");
      expect(older.target.current).toBeFalse();
      expect(older.target.previous).toBeFalse();
    }

    // Deleting the newest row entirely must not make the older code the new current target.
    const newest = window.targets.find((target) => target.code === "p1")!;
    db().db.query("DELETE FROM thread WHERE id = ?").run(newest.rowId!);
    const afterDelete = revalidate(window, "p2");
    expect(afterDelete.kind).toBe("resolved");
    if (afterDelete.kind === "resolved") {
      expect(afterDelete.target.current).toBeFalse();
      expect(afterDelete.target.previous).toBeFalse();
    }
  });
});

describe("source identity and time", () => {
  test("a removed or edited source is refused; a card-only updatedAt change is not an edit", () => {
    const source = savedSource("Stable source title", {
      id: "source_stable",
      articleMetadata: { title: "Stable source title", accountName: null, accountAlias: null, author: null, description: null, publishedAt: null, coverImage: null, articleType: "post", copyright: null, source: "page", images: ["https://img.example/one.jpg"] },
    });
    addPost(source);
    const window = captured();

    db().putSavedSource({ ...source, updatedAt: NOW + 60_000, libraryCard: null });
    const stillCurrent = revalidate(window, "p1", options(), NOW + 1000);
    expect(stillCurrent.kind).toBe("resolved");

    db().putSavedSource({ ...source, updatedAt: NOW + 120_000, title: "Edited source title" });
    expect(revalidate(window, "p1", options(), NOW + 2000)).toEqual({ kind: "refused", reason: "source-changed" });

    const second = captured();
    db().deleteSavedSource(source.id);
    expect(revalidate(second, "p1", options(), NOW + 3000)).toEqual({ kind: "refused", reason: "source-missing" });
  });

  test("the authorization time is bounded and an expired window is refused", () => {
    addImageMessage([imageRef("img_one")]);
    const window = captured();
    expect(revalidate(window, "p1", options(), NOW + CONVERSATION_TARGET_WINDOW_TTL_MS).kind).toBe("resolved");
    expect(revalidate(window, "p1", options(), NOW + CONVERSATION_TARGET_WINDOW_TTL_MS + 1))
      .toEqual({ kind: "refused", reason: "authorization-expired" });
    expect(revalidate(window, "p1", options(), NOW - 1))
      .toEqual({ kind: "refused", reason: "authorization-expired" });
  });

  test("a grant revision and a memory epoch change both invalidate the window", () => {
    addImageMessage([imageRef("img_one")]);
    const window = captured();
    const current = db().task(root.id)!;
    db().patchTask(root.id, { meta: { ...current.meta, grantRev: "2" } });
    expect(revalidate(window, "p1")).toEqual({ kind: "refused", reason: "grant-changed" });

    const second = captured();
    setMemoryEpochSource(() => "another-epoch");
    expect(revalidate(second, "p1")).toEqual({ kind: "refused", reason: "memory-changed" });
  });

  test("task replacement and an unknown code are refusals, never a neighbouring target", () => {
    addImageMessage([imageRef("img_one")]);
    const window = captured();
    expect(revalidate(window, "p99")).toEqual({ kind: "refused", reason: "unknown-code" });
    expect(revalidate(window, "")).toEqual({ kind: "refused", reason: "unknown-code" });
    expect(revalidate(window, root.id)).toEqual({ kind: "refused", reason: "unknown-code" });

    const other = task("t_other_task");
    db().putTask(other);
    expect(revalidate(window, "p1", options({ taskId: other.id, context: undefined })))
      .toEqual({ kind: "refused", reason: "task-replaced" });

    const merged = db().task(root.id)!;
    db().patchTask(root.id, { meta: { ...merged.meta, mergedInto: "t_other_task" } });
    expect(revalidate(window, "p1")).toEqual({ kind: "refused", reason: "task-replaced" });
  });

  test("a new post after capture changes current/previous flags without renumbering a code", () => {
    addImageMessage([imageRef("img_one")]);
    const window = captured();
    expect(conversationTargetByCode(window, "p1")!.current).toBeTrue();

    addImageMessage([imageRef("img_two")]);
    const afterFirst = revalidate(window, "p1", options(), NOW + 1000);
    expect(afterFirst.kind).toBe("resolved");
    if (afterFirst.kind === "resolved") {
      expect(afterFirst.target.code).toBe("p1");
      expect(afterFirst.target.current).toBeFalse();
      expect(afterFirst.target.previous).toBeTrue();
      const updated = withRevalidatedConversationTarget(window, afterFirst.target);
      expect(conversationRequestTargets(updated).find((target) => target.code === "p1")!.current).toBeFalse();
    }

    addImageMessage([imageRef("img_three")]);
    const afterSecond = revalidate(window, "p1", options(), NOW + 2000);
    expect(afterSecond.kind).toBe("resolved");
    if (afterSecond.kind === "resolved") {
      expect(afterSecond.target.code).toBe("p1");
      expect(afterSecond.target.current).toBeFalse();
      expect(afterSecond.target.previous).toBeFalse();
    }
  });
});

describe("model-facing labels", () => {
  test("a source title drops URLs and attachment paths and no message body or host id is exposed", () => {
    const source = savedSource("Published title https://signed.example/a?token=secret /Users/someone/private/a.jpg", {
      id: "source_secret",
      articleMetadata: { title: "Published title", accountName: null, accountAlias: null, author: null, description: null, publishedAt: null, coverImage: null, articleType: "post", copyright: null, source: "page", images: ["https://signed.example/image.jpg?token=secret"] },
    });
    const row = addPost(source);
    addImageMessage([imageRef("img_secret")]);

    const window = captured();
    const candidates = conversationTargetCandidates(window);
    const serialized = JSON.stringify(candidates);
    expect(serialized).not.toContain("delivered preview body");
    expect(serialized).not.toContain("message body");
    expect(serialized).not.toContain("private goal");
    expect(serialized).not.toContain("signed.example");
    expect(serialized).not.toContain("token=secret");
    expect(serialized).not.toContain("/Users/");
    expect(serialized).not.toContain(root.id);
    expect(serialized).not.toContain(source.id);
    expect(serialized).not.toContain("rowId");
    expect(serialized).not.toContain("sourceId");
    expect(serialized).not.toContain("mediaOrdinals");
    expect(serialized).not.toContain("sourceVersion");
    expect(serialized).not.toContain("messageVersion");

    // The host-side view keeps the exact identity the media/confirmation layers need.
    const hostTargets = conversationRequestTargets(window);
    const forwarded = hostTargets.find((target) => target.sourceId === source.id)!;
    expect(forwarded.sourceId).toBe(source.id);
    expect(forwarded.taskId).toBe(root.id);
    expect(row.taskId).toBe(root.id);
  });

  test("the conversation is the default only when no post is current", () => {
    const empty = captured();
    expect(empty.currentCode).toBe("c1");
    expect(conversationTargetByCode(empty, "c1")!.current).toBeTrue();
    expect(empty.previousCode).toBeNull();

    addImageMessage([imageRef("img_one")]);
    const withImage = captured();
    expect(withImage.currentCode).toBe("p1");
    expect(conversationTargetByCode(withImage, "c1")!.current).toBeFalse();

    const resolved = revalidate(withImage, "c1", options(), NOW + 1000);
    expect(resolved.kind).toBe("resolved");
    if (resolved.kind === "resolved") expect(resolved.target.current).toBeFalse();
  });
});

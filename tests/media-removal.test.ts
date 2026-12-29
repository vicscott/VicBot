import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every runtime path in this file is synthetic and process-local. The home, memory and work
// directories are fresh temporary directories, the database is an in-memory Store, and no network
// or model provider is used.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const previousWork = process.env.VICBOT_WORK_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-media-removal-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-media-removal-memory-"));
const work = mkdtempSync(join(tmpdir(), "vicbot-media-removal-work-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;
process.env.VICBOT_WORK_DIR = work;

const { Store, db, useStore } = await import("../src/store");
const { createTask } = await import("../src/engine/create");
const { hostSay } = await import("../src/engine/host");
const { saveSource } = await import("../src/library");
const { setMemoryEpochSource } = await import("../src/answer/epoch");
const {
  LIBRARY_REMOVAL_TTL_MS,
  activateLibraryRemovalPreview,
  confirmLibraryRemoval,
  confirmLibraryRemovalByToken,
  declineLibraryRemoval,
  destroyLibraryRemovalPreview,
  isLibraryRemovalToken,
  prepareLibraryRemoval,
  resolveRemovalSourceForTask,
} = await import("../src/answer/library-removal");

type Actor = import("../src/engine/tasks").Actor;
type Task = import("../src/types").Task;
type SavedSource = import("../src/types").SavedSource;
type LibraryRemovalCandidate = import("../src/answer/library-removal").LibraryRemovalCandidate;
type LibraryRemovalOptions = import("../src/answer/library-removal").LibraryRemovalOptions;
type LibraryRemovalPreview = import("../src/answer/library-removal").LibraryRemovalPreview;

const actor: Actor = { device: "remove-owner", scope: "full" };
const parallel = "remove-test";

afterAll(() => {
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  if (previousWork === undefined) delete process.env.VICBOT_WORK_DIR;
  else process.env.VICBOT_WORK_DIR = previousWork;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  setMemoryEpochSource(() => "epoch-1");
});

afterEach(() => {
  setMemoryEpochSource(null);
});

function conversation(meta: Record<string, string> = {}): Task {
  return createTask({
    goal: "A conversation with one saved article",
    title: "Saved articles",
    route: "explore",
    effort: "quick",
    meta: { parallel, actorDevice: actor.device, ...meta },
  });
}

function save(owner: Task, title: string): SavedSource {
  const url = `https://mp.weixin.qq.com/s/${crypto.randomUUID()}`;
  return saveSource({ url, title, taskId: owner.id, origin: "manual" }, { device: actor.device }).item;
}

function bind(owner: Task, source: SavedSource): Task {
  return db().patchTask(owner.id, { meta: { ...db().task(owner.id)!.meta, articleSourceId: source.id } })!;
}

function article(title: string): { task: Task; source: SavedSource } {
  const owner = conversation();
  const source = save(owner, title);
  return { task: bind(owner, source), source };
}

function options(context: string, overrides: Partial<LibraryRemovalOptions> = {}): LibraryRemovalOptions {
  return { context, parallel, language: "en", ...overrides };
}

function candidate(task: Task, source: SavedSource, target = "S1"): LibraryRemovalCandidate {
  return { target, taskId: task.id, sourceId: source.id };
}

function preview(
  task: Task,
  source: SavedSource,
  overrides: Partial<LibraryRemovalOptions> = {},
  target?: string,
): LibraryRemovalPreview {
  const result = prepareLibraryRemoval(
    { action: "remove-source", ...(target === undefined ? {} : { target }) },
    options(task.id, { candidates: [candidate(task, source)], ...overrides }),
    actor,
  );
  expect(result.kind).toBe("preview");
  return result.kind === "preview" ? result.preview : (undefined as never);
}

function deliver(value: LibraryRemovalPreview): number {
  return hostSay(value.text, value.context, "say").id;
}

function activate(value: LibraryRemovalPreview, overrides: Partial<LibraryRemovalOptions> = {}): number {
  const row = deliver(value);
  expect(activateLibraryRemovalPreview(value, options(value.context, overrides), actor, row)).toBe(true);
  return row;
}

function removeLedgerCount(): number {
  return db().ledgerRows().filter((row) => row.action === "library.remove").length;
}

describe("safe cancel-favourite confirmation", () => {
  test("a preview is inert until its delivered row activates, then removes one source once", () => {
    const { task, source } = article("Single source");
    const value = preview(task, source);
    expect(db().savedSource(source.id)).not.toBeNull();

    // A preview that has not been delivered through the host has no confirmable state.
    const beforeActivation = confirmLibraryRemoval({ action: "confirm" }, options(task.id), actor);
    expect(beforeActivation.status).toBe("none");
    expect(beforeActivation.removed).toBe(false);
    expect(db().savedSource(source.id)).not.toBeNull();

    const beforeTasks = db().tasks().map((entry) => [entry.id, entry.status]);
    expect(isLibraryRemovalToken(value.token)).toBe(false);
    const row = activate(value);
    expect(isLibraryRemovalToken(value.token)).toBe(true);
    expect(db().threadRow(row)?.text).toContain(value.token);
    // Activation is one-shot: the same preview object cannot reopen a second confirmation window.
    expect(activateLibraryRemovalPreview(value, options(value.context), actor, row)).toBe(false);

    const result = confirmLibraryRemoval({ action: "confirm" }, options(task.id), actor);
    expect(result.status).toBe("removed");
    expect(result.removed).toBe(true);
    expect(db().savedSource(source.id)).toBeNull();
    expect(db().tasks().map((entry) => [entry.id, entry.status])).toEqual(beforeTasks);
    expect(removeLedgerCount()).toBe(1);

    const replay = confirmLibraryRemovalByToken(value.token, options(task.id), actor);
    expect(replay.removed).toBe(false);
    expect(replay.reason).toBe("replayed");
    expect(isLibraryRemovalToken(value.token)).toBe(false);
    expect(removeLedgerCount()).toBe(1);
  });

  test("the explicit code is one-shot and a decline only discards the proposal", () => {
    const { task, source } = article("Declined source");
    const first = preview(task, source);
    activate(first);
    const declined = declineLibraryRemoval({ action: "decline" }, options(task.id), actor);
    expect(declined.status).toBe("declined");
    expect(declined.removed).toBe(false);
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(confirmLibraryRemovalByToken(first.token, options(task.id), actor).reason).toBe("replayed");

    const second = preview(task, source);
    activate(second);
    const removed = confirmLibraryRemovalByToken(second.token, options(task.id), actor);
    expect(removed.status).toBe("removed");
    expect(removed.removed).toBe(true);
    expect(db().savedSource(source.id)).toBeNull();
    expect(confirmLibraryRemovalByToken(second.token, options(task.id), actor).reason).toBe("replayed");
    expect(removeLedgerCount()).toBe(1);
  });

  test("only a host-issued target handle can resolve a source", () => {
    const { task, source } = article("Opaque target");
    const directId = prepareLibraryRemoval({ action: "remove-source", target: source.id }, options(task.id), actor);
    expect(directId).toMatchObject({ kind: "clarify", reason: "target-unknown" });
    const directUrl = prepareLibraryRemoval({ action: "remove-source", target: source.url }, options(task.id), actor);
    expect(directUrl).toMatchObject({ kind: "clarify", reason: "target-unknown" });
    const unknown = prepareLibraryRemoval({ action: "remove-source", target: "S1" }, options(task.id), actor);
    expect(unknown).toMatchObject({ kind: "clarify", reason: "target-unknown" });
    const bulk = prepareLibraryRemoval({ action: "remove-source", all: true }, options(task.id), actor);
    expect(bulk).toMatchObject({ kind: "denied", reason: "invalid-request" });
    const ordinal = prepareLibraryRemoval({ action: "remove-source", ordinals: [1] }, options(task.id), actor);
    expect(ordinal).toMatchObject({ kind: "denied", reason: "invalid-request" });
    expect(db().savedSource(source.id)).not.toBeNull();

    const value = preview(task, source, {}, "S1");
    expect(value.target).toBe("S1");
    activate(value);
    const wrong = confirmLibraryRemoval({ action: "confirm", target: "S2" }, options(task.id), actor);
    expect(wrong).toMatchObject({ status: "denied", reason: "target-changed" });
    expect(db().savedSource(source.id)).not.toBeNull();
    const right = confirmLibraryRemoval({ action: "confirm", target: "S1" }, options(task.id), actor);
    expect(right.removed).toBe(true);
  });

  test("an omitted target defaults to the current conversation only when it owns one source", () => {
    const { task, source } = article("Current source");
    const value = preview(task, source, { candidates: [] });
    expect(value.target).toBe("current");
    activate(value);
    expect(confirmLibraryRemoval({ action: "confirm" }, options(task.id), actor).removed).toBe(true);
  });

  test("a host-resolved target task is enough when the request omitted a target", () => {
    const { task, source } = article("Host-resolved source");
    const prepared = prepareLibraryRemoval(
      { action: "remove-source" },
      { context: null, targetTaskId: task.id, parallel, language: "en" },
      actor,
    );
    expect(prepared.kind).toBe("preview");
    if (prepared.kind !== "preview") throw new Error("expected preview");
    expect(prepared.preview.context).toBe(task.id);
    activate(prepared.preview);
    expect(confirmLibraryRemoval({ action: "confirm" }, options(task.id), actor).removed).toBe(true);
    expect(db().savedSource(source.id)).toBeNull();
  });

  test("two owned sources are ambiguous without an exact host candidate", () => {
    const owner = conversation();
    const first = save(owner, "First source");
    const second = save(owner, "Second source");
    const withoutBinding = prepareLibraryRemoval(
      { action: "remove-source" },
      options(owner.id, { candidates: [{ target: "S1", taskId: owner.id }] }),
      actor,
    );
    expect(withoutBinding).toMatchObject({ kind: "clarify", reason: "target-ambiguous" });

    const duplicateHandle = prepareLibraryRemoval(
      { action: "remove-source", target: "S1" },
      options(owner.id, { candidates: [candidate(owner, first), candidate(owner, second)] }),
      actor,
    );
    expect(duplicateHandle).toMatchObject({ kind: "clarify", reason: "target-ambiguous" });

    const exact = prepareLibraryRemoval(
      { action: "remove-source", target: "S1" },
      options(owner.id, { candidates: [candidate(owner, first)] }),
      actor,
    );
    expect(exact.kind).toBe("preview");
    if (exact.kind !== "preview") throw new Error("expected preview");
    activate(exact.preview);
    expect(confirmLibraryRemoval({ action: "confirm" }, options(owner.id), actor).removed).toBe(true);
    expect(db().savedSource(first.id)).toBeNull();
    expect(db().savedSource(second.id)).not.toBeNull();
  });

  test("a candidate cannot reach a source or a target outside its conversation", () => {
    const first = article("First conversation");
    const secondTask = conversation();
    const secondSource = save(secondTask, "Second conversation");

    const wrongOwner = prepareLibraryRemoval(
      { action: "remove-source", target: "S1" },
      options(secondTask.id, { candidates: [candidate(secondTask, first.source)] }),
      actor,
    );
    expect(wrongOwner).toMatchObject({ kind: "denied", reason: "source-owner-mismatch" });

    const wrongConversation = prepareLibraryRemoval(
      { action: "remove-source", target: "S2" },
      options(first.task.id, { candidates: [candidate(secondTask, secondSource, "S2")] }),
      actor,
    );
    expect(wrongConversation).toMatchObject({ kind: "denied", reason: "not-allowed" });
    expect(db().savedSource(first.source.id)).not.toBeNull();
    expect(db().savedSource(secondSource.id)).not.toBeNull();
  });

  test("a host candidate may name another source in the same conversation, but never a personal row", () => {
    const owner = conversation();
    const bound = save(owner, "Bound article");
    const other = save(owner, "Second conversation source");
    bind(owner, bound);

    const second = prepareLibraryRemoval(
      { action: "remove-source", target: "S2" },
      options(owner.id, { candidates: [candidate(owner, other, "S2")] }),
      actor,
    );
    expect(second.kind).toBe("preview");
    if (second.kind !== "preview") throw new Error("expected preview");
    activate(second.preview);
    expect(confirmLibraryRemovalByToken(second.preview.token, options(owner.id), actor).removed).toBe(true);
    expect(db().savedSource(bound.id)).not.toBeNull();
    expect(db().savedSource(other.id)).toBeNull();

    const personal = saveSource(
      { url: `https://example.org/personal-${crypto.randomUUID()}`, title: "Personal row", origin: "manual" },
      { device: actor.device },
    ).item;
    const personalCandidate = prepareLibraryRemoval(
      { action: "remove-source", target: "S3" },
      options(owner.id, { candidates: [candidate(owner, personal, "S3")] }),
      actor,
    );
    expect(personalCandidate).toMatchObject({ kind: "denied", reason: "source-owner-mismatch" });
    expect(db().savedSource(personal.id)).not.toBeNull();
  });

  test("changed source, permission, memory epoch or conversation state cannot execute a stale confirmation", () => {
    const versioned = article("Versioned source");
    const versionPreview = preview(versioned.task, versioned.source);
    activate(versionPreview);
    db().putSavedSource({ ...db().savedSource(versioned.source.id)!, updatedAt: versioned.source.updatedAt + 1 });
    const changedVersion = confirmLibraryRemoval({ action: "confirm" }, options(versioned.task.id), actor);
    expect(changedVersion).toMatchObject({ status: "denied", reason: "source-version-changed" });
    expect(db().savedSource(versioned.source.id)).not.toBeNull();
    expect(confirmLibraryRemovalByToken(versionPreview.token, options(versioned.task.id), actor).reason).toBe("replayed");

    const permission = article("Permission source");
    const permissionPreview = preview(permission.task, permission.source);
    activate(permissionPreview);
    db().patchTask(permission.task.id, {
      meta: { ...db().task(permission.task.id)!.meta, grantRev: "9" },
    });
    expect(confirmLibraryRemoval({ action: "confirm" }, options(permission.task.id), actor)).toMatchObject({
      status: "denied",
      reason: "authorization-changed",
    });
    expect(db().savedSource(permission.source.id)).not.toBeNull();

    const epoch = article("Epoch source");
    const epochPreview = preview(epoch.task, epoch.source);
    activate(epochPreview);
    setMemoryEpochSource(() => "epoch-2");
    expect(confirmLibraryRemoval({ action: "confirm" }, options(epoch.task.id), actor)).toMatchObject({
      status: "denied",
      reason: "memory-changed",
    });
    expect(db().savedSource(epoch.source.id)).not.toBeNull();

    const closed = article("Closed conversation");
    const closedPreview = preview(closed.task, closed.source);
    activate(closedPreview);
    db().patchTask(closed.task.id, { status: "cancelled" });
    expect(confirmLibraryRemoval({ action: "confirm" }, options(closed.task.id), actor)).toMatchObject({
      status: "denied",
      reason: "not-allowed",
    });
    expect(db().savedSource(closed.source.id)).not.toBeNull();
  });

  test("a foreign device or a different parallel cannot consume or destroy the owner's confirmation", () => {
    const { task, source } = article("Bound source");
    const value = preview(task, source);
    activate(value);

    const foreign: Actor = { device: "another-device", scope: "full" };
    expect(confirmLibraryRemovalByToken(value.token, options(task.id), foreign)).toMatchObject({
      status: "denied",
      reason: "not-allowed",
    });
    expect(confirmLibraryRemoval({ action: "confirm" }, options(task.id), foreign).status).toBe("none");
    expect(confirmLibraryRemovalByToken(value.token, options(task.id, { parallel: "other-parallel" }), actor)).toMatchObject({
      status: "denied",
      reason: "not-allowed",
    });
    const otherConversation = conversation();
    expect(confirmLibraryRemoval({ action: "confirm" }, options(otherConversation.id), actor).status).toBe("none");
    expect(confirmLibraryRemovalByToken(value.token, options(otherConversation.id), actor)).toMatchObject({
      status: "denied",
      reason: "not-allowed",
    });
    expect(isLibraryRemovalToken(value.token)).toBe(true);
    expect(db().savedSource(source.id)).not.toBeNull();

    // The failed attempts did not consume the owner's lease.
    expect(confirmLibraryRemovalByToken(value.token, options(task.id), actor).removed).toBe(true);
  });

  test("expiry is enforced before any deletion", () => {
    const { task, source } = article("Expiring source");
    const at = 10_000;
    const value = preview(task, source, { now: at });
    const row = deliver(value);
    expect(activateLibraryRemovalPreview(value, options(value.context, { now: at }), actor, row)).toBe(true);
    const expired = confirmLibraryRemovalByToken(value.token, options(task.id, { now: at + LIBRARY_REMOVAL_TTL_MS + 1 }), actor);
    expect(expired).toMatchObject({ status: "denied", reason: "expired" });
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(confirmLibraryRemovalByToken(value.token, options(task.id, { now: at + LIBRARY_REMOVAL_TTL_MS + 1 }), actor).reason).toBe("replayed");

    const late = preview(task, source, { now: at });
    const lateRow = deliver(late);
    expect(activateLibraryRemovalPreview(late, options(late.context, { now: at + LIBRARY_REMOVAL_TTL_MS + 1 }), actor, lateRow)).toBe(false);
  });

  test("natural confirmation refuses a superseded preview while the explicit code still works", () => {
    const { task, source } = article("Superseded source");
    const value = preview(task, source);
    activate(value);
    hostSay("A later answer in the same conversation.", task.id, "report");

    const natural = confirmLibraryRemoval({ action: "confirm" }, options(task.id), actor);
    expect(natural).toMatchObject({ status: "denied", reason: "superseded" });
    expect(db().savedSource(source.id)).not.toBeNull();

    const explicit = confirmLibraryRemovalByToken(value.token, options(task.id), actor);
    expect(explicit.removed).toBe(true);
    expect(db().savedSource(source.id)).toBeNull();
  });

  test("a preview that was not delivered in this exact conversation cannot be activated", () => {
    const { task, source } = article("Undelivered source");
    const value = preview(task, source);
    expect(activateLibraryRemovalPreview(value, options(value.context), actor, 999_999)).toBe(false);
    const other = conversation();
    const wrongRow = hostSay(value.text, other.id, "say");
    expect(activateLibraryRemovalPreview(value, options(value.context), actor, wrongRow.id)).toBe(false);
    expect(confirmLibraryRemoval({ action: "confirm" }, options(task.id), actor).status).toBe("none");
    expect(db().savedSource(source.id)).not.toBeNull();

    const destroyed = preview(task, source);
    const row = deliver(destroyed);
    expect(destroyLibraryRemovalPreview(destroyed)).toBe(true);
    expect(activateLibraryRemovalPreview(destroyed, options(destroyed.context), actor, row)).toBe(false);
    expect(confirmLibraryRemoval({ action: "confirm" }, options(task.id), actor).status).toBe("none");
  });

  test("an active reading task blocks removal and a later reading start invalidates the preview", () => {
    const reading = createTask({
      goal: "Read this saved article",
      title: "Reading",
      route: "explore",
      effort: "quick",
      meta: { parallel, actorDevice: actor.device, articleReading: "1" },
    });
    const source = save(reading, "Reading source");
    db().patchTask(reading.id, {
      meta: { ...db().task(reading.id)!.meta, articleSourceId: source.id, readingSourceId: source.id },
    });

    const blocked = prepareLibraryRemoval(
      { action: "remove-source" },
      options(reading.id, { candidates: [candidate(reading, source)] }),
      actor,
    );
    expect(blocked).toMatchObject({ kind: "denied", reason: "reading-in-progress" });
    expect(db().savedSource(source.id)).not.toBeNull();

    db().patchTask(reading.id, { status: "done" });
    const value = preview(reading, source);
    activate(value);
    db().patchTask(reading.id, { status: "working" });
    expect(confirmLibraryRemoval({ action: "confirm" }, options(reading.id), actor)).toMatchObject({
      status: "denied",
      reason: "reading-in-progress",
    });
    expect(db().savedSource(source.id)).not.toBeNull();
  });

  test("a customer-service conversation is bound to its sending device and session", () => {
    const wechatActor: Actor = { device: "wecom-kf:customer-1", scope: "standard" };
    const wechatParallel = "kf-thread-1";
    const owner = createTask({
      goal: "Customer-service conversation",
      title: "Customer service",
      route: "explore",
      effort: "quick",
      meta: { parallel: wechatParallel, actorDevice: wechatActor.device },
    });
    const source = save(owner, "Customer article");
    const value = prepareLibraryRemoval(
      { action: "remove-source" },
      options(owner.id, { parallel: wechatParallel, language: "zh", candidates: [candidate(owner, source)] }),
      wechatActor,
    );
    expect(value.kind).toBe("preview");
    if (value.kind !== "preview") throw new Error("expected preview");
    expect(value.preview.text).toContain("/confirm ");

    const other: Actor = { device: "wecom-kf:customer-2", scope: "standard" };
    const otherPending = confirmLibraryRemoval(
      { action: "confirm" },
      options(owner.id, { parallel: wechatParallel, language: "zh" }),
      other,
    );
    expect(otherPending.status).toBe("none");

    const row = deliver(value.preview);
    expect(activateLibraryRemovalPreview(value.preview, options(owner.id, { parallel: wechatParallel, language: "zh" }), wechatActor, row)).toBe(true);
    expect(confirmLibraryRemovalByToken(value.preview.token, options(owner.id, { parallel: wechatParallel, language: "zh" }), other)).toMatchObject({
      status: "denied",
      reason: "not-allowed",
    });
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(confirmLibraryRemoval({ action: "confirm" }, options(owner.id, { parallel: wechatParallel, language: "zh" }), wechatActor).removed).toBe(true);

    const homeReach = prepareLibraryRemoval(
      { action: "remove-source" },
      options("", { parallel: wechatParallel, targetTaskId: owner.id, candidates: [candidate(owner, source)] }),
      wechatActor,
    );
    expect(homeReach).toMatchObject({ kind: "denied", reason: "not-allowed" });
  });

  test("simultaneous confirmations remove once and leave tasks, chats and other sources untouched", async () => {
    const { task, source } = article("Concurrent source");
    const other = save(task, "Untouched source");
    const value = preview(task, source, { candidates: [candidate(task, source)] });
    activate(value);
    const beforeTasks = db().tasks().map((entry) => [entry.id, entry.status]);
    const beforeThread = db().threadFor([task.id], 50).length;

    const results = await Promise.all([
      Promise.resolve(confirmLibraryRemovalByToken(value.token, options(task.id), actor)),
      Promise.resolve(confirmLibraryRemovalByToken(value.token, options(task.id), actor)),
    ]);
    expect(results.filter((result) => result.removed)).toHaveLength(1);
    expect(results.filter((result) => result.reason === "replayed")).toHaveLength(1);
    expect(db().savedSource(source.id)).toBeNull();
    expect(db().savedSource(other.id)).not.toBeNull();
    expect(db().tasks().map((entry) => [entry.id, entry.status])).toEqual(beforeTasks);
    expect(db().threadFor([task.id], 50).length).toBe(beforeThread);
    expect(removeLedgerCount()).toBe(1);
  });

  test("the target-task resolver reports one source, ambiguity and a missing target without writing", () => {
    const single = article("Resolvable source");
    expect(resolveRemovalSourceForTask(single.task.id)).toMatchObject({
      ok: true,
      source: { id: single.source.id },
      version: String(single.source.updatedAt || single.source.createdAt),
    });
    const multiple = conversation();
    const first = save(multiple, "One");
    const second = save(multiple, "Two");
    expect(resolveRemovalSourceForTask(multiple.id)).toEqual({ ok: false, reason: "target-ambiguous" });
    expect(resolveRemovalSourceForTask("missing-task")).toEqual({ ok: false, reason: "target-missing" });
    expect(db().savedSource(first.id)).not.toBeNull();
    expect(db().savedSource(second.id)).not.toBeNull();
  });
});

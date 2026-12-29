import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every runtime path in this file is synthetic and process-local. The home, memory and work
// directories are fresh temporary directories, the database is an in-memory Store, and no network
// or model provider is used. The clock and memory epoch are scripted.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const previousWork = process.env.VICBOT_WORK_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-media-removal-delivery-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-media-removal-delivery-memory-"));
const work = mkdtempSync(join(tmpdir(), "vicbot-media-removal-delivery-work-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;
process.env.VICBOT_WORK_DIR = work;

const { Store, db, useStore } = await import("../src/store");
const { createTask } = await import("../src/engine/create");
const { hostSay } = await import("../src/engine/host");
const { saveSource } = await import("../src/library");
const { setMemoryEpochSource } = await import("../src/answer/epoch");
const {
  CONVERSATION_TARGET_WINDOW_TTL_MS,
  captureConversationTargets,
} = await import("../src/answer/conversation-targets");
const {
  LIBRARY_REMOVAL_TTL_MS,
  confirmLibraryRemovalByToken,
  isLibraryRemovalToken,
} = await import("../src/answer/library-removal");
const {
  activateDeliveredRemoval,
  commitRemovalPlan,
  commitRemovalToken,
  destroyRemovalDelivery,
  prepareRemovalPlan,
} = await import("../src/answer/removal-delivery");

type Actor = import("../src/engine/tasks").Actor;
type ConversationRequest = import("../src/semantics/types").ConversationRequest;
type ConversationTargetWindow = import("../src/answer/conversation-targets").ConversationTargetWindow;
type RemovalDeliveryOptions = import("../src/answer/removal-delivery").RemovalDeliveryOptions;
type SavedSource = import("../src/types").SavedSource;
type SemanticPlan = import("../src/semantics/intake").SemanticPlan;
type SemanticUnderstanding = import("../src/semantics/types").SemanticUnderstanding;
type Task = import("../src/types").Task;
type ThreadRow = import("../src/types").ThreadRow;

const owner: Actor = { device: "removal-delivery-owner", scope: "full" };
const parallel = "removal-delivery";
const NOW = 1_700_000_000_000;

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
    meta: { parallel, actorDevice: owner.device, ...meta },
  });
}

function article(title: string): { task: Task; source: SavedSource; post: ThreadRow } {
  const task = conversation();
  const source = saveSource({
    url: `https://mp.weixin.qq.com/s/${crypto.randomUUID()}`,
    title,
    taskId: task.id,
    origin: "manual",
  }, { device: owner.device }).item;
  // A delivered host post with an article binding is the only thing the projection may offer.
  const post = hostSay("Delivered article preview", task.id, "say", source.id);
  return { task, source, post };
}

function options(task: Task, overrides: Partial<RemovalDeliveryOptions> = {}): RemovalDeliveryOptions {
  return { context: task.id, parallel, language: "en", now: NOW, ...overrides };
}

function captured(task: Task, actor: Actor = owner, now = NOW): ConversationTargetWindow {
  const result = captureConversationTargets({ context: task.id, parallel }, actor, { now: () => now });
  if (result.kind !== "captured") throw new Error(`capture refused: ${result.reason}`);
  return result.window;
}

function removalRequest(overrides: Partial<ConversationRequest> = {}): ConversationRequest {
  return { action: "remove-source", target: null, ...overrides };
}

function understanding(
  request: ConversationRequest | null,
  overrides: Partial<SemanticUnderstanding> = {},
): SemanticUnderstanding {
  const intents = request?.action === "confirm"
    ? [{ kind: "confirmation" as const, confidence: 0.9 }]
    : request?.action === "decline"
      ? [{ kind: "cancellation" as const, confidence: 0.9 }]
      : [{ kind: "request" as const, confidence: 0.9 }];
  return {
    language: "en",
    intents,
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "act on one saved source",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    conversationRequest: request,
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    ...overrides,
  };
}

function semanticPlan(
  task: Task | null,
  request: ConversationRequest | null,
  overrides: Partial<SemanticPlan> = {},
): SemanticPlan {
  return {
    ownerTaskId: task?.id ?? "owner",
    text: "cancel the saved source",
    action: "followup",
    targetTaskId: null,
    answerTaskId: task?.id ?? null,
    capabilityIds: [],
    language: "en",
    clarification: null,
    reason: "scripted removal delivery test",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    understanding: understanding(request),
    ...overrides,
  };
}

function prepare(
  task: Task,
  window: ConversationTargetWindow,
  request: ConversationRequest,
  overrides: Partial<RemovalDeliveryOptions> = {},
  actor: Actor = owner,
): SemanticPlan {
  return prepareRemovalPlan({
    plan: semanticPlan(task, request),
    window,
    actor,
    opts: options(task, overrides),
  });
}

function deliver(plan: SemanticPlan, task: Task): ThreadRow {
  expect(typeof plan.answerReply).toBe("string");
  return hostSay(plan.answerReply ?? "", task.id, "say");
}

function activate(
  plan: SemanticPlan,
  task: Task,
  row: ThreadRow | number,
  overrides: Partial<RemovalDeliveryOptions> = {},
  actor: Actor = owner,
): boolean {
  return activateDeliveredRemoval(plan, row, options(task, overrides), actor);
}

function confirm(
  task: Task,
  request: Partial<ConversationRequest> = {},
  optionsOverrides: Partial<RemovalDeliveryOptions> = {},
  actor: Actor = owner,
): SemanticPlan {
  return commitRemovalPlan(
    semanticPlan(task, { action: "confirm", ...request }),
    options(task, optionsOverrides),
    actor,
  );
}

function decline(
  task: Task,
  request: Partial<ConversationRequest> = {},
  actor: Actor = owner,
): SemanticPlan {
  return commitRemovalPlan(semanticPlan(task, { action: "decline", ...request }), options(task), actor);
}

function tokenOf(text: string): string {
  const match = /\/confirm\s+([a-f0-9]{32})\b/i.exec(text);
  if (!match?.[1]) throw new Error(`expected a removal token in: ${text}`);
  return match[1].toLowerCase();
}

function removeLedgerCount(): number {
  return db().ledgerRows().filter((row) => row.action === "library.remove").length;
}

function taskState(): [string, string][] {
  return db().tasks().map((task) => [task.id, task.status]);
}

describe("removal delivery over the generic constrained submission flow", () => {
  test("planning is inert, delivery activates the lease, and natural confirmation removes one source once", () => {
    const { task, source } = article("Single source");
    const window = captured(task);
    const beforeTasks = taskState();
    const beforeThread = db().threadFor([task.id], 50).length;

    const plan = prepare(task, window, removalRequest());
    expect(plan.action).toBe("answer");
    expect(plan.targetTaskId).toBeNull();
    expect(plan.answerTaskId).toBe(task.id);
    expect(plan.answerReply).toContain("Pending confirmation");
    const token = tokenOf(plan.answerReply ?? "");
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(isLibraryRemovalToken(token)).toBeFalse();
    expect(removeLedgerCount()).toBe(0);
    // Planning writes no task, message or ledger row and does not activate the preview.
    expect(taskState()).toEqual(beforeTasks);
    expect(db().threadFor([task.id], 50).length).toBe(beforeThread);

    const row = deliver(plan, task);
    // The prepared state already carries the conversation and lane; omitting them from the
    // activation options must use that binding rather than widening it.
    expect(activateDeliveredRemoval(plan, row, { language: "en", now: NOW }, owner)).toBeTrue();
    expect(isLibraryRemovalToken(token)).toBeTrue();

    const removed = confirm(task);
    expect(removed.action).toBe("answer");
    expect(removed.answerReply).toContain("Removed");
    expect(db().savedSource(source.id)).toBeNull();
    expect(taskState()).toEqual(beforeTasks);
    expect(db().threadFor([task.id], 50).length).toBe(beforeThread + 1);
    expect(removeLedgerCount()).toBe(1);

    const repeated = confirm(task);
    expect(repeated.action).toBe("answer");
    expect(repeated.answerReply?.toLowerCase()).toContain("no pending");
    expect(removeLedgerCount()).toBe(1);
  });

  test("a later message blocks natural confirmation while the explicit token still removes", () => {
    const { task, source } = article("Superseded source");
    const plan = prepare(task, captured(task), removalRequest());
    const token = tokenOf(plan.answerReply ?? "");
    activate(plan, task, deliver(plan, task));
    hostSay("A later answer in the same conversation.", task.id, "report");

    const natural = confirm(task);
    expect(natural.action).toBe("answer");
    expect(natural.answerReply?.toLowerCase()).toContain("replaced");
    expect(db().savedSource(source.id)).not.toBeNull();

    const explicit = commitRemovalToken(token, options(task), owner);
    expect(explicit.action).toBe("answer");
    expect(explicit.answerReply).toContain("Removed");
    expect(db().savedSource(source.id)).toBeNull();
    expect(explicit.targetTaskId).toBeNull();
    expect(explicit.capabilityIds).toEqual([]);
    expect(removeLedgerCount()).toBe(1);
  });

  test("a foreign device, another lane and another conversation cannot consume the owner's lease", () => {
    const { task, source } = article("Owner-bound source");
    const other = conversation();
    const plan = prepare(task, captured(task), removalRequest());
    const token = tokenOf(plan.answerReply ?? "");
    const row = deliver(plan, task);

    const foreign: Actor = { device: "another-device", scope: "full" };
    expect(activate(plan, task, row, {}, foreign)).toBeFalse();
    expect(isLibraryRemovalToken(token)).toBeFalse();
    expect(activate(plan, task, row)).toBeTrue();

    expect(confirm(task, {}, {}, foreign).answerReply?.toLowerCase()).toContain("no pending");
    expect(confirm(task, {}, { parallel: "another-lane" }).answerReply?.toLowerCase()).toContain("no pending");
    expect(confirm(other).answerReply?.toLowerCase()).toContain("no pending");
    expect(db().savedSource(source.id)).not.toBeNull();

    const foreignToken = commitRemovalToken(token, options(task), foreign);
    expect(foreignToken.answerReply).toContain("cannot remove");
    expect(commitRemovalToken(token, options(task, { parallel: "another-lane" }), owner).answerReply).toContain("cannot remove");
    expect(confirm(other).answerReply?.toLowerCase()).toContain("no pending");
    expect(db().savedSource(source.id)).not.toBeNull();

    // None of the refusals burned the owner's lease.
    expect(isLibraryRemovalToken(token)).toBeTrue();
    expect(confirm(task).answerReply).toContain("Removed");
    expect(db().savedSource(source.id)).toBeNull();
  });

  test("a source changed after preparation fails activation and destroys the proposal", () => {
    const { task, source } = article("Changed before delivery");
    const plan = prepare(task, captured(task), removalRequest());
    const token = tokenOf(plan.answerReply ?? "");
    db().putSavedSource({ ...db().savedSource(source.id)!, updatedAt: source.updatedAt + 1 });

    const row = deliver(plan, task);
    expect(activate(plan, task, row)).toBeFalse();
    expect(isLibraryRemovalToken(token)).toBeFalse();
    expect(confirm(task).answerReply?.toLowerCase()).toContain("no pending");
    expect(db().savedSource(source.id)).not.toBeNull();
    // The failed proposal is gone; a later activation attempt cannot revive it.
    expect(activate(plan, task, row)).toBeFalse();
    expect(destroyRemovalDelivery(plan)).toBeFalse();
  });

  test("changed source, permission and memory revisions invalidate a registered lease before execution", () => {
    const versioned = article("Versioned source");
    const versionPlan = prepare(versioned.task, captured(versioned.task), removalRequest());
    activate(versionPlan, versioned.task, deliver(versionPlan, versioned.task));
    db().putSavedSource({ ...db().savedSource(versioned.source.id)!, updatedAt: versioned.source.updatedAt + 1 });
    const versionResult = confirm(versioned.task);
    expect(versionResult.answerReply?.toLowerCase()).toContain("changed after the preview");
    expect(db().savedSource(versioned.source.id)).not.toBeNull();

    const permission = article("Permission source");
    const permissionPlan = prepare(permission.task, captured(permission.task), removalRequest());
    activate(permissionPlan, permission.task, deliver(permissionPlan, permission.task));
    db().patchTask(permission.task.id, {
      meta: { ...db().task(permission.task.id)!.meta, grantRev: "9" },
    });
    expect(confirm(permission.task).answerReply).toContain("Permissions changed");
    expect(db().savedSource(permission.source.id)).not.toBeNull();

    const epoch = article("Memory epoch source");
    const epochPlan = prepare(epoch.task, captured(epoch.task), removalRequest());
    activate(epochPlan, epoch.task, deliver(epochPlan, epoch.task));
    setMemoryEpochSource(() => "epoch-2");
    expect(confirm(epoch.task).answerReply).toContain("Library revision changed");
    expect(db().savedSource(epoch.source.id)).not.toBeNull();
  });

  test("expired windows and expired leases remove nothing", () => {
    const { task, source } = article("Expiring source");
    const window = captured(task, owner, NOW);
    const late = prepare(task, window, removalRequest(), { now: NOW + CONVERSATION_TARGET_WINDOW_TTL_MS + 1 });
    expect(late.answerReply).toContain("expired");
    expect(late.answerReply).not.toContain("/confirm");
    expect(db().savedSource(source.id)).not.toBeNull();

    const fresh = prepare(task, captured(task, owner, NOW), removalRequest());
    const token = tokenOf(fresh.answerReply ?? "");
    const row = deliver(fresh, task);
    expect(activate(fresh, task, row, { now: NOW })).toBeTrue();
    const expired = confirm(task, {}, { now: NOW + LIBRARY_REMOVAL_TTL_MS + 1 });
    expect(expired.answerReply).toContain("expired");
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(confirmLibraryRemovalByToken(token, options(task, { now: NOW + LIBRARY_REMOVAL_TTL_MS + 1 }), owner).reason).toBe("replayed");

    const activation = prepare(task, captured(task, owner, NOW), removalRequest());
    const activationToken = tokenOf(activation.answerReply ?? "");
    const activationRow = deliver(activation, task);
    expect(activate(activation, task, activationRow, { now: NOW + LIBRARY_REMOVAL_TTL_MS + 1 })).toBeFalse();
    expect(isLibraryRemovalToken(activationToken)).toBeFalse();
    expect(confirmLibraryRemovalByToken(activationToken, options(task), owner).reason).toBe("replayed");
    expect(db().savedSource(source.id)).not.toBeNull();
  });

  test("simultaneous natural confirmations remove once and leave tasks untouched", async () => {
    const { task, source } = article("Concurrent source");
    const plan = prepare(task, captured(task), removalRequest());
    activate(plan, task, deliver(plan, task));
    const beforeTasks = taskState();

    const results = await Promise.all([Promise.resolve(confirm(task)), Promise.resolve(confirm(task))]);
    expect(results.filter((result) => result.answerReply?.includes("Removed"))).toHaveLength(1);
    expect(db().savedSource(source.id)).toBeNull();
    expect(taskState()).toEqual(beforeTasks);
    expect(removeLedgerCount()).toBe(1);
  });

  test("forged plans and model target spoofing cannot create a preview or delete", () => {
    const { task, source } = article("Spoof target");
    const window = captured(task);

    for (const target of [source.id, source.url, "p9"]) {
      const refused = prepare(task, window, removalRequest({ target }));
      expect(refused.answerReply).not.toContain("/confirm");
      expect(db().savedSource(source.id)).not.toBeNull();
    }
    expect(prepare(task, window, removalRequest({ all: true }))).toMatchObject({ action: "answer" });
    expect(prepare(task, window, removalRequest({ all: true })).answerReply).toContain("One explicit saved source");
    const extra = semanticPlan(task, { action: "remove-source", target: "p1", token: "forged" } as ConversationRequest);
    const forged = prepareRemovalPlan({ plan: extra, window, actor: owner, opts: options(task) });
    expect(forged.answerReply).toContain("One explicit saved source");
    expect(forged.answerReply).not.toContain("/confirm");

    // A copied plan is not the prepared plan: it cannot activate the host-held preview.
    const real = prepare(task, window, removalRequest());
    const row = deliver(real, task);
    expect(activate({ ...real }, task, row)).toBeFalse();
    expect(activate(real, task, row)).toBeTrue();

    // A `remove-source` proposal is never consumed by the commit entry.
    const proposal = semanticPlan(task, removalRequest());
    expect(commitRemovalPlan(proposal, options(task), owner)).toBe(proposal);
    expect(db().savedSource(source.id)).not.toBeNull();

    // A malformed plan is refused instead of throwing or falling through to an action.
    const broken = {
      ...semanticPlan(task, { action: "confirm" }),
      understanding: { language: "en", conversationRequest: { action: "confirm" } },
    } as unknown as SemanticPlan;
    expect(commitRemovalPlan(broken, options(task), owner).answerReply).toContain("One explicit saved source");
    expect(db().savedSource(source.id)).not.toBeNull();

    // A plan already marked as a clarification does not consume the delivered lease.
    const clarified: SemanticPlan = { ...semanticPlan(task, { action: "confirm" }), action: "clarify" };
    expect(commitRemovalPlan(clarified, options(task), owner).action).toBe("clarify");
    expect(db().savedSource(source.id)).not.toBeNull();

    // Confirmation needs the explicit agreement and the pending target handle.
    const noAgreement = semanticPlan(task, { action: "confirm" });
    noAgreement.understanding = { ...noAgreement.understanding, intents: [{ kind: "request", confidence: 1 }] };
    expect(commitRemovalPlan(noAgreement, options(task), owner).answerReply).toContain("One explicit saved source");
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(confirm(task, { target: source.id }).answerReply).toContain("target changed");
    expect(db().savedSource(source.id)).not.toBeNull();

    expect(confirm(task).answerReply).toContain("Removed");
    expect(db().savedSource(source.id)).toBeNull();
  });

  test("the projected window is reauthorized for actor, source version, task and time", () => {
    const { task, source } = article("Window source");
    const window = captured(task);

    const foreign = prepareRemovalPlan({
      plan: semanticPlan(task, removalRequest()),
      window,
      actor: { device: "another-device", scope: "full" },
      opts: options(task),
    });
    expect(foreign.answerReply).toContain("Permissions changed");
    expect(foreign.answerReply).not.toContain("/confirm");

    db().putSavedSource({ ...db().savedSource(source.id)!, title: "Changed after projection" });
    const changed = prepare(task, window, removalRequest());
    expect(changed.answerReply).toContain("target changed");
    expect(changed.answerReply).not.toContain("/confirm");

    const other = article("Other window source");
    const otherWindow = captured(other.task);
    const moved = prepare(task, otherWindow, removalRequest());
    expect(moved.answerReply).toContain("Permissions changed");
    expect(moved.answerReply).not.toContain("/confirm");
  });

  test("a natural confirmation rechecks a host-supplied window", () => {
    const first = article("Fresh window source");
    const firstPlan = prepare(first.task, captured(first.task), removalRequest());
    activate(firstPlan, first.task, deliver(firstPlan, first.task));
    const removed = commitRemovalPlan(
      semanticPlan(first.task, { action: "confirm" }),
      options(first.task, { window: captured(first.task), parallel: undefined }),
      owner,
    );
    expect(removed.answerReply).toContain("Removed");
    expect(db().savedSource(first.source.id)).toBeNull();

    const second = article("Foreign window source");
    const secondPlan = prepare(second.task, captured(second.task), removalRequest());
    activate(secondPlan, second.task, deliver(secondPlan, second.task));
    const foreignWindow = captured(article("Another conversation").task);
    const blocked = commitRemovalPlan(
      semanticPlan(second.task, { action: "confirm" }),
      options(second.task, { window: foreignWindow }),
      owner,
    );
    expect(blocked.answerReply).toContain("Permissions changed");
    expect(db().savedSource(second.source.id)).not.toBeNull();
    expect(confirm(second.task).answerReply).toContain("Removed");
  });

  test("a conflicting registered delivery blocks natural confirmation while the token path still works", () => {
    const { task, source } = article("Conflicting source");
    const plan = prepare(task, captured(task), removalRequest());
    const token = tokenOf(plan.answerReply ?? "");
    const row = deliver(plan, task);
    expect(activate(plan, task, row)).toBeTrue();

    // Simulate a second host-held delivery for the same conversation and source. A real bridge
    // cannot create this through the public API, but the guard must not guess which one was meant.
    db().db.query(
      `INSERT INTO library_removal_preview
        (token, session, at, expires_at, device, scope, parallel, context, permission, memory_epoch, target,
         task_id, source_id, source_version, row_id, row_text, binding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "c".repeat(32),
      "conflict-session",
      NOW,
      NOW + LIBRARY_REMOVAL_TTL_MS,
      owner.device,
      owner.scope,
      parallel,
      task.id,
      "conflict-permission",
      "epoch-1",
      "p1",
      task.id,
      source.id,
      String(source.updatedAt || source.createdAt),
      row.id,
      `${plan.answerReply ?? ""}\n${token}`,
      "conflict-binding",
    );

    const natural = confirm(task);
    expect(natural.answerReply).toContain("target changed");
    expect(db().savedSource(source.id)).not.toBeNull();

    const explicit = commitRemovalToken(token, options(task), owner);
    expect(explicit.answerReply).toContain("Removed");
    expect(db().savedSource(source.id)).toBeNull();
  });

  test("decline discards only the proposal and never changes the Library", () => {
    const { task, source } = article("Declined source");
    const plan = prepare(task, captured(task), removalRequest());
    const token = tokenOf(plan.answerReply ?? "");
    activate(plan, task, deliver(plan, task));

    const result = decline(task);
    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("still in the Library");
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(isLibraryRemovalToken(token)).toBeFalse();
    expect(confirm(task).answerReply?.toLowerCase()).toContain("no pending");
    expect(confirmLibraryRemovalByToken(token, options(task), owner).reason).toBe("replayed");
    expect(removeLedgerCount()).toBe(0);
  });

  test("a preview delivered elsewhere cannot activate, and explicit destruction leaves no lease", () => {
    const { task, source } = article("Undelivered source");
    const other = conversation();
    const plan = prepare(task, captured(task), removalRequest());
    const token = tokenOf(plan.answerReply ?? "");
    const wrongRow = hostSay(plan.answerReply ?? "", other.id, "say");
    expect(activate(plan, task, wrongRow)).toBeFalse();
    expect(isLibraryRemovalToken(token)).toBeFalse();
    expect(confirm(task).answerReply?.toLowerCase()).toContain("no pending");
    expect(db().savedSource(source.id)).not.toBeNull();

    const second = prepare(task, captured(task), removalRequest());
    expect(destroyRemovalDelivery(second)).toBeTrue();
    const secondRow = deliver(second, task);
    expect(activate(second, task, secondRow)).toBeFalse();
    expect(isLibraryRemovalToken(tokenOf(second.answerReply ?? ""))).toBeFalse();
    expect(db().savedSource(source.id)).not.toBeNull();
    expect(destroyRemovalDelivery({ ...second })).toBeFalse();
  });
});

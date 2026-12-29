import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForContext, type Grant } from "../src/context/scope";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { rememberSnapshot } from "../src/answer/store";
import { conversationContext, conversationInput } from "../src/answer/conversation-context";
import {
  conversationProjection,
  readConversationState,
  recordAnswerDelivery,
  resolveConversationReference,
  type AnswerDeliveryObservation,
  type ConversationStateInput,
} from "../src/answer/conversation-state";
import type { PersonalQuery } from "../src/answer/personal-query";
import { intakeMessage } from "../src/engine/intake";
import type { Actor } from "../src/engine/tasks";
import { saveSource } from "../src/library";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type {
  SemanticProvider,
  SemanticProviderCall,
  SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { AnswerSnapshot, SnapshotItem } from "../src/answer/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * The acceptance feedback around repeated list and detail answers.
 *
 * The scenarios are synthetic: one isolated store, scripted semantic decisions and synthetic
 * snapshots. They pin the systemic properties rather than a phrasing — two views over one snapshot
 * keep two slots and each repeated kind updates its own slot, a presentation-only follow-up keeps
 * the delivered list, a correction stays a read-only answer, and an expired slot keeps its number.
 */

const T0 = 1_700_000_000_000;
const EPOCH = "feedback-views-epoch";
const ACTOR: Actor = { device: "feedback-views", scope: "full" };
const PARALLEL = "feedback-views";

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-feedback-views-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  setMemoryEpochSource(() => EPOCH);
  ensureMemory();
});

afterEach(() => {
  setMemoryEpochSource(null);
  setSemanticServiceForTest(null);
  rmSync(home, { recursive: true, force: true });
});

function grantFor(device = "desktop"): Grant {
  return { ...grantForContext(null, "full"), device };
}

function windowFor(overrides: Partial<ConversationStateInput> = {}): ConversationStateInput {
  return { grant: grantFor(), memoryEpoch: EPOCH, channel: "chat", now: T0 + 60_000, ...overrides };
}

function item(index: number, title: string): SnapshotItem {
  return {
    order: index,
    key: `doi:10.5555/feedback/${index}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "doi", value: `10.5555/feedback/${index}`, verified: true },
    relevance: "direct",
    state: "current",
    activities: [],
    scope: "",
    version: "1",
    objectKind: "research",
  };
}

let snapshots = 0;

function makeSnapshot(titles: string[], options: { ttlMs?: number; now?: number } = {}): AnswerSnapshot {
  snapshots += 1;
  const items = titles.map((title, index) => item(index, title));
  return rememberSnapshot({
    intent: "library-list",
    language: "en",
    filter: "",
    ordering: "saved",
    grant: grantFor(),
    memoryEpoch: EPOCH,
    total: items.length,
    matched: items.length,
    unit: "item",
    items,
    sourceStatus: [],
    now: options.now ?? T0 + snapshots * 1_000,
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
  });
}

function deliver(snapshot: AnswerSnapshot, overrides: Partial<AnswerDeliveryObservation> = {}, input = windowFor()) {
  return recordAnswerDelivery(input, { snapshotId: snapshot.id, kind: "library", language: "en", ...overrides });
}

describe("conversation slots under repeated list and detail answers", () => {
  test("repeat details of one list update one slot and leave the earlier list addressable", () => {
    const first = makeSnapshot(["列表甲一", "列表甲二", "列表甲三"]);
    const second = makeSnapshot(["列表乙一", "列表乙二"]);
    const input = windowFor();
    deliver(first, {}, input);

    for (const position of [2, 3, 1]) {
      deliver(first, { kind: "source-lookup", positions: [position] }, input);
    }

    // Three openings of the same list are one detail slot, not three. The list itself stays at
    // the next offset, so a detail cannot push it out of the bounded stack.
    const afterDetails = readConversationState(input).state;
    expect(afterDetails.topics.map((topic) => topic.kind)).toEqual(["source-lookup", "library"]);
    expect(afterDetails.topics[1]?.positions).toEqual([1, 2, 3]);

    // "It" is the last opened item, while an ordinal still names the list's own position.
    const focus = resolveConversationReference(input, { kind: "focus" });
    expect(focus.ok).toBe(true);
    expect(focus.items.map((entry) => entry.position)).toEqual([1]);
    const ordinal = resolveConversationReference(input, { kind: "ordinal", ordinal: 2 });
    expect(ordinal.ok).toBe(true);
    expect(ordinal.snapshotId).toBe(first.id);
    expect(ordinal.items[0]?.title).toBe("列表甲二");

    // Moving to a newer list does not evict the earlier list: the detail shares its one slot.
    deliver(second, {}, input);
    const moved = readConversationState(input).state;
    expect(moved.topics.map((topic) => topic.snapshotId)).toEqual([second.id, first.id, first.id]);
    expect(moved.topics.map((topic) => topic.kind)).toEqual(["library", "source-lookup", "library"]);
    const earlier = resolveConversationReference(input, { kind: "topic", offset: 3 });
    expect(earlier.ok).toBe(true);
    expect(earlier.snapshotId).toBe(first.id);
    expect(earlier.items.map((entry) => entry.position)).toEqual([1, 2, 3]);
  });

  test("an unavailable slot keeps its number and its reason instead of moving to a newer answer", () => {
    const older = makeSnapshot(["可用列表甲", "可用列表乙"]);
    const expiring = makeSnapshot(["过期列表甲"], { ttlMs: 5_000, now: T0 + 60_000 });
    const input = windowFor({ now: T0 + 60_000 });
    deliver(older, {}, input);
    deliver(expiring, {}, input);

    const later = { ...input, now: T0 + 70_000 };
    const read = readConversationState(later).state;
    expect(read.topics.map((topic) => topic.snapshotId)).toEqual([expiring.id, older.id]);
    expect(read.topics[0]).toMatchObject({ snapshotId: expiring.id, unavailable: "expired" });

    const expired = resolveConversationReference(later, { kind: "topic", offset: 1 });
    expect(expired.ok).toBe(false);
    expect(expired.reason).toBe("expired");
    expect(expired.snapshotId).toBe(expiring.id);
    expect(expired.items).toEqual([]);

    // The next slot is still the older list, not a reassignment of the expired answer.
    const stable = resolveConversationReference(later, { kind: "topic", offset: 2 });
    expect(stable.ok).toBe(true);
    expect(stable.snapshotId).toBe(older.id);
    expect(stable.items.map((entry) => entry.title)).toEqual(["可用列表甲", "可用列表乙"]);
    expect(conversationProjection(later).topics[0]).toMatchObject({ unavailable: "expired" });
  });

  test("the planner projection distinguishes an opened item from the list that holds it", () => {
    const snapshot = makeSnapshot(["可辨识列表甲", "可辨识列表乙", "可辨识列表丙", "可辨识列表丁"]);
    const input = windowFor();
    deliver(snapshot, {}, input);
    deliver(snapshot, { kind: "source-lookup", positions: [2] }, input);

    const views = conversationContext(input)!.views!;
    expect(views).toHaveLength(2);
    expect(views[0]).toMatchObject({ view: 1, count: 4, focus: 2 });
    expect(views[0]?.subject).toContain("source-lookup");
    expect(views[0]?.subject).toContain("#2 of 4");
    expect(views[1]).toMatchObject({ view: 2, count: 4, focus: null });
    expect(views[1]?.subject?.split(" ")).toContain("list");
    expect(views[1]?.subject).toContain("library-list");
    // The projection stays short and structured: no record title or note reaches the planner.
    expect(JSON.stringify(views)).not.toContain("可辨识列表甲");
    expect(JSON.stringify(views)).not.toContain("可辨识列表乙");
  });
});

function personalQuery(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "list",
    scope: "all",
    combine: "any",
    include: [],
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "the displayed answer",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    ...overrides,
  };
}

function script(query: PersonalQuery, extra: Partial<SemanticUnderstanding> = {}): SemanticProvider {
  return {
    id: "feedback-views-scripted",
    async run(call: SemanticProviderCall) {
      return { output: understanding({ personalQuery: query, ...extra }), model: "scripted" };
    },
  };
}

function install(query: PersonalQuery, extra: Partial<SemanticUnderstanding> = {}): void {
  setSemanticServiceForTest(new SemanticService({ provider: script(query, extra), cacheTtlMs: 0 }));
}

function window() {
  return conversationInput({ parallel: PARALLEL }, ACTOR)!;
}

function topics() {
  return readConversationState(window()).state.topics;
}

function seed(titles: string[]): void {
  for (const [index, title] of titles.entries()) {
    saveSource({
      url: `https://example.org/feedback-views/${index}`,
      title,
      note: `Synthetic note for ${title}.`,
      origin: "manual",
    });
  }
}

describe("personal intent over the displayed views", () => {
  test("a presentation-only follow-up re-renders the displayed list instead of one detail item", async () => {
    seed(["反馈列表甲", "反馈列表乙"]);
    install(personalQuery({ operation: "list", format: "titles" }));
    const first = await intakeMessage("List my saved records.", { parallel: PARALLEL }, ACTOR);
    expect(first.task).toBeUndefined();
    expect(first.answer?.text).toContain("反馈列表甲");
    expect(first.answer?.text).toContain("反馈列表乙");
    expect(topics()[0]?.kind).toBe("library");
    const firstSnapshot = topics()[0]?.snapshotId;

    // The planner names a presentation change as a previous-scope detail with no position. The
    // host reads the recorded view kind and keeps the list; it must not offer the usual
    // several-items clarification or shrink the answer to one item.
    install(personalQuery({ operation: "detail", scope: "previous", view: 1, format: "table" }));
    const second = await intakeMessage("Render the previous answer in another format.", { parallel: PARALLEL }, ACTOR);
    expect(second.task).toBeUndefined();
    expect(second.answer?.text).toContain("| Work |");
    expect(second.answer?.text).toContain("反馈列表甲");
    expect(second.answer?.text).toContain("反馈列表乙");
    expect(second.answer?.text).not.toContain("Several items match");
    expect(topics()).toHaveLength(1);
    expect(topics()[0]?.kind).toBe("list-followup");
    expect(topics()[0]?.snapshotId).not.toBe(firstSnapshot);
    expect(topics()[0]?.positions).toEqual([1, 2]);
  });

  test("a corrected position stays a read-only answer when the planner mislabels it as work", async () => {
    seed(["纠正列表甲", "纠正列表乙"]);
    install(personalQuery({ operation: "list", format: "titles" }));
    const first = await intakeMessage("List my saved records.", { parallel: PARALLEL }, ACTOR);
    expect(first.answer?.text).toContain("纠正列表甲");

    // The corrected ordinal is a read-only reference to the delivered list. A planner that also
    // says route=operate and relation=new must not turn it into a task: the structured previous
    // reference is the boundary, and the host answers it.
    install(
      personalQuery({ operation: "detail", scope: "previous", view: 1, ordinal: 2, correction: true }),
      {
        relation: "new",
        intents: [{ kind: "correction", confidence: 0.9 }],
        execution: { route: "operate", effort: "quick", shape: "single", web: false, research: false, chat: false },
      },
    );
    const corrected = await intakeMessage("No, the second one.", { parallel: PARALLEL }, ACTOR);
    expect(corrected.task).toBeUndefined();
    // Saved sources are listed newest first, so the second displayed position is 纠正列表甲.
    expect(corrected.answer?.text).toContain("纠正列表甲");
    expect(corrected.answer?.text).not.toContain("纠正列表乙");
    expect(topics()[0]?.kind).toBe("source-lookup");
    expect(topics()[0]?.positions).toEqual([2]);
  });
});

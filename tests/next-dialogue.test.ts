import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalQuery } from "../src/answer/personal-query";
import { conversationContext, conversationInput } from "../src/answer/conversation-context";
import { conversationProjection, conversationWindow, readConversationState } from "../src/answer/conversation-state";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { intakeMessage } from "../src/engine/intake";
import type { Actor } from "../src/engine/tasks";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type {
  SemanticProvider,
  SemanticProviderCall,
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { SavedSource } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * The real intake entry over one isolated store and one scripted provider.
 *
 * These turns are one conversation, not isolated unit calls: the next message resolves against the
 * snapshot the previous delivery actually recorded. The scripted planner is deliberately allowed to
 * make the mistakes a model makes (an invented older view, a host action attached to a question);
 * the host must keep the answer on the list the person is looking at, or refuse when that list is
 * gone. No phrase is parsed here; every decision is a structured `PersonalQuery`.
 */

const ACTOR: Actor = { device: "next-dialogue", scope: "full" };
const PARALLEL = "next-dialogue";
const EPOCH = "next-dialogue-epoch";

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-next-dialogue-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setMemoryEpochSource(() => EPOCH);
  ensureMemory();
});

afterEach(() => {
  setMemoryEpochSource(null);
  setSemanticServiceForTest(null);
  rmSync(home, { recursive: true, force: true });
});

function savedSource(id: string, title: string, options: Partial<SavedSource> & { note?: string; tags?: string[]; doi?: string; createdAt?: number } = {}): SavedSource {
  const now = options.createdAt ?? Date.now();
  return {
    id,
    url: `https://example.org/next/${id}`,
    title,
    note: options.note ?? "",
    tags: options.tags ?? [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: options.updatedAt ?? now,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...options,
    doi: options.doi ?? null,
  };
}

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
    informationNeed: "the next record reference",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    ...overrides,
  };
}

type Script = (request: SemanticRequest) => SemanticUnderstanding;

function provider(script: Script): SemanticProvider & { calls: SemanticRequest[] } {
  return {
    id: "next-dialogue-scripted",
    calls: [],
    async run(call: SemanticProviderCall) {
      this.calls.push(call.request);
      if (call.request.operation === "extract") return { output: { values: { matching: [] } }, model: "scripted" };
      if (call.request.operation === "answer") {
        const works = (call.request.candidates ?? []).filter((candidate) => candidate.id.startsWith("w") && candidate.title);
        const [left, right] = works;
        if (!left?.title || !right?.title) return { output: { format: "gap" as const, reply: "", usedIds: [], gaps: ["no pair"], confident: false }, model: "scripted" };
        return {
          output: {
            format: "answer" as const,
            reply: `[${left.id},${right.id}:comparison] "${left.title}" and "${right.title}" are the two compared records.`,
            usedIds: [left.id, right.id],
            gaps: [],
            confident: true,
          },
          model: "scripted",
        };
      }
      return { output: understanding(script(call.request)), model: "scripted" };
    },
  };
}

function install(script: Script): SemanticProvider & { calls: SemanticRequest[] } {
  const next = provider(script);
  setSemanticServiceForTest(new SemanticService({ provider: next, cacheTtlMs: 0 }));
  return next;
}

function window() {
  return conversationInput({ parallel: PARALLEL }, ACTOR)!;
}

function topics() {
  return readConversationState(window()).state.topics;
}

async function turn(text: string, query: PersonalQuery, extra: Partial<SemanticUnderstanding> = {}, opts = { parallel: PARALLEL }) {
  install((request) => request.operation === "understand"
    ? understanding({ personalQuery: query, ...extra })
    : understanding());
  const result = await intakeMessage(text, opts, ACTOR);
  return result;
}

function seedCohort(): { a: string; b: string; review: string; data: string; other: string } {
  const now = Date.now();
  const a = "lib_cerulean_a";
  const b = "lib_cerulean_b";
  const review = "lib_dovetail";
  const data = "lib_echo";
  const other = "lib_ivory";
  db().putSavedSource(savedSource(a, "Cerulean longitudinal study", {
    doi: "10.5555/pn5.a", note: "Cerulean-A follows a synthetic cohort for one year.", tags: ["cohort"], createdAt: now - 1_000,
  }));
  db().putSavedSource(savedSource(b, "Cerulean longitudinal study", {
    doi: "10.5555/pn5.b", note: "Cerulean-B is the two-year follow-up cohort.", tags: ["cohort", "follow-up"], createdAt: now - 2_000,
  }));
  db().putSavedSource(savedSource(review, "Dovetail systematic review", {
    note: "Dovetail reviews synthetic cohort evidence.", tags: ["cohort", "review"], createdAt: now - 3_000,
  }));
  db().putSavedSource(savedSource(data, "Echo dataset", {
    note: "Echo describes a synthetic longitudinal dataset.", tags: ["cohort"], createdAt: now - 4_000,
  }));
  db().putSavedSource(savedSource(other, "Ivory unrelated note", {
    note: "Ivory is a synthetic note about tea.", tags: ["unrelated"], createdAt: now - 5_000,
  }));
  return { a, b, review, data, other };
}

describe("the real intake dialogue", () => {
  test("list switching, position correction, comparison return and expiry keep one stable view stack", async () => {
    seedCohort();
    const first = await turn("What is in my collection?", personalQuery({ operation: "list", format: "titles" }));
    expect(first.answer?.text).toContain("Cerulean longitudinal study");
    const listSnapshot = topics()[0]!.snapshotId;

    const cohort = await turn("Show the cohort records as titles.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    expect(cohort.answer?.text).toContain("Dovetail systematic review");
    expect(cohort.answer?.text).not.toContain("Ivory unrelated note");
    const cohortSnapshot = topics()[0]!.snapshotId;
    expect(cohortSnapshot).not.toBe(listSnapshot);

    const second = await turn("Open the second one from that list.", personalQuery({ operation: "detail", scope: "previous", ordinal: 2 }));
    expect(second.answer?.text).toContain("Cerulean-B");
    expect(topics()[0]?.snapshotId).toBe(cohortSnapshot);

    // The planner invents an older view for a position correction. The correction belongs to the
    // detail on screen, so the host must use its snapshot and the first item the person saw.
    const corrected = await turn("No, the first one.", personalQuery({
      operation: "detail", scope: "previous", view: 4, ordinal: 1, correction: true,
    }));
    expect(corrected.answer?.text).toContain("Cerulean-A");
    expect(corrected.answer?.text).not.toContain("Cerulean-B");
    expect(topics()[0]?.snapshotId).toBe(cohortSnapshot);
    expect(readConversationState(window()).state.focus).toMatchObject({ snapshotId: cohortSnapshot, position: 1 });

    // Returning to the list before the detail is view 2. The duplicate snapshot ids are deliberate:
    // the detail and the list are different answers and both keep their position in the stack.
    const back = await turn("Go back to the earlier cohort list and open the first item.", personalQuery({
      operation: "detail", scope: "previous", view: 2, ordinal: 1,
    }));
    expect(back.answer?.text).toContain("Cerulean-A");
    expect(topics()[0]?.snapshotId).toBe(cohortSnapshot);

    const newer = await turn("List the cohort titles again.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    expect(newer.answer?.text).toContain("Echo dataset");
    const newerSnapshot = topics()[0]!.snapshotId;
    expect(newerSnapshot).not.toBe(cohortSnapshot);

    // Expire the newest list. The view slot stays at 1 and must not renumber the older cohort list
    // into its place; a reference to view 1 is refused.
    db().db.query("UPDATE answer_snapshot SET expires_at = ? WHERE id = ?").run(Date.now() - 1, newerSnapshot);
    const refused = await turn("What was the second item on that list?", personalQuery({
      operation: "detail", scope: "previous", view: 1, ordinal: 2,
    }));
    expect(refused.answer?.text).toContain("unavailable");
    expect(refused.answer?.text).not.toContain("Cerulean");
    expect(refused.answer?.text).not.toContain("Dovetail");
    const projection = conversationProjection(window());
    expect(projection.topics[0]).toMatchObject({ snapshotId: newerSnapshot, unavailable: "expired" });
    expect(conversationContext(window())?.subject).toContain("expired");

    // The older list is still view 2 and still the same snapshot; the expired slot did not swap it.
    const stable = await turn("Open the second item from the earlier cohort list.", personalQuery({
      operation: "detail", scope: "previous", view: 2, ordinal: 2,
    }));
    expect(stable.answer?.text).toContain("Cerulean-B");
    expect(topics()[0]?.snapshotId).toBe(cohortSnapshot);
  });

  test("same-title records are disambiguated by the verified DOI the planner named", async () => {
    seedCohort();
    const result = await turn("Tell me about the Cerulean study with DOI 10.5555/pn5.b.", personalQuery({
      operation: "detail",
      include: [["Cerulean"]],
    }), {
      entities: [{ text: "10.5555/pn5.b", type: "work" }],
    });
    expect(result.answer?.text).toContain("Cerulean-B");
    expect(result.answer?.text).not.toContain("Cerulean-A");
    expect(result.answer?.text).not.toContain("Ivory");
    const topic = topics()[0]!;
    expect(topic.kind).toBe("source-lookup");
    const snapshotId = topic.snapshotId;
    const snapshot = readSnapshotForTest(snapshotId);
    expect(snapshot?.total).toBe(1);
    expect(snapshot?.items[0]?.title).toBe("Cerulean longitudinal study");
  });

  test("the planner's view projection carries positions and verified identities but never titles", async () => {
    seedCohort();
    await turn("Show the cohort records as titles.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    const next = install(() => understanding({
      personalQuery: personalQuery({ operation: "detail", scope: "previous", ordinal: 2 }),
    }));
    await intakeMessage("Tell me about the second one.", { parallel: PARALLEL }, ACTOR);
    const hint = next.calls[0]?.candidates?.find((candidate) => candidate.id === "personal-view");
    expect(hint?.text).toBeTruthy();
    expect(hint!.text).toContain('"positions":[1,2,3,4]');
    expect(hint!.text).toContain('"identity":"doi:10.5555/pn5.a"');
    expect(hint!.text).not.toContain("Cerulean longitudinal study");
    expect(hint!.text).not.toContain("Cerulean-A follows");
  });

  test("a record question or correction carrying a host action is answered instead of offering a token", async () => {
    seedCohort();
    await turn("Show the cohort records as titles.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    const result = await turn("What is the second item on that list?", personalQuery({
      operation: "detail", scope: "previous", ordinal: 2,
      hostAction: { kind: "select", ordinal: 2 },
    }));
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("Cerulean-B");
    expect(result.answer?.text).not.toContain("/confirm");
    expect(result.answer?.text).not.toContain("Pending confirmation");

    // A correction is not a request to start an expanded answer either. The planner can attach the
    // same select action to "No, the first one"; the record reference still wins.
    const corrected = await turn("No, the first one.", personalQuery({
      operation: "detail", scope: "previous", view: 4, ordinal: 1, correction: true,
      hostAction: { kind: "select", ordinal: 1 },
    }), { intents: [{ kind: "correction", confidence: 0.9 }] });
    expect(corrected.task).toBeUndefined();
    expect(corrected.answer?.text).toContain("Cerulean-A");
    expect(corrected.answer?.text).not.toContain("/confirm");
  });

  test("an edited source makes its old view unavailable instead of resolving another list's position", async () => {
    seedCohort();
    await turn("Show the cohort records as titles.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    await turn("Open the second one from that list.", personalQuery({ operation: "detail", scope: "previous", ordinal: 2 }));
    const current = db().savedSource("lib_cerulean_b")!;
    db().putSavedSource({ ...current, note: "Edited after the answer was shown.", updatedAt: current.updatedAt + 10_000 });

    const result = await turn("Open the first item from that list.", personalQuery({
      operation: "detail", scope: "previous", view: 1, ordinal: 1,
    }));
    expect(result.answer?.text).toContain("unavailable");
    expect(result.answer?.text).not.toContain("Cerulean-A");
    expect(result.answer?.text).not.toContain("Dovetail");
    expect(conversationProjection(window()).topics[0]).toMatchObject({ unavailable: "source-version-changed" });
  });

  test("a comparison is a topic that a later list switch can return to", async () => {
    seedCohort();
    const compared = await turn("Compare the two Cerulean records.", personalQuery({
      operation: "compare", include: [["Cerulean"]],
    }));
    expect(compared.answer?.text).toContain("Cerulean-A");
    expect(compared.answer?.text).toContain("Cerulean-B");
    const comparisonSnapshot = topics()[0]!.snapshotId;
    expect(topics()[0]).toMatchObject({ kind: "research", positions: [1, 2] });

    await turn("Show the cohort records as titles.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    const returned = await turn("Go back to the comparison and open the second compared item.", personalQuery({
      operation: "detail", scope: "previous", view: 2, ordinal: 2,
    }));
    expect(returned.answer?.text).toContain("Cerulean-B");
    expect(topics()[0]?.snapshotId).toBe(comparisonSnapshot);
  });

  test("a full title correction gets its own snapshot so its citation cannot be numbered against the old list", async () => {
    seedCohort();
    const list = await turn("Show the cohort records as titles.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    expect(list.answer?.text).toContain("Dovetail systematic review");
    const listSnapshot = topics()[0]!.snapshotId;

    const corrected = await turn("Actually the first one is the Dovetail systematic review.", personalQuery({
      operation: "detail", scope: "previous", view: 1, ordinal: 1, correction: true,
    }));
    expect(corrected.answer?.text).toContain("Dovetail systematic review");
    const correctedTopic = topics()[0]!;
    expect(correctedTopic.snapshotId).not.toBe(listSnapshot);
    expect(correctedTopic.kind).toBe("source-lookup");
    expect(readSnapshotForTest(correctedTopic.snapshotId)?.total).toBe(1);
  });

  test("parallel lanes and devices cannot address another lane's window", async () => {
    seedCohort();
    await turn("Show the cohort records as titles.", personalQuery({ operation: "list", format: "titles", include: [["cohort"]] }));
    const own = window();
    const otherLane = conversationInput({ parallel: "other-lane" }, ACTOR)!;
    expect(conversationWindow(own).key).not.toBe(conversationWindow(otherLane).key);
    expect(readConversationState(otherLane).state.topics).toEqual([]);
    const long = "same-prefix".repeat(10);
    expect(conversationWindow({ ...own, parallel: long + "A" }).key).not.toBe(conversationWindow({ ...own, parallel: long + "B" }).key);
    const { personalContext } = await import("../src/answer/personal-execute");
    expect(personalContext({ parallel: "other-lane" }, ACTOR)).toBeNull();
    expect(personalContext({}, ACTOR)).toBeNull();
    expect(readConversationState({ ...own, grant: { ...own.grant, device: "other-device" } }).state.topics).toEqual([]);
    expect(readConversationState(own).state.topics.length).toBe(1);
  });
});

/** A test-local read, kept separate from the answer path under test. */
function readSnapshotForTest(id: string) {
  const row = db().db.query("SELECT * FROM answer_snapshot WHERE id = ?").get(id) as Record<string, unknown> | null;
  if (!row) return null;
  return {
    id: String(row.id),
    total: Number(row.total),
    items: JSON.parse(String(row.items)) as { title: string }[],
  };
}

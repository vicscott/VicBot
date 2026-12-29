import { afterEach, describe, expect, test } from "bun:test";
import { Store, useStore } from "../src/store";
import { createReplaySession, parsePersonArchive, replayParsedArchive, verifyDuplicateReplay, verifyRestoration } from "../scripts/replay-person";

/**
 * Synthetic archives only. These fixtures test the replay contract without a personal snapshot:
 * restoration (scenario 1), duplicate replay (7), and same-conversation followups (8).
 * Scenario 8 adds at most two boundary messages.
 */

type Seed = {
  id: number;
  ts: number;
  text: string;
  conversation: string | null;
  frame?: { decision: "continue" | "new" | "ack"; reason: string };
  pointer?: string | null;
  traceId?: string | null;
  quote?: { rowId: number; author: "person" | "host"; taskId: string | null; text: string } | null;
  attachments?: unknown[] | null;
};

function frameFor(seed: Seed) {
  if (!seed.frame) return null;
  return JSON.stringify({
    decision: seed.frame.decision,
    taskId: seed.conversation,
    reason: seed.frame.reason,
    confidence: 0.95,
    alt: null,
    noteId: null,
  });
}

function row(seed: Seed) {
  return {
    id: seed.id,
    ts: seed.ts,
    author: "person",
    kind: "say",
    task_id: seed.conversation,
    card_id: null,
    pointer: seed.pointer === undefined ? (seed.conversation ? `task:${seed.conversation}` : null) : seed.pointer,
    delivery: "sent",
    frame: frameFor(seed),
    trace_id: seed.traceId ?? null,
    conversation_id: seed.conversation,
    quote: seed.quote ? JSON.stringify(seed.quote) : null,
    text: seed.text,
    attachments: seed.attachments == null ? null : JSON.stringify(seed.attachments),
  };
}

function jsonl(seeds: Seed[]): string {
  return seeds.map((seed) => JSON.stringify(row(seed))).join("\n") + "\n";
}

function freshStore(): Store {
  const store = new Store(":memory:");
  useStore(store);
  return store;
}

let current: Store | null = null;

afterEach(() => {
  current?.close();
  current = null;
});

describe("replay-person", () => {
  test("scenario 1: restores rows in order with conversation grouping and metadata", async () => {
    const seeds: Seed[] = [
      { id: 1, ts: 1_000, text: "alpha one", conversation: "ta", frame: { decision: "new", reason: "chosen" } },
      { id: 2, ts: 1_100, text: "beta one", conversation: "tb", frame: { decision: "new", reason: "new" }, attachments: [] },
      {
        id: 3,
        ts: 1_200,
        text: "alpha follow",
        conversation: "ta",
        frame: { decision: "continue", reason: "explicit" },
        quote: { rowId: 1, author: "person", taskId: "ta", text: "alpha earlier" },
      },
      { id: 4, ts: 1_300, text: "standalone note", conversation: null, traceId: "tr_synthetic" },
      { id: 5, ts: 1_400, text: "alpha third", conversation: "ta", frame: { decision: "continue", reason: "context" }, pointer: "topic:ta" },
    ];
    const archive = parsePersonArchive(jsonl(seeds));
    expect(archive.summary).toMatchObject({
      rows: 5,
      uniqueRows: 5,
      conversations: 2,
      standaloneRows: 1,
      multiRowConversations: 1,
      multiRowRows: 3,
      followupFrames: 2,
      followupConversations: 1,
      frameRows: 4,
      attachmentRows: 1,
      attachmentRefs: 0,
      quoteRows: 1,
      traceRows: 1,
      pointerMismatches: 1,
    });

    current = freshStore();
    const session = createReplaySession();
    const pass = await replayParsedArchive(current, archive, session);
    expect(pass.imported).toBe(5);
    expect(pass.skipped).toBe(0);
    expect(pass.shellsCreated).toBe(2);

    const check = verifyRestoration(current, archive);
    expect(check.ok).toBe(true);
    expect(check.rowCount).toBe(5);
    expect(check.conversationShells).toBe(2);
    expect(check.taskRows).toBe(0);
    expect(check.visibleRows).toBe(5);
    expect(check.groupOrderMismatches).toBe(0);
    expect(check.standaloneMismatches).toBe(0);
    expect(check.frameMismatches).toBe(0);
    expect(check.attachmentMismatches).toBe(0);
    expect(check.quoteMismatches).toBe(0);
    expect(check.timestampsRestored).toBe(0);
    expect(check.traceIdsRestored).toBe(0);
    expect(check.pointerRowsRestored).toBe(4);

    const aggregate = JSON.stringify({ pass, check });
    expect(aggregate).not.toContain("alpha");
    expect(aggregate).not.toContain("beta");
    expect(aggregate).not.toContain("tr_synthetic");
  });

  test("scenario 7: duplicate replay writes nothing and duplicate ids are skipped", async () => {
    const seeds: Seed[] = [
      { id: 10, ts: 2_000, text: "duplicate alpha", conversation: "td", frame: { decision: "new", reason: "new" } },
      { id: 11, ts: 2_100, text: "duplicate beta", conversation: "te" },
      { id: 12, ts: 2_200, text: "duplicate alpha follow", conversation: "td", frame: { decision: "continue", reason: "followup" } },
    ];
    const archive = parsePersonArchive(jsonl(seeds));
    current = freshStore();
    const session = createReplaySession();
    const first = await replayParsedArchive(current, archive, session);
    expect(first.imported).toBe(3);
    expect(verifyRestoration(current, archive).ok).toBe(true);

    const duplicate = await verifyDuplicateReplay(current, archive, session);
    expect(duplicate.ok).toBe(true);
    expect(duplicate.imported).toBe(0);
    expect(duplicate.skipped).toBe(3);
    expect(duplicate.rowsBefore).toBe(3);
    expect(duplicate.rowsAfter).toBe(3);
    expect(duplicate.conversationsBefore).toBe(2);
    expect(duplicate.conversationsAfter).toBe(2);

    const repeated = parsePersonArchive(jsonl([seeds[0]!, seeds[0]!, seeds[1]!]));
    expect(repeated.summary.rows).toBe(3);
    expect(repeated.summary.uniqueRows).toBe(2);
    expect(repeated.summary.duplicateIds).toBe(1);
    current.close();
    current = freshStore();
    const pass = await replayParsedArchive(current, repeated);
    expect(pass.imported).toBe(2);
    expect(pass.skipped).toBe(0);
    expect(current.thread(0, 10).length).toBe(2);

    const changed = [...seeds];
    changed[1] = { ...changed[1]!, id: seeds[0]!.id, text: "different content" };
    expect(() => parsePersonArchive(jsonl(changed))).toThrow();
  });

  test("scenario 8: same-conversation followups keep one conversation and at most two boundary rounds", async () => {
    const baseSeeds: Seed[] = [
      { id: 20, ts: 3_000, text: "thread alpha first", conversation: "tf", frame: { decision: "new", reason: "chosen" } },
      { id: 21, ts: 3_100, text: "other first", conversation: "tg", frame: { decision: "new", reason: "new" } },
      { id: 22, ts: 3_200, text: "thread alpha follow one", conversation: "tf", frame: { decision: "continue", reason: "context" } },
      { id: 23, ts: 3_300, text: "thread alpha follow two", conversation: "tf", frame: { decision: "continue", reason: "followup" } },
    ];
    const base = parsePersonArchive(jsonl(baseSeeds));
    current = freshStore();
    const session = createReplaySession();
    const first = await replayParsedArchive(current, base, session);
    expect(first.imported).toBe(4);
    expect(first.shellsCreated).toBe(2);
    expect(current.conversationRows("tf", 0, 10).length).toBe(3);
    expect(current.conversationRows("tg", 0, 10).length).toBe(1);
    expect(verifyRestoration(current, base).conversationShells).toBe(2);
    expect(verifyRestoration(current, base).visibleRows).toBe(4);

    const boundarySeeds: Seed[] = [
      ...baseSeeds,
      { id: 24, ts: 3_400, text: "thread alpha boundary one", conversation: "tf", frame: { decision: "continue", reason: "context" } },
      { id: 25, ts: 3_500, text: "thread alpha boundary two", conversation: "tf", frame: { decision: "continue", reason: "followup" } },
    ];
    const boundary = parsePersonArchive(jsonl(boundarySeeds));
    const second = await replayParsedArchive(current, boundary, session);
    expect(second.imported).toBe(2);
    expect(second.skipped).toBe(4);
    expect(second.shellsCreated).toBe(0);

    const check = verifyRestoration(current, boundary);
    expect(check.ok).toBe(true);
    expect(check.conversationShells).toBe(2);
    expect(check.visibleRows).toBe(6);
    expect(check.followupFrames).toBe(4);
    expect(check.followupConversations).toBe(1);
    expect(current.conversationRows("tf", 0, 10).length).toBe(5);
    expect(current.conversationRows("tg", 0, 10).length).toBe(1);
  });

  test("invalid input errors do not echo message content", () => {
    const secret = "SECRET-MARKER-DO-NOT-ECHO";
    const invalid = JSON.stringify({
      id: 1,
      ts: 1,
      author: "host",
      kind: "say",
      delivery: "sent",
      text: secret,
      task_id: "tx",
      conversation_id: "tx",
    });
    let message = "";
    try {
      parsePersonArchive(invalid);
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("row 1");
    expect(message).not.toContain(secret);
  });
});

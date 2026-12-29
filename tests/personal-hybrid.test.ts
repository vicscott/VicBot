import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { rankPersonalHybrid, matchPersonalItemsHybrid } from "../src/answer/personal-hybrid";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { EmbeddingProvider } from "../src/semantic";
import type { ReadingActivity, SnapshotItem } from "../src/answer/types";

const NOW = Date.UTC(2024, 5, 1, 12, 0, 0);
let serial = 0;

function activity(
  kind: ReadingActivity["kind"],
  actor: ReadingActivity["actor"] = "user",
  at = NOW,
): ReadingActivity {
  return {
    kind,
    actor,
    at,
    evidenceId: `${kind}:${++serial}`,
    coverage: "metadata",
  };
}

function item(title: string, overrides: Partial<SnapshotItem> = {}): SnapshotItem {
  const key = overrides.key ?? `item:${++serial}`;
  return {
    order: ++serial,
    key,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "title", value: title.toLowerCase(), verified: false },
    relevance: "direct",
    state: "current",
    activities: [],
    scope: "personal:test",
    version: "1",
    objectKind: "research",
    ...overrides,
  };
}

function personal(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "search",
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

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-personal-hybrid-"));
  const memory = join(process.env.VICBOT_HOME, "memory");
  process.env.VICBOT_MEMORY_DIR = memory;
  useStore(new Store(":memory:"));
  serial = 0;
});

test("hard include and exclusion win; soft clues only reorder and cannot admit an outsider", async () => {
  const genetics = item("Genetics of reading");
  const excluded = item("Genetics excluded by the caller");
  const coral = item("Coral reef ecology");
  const outsider = item("Genetics outside the authorized snapshot");
  let seen: string[] = [];

  const result = await rankPersonalHybrid([genetics, excluded, coral], {
    include: [["genetics"]],
    exclude: [["excluded"]],
    clues: [["coral", "reef"]],
  }, {
    proposals: {
      graph: (context) => {
        seen = context.items.map((entry) => entry.key);
        return [{ key: outsider.key }, { key: coral.key }];
      },
      behavior: false,
      time: false,
    },
  });

  expect(result.items.map((entry) => entry.key)).toEqual([genetics.key]);
  expect(seen).toEqual([genetics.key]);
  expect(result.diagnostics.proposals.graph).toEqual({ accepted: 0, rejected: 2, error: null });
});

test("a satisfying item without a clue is still returned; a clue ranks a covered item first", async () => {
  const plain = item("Alpha plain");
  const bridged = item("Alpha project bridge");
  const result = await rankPersonalHybrid([plain, bridged], {
    include: [["alpha"]],
    clues: [["bridge"]],
  }, {
    proposals: { behavior: false, time: false },
  });

  expect(result.items.map((entry) => entry.key)).toEqual([bridged.key, plain.key]);
  expect(result.ranks.find((entry) => entry.key === plain.key)?.ranks.lexical).toBe(2);
});

test("exact ids and metadata are hard filters; unknown ids never fall back to the full snapshot", async () => {
  const first = item("Alpha first", { key: "a", objectKind: "library", venue: "Cell", year: 2024 });
  const second = item("Alpha second", { key: "b", objectKind: "message", venue: "Nature", year: 2023 });

  const exact = await rankPersonalHybrid([first, second], {
    ids: ["b"],
    clues: [["alpha"]],
  }, {
    proposals: { behavior: false, time: false },
  });
  expect(exact.items.map((entry) => entry.key)).toEqual(["b"]);
  expect(exact.ranks[0]?.ranks.exact).toBe(1);
  expect(exact.diagnostics.channels).toContain("exact");

  const unknown = await rankPersonalHybrid([first, second], { ids: ["missing"] }, {
    proposals: { behavior: false, time: false },
  });
  expect(unknown.items).toEqual([]);
  expect(unknown.diagnostics.eligible).toBe(0);

  const metadata = await rankPersonalHybrid([first, second], {
    metadata: { objectKinds: ["library"], venues: [" cell "], years: [2024] },
  }, {
    proposals: { behavior: false, time: false },
  });
  expect(metadata.items.map((entry) => entry.key)).toEqual(["a"]);

  const identity = await rankPersonalHybrid([first, second], {
    metadata: { identityKinds: ["title"] },
  }, {
    proposals: { behavior: false, time: false },
  });
  expect(identity.items.map((entry) => entry.key)).toEqual(["a", "b"]);
});

test("kind and activity keep their hard meaning", async () => {
  const paper = item("A DOI paper", {
    identity: { kind: "doi", value: "10.1234/paper", verified: true },
  });
  const message = item("A saved message");
  const saved = item("A saved source", { activities: [activity("saved")] });
  const discussed = item("A discussed source", { activities: [activity("discussed")] });

  const papers = await rankPersonalHybrid([paper, message, saved, discussed], { kind: "paper" }, {
    proposals: { behavior: false, time: false },
  });
  expect(papers.items.map((entry) => entry.key)).toEqual([paper.key]);

  const saves = await rankPersonalHybrid([paper, message, saved, discussed], { activity: "saved" }, {
    proposals: { behavior: false, time: false },
  });
  expect(saves.items.map((entry) => entry.key)).toEqual([saved.key]);

  const reads = await rankPersonalHybrid([paper, message, saved, discussed], { activity: "read" }, {
    proposals: { behavior: false, time: false },
  });
  expect(reads.items).toHaveLength(4);
});

test("activity-time bounds are inclusive, apply before ranking, and do not treat a publication year as activity", async () => {
  const old = item("Dated old", { activities: [activity("saved", "user", NOW - 100)] });
  const fresh = item("Dated fresh", { activities: [activity("saved", "user", NOW)] });
  const yearOnly = item("Dated only by publication year", { year: 2024 });
  const noDate = item("Dated nowhere");

  const result = await rankPersonalHybrid([old, fresh, yearOnly, noDate], {}, {
    timeRange: { from: NOW, to: NOW },
    proposals: { behavior: false, time: false },
  });
  expect(result.items.map((entry) => entry.key)).toEqual([fresh.key]);
  expect(result.diagnostics.eligible).toBe(1);
});

test("withdrawn items are never returned, even when an exact id or a proposal names them", async () => {
  const withdrawn = item("Withdrawn alpha", { key: "w", state: "withdrawn" });
  const current = item("Current alpha", { key: "c" });

  const result = await rankPersonalHybrid([withdrawn, current], {
    ids: ["w", "c"],
  }, {
    proposals: {
      graph: [{ key: "w" }, { key: "c" }],
      behavior: false,
      time: false,
    },
  });

  expect(result.items.map((entry) => entry.key)).toEqual(["c"]);
  expect(result.diagnostics.withdrawn).toBe(1);
  expect(result.diagnostics.proposals.graph).toEqual({ accepted: 1, rejected: 1, error: null });
});

test("behavior ranks only the person's own acts and leaves a bot read unranked", async () => {
  const saved = item("Saved", { key: "saved", activities: [activity("saved", "user", NOW - 1)] });
  const confirmed = item("Confirmed", { key: "read", activities: [activity("confirmed-read", "user", NOW - 2)] });
  const bot = item("Bot read", { key: "bot", activities: [activity("bot-read", "vicbot", NOW + 5)] });
  const none = item("No activity", { key: "none" });

  const result = await rankPersonalHybrid([saved, bot, none, confirmed], {}, {
    proposals: { time: false },
  });

  expect(result.items.map((entry) => entry.key)).toEqual(["read", "saved", "bot", "none"]);
  expect(result.ranks.find((entry) => entry.key === "bot")?.ranks.behavior).toBeUndefined();
  expect(result.ranks.find((entry) => entry.key === "none")?.ranks.behavior).toBeUndefined();
  expect(result.diagnostics.proposals.behavior.accepted).toBe(2);
});

test("time ranks the newest recorded activity and falls back to a publication year", async () => {
  const old = item("Older activity", { key: "old", activities: [activity("bot-read", "vicbot", NOW - 10)] });
  const recent = item("Recent activity", { key: "recent", activities: [activity("bot-read", "vicbot", NOW)] });
  const yearOnly = item("Publication year", { key: "year", year: 2024 });

  const result = await rankPersonalHybrid([old, yearOnly, recent], {}, {
    proposals: { behavior: false },
  });

  expect(result.items.map((entry) => entry.key)).toEqual(["recent", "old", "year"]);
});

test("graph, behavior and time proposals fuse instead of replacing one another", async () => {
  const graphOnly = item("Graph only", { key: "graph" });
  const fused = item("Fused", { key: "fused" });

  const result = await rankPersonalHybrid([graphOnly, fused], {}, {
    proposals: {
      graph: [{ key: "graph" }],
      behavior: [{ key: "fused" }],
      time: [{ key: "fused" }],
    },
  });

  expect(result.items.map((entry) => entry.key)).toEqual(["fused", "graph"]);
  expect(result.ranks.find((entry) => entry.key === "fused")?.ranks).toEqual({ behavior: 1, time: 1 });
  expect(result.ranks.find((entry) => entry.key === "graph")?.ranks).toEqual({ graph: 1 });
});

test("proposal sources are read once and bounded; unknown or excess keys are discarded", async () => {
  const first = item("First", { key: "a" });
  const second = item("Second", { key: "b" });
  const third = item("Third", { key: "c" });
  let calls = 0;

  const result = await rankPersonalHybrid([first, second, third], {}, {
    maxProposals: 1,
    proposals: {
      graph: () => {
        calls += 1;
        return [{ key: "b" }, { key: "c" }, { key: "outside" }, { key: "outside-2" }];
      },
      behavior: false,
      time: false,
    },
  });

  expect(calls).toBe(1);
  expect(result.items.map((entry) => entry.key)).toEqual(["b", "a", "c"]);
  expect(result.diagnostics.proposals.graph).toEqual({ accepted: 1, rejected: 0, error: null });
});

test("a local vector provider reranks tied lexical candidates and only receives eligible documents", async () => {
  const first = item("Alpha one", { key: "a" });
  const second = item("Alpha two", { key: "b" });
  const third = item("Alpha three", { key: "c" });
  const excluded = item("Alpha excluded", { key: "x" });

  class FakeProvider implements EmbeddingProvider {
    readonly id = "fake-vector";
    readonly dimensions = 2;
    readonly documents: string[][] = [];
    async embed(texts: readonly string[], purpose: "query" | "document"): Promise<readonly Float32Array[]> {
      if (purpose === "document") this.documents.push([...texts]);
      return texts.map((text) => Float32Array.from(purpose === "query" || text.includes("two") ? [1, 0] : [0, 1]));
    }
  }

  const provider = new FakeProvider();
  const result = await rankPersonalHybrid([first, second, third, excluded], {
    include: [["alpha"]],
    exclude: [["excluded"]],
  }, {
    provider,
    proposals: { behavior: false, time: false },
  });

  expect(result.items.map((entry) => entry.key)).toEqual(["b", "a", "c"]);
  expect(result.diagnostics.vector.used).toBe("fake-vector");
  expect(result.diagnostics.vector.fallback).toBe(null);
  expect(provider.documents).toHaveLength(1);
  expect(provider.documents[0]).toHaveLength(3);
  expect(provider.documents[0]?.some((text) => text.includes("excluded"))).toBe(false);
});

test("a throwing or wrong-space provider falls back to the deterministic local vectors", async () => {
  const first = item("Alpha one", { key: "a" });
  const second = item("Alpha two", { key: "b" });
  const third = item("Alpha three", { key: "c" });
  const query = { include: [["alpha"]] };
  const options = { proposals: { behavior: false, time: false } as const };

  const local = await rankPersonalHybrid([first, second, third], query, options);

  class BrokenProvider implements EmbeddingProvider {
    readonly id = "broken-vector";
    readonly dimensions = 2;
    async embed(): Promise<readonly Float32Array[]> {
      throw new Error("provider unavailable");
    }
  }

  const broken = await rankPersonalHybrid([first, second, third], query, { ...options, provider: new BrokenProvider() });
  expect(broken.items.map((entry) => entry.key)).toEqual(local.items.map((entry) => entry.key));
  expect(broken.diagnostics.vector.used).toBe("hashed-terms-v1");
  expect(broken.diagnostics.vector.fallback).toContain("provider unavailable");

  class WrongSpaceProvider implements EmbeddingProvider {
    readonly id = "wrong-space";
    readonly dimensions = 2;
    async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
      return texts.map(() => Float32Array.from([1, 0, 0]));
    }
  }

  const wrong = await rankPersonalHybrid([first, second, third], query, { ...options, provider: new WrongSpaceProvider() });
  expect(wrong.items.map((entry) => entry.key)).toEqual(local.items.map((entry) => entry.key));
  expect(wrong.diagnostics.vector.fallback).toContain("wrong dimensions");
});

test("hybrid ranking does not mutate the snapshot, accepts a PersonalQuery, and honors a result limit", async () => {
  const first = Object.freeze(item("Frozen alpha", { key: "a" }));
  const second = Object.freeze(item("Frozen beta", { key: "b" }));
  const items = Object.freeze([first, second]);
  const before = JSON.stringify(items);
  const query = personal({ include: [["frozen"]] });

  const result = await matchPersonalItemsHybrid(items as SnapshotItem[], query, {
    proposals: { behavior: false, time: false },
  });

  expect(result).toEqual([first, second]);
  expect(JSON.stringify(items)).toBe(before);

  const limited = await rankPersonalHybrid(items as SnapshotItem[], query, {
    limit: 1,
    proposals: { behavior: false, time: false },
  });
  expect(limited.items).toEqual([first]);
  expect(limited.diagnostics.returned).toBe(1);
  expect(limited.diagnostics.authorized).toBe(2);
});

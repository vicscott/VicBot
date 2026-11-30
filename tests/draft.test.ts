import { expect, test } from "bun:test";
import {
  DRAFT_MAX_ENTRIES,
  DRAFT_MAX_TEXT,
  DRAFT_MAX_TOTAL_TEXT,
  DRAFT_TTL_MS,
  draftKey,
  parseDrafts,
  serializeDrafts,
  storedDraftDevice,
  type ComposerDraft,
  type DraftFile,
} from "../ui/draft";
import type { Attachment, Quote } from "../src/types";

const NOW = 1_800_000_000_000;
const DEVICE = "d1a2b3c4";

function attachment(id = "a0123456789", status: "ready" | "empty" = "ready"): Attachment {
  return {
    id,
    name: "paper.pdf",
    mime: "application/pdf",
    bytes: 1200,
    status,
    pages: 3,
    textChars: 900,
    textTruncated: false,
    createdAt: NOW - 1000,
    taskId: null,
    rootId: null,
    error: null,
    updatedAt: NOW - 1000,
  };
}

function file(id = "a0123456789"): DraftFile {
  return { name: "paper.pdf", size: 1200, attachment: attachment(id) };
}

const QUOTE: Quote = { rowId: 7, author: "host", taskId: "t0000000001", text: "earlier answer" };

function draft(extra: Partial<ComposerDraft> = {}): ComposerDraft {
  return { text: "unsent", quote: null, files: [], route: "", effort: "", cwd: "", browser: false, snapshot: false, updatedAt: NOW, ...extra };
}

test("draft keys separate Home, New conversation and each conversation", () => {
  expect(draftKey(null, false)).toBe("home");
  expect(draftKey(null, true)).toBe("new");
  expect(draftKey("t0000000001", false)).toBe("task:t0000000001");
});

test("a valid draft round-trips with quote, attachment and New-conversation options", () => {
  const drafts = new Map<string, ComposerDraft>([
    ["home", draft({ text: "home text" })],
    ["new", draft({ text: "new text", route: "explore", effort: "deep", cwd: "/tmp/work", browser: true, snapshot: true })],
    ["task:t0000000001", draft({ text: "in conversation", quote: QUOTE, files: [file()], updatedAt: NOW - 500 })],
  ]);
  const parsed = parseDrafts(serializeDrafts(DEVICE, drafts, NOW), DEVICE, NOW);
  expect(parsed.get("home")?.text).toBe("home text");
  expect(parsed.get("new")).toMatchObject({ route: "explore", effort: "deep", cwd: "/tmp/work", browser: true, snapshot: true });
  expect(parsed.get("task:t0000000001")).toMatchObject({ text: "in conversation", quote: QUOTE });
  expect(parsed.get("task:t0000000001")?.files[0]).toMatchObject({ name: "paper.pdf", size: 1200, attachment: { id: "a0123456789", status: "ready" } });
});

test("a draft from another device is not exposed", () => {
  const raw = serializeDrafts(DEVICE, new Map([["home", draft()]]), NOW);
  expect(parseDrafts(raw, "different", NOW).size).toBe(0);
  expect(parseDrafts(raw, "", NOW).size).toBe(0);
  expect(storedDraftDevice(raw)).toEqual({ device: DEVICE, count: 1 });
  expect(storedDraftDevice("not json")).toBeNull();
});

test("corrupt, wrong-version and wrong-shape records are discarded", () => {
  expect(parseDrafts("not json", DEVICE, NOW).size).toBe(0);
  expect(parseDrafts(JSON.stringify({ v: 2, device: DEVICE, drafts: { home: draft() } }), DEVICE, NOW).size).toBe(0);
  expect(parseDrafts(JSON.stringify({ v: 1, device: DEVICE, drafts: [] }), DEVICE, NOW).size).toBe(0);
  expect(parseDrafts(JSON.stringify({ v: 1, device: DEVICE, drafts: { "bad key": draft(), home: { text: 7 } } }), DEVICE, NOW).size).toBe(0);
});

test("stale and future-dated drafts are discarded", () => {
  const old = serializeDrafts(DEVICE, new Map([["home", draft({ updatedAt: NOW - DRAFT_TTL_MS - 1 })]]), NOW);
  expect(parseDrafts(old, DEVICE, NOW).size).toBe(0);
  const future = serializeDrafts(DEVICE, new Map([["home", draft({ updatedAt: NOW + 6 * 60 * 1000 })]]), NOW);
  expect(parseDrafts(future, DEVICE, NOW).size).toBe(0);
  const skew = serializeDrafts(DEVICE, new Map([["home", draft({ updatedAt: NOW + 4 * 60 * 1000 })]]), NOW);
  expect(parseDrafts(skew, DEVICE, NOW).size).toBe(1);
});

test("an oversized draft is dropped rather than truncated", () => {
  const raw = serializeDrafts(DEVICE, new Map([["home", draft({ text: "x".repeat(DRAFT_MAX_TEXT + 1) })]]), NOW);
  expect(parseDrafts(raw, DEVICE, NOW).size).toBe(0);
  const exact = serializeDrafts(DEVICE, new Map([["home", draft({ text: "x".repeat(DRAFT_MAX_TEXT) })]]), NOW);
  expect(parseDrafts(exact, DEVICE, NOW).get("home")?.text.length).toBe(DRAFT_MAX_TEXT);
});

test("imported files are bounded, deduplicated and limited to resumable states", () => {
  const files = Array.from({ length: 12 }, (_, i) => file(`a${String(i).padStart(10, "0")}`));
  const parsed = parseDrafts(serializeDrafts(DEVICE, new Map([["home", draft({ files })]]), NOW), DEVICE, NOW);
  expect(parsed.get("home")?.files.length).toBe(10);

  const duplicate = parseDrafts(
    serializeDrafts(DEVICE, new Map([["home", draft({ files: [file(), file()] })]]), NOW),
    DEVICE,
    NOW,
  );
  expect(duplicate.get("home")?.files.length).toBe(1);

  const pending = { ...attachment(), status: "pending" as const };
  const failed = { ...attachment("a9999999999"), status: "failed" as const };
  const invalid = { ...attachment("not-an-id") };
  const raw = JSON.stringify({
    v: 1,
    device: DEVICE,
    drafts: { home: { ...draft(), files: [{ name: "x", size: 1, attachment: pending }, { name: "y", size: 1, attachment: failed }, { name: "z", size: 1, attachment: invalid }] } },
  });
  const filtered = parseDrafts(raw, DEVICE, NOW).get("home");
  expect(filtered?.text).toBe("unsent");
  expect(filtered?.files).toEqual([]);
});

test("a quote is validated and its text is capped", () => {
  const long = parseDrafts(
    serializeDrafts(DEVICE, new Map([["home", draft({ quote: { ...QUOTE, text: "q".repeat(2500) } })]]), NOW),
    DEVICE,
    NOW,
  );
  expect(long.get("home")?.quote?.text.length).toBe(2000);
  const bad = JSON.stringify({ v: 1, device: DEVICE, drafts: { home: { ...draft(), quote: { rowId: 0, author: "person", taskId: null, text: "x" } } } });
  const withoutQuote = parseDrafts(bad, DEVICE, NOW).get("home");
  expect(withoutQuote?.text).toBe("unsent");
  expect(withoutQuote?.quote).toBeNull();
});

test("empty drafts and unknown options do not create recoverable state", () => {
  const empty = serializeDrafts(DEVICE, new Map([["home", draft({ text: "   ", route: "explore" })]]), NOW);
  expect(parseDrafts(empty, DEVICE, NOW).size).toBe(0);
  const options = parseDrafts(
    serializeDrafts(DEVICE, new Map([["new", draft({ route: "nonsense" as never, effort: "extreme" as never })]]), NOW),
    DEVICE,
    NOW,
  );
  expect(options.get("new")).toMatchObject({ route: "", effort: "" });
});

test("entry and total-text caps keep the newest drafts", () => {
  const many = new Map<string, ComposerDraft>();
  for (let i = 0; i < DRAFT_MAX_ENTRIES + 5; i += 1) {
    many.set(`task:t${String(i).padStart(10, "0")}`, draft({ text: `draft ${i}`, updatedAt: NOW - i }));
  }
  const parsed = parseDrafts(serializeDrafts(DEVICE, many, NOW), DEVICE, NOW);
  expect(parsed.size).toBe(DRAFT_MAX_ENTRIES);
  expect(parsed.has("task:t0000000000")).toBe(true);
  expect(parsed.has(`task:t${String(DRAFT_MAX_ENTRIES + 4).padStart(10, "0")}`)).toBe(false);

  const big = new Map<string, ComposerDraft>();
  for (let i = 0; i < 10; i += 1) big.set(`task:t${String(i).padStart(10, "0")}`, draft({ text: "x".repeat(30_000), updatedAt: NOW - i }));
  const capped = parseDrafts(serializeDrafts(DEVICE, big, NOW), DEVICE, NOW);
  expect([...capped.values()].reduce((n, d) => n + d.text.length, 0)).toBeLessThanOrEqual(DRAFT_MAX_TOTAL_TEXT);
  expect(capped.has("task:t0000000000")).toBe(true);
});

test("serialization prunes stale entries instead of preserving dead state", () => {
  const raw = serializeDrafts(DEVICE, new Map([
    ["home", draft({ updatedAt: NOW - DRAFT_TTL_MS - 1 })],
    ["new", draft({ text: "keep", updatedAt: NOW - 10 })],
  ]), NOW);
  const parsed = parseDrafts(raw, DEVICE, NOW);
  expect([...parsed.keys()]).toEqual(["new"]);
});

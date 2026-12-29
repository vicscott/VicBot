import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MEDIA_REPLY_LIMITS,
  createMediaReplier,
  mediaModelParts,
  type MediaAccess,
  type MediaCandidate,
  type MediaCandidateBase,
  type MediaDeliveryRecord,
  type MediaImage,
  type MediaImageReader,
  type MediaReplyLimits,
  type MediaScope,
} from "../src/media/reply";

// Synthetic only: a fresh home and memory directory, no database, network or real channel.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-media-reply-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-media-reply-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

afterAll(() => {
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
});

const BINDING = { device: "wecom-kf:user-1", conversation: "kf-conversation-1", taskId: "task-1" } as const;
const OTHER_BINDING = { device: "wecom-kf:user-2", conversation: "kf-conversation-2", taskId: "task-2" } as const;

type Target = { chat: string };

function accessOf(overrides: { device?: string; scope?: MediaScope; taskId?: string; parallel?: string } = {}): MediaAccess {
  return {
    actor: { device: overrides.device ?? BINDING.device, scope: overrides.scope ?? "standard" },
    ...(overrides.parallel !== undefined ? { parallel: overrides.parallel } : {}),
    taskId: overrides.taskId ?? BINDING.taskId,
  };
}

function sourceCandidate(
  code: string,
  title: string,
  overrides: Partial<MediaCandidateBase> = {},
): MediaCandidate {
  return {
    code,
    title,
    kind: "source",
    source: { id: `lib-${code}` },
    imageCount: 2,
    version: "v1",
    binding: { ...BINDING },
    ...overrides,
  };
}

function messageCandidate(
  code: string,
  title: string,
  rowId: number,
  overrides: Partial<MediaCandidateBase> = {},
): MediaCandidate {
  return {
    code,
    title,
    kind: "message",
    row: { id: rowId, taskId: BINDING.taskId },
    imageCount: 1,
    version: "m1",
    binding: { ...BINDING },
    ...overrides,
  };
}

function bytes(label: string): Uint8Array {
  return new TextEncoder().encode(label);
}

function imageMap(locator: string, ordinals: readonly number[], missing: readonly number[] = []): Map<string, Uint8Array | null> {
  const map = new Map<string, Uint8Array | null>();
  for (const ordinal of ordinals) {
    map.set(`${locator}:${ordinal}`, missing.includes(ordinal) ? null : bytes(`${locator}-${ordinal}`));
  }
  return map;
}

interface ReadCall {
  locator: string;
  ordinal: number;
  access: MediaAccess;
}

interface HarnessOptions {
  images?: Map<string, Uint8Array | null>;
  reader?: MediaImageReader;
  textOk?: boolean;
  imageOk?: (image: MediaImage) => boolean;
  now?: () => number;
  recordDelivery?: (record: MediaDeliveryRecord) => void | Promise<void>;
  limits?: MediaReplyLimits;
}

function harness(options: HarnessOptions = {}) {
  const reads: ReadCall[] = [];
  const texts: string[] = [];
  const images: MediaImage[] = [];
  const records: MediaDeliveryRecord[] = [];
  const reader: MediaImageReader = options.reader ?? {
    async readSourceImage(access, source, ordinal) {
      reads.push({ locator: `source:${source.id}`, ordinal, access });
      const value = options.images?.get(`source:${source.id}:${ordinal}`);
      return value ? { bytes: value, mime: "image/png", ordinal } : null;
    },
    async readMessageImage(access, row, ordinal) {
      reads.push({ locator: `message:${row.id}`, ordinal, access });
      const value = options.images?.get(`message:${row.id}:${ordinal}`);
      return value ? { bytes: value, mime: "image/png", ordinal } : null;
    },
  };
  const replier = createMediaReplier<Target>({
    reader,
    sendText: async (_target, text) => {
      texts.push(text);
      return options.textOk ?? true;
    },
    sendImage: async (_target, image) => {
      images.push(image);
      return options.imageOk ? options.imageOk(image) : true;
    },
    now: options.now,
    recordDelivery: async (record) => {
      records.push(record);
      await options.recordDelivery?.(record);
    },
    ...(options.limits ?? {}),
  });
  return { replier, reads, texts, images, records };
}

function sendInput(
  candidates: readonly MediaCandidate[],
  request: { target?: string | null; ordinals?: readonly number[] | null; all?: boolean; post?: "current" | "previous" },
  text?: string,
  overrides: { access?: MediaAccess; conversation?: string } = {},
) {
  return {
    access: overrides.access ?? accessOf(),
    conversation: overrides.conversation ?? BINDING.conversation,
    target: { chat: "chat-1" } as Target,
    candidates,
    request,
    ...(text !== undefined ? { text } : {}),
  };
}

describe("unified media parts and stable ordinals", () => {
  test("text comes first and images keep ascending original ordinals even when the request repeats them", async () => {
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 3 });
    const h = harness({ images: imageMap("source:lib-A", [1, 2, 3]) });

    const result = await h.replier.send(sendInput([candidate], { target: "A", ordinals: [3, 1, 3] }, "图集"));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(true);
    expect(result.sent.map((part) => part.type)).toEqual(["text", "image", "image"]);
    expect(result.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 3]);
    expect(h.reads.map((call) => call.ordinal)).toEqual([1, 3]);
    expect(h.texts).toEqual(["图集"]);
    expect(h.records).toHaveLength(1);
  });

  test("a missing middle position stays a numbered gap and is never filled by the next image", async () => {
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 3 });
    const h = harness({ images: imageMap("source:lib-A", [1, 2, 3], [2]) });

    const first = await h.replier.send(sendInput([candidate], { target: "A", all: true }));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.complete).toBe(false);
    expect(first.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 3]);
    expect(first.failed).toEqual([{ ordinal: 2, reason: "missing" }]);
    expect(h.replier.history(BINDING).current?.ordinals).toEqual([1, 3]);

    const beforeGap = h.reads.length;
    const gap = await h.replier.send(sendInput([], { ordinals: [2] }));
    expect(gap.ok).toBe(false);
    if (gap.ok) return;
    expect(gap.reason).toBe("missing");
    expect(gap.failed).toEqual([{ ordinal: 2, reason: "not-delivered" }]);
    expect(h.reads).toHaveLength(beforeGap);

    const again = await h.replier.send(sendInput([], { ordinals: [3] }));
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([3]);
    expect(h.reads.at(-1)?.ordinal).toBe(3);
  });

  test("an ordinal outside the post is reported without clamping to another image", async () => {
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 2 });
    const h = harness({ images: imageMap("source:lib-A", [1, 2]) });

    const result = await h.replier.send(sendInput([candidate], { target: "A", ordinals: [2, 5] }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(false);
    expect(result.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([2]);
    expect(result.failed).toEqual([{ ordinal: 5, reason: "missing" }]);
    expect(h.reads.map((call) => call.ordinal)).toEqual([2]);
  });

  test("all and explicit ordinals are mutually exclusive, and an empty selection asks for a number", async () => {
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 2 });
    const h = harness({ images: imageMap("source:lib-A", [1, 2]) });

    const exclusive = await h.replier.send(sendInput([candidate], { all: true, ordinals: [1] }));
    expect(exclusive.ok).toBe(false);
    if (exclusive.ok) return;
    expect(exclusive.reason).toBe("invalid-request");
    expect(h.reads).toEqual([]);

    const empty = await h.replier.send(sendInput([candidate], {}));
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.reason).toBe("ordinal-required");

    const all = await h.replier.send(sendInput([candidate], { target: "A", all: true }));
    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 2]);
  });

  test("a request larger than the reply ceiling is refused before reading", async () => {
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 12 });
    const h = harness({ images: imageMap("source:lib-A", [1, 12]), limits: { maxImagesPerReply: 2 } });

    const result = await h.replier.send(sendInput([candidate], { target: "A", all: true }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("too-many");
    expect(h.reads).toEqual([]);
  });
});

describe("candidate identity, expiry and same-name ambiguity", () => {
  test("two candidates with the same title require the code", async () => {
    const first = sourceCandidate("A", "同一标题");
    const second = sourceCandidate("B", "同一标题");
    const h = harness({ images: new Map([...imageMap("source:lib-A", [1]), ...imageMap("source:lib-B", [1])]) });

    const ambiguous = await h.replier.send(sendInput([first, second], { target: "同一标题", ordinals: [1] }));
    expect(ambiguous.ok).toBe(false);
    if (ambiguous.ok) return;
    expect(ambiguous.reason).toBe("same-name");
    expect(ambiguous.candidates.map((candidate) => candidate.code)).toEqual(["A", "B"]);
    expect(h.reads).toEqual([]);

    const coded = await h.replier.send(sendInput([first, second], { target: "B", ordinals: [1] }));
    expect(coded.ok).toBe(true);
    if (!coded.ok) return;
    expect(coded.candidate.code).toBe("B");
    expect(h.reads.at(-1)?.locator).toBe("source:lib-B");
  });

  test("an expired candidate is refused and an explicit target does not revive an expired delivered set", async () => {
    let clock = 1_700_000_000_000;
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 1 });
    const h = harness({ images: imageMap("source:lib-A", [1]), now: () => clock });

    clock += 10;
    const expiredCandidate = await h.replier.send(sendInput(
      [{ ...candidate, expiresAt: clock }],
      { target: "A", ordinals: [1] },
    ));
    expect(expiredCandidate.ok).toBe(false);
    if (expiredCandidate.ok) return;
    expect(expiredCandidate.reason).toBe("expired");
    expect(h.reads).toEqual([]);

    const delivered = await h.replier.send(sendInput([candidate], { target: "A", all: true }));
    expect(delivered.ok).toBe(true);
    clock += MEDIA_REPLY_LIMITS.historyTtlMs + 1;

    const staleSet = await h.replier.send(sendInput([], { ordinals: [1] }));
    expect(staleSet.ok).toBe(false);
    if (staleSet.ok) return;
    expect(staleSet.reason).toBe("expired");
    expect(h.reads).toHaveLength(1);

    // Re-reading the authorized candidate is explicit and does not reuse the expired set.
    const fresh = await h.replier.send(sendInput([candidate], { target: "A", ordinals: [1] }));
    expect(fresh.ok).toBe(true);
  });

  test("previous needs a delivered post, and the previous post expires with the recent set", async () => {
    let clock = 1_700_000_000_000;
    const images = new Map([
      ...imageMap("source:lib-A", [1, 2]),
      ...imageMap("source:lib-B", [1, 2]),
    ]);
    const h = harness({ images, now: () => clock });

    const none = await h.replier.send(sendInput([], { post: "previous", ordinals: [1] }));
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.reason).toBe("missing");

    await h.replier.send(sendInput([sourceCandidate("A", "帖子 A")], { target: "A", all: true }));
    await h.replier.send(sendInput([sourceCandidate("B", "帖子 B")], { target: "B", all: true }));
    clock += MEDIA_REPLY_LIMITS.historyTtlMs + 1;

    const expired = await h.replier.send(sendInput([], { post: "previous", ordinals: [1] }));
    expect(expired.ok).toBe(false);
    if (expired.ok) return;
    expect(expired.reason).toBe("expired");
  });
});

describe("previous post switching and sent-state", () => {
  test("the recent set follows the current post and toggles to the previous post without mixing", async () => {
    const images = new Map([
      ...imageMap("source:lib-A", [1, 2]),
      ...imageMap("source:lib-B", [1, 2]),
    ]);
    const h = harness({ images });

    const a = await h.replier.send(sendInput([sourceCandidate("A", "帖子 A")], { target: "A", all: true }));
    expect(a.ok).toBe(true);
    expect(h.replier.history(BINDING).current?.candidate.code).toBe("A");

    const b = await h.replier.send(sendInput([sourceCandidate("B", "帖子 B")], { target: "B", all: true }));
    expect(b.ok).toBe(true);
    expect(h.replier.history(BINDING).current?.candidate.code).toBe("B");
    expect(h.replier.history(BINDING).previous?.candidate.code).toBe("A");

    const currentRead = h.reads.length;
    const current = await h.replier.send(sendInput([], { ordinals: [1] }));
    expect(current.ok).toBe(true);
    if (!current.ok) return;
    expect(current.candidate.code).toBe("B");
    expect(h.reads.slice(currentRead).map((call) => call.locator)).toEqual(["source:lib-B"]);

    const beforePrevious = h.reads.length;
    const previous = await h.replier.send(sendInput([], { post: "previous", ordinals: [1, 2] }));
    expect(previous.ok).toBe(true);
    if (!previous.ok) return;
    expect(previous.candidate.code).toBe("A");
    expect(h.reads.slice(beforePrevious).map((call) => `${call.locator}:${call.ordinal}`)).toEqual([
      "source:lib-A:1",
      "source:lib-A:2",
    ]);
    expect(h.replier.history(BINDING).current?.candidate.code).toBe("A");
    expect(h.replier.history(BINDING).previous?.candidate.code).toBe("B");

    const back = await h.replier.send(sendInput([], { post: "previous", ordinals: [1] }));
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.candidate.code).toBe("B");
    expect(h.replier.history(BINDING).current?.candidate.code).toBe("B");
    expect(h.replier.history(BINDING).previous?.candidate.code).toBe("A");
  });

  test("a bare previous-post request resends the previous delivered set", async () => {
    const images = new Map([
      ...imageMap("source:lib-A", [1, 2]),
      ...imageMap("source:lib-B", [1, 2]),
    ]);
    const h = harness({ images });
    await h.replier.send(sendInput([sourceCandidate("A", "帖子 A")], { target: "A", all: true }));
    await h.replier.send(sendInput([sourceCandidate("B", "帖子 B")], { target: "B", all: true }));

    const previous = await h.replier.send(sendInput([], { post: "previous" }));

    expect(previous.ok).toBe(true);
    if (!previous.ok) return;
    expect(previous.candidate.code).toBe("A");
    expect(previous.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 2]);
    expect(h.replier.history(BINDING).current?.candidate.code).toBe("A");
    expect(h.replier.history(BINDING).previous?.candidate.code).toBe("B");
  });

  test("the history is partitioned by device, conversation, task and parallel lane", async () => {
    const candidate = sourceCandidate("A", "帖子 A");
    const h = harness({ images: imageMap("source:lib-A", [1]) });
    await h.replier.send(sendInput([candidate], { target: "A", ordinals: [1] }));

    expect(h.replier.history(BINDING).current?.candidate.code).toBe("A");
    expect(h.replier.history({ ...BINDING, device: OTHER_BINDING.device }).current).toBeNull();
    expect(h.replier.history({ ...BINDING, conversation: OTHER_BINDING.conversation }).current).toBeNull();
    expect(h.replier.history({ ...BINDING, taskId: OTHER_BINDING.taskId }).current).toBeNull();
    expect(h.replier.history({ ...BINDING, parallel: "lane-2" }).current).toBeNull();

    const mismatched = await h.replier.send(sendInput(
      [sourceCandidate("B", "帖子 B")],
      { target: "A", ordinals: [1] },
      undefined,
      { access: accessOf({ device: OTHER_BINDING.device, taskId: OTHER_BINDING.taskId }) },
    ));
    expect(mismatched.ok).toBe(false);
    if (mismatched.ok) return;
    expect(mismatched.reason).toBe("not-authorized");
  });

  test("a candidate from another device or conversation is not even shown as an option", async () => {
    const own = sourceCandidate("A", "自己的");
    const foreign = sourceCandidate("B", "别人的", { binding: { ...OTHER_BINDING } });
    const h = harness({ images: imageMap("source:lib-B", [1]) });

    const result = await h.replier.send(sendInput([own, foreign], { target: "B", ordinals: [1] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("not-authorized");
    expect(result.candidates.map((candidate) => candidate.code)).toEqual(["A"]);
    expect(h.reads).toEqual([]);

    const otherConversation = sourceCandidate("C", "别的会话", { binding: { ...BINDING, conversation: "other" } });
    const conversation = await h.replier.send(sendInput([own, otherConversation], { target: "C", ordinals: [1] }));
    expect(conversation.ok).toBe(false);
    if (conversation.ok) return;
    expect(conversation.reason).toBe("not-authorized");

    const parallel = sourceCandidate("D", "别的泳道", { binding: { ...BINDING, parallel: "lane-1" } });
    const lane = await h.replier.send(sendInput([own, parallel], { target: "D", ordinals: [1] }, undefined, {
      access: accessOf({ parallel: "lane-2" }),
    }));
    expect(lane.ok).toBe(false);
    if (lane.ok) return;
    expect(lane.reason).toBe("not-authorized");

    const notify = await h.replier.send(sendInput([own], { target: "A", ordinals: [1] }, undefined, {
      access: accessOf({ scope: "notify" }),
    }));
    expect(notify.ok).toBe(false);
    if (notify.ok) return;
    expect(notify.reason).toBe("not-authorized");
  });
});

describe("authorization and model boundary", () => {
  test("model-facing parts contain no locator, database id or path", () => {
    const candidate = sourceCandidate("A", "图集 A");
    const h = harness({ images: imageMap("source:lib-A", [1, 2]) });

    const resolved = h.replier.resolve(sendInput([candidate], { target: "A", all: true }, "两张图"));
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.plan.parts.some((part) => part.type === "image" && "locator" in part)).toBe(true);

    const model = mediaModelParts(resolved.plan.parts);
    expect(model).toEqual([
      { type: "text", text: "两张图" },
      { type: "image", ordinal: 1, candidateCode: "A" },
      { type: "image", ordinal: 2, candidateCode: "A" },
    ]);
    const serialized = JSON.stringify(model);
    expect(serialized).not.toContain("locator");
    expect(serialized).not.toContain("lib-A");
    expect(serialized).not.toContain("source");
  });

  test("extra model fields and path-like targets cannot replace the host locator", async () => {
    const candidate = sourceCandidate("A", "图集 A");
    const h = harness({ images: imageMap("source:lib-A", [1]) });
    const injected = {
      target: "A",
      ordinals: [1],
      sourceId: "lib-evil",
      rowId: 999,
      path: "/tmp/secret.png",
      locator: { kind: "source", source: { id: "lib-evil" }, version: "v1" },
    } as unknown as { target: string; ordinals: number[] };

    const resolved = h.replier.resolve(sendInput([candidate], injected));
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const part = resolved.plan.parts.find((item) => item.type === "image");
    expect(part).toEqual({
      type: "image",
      ordinal: 1,
      candidateCode: "A",
      locator: { kind: "source", source: { id: "lib-A" }, version: "v1" },
    });

    const path = await h.replier.send(sendInput([candidate], { target: "/tmp/secret.png", ordinals: [1] }));
    expect(path.ok).toBe(false);
    if (path.ok) return;
    expect(path.reason).toBe("not-authorized");

    const internalId = await h.replier.send(sendInput([candidate], { target: "lib-A", ordinals: [1] }));
    expect(internalId.ok).toBe(false);
    if (internalId.ok) return;
    expect(internalId.reason).toBe("not-authorized");
    expect(h.reads).toEqual([]);
  });

  test("a path-like candidate code is rejected before reading", async () => {
    const candidate = sourceCandidate("A/B", "坏代号");
    const h = harness({ images: imageMap("source:lib-A", [1]) });

    const result = await h.replier.send(sendInput([candidate], { target: "A/B", ordinals: [1] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid-candidate");
    expect(h.reads).toEqual([]);
  });

  test("a malformed access is a refusal rather than an exception", async () => {
    const candidate = sourceCandidate("A", "图集 A");
    const h = harness({ images: imageMap("source:lib-A", [1]) });

    const result = await h.replier.send({
      ...sendInput([candidate], { target: "A", ordinals: [1] }),
      access: undefined as unknown as MediaAccess,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid-access");
    expect(h.reads).toEqual([]);
  });
});

describe("actual sent parts", () => {
  test("the record contains only text and image parts the channel accepted", async () => {
    const candidate = sourceCandidate("A", "图集 A");
    const h = harness({
      images: imageMap("source:lib-A", [1, 2]),
      imageOk: (image) => image.ordinal !== 2,
    });

    const result = await h.replier.send(sendInput([candidate], { target: "A", all: true }, "这两张"));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(false);
    expect(result.sent).toHaveLength(2);
    expect(result.sent[0]).toEqual({ type: "text", text: "这两张" });
    expect(result.sent[1]).toMatchObject({
      type: "image",
      ordinal: 1,
      candidateCode: "A",
      version: "v1",
      mime: "image/png",
    });
    expect((result.sent[1] as { bytes: number }).bytes).toBeGreaterThan(0);
    expect(result.failed).toEqual([{ ordinal: 2, reason: "send-failed" }]);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toEqual(result.record);
    expect(h.replier.history(BINDING).current?.ordinals).toEqual([1]);

    const serialized = JSON.stringify(h.records[0]);
    expect(serialized).not.toContain("locator");
    expect(serialized).not.toContain("lib-A");
    expect(serialized).not.toContain("source:");
  });

  test("a failed text send prevents every image and claims nothing", async () => {
    const candidate = sourceCandidate("A", "图集 A");
    const h = harness({ images: imageMap("source:lib-A", [1]), textOk: false });

    const result = await h.replier.send(sendInput([candidate], { target: "A", ordinals: [1] }, "开头"));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("send-failed");
    expect(result.sent).toEqual([]);
    expect(result.record).toBeNull();
    expect(h.texts).toEqual(["开头"]);
    expect(h.images).toEqual([]);
    expect(h.reads).toEqual([]);
    expect(h.records).toEqual([]);
    expect(h.replier.history(BINDING).current).toBeNull();
  });

  test("the reader cannot renumber an image, return non-image bytes or hide a failure", async () => {
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 1 });
    const base = sendInput([candidate], { target: "A", ordinals: [1] });

    const wrongOrdinal = harness({
      reader: {
        async readSourceImage() {
          return { bytes: bytes("x"), mime: "image/png", ordinal: 2 };
        },
        async readMessageImage() {
          return null;
        },
      },
    });
    const stale = await wrongOrdinal.replier.send(base);
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.reason).toBe("stale");
    expect(stale.failed).toEqual([{ ordinal: 1, reason: "stale" }]);
    expect(wrongOrdinal.images).toEqual([]);

    const notImage = harness({
      reader: {
        async readSourceImage() {
          return { bytes: bytes("not-image"), mime: "text/plain", ordinal: 1 };
        },
        async readMessageImage() {
          return null;
        },
      },
    });
    const invalid = await notImage.replier.send(base);
    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;
    expect(invalid.reason).toBe("invalid-image");
    expect(notImage.images).toEqual([]);

    const throwing = harness({
      reader: {
        async readSourceImage() {
          throw new Error("storage unavailable");
        },
        async readMessageImage() {
          return null;
        },
      },
    });
    const unavailable = await throwing.replier.send(base);
    expect(unavailable.ok).toBe(false);
    if (unavailable.ok) return;
    expect(unavailable.reason).toBe("unavailable");
    expect(unavailable.failed).toEqual([{ ordinal: 1, reason: "unavailable" }]);
    expect(throwing.images).toEqual([]);
  });

  test("a recorder failure does not turn confirmed delivery into a false claim", async () => {
    const candidate = sourceCandidate("A", "图集 A");
    const h = harness({
      images: imageMap("source:lib-A", [1]),
      recordDelivery: () => {
        throw new Error("database unavailable");
      },
    });

    const result = await h.replier.send(sendInput([candidate], { target: "A", ordinals: [1] }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recorded).toBe(false);
    expect(result.record.sent).toHaveLength(1);
    expect(h.replier.history(BINDING).current?.ordinals).toEqual([1]);
  });

  test("a message candidate reads the host row and keeps the row id out of model parts", async () => {
    const candidate = messageCandidate("M", "截图", 42);
    const h = harness({ images: imageMap("message:42", [1]) });

    const resolved = h.replier.resolve(sendInput([candidate], { target: "M", ordinals: [1] }));
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.plan.locator).toEqual({ kind: "message", row: { id: 42, taskId: BINDING.taskId }, version: "m1" });
    expect(JSON.stringify(mediaModelParts(resolved.plan.parts))).not.toContain("42");

    const result = await h.replier.send(sendInput([candidate], { target: "M", ordinals: [1] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(h.reads[0]).toMatchObject({ locator: "message:42", ordinal: 1 });
  });
});

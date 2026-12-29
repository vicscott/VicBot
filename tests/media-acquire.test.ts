import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageDownloadResult, MediaSource } from "../src/media/acquire";

/**
 * Offline tests for source-image acquisition.
 *
 * Every address is synthetic, every response comes from an injected fetch, and every byte is a
 * fixture. Nothing here resolves a real host, opens a page or calls a model. The tests assert the
 * structural contract the host relies on: ordinals are source positions, failures have categories,
 * retries are bounded, successful originals reach the injected hook before recognition, and a
 * refill uses the stored source addresses without reading or re-saving the article.
 */

const ROOT = mkdtempSync(join(tmpdir(), "vicbot-media-acquire-"));
const SAVED = {
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
};
process.env.VICBOT_HOME = join(ROOT, "home");
process.env.VICBOT_MEMORY_DIR = join(ROOT, "memory");

const { acquireSourceImages, downloadImage, refillSourceImages, sourceImageUrls, sourceImageVersion } = await import("../src/media/acquire");
const { collectReadingImageEvidence } = await import("../src/reading-images");

afterAll(() => {
  if (SAVED.VICBOT_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = SAVED.VICBOT_HOME;
  if (SAVED.VICBOT_MEMORY_DIR === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = SAVED.VICBOT_MEMORY_DIR;
  rmSync(ROOT, { recursive: true, force: true });
});

type Reply =
  | Uint8Array
  | { status?: number; body?: string | Uint8Array; headers?: Record<string, string> }
  | Error;

function fixture(seed: number, length = 16): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < length; i += 1) bytes[i] = (seed + i) % 251;
  return bytes;
}

function sourceFor(images: readonly string[], title = "A synthetic image post"): MediaSource {
  return {
    id: "source-1",
    url: "https://example.org/posts/1",
    title,
    articleMetadata: {
      title,
      articleType: "image",
      images: [...images],
    },
  };
}

function network(handler: (url: URL, calls: number) => Reply) {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  return {
    calls,
    count: (path: string) => counts.get(path) ?? 0,
    request: async (input: string) => {
      const url = new URL(input);
      const call = (counts.get(url.pathname) ?? 0) + 1;
      counts.set(url.pathname, call);
      calls.push(url.pathname);
      const reply = handler(url, call);
      if (reply instanceof Error) throw reply;
      if (reply instanceof Uint8Array) return new Response(reply as unknown as BodyInit, { status: 200, headers: { "content-type": "image/png" } });
      return new Response((reply.body ?? "") as unknown as BodyInit, { status: reply.status ?? 200, headers: reply.headers });
    },
    lookup: async () => [{ address: "1.2.3.4" }],
  };
}

function imageReply(seed: number): Reply {
  return { body: fixture(seed), headers: { "content-type": "image/png" } };
}

function mustOk(result: ImageDownloadResult): Extract<ImageDownloadResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a download, got ${result.code}`);
  return result;
}

test("a network download is bounded by address, size and content type", async () => {
  const net = network(() => imageReply(1));
  const downloaded = mustOk(await downloadImage("https://images.example.test/a.png", {
    ordinal: 1,
    request: net.request,
    lookup: net.lookup,
    retryDelayMs: 0,
  }));
  expect(downloaded.mime).toBe("image/png");
  expect(downloaded.bytes).toEqual(fixture(1));
  expect(downloaded.attempts).toBe(1);

  const unsafe = await downloadImage("http://images.example.test/a.png", { lookup: net.lookup });
  expect(unsafe.ok).toBe(false);
  if (!unsafe.ok) expect(unsafe.code).toBe("unsafe-url");

  const blocked = await downloadImage("https://private.example.test/a.png", {
    request: net.request,
    lookup: async () => [{ address: "10.0.0.1" }],
  });
  expect(blocked.ok).toBe(false);
  if (!blocked.ok) expect(blocked.code).toBe("blocked");
});

test("redirects are refused without a second request", async () => {
  const net = network(() => ({ status: 302, headers: { location: "https://images.example.test/elsewhere.png" } }));
  const result = await downloadImage("https://images.example.test/a.png", {
    request: net.request,
    lookup: net.lookup,
    retryDelayMs: 0,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe("redirect");
  expect(net.calls).toEqual(["/a.png"]);
});

test("only transient failures are retried, and the retry count is bounded", async () => {
  const transient = network((_url, call) => (call < 3 ? { status: 503 } : imageReply(2)));
  const recovered = mustOk(await downloadImage("https://images.example.test/retry.png", {
    request: transient.request,
    lookup: transient.lookup,
    retryDelayMs: 0,
  }));
  expect(recovered.attempts).toBe(3);
  expect(transient.count("/retry.png")).toBe(3);

  const permanent = network(() => ({ status: 404 }));
  const notFound = await downloadImage("https://images.example.test/missing.png", {
    request: permanent.request,
    lookup: permanent.lookup,
    retryDelayMs: 0,
  });
  expect(notFound.ok).toBe(false);
  if (!notFound.ok) {
    expect(notFound.code).toBe("not-found");
    expect(notFound.attempts).toBe(1);
    expect(notFound.retryable).toBe(false);
  }

  const exhausted = network(() => ({ status: 500 }));
  const failed = await downloadImage("https://images.example.test/down.png", {
    request: exhausted.request,
    lookup: exhausted.lookup,
    retryDelayMs: 0,
  });
  expect(failed.ok).toBe(false);
  if (!failed.ok) {
    expect(failed.code).toBe("http");
    expect(failed.attempts).toBe(3);
    expect(failed.retryable).toBe(true);
  }
});

test("a sign-in prompt is reported only when the response proves one", async () => {
  const login = network(() => ({ status: 401, body: "请先登录后查看", headers: { "content-type": "text/html" } }));
  const loginResult = await downloadImage("https://images.example.test/login.png", {
    request: login.request,
    lookup: login.lookup,
    retryDelayMs: 0,
  });
  expect(loginResult.ok).toBe(false);
  if (!loginResult.ok) expect(loginResult.code).toBe("login-required");

  const forbidden = network(() => ({ status: 403, body: "forbidden", headers: { "content-type": "text/plain" } }));
  const refused = await downloadImage("https://images.example.test/forbidden.png", {
    request: forbidden.request,
    lookup: forbidden.lookup,
    retryDelayMs: 0,
  });
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.code).toBe("unauthorized");

  const html = network(() => ({ status: 200, body: "<html>please sign in to continue</html>", headers: { "content-type": "text/html" } }));
  const wall = await downloadImage("https://images.example.test/wall.png", {
    request: html.request,
    lookup: html.lookup,
    retryDelayMs: 0,
  });
  expect(wall.ok).toBe(false);
  if (!wall.ok) expect(wall.code).toBe("login-required");
});

test("an unknown loader error keeps its category and never echoes the address or a signature", async () => {
  const result = await downloadImage("https://images.example.test/a.png?xsec_token=SECRET-TOKEN&sign=PRIVATE", {
    attempts: 3,
    retryDelayMs: 0,
    loader: async () => {
      throw new Error("upstream failed at https://images.example.test/a.png?xsec_token=SECRET-TOKEN&sign=PRIVATE");
    },
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe("unknown");
    expect(result.attempts).toBe(1);
    expect(result.reason).not.toContain("SECRET-TOKEN");
    expect(result.reason).not.toContain("PRIVATE");
    expect(result.reason).not.toContain("https://");
  }
});

test("nine and ten source images keep their ordinal order; an eleventh is skipped", async () => {
  for (const count of [9, 10]) {
    const urls = Array.from({ length: count }, (_, i) => `https://images.example.test/n${count}-${i + 1}.png`);
    const net = network((url) => imageReply(Number(/(\d+)\.png$/.exec(url.pathname)?.[1] ?? 0)));
    const stored: number[] = [];
    const acquisition = await acquireSourceImages(sourceFor(urls), {
      onImage: (_source, image) => { stored.push(image.ordinal); },
      request: net.request,
      lookup: net.lookup,
      retryDelayMs: 0,
    });
    expect(acquisition.stored.map(item => item.ordinal)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(stored).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(acquisition.skipped).toBe(0);
    expect(acquisition.failures).toEqual([]);
  }

  const urls = Array.from({ length: 11 }, (_, i) => `https://images.example.test/eleven-${i + 1}.png`);
  const net = network((url) => imageReply(Number(/(\d+)\.png$/.exec(url.pathname)?.[1] ?? 0)));
  const acquisition = await acquireSourceImages(sourceFor(urls), {
    onImage: () => {},
    request: net.request,
    lookup: net.lookup,
    retryDelayMs: 0,
  });
  expect(acquisition.stored).toHaveLength(10);
  expect(acquisition.skipped).toBe(1);
  expect(acquisition.requested).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
  expect(net.calls).toHaveLength(10);
});

test("mixed failures keep gaps and order instead of renumbering later images", async () => {
  const urls = Array.from({ length: 10 }, (_, i) => `https://images.example.test/m${i + 1}.png`);
  const net = network((url) => {
    const ordinal = Number(/m(\d+)\.png$/.exec(url.pathname)?.[1] ?? 0);
    if (ordinal === 2) return { status: 500 };
    if (ordinal === 3) return { status: 404 };
    if (ordinal === 4) return { status: 200, body: "<html>not an image</html>", headers: { "content-type": "text/html" } };
    if (ordinal === 5) return { status: 302, headers: { location: "https://images.example.test/elsewhere.png" } };
    if (ordinal === 6) return { body: fixture(6, 40), headers: { "content-type": "image/png" } };
    if (ordinal === 7) return { status: 401, body: "请先登录后查看", headers: { "content-type": "text/html" } };
    if (ordinal === 8) return { status: 403, body: "forbidden", headers: { "content-type": "text/plain" } };
    return imageReply(ordinal);
  });
  const stored: number[] = [];
  const acquisition = await acquireSourceImages(sourceFor(urls), {
    onImage: (_source, image) => { stored.push(image.ordinal); },
    request: net.request,
    lookup: net.lookup,
    retryDelayMs: 0,
    maxBytes: 24,
  });
  expect(acquisition.stored.map(item => item.ordinal)).toEqual([1, 9, 10]);
  expect(stored).toEqual([1, 9, 10]);
  expect(acquisition.failures.map(item => item.ordinal)).toEqual([2, 3, 4, 5, 6, 7, 8]);
  const codes = new Map(acquisition.failures.map(item => [item.ordinal, item.code]));
  expect(codes.get(2)).toBe("http");
  expect(codes.get(3)).toBe("not-found");
  expect(codes.get(4)).toBe("not-image");
  expect(codes.get(5)).toBe("redirect");
  expect(codes.get(6)).toBe("too-large");
  expect(codes.get(7)).toBe("login-required");
  expect(codes.get(8)).toBe("unauthorized");
  expect(acquisition.loginRequired).toBe(true);
  expect(acquisition.loginOrdinals).toEqual([7]);
  expect(net.count("/m2.png")).toBe(3);
  expect(net.count("/m3.png")).toBe(1);
  expect(acquisition.note).not.toContain("https://");
  expect(acquisition.note).not.toContain("SECRET");
});

test("a successful original reaches the host hook before vision, even when recognition fails", async () => {
  const urls = ["https://images.example.test/v1.png", "https://images.example.test/v2.png"];
  const net = network((url) => imageReply(Number(/v(\d+)\.png$/.exec(url.pathname)?.[1] ?? 0)));
  const events: string[] = [];
  const saved = new Map<number, Uint8Array>();
  const coverage = await collectReadingImageEvidence({
    urls,
    language: "zh",
    sectionName: "xhs:image",
    acquire: (url, ordinal) => downloadImage(url, {
      ordinal,
      request: net.request,
      lookup: net.lookup,
      retryDelayMs: 0,
    }),
    onImage: (_url, image) => {
      events.push(`store:${image.ordinal}`);
      saved.set(image.ordinal, image.bytes);
    },
    vision: async () => {
      events.push("vision");
      throw new Error("vision unavailable");
    },
  });
  expect(events).toEqual(["store:1", "store:2", "vision"]);
  expect(saved.get(1)).toEqual(fixture(1));
  expect(saved.get(2)).toEqual(fixture(2));
  expect(coverage.acquired).toBe(2);
  expect(coverage.acquisitionFailures).toBe(0);
  expect(coverage.recognitionFailures).toBe(2);
  expect(coverage.failures.map(item => [item.ordinal, item.stage, item.code])).toEqual([
    [1, "recognition", "recognition"],
    [2, "recognition", "recognition"],
  ]);
  expect(coverage.note).toContain("识别失败 2 张");
});

test("the reading pipeline hands each successful original to the injected host hook before vision fails", async () => {
  const { prepareArticleReading } = await import("../src/article-intake");
  const { startSourceReading } = await import("../src/reading-task");
  const { saveXhsShare } = await import("../src/social/xhs");
  const { db, Store, useStore } = await import("../src/store");
  useStore(new Store(":memory:"));

  const noteId = "6578abcdef0123456789abcd";
  const full = `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=SECRET-TOKEN&xsec_source=pc_share`;
  const images = [
    "https://sns-webpic-qc.xhscdn.com/2026/hook-a.jpg",
    "https://sns-webpic-qc.xhscdn.com/2026/hook-b.jpg",
  ];
  const saved = saveXhsShare({ url: full, title: "带图笔记", text: "分享文字" }, { actor: { device: "test" } });
  const started = startSourceReading({
    url: full,
    kind: "xiaohongshu",
    title: "带图笔记",
    text: "分享文字",
    language: "zh",
    delivery: "read-and-remember",
    actor: { device: "test", scope: "standard" },
    sourceId: saved.item.id,
    reader: async (url) => ({ status: "ok", url, noteId, title: "带图笔记", body: "正文", images }),
  });
  const captured: Array<{ ordinal: number; mime: string; bytes: Uint8Array }> = [];
  const prepared = await prepareArticleReading(db().task(started.task.id)!, {
    reader: async (url) => ({ status: "ok", url, noteId, title: "带图笔记", body: "正文", images }),
    image: async (url) => fixture(url === images[0] ? 11 : 12),
    vision: async () => {
      throw new Error("vision unavailable");
    },
    onImage: (_source, image) => {
      captured.push({ ordinal: image.ordinal, mime: image.mime, bytes: image.bytes });
    },
  });
  expect(captured.map(item => item.ordinal)).toEqual([1, 2]);
  expect(captured[0]!.bytes).toEqual(fixture(11));
  expect(captured[1]!.bytes).toEqual(fixture(12));
  expect(captured.map(item => item.mime)).toEqual(["image/png", "image/png"]);
  expect(prepared.task.meta.articlePrepared).toBe("1");
  const failures = JSON.parse(String(prepared.task.meta.readingImageFailures ?? "[]")) as Array<{ ordinal: number; stage: string; code: string }>;
  expect(failures.map(item => [item.ordinal, item.stage, item.code])).toEqual([
    [1, "recognition", "recognition"],
    [2, "recognition", "recognition"],
  ]);
  expect(String(prepared.task.meta.readingImageFailures)).not.toContain("SECRET-TOKEN");
  const source = db().savedSource(saved.item.id)!;
  expect(source.articleMetadata?.images).toEqual(images);
  expect(source.articleEvidence?.[0]?.section).toBe("xhs:body");
});

test("ten images with one acquisition gap keep the other nine in order", async () => {
  const urls = Array.from({ length: 10 }, (_, i) => `https://images.example.test/t${i + 1}.png`);
  const net = network((url) => {
    const ordinal = Number(/t(\d+)\.png$/.exec(url.pathname)?.[1] ?? 0);
    return ordinal === 4 ? { status: 404 } : imageReply(ordinal);
  });
  const coverage = await collectReadingImageEvidence({
    urls,
    language: "en",
    acquire: (url, ordinal) => downloadImage(url, {
      ordinal,
      request: net.request,
      lookup: net.lookup,
      retryDelayMs: 0,
    }),
    onImage: () => {},
    vision: async (images) => images.map(bytes => `text-${bytes[8]}`),
  });
  expect(coverage.total).toBe(10);
  expect(coverage.acquired).toBe(9);
  expect(coverage.downloadFailures).toBe(1);
  expect(coverage.acquisitionFailures).toBe(1);
  expect(coverage.recognitionFailures).toBe(0);
  expect(coverage.sections.map(section => section.section)).toEqual([
    "image 1 (vision)",
    "image 2 (vision)",
    "image 3 (vision)",
    "image 5 (vision)",
    "image 6 (vision)",
    "image 7 (vision)",
    "image 8 (vision)",
    "image 9 (vision)",
    "image 10 (vision)",
  ]);
  expect(coverage.failures.map(item => [item.ordinal, item.stage, item.code])).toEqual([[4, "acquisition", "not-found"]]);
});

test("refill downloads only missing ordinals from the saved source and never reads the article again", async () => {
  const urls = Array.from({ length: 4 }, (_, i) => `https://images.example.test/r${i + 1}.png`);
  const source = sourceFor(urls);
  const net = network((url) => imageReply(Number(/r(\d+)\.png$/.exec(url.pathname)?.[1] ?? 0)));
  const stored: number[] = [];
  const acquisition = await refillSourceImages(source, {
    ordinals: [4, 2],
    stored: [1, 3],
    onImage: (_source, image) => { stored.push(image.ordinal); },
    request: net.request,
    lookup: net.lookup,
    retryDelayMs: 0,
  });
  expect(acquisition.requested).toEqual([2, 4]);
  expect(acquisition.present).toEqual([1, 3]);
  expect(acquisition.images.map(item => [item.ordinal, item.status])).toEqual([
    [1, "present"],
    [2, "stored"],
    [3, "present"],
    [4, "stored"],
  ]);
  expect(acquisition.stored.map(item => item.ordinal)).toEqual([2, 4]);
  expect(stored).toEqual([2, 4]);
  expect(net.calls).toEqual(["/r2.png", "/r4.png"]);
  expect(source.articleMetadata?.images).toEqual(urls);
});

test("refill accepts an async stored check and reports an invalid position without fetching", async () => {
  const source = sourceFor(["https://images.example.test/s1.png", "https://images.example.test/s2.png"]);
  const net = network(() => imageReply(1));
  const result = await refillSourceImages(source, {
    ordinals: [0, 1, 3],
    isStored: async (ordinal) => ordinal === 1,
    onImage: () => {},
    request: net.request,
    lookup: net.lookup,
    retryDelayMs: 0,
  });
  expect(result.images.map(item => [item.ordinal, item.status])).toEqual([
    [0, "failed"],
    [1, "present"],
    [2, "skipped"],
    [3, "failed"],
  ]);
  expect(result.failures.map(item => [item.ordinal, item.code])).toEqual([[0, "ordinal"], [3, "ordinal"]]);
  expect(net.calls).toEqual([]);
});

test("cancellation and a changed source stop acquisition before the next hook", async () => {
  const source = sourceFor([
    "https://images.example.test/c1.png",
    "https://images.example.test/c2.png",
    "https://images.example.test/c3.png",
  ]);
  let loaded = 0;
  const stored: number[] = [];
  const cancelled = await acquireSourceImages(source, {
    onImage: (_source, image) => { stored.push(image.ordinal); },
    loader: async () => { loaded += 1; return fixture(loaded); },
    active: () => loaded < 2,
    retryDelayMs: 0,
  });
  expect(stored).toEqual([1]);
  expect(loaded).toBe(2);
  expect(cancelled.cancelled).toBe(true);
  expect(cancelled.failures.map(item => [item.ordinal, item.code])).toEqual([[2, "cancelled"]]);

  let checks = 0;
  const changed = await acquireSourceImages(source, {
    onImage: (_source, image) => { stored.push(image.ordinal); },
    loader: async () => fixture(1),
    current: () => {
      checks += 1;
      return checks <= 2 ? source : { ...source, title: "replaced while acquiring" };
    },
    retryDelayMs: 0,
  });
  expect(changed.stored.map(item => item.ordinal)).toEqual([1]);
  expect(changed.failures.map(item => [item.ordinal, item.code])).toEqual([[2, "source-changed"]]);
});

test("the source version ignores evidence writes and changes with identity, metadata and image order", () => {
  const source = sourceFor(["https://images.example.test/a.png", "https://images.example.test/b.png"]);
  const first = sourceImageVersion(source);
  const afterReading = sourceImageVersion({
    ...source,
    updatedAt: 999,
    articleEvidence: [{ id: "e1", section: "xhs:image 1 (vision)", text: "a description", sourceUrl: source.url }],
    articleContentPath: "memory/articles/x.txt",
    articleUnderstanding: { status: "complete" },
  } as MediaSource);
  expect(afterReading).toBe(first);

  expect(sourceImageVersion({ ...source, title: "A different title" })).not.toBe(first);
  expect(sourceImageVersion({ ...source, url: "https://example.org/posts/2" })).not.toBe(first);
  expect(sourceImageVersion({
    ...source,
    articleMetadata: { ...source.articleMetadata, images: ["https://images.example.test/b.png", "https://images.example.test/a.png"] },
  })).not.toBe(first);
});

test("source image addresses are deduplicated, https-only and bounded to the first ten by acquisition", () => {
  expect(sourceImageUrls({
    id: "s",
    url: "https://example.org/post",
    articleMetadata: {
      images: [
        "https://images.example.test/a.png",
        "http://images.example.test/b.png",
        "https://user:x@images.example.test/c.png",
        "https://images.example.test/a.png",
        "https://images.example.test/d.png",
      ],
    },
  })).toEqual(["https://images.example.test/a.png", "https://images.example.test/d.png"]);
});

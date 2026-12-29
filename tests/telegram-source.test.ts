import { beforeEach, describe, expect, test } from "bun:test";
import { Store, useStore } from "../src/store";
import {
  addTelegramSource,
  addTelegramUserDialog,
  canonicalTelegramChannel,
  classifyTelegramPost,
  compareTelegramItems,
  extractPostItems,
  fetchTelegramPublicChannel,
  listTelegramSources,
  parseTelegramPublicPage,
  persistTelegramUserRead,
  refreshTelegramSource,
  removeTelegramSource,
  telegramSourceView,
  type FetchLike,
} from "../src/telegram-source";
import { readAuthorizedUserSource, USER_READ_DEPENDENCY } from "../src/telegram-user-read";

const NOW = Date.parse("2026-02-01T12:00:00Z");

const channelPage = (posts: string): string => `<html><head><meta property="og:title" content="Gemini Pro 公告"></head><body>
<div class="tgme_channel_info_header_title"><span>Gemini Pro 公告</span></div>
<div class="tgme_widget_message_wrap"><div class="tgme_widget_message text_not_supported_wrap" data-post="geminipro18/4128">
  <div class="tgme_widget_message_text js-message_text" dir="auto">补货通知<br>Gemini Plus 12 Months 1.48 USD<br>下单 https://t.me/geminiprosub_bot?start=item_386</div>
  <time datetime="2025-11-02T10:24:00+00:00"></time>
</div></div>
<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="geminipro18/4137">
  <div class="tgme_widget_message_text js-message_text" dir="auto">限时促销：Gemini Plus 12 Months 1.34 USD<br>商品入口 https://t.me/geminiprosub_bot?start=item_386</div>
  <time datetime="2025-11-05T08:00:00+00:00"></time>
</div></div>
${posts}
</body></html>`;

const newerPost = `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="geminipro18/4140">
  <div class="tgme_widget_message_text js-message_text">Gemini Plus 12 Months 1.34 USD<br>Gemini Pro 12 Months 2.50 USD</div>
  <time datetime="2025-11-08T09:30:00+00:00"></time>
</div></div>`;

function htmlFetch(html: string): FetchLike {
  return async (input) => {
    expect(input).toBe("https://t.me/s/geminipro18");
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  };
}

beforeEach(() => {
  useStore(new Store(":memory:"));
});

describe("public channel links", () => {
  test("all public spellings name one source, and numeric or arbitrary hosts are refused", () => {
    for (const raw of ["geminipro18", "@geminipro18", "https://t.me/geminipro18", "https://t.me/s/geminipro18", "t.me/geminipro18"]) {
      expect(canonicalTelegramChannel(raw)).toEqual({ handle: "geminipro18", url: "https://t.me/geminipro18" });
    }
    expect(() => canonicalTelegramChannel("123456789")).toThrow(/public @channel/);
    expect(() => canonicalTelegramChannel("https://example.com/channel")).toThrow(/public @name/);
  });

  test("the same channel is stored once", () => {
    const first = addTelegramSource("https://t.me/geminipro18", { now: NOW });
    const second = addTelegramSource("@geminipro18", { now: NOW + 1 });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.source.id).toBe(first.source.id);
    expect(listTelegramSources()).toHaveLength(1);
  });
});

describe("public preview parsing", () => {
  test("reads post time, category, item label, price and product entry from the preview HTML", () => {
    const parsed = parseTelegramPublicPage(channelPage(""), "geminipro18");
    expect(parsed.title).toBe("Gemini Pro 公告");
    expect(parsed.posts).toHaveLength(2);
    const [latestPost, olderPost] = parsed.posts;
    expect(latestPost!.postId).toBe("4137");
    expect(latestPost!.publishedAt).toBe(Date.parse("2025-11-05T08:00:00Z"));
    expect(latestPost!.category).toBe("promotion");
    expect(latestPost!.items[0]).toMatchObject({ label: "Gemini Plus 12 Months", price: 1.34, currency: "USD" });
    expect(olderPost!.postId).toBe("4128");
    expect(olderPost!.url).toBe("https://t.me/geminipro18/4128");
    expect(olderPost!.publishedAt).toBe(Date.parse("2025-11-02T10:24:00Z"));
    expect(olderPost!.category).toBe("stock");
    expect(olderPost!.items).toHaveLength(1);
    expect(olderPost!.items[0]).toMatchObject({ label: "Gemini Plus 12 Months", price: 1.48, currency: "USD", productRef: "item_386", productUrl: "https://t.me/geminiprosub_bot?start=item_386" });
  });

  test("a post is an announcement or stock claim, never a real-time inventory assertion", () => {
    expect(classifyTelegramPost("补货了，Gemini Plus 有货")).toBe("stock");
    expect(classifyTelegramPost("双十一促销，上新")).toBe("promotion");
    expect(classifyTelegramPost("今晚维护，暂停发货")).toBe("announcement");
  });

  test("a bare number is not a price and unlabelled numbers do not become items", () => {
    expect(extractPostItems("12 Months 1.48 386")).toEqual([]);
    expect(extractPostItems("Gemini Plus 12 Months $1.48")).toEqual([
      { key: "gemini plus 12 months", label: "Gemini Plus 12 Months", price: 1.48, currency: "USD", productRef: null, productUrl: null },
    ]);
  });

  test("a real post separates the product line from the price line and keeps the button's product link", () => {
    // Shape taken from the public preview: the product is its own line, “Price:” is the next, and
    // `?start=item_386` lives in the button outside the message text.
    const html = `<div class="tgme_widget_message" data-post="geminipro18/4128">
      <div class="tgme_widget_message_text"><b>🔥 Restocked!</b><br/><br/>✨ Gemini Plus 12 Months<br/><br/>💵 <b>Price:</b> 1.48 USD</div>
      <a href="https://t.me/geminiprosub_bot?start=item_386">Open Product</a>
      <time datetime="2026-12-15T19:15:13+00:00"></time>
    </div>`;
    const parsed = parseTelegramPublicPage(html, "geminipro18");
    expect(parsed.posts).toHaveLength(1);
    expect(parsed.posts[0]!.category).toBe("stock");
    expect(parsed.posts[0]!.items).toEqual([
      { key: "gemini plus 12 months", label: "Gemini Plus 12 Months", price: 1.48, currency: "USD", productRef: "item_386", productUrl: "https://t.me/geminiprosub_bot?start=item_386" },
    ]);
  });
});

describe("refresh and price history", () => {
  test("first refresh stores posts, items and prices; a repeat skips the same posts", async () => {
    const source = addTelegramSource("https://t.me/s/geminipro18", { now: NOW }).source;
    const config = { fetch: htmlFetch(channelPage("")), now: () => NOW + 1_000 };
    const first = await refreshTelegramSource(source.id, config);
    expect(first.addedPosts).toBe(2);
    expect(first.skippedPosts).toBe(0);
    expect(first.recordedPrices).toBe(2);
    expect(first.source.title).toBe("Gemini Pro 公告");
    expect(first.source.postCount).toBe(2);
    expect(first.source.items).toHaveLength(1);
    expect(first.source.items[0]!.latest).toMatchObject({ price: 1.34, currency: "USD", postId: "4137" });
    expect(first.source.items[0]!.history.map((p) => p.price)).toEqual([1.34, 1.48]);
    expect(first.source.items[0]!.latest!.publishedAt).toBe(Date.parse("2025-11-05T08:00:00Z"));

    const second = await refreshTelegramSource(source.id, { fetch: htmlFetch(channelPage("")), now: () => NOW + 2_000 });
    expect(second.addedPosts).toBe(0);
    expect(second.skippedPosts).toBe(2);
    expect(second.recordedPrices).toBe(0);
    expect(second.source.items[0]!.history).toHaveLength(2);
  });

  test("a new post adds only new prices and keeps the channel's own post time", async () => {
    const source = addTelegramSource("geminipro18", { now: NOW }).source;
    await refreshTelegramSource(source.id, { fetch: htmlFetch(channelPage("")), now: () => NOW + 1_000 });
    const next = await refreshTelegramSource(source.id, { fetch: htmlFetch(channelPage(newerPost)), now: () => NOW + 2_000 });
    expect(next.addedPosts).toBe(1);
    expect(next.recordedPrices).toBe(1);
    const view = telegramSourceView(source.id)!;
    expect(view.postCount).toBe(3);
    expect(view.items.map((item) => item.key).sort()).toEqual(["gemini plus 12 months", "gemini pro 12 months"]);
    const plus = view.items.find((item) => item.key === "gemini plus 12 months")!;
    // The duplicate 1.34 in post 4140 is not another price observation.
    expect(plus.history.map((p) => p.price)).toEqual([1.34, 1.48]);
    const pro = view.items.find((item) => item.key === "gemini pro 12 months")!;
    expect(pro.latest).toMatchObject({ price: 2.5, postId: "4140", publishedAt: Date.parse("2025-11-08T09:30:00Z") });
  });

  test("removing a source removes its posts, items and prices", async () => {
    const source = addTelegramSource("geminipro18", { now: NOW }).source;
    await refreshTelegramSource(source.id, { fetch: htmlFetch(channelPage("")), now: () => NOW });
    expect(removeTelegramSource(source.id)).toBe(true);
    expect(telegramSourceView(source.id)).toBeNull();
    expect(listTelegramSources()).toEqual([]);
  });

  test("a redirect, a non-HTML body and an oversized page are refused", async () => {
    const source = addTelegramSource("geminipro18", { now: NOW }).source;
    const redirect: FetchLike = async () => new Response(null, { status: 302, headers: { location: "https://example.com/" } });
    await expect(refreshTelegramSource(source.id, { fetch: redirect, now: () => NOW })).rejects.toThrow(/redirected/);
    const notHtml: FetchLike = async () => new Response("{}", { headers: { "content-type": "application/json" } });
    await expect(refreshTelegramSource(source.id, { fetch: notHtml, now: () => NOW })).rejects.toThrow(/non-HTML/);
    const huge: FetchLike = async () => new Response("x", { headers: { "content-type": "text/html", "content-length": String(3 * 1024 * 1024) } });
    await expect(refreshTelegramSource(source.id, { fetch: huge, now: () => NOW })).rejects.toThrow(/2 MiB/);
    const view = telegramSourceView(source.id)!;
    expect(view.lastError).toContain("2 MiB");
    expect(view.postCount).toBe(0);
  });
});

describe("reading the person's own selected source", () => {
  test("the public reader never touches a user-selected source", async () => {
    const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Gemini Pro 公告", now: NOW }).source;
    expect(source.kind).toBe("user-read");
    expect(source.consentedAt).toBe(NOW);
    await expect(refreshTelegramSource(source.id, { fetch: htmlFetch(channelPage("")), now: () => NOW })).rejects.toThrow(/cannot be fetched by the public reader/);
  });

  test("a dialog selected without an account read names the dependency, not a guessed session", async () => {
    const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Gemini Pro 公告", now: NOW }).source;
    expect(source.peerId).toBe("-1001234567890");
    await expect(readAuthorizedUserSource(source.id)).rejects.toThrow(USER_READ_DEPENDENCY);
  });

  test("a selected dialog reads only that dialog through the official client seam", async () => {
    const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Gemini Pro 公告", username: "geminipro18", now: NOW }).source;
    const seen: string[] = [];
    const read = await readAuthorizedUserSource(source.id, {
      read: async (peerId) => {
        seen.push(peerId);
        return { title: "Gemini Pro 公告", posts: [{ postId: "4128", text: "Gemini Plus 12 Months 1.48 USD", publishedAt: Date.parse("2025-11-02T10:24:00Z") }] };
      },
    });
    expect(seen).toEqual(["-1001234567890"]);
    expect(read.posts).toHaveLength(1);
    expect(read.peerId).toBe("-1001234567890");
    expect(read.posts[0]!.publishedAt).toBe(Date.parse("2025-11-02T10:24:00Z"));
  });

  test("a public channel is not readable as a user source", async () => {
    const source = addTelegramSource("geminipro18", { now: NOW }).source;
    await expect(readAuthorizedUserSource(source.id, {})).rejects.toThrow(/not an authorised user-account source/);
  });
});

test("public reads use the global fetch path the daemon configures for proxies", async () => {
  const original = globalThis.fetch;
  const seen: { url: string; redirect?: RequestRedirect }[] = [];
  const oldProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://127.0.0.1:7897";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, redirect: init?.redirect });
    return new Response(channelPage(""), { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  try {
    const parsed = await fetchTelegramPublicChannel("geminipro18");
    expect(parsed.posts.length).toBe(2);
    expect(seen).toEqual([{ url: "https://t.me/s/geminipro18", redirect: "manual" }]);
  } finally {
    globalThis.fetch = original;
    if (oldProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = oldProxy;
  }
});

test("a proxy-blocked public read names the repair and keeps t.me distinct from api.telegram.org", async () => {
  const source = addTelegramSource("geminipro18", { now: NOW }).source;
  const failing: FetchLike = async () => {
    throw new Error("proxy connect failed");
  };
  await expect(refreshTelegramSource(source.id, { fetch: failing, now: () => NOW })).rejects.toThrow(/VICBOT_NO_PROXY/);
  await expect(refreshTelegramSource(source.id, { fetch: failing, now: () => NOW })).rejects.toThrow(/t\.me/);
  await expect(refreshTelegramSource(source.id, { fetch: failing, now: () => NOW })).rejects.toThrow(/api\.telegram\.org is a different domain/);
  expect(telegramSourceView(source.id)!.lastError).toContain("VICBOT_NO_PROXY");
});

test("a personal source is hidden from default lists and views unless the caller is full-scope", () => {
  const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Private Gemini", username: "private_channel", now: NOW }).source;
  persistTelegramUserRead(source.id, { title: "Private Gemini", posts: [{ postId: "1", text: "Gemini Plus 12 Months 1.34 USD", publishedAt: NOW }] }, NOW);
  expect(listTelegramSources()).toEqual([]);
  expect(telegramSourceView(source.id)).toBeNull();
  expect(listTelegramSources({ includePersonal: true })).toHaveLength(1);
  expect(telegramSourceView(source.id, { includePersonal: true })?.kind).toBe("user-read");
  expect(compareTelegramItems("gemini", { minSources: 1 })).toEqual(expect.objectContaining({ groups: [] }));
});

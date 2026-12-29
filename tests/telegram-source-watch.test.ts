import { beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import {
  addTelegramSource,
  addTelegramUserDialog,
  extractPostItems,
  listTelegramSources,
  persistTelegramPosts,
  persistTelegramUserRead,
  type ParsedChannel,
  type TelegramSourcePost,
} from "../src/telegram-source";
import {
  compareTelegramItems,
  createSourceWatch,
  listSourceWatches,
  runDueSourceWatches,
  setSourceWatchThreshold,
  sourceWatchView,
} from "../src/telegram-source-watch";
import { deliverDueSourceAlerts } from "../src/telegram-delivery";
import type { TelegramConfig } from "../src/telegram-config";

const env = { ...process.env };
const NOW = Date.parse("2026-01-01T00:00:00Z");

function post(id: string, text: string, at: number): TelegramSourcePost {
  return { postId: id, url: `https://t.me/geminipro18/${id}`, publishedAt: at, fetchedAt: at, category: "announcement", text, items: extractPostItems(text), bots: [] };
}

function parsed(posts: TelegramSourcePost[], title = "Gemini Pro Store"): ParsedChannel {
  return { handle: "geminipro18", title, posts };
}

function seed(text: string, at: number, sourceId?: string): string {
  const source = sourceId ?? addTelegramSource("geminipro18", { now: at }).source.id;
  persistTelegramPosts(source, parsed([post("1", text, at)]), at);
  return source;
}

function fixtureHtml(posts: TelegramSourcePost[]): string {
  return `<html><head><meta property="og:title" content="Gemini Pro Store"></head><body>${posts
    .map((p) => `<div class="tgme_widget_message" data-post="geminipro18/${p.postId}"><div class="tgme_widget_message_text">${p.text.replace(/\n/g, "<br>")}</div><time datetime="${new Date(p.publishedAt ?? 0).toISOString()}"></time></div>`)
    .join("")}</body></html>`;
}

const fetchHtml = (posts: TelegramSourcePost[]) => async () => new Response(fixtureHtml(posts), { headers: { "content-type": "text/html" } });

function dueNow(watchId: number): void {
  db().db.query("UPDATE telegram_source_watches SET next_at = 0, created_at = 0 WHERE id = ?").run(watchId);
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  process.env = { ...env, VICBOT_TELEGRAM_TOKEN: "TEST", VICBOT_TELEGRAM_CHATS: "42" };
});

test("a source watch fires deterministically, stores a run and queues one threshold alert", async () => {
  const baseline = post("1", "Gemini Plus 12 Months 1.48 USD", NOW);
  const sourceId = seed(baseline.text, NOW);
  const created = createSourceWatch({ sourceId, cadence: "daily", at: "09:00", dropPercent: 5, delivery: "telegram" }, { device: "test" });
  dueNow(created.watch.id);

  const next = post("2", "Gemini Plus 12 Months 1.34 USD", NOW + 60_000);
  const fired = await runDueSourceWatches(NOW + 120_000, { fetch: fetchHtml([baseline, next]), now: () => NOW + 120_000 });
  expect(fired).toBe(1);
  const view = sourceWatchView(created.watch)!;
  expect(view.runs).toHaveLength(1);
  expect(view.runs[0]).toMatchObject({ status: "ok", addedPosts: 1, recordedPrices: 1, alerts: 1 });
  expect(view.alerts).toHaveLength(1);
  expect(view.alerts[0]).toMatchObject({ label: "Gemini Plus 12 Months", oldPrice: 1.48, newPrice: 1.34, currency: "USD", dropPercent: 9.46 });
  expect(view.lastNote).toContain("1 alert");
  expect(view.source!.items[0]!.history.map((p) => p.price)).toEqual([1.34, 1.48]);
  expect(view.source!.items[0]!.latest!.publishedAt).toBe(NOW + 60_000);
});

test("a repeated run cannot duplicate an alert or a price observation", async () => {
  const baseline = post("1", "Gemini Plus 12 Months 1.48 USD", NOW);
  const sourceId = seed(baseline.text, NOW);
  const created = createSourceWatch({ sourceId, cadence: "daily", at: "09:00", dropPercent: 5, delivery: "telegram" }, { device: "test" });
  dueNow(created.watch.id);
  const next = post("2", "Gemini Plus 12 Months 1.34 USD", NOW + 60_000);
  await runDueSourceWatches(NOW + 120_000, { fetch: fetchHtml([baseline, next]), now: () => NOW + 120_000 });

  // Re-open the slot manually; the same post, price and alert signature must be a no-op.
  dueNow(created.watch.id);
  const again = await runDueSourceWatches(NOW + 180_000, { fetch: fetchHtml([baseline, next]), now: () => NOW + 180_000 });
  expect(again).toBe(1);
  const view = sourceWatchView(created.watch)!;
  expect(view.runs).toHaveLength(2);
  expect(view.alerts).toHaveLength(1);
  expect(view.source!.items[0]!.history.map((p) => p.price)).toEqual([1.34, 1.48]);
});

test("a threshold change can enable a later alert without re-alerting the same price", async () => {
  const baseline = post("1", "Gemini Plus 12 Months 1.48 USD", NOW);
  const sourceId = seed(baseline.text, NOW);
  const created = createSourceWatch({ sourceId, cadence: "daily", at: "09:00", dropPercent: 10, delivery: "telegram" }, { device: "test" });
  setSourceWatchThreshold(created.watch.id, 5);
  dueNow(created.watch.id);
  const next = post("2", "Gemini Plus 12 Months 1.34 USD", NOW + 60_000);
  await runDueSourceWatches(NOW + 120_000, { fetch: fetchHtml([baseline, next]), now: () => NOW + 120_000 });
  expect(sourceWatchView(created.watch)!.alerts).toHaveLength(1);
  dueNow(created.watch.id);
  await runDueSourceWatches(NOW + 180_000, { fetch: fetchHtml([baseline, next]), now: () => NOW + 180_000 });
  expect(sourceWatchView(created.watch)!.alerts).toHaveLength(1);
});

test("a failed refresh is recorded, retried later and recovers without losing the monitor", async () => {
  const baseline = post("1", "Gemini Plus 12 Months 1.48 USD", NOW);
  const sourceId = seed(baseline.text, NOW);
  const created = createSourceWatch({ sourceId, cadence: "daily", at: "09:00", dropPercent: 5, delivery: "telegram" }, { device: "test" });
  dueNow(created.watch.id);
  const failing = async () => new Response("no", { status: 500 });
  await runDueSourceWatches(NOW + 60_000, { fetch: failing, now: () => NOW + 60_000 });
  let view = sourceWatchView(created.watch)!;
  expect(view.status).toBe("armed");
  expect(view.lastError).toContain("HTTP 500");
  expect(view.attempts).toBe(1);
  expect(view.nextAt).toBeGreaterThan(NOW + 60_000);
  expect(view.runs[0]).toMatchObject({ status: "failed" });

  const next = post("2", "Gemini Plus 12 Months 1.34 USD", NOW + 120_000);
  const recovered = await runDueSourceWatches(view.nextAt, { fetch: fetchHtml([baseline, next]), now: () => view.nextAt });
  expect(recovered).toBe(1);
  view = sourceWatchView(created.watch)!;
  expect(view.lastError).toBeNull();
  expect(view.attempts).toBe(0);
  expect(view.runs[0]).toMatchObject({ status: "ok" });
  expect(view.alerts).toHaveLength(1);
});

test("alerts are delivered only to allowlisted private chats through the durable outbox", async () => {
  const baseline = post("1", "Gemini Plus 12 Months 1.48 USD", NOW);
  const sourceId = seed(baseline.text, NOW);
  const created = createSourceWatch({ sourceId, cadence: "daily", at: "09:00", dropPercent: 5, delivery: "telegram" }, { device: "test" });
  dueNow(created.watch.id);
  await runDueSourceWatches(NOW + 120_000, { fetch: fetchHtml([baseline, post("2", "Gemini Plus 12 Months 1.34 USD", NOW + 60_000)]), now: () => NOW + 120_000 });
  const cfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: "https://telegram.test", pollSec: 0 };
  const sent: { chat: string; text: string }[] = [];
  const count = await deliverDueSourceAlerts(cfg, async (chat, text) => (sent.push({ chat, text }), 1), NOW + 120_000);
  expect(count).toBe(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.chat).toBe("42");
  expect(sent[0]!.text).toContain("1.48 → USD 1.34");
  expect(sent[0]!.text).toContain("not live inventory");
  expect(sourceWatchView(created.watch)!.alerts[0]!.status).toBe("sent");
  // A second delivery tick cannot send it again.
  expect(await deliverDueSourceAlerts(cfg, async () => 1, NOW + 180_000)).toBe(0);
});

test("comparison uses normalised label and currency, never a merchant product code", () => {
  const a = addTelegramSource("geminipro18", { now: NOW }).source.id;
  const b = addTelegramSource("anothershop", { now: NOW }).source.id;
  persistTelegramPosts(a, { handle: "geminipro18", title: "Gemini Pro Store", posts: [post("1", "Gemini Plus 12 Months 1.48 USD https://t.me/geminiprosub_bot?start=item_386", NOW)] }, NOW);
  persistTelegramPosts(b, { handle: "anothershop", title: "Another shop", posts: [post("2", "Gemini Plus 12 Months 1.34 USD https://t.me/another_bot?start=item_386", NOW)] }, NOW);
  const result = compareTelegramItems("gemini plus");
  expect(result.groups).toHaveLength(1);
  expect(result.groups[0]!.currency).toBe("USD");
  expect(result.groups[0]!.offers.map((offer) => offer.price).sort()).toEqual([1.34, 1.48]);
  expect(result.groups[0]!.offers.map((offer) => offer.productRef).sort()).toEqual(["item_386", "item_386"]);
  // Same code at two merchants is still not used as equality; only this identical label matched.
  expect(result.groups[0]!.comparisonBasis).toBe("normalised-label+currency");

  const c = addTelegramSource("euroshop", { now: NOW }).source.id;
  persistTelegramPosts(c, { handle: "euroshop", title: "Euro shop", posts: [post("3", "Gemini Plus 12 Months 1.20 EUR", NOW)] }, NOW);
  const mixed = compareTelegramItems("gemini plus");
  expect(mixed.groups).toHaveLength(1);
  expect(mixed.groups[0]!.currency).toBe("USD");
  expect(mixed.mixedCurrencyKeys).toEqual(["gemini plus 12 months"]);

  // The same merchant code on a different label is a different item; with a single-source view it
  // appears separately rather than being folded into item_386.
  const d = addTelegramSource("thirdshop", { now: NOW }).source.id;
  persistTelegramPosts(d, { handle: "thirdshop", title: "Third shop", posts: [post("4", "Gemini Pro 12 Months 2.50 USD https://t.me/third_bot?start=item_386", NOW)] }, NOW);
  const all = compareTelegramItems("gemini", { minSources: 1 });
  expect(all.groups.find((group) => group.label === "Gemini Pro 12 Months")?.offers[0]?.productRef).toBe("item_386");
  expect(all.groups.filter((group) => group.key === "gemini plus 12 months").map((group) => group.currency).sort()).toEqual(["EUR", "USD"]);
});

test("a monitor of a selected account source uses the authorised read path, not the public preview", async () => {
  const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Gemini Pro 公告", username: "geminipro18", now: NOW }).source;
  const created = createSourceWatch({ sourceId: source.id, cadence: "daily", at: "09:00", dropPercent: 5, delivery: "none" }, { device: "test" });
  dueNow(created.watch.id);
  let calls = 0;
  const fired = await runDueSourceWatches(NOW + 60_000, {
    now: () => NOW + 60_000,
    readUserSource: async (id) => {
      calls += 1;
      return persistTelegramUserRead(id, { title: "Gemini Pro 公告", posts: [{ postId: "4128", text: "Gemini Plus 12 Months 1.48 USD", publishedAt: NOW }] }, NOW + 60_000);
    },
  });
  expect(fired).toBe(1);
  expect(calls).toBe(1);
  const view = sourceWatchView(created.watch)!;
  expect(view.runs[0]).toMatchObject({ status: "ok", addedPosts: 1 });
  expect(view.source!.items[0]!.latest).toMatchObject({ price: 1.48 });
});

test("a personal source and its monitor are hidden from public lists and never fan out to bot chats", async () => {
  const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Private Gemini source", username: "private_channel", now: NOW }).source;
  expect(listTelegramSources()).toEqual([]);
  expect(listTelegramSources({ includePersonal: true })).toHaveLength(1);
  expect(listSourceWatches()).toEqual([]);
  const created = createSourceWatch({ sourceId: source.id, cadence: "daily", at: "09:00", dropPercent: 5, delivery: "none" }, { device: "test" });
  expect(created.watch.delivery).toBe("none");
  expect(listSourceWatches()).toEqual([]);
  expect(listSourceWatches({ includePersonal: true })).toHaveLength(1);
  expect(() => createSourceWatch({ sourceId: source.id, cadence: "daily", at: "09:00", delivery: "telegram" }, { device: "test" })).toThrow(/personal-account source alerts/);
  dueNow(created.watch.id);
  const read = persistTelegramUserRead(source.id, { title: "Private Gemini source", posts: [{ postId: "1", text: "Gemini Plus 12 Months 1.48 USD", publishedAt: NOW }] }, NOW + 60_000);
  void read;
  await runDueSourceWatches(NOW + 120_000, {
    now: () => NOW + 120_000,
    readUserSource: async (id) => persistTelegramUserRead(id, { title: "Private Gemini source", posts: [{ postId: "2", text: "Gemini Plus 12 Months 1.34 USD", publishedAt: NOW + 60_000 }] }, NOW + 120_000),
  });
  const view = sourceWatchView(created.watch)!;
  expect(view.alerts).toHaveLength(1);
  expect(view.alerts[0]!.status).toBe("noted");
});

test("a first full-page import does not alert on old or time-less history, but a new post after the baseline still does", async () => {
  const baseline = post("4137", "Gemini Plus 12 Months 1.34 USD", NOW - 5_000);
  const sourceId = seed(baseline.text, NOW);
  const created = createSourceWatch({ sourceId, cadence: "daily", at: "09:00", dropPercent: 5, delivery: "telegram" }, { device: "test" });
  db().db.query("UPDATE telegram_source_watches SET created_at = ?, next_at = 0 WHERE id = ?").run(NOW + 1_000, created.watch.id);

  const oldAppleA = post("4120", "Apple Pay 8.99 USD", NOW - 20_000);
  const oldAppleB = post("4121", "Apple Pay 8.24 USD", NOW - 19_000);
  const noTimeA = { ...post("4110", "Old bundle 5.00 USD", NOW - 30_000), publishedAt: null };
  const noTimeB = { ...post("4111", "Old bundle 4.00 USD", NOW - 29_000), publishedAt: null };
  const genuine = post("4140", "Gemini Plus 12 Months 1.20 USD", NOW + 2_000);

  await runDueSourceWatches(NOW + 3_000, { fetch: fetchHtml([oldAppleA, oldAppleB, noTimeA, noTimeB, baseline, genuine]), now: () => NOW + 3_000 });
  const view = sourceWatchView(created.watch)!;
  expect(view.alerts).toHaveLength(1);
  expect(view.alerts[0]).toMatchObject({ label: "Gemini Plus 12 Months", oldPrice: 1.34, newPrice: 1.2 });
  expect(view.alerts.some((alert) => alert.label.includes("Apple Pay"))).toBe(false);
  expect(view.alerts.some((alert) => alert.label.includes("Old bundle"))).toBe(false);
});

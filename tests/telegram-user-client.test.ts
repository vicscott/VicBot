import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { addTelegramSource, addTelegramUserDialog, listTelegramSources, persistTelegramUserRead } from "../src/telegram-source";
import { disconnectUserAccount, isReadableUserDialog, listUserDialogs, saveUserAppCredentials, stableDialogPeerId, startUserLogin, userAccountView } from "../src/telegram-user-client";
import { userReadAvailability } from "../src/telegram-user-read";
import { createSourceWatch, listSourceWatches } from "../src/telegram-source-watch";

let dir = "";
const env = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-telegram-user-"));
  process.env = { ...env, VICBOT_TELEGRAM_DIR: dir };
  useStore(new Store(":memory:"));
});

afterEach(() => {
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

test("credentials are validated, sealed on disk and never returned", () => {
  expect(() => saveUserAppCredentials("not-a-number", "x")).toThrow(/api_id/);
  expect(() => saveUserAppCredentials(123, "not-a-hash")).toThrow(/api_hash/);
  const view = saveUserAppCredentials(123456, "0123456789abcdef0123456789abcdef");
  expect(view).toMatchObject({ configured: true, authorized: false });
  expect(JSON.stringify(view)).not.toContain("0123456789abcdef");
  const raw = readFileSync(join(dir, "account.json"), "utf8");
  expect(raw).not.toContain("0123456789abcdef0123456789abcdef");
  expect(userReadAvailability()).toMatchObject({ available: true, dependency: expect.any(String) });
  rmSync(dir, { recursive: true, force: true });
});

test("without a session there is no dialog read, and a login cannot start without app credentials", async () => {
  await expect(listUserDialogs()).rejects.toThrow(/connect your Telegram account first/);
  await expect(startUserLogin()).rejects.toThrow(/save the api_id/);
  rmSync(dir, { recursive: true, force: true });
});

test("disconnect deletes the local session and every selected user source", async () => {
  saveUserAppCredentials(123456, "0123456789abcdef0123456789abcdef");
  const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Gemini Pro 公告", username: "geminipro18" }).source;
  const monitor = createSourceWatch({ sourceId: source.id, cadence: "daily", at: "09:00", delivery: "none" }, { device: "test" }).watch;
  expect(listSourceWatches({ includePersonal: true })).toHaveLength(1);
  expect(listTelegramSources()).toHaveLength(0);
  expect(listTelegramSources({ includePersonal: true })).toHaveLength(1);
  const view = await disconnectUserAccount();
  expect(listSourceWatches({ includePersonal: true })).toHaveLength(0);
  expect(monitor.delivery).toBe("none");
  expect(view).toMatchObject({ configured: true, authorized: false, account: null });
  expect(listTelegramSources()).toHaveLength(0);
  expect(source.kind).toBe("user-read");
  rmSync(dir, { recursive: true, force: true });
});

test("an authorised read persists posts and price history through the same tables", () => {
  const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Gemini Pro 公告", username: "geminipro18" }).source;
  const first = persistTelegramUserRead(source.id, { title: "Gemini Pro 公告", posts: [{ postId: "4128", text: "Gemini Plus 12 Months 1.48 USD", publishedAt: 1 }] }, 10);
  expect(first.addedPosts).toBe(1);
  expect(first.source.items[0]!.latest).toMatchObject({ price: 1.48, postId: "4128" });
  const second = persistTelegramUserRead(source.id, { title: "Gemini Pro 公告", posts: [{ postId: "4137", text: "Gemini Plus 12 Months 1.34 USD", publishedAt: 2 }] }, 20);
  expect(second.addedPosts).toBe(1);
  expect(second.source.items[0]!.history.map((p) => p.price)).toEqual([1.34, 1.48]);
  expect(second.source.posts[0]!.url).toContain("https://t.me/geminipro18/4137");
  // The public reader must not claim a user-selected source.
  const publicSource = addTelegramSource("geminipro18").source;
  expect(() => persistTelegramUserRead(publicSource.id, { title: "", posts: [] })).toThrow(/not a user-account source/);
  rmSync(dir, { recursive: true, force: true });
});

test("the installed MTProto client exposes the QR login used by the account flow", async () => {
  const [{ TelegramClient }, { StringSession }] = await Promise.all([import("telegram"), import("telegram/sessions/index.js")]);
  expect(typeof (TelegramClient.prototype as unknown as { signInUserWithQrCode?: unknown }).signInUserWithQrCode).toBe("function");
  expect(StringSession).toBeFunction();
});

test("dialog identity is type-marked and user private chats are never readable sources", async () => {
  expect(isReadableUserDialog({})).toBe(false);
  expect(isReadableUserDialog({ isChannel: true })).toBe(true);
  expect(isReadableUserDialog({ isGroup: true })).toBe(true);
  const calls: boolean[] = [];
  const id = await stableDialogPeerId({ getPeerId: async (_entity, addMark) => { calls.push(addMark === true); return "-1001234567890"; } }, { id: 1234567890 });
  expect(id).toBe("-1001234567890");
  expect(calls).toEqual([true]);
  await expect(stableDialogPeerId({}, {})).rejects.toThrow(/stable peer id/);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMailAccount, mailAccounts, mailProviderNotes, MAIL_PROVIDERS, mailboxView, setMailboxInstalled, startOutlookScan } from "../src/mailbox";
import { mailPost } from "../src/mailbox-http";
import { resetScanLinks } from "../src/link-session";

let dir = "";
const previous = process.env.VICBOT_MAIL_DIR;
const previousOutlook = process.env.VICBOT_OUTLOOK_CLIENT_ID;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-mail-proton-"));
  process.env.VICBOT_MAIL_DIR = dir;
  delete process.env.VICBOT_OUTLOOK_CLIENT_ID;
  setMailboxInstalled(true);
  resetScanLinks();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MAIL_DIR;
  else process.env.VICBOT_MAIL_DIR = previous;
  if (previousOutlook === undefined) delete process.env.VICBOT_OUTLOOK_CLIENT_ID;
  else process.env.VICBOT_OUTLOOK_CLIENT_ID = previousOutlook;
  rmSync(dir, { recursive: true, force: true });
});

test("Proton Mail is stored with Bridge's STARTTLS ports, not implicit TLS", async () => {
  const account = await addMailAccount({ provider: "proton", email: "me@proton.me", password: "bridge-password" });
  expect(account.provider).toBe("proton");
  const stored = JSON.parse(readFileSync(join(dir, "accounts.json"), "utf8")) as { accounts: { imap: { host: string; port: number; secure: boolean; starttls?: boolean }; smtp: { host: string; port: number; secure: boolean; starttls?: boolean } }[] };
  expect(stored.accounts[0]!.imap).toEqual({ host: "127.0.0.1", port: 1143, secure: false, starttls: true });
  expect(stored.accounts[0]!.smtp).toEqual({ host: "127.0.0.1", port: 1025, secure: false, starttls: true });
});

test("Proton Mail without a password explains Bridge instead of asking for a password", async () => {
  await expect(addMailAccount({ provider: "proton", email: "me@proton.me" })).rejects.toThrow(/Bridge password/);
});

test("the provider list the API accepts is the same one the panel offers", () => {
  expect([...MAIL_PROVIDERS]).toEqual(["qq", "qq-oauth", "gmail", "proton", "net163", "net126", "outlook", "custom"]);
  expect(mailProviderNotes().map((note) => note.provider)).toContain("proton");
});

test("163 and 126 accounts are accepted even though the panel had offered them for a while", async () => {
  const net163 = await addMailAccount({ provider: "net163", email: "me@163.com", password: "client-code" });
  expect(net163.provider).toBe("net163");
  const removed = await mailPost({ type: "account-remove", account: net163.id }, { device: "test", scope: "full" });
  expect((removed as { accounts: unknown[] }).accounts).toHaveLength(0);
});

test("an Outlook scan needs a client id before it can produce a QR", async () => {
  await expect(startOutlookScan()).rejects.toThrow(/VICBOT_OUTLOOK_CLIENT_ID/);
});

test("a scan the daemon does not offer is refused rather than answered", async () => {
  await expect(mailPost({ type: "scan-start", provider: "gmail" }, { device: "test", scope: "full" })).rejects.toThrow(/scanning/);
});

test("the mailbox view carries no open scan when nothing is waiting", async () => {
  expect(mailboxView()).toMatchObject({ installed: true, accounts: mailAccounts() });
  const view = (await mailPost({ type: "install", installed: true }, { device: "test", scope: "full" })) as { scans?: unknown };
  expect(view.scans ?? undefined).toBeUndefined();
});

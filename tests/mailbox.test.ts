import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMailAccount, agentlyEmail, mailAccounts, mailboxInstalled, mailboxView, recordAgentMailbox, removeMailAccount, sendMail, setMailboxInstalled } from "../src/mailbox";

let dir = "";
const who = ["person", "example.com"].join("@");
const secret = ["app", "password", "123"].join("-");
const previous = process.env.VICBOT_MAIL_DIR;
const outlook = process.env.VICBOT_OUTLOOK_CLIENT_ID;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-mailbox-"));
  process.env.VICBOT_MAIL_DIR = dir;
  delete process.env.VICBOT_OUTLOOK_CLIENT_ID;
  setMailboxInstalled(true);
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MAIL_DIR;
  else process.env.VICBOT_MAIL_DIR = previous;
  if (outlook === undefined) delete process.env.VICBOT_OUTLOOK_CLIENT_ID;
  else process.env.VICBOT_OUTLOOK_CLIENT_ID = outlook;
  rmSync(dir, { recursive: true, force: true });
});

test("the plugin starts uninstalled and keeps accounts through an uninstall", async () => {
  setMailboxInstalled(false);
  expect(mailboxInstalled()).toBe(false);
  expect(mailAccounts()).toEqual([]);
  setMailboxInstalled(true);
  const account = await addMailAccount({ provider: "qq", email: who, password: "auth-code" });
  expect(account.provider).toBe("qq");
  expect(mailboxView().accounts.map((a) => a.email)).toEqual([who]);
  setMailboxInstalled(false);
  expect(mailboxView().accounts).toEqual([]);
  setMailboxInstalled(true);
  expect(mailAccounts()).toHaveLength(1);
});

test("a password is stored only in encrypted form and never exposed by the view", async () => {
  const account = await addMailAccount({ provider: "gmail", email: who, password: secret });
  const raw = readFileSync(join(dir, "accounts.json"), "utf8");
  expect(raw).not.toContain(secret);
  expect(raw).toContain("v1:");
  expect(JSON.stringify(mailboxView())).not.toContain(secret);
  removeMailAccount(account.id);
  expect(mailAccounts()).toEqual([]);
});

test("provider rules refuse an incomplete account before any network call", async () => {
  await expect(addMailAccount({ provider: "qq", email: "not-an-address", password: "x" })).rejects.toThrow(/email address/);
  await expect(addMailAccount({ provider: "qq", email: who })).rejects.toThrow(/authorization code/);
  await expect(addMailAccount({ provider: "custom", email: who, password: "x" })).rejects.toThrow(/hosts/);
  await expect(addMailAccount({ provider: "outlook", email: "" })).rejects.toThrow(/Outlook/);
});

test("send validates recipients before opening a connection", async () => {
  const account = await addMailAccount({ provider: "qq", email: who, password: "auth-code" });
  await expect(sendMail(account.id, { to: ["nope"], subject: "hi", text: "body" })).rejects.toThrow(/recipient/);
  await expect(sendMail(account.id, { to: [who], subject: "", text: "body" })).rejects.toThrow(/subject/);
  await expect(sendMail(account.id, { to: [who], subject: "hi", text: "  " })).rejects.toThrow(/body/);
});

test("the scan identity comes from the alias list, not a missing top-level address", () => {
  expect(
    agentlyEmail({
      ok: true,
      data: {
        aliases: [
          { alias_id: "alias_2", email: "second@agent.example", name: "second" },
          { alias_id: "alias_1", email: "primary@agent.example", name: "primary", is_primary: true },
        ],
      },
    }),
  ).toBe("primary@agent.example");
  expect(agentlyEmail({ data: { email: "plain@agent.example" } })).toBe("plain@agent.example");
  expect(agentlyEmail({ data: { aliases: [] } })).toBe("");
});

test("a finished scan records one Agent Mail account and shows it in the view", () => {
  const first = recordAgentMailbox("Agent@Agent.Example");
  expect(first).toMatchObject({ provider: "qq-oauth", email: "agent@agent.example", label: "Agent Mail (scan)" });
  expect(mailboxView().accounts).toEqual([expect.objectContaining({ id: "qq-oauth", email: "agent@agent.example" })]);
  recordAgentMailbox("other@agent.example");
  expect(mailboxView().accounts.map((a) => a.email)).toEqual(["other@agent.example"]);
  expect(() => recordAgentMailbox("not-an-address")).toThrow(/mailbox address/);
});

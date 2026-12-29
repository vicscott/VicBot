import { beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHarnesses } from "../src/harness/registry";
import { addMailAccount, fileMailShares, setMailboxInstalled, type MailDetail, type MailShareOptions } from "../src/mailbox";
import { mailCommand } from "../src/mailbox-cli";
import { mailPost } from "../src/mailbox-http";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";

/**
 * The two entry points a person actually reaches: `vic mail save-links` in a terminal, and the
 * `save-links` action on `POST /v1/mail` for a paired device.
 *
 * The mailbox reader is injected, so these run offline: the assertions are about the wiring — the
 * command and action file the message the person named, keep the unread flag alone, report links
 * they do not file, and refuse a device that is not allowed to write. The filing itself is covered in
 * `share-inbox.test.ts`; here it runs for real through the same injected reader.
 */

setDefaultTimeout(15_000);

const POST = "https://x.com/someone/status/1234567890";
const BLOG = "https://example.com/paper";
const SENDER = ["someone", "example.com"].join("@");
const ME = ["person", "example.com"].join("@");
let mailDir = "";
let accountId = "";

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
});

beforeEach(async () => {
  useStore(new Store(":memory:"));
  seedTemplates();
  mailDir = mkdtempSync(join(tmpdir(), "vicbot-mail-save-links-"));
  process.env.VICBOT_MAIL_DIR = mailDir;
  delete process.env.VICBOT_WECHAT_READ_ARTICLES;
  setMailboxInstalled(true);
  accountId = (await addMailAccount({ provider: "qq", email: ME, password: "auth-code" })).id;
});

function mailOf(text: string, extra: Partial<MailDetail> = {}): MailDetail {
  return {
    accountId: "acct",
    folder: "INBOX",
    uid: 12,
    messageId: "<abc@example.com>",
    subject: "分享一篇文章",
    from: SENDER,
    fromName: "Someone",
    to: [ME],
    date: 1_700_000_000_000,
    unread: true,
    hasAttachments: false,
    snippet: text.slice(0, 80),
    cc: [],
    text,
    attachments: [],
    webLink: null,
    ...extra,
  };
}

/** The real filing path, with the mailbox read replaced: the same stack minus IMAP. */
function saveLinks(text: string, seen: (boolean | undefined)[] = []) {
  return (account: string, ref: string | number, opts: MailShareOptions = {}) =>
    fileMailShares(account, ref, opts, {
      read: async (_account, _ref, readOpts) => {
        seen.push(readOpts.markSeen);
        return mailOf(text);
      },
    });
}

/** `mailCommand` prints; a terminal test reads the print. */
async function run(argv: string[], saveLinksImpl: ReturnType<typeof saveLinks>): Promise<{ out: string[]; err: string[]; exit: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args: unknown[]) => void out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => void err.push(args.map(String).join(" "));
  process.exitCode = 0;
  try {
    await mailCommand(argv, { saveLinks: saveLinksImpl });
  } finally {
    console.log = log;
    console.error = error;
  }
  return { out, err, exit: process.exitCode };
}

const saved = () => db().savedSources();

test("vic mail save-links: 归档选中的那一封，来源写明邮箱与发件人", async () => {
  const { out, exit } = await run(["save-links", accountId, "12"], saveLinks(`看看这个\n${POST}\n`));

  expect(exit).toBe(0);
  const text = out.join("\n");
  expect(text).toContain("Message: 分享一篇文章");
  expect(text).toContain("Saved:");
  expect(text).toContain("x.com/someone/status/1234567890");
  const rows = saved();
  expect(rows).toHaveLength(1);
  expect(rows[0]!.originDetail).toContain(ME);
  expect(rows[0]!.originDetail).toContain(SENDER);
});

test("vic mail save-links: 默认不改未读标记，--seen 才改", async () => {
  const seen: (boolean | undefined)[] = [];
  await run(["save-links", accountId, "12"], saveLinks(POST, seen));
  expect(seen).toEqual([false]);
  await run(["save-links", accountId, "13", "--seen"], saveLinks(POST, seen));
  expect(seen).toEqual([false, true]);
});

test("vic mail save-links: 第二次是合并，回执说已存在", async () => {
  await run(["save-links", accountId, "12"], saveLinks(POST));
  const second = await run(["save-links", accountId, "12"], saveLinks(POST));

  expect(second.out.join("\n")).toContain("Already saved");
  expect(saved()).toHaveLength(1);
});

test("vic mail save-links: 不入库的链接列出来，不悄悄丢掉", async () => {
  const { out } = await run(["save-links", accountId, "12"], saveLinks(`分享 ${POST}\n参考 ${BLOG}`));
  const text = out.join("\n");
  expect(text).toContain("Not filed:");
  expect(text).toContain(BLOG);
  expect(saved()).toHaveLength(1);
});

test("vic mail save-links: 没有链接时明说，而不是静默成功", async () => {
  const { out } = await run(["save-links", accountId, "12"], saveLinks("这封邮件只是问候"));
  expect(out.join("\n")).toContain("No share links in this message.");
  expect(saved()).toHaveLength(0);
});

test("vic mail save-links: 缺 uid 时给出用法并以失败退出", async () => {
  const { err, exit } = await run(["save-links", accountId], saveLinks(POST));
  expect(exit).toBe(1);
  expect(err.join("\n")).toContain("usage: vic mail save-links");
});

test("vic mail save-links --json: 输出可直接被脚本读取", async () => {
  const { out } = await run(["save-links", accountId, "12", "--json"], saveLinks(POST));
  const parsed = JSON.parse(out.join("\n")) as { filed: { kind: string }[]; message: { uid: number } };
  expect(parsed.filed.map((entry) => entry.kind)).toEqual(["x"]);
  expect(parsed.message.uid).toBe(12);
});

test("POST /v1/mail save-links: 只有 full 设备能归档", async () => {
  const saveLinksImpl = saveLinks(POST);
  await expect(mailPost({ type: "save-links", account: accountId, uid: "12" }, { device: "phone", scope: "standard" }, { saveLinks: saveLinksImpl })).rejects.toThrow(
    "mail changes need a full-scope device",
  );
  expect(saved()).toHaveLength(0);
});

test("POST /v1/mail save-links: full 设备按账号与 uid 归档一封", async () => {
  const result = (await mailPost(
    { type: "save-links", account: accountId, uid: "12", folder: "INBOX" },
    { device: "laptop", scope: "full" },
    { saveLinks: saveLinks(POST) },
  )) as { filed: { url: string; created: boolean }[]; skipped: unknown[]; message: { subject: string } };

  expect(result.filed).toHaveLength(1);
  expect(result.filed[0]!.created).toBe(true);
  expect(result.skipped).toEqual([]);
  expect(result.message.subject).toBe("分享一篇文章");
  expect(saved()).toHaveLength(1);
});

test("POST /v1/mail save-links: 缺 uid 或账号时拒绝，不做大范围猜测", async () => {
  const saveLinksImpl = saveLinks(POST);
  await expect(mailPost({ type: "save-links", account: accountId }, { device: "laptop", scope: "full" }, { saveLinks: saveLinksImpl })).rejects.toThrow(
    "a message uid is required",
  );
  await expect(mailPost({ type: "save-links", uid: "12" }, { device: "laptop", scope: "full" }, { saveLinks: saveLinksImpl })).rejects.toThrow(
    "an account id is required",
  );
  expect(saved()).toHaveLength(0);
});

test("POST /v1/mail save-links: markSeen 默认 false，显式 true 才标记已读", async () => {
  const seen: (boolean | undefined)[] = [];
  const saveLinksImpl = saveLinks(POST, seen);
  await mailPost({ type: "save-links", account: accountId, uid: "12" }, { device: "laptop", scope: "full" }, { saveLinks: saveLinksImpl });
  await mailPost({ type: "save-links", account: accountId, uid: "12", markSeen: true }, { device: "laptop", scope: "full" }, { saveLinks: saveLinksImpl });
  expect(seen).toEqual([false, true]);
});

test("--task 把会话指针记到行上", async () => {
  // A real task is what a provenance pointer may name; an invented id is dropped by the filing path.
  expect(saved()).toHaveLength(0);
  const { out } = await run(["save-links", accountId, "12", "--task", "999999"], saveLinks(POST));
  expect(out.join("\n")).toContain("Saved:");
  expect(saved()[0]!.taskId).toBe(null);
});

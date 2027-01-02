import { randomUUID } from "node:crypto";
import { db } from "./store";
import { mailAccounts, mailboxInstalled, sendMail } from "./mailbox";
import { xConnected, xInstalled, xPost, xUser } from "./x";
import { telegramConfig } from "./telegram-config";
import { telegramInstalled } from "./telegram-plugin";
import { askTelegramBot, telegramBotTargets, validateBotQuery } from "./telegram-bot-query";

export function destinations() {
  const cfg = telegramInstalled() && telegramConfig();
  const user = xInstalled() && xConnected() && xUser();
  return [
    ...(mailboxInstalled()
      ? mailAccounts()
          .filter((a) => a.connected && a.provider !== "qq-oauth")
          .map((a) => ({ plugin: "mail", account: a.id, from: a.email }))
      : []),
    ...(user ? [{ plugin: "x", account: user.id, from: `@${user.username}` }] : []),
    ...(cfg
      ? [...cfg.chats, ...telegramBotTargets().map((t) => "@" + t)].map((to) => ({
          plugin: "telegram",
          account: to,
          from: `Telegram → ${to}`,
        }))
      : []),
  ];
}
type Content = { plugin: string; account: string; from: string; to: string; subject: string; text: string };
export type Draft = Content & { id: string; version: number; state: "pending" | "sending" | "unknown"; task: string };
function sql() {
  const store = db().db;
  store.exec(
    `CREATE TABLE IF NOT EXISTS connection_drafts(id TEXT PRIMARY KEY,task TEXT,device TEXT,version INTEGER,state TEXT,content TEXT)`,
  );
  return store;
}
function drafts(device: string, task?: string): Draft[] {
  const rows = sql()
    .query(
      `SELECT id,task,version,state,content FROM connection_drafts WHERE device=? AND (? IS NULL OR task=?) ORDER BY rowid DESC LIMIT 50`,
    )
    .all(device, task ?? null, task ?? null) as (Draft & { content: string })[];
  return rows.map(({ content, ...row }) => ({ ...JSON.parse(content), ...row }));
}
export const reviewDrafts = (device: string) => drafts(device);
function content(plugin: string, args: string[]): Content {
  const [account, text, to = "", subject = ""] = args;
  const dest = destinations().find((d) => d.plugin === plugin && d.account === account);
  if (
    !dest ||
    !text?.trim() ||
    /[\u202a-\u202e\u2066-\u2069\0]/u.test(text + to + subject) ||
    text.length > (plugin === "x" ? 280 : plugin === "telegram" ? (dest.account.startsWith("@") ? 1000 : 3500) : 10000) ||
    (plugin === "mail"
      ? args.length !== 4 ||
        !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to) ||
        /[\r\n\0]/.test(subject) ||
        !subject.trim() ||
        subject.length > 300
      : args.length !== 2)
  )
    throw Error("Invalid draft arguments");
  return { ...dest, to, subject, text };
}
// A script can edit only its own task's pending drafts. It never receives the review operation.
export function changeDraft(device: string, task: string, op: string, plugin: string, args: string[], id?: string, version?: number) {
  if (op === "query") return { drafts: drafts(device, task).filter((d) => d.plugin === plugin) };
  if (op === "add") {
    const next = randomUUID();
    if (drafts(device).length >= 50) throw Error("Draft capacity reached");
    sql()
      .query("INSERT INTO connection_drafts VALUES(?,?,?,1,'pending',?)")
      .run(next, task, device, JSON.stringify(content(plugin, args)));
    return { id: next, version: 1, state: "pending" };
  }
  const before = drafts(device, task).find((d) => d.id === id && d.plugin === plugin && d.version === version && d.state === "pending");
  if (!before) throw Error("Draft version changed");
  const condition = " WHERE id=? AND task=? AND device=? AND version=? AND state='pending'";
  const binding = [before.id, task, device, before.version] as const;
  if (op === "delete") {
    if (
      !sql()
        .query("DELETE FROM connection_drafts" + condition)
        .run(...binding).changes
    )
      throw Error("Draft version changed");
    return { id, deleted: true };
  }
  if (op !== "update") throw Error("Invalid draft operation");
  if (
    !sql()
      .query("UPDATE connection_drafts SET content=?,version=version+1" + condition)
      .run(JSON.stringify(content(plugin, args)), ...binding).changes
  )
    throw Error("Draft version changed");
  return { id, version: before.version + 1, state: "pending" };
}
export async function reviewDraft(device: string, id: string, version: number, send: boolean) {
  const draft = drafts(device).find((d) => d.id === id && d.version === version);
  if (!draft || draft.state !== "pending") throw Error("Draft changed or already processed");
  const store = sql();
  if (!send) {
    if (
      !store.query("DELETE FROM connection_drafts WHERE id=? AND device=? AND version=? AND state='pending'").run(id, device, version)
        .changes
    )
      throw Error("Draft changed");
    return { state: "discarded" };
  }
  const { plugin, account, from, text, to, subject } = draft;
  const task = db().task(draft.task);
  if (
    !task ||
    task.parentId ||
    task.meta.conversationOnly === "1" ||
    task.meta.actorDevice !== device ||
    task.meta.actorScope !== "full" ||
    task.meta.readChoices !== undefined ||
    task.meta.workspaceOnly === "1" ||
    ["cancelled", "failed"].includes(task.status) ||
    !destinations().some((d) => d.plugin === plugin && d.account === account && d.from === from)
  )
    throw Error("Draft permission changed");
  if (plugin === "telegram" && account.startsWith("@")) validateBotQuery(account, text);
  let botReply: string | undefined;
  // Claim before the first await. A crash or ambiguous network response must never auto-retry.
  if (!store.query("UPDATE connection_drafts SET state='sending' WHERE id=? AND version=? AND state='pending'").run(id, version).changes)
    throw Error("Already processed");
  try {
    if (plugin === "mail") await sendMail(account, { to: [to], subject, text });
    else if (plugin === "x") await xPost(text);
    else if (plugin === "telegram") {
      const { telegramSender } = await import("./telegram");
      const cfg = telegramConfig();
      if (!cfg || !telegramInstalled()) throw Error();
      const sender = telegramSender(cfg);
      if (account.startsWith("@")) {
        const request = askTelegramBot({
          target: account,
          question: text,
          send: async (name, body) => {
            if (!(await sender("@" + name, body))) throw Error("No delivery receipt");
          },
        });
        await request.sent;
        botReply = await request.answer.then(
          (reply) => reply.text,
          () => undefined,
        );
      } else if (!cfg.chats.has(account) || !(await sender(account, text))) throw Error();
    } else throw Error();
  } catch {
    store.query("UPDATE connection_drafts SET state='unknown' WHERE id=?").run(id);
    return { state: "unknown" };
  }
  store.query("DELETE FROM connection_drafts WHERE id=?").run(id);
  return { state: "sent", botReply };
}

import {
  addMailAccount,
  listMail,
  mailboxView,
  mailFolders,
  qqLoginStatus,
  repairAgentIdentity,
  startQqLogin,
  MailError,
  markMail,
  moveMail,
  readMail,
  removeMailAccount,
  sendMail,
  setMailboxInstalled,
  testMailAccount,
  type MailProvider,
} from "./mailbox";

/**
 * The mailbox HTTP surface: one read endpoint and one action endpoint, so a paired device can install
 * the plugin, manage accounts and work a mailbox without a second API shape.
 *
 * Reads need a standard device. Every action needs a full device: adding an account stores a
 * credential, and send/move/remove are not reversible.
 */

interface Actor {
  device: string;
  scope: "full" | "standard" | "notify";
}

function full(actor: Actor): void {
  if (actor.scope !== "full") throw new MailError("mail changes need a full-scope device", 403);
}

export async function mailGet(params: URLSearchParams, actor: Actor): Promise<unknown> {
  if (actor.scope === "notify") throw new MailError("mail requires a standard or full device", 403);
  const account = params.get("account")?.trim();
  if (!account) {
    if (mailboxView().installed) await repairAgentIdentity();
    return mailboxView();
  }
  if (params.get("uid") !== null) {
    const uid = params.get("uid") ?? "";
    return readMail(account, uid, { folder: params.get("folder") ?? undefined, markSeen: params.get("peek") !== "1" });
  }
  if (params.get("folders") === "1") return { folders: await mailFolders(account) };
  return listMail(account, {
    folder: params.get("folder") ?? undefined,
    unread: params.get("unread") === "1",
    query: params.get("q") ?? undefined,
    limit: params.get("limit") ? Number(params.get("limit")) : undefined,
  });
}

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.map((v) => String(v)) : typeof value === "string" ? value.split(",").map((v) => v.trim()).filter(Boolean) : []);

export async function mailPost(input: Record<string, unknown>, actor: Actor): Promise<unknown> {
  full(actor);
  const type = String(input.type ?? "");
  switch (type) {
    case "install": {
      if (typeof input.installed !== "boolean") throw new MailError("installed must be true or false");
      setMailboxInstalled(input.installed);
      return mailboxView();
    }
    case "account-add": {
      const provider = String(input.provider ?? "qq") as MailProvider;
      if (!["qq", "gmail", "outlook", "custom"].includes(provider)) throw new MailError("unknown mail provider");
      const account = await addMailAccount({
        provider,
        email: String(input.email ?? ""),
        label: typeof input.label === "string" ? input.label : undefined,
        password: typeof input.password === "string" ? input.password : undefined,
        imap: typeof input.imap === "object" && input.imap ? (input.imap as { host?: string; port?: number }) : undefined,
        smtp: typeof input.smtp === "object" && input.smtp ? (input.smtp as { host?: string; port?: number }) : undefined,
      });
      return { account, view: mailboxView() };
    }
    case "account-remove": {
      removeMailAccount(String(input.account ?? ""));
      return mailboxView();
    }
    case "test": {
      return testMailAccount(String(input.account ?? ""));
    }
    case "qq-login-start": {
      return startQqLogin();
    }
    case "qq-login-status": {
      return qqLoginStatus(String(input.id ?? ""));
    }
    case "mark": {
      await markMail(String(input.account ?? ""), String(input.uid ?? ""), input.read === true, { folder: typeof input.folder === "string" ? input.folder : undefined });
      return { ok: true };
    }
    case "move": {
      await moveMail(String(input.account ?? ""), String(input.uid ?? ""), String(input.to ?? ""), { folder: typeof input.folder === "string" ? input.folder : undefined });
      return { ok: true };
    }
    case "send": {
      return sendMail(String(input.account ?? ""), {
        to: stringList(input.to),
        cc: stringList(input.cc),
        subject: String(input.subject ?? ""),
        text: String(input.text ?? ""),
      });
    }
    default:
      throw new MailError(`unknown mail action: ${type}`);
  }
}

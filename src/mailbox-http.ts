import {
  addMailAccount,
  cancelMailScan,
  fileMailShares,
  listMail,
  mailboxView,
  MAIL_PROVIDERS,
  mailFolders,
  mailScans,
  qqLoginStatus,
  repairAgentIdentity,
  startAgentScan,
  startOutlookScan,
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
import { operatorMail, type MailOperation } from './operator-mail';
import { mailAccounts } from './mailbox';
import { pollScanLink } from "./link-session";
import { saveOutlookClientId } from "./outlook";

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
    // Open sign-ins travel with the view: a panel that reloads mid-scan can redraw the same QR
    // instead of leaving the person with a spinner that never resolves.
    return { ...mailboxView(), scans: await mailScans() };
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

export async function mailPost(input: Record<string, unknown>, actor: Actor, deps: { saveLinks?: typeof fileMailShares; accounts?: typeof mailAccounts; perform?: (op:MailOperation)=>Promise<unknown> } = {}): Promise<unknown> {
  full(actor);
  const type = String(input.type ?? '');
  if (input.operator !== undefined || (input.taskId !== undefined && type !== 'save-links')) {
    if (input.taskId !== undefined || !input.operator || (type!=='send' && type!=='mark' && type!=='move')) throw new MailError('unsupported task operation');
    const account = String(input.account ?? '');
    const uid = String(input.uid ?? '');
    const folder = typeof input.folder === 'string' ? input.folder : undefined;
    const op: MailOperation = type==='send'
      ? {type,account,to:stringList(input.to),cc:stringList(input.cc),subject:String(input.subject??''),text:String(input.text??'')}
      : type==='mark' ? {type,account,uid,folder,read:input.read===true} : {type,account,uid,folder,to:String(input.to??'')};
    if (type==='mark' && typeof input.read!=='boolean') throw new MailError('read must be boolean');
    const selected=(deps.accounts??mailAccounts)().find(a=>a.id===account);
    return operatorMail(input.operator,actor,op,selected,async()=>{
      if(deps.perform) return deps.perform(op);
      if(op.type==='send')return sendMail(op.account,{to:op.to,cc:op.cc,subject:op.subject,text:op.text});
      if(op.type==='mark')return markMail(op.account,op.uid,op.read,{folder:op.folder});
      return moveMail(op.account,op.uid,op.to,{folder:op.folder});
    });
  }
  switch (type) {
    case "install": {
      if (typeof input.installed !== "boolean") throw new MailError("installed must be true or false");
      setMailboxInstalled(input.installed);
      return mailboxView();
    }
    case "account-add": {
      const provider = String(input.provider ?? "qq") as MailProvider;
      // Every provider the mailbox can hold is accepted here; a narrower list silently rejected
      // 163, 126 and Proton even though the panel offered them.
      if (!MAIL_PROVIDERS.includes(provider)) throw new MailError("unknown mail provider");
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
    case "scan-start": {
      const provider = String(input.provider ?? "");
      if (provider === "outlook") return startOutlookScan();
      if (provider === "qq-oauth") return startAgentScan();
      throw new MailError("only Outlook and Agent Mail can be connected by scanning");
    }
    case "scan-status": {
      const provider = String(input.provider ?? "");
      if (provider !== "outlook" && provider !== "qq-oauth") throw new MailError("unknown scan provider");
      const result = await pollScanLink(provider, String(input.id ?? ""));
      return { ...result, view: result.state === "done" ? { ...mailboxView(), scans: await mailScans() } : undefined };
    }
    case "scan-cancel": {
      return { cancelled: cancelMailScan(String(input.provider ?? ""), String(input.id ?? "")) };
    }
    // The Azure app (client) id the device-code flow cannot start without. Saving it here is what
    // makes the Outlook scan usable at all: the daemon used to read it only from the environment, so
    // a host started without that variable showed a working-looking button that always failed.
    case "outlook-client": {
      saveOutlookClientId(typeof input.clientId === "string" ? input.clientId : null);
      return mailboxView();
    }
    // The CLI starts these directly; the panel uses the scan actions above.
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
    // Files the shares in the message the person named into the library. It is an action because it
    // writes, so the full-scope gate above already covers it; filing leaves the unread flag alone
    // unless `markSeen` is explicitly true.
    case "save-links": {
      const account = String(input.account ?? "").trim();
      if (!account) throw new MailError("an account id is required");
      const uid = input.uid === undefined || input.uid === null ? "" : String(input.uid).trim();
      if (!uid) throw new MailError("a message uid is required");
      return (deps.saveLinks ?? fileMailShares)(account, uid, {
        folder: typeof input.folder === "string" ? input.folder : undefined,
        taskId: typeof input.taskId === "string" ? input.taskId : undefined,
        markSeen: input.markSeen === true,
      });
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

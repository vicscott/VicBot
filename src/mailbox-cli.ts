import {
  addMailAccount,
  fileMailShares,
  listMail,
  mailAccounts,
  mailFolders,
  mailboxInstalled,
  mailboxView,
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
 * `vic mail …` — the host-side mailbox client.
 *
 * It reads the encrypted account file directly, like `vic outlook` reads its token, so a worker or a
 * terminal can use it without a paired device token. Sending is an explicit command; nothing runs on
 * a timer.
 */

const HELP = `vic mail status | install | uninstall
vic mail accounts
vic mail add --provider qq|qq-oauth|gmail|net163|net126|outlook|proton|custom --email <address> [--password <secret>] [--label <name>]
             [--imap-host <host>] [--imap-port <port>] [--smtp-host <host>] [--smtp-port <port>]
vic mail remove <account>
vic mail test <account>
vic mail folders <account>
vic mail list <account> [--folder <name>] [--unread] [--q <text>] [--limit <n>] [--json]
vic mail read <account> <uid> [--folder <name>] [--peek]
vic mail mark <account> <uid> [--unread] [--folder <name>]
vic mail move <account> <uid> --to <folder> [--folder <name>]
vic mail save-links <account> <uid> [--folder <name>] [--task <task id>] [--seen] [--json]
vic mail send <account> --to <a,b> [--cc <a,b>] --subject <text> [--body <text> | --body-file <path>]

QQ Mail and Gmail need an app password / authorization code, not the account password.
Outlook needs VICBOT_OUTLOOK_CLIENT_ID and a completed \`vic outlook login\`.
VICBOT_MAIL_PASSWORD can replace --password so the secret stays out of the shell history.`;

interface Parsed {
  rest: string[];
  flags: Record<string, string | true>;
}

function parse(argv: string[]): Parsed {
  const rest: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      rest.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[token.slice(2)] = next;
      i++;
    } else {
      flags[token.slice(2)] = true;
    }
  }
  return { rest, flags };
}

const str = (value: string | true | undefined): string | undefined => (typeof value === "string" ? value : undefined);
const bool = (value: string | true | undefined): boolean => value === true || value === "1" || value === "true";

function line(message: string): void {
  console.log(message);
}

export async function mailCommand(argv: string[], deps: { saveLinks?: typeof fileMailShares } = {}): Promise<void> {
  const [command, ...tail] = argv;
  if (!command || command === "help" || command === "--help") {
    console.log(HELP);
    return;
  }
  const { rest, flags } = parse(tail);
  const json = bool(flags.json);
  try {
    switch (command) {
      case "status": {
        const view = mailboxView();
        if (json) console.log(JSON.stringify(view, null, 2));
        else {
          line(view.installed ? "Mailbox plugin: installed" : "Mailbox plugin: not installed (vic mail install)");
          line(view.accounts.length ? `Accounts:\n${view.accounts.map((a) => `  ${a.id}  ${a.provider.padEnd(8)} ${a.email}`).join("\n")}` : "Accounts: none");
          line(`Outlook sign-in: ${view.outlookReady ? "configured" : "not configured"}`);
        }
        return;
      }
      case "install":
        setMailboxInstalled(true);
        line("Mailbox plugin installed.");
        return;
      case "uninstall":
        setMailboxInstalled(false);
        line("Mailbox plugin uninstalled. Account settings are kept.");
        return;
      case "accounts": {
        const accounts = mailAccounts();
        if (json) console.log(JSON.stringify(accounts, null, 2));
        else if (!accounts.length) line("No mail accounts.");
        else for (const a of accounts) line(`${a.id}  ${a.provider.padEnd(8)} ${a.email}  ${a.label}`);
        return;
      }
      case "add": {
        const provider = (str(flags.provider) ?? "qq") as MailProvider;
        const password = str(flags.password) ?? process.env.VICBOT_MAIL_PASSWORD;
        const account = await addMailAccount({
          provider,
          email: str(flags.email) ?? "",
          label: str(flags.label),
          password,
          imap: str(flags["imap-host"]) ? { host: str(flags["imap-host"]), port: Number(str(flags["imap-port"]) ?? 993) } : undefined,
          smtp: str(flags["smtp-host"]) ? { host: str(flags["smtp-host"]), port: Number(str(flags["smtp-port"]) ?? 465) } : undefined,
        });
        line(`${account.id}  ${account.provider}  ${account.email} added.`);
        return;
      }
      case "remove":
      case "rm": {
        if (!rest[0]) throw new MailError("an account id is required");
        removeMailAccount(rest[0]);
        line("Removed.");
        return;
      }
      case "test": {
        if (!rest[0]) throw new MailError("an account id is required");
        const result = await testMailAccount(rest[0]);
        line(`OK: ${result.account}`);
        return;
      }
      case "folders": {
        if (!rest[0]) throw new MailError("an account id is required");
        const folders = await mailFolders(rest[0]);
        if (json) console.log(JSON.stringify(folders, null, 2));
        else for (const f of folders) line(`${f.special ? "*" : " "} ${f.path}${f.name !== f.path ? `  (${f.name})` : ""}`);
        return;
      }
      case "list": {
        if (!rest[0]) throw new MailError("an account id is required");
        const result = await listMail(rest[0], {
          folder: str(flags.folder),
          unread: bool(flags.unread),
          query: str(flags.q),
          limit: flags.limit ? Number(str(flags.limit)) : undefined,
        });
        if (json) console.log(JSON.stringify(result, null, 2));
        else {
          line(`${result.folder} · ${result.unread} unread`);
          for (const m of result.messages) {
            const who = m.fromName ? `${m.fromName} <${m.from}>` : m.from;
            line(`${m.unread ? "●" : " "} ${new Date(m.date).toLocaleString()}  ${who}  ${m.subject}  [${m.uid}]`);
          }
        }
        return;
      }
      case "read": {
        if (!rest[0] || rest[1] === undefined) throw new MailError("usage: vic mail read <account> <uid>");
        const detail = await readMail(rest[0], rest[1], { folder: str(flags.folder), markSeen: !bool(flags.peek) });
        if (json) console.log(JSON.stringify(detail, null, 2));
        else {
          line(`From: ${detail.fromName ? `${detail.fromName} <${detail.from}>` : detail.from}`);
          line(`To: ${detail.to.join(", ")}${detail.cc.length ? `  Cc: ${detail.cc.join(", ")}` : ""}`);
          line(`Date: ${new Date(detail.date).toLocaleString()}`);
          line(`Subject: ${detail.subject}`);
          if (detail.attachments.length) line(`Attachments: ${detail.attachments.map((a) => `${a.filename} (${a.size} B)`).join(", ")}`);
          line("");
          line(detail.text.trim() || "(no text body)");
        }
        return;
      }
      case "mark": {
        if (!rest[0] || rest[1] === undefined) throw new MailError("usage: vic mail mark <account> <uid> [--unread]");
        await markMail(rest[0], rest[1], !bool(flags.unread), { folder: str(flags.folder) });
        line(bool(flags.unread) ? "Marked unread." : "Marked read.");
        return;
      }
      case "move": {
        if (!rest[0] || rest[1] === undefined) throw new MailError("usage: vic mail move <account> <uid> --to <folder>");
        const to = str(flags.to);
        if (!to) throw new MailError("--to <folder> is required");
        await moveMail(rest[0], rest[1], to, { folder: str(flags.folder) });
        line(`Moved to ${to}.`);
        return;
      }
      // The links in one message the person picked, filed in the library. Nothing is fetched beyond
      // the message itself and the unread flag is left alone unless `--seen` asks for it.
      case "save-links": {
        if (!rest[0] || rest[1] === undefined) throw new MailError("usage: vic mail save-links <account> <uid> [--folder <name>]");
        const result = await (deps.saveLinks ?? fileMailShares)(rest[0], rest[1], {
          folder: str(flags.folder),
          taskId: str(flags.task),
          markSeen: bool(flags.seen),
        });
        if (json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const who = result.message.from ? ` from ${result.message.from}` : "";
        line(`Message: ${result.message.subject}${who}  [${result.message.uid}]`);
        for (const entry of result.filed) {
          line(`${entry.created ? "Saved" : "Already saved"}: ${entry.item.title ?? entry.item.url}`);
          line(`  ${entry.item.url}`);
        }
        for (const entry of result.skipped) line(`Not filed: ${entry.url} — ${entry.reason}`);
        if (!result.filed.length && !result.skipped.length) line("No share links in this message.");
        return;
      }
      case "send": {
        if (!rest[0]) throw new MailError("an account id is required");
        const to = (str(flags.to) ?? "").split(",").map((v) => v.trim()).filter(Boolean);
        const cc = (str(flags.cc) ?? "").split(",").map((v) => v.trim()).filter(Boolean);
        const subject = str(flags.subject) ?? "";
        const body = str(flags["body-file"]) ? await Bun.file(str(flags["body-file"])!).text() : str(flags.body) ?? "";
        const sent = await sendMail(rest[0], { to, cc, subject, text: body });
        line(`Sent to ${sent.to.join(", ")}: ${sent.subject}`);
        return;
      }
      default:
        throw new MailError(`unknown mail command: ${command}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  }
}

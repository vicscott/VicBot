import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  archiveOutlookMail,
  createOutlookEvent,
  listOutlookCalendar,
  listOutlookMail,
  listOutlookMailFolders,
  loadOutlookTokens,
  loginOutlook,
  moveOutlookMail,
  outlookAccount,
  outlookConfigResolved,
  readOutlookMail,
  removeOutlookTokens,
  safeOutlookError,
  searchOutlookMail,
  sendOutlookMail,
  setOutlookMailRead,
  type OutlookConfig,
  type OutlookEvent,
  type OutlookMail,
  type OutlookMailChangeBatch,
  type OutlookMailFolder,
  type OutlookMailDetail,
} from "./outlook";

const HELP = `vic outlook — Microsoft 365 / Outlook connector

  vic outlook status [--json]
  vic outlook login
  vic outlook logout
  vic outlook mail list [--folder <id>] [--unread] [--limit 20] [--json]
  vic outlook mail read <message id> [--json]
  vic outlook mail search <text> [--folder <id>] [--limit 20] [--json]
  vic outlook mail folders [--under <folder id>] [--json]
  vic outlook mail mark <id> [<id> ...] (--read | --unread) [--json]
  vic outlook mail move <id> [<id> ...] --to <folder id> [--json]
  vic outlook mail archive <id> [<id> ...] [--json]
  vic outlook mail send --to a@example.com [--to b@example.com] [--cc c@example.com]
                          --subject "Subject" (--body "Text" | --body-file note.txt) [--json]
  vic outlook calendar list [--days 7 | --from ISO --to ISO] [--limit 20] [--json]
  vic outlook calendar add --subject "Event" --start ISO --end ISO
                          [--body "Text"] [--location "Room"] [--attendee a@example.com] [--json]

Environment:
  VICBOT_OUTLOOK_CLIENT_ID   Azure app client id (required)
  VICBOT_OUTLOOK_TENANT      common, organizations, consumers or a tenant id (default common)
  VICBOT_OUTLOOK_TOKEN_FILE  optional token path, default $VICBOT_HOME/outlook.json

The first login uses Microsoft's device-code flow: no public callback or client secret is needed.
Tokens stay on this host with owner-only permissions. Mail bodies are text-only when sent.
Message changes are explicit, limited to 25 ids per command, and archive is a reversible move.`;

function configured(): OutlookConfig {
  const cfg = outlookConfigResolved();
  if (!cfg) {
    throw new Error(
      "Outlook is not configured. Register an Azure app with public-client device-code flow and set VICBOT_OUTLOOK_CLIENT_ID. See docs/outlook.md.",
    );
  }
  return cfg;
}

function boundedFile(path: string): string {
  const full = resolve(path);
  const info = statSync(full);
  if (!info.isFile()) throw new Error(`${path} is not a regular file`);
  if (info.size > 200_000) throw new Error(`${path} is larger than 200 kB`);
  return readFileSync(full, "utf8");
}

function printMail(mail: OutlookMail | OutlookMailDetail): void {
  const when = mail.receivedAt ? new Date(mail.receivedAt).toLocaleString() : "unknown date";
  console.log(`${mail.id}  ${mail.isRead ? "read" : "UNREAD"}  ${when}`);
  console.log(`From: ${mail.from ?? "unknown"}`);
  if (mail.to.length) console.log(`To: ${mail.to.join(", ")}`);
  if ("cc" in mail && mail.cc.length) console.log(`Cc: ${mail.cc.join(", ")}`);
  console.log(`Subject: ${mail.subject}`);
  console.log("");
  console.log("body" in mail ? mail.body : mail.preview);
  if ("bodyTruncated" in mail && mail.bodyTruncated) console.log("\n[body truncated]");
  if (mail.hasAttachments) console.log("\nThis message has attachments; the connector does not download them.");
  if (mail.webLink) console.log(`\nOpen: ${mail.webLink}`);
}

function printEvent(event: OutlookEvent): void {
  const when = [event.start, event.end].filter(Boolean).join(" → ");
  console.log(`${event.id}  ${when}${event.timeZone ? ` ${event.timeZone}` : ""}${event.isAllDay ? "  all day" : ""}`);
  console.log(`  ${event.subject}`);
  if (event.location) console.log(`  Location: ${event.location}`);
  if (event.organizer) console.log(`  Organizer: ${event.organizer}`);
  if (event.onlineMeeting) console.log(`  Join: ${event.onlineMeeting}`);
  if (event.webLink) console.log(`  Open: ${event.webLink}`);
}

function printFolder(folder: OutlookMailFolder): void {
  const known = folder.wellKnownName ? ` [${folder.wellKnownName}]` : "";
  console.log(`${folder.id}  ${folder.displayName}${known}`);
  console.log(`  ${folder.totalItemCount} item${folder.totalItemCount === 1 ? "" : "s"}, ${folder.unreadItemCount} unread, ${folder.childFolderCount} child folder${folder.childFolderCount === 1 ? "" : "s"}`);
}

function printMailChanges(batch: OutlookMailChangeBatch, json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(batch, null, 2));
  } else {
    for (const result of batch.results) {
      if (!result.ok) console.log(`FAILED ${result.id}: ${result.error ?? "unknown error"}`);
      else if (batch.action === "read" || batch.action === "unread") console.log(`${batch.action === "read" ? "Read" : "Unread"} ${result.id}`);
      else console.log(`Moved ${result.id} → ${result.folderId ?? "another folder"}`);
    }
    console.log(`${batch.completed} completed, ${batch.failed} failed.`);
  }
  if (batch.failed) process.exitCode = 1;
}

function optionStrings(value: unknown): string[] {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return values.flatMap((item) => (typeof item === "string" ? item.split(",") : [])).map((item) => item.trim()).filter(Boolean);
}

async function mailCommand(args: string[]): Promise<void> {
  const [action = "list", ...rest] = args;
  if (action === "list" || action === "ls") {
    const { values } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        unread: { type: "boolean" },
        folder: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const limit = values.limit === undefined ? 20 : Number(values.limit);
    const rows = await listOutlookMail(configured(), { unread: values.unread, limit, folder: values.folder });
    if (values.json) return console.log(JSON.stringify(rows, null, 2));
    if (!rows.length) return console.log(values.unread ? "No unread messages." : "No messages.");
    for (const row of rows) {
      const when = row.receivedAt ? new Date(row.receivedAt).toLocaleString() : "unknown date";
      console.log(`${row.isRead ? " " : "●"} ${row.id}  ${when}  ${row.from ?? "unknown"}`);
      console.log(`  ${row.subject}`);
      if (row.preview) console.log(`  ${row.preview.replace(/\s+/g, " ").slice(0, 180)}`);
    }
    return;
  }
  if (action === "read") {
    const id = rest[0];
    if (!id) throw new Error("usage: vic outlook mail read <message id> [--json]");
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    if (positionals.length !== 1) throw new Error("usage: vic outlook mail read <message id> [--json]");
    const detail = await readOutlookMail(configured(), positionals[0]!);
    if (values.json) console.log(JSON.stringify(detail, null, 2));
    else printMail(detail);
    return;
  }
  if (action === "search") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        folder: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const query = positionals.join(" ").trim();
    if (!query) throw new Error("usage: vic outlook mail search <text> [--folder <id>] [--limit 20] [--json]");
    const limit = values.limit === undefined ? 20 : Number(values.limit);
    const rows = await searchOutlookMail(configured(), { query, folder: values.folder, limit });
    if (values.json) return console.log(JSON.stringify(rows, null, 2));
    if (!rows.length) return console.log("No matching messages.");
    for (const row of rows) {
      const when = row.receivedAt ? new Date(row.receivedAt).toLocaleString() : "unknown date";
      console.log(`${row.isRead ? " " : "●"} ${row.id}  ${when}  ${row.from ?? "unknown"}`);
      console.log(`  ${row.subject}`);
      if (row.preview) console.log(`  ${row.preview.replace(/\s+/g, " ").slice(0, 180)}`);
    }
    return;
  }
  if (action === "folders" || action === "folder") {
    const { values } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        under: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    const folders = await listOutlookMailFolders(configured(), { under: values.under, limit });
    if (values.json) return console.log(JSON.stringify(folders, null, 2));
    if (!folders.length) return console.log("No mail folders found.");
    for (const item of folders) printFolder(item);
    return;
  }
  if (action === "mark") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        read: { type: "boolean" },
        unread: { type: "boolean" },
        json: { type: "boolean" },
      },
    });
    if (Boolean(values.read) === Boolean(values.unread)) throw new Error("use exactly one of --read or --unread");
    const batch = await setOutlookMailRead(configured(), positionals, Boolean(values.read));
    printMailChanges(batch, values.json);
    return;
  }
  if (action === "move") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        to: { type: "string" },
        json: { type: "boolean" },
      },
    });
    if (!values.to) throw new Error("--to <folder id> is required");
    const batch = await moveOutlookMail(configured(), positionals, values.to);
    printMailChanges(batch, values.json);
    return;
  }
  if (action === "archive") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    const batch = await archiveOutlookMail(configured(), positionals);
    printMailChanges(batch, values.json);
    return;
  }
  if (action === "send") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        to: { type: "string", multiple: true },
        cc: { type: "string", multiple: true },
        subject: { type: "string" },
        body: { type: "string" },
        "body-file": { type: "string" },
        json: { type: "boolean" },
      },
    });
    if (!values.subject) throw new Error("--subject is required");
    if (values.body !== undefined && values["body-file"] !== undefined) throw new Error("use --body or --body-file, not both");
    const body = values["body-file"] !== undefined ? boundedFile(values["body-file"]) : values.body;
    if (!body?.trim()) throw new Error("--body or --body-file is required");
    const result = await sendOutlookMail(configured(), {
      to: optionStrings(values.to),
      cc: optionStrings(values.cc),
      subject: values.subject,
      body,
    });
    console.log(values.json ? JSON.stringify(result, null, 2) : `Sent "${result.subject}" to ${result.to.join(", ")}.`);
    return;
  }
  throw new Error("usage: vic outlook mail list|read|search|folders|mark|move|archive|send ...");
}

async function calendarCommand(args: string[]): Promise<void> {
  const [action = "list", ...rest] = args;
  if (action === "list" || action === "agenda") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        days: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const days = values.days === undefined ? 7 : Number(values.days);
    if (!Number.isFinite(days) || days <= 0 || days > 366) throw new Error("--days must be between 1 and 366");
    const from = values.from ? new Date(values.from) : new Date();
    const to = values.to ? new Date(values.to) : new Date(from.getTime() + days * 24 * 60 * 60_000);
    const limit = values.limit === undefined ? 20 : Number(values.limit);
    const rows = await listOutlookCalendar(configured(), { from: from.toISOString(), to: to.toISOString(), limit });
    if (values.json) return console.log(JSON.stringify(rows, null, 2));
    if (!rows.length) return console.log("No events in this window.");
    for (const event of rows) printEvent(event);
    return;
  }
  if (action === "add" || action === "create") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        subject: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        body: { type: "string" },
        location: { type: "string" },
        attendee: { type: "string", multiple: true },
        json: { type: "boolean" },
      },
    });
    if (!values.subject || !values.start || !values.end) throw new Error("--subject, --start and --end are required");
    const event = await createOutlookEvent(configured(), {
      subject: values.subject,
      start: values.start,
      end: values.end,
      body: values.body,
      location: values.location,
      attendees: optionStrings(values.attendee),
    });
    if (values.json) console.log(JSON.stringify(event, null, 2));
    else {
      console.log("Created event.");
      printEvent(event);
    }
    return;
  }
  throw new Error("usage: vic outlook calendar list|add ...");
}

export async function outlookCommand(argv: string[]): Promise<void> {
  const [command = "status", ...rest] = argv;
  switch (command) {
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    case "status": {
      const cfg = outlookConfigResolved();
      if (!cfg) {
        console.log("Outlook is not configured.");
        console.log("Set VICBOT_OUTLOOK_CLIENT_ID after registering a public-client Azure app; see docs/outlook.md.");
        return;
      }
      let tokens = null;
      try {
        tokens = loadOutlookTokens(cfg);
      } catch (err) {
        if (rest.includes("--json")) console.log(JSON.stringify({ configured: true, signedIn: false, problem: safeOutlookError(err) }, null, 2));
        else console.log(`Outlook: ${(err as Error).message}`);
        process.exitCode = 1;
        return;
      }
      if (!tokens) {
        if (rest.includes("--json")) console.log(JSON.stringify({ configured: true, signedIn: false, tenant: cfg.tenant, scopes: cfg.scopes }, null, 2));
        else console.log(`Outlook is configured for tenant ${cfg.tenant}, but not signed in. Run "vic outlook login".`);
        return;
      }
      try {
        const account = await outlookAccount(cfg);
        if (rest.includes("--json")) console.log(JSON.stringify({ configured: true, signedIn: true, tenant: cfg.tenant, account, expiresAt: tokens.expiresAt }, null, 2));
        else {
          console.log(`Signed in as ${account.displayName ?? account.mail ?? account.userPrincipalName ?? "an unknown account"}`);
          if (account.mail || account.userPrincipalName) console.log(account.mail ?? account.userPrincipalName);
          console.log(`Mail and calendar are available. Token expires ${new Date(tokens.expiresAt).toLocaleString()}; it refreshes automatically.`);
        }
      } catch (err) {
        if (rest.includes("--json")) console.log(JSON.stringify({ configured: true, signedIn: false, problem: safeOutlookError(err) }, null, 2));
        else console.log(`Outlook: ${safeOutlookError(err)}`);
        process.exitCode = 1;
      }
      return;
    }
    case "login": {
      const cfg = configured();
      const tokens = await loginOutlook(cfg, (code) => {
        console.log(`Open: ${code.verificationUri}`);
        console.log(`Code: ${code.userCode}`);
        console.log(`\n${code.message}\nWaiting for sign-in…`);
      });
      let label = `${cfg.tenant} / ${new Date(tokens.expiresAt).toLocaleString()}`;
      try {
        const account = await outlookAccount(cfg);
        label = `${account.displayName ?? account.mail ?? account.userPrincipalName ?? "account"} · token ${new Date(tokens.expiresAt).toLocaleString()}`;
      } catch {}
      console.log(`Signed in. ${label}`);
      return;
    }
    case "logout":
      console.log(removeOutlookTokens(configured()) ? "Outlook tokens removed from this host." : "Outlook was not signed in.");
      return;
    case "mail":
      await mailCommand(rest);
      return;
    case "calendar":
      await calendarCommand(rest);
      return;
    default:
      console.log(HELP);
      throw new Error(`unknown outlook command "${command}"`);
  }
}

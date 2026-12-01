import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "./config";
import { redactCredentials } from "./log";
import { db, newId } from "./store";

/**
 * Feedback from the page goes to the maintainer's mailbox. Each message is stored first, then sent
 * with the Agent Mail CLI (agently-cli) when it is installed and signed in on this host; failures are
 * retried by the timer. Without the CLI the caller gets a mailto: link instead. Only what the person
 * typed, an optional contact address, the VicBot version and the OS are sent.
 */
export const DEFAULT_FEEDBACK_TO = "vicbotbug1@agent.qq.com";

export function feedbackTo(): string {
  return process.env.VICBOT_FEEDBACK_TO || DEFAULT_FEEDBACK_TO;
}

export interface FeedbackRow {
  id: string;
  text: string;
  contact: string | null;
  page: string | null;
  device: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  error: string | null;
  createdAt: number;
  sentAt: number | null;
}

const MAX_TEXT = 5000;
const MAX_ATTEMPTS = 5;
const PER_HOUR = 10;
/** Below the Agent Mail account's daily send quota of 50. */
const PER_DAY = 40;
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[A-Za-z]{2,24}$/;

function save(row: FeedbackRow): FeedbackRow {
  db().db.query("INSERT OR REPLACE INTO feedback (id, created_at, status, data) VALUES (?, ?, ?, ?)").run(row.id, row.createdAt, row.status, JSON.stringify(row));
  return row;
}

export function feedbackRows(status?: FeedbackRow["status"]): FeedbackRow[] {
  const rows = status
    ? db().db.query("SELECT data FROM feedback WHERE status = ? ORDER BY created_at DESC LIMIT 200").all(status)
    : db().db.query("SELECT data FROM feedback ORDER BY created_at DESC LIMIT 200").all();
  return (rows as { data: string }[]).map((r) => JSON.parse(r.data) as FeedbackRow);
}

function subject(row: FeedbackRow): string {
  const first = row.text.replace(/\s+/g, " ").trim().slice(0, 60);
  return `VicBot feedback: ${first}${row.text.length > 60 ? "…" : ""}`;
}

function body(row: FeedbackRow): string {
  return [
    row.text,
    "",
    "---",
    `Contact: ${row.contact ?? "(none)"}`,
    `VicBot ${VERSION} · ${platform()} ${release()}`,
    row.page ? `Page: ${row.page}` : null,
    `Sent: ${new Date(row.createdAt).toISOString()} · id ${row.id}`,
  ]
    .filter((l) => l !== null)
    .join("\n");
}

export function mailtoFor(row: Pick<FeedbackRow, "text" | "contact" | "page" | "createdAt" | "id">): string {
  const full = row as FeedbackRow;
  return `mailto:${feedbackTo()}?subject=${encodeURIComponent(subject(full))}&body=${encodeURIComponent(body(full))}`;
}

export function mailCli(): string | null {
  return process.env.VICBOT_AGENTLY_CLI || Bun.which("agently-cli");
}

export type FeedbackSender = (to: string, subject: string, body: string) => Promise<void>;

/** Sends with agently-cli. The body goes through a file in a private temp directory, never a shell. */
async function sendWithCli(to: string, subj: string, text: string): Promise<void> {
  const cli = mailCli();
  if (!cli) throw new Error("agently-cli is not installed");
  const dir = mkdtempSync(join(tmpdir(), "vicbot-feedback-"));
  try {
    writeFileSync(join(dir, "body.txt"), text, { mode: 0o600 });
    const child = Bun.spawn([cli, "message", "+send", "--to", to, "--subject", subj, "--body-file", "./body.txt", "--body-format", "plain", "--confirmed"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timer);
    if (code !== 0) {
      let message = err.trim() || out.trim();
      try {
        message = (JSON.parse(out) as { error?: { message?: string } }).error?.message ?? message;
      } catch {}
      throw new Error(`agently-cli exited ${code}${code === 3 ? " (sign in again: agently-cli auth login)" : ""}: ${message.slice(0, 300)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let sender: FeedbackSender = sendWithCli;

/** For tests and hosted editions. null restores agently-cli. */
export function setFeedbackSender(next: FeedbackSender | null): void {
  sender = next ?? sendWithCli;
}

async function deliver(row: FeedbackRow): Promise<FeedbackRow> {
  row.attempts += 1;
  try {
    await sender(feedbackTo(), subject(row), body(row));
    row.status = "sent";
    row.sentAt = Date.now();
    row.error = null;
  } catch (err) {
    row.status = row.attempts >= MAX_ATTEMPTS ? "failed" : "pending";
    row.error = (err as Error).message.slice(0, 300);
  }
  return save(row);
}

export interface FeedbackResult {
  id: string;
  status: FeedbackRow["status"];
  delivered: boolean;
  /** Present when the message could not be sent from this host; opening it sends from the person's own mail app. */
  mailto: string | null;
  error: string | null;
}

export async function submitFeedback(input: { text: unknown; contact?: unknown; page?: unknown }, device: string): Promise<FeedbackResult> {
  const text = typeof input.text === "string" ? redactCredentials(input.text.trim()) : "";
  if (!text) throw new Error("write some feedback first");
  if (text.length > MAX_TEXT) throw new Error(`feedback is limited to ${MAX_TEXT} characters`);
  const contact = typeof input.contact === "string" && input.contact.trim() ? input.contact.trim() : null;
  if (contact && !EMAIL.test(contact)) throw new Error("the contact must be an email address");
  const page = typeof input.page === "string" ? input.page.replace(/[^\w\-./#?=&]/g, "").slice(0, 120) || null : null;
  const now = Date.now();
  const recent = feedbackRows();
  if (recent.filter((r) => r.createdAt >= now - 60 * 60 * 1000).length >= PER_HOUR) throw new Error("too much feedback in the last hour; try again later");
  if (recent.filter((r) => r.createdAt >= now - 24 * 60 * 60 * 1000).length >= PER_DAY) throw new Error("too much feedback today; try again tomorrow");
  const row = save({ id: newId("fb_"), text, contact, page, device, status: "pending", attempts: 0, error: null, createdAt: Date.now(), sentAt: null });
  db().ledger({ taskId: null, runId: null, action: "feedback.submit", initiator: "person", device, detail: { id: row.id, chars: text.length } });
  const canSend = sender !== sendWithCli || !!mailCli();
  const done = canSend ? await deliver(row) : row;
  const delivered = done.status === "sent";
  return { id: done.id, status: done.status, delivered, mailto: delivered ? null : mailtoFor(done), error: canSend ? done.error : "agently-cli is not installed on this host" };
}

let retryAt = 0;

/** Timer hook: retries unsent feedback every ten minutes. */
export async function feedbackTick(now = Date.now()): Promise<void> {
  if (now - retryAt < 10 * 60 * 1000) return;
  retryAt = now;
  if (sender === sendWithCli && !mailCli()) return;
  for (const row of feedbackRows("pending").reverse()) await deliver(row);
}

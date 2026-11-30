/**
 * A local, repeatable probe of the CLI attachment path.
 *
 * It starts a fresh daemon on loopback with a temporary home, runs the real `vic run --attach`
 * command, and then checks through the API that the file was stored, extracted, claimed by the
 * task and downloadable byte-for-byte. It never contacts anything outside loopback and runs no
 * real model. With only the null harness installed a task can still block for a reviewer, so this
 * says nothing about the answer or research quality.
 *
 * Run: bun scripts/cli-attach-probe.ts
 */
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { AttachmentsView, AttachmentSearchView, Task } from "../src/types";

const ROOT = join(import.meta.dir, "..");
const home = mkdtempSync(join(tmpdir(), "vicbot-cli-attach-probe-"));
const stat = lstatSync(home);
const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
const real = realpathSync(home);
const tempRoot = realpathSync(tmpdir());
if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || !real.startsWith(tempRoot + sep)) {
  throw new Error(`refusing to use an unexpected temporary directory: ${home}`);
}

const failures: string[] = [];
function check(ok: boolean, what: string): void {
  console.log(`${ok ? "ok " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
}

function section(title: string, body = ""): void {
  console.log(`\n## ${title}${body ? `\n${body}` : ""}`);
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  return port;
}

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  VICBOT_HOME: home,
  VICBOT_MEMORY_DIR: join(home, "memory"),
  VICBOT_WORK_DIR: join(home, "work"),
  VICBOT_HARNESSES: "null",
  VICBOT_PORT: String(port),
  VICBOT_LOCAL_TRUST: "1",
};
delete (env as Record<string, string | undefined>).VICBOT_URL;
delete (env as Record<string, string | undefined>).VICBOT_TOKEN;
delete (env as Record<string, string | undefined>).VICBOT_ALLOWED_HOSTS;

const daemon = Bun.spawn([process.execPath, "src/cli.ts", "serve"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
let daemonStopped = false;

async function stopDaemon(): Promise<void> {
  if (daemonStopped) return;
  daemonStopped = true;
  daemon.kill("SIGTERM");
  const exited = await Promise.race([daemon.exited, Bun.sleep(8_000).then(() => null)]);
  if (exited === null) {
    daemon.kill("SIGKILL");
    await daemon.exited;
  }
}

try {
  let healthy = false;
  for (let i = 0; i < 100 && !healthy; i += 1) {
    try {
      const res = await fetch(`${origin}/healthz`);
      healthy = res.ok;
    } catch {
      await Bun.sleep(100);
    }
  }
  if (!healthy) {
    const err = await new Response(daemon.stderr).text();
    throw new Error(`the probe daemon did not become healthy: ${err.slice(0, 500)}`);
  }
  section("daemon", `healthy at ${origin} with VICBOT_HOME=${home}`);

  const work = join(home, "cli-work");
  const paper = join(home, "paper.md");
  const content = "# Cohort access\n\nThe ABCD cohort requires a signed Data Use Certification.\n";
  writeFileSync(paper, content);
  mkdirSync(work, { recursive: true });

  const cli = Bun.spawn([process.execPath, "src/cli.ts", "run", "Summarize the attached note.", "--attach", paper, "--cwd", work], {
    cwd: ROOT,
    env: { ...env, VICBOT_URL: origin },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  section("vic run --attach", out.trim() || err.trim());
  check(code === 0, "the CLI exited 0");
  const taskId = /^(\S+)/m.exec(out)?.[1];
  check(!!taskId && taskId.startsWith("t"), "the CLI printed the created task id");
  if (!taskId) throw new Error("no task id to inspect");

  const detail = await (await fetch(`${origin}/v1/tasks/${taskId}`)).json() as { task: Task };
  check(detail.task.cwd === work, "the explicit --cwd named the daemon-side working folder");

  const view = await (await fetch(`${origin}/v1/tasks/${taskId}/attachments`)).json() as AttachmentsView;
  section("task attachments", JSON.stringify(view.attachments.map((a) => ({ id: a.id, name: a.name, status: a.status, bytes: a.bytes, textChars: a.textChars, taskId: a.taskId })), null, 2));
  const attachment = view.attachments[0];
  check(view.attachments.length === 1, "the message claimed exactly one attachment");
  check(!!attachment && attachment.name === "paper.md", "the stored name is the local file name");
  check(!!attachment && attachment.status === "ready", "text extraction finished as ready");
  check(!!attachment && attachment.bytes === Buffer.byteLength(content), "the stored size matches the local file");
  check(!!attachment && attachment.textChars > 0, "extracted text was indexed");
  check(!!attachment && attachment.taskId === taskId, "the attachment is owned by the created task");

  if (attachment) {
    const download = await fetch(`${origin}/v1/attachments/${attachment.id}`);
    const bytes = await download.text();
    check(download.ok && bytes === content, "the download is byte-for-byte the uploaded file");
    const search = await (await fetch(`${origin}/v1/attachments/search?q=ABCD`)).json() as AttachmentSearchView;
    check(search.items.some((item) => item.id === attachment.id), "full-text search finds the extracted sentence");
  }

  const blocked = [detail.task.status, ...(detail.task.statusReason ? [detail.task.statusReason] : [])].join(": ");
  section("task status", `${blocked}\nNOTE: the null harness is not a researcher; a block for a reviewer or an answer from it is plumbing, not research quality.`);
} finally {
  await stopDaemon();
  const after = lstatSync(home);
  if (after.isDirectory() && !after.isSymbolicLink() && after.uid === uid && realpathSync(home) === real) {
    rmSync(home, { recursive: true, force: true });
  }
}

console.log(`\n${failures.length ? `FAILED: ${failures.length}` : "all CLI attachment probes passed"}`);
if (failures.length) process.exitCode = 1;

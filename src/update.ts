import { existsSync } from "node:fs";
import { join } from "node:path";
import { COMPILED, ROOT } from "./config";
import { hostSay, openCard } from "./engine/host";
import { db } from "./store";
import { busy } from "./wake/worker";

/**
 * Updates from GitHub for a git checkout. The daemon fetches its upstream branch every few hours.
 * When new commits exist it opens one card per upstream head; applying is a fast-forward only, it
 * refuses a checkout with local edits or local commits, runs `bun install` when the lockfile
 * changed, then restarts the daemon. VICBOT_AUTO_UPDATE=1 applies without the card, when idle.
 * VICBOT_UPDATE_CHECK=0 turns checking off.
 */
export interface UpdateStatus {
  supported: boolean;
  problem: string | null;
  branch: string | null;
  upstream: string | null;
  current: string | null;
  latest: string | null;
  behind: number;
  ahead: number;
  dirty: boolean;
  commits: string[];
  checkedAt: number | null;
}

const CHECK_MS = 6 * 60 * 60 * 1000;
let last: UpdateStatus | null = null;
let busyUpdating = false;

async function git(args: string[], ms = 30_000): Promise<{ ok: boolean; out: string; err: string }> {
  const child = Bun.spawn(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  return { ok: code === 0, out: out.trim(), err: err.trim() };
}

function empty(problem: string | null, supported = false): UpdateStatus {
  return { supported, problem, branch: null, upstream: null, current: null, latest: null, behind: 0, ahead: 0, dirty: false, commits: [], checkedAt: Date.now() };
}

export function updateCheckEnabled(): boolean {
  return process.env.VICBOT_UPDATE_CHECK !== "0";
}

/** Fetches the upstream branch and compares it with HEAD. Never changes the working tree. */
export async function checkForUpdate(): Promise<UpdateStatus> {
  if (COMPILED) return (last = empty("a compiled executable updates by downloading a new release"));
  if (!existsSync(join(ROOT, ".git"))) return (last = empty("this install is not a git checkout"));
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (!branch.ok || !upstream.ok) return (last = empty("the current branch has no upstream to update from"));
  const remote = upstream.out.split("/")[0]!;
  const fetched = await git(["fetch", "--quiet", remote], 60_000);
  if (!fetched.ok) return (last = { ...empty(`git fetch failed: ${fetched.err.split("\n")[0] ?? "unknown error"}`, true), branch: branch.out, upstream: upstream.out });
  const counts = await git(["rev-list", "--left-right", "--count", `HEAD...${upstream.out}`]);
  const [ahead, behind] = counts.out.split(/\s+/).map(Number);
  const current = (await git(["rev-parse", "--short", "HEAD"])).out;
  const latest = (await git(["rev-parse", "--short", upstream.out])).out;
  const dirty = (await git(["status", "--porcelain", "--untracked-files=no"])).out.length > 0;
  const log = behind ? (await git(["log", "--format=%h %s", "-n", "10", `HEAD..${upstream.out}`])).out : "";
  last = {
    supported: true,
    problem: null,
    branch: branch.out,
    upstream: upstream.out,
    current,
    latest,
    behind: behind ?? 0,
    ahead: ahead ?? 0,
    dirty,
    commits: log ? log.split("\n").map((l) => l.slice(0, 160)) : [],
    checkedAt: Date.now(),
  };
  return last;
}

export function lastUpdateStatus(): UpdateStatus | null {
  return last;
}

/** Why a fast-forward cannot be applied now, or null. */
export function blockedReason(s: UpdateStatus): string | null {
  if (!s.supported) return s.problem;
  if (s.problem) return s.problem;
  if (!s.behind) return "already up to date";
  if (s.dirty) return "the checkout has uncommitted changes; commit or stash them first";
  if (s.ahead) return `the checkout has ${s.ahead} local commit(s) not on ${s.upstream}; push or rebase them first`;
  return null;
}

export type Restart = (reason: string) => void;
let restart: Restart | null = null;

/** The server registers how to restart itself; tests leave it unset. */
export function setRestart(fn: Restart | null): void {
  restart = fn;
}

/** Fast-forwards to the upstream head, installs dependencies if the lockfile moved, then restarts. */
export async function applyUpdate(): Promise<{ ok: boolean; message: string; from?: string; to?: string }> {
  if (busyUpdating) return { ok: false, message: "an update is already running" };
  busyUpdating = true;
  try {
    const s = await checkForUpdate();
    const why = blockedReason(s);
    if (why) return { ok: false, message: why };
    const before = (await git(["rev-parse", "HEAD"])).out;
    const merged = await git(["merge", "--ff-only", "--quiet", s.upstream!]);
    if (!merged.ok) return { ok: false, message: `fast-forward failed: ${merged.err.split("\n")[0] ?? "unknown error"}` };
    const changed = (await git(["diff", "--name-only", before, "HEAD"])).out.split("\n");
    if (changed.includes("bun.lock") || changed.includes("package.json")) {
      const install = Bun.spawn(["bun", "install", "--frozen-lockfile"], { cwd: ROOT, stdout: "ignore", stderr: "pipe", stdin: "ignore" });
      const err = await new Response(install.stderr).text();
      if ((await install.exited) !== 0) {
        await git(["reset", "--keep", before]);
        return { ok: false, message: `bun install failed, the update was rolled back: ${err.trim().split("\n").at(-1) ?? ""}` };
      }
    }
    db().ledger({ taskId: null, runId: null, action: "update.apply", initiator: "person", device: null, detail: { from: s.current, to: s.latest, commits: s.behind } });
    const message = `Updated ${s.current} → ${s.latest} (${s.behind} commit${s.behind === 1 ? "" : "s"}).`;
    if (restart) {
      hostSay(`${message} Restarting now; running tasks resume after the restart.`, null, "status");
      setTimeout(() => restart?.(`update to ${s.latest}`), 500);
    } else {
      hostSay(`${message} Restart the daemon to run it.`, null, "status");
    }
    return { ok: true, message, from: s.current ?? undefined, to: s.latest ?? undefined };
  } finally {
    busyUpdating = false;
  }
}

function cardFor(latest: string) {
  return db().cards().find((c) => c.kind === "update" && c.data?.latest === latest);
}

/** Opens one card per upstream head, retiring cards for older heads. */
function offer(s: UpdateStatus): void {
  if (!s.latest || cardFor(s.latest)) return;
  const store = db();
  for (const c of store.cards({ open: true })) if (c.kind === "update") store.putCard({ ...c, status: "expired" });
  const why = blockedReason(s);
  const list = s.commits.map((c) => `- ${c}`).join("\n");
  openCard({
    taskId: null,
    kind: "update",
    title: `VicBot update: ${s.behind} new commit${s.behind === 1 ? "" : "s"} on ${s.upstream}`,
    body: `${s.current} → ${s.latest}\n\n${list}${s.behind > s.commits.length ? `\n- …and ${s.behind - s.commits.length} more` : ""}${why ? `\n\nCannot update automatically: ${why}.` : "\n\nUpdating fast-forwards this checkout and restarts the daemon. Running tasks are drained first and resume after the restart."}`,
    options: why ? [{ id: "later", label: "OK" }] : [
      { id: "apply", label: "Update and restart", irreversible: true },
      { id: "later", label: "Later" },
    ],
    allowText: false,
    data: { latest: s.latest },
  });
}

let checkedAt = 0;

/** Timer hook: checks every six hours; with VICBOT_AUTO_UPDATE=1 applies when no task is running. */
export async function updateTick(now = Date.now()): Promise<void> {
  if (!updateCheckEnabled() || now - checkedAt < CHECK_MS) return;
  checkedAt = now;
  const s = await checkForUpdate();
  if (!s.behind) return;
  if (process.env.VICBOT_AUTO_UPDATE === "1" && !blockedReason(s) && busy() === 0) {
    await applyUpdate();
    return;
  }
  offer(s);
}

export function answerUpdateCard(option: string | null): void {
  if (option !== "apply") return;
  void applyUpdate().then((r) => {
    if (!r.ok) hostSay(`Update not applied: ${r.message}.`, null, "status");
  });
}

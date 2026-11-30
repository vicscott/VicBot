import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const children: ReturnType<typeof Bun.spawn>[] = [];
const cleanup: string[] = [];

setDefaultTimeout(30_000);

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port ?? 0;
  probe.stop(true);
  return port;
}

function daemon(home: string, port: number, extra: Record<string, string> = {}): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "serve"], {
    cwd: ROOT,
    env: { ...process.env, VICBOT_HOME: home, VICBOT_PORT: String(port), VICBOT_HARNESSES: "null", VICBOT_SHUTDOWN_GRACE_MS: "1500", ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  return child;
}

async function healthy(port: number): Promise<void> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error("daemon did not become healthy");
}

async function waitForFile(path: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function event(port: number, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID(), ...payload }),
  });
  if (!res.ok) throw new Error(`event failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

interface Detail {
  task: { id: string; status: string; statusReason: string | null; snapshot?: boolean; cwd: string };
  runs: {
    id: string;
    status: string;
    outcome: string | null;
    purpose: string;
    reservedCostUsd?: number;
    harnessStarted?: boolean;
    snapshot?: {
      files: number;
      complete: boolean;
      changes: { observedAt: number; complete: boolean; reason: string | null; added: number; modified: number; deleted: number; paths: { path: string; kind: string }[]; truncated: boolean } | null;
    } | null;
    snapshotError?: string | null;
  }[];
  cards: { id: string; kind: string; status: string; options: { id: string }[] }[];
  notes: { id: string; status: string; text: string }[];
}

async function detail(port: number, id: string): Promise<Detail> {
  return (await (await fetch(`http://127.0.0.1:${port}/v1/tasks/${id}`)).json()) as Detail;
}

async function waitStatus(port: number, id: string, statuses: string[]): Promise<Detail> {
  const end = Date.now() + 20_000;
  let last: Detail | null = null;
  while (Date.now() < end) {
    last = await detail(port, id);
    if (statuses.includes(last.task.status)) return last;
    await Bun.sleep(100);
  }
  throw new Error(`task ${id} did not reach ${statuses.join("/")} (last ${last?.task.status})`);
}

async function waitRuns(port: number, id: string, count: number): Promise<Detail> {
  const end = Date.now() + 20_000;
  let last: Detail | null = null;
  while (Date.now() < end) {
    last = await detail(port, id);
    if (last.runs.length >= count && last.task.status === "done") return last;
    await Bun.sleep(100);
  }
  throw new Error(`task ${id} did not finish run ${count} (last ${last?.task.status}, ${last?.runs.length} runs)`);
}

test("an opted-in VicBot task captures its folder and reports the files the run added", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep me\n");
  const port = await freePort();
  daemon(home, port);
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=note.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const id = (created.task as { id: string }).id;
  const done = await waitStatus(port, id, ["done"]);
  expect(done.task.snapshot).toBe(true);
  const work = done.runs.find((r) => r.outcome === "pass");
  expect(work).toBeDefined();
  expect(work!.snapshot?.files).toBe(1);
  expect(work!.snapshot?.changes).toMatchObject({ added: 1, modified: 0, deleted: 0 });
  expect(work!.snapshot?.changes?.paths).toContainEqual({ path: "note.txt", kind: "added" });
  expect(readFileSync(join(project, "note.txt"), "utf8")).toContain("written by null");

  const manifest = JSON.parse(readFileSync(join(home, "snapshots", id, work!.id, "manifest.json"), "utf8")) as {
    files: { path: string; hash: string }[];
    changes?: unknown;
  };
  expect(manifest.files.map((f) => f.path)).toEqual(["keep.txt"]);
  expect(manifest.files[0]!.hash).toMatch(/^[a-f0-9]{64}$/);

  const snapRes = await fetch(`http://127.0.0.1:${port}/v1/tasks/${id}/snapshots/${work!.id}`);
  expect(snapRes.status).toBe(200);
  const snap = (await snapRes.json()) as { files: { path: string }[]; snapshot: { runId: string }; cwd: string };
  expect(snap.snapshot.runId).toBe(work!.id);
  expect(snap.files.map((f) => f.path)).toEqual(["keep.txt"]);
  expect(JSON.stringify(snap)).not.toContain(manifest.files[0]!.hash);
  expect(snap.cwd).toBe(realpathSync(project));

  const previewRes = await fetch(`http://127.0.0.1:${port}/v1/tasks/${id}/snapshots/${work!.id}/restore`);
  expect(previewRes.status).toBe(200);
  const preview = (await previewRes.json()) as {
    complete: boolean;
    blockers: unknown[];
    actions: { write: number; delete: number; mkdir: number; rmdir: number; keep: number; unchanged: number };
    paths: { path: string; action: string; kind: string }[];
    note: string;
  };
  expect(preview.complete).toBe(true);
  expect(preview.blockers).toEqual([]);
  expect(preview.actions).toMatchObject({ write: 0, delete: 1, mkdir: 0, rmdir: 0, keep: 0, unchanged: 1 });
  expect(preview.paths).toEqual([{ path: "note.txt", action: "delete", kind: "file" }]);
  expect(preview.note).toContain("Nothing in the working folder was changed");
  expect(JSON.stringify(preview)).not.toContain(manifest.files[0]!.hash);

  const previewCli = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "restore", id, "--run", work!.id, "--preview"], {
    cwd: ROOT,
    env: { ...process.env, VICBOT_URL: `http://127.0.0.1:${port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [previewOut, previewErr, previewCode] = await Promise.all([new Response(previewCli.stdout).text(), new Response(previewCli.stderr).text(), previewCli.exited]);
  expect(previewCode).toBe(0);
  expect(previewErr).toBe("");
  expect(previewOut).toContain("Restore preview");
  expect(previewOut).toContain("- note.txt · delete");
  expect(previewOut).toContain("Applying a restore is not implemented yet.");
  expect(readFileSync(join(project, "note.txt"), "utf8")).toContain("written by null");

  const noRun = await fetch(`http://127.0.0.1:${port}/v1/tasks/${id}/snapshots/r_missing/restore`);
  expect(noRun.status).toBe(404);
  const noTask = await fetch(`http://127.0.0.1:${port}/v1/tasks/t_missing/snapshots/${work!.id}/restore`);
  expect(noTask.status).toBe(404);

  const cli = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "snapshots", id, "--run", work!.id], {
    cwd: ROOT,
    env: { ...process.env, VICBOT_URL: `http://127.0.0.1:${port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  expect(code).toBe(0);
  expect(err).toBe("");
  expect(out).toContain("changes since capture: +1 ~0 -0");
  expect(out).toContain("+ note.txt");
  expect(out).not.toContain(manifest.files[0]!.hash);

  const missing = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID(), type: "snapshot", taskId: id }),
  });
  expect(missing.status).toBe(400);
  expect(((await missing.json()) as { error: string }).error).toContain("enabled must be true or false");
});

test("an impossible capture blocks the run, and the card can retry without snapshots", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  cleanup.push(home);
  const port = await freePort();
  daemon(home, port);
  await healthy(port);
  // The data folder contains the snapshot store, so it is refused by design. Nothing runs.
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=note.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: home,
    snapshot: true,
  });
  const id = (created.task as { id: string }).id;
  const blocked = await waitStatus(port, id, ["blocked"]);
  expect(blocked.task.statusReason).toContain("snapshot store");
  const failedRun = blocked.runs.find((r) => r.snapshotError);
  expect(failedRun?.outcome).toBe("snapshot-failed");
  expect(existsSync(join(home, "note.txt"))).toBe(false);
  const card = blocked.cards.find((c) => c.kind === "blocked" && c.status === "open");
  expect(card?.options.map((o) => o.id)).toEqual(["retry", "no-snapshot", "close"]);
  await event(port, { type: "answer", cardId: card!.id, option: "no-snapshot" });
  const done = await waitStatus(port, id, ["done"]);
  expect(done.task.snapshot).toBe(false);
  const failed = done.runs.find((r) => r.snapshotError);
  expect(failed).toBeDefined();
  expect(existsSync(join(home, "note.txt"))).toBe(true);
  const usage = (await (await fetch(`http://127.0.0.1:${port}/v1/usage`)).json()) as { recent: { id: string }[] };
  expect(usage.recent.some((r) => r.id === failed!.id)).toBe(false);
});

test("the daemon-wide switch opts new tasks in without a per-task flag", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const port = await freePort();
  daemon(home, port, { VICBOT_SNAPSHOT: "1" });
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=note.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
  });
  const id = (created.task as { id: string }).id;
  const done = await waitStatus(port, id, ["done"]);
  expect(done.task.snapshot).toBe(true);
  expect(done.runs.find((r) => r.outcome === "pass")?.snapshot?.changes?.added).toBe(1);

  const optedOut = await event(port, {
    type: "say",
    text: "another note please #null:write=opted-out.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: false,
  });
  const outId = (optedOut.task as { id: string }).id;
  const outDone = await waitStatus(port, outId, ["done"]);
  expect(outDone.task.snapshot).toBe(false);
  expect(outDone.runs.every((r) => !r.snapshot)).toBe(true);

  const cli = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "run", "cli note #null:write=cli.txt", "--cwd", project, "--no-snapshot"], {
    cwd: ROOT,
    env: { ...process.env, VICBOT_URL: `http://127.0.0.1:${port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [cliOut, cliErr, cliCode] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  expect(cliErr).toBe("");
  expect(cliCode).toBe(0);
  const cliId = cliOut.trim().split(/\s+/)[0];
  expect(cliId).toMatch(/^t[0-9a-z]+$/);
  const cliDone = await waitStatus(port, cliId!, ["done"]);
  expect(cliDone.task.snapshot).toBe(false);
  expect(cliDone.runs.every((r) => !r.snapshot)).toBe(true);
});

test("a say aimed at an existing task switches snapshots on for its next run", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const port = await freePort();
  daemon(home, port);
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=first.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
  });
  const id = (created.task as { id: string }).id;
  const first = await waitStatus(port, id, ["done"]);
  expect(first.task.snapshot).not.toBe(true);
  const before = first.runs.length;
  await event(port, { type: "say", taskId: id, text: "write another #null:write=second.txt", snapshot: true });
  const next = await waitRuns(port, id, before + 1);
  expect(next.task.snapshot).toBe(true);
  expect(first.runs.every((r) => !r.snapshot)).toBe(true);
  const captured = next.runs.find((r) => r.snapshot !== null && r.snapshot !== undefined);
  expect(captured).toBeDefined();
  expect(captured!.snapshot).toMatchObject({ files: 2, complete: true });
  expect(captured!.snapshot!.changes?.complete).toBe(true);

  const cli = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "snapshot", id, "off"], {
    cwd: ROOT,
    env: { ...process.env, VICBOT_URL: `http://127.0.0.1:${port}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  expect(code).toBe(0);
  expect(err).toBe("");
  expect(out).toContain("snapshots off");
  expect((await detail(port, id)).task.snapshot).toBe(false);
});

test("a framed say carries an explicit snapshot choice", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  const port = await freePort();
  daemon(home, port);
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=first.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
  });
  const id = (created.task as { id: string }).id;
  await waitStatus(port, id, ["done"]);
  await event(port, { type: "say", context: id, text: "please keep going with this", snapshot: true });
  expect((await detail(port, id)).task.snapshot).toBe(true);
});

test("a cancelled task cannot be switched on, and a split keeps the source choice", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  const port = await freePort();
  daemon(home, port, { VICBOT_NULL_DELAY_MS: "800" });
  await healthy(port);

  const created = await event(port, {
    type: "say",
    text: "start something #null:write=cancelled.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: false,
  });
  const id = (created.task as { id: string }).id;
  await event(port, { type: "cancel", taskId: id });
  const cancelled = await waitStatus(port, id, ["cancelled"]);
  expect(cancelled.task.snapshot).toBe(false);

  const refused = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID(), type: "say", taskId: id, text: "switch it on", snapshot: true }),
  });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: string }).error).toContain("cancelled");
  expect((await detail(port, id)).task.snapshot).toBe(false);

  const source = await event(port, {
    type: "say",
    text: "a source conversation #null:write=source.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const sourceId = (source.task as { id: string }).id;
  const said = await event(port, { type: "say", taskId: sourceId, text: "split this into its own conversation" });
  const row = said.row as { id: number };
  const split = await event(port, { type: "reframe", rowId: row.id, to: "new" });
  expect((split.task as { snapshot?: boolean }).snapshot).toBe(true);
});

test("cancelling while a capture is being prepared starts no harness and opens no block card", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const barrier = join(home, "capture-barrier");
  const port = await freePort();
  daemon(home, port, { VICBOT_SNAPSHOT_TEST_BARRIER: barrier });
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=should-not-exist.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const id = (created.task as { id: string }).id;
  await waitForFile(`${barrier}.started`);
  // The scan is held inside the worker; the HTTP server must still answer.
  const ping = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
  expect(ping.ok).toBe(true);
  await event(port, { type: "cancel", taskId: id });
  const cancelled = await waitStatus(port, id, ["cancelled"]);
  await Bun.sleep(100);
  const after = await detail(port, id);
  expect(after.task.status).toBe("cancelled");
  expect(after.runs.every((r) => r.status !== "running")).toBe(true);
  expect(after.cards.some((c) => c.kind === "blocked" && c.status === "open")).toBe(false);
  expect(existsSync(join(project, "should-not-exist.txt"))).toBe(false);
  expect(cancelled.task.statusReason).toContain("stopped by you");
});

test("cancelling a capture withdraws only the new note, not a delivered one", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const barrier = join(home, "note-cancel-barrier");
  const port = await freePort();
  daemon(home, port, { VICBOT_NULL_DELAY_MS: "300", VICBOT_SNAPSHOT_TEST_BARRIER: barrier });
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "first run",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: false,
  });
  const id = (created.task as { id: string }).id;
  await waitStatus(port, id, ["working"]);
  await event(port, { type: "say", taskId: id, text: "historical note" });
  const afterNote = await waitStatus(port, id, ["done"]);
  const historical = afterNote.notes.find((n) => n.text.includes("historical note"));
  expect(historical?.status).toBe("read");

  // The next turn opts into capture and reads a new note. Cancel while the worker is held: that
  // note belongs to the not-yet-started turn, while the earlier one is already part of history.
  await event(port, { type: "say", taskId: id, text: "capture note", snapshot: true });
  await waitForFile(`${barrier}.started`);
  await event(port, { type: "cancel", taskId: id });
  const cancelled = await waitStatus(port, id, ["cancelled"]);
  const old = cancelled.notes.find((n) => n.text.includes("historical note"));
  const fresh = cancelled.notes.find((n) => n.text.includes("capture note"));
  expect(old?.status).toBe("read");
  expect(fresh?.status).toBe("withdrawn");
});

test("a cancel during capture holds no daily allowance", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const barrier = join(home, "cap-cancel-barrier");
  const port = await freePort();
  daemon(home, port, { VICBOT_DAILY_CAP: "1", VICBOT_SNAPSHOT_TEST_BARRIER: barrier });
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "held for capture",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const id = (created.task as { id: string }).id;
  await waitForFile(`${barrier}.started`);
  await event(port, { type: "cancel", taskId: id });
  const cancelled = await waitStatus(port, id, ["cancelled"]);
  const end = Date.now() + 20_000;
  let settled = cancelled;
  while (Date.now() < end && !settled.runs.some((r) => r.outcome === "cancelled")) {
    await Bun.sleep(100);
    settled = await detail(port, id);
  }
  const ended = settled.runs.find((r) => r.outcome === "cancelled");
  expect(ended).toBeDefined();
  expect(ended!.reservedCostUsd).toBe(0);
  expect(ended!.harnessStarted).toBe(false);

  const usage = (await (await fetch(`http://127.0.0.1:${port}/v1/usage`)).json()) as {
    cap: { spentUsd: number; heldUsd: number; reservedUsd: number; costUnknownRuns: number; reached: boolean };
  };
  expect(usage.cap.spentUsd).toBe(0);
  expect(usage.cap.heldUsd).toBe(0);
  expect(usage.cap.reservedUsd).toBe(0);
  expect(usage.cap.costUnknownRuns).toBe(0);
  expect(usage.cap.reached).toBe(false);
});

test("a shutdown during capture leaves the start event for the next daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const barrier1 = join(home, "shutdown-barrier-1");
  const port = await freePort();
  const first = daemon(home, port, { VICBOT_SNAPSHOT_TEST_BARRIER: barrier1, VICBOT_SHUTDOWN_GRACE_MS: "1500" });
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=recovered.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const id = (created.task as { id: string }).id;
  await waitForFile(`${barrier1}.started`);
  first.kill("SIGTERM");
  await first.exited;

  const barrier2 = join(home, "shutdown-barrier-2");
  daemon(home, port, { VICBOT_SNAPSHOT_TEST_BARRIER: barrier2 });
  await healthy(port);
  await waitForFile(`${barrier2}.started`);
  writeFileSync(`${barrier2}.release`, "go");
  const done = await waitStatus(port, id, ["done"]);
  expect(done.task.status).toBe("done");
  expect(existsSync(join(project, "recovered.txt"))).toBe(true);
});

test("the cwd lease is held through a capture, so a second task on that folder waits", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const barrier = join(home, "lease-barrier");
  const port = await freePort();
  daemon(home, port, { VICBOT_SNAPSHOT_TEST_BARRIER: barrier });
  await healthy(port);
  const first = await event(port, {
    type: "say",
    text: "first task #null:write=first-capture.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const firstId = (first.task as { id: string }).id;
  await waitForFile(`${barrier}.started`);

  const second = await event(port, {
    type: "say",
    text: "second task #null:write=second-task.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: false,
  });
  const secondId = (second.task as { id: string }).id;
  await Bun.sleep(200);
  expect((await detail(port, secondId)).task.status).toBe("queued");
  expect(existsSync(join(project, "second-task.txt"))).toBe(false);

  await event(port, { type: "cancel", taskId: firstId });
  await waitStatus(port, firstId, ["cancelled"]);
  const done = await waitStatus(port, secondId, ["done"]);
  expect(done.task.status).toBe("done");
  expect(existsSync(join(project, "second-task.txt"))).toBe(true);
});

test("a shutdown before a rescan registers leaves the task recoverable", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const barrier = join(home, "rescan-registration-barrier");
  const gate = join(home, "shutdown-gate");
  const port = await freePort();
  const first = daemon(home, port, {
    VICBOT_SNAPSHOT_TEST_RESCAN_GATE: barrier,
    VICBOT_SNAPSHOT_TEST_SHUTDOWN_GATE: gate,
    VICBOT_SHUTDOWN_GRACE_MS: "10000",
  });
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=registration-recovered.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const id = (created.task as { id: string }).id;
  await waitForFile(`${barrier}.started`);
  first.kill("SIGTERM");
  // Let shutdown set the scan gate, then release the held turn while the daemon is still draining.
  // Registration must lose to the gate, not be skipped by forced process exit.
  await waitForFile(gate);
  writeFileSync(`${barrier}.release`, "go");
  await first.exited;

  // The turn had completed its harness but had not registered a rescan. It must not be terminal:
  // the next boot needs a recover event, not a done task with no final change record.
  const disk = new Database(join(home, "vicbot-v1.db"), { readonly: true });
  const taskRow = disk.query("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string } | null;
  const runRow = disk.query("SELECT status, data FROM runs WHERE task_id = ? ORDER BY rowid DESC LIMIT 1").get(id) as
    | { status: string; data: string }
    | null;
  const inboxRows = disk.query("SELECT kind, status FROM inbox WHERE task_id = ?").all(id) as { kind: string; status: string }[];
  disk.close();
  expect(taskRow?.status).toBe("working");
  expect(runRow?.status).toBe("ended");
  const stopped = JSON.parse(runRow!.data) as { outcome: string; snapshot?: { changes?: { complete: boolean; reason: string | null } } };
  expect(stopped.outcome).toBe("interrupted");
  expect(stopped.snapshot?.changes).toMatchObject({ complete: false });
  expect(stopped.snapshot?.changes?.reason).toContain("shutting down");
  expect(inboxRows.find((e) => e.kind === "start")?.status).toBe("done");

  daemon(home, port);
  await healthy(port);
  const done = await waitStatus(port, id, ["done"]);
  expect(done.task.status).toBe("done");
  const recovery = done.runs.filter((r) => r.outcome === "pass" && r.purpose !== "verify");
  expect(recovery).toHaveLength(1);
  expect(recovery[0]?.purpose).toBe("continue");
  expect(existsSync(join(project, "registration-recovered.txt"))).toBe(true);
});

test("a shutdown during a rescan recovers the task after restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-snapshot-home-"));
  const project = mkdtempSync(join(tmpdir(), "vicbot-snapshot-project-"));
  cleanup.push(home, project);
  writeFileSync(join(project, "keep.txt"), "keep\n");
  const barrier = join(home, "rescan-shutdown-barrier");
  const port = await freePort();
  const first = daemon(home, port, { VICBOT_SNAPSHOT_TEST_BARRIER_OBSERVE: barrier, VICBOT_SHUTDOWN_GRACE_MS: "1500" });
  await healthy(port);
  const created = await event(port, {
    type: "say",
    text: "write a note please #null:write=rescan-recovered.txt",
    fresh: true,
    route: "build",
    effort: "standard",
    cwd: project,
    snapshot: true,
  });
  const id = (created.task as { id: string }).id;
  await waitForFile(`${barrier}.started`);
  first.kill("SIGTERM");
  await first.exited;

  writeFileSync(`${barrier}.release`, "go");
  daemon(home, port, { VICBOT_SNAPSHOT_TEST_BARRIER_OBSERVE: barrier });
  await healthy(port);
  const done = await waitStatus(port, id, ["done"]);
  expect(done.task.status).toBe("done");
  expect(existsSync(join(project, "rescan-recovered.txt"))).toBe(true);
});

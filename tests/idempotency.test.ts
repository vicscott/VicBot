import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { bus } from "../src/bus";
import type { Actor, IntakeResult } from "../src/engine/tasks";
import { applyEvent } from "../src/server";
import { Store, db, useStore } from "../src/store";
import { EFFECT_LIMITS, longNotes, runPendingMemoryEffects } from "../src/wake/memory";
import { setKicker } from "../src/wake/kick";
import type { BusMessage } from "../src/types";

const ROOT = resolve(import.meta.dir, "..");
const FIXTURE = join(ROOT, "tests/fixtures/apply-event-crash.ts");
const IDEA_TEXT = "I think we could add a weekly recap view.";
const IDEA = `/idea ${IDEA_TEXT}`;
const actor: Actor = { device: "device-crash", scope: "full" };
const key = "device-crash:crash-1";
const initialMemory = process.env.VICBOT_MEMORY_DIR;

interface TempHome {
  path: string;
  real: string;
  dev: number;
  ino: number;
  uid: number;
}

const homes: TempHome[] = [];
const children = new Set<ReturnType<typeof Bun.spawn>>();

// The fixture is a real child process, so allow more than Bun's five-second default.
setDefaultTimeout(30_000);

afterEach(async () => {
  setKicker(() => {});
  let allExited = true;
  for (const child of children) {
    if (child.exitCode !== null) continue;
    child.kill("SIGKILL");
    const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(2_000).then(() => false)]);
    if (!exited) allExited = false;
  }
  children.clear();
  try {
    db().close();
  } catch {}
  useStore(new Store(":memory:"));
  if (initialMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = initialMemory;
  if (!allExited) {
    // Never remove a directory that a live child might still be writing.
    homes.length = 0;
    console.error("VicBot test: a fixture child did not exit; leaving its temporary directory in place");
    return;
  }
  for (const home of homes.splice(0)) removeHome(home);
});

function home(): TempHome {
  const path = mkdtempSync(join(tmpdir(), "vicbot-idempotency-"));
  const stat = lstatSync(path);
  const real = realpathSync(path);
  const root = realpathSync(tmpdir());
  const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || !real.startsWith(root + sep)) {
    throw new Error(`refusing to use an unexpected temporary directory: ${path}`);
  }
  const entry = { path, real, dev: stat.dev, ino: stat.ino, uid };
  homes.push(entry);
  return entry;
}

/** Removes only the directory this test created, after checking it is still that directory. */
function removeHome(home: TempHome): void {
  try {
    const stat = lstatSync(home.path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== home.dev || stat.ino !== home.ino || stat.uid !== home.uid) return;
    if (realpathSync(home.path) !== home.real) return;
    rmSync(home.path, { recursive: true, force: true });
  } catch {}
}

function memoryOf(dir: TempHome): string {
  const path = join(dir.path, "memory");
  process.env.VICBOT_MEMORY_DIR = path;
  return path;
}

function notePath(memory: string, taskId: string): string {
  return join(memory, "long", "notes", `idea-${taskId}.md`);
}

function toldPath(memory: string, taskId: string): string {
  return join(memory, "short", taskId, "told.md");
}

function say(text: string, id = "crash-1"): Record<string, unknown> {
  return { id, type: "say", text, fresh: true, route: "explore", effort: "quick" };
}

function idea(id = "crash-1"): Record<string, unknown> {
  return { id, type: "say", text: IDEA, fresh: true };
}

async function boundedText(stream: ReadableStream<Uint8Array>, ms = 5_000): Promise<string> {
  return Promise.race([new Response(stream).text().catch(() => ""), Bun.sleep(ms).then(() => "")]);
}

/** Runs the fixture to its deliberate `process.exit(9)` and reports anything else as a failure. */
async function crash(dir: TempHome, mode: "before-commit" | "after-commit" | "before-effects" | "mid-effect" | "mid-told" | "mid-note"): Promise<void> {
  const child = Bun.spawn([process.execPath, FIXTURE, mode], {
    cwd: ROOT,
    env: { ...process.env, VICBOT_HOME: dir.path, VICBOT_MEMORY_DIR: join(dir.path, "memory"), VICBOT_HARNESSES: "null" },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.add(child);
  const out = boundedText(child.stdout as ReadableStream<Uint8Array>);
  const err = boundedText(child.stderr as ReadableStream<Uint8Array>);
  const code = await Promise.race([child.exited, Bun.sleep(20_000).then(() => null)]);
  if (code === null) {
    child.kill("SIGKILL");
    const killed = await Promise.race([child.exited, Bun.sleep(5_000).then(() => null)]);
    throw new Error(`fixture did not exit${killed === null ? " even after SIGKILL" : ""}`);
  }
  children.delete(child);
  if (code !== 9) throw new Error(`fixture exited ${code}\nstdout: ${await out}\nstderr: ${await err}`);
}

function people(store: Store): number {
  return store.thread(0, 100).filter((row) => row.author === "person").length;
}

test("a crash before the idempotency write leaves no message or memory file to duplicate on retry", async () => {
  const dir = home();
  await crash(dir, "before-commit");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  expect(store.tasks()).toHaveLength(0);
  expect(store.thread(0, 100)).toHaveLength(0);
  expect(store.idempotent(key)).toBeUndefined();
  expect(store.memoryEffects()).toHaveLength(0);
  expect(existsSync(join(dir.path, "memory"))).toBe(false);

  const memory = memoryOf(dir);
  const retried = applyEvent(idea(), actor) as IntakeResult;
  expect(retried.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(people(store)).toBe(1);
  expect(store.thread(0, 100).filter((row) => row.author === "person" && row.text === IDEA)).toHaveLength(1);
  expect(store.inbox(retried.task!.id).filter((row) => row.kind === "start")).toHaveLength(1);
  expect((store.idempotent(key) as IntakeResult).task?.id).toBe(retried.task!.id);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(notePath(memory, retried.task!.id), "utf8")).toContain(IDEA_TEXT);
  expect(readFileSync(toldPath(memory, retried.task!.id), "utf8")).toContain("Noted your idea");
});

test("a child that commits and exits before a response leaves one message, one note and one told line", async () => {
  const dir = home();
  await crash(dir, "after-commit");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  expect(store.tasks()).toHaveLength(1);
  expect(people(store)).toBe(1);
  const saved = store.idempotent(key) as IntakeResult;
  expect(saved?.task).toBeDefined();
  expect(store.inbox(saved.task!.id).filter((row) => row.kind === "start")).toHaveLength(1);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  const memory = memoryOf(dir);
  expect(readFileSync(notePath(memory, saved.task!.id), "utf8")).toContain(IDEA_TEXT);
  expect(readFileSync(toldPath(memory, saved.task!.id), "utf8")).toContain("Noted your idea");

  // The retry body differs on purpose. One delivery id is one message: reusing it for different words
  // is refused rather than answered with the first message's stored response, because a client that
  // changed the text did not retry — it asked something else under a name that is already taken. What
  // must not happen either way is a second message, a second task or a second note.
  let refused: { status?: number } | null = null;
  try {
    applyEvent(say("a different retry body"), actor);
  } catch (err) {
    refused = err as { status?: number };
  }
  expect(refused?.status).toBe(409);
  expect(store.idempotent(key)).toEqual(saved);
  expect(store.tasks()).toHaveLength(1);
  expect(people(store)).toBe(1);
  expect(store.thread(0, 100).filter((row) => row.author === "person").map((row) => row.text)).toEqual([IDEA]);
  expect(store.inbox(saved.task!.id).filter((row) => row.kind === "start")).toHaveLength(1);
});

test("a crash after commit replays the journal on the next boot, without a duplicate note", async () => {
  const dir = home();
  await crash(dir, "before-effects");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  expect(saved?.task).toBeDefined();
  expect(store.pendingMemoryEffects()).toHaveLength(2);
  const memory = memoryOf(dir);
  expect(existsSync(join(memory, "long"))).toBe(false);
  expect(existsSync(join(memory, "short"))).toBe(false);

  const report = runPendingMemoryEffects();
  expect(report).toEqual({ applied: 2, pending: 0, skipped: 0, lastError: null, remaining: 0 });
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(notePath(memory, saved.task!.id), "utf8")).toContain(IDEA_TEXT);
  expect(readFileSync(toldPath(memory, saved.task!.id), "utf8")).toContain("Noted your idea");
});

test("a crash after appending told.md but before clearing its row replays without a duplicate line", async () => {
  const dir = home();
  await crash(dir, "mid-told");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const memory = memoryOf(dir);
  const told = readFileSync(toldPath(memory, saved.task!.id), "utf8");
  const note = readFileSync(notePath(memory, saved.task!.id), "utf8");
  expect(told.split("\n").filter((line) => line.includes("Noted your idea"))).toHaveLength(1);
  // Both files were written; the crash landed before either journal row was cleared.
  expect(store.pendingMemoryEffects()).toHaveLength(2);
  expect(store.pendingMemoryEffects().some((row) => row.target.endsWith("told.md"))).toBe(true);

  const report = runPendingMemoryEffects();
  expect(report.applied).toBe(2);
  expect(report.pending).toBe(0);
  expect(report.remaining).toBe(0);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(toldPath(memory, saved.task!.id), "utf8")).toBe(told);
  expect(readFileSync(notePath(memory, saved.task!.id), "utf8")).toBe(note);
});

test("a note is journaled as complete only after the manifest includes it", async () => {
  const dir = home();
  await crash(dir, "mid-note");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const memory = memoryOf(dir);
  expect(readFileSync(notePath(memory, saved.task!.id), "utf8")).toContain(IDEA_TEXT);
  expect(readFileSync(toldPath(memory, saved.task!.id), "utf8")).toContain("Noted your idea");
  expect(readFileSync(join(memory, "manifest.md"), "utf8")).toContain(`idea-${saved.task!.id}`);
  // The told.md row was completed; only the note row waits for its own completion.
  const pending = store.pendingMemoryEffects();
  expect(pending).toHaveLength(1);
  expect(pending[0]!.target).toContain("long/notes");

  const report = runPendingMemoryEffects();
  expect(report.applied).toBe(1);
  expect(report.pending).toBe(0);
  expect(report.remaining).toBe(0);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
});

test("an effect recorded before its memory directory was bound is not replayed anywhere", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  store.putMemoryEffect({
    id: "fx_legacy",
    kind: "append",
    root: "",
    rootReal: null,
    target: "short/t/told.md",
    content: "line\n",
    baseHash: null,
    source: null,
    createdAt: 1,
    attempts: 0,
    status: "pending",
    error: null,
  });
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.remaining).toBe(0);
  } finally {
    warnings.mockRestore();
  }
  expect(existsSync(join(memory, "short"))).toBe(false);
  const skipped = store.memoryEffects("skipped");
  expect(skipped).toHaveLength(1);
  expect(skipped[0]!.content).toBe("");
  expect(skipped[0]!.error).toContain("before its memory directory was bound");
});

test("a note whose manifest rebuild fails stays pending and completes on a later replay", async () => {
  const dir = home();
  await crash(dir, "before-effects");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const memory = memoryOf(dir);
  mkdirSync(join(memory, "manifest.md"), { recursive: true });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(1);
    expect(report.pending).toBe(1);
    expect(report.remaining).toBe(1);
    expect(report.lastError).toContain("manifest");
  } finally {
    errors.mockRestore();
  }
  expect(readFileSync(notePath(memory, saved.task!.id), "utf8")).toContain(IDEA_TEXT);
  const kept = store.pendingMemoryEffects();
  expect(kept).toHaveLength(1);
  expect(kept[0]!.target).toContain("long/notes");

  rmSync(join(memory, "manifest.md"), { recursive: true, force: true });
  const replay = runPendingMemoryEffects();
  expect(replay.applied).toBe(1);
  expect(replay.pending).toBe(0);
  expect(replay.remaining).toBe(0);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(join(memory, "manifest.md"), "utf8")).toContain(`idea-${saved.task!.id}`);
});

test("a journal read failure after commit cannot fail the accepted message", () => {
  const dir = home();
  memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const load = store.memoryEffect.bind(store);
  store.memoryEffect = () => {
    throw new Error("forced journal read failure");
  };
  let result: IntakeResult;
  try {
    result = applyEvent(idea(), actor) as IntakeResult;
  } finally {
    store.memoryEffect = load;
    errors.mockRestore();
  }
  expect(result!.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(store.idempotent(key)).toBeDefined();
  expect(store.pendingMemoryEffects()).toHaveLength(2);
  const report = runPendingMemoryEffects();
  expect(report.applied).toBe(2);
  expect(report.remaining).toBe(0);
});

test("a failing failure-marker write still leaves the accepted message and a retryable row", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "short"), "not a directory");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const fail = store.failMemoryEffect.bind(store);
  store.failMemoryEffect = () => {
    throw new Error("forced failure marker error");
  };
  let result: IntakeResult;
  try {
    result = applyEvent(idea(), actor) as IntakeResult;
  } finally {
    store.failMemoryEffect = fail;
    errors.mockRestore();
  }
  expect(result!.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  const pending = store.pendingMemoryEffects();
  expect(pending).toHaveLength(1);
  expect(pending[0]!.target).toContain("told.md");

  rmSync(join(memory, "short"));
  const report = runPendingMemoryEffects();
  expect(report.applied).toBe(1);
  expect(report.remaining).toBe(0);
  expect(readFileSync(toldPath(memory, result.task!.id), "utf8")).toContain("Noted your idea");
});

test("a replay batch reports the backlog beyond its 100-row limit", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  for (let i = 0; i < 105; i++) {
    store.putMemoryEffect({
      id: `fx_batch_${i}`,
      kind: "append",
      root: resolve(memory),
      rootReal: null,
      target: "short/replay/pending.md",
      content: `line ${i}\n`,
      baseHash: null,
      source: null,
      createdAt: i,
      attempts: 0,
      status: "pending",
      error: null,
    });
  }
  const first = runPendingMemoryEffects();
  expect(first.applied).toBe(100);
  expect(first.pending).toBe(0);
  expect(first.remaining).toBe(5);
  const second = runPendingMemoryEffects();
  expect(second.applied).toBe(5);
  expect(second.remaining).toBe(0);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  const text = readFileSync(join(memory, "short", "replay", "pending.md"), "utf8");
  expect(text.split("\n").filter((line) => line.startsWith("line "))).toHaveLength(105);
});

test("a replay under a different memory directory is refused instead of scattering files", async () => {
  const dir = home();
  await crash(dir, "before-effects");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const original = join(dir.path, "memory");
  const other = join(dir.path, "other-memory");
  process.env.VICBOT_MEMORY_DIR = other;
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(0);
    expect(report.skipped).toBe(2);
    expect(report.pending).toBe(0);
    expect(report.remaining).toBe(0);
    expect(warnings).toHaveBeenCalled();
  } finally {
    warnings.mockRestore();
  }
  expect(existsSync(join(other, "long"))).toBe(false);
  expect(existsSync(toldPath(other, saved.task!.id))).toBe(false);
  expect(existsSync(join(original, "long"))).toBe(false);
  const skipped = store.memoryEffects("skipped");
  expect(skipped).toHaveLength(2);
  expect(skipped.every((row) => row.error?.includes("memory directory changed"))).toBe(true);
});

test("a symlink below the memory root is refused instead of writing outside it", async () => {
  const dir = home();
  await crash(dir, "before-effects");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const memory = join(dir.path, "memory");
  process.env.VICBOT_MEMORY_DIR = memory;
  const outside = join(dir.path, "outside");
  mkdirSync(memory, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(memory, "long"), "dir");
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(1);
    expect(report.skipped).toBe(1);
    expect(report.pending).toBe(0);
    expect(warnings).toHaveBeenCalled();
  } finally {
    warnings.mockRestore();
  }
  expect(existsSync(join(outside, "notes"))).toBe(false);
  const skipped = store.memoryEffects("skipped");
  expect(skipped).toHaveLength(1);
  expect(skipped[0]!.target).toContain("long/notes");
  expect(skipped[0]!.error).toContain("symbolic link");
  expect(readFileSync(toldPath(memory, saved.task!.id), "utf8")).toContain("Noted your idea");
});

test("a memory root replaced by a symlink is refused instead of redirecting the replay", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  mkdirSync(memory, { recursive: true });
  store.putMemoryEffect({
    id: "fx_root",
    kind: "append",
    root: resolve(memory),
    rootReal: realpathSync(memory),
    target: "short/t/told.md",
    content: "line\n",
    baseHash: null,
    source: null,
    createdAt: 1,
    attempts: 0,
    status: "pending",
    error: null,
  });
  const outside = join(dir.path, "outside-root");
  mkdirSync(outside, { recursive: true });
  rmSync(memory, { recursive: true, force: true });
  symlinkSync(outside, memory, "dir");
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.remaining).toBe(0);
  } finally {
    warnings.mockRestore();
  }
  expect(existsSync(join(outside, "short"))).toBe(false);
  const skipped = store.memoryEffects("skipped");
  expect(skipped).toHaveLength(1);
  expect(skipped[0]!.error).toContain("resolves to");
});

test("a root that did not exist at intake is refused if it appears as a symlink before replay", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  store.putMemoryEffect({
    id: "fx_unbound_real",
    kind: "append",
    root: resolve(memory),
    rootReal: null,
    target: "short/t/told.md",
    content: "line\n",
    baseHash: null,
    source: null,
    createdAt: 1,
    attempts: 0,
    status: "pending",
    error: null,
  });
  const outside = join(dir.path, "outside-unbound");
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, memory, "dir");
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.remaining).toBe(0);
  } finally {
    warnings.mockRestore();
  }
  expect(existsSync(join(outside, "short"))).toBe(false);
  expect(store.memoryEffects("skipped")[0]!.error).toContain("no resolved destination");
});

test("a symlinked sibling note is not read into the manifest during replay", async () => {
  const dir = home();
  await crash(dir, "before-effects");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const memory = memoryOf(dir);
  mkdirSync(join(memory, "long", "notes"), { recursive: true });
  const secret = join(dir.path, "outside-note.md");
  writeFileSync(secret, "---\nkey: outside\nsubject: outside\n---\nSECRET OUTSIDE TEXT\n");
  symlinkSync(secret, join(memory, "long", "notes", "sibling.md"));
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  let keys: string[];
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(2);
    keys = longNotes().map((note) => note.key);
  } finally {
    warnings.mockRestore();
  }
  const manifest = readFileSync(join(memory, "manifest.md"), "utf8");
  expect(manifest).toContain(`idea-${saved.task!.id}`);
  expect(manifest).not.toContain("SECRET OUTSIDE TEXT");
  expect(keys!).not.toContain("sibling");
  expect(lstatSync(join(memory, "long", "notes", "sibling.md")).isSymbolicLink()).toBe(true);
});

test("a crash between writing a file and clearing its journal row replays without duplicating it", async () => {
  const dir = home();
  await crash(dir, "mid-effect");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const memory = memoryOf(dir);
  const note = readFileSync(notePath(memory, saved.task!.id), "utf8");
  expect(note).toContain(IDEA_TEXT);
  expect(store.pendingMemoryEffects()).toHaveLength(2);

  const report = runPendingMemoryEffects();
  expect(report.applied).toBe(2);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(notePath(memory, saved.task!.id), "utf8")).toBe(note);
  const told = readFileSync(toldPath(memory, saved.task!.id), "utf8");
  expect(told.split("\n").filter((line) => line.includes("Noted your idea"))).toHaveLength(1);
});

test("a note edited after intake is left untouched and reported, not overwritten by replay", async () => {
  const dir = home();
  await crash(dir, "before-effects");

  const store = useStore(new Store(join(dir.path, "vicbot-v1.db")));
  const saved = store.idempotent(key) as IntakeResult;
  const memory = memoryOf(dir);
  const pending = store.pendingMemoryEffects();
  const note = pending.find((row) => row.kind === "write" && row.target.includes("long/notes"))!;
  expect(note).toBeDefined();
  const path = join(memory, note.target);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "edited by the person\n");

  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const report = runPendingMemoryEffects();
    expect(report.applied).toBe(1);
    expect(report.skipped).toBe(1);
    expect(report.lastError).toBeNull();
    expect(warnings).toHaveBeenCalled();
  } finally {
    warnings.mockRestore();
  }
  expect(readFileSync(path, "utf8")).toBe("edited by the person\n");
  const skipped = store.memoryEffects("skipped");
  expect(skipped).toHaveLength(1);
  expect(skipped[0]!.error).toContain("changed");
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(toldPath(memory, saved.task!.id), "utf8")).toContain("Noted your idea");
});

test("a failed write rolls the message and its memory effects back, then holds notifications until commit", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  const seen: BusMessage[] = [];
  const off = bus.on((message) => seen.push(message));
  let wakes = 0;
  setKicker(() => wakes++);
  const remember = store.remember.bind(store);
  store.remember = () => {
    throw new Error("forced idempotency failure");
  };
  try {
    expect(() => applyEvent(idea(), actor)).toThrow("forced idempotency failure");
  } finally {
    store.remember = remember;
  }
  expect(store.tasks()).toHaveLength(0);
  expect(store.thread(0, 100)).toHaveLength(0);
  expect(store.idempotent(key)).toBeUndefined();
  expect(store.memoryEffects()).toHaveLength(0);
  expect(existsSync(memory)).toBe(false);
  expect(seen).toHaveLength(0);
  expect(wakes).toBe(0);

  const retried = applyEvent(idea(), actor) as IntakeResult;
  expect(retried.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(people(store)).toBe(1);
  expect(readFileSync(notePath(memory, retried.task!.id), "utf8")).toContain(IDEA_TEXT);
  expect(seen.some((message) => message.type === "thread" && message.row.author === "person")).toBe(true);
  expect(wakes).toBeGreaterThan(0);
  off();
});

test("a filesystem write failure keeps the accepted message and retries the effect later", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  mkdirSync(memory, { recursive: true });
  // `short` as a regular file makes the told.md directory impossible to create.
  writeFileSync(join(memory, "short"), "not a directory");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  let result: IntakeResult;
  try {
    result = applyEvent(idea(), actor) as IntakeResult;
  } finally {
    errors.mockRestore();
  }
  expect(result.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(store.idempotent(key)).toBeDefined();
  expect(readFileSync(notePath(memory, result.task!.id), "utf8")).toContain(IDEA_TEXT);
  const pending = store.pendingMemoryEffects();
  expect(pending).toHaveLength(1);
  expect(pending[0]!.target).toContain("told.md");
  expect(pending[0]!.error).toBeTruthy();

  rmSync(join(memory, "short"));
  const report = runPendingMemoryEffects();
  expect(report.applied).toBe(1);
  expect(report.pending).toBe(0);
  expect(report.remaining).toBe(0);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(toldPath(memory, result.task!.id), "utf8")).toContain("Noted your idea");
});

test("a journal bookkeeping failure after commit cannot turn the accepted message into an error", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const finish = store.finishMemoryEffect.bind(store);
  store.finishMemoryEffect = () => {
    throw new Error("forced finish failure");
  };
  let result: IntakeResult;
  try {
    result = applyEvent(idea(), actor) as IntakeResult;
  } finally {
    store.finishMemoryEffect = finish;
    errors.mockRestore();
  }
  expect(result.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(store.idempotent(key)).toBeDefined();
  expect(store.pendingMemoryEffects()).toHaveLength(2);

  const report = runPendingMemoryEffects();
  expect(report.applied).toBe(2);
  expect(report.pending).toBe(0);
  expect(report.remaining).toBe(0);
  expect(store.pendingMemoryEffects()).toHaveLength(0);
  expect(readFileSync(notePath(memory, result.task!.id), "utf8")).toContain(IDEA_TEXT);
  expect(readFileSync(toldPath(memory, result.task!.id), "utf8").split("\n").filter((line) => line.includes("Noted your idea"))).toHaveLength(1);
});

test("a full journal refuses the message before commit and leaves it retryable", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  const limit = EFFECT_LIMITS.rows;
  EFFECT_LIMITS.rows = 1;
  try {
    expect(() => applyEvent(idea(), actor)).toThrow(/journal is full/);
  } finally {
    EFFECT_LIMITS.rows = limit;
  }
  expect(store.tasks()).toHaveLength(0);
  expect(store.thread(0, 100)).toHaveLength(0);
  expect(store.idempotent(key)).toBeUndefined();
  expect(store.memoryEffects()).toHaveLength(0);
  expect(existsSync(memory)).toBe(false);

  const retried = applyEvent(idea(), actor) as IntakeResult;
  expect(retried.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(readFileSync(notePath(memory, retried.task!.id), "utf8")).toContain(IDEA_TEXT);
  expect(readFileSync(toldPath(memory, retried.task!.id), "utf8")).toContain("Noted your idea");
});

test("the journal byte bound refuses the message before commit", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  const limit = EFFECT_LIMITS.bytes;
  EFFECT_LIMITS.bytes = 1;
  try {
    expect(() => applyEvent(idea(), actor)).toThrow(/journal is full/);
  } finally {
    EFFECT_LIMITS.bytes = limit;
  }
  expect(store.tasks()).toHaveLength(0);
  expect(store.thread(0, 100)).toHaveLength(0);
  expect(store.idempotent(key)).toBeUndefined();
  expect(store.memoryEffects()).toHaveLength(0);
  expect(existsSync(memory)).toBe(false);

  const retried = applyEvent(idea(), actor) as IntakeResult;
  expect(retried.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(readFileSync(notePath(memory, retried.task!.id), "utf8")).toContain(IDEA_TEXT);
});

test("a journal that cannot be read refuses the message instead of bypassing the bound", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  const backlog = store.memoryEffectBacklog.bind(store);
  store.memoryEffectBacklog = () => {
    throw new Error("forced backlog failure");
  };
  try {
    expect(() => applyEvent(idea(), actor)).toThrow(/journal could not be read/);
  } finally {
    store.memoryEffectBacklog = backlog;
  }
  expect(store.tasks()).toHaveLength(0);
  expect(store.thread(0, 100)).toHaveLength(0);
  expect(store.idempotent(key)).toBeUndefined();
  expect(store.memoryEffects()).toHaveLength(0);
  expect(existsSync(memory)).toBe(false);

  const retried = applyEvent(idea(), actor) as IntakeResult;
  expect(retried.task).toBeDefined();
  expect(store.tasks()).toHaveLength(1);
  expect(readFileSync(toldPath(memory, retried.task!.id), "utf8")).toContain("Noted your idea");
});

test("a replay that cannot read the journal reports an unknown backlog instead of an empty one", () => {
  const dir = home();
  memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const pending = store.pendingMemoryEffects.bind(store);
  store.pendingMemoryEffects = () => {
    throw new Error("forced journal read failure");
  };
  let report;
  try {
    report = runPendingMemoryEffects();
  } finally {
    store.pendingMemoryEffects = pending;
    errors.mockRestore();
  }
  expect(report!.applied).toBe(0);
  expect(report!.remaining).toBeNull();
  expect(report!.lastError).toContain("could not be read");
});

test("skipped journal history is bounded and never keeps the text that was not written", () => {
  const dir = home();
  const memory = memoryOf(dir);
  const store = useStore(new Store(":memory:"));
  for (let i = 0; i < 1005; i++) {
    store.putMemoryEffect({
      id: `fx_skip_${i}`,
      kind: "write",
      root: resolve(memory),
      rootReal: null,
      target: `long/notes/note-${i}.md`,
      content: `text that must not be retained ${i}`,
      baseHash: null,
      source: null,
      createdAt: i,
      attempts: 0,
      status: "skipped",
      error: "left untouched for inspection",
    });
  }
  mkdirSync(memory, { recursive: true });
  mkdirSync(join(dir.path, "outside-skip"), { recursive: true });
  symlinkSync(join(dir.path, "outside-skip"), join(memory, "short"), "dir");
  store.putMemoryEffect({
    id: "fx_pending_skip",
    kind: "append",
    root: resolve(memory),
    rootReal: null,
    target: "short/t/told.md",
    content: "line\n",
    baseHash: null,
    source: null,
    createdAt: 2000,
    attempts: 0,
    status: "pending",
    error: null,
  });
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    runPendingMemoryEffects();
  } finally {
    warnings.mockRestore();
  }
  const rows = store.memoryEffects("skipped", 2000);
  expect(rows).toHaveLength(1000);
  expect(rows.every((row) => row.content === "")).toBe(true);
});

test("a kicker failure is reported but cannot wedge later wakeups", () => {
  const store = useStore(new Store(":memory:"));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    let failed = 0;
    setKicker(() => {
      failed++;
      throw new Error("kicker failed");
    });
    const first = applyEvent(say("wake probe", "wake-1"), actor) as IntakeResult;
    expect(first.task).toBeDefined();
    expect(failed).toBe(1);
    expect(store.tasks()).toHaveLength(1);
    expect(store.idempotent("device-crash:wake-1")).toBeDefined();
    expect(errors).toHaveBeenCalled();

    let later = 0;
    setKicker(() => later++);
    applyEvent(say("second wake probe", "wake-2"), actor);
    expect(later).toBe(1);
    expect(store.tasks()).toHaveLength(2);
  } finally {
    errors.mockRestore();
  }
});

test("a failing bus listener cannot make a committed write look rolled back", () => {
  const store = useStore(new Store(":memory:"));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  let seen = 0;
  const bad = bus.on(() => {
    throw new Error("listener failed");
  });
  const good = bus.on(() => seen++);
  try {
    const result = applyEvent(say("listener probe", "listen-1"), actor) as IntakeResult;
    expect(result.task).toBeDefined();
    expect(seen).toBeGreaterThan(0);
    expect(store.tasks()).toHaveLength(1);
    expect(store.idempotent("device-crash:listen-1")).toBeDefined();
    expect(errors).toHaveBeenCalled();
  } finally {
    bad();
    good();
    errors.mockRestore();
  }
});

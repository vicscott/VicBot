import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { openAttempt, markRunning } from "../src/engine/attempt";
import { ensureMemory, longNote, longNotes, remember } from "../src/wake/memory";
import { correctMemory } from "../src/memory-commit";
import { memoryGateway } from "../src/knowledge/gateway";
import { hostReaders, readStatus, validateReader } from "../src/harness/pi-contract";
import { codeTool } from "../src/harness/pi-codemode";
import { bindResultDependencies } from "../src/governance/read-ledger";
import { memoryObjectId, versionRef } from "../src/memory";
import type { HarnessPolicy } from "../src/harness/types";

const actor = { device: "local", scope: "full" as const };
let root: string;
let oldMemDir: string | undefined;
let oldWikiDir: string | undefined;

const readPolicy: HarnessPolicy = {
  trust: "read",
  sandbox: "read-only",
  tools: "read",
  approvals: "never",
  thinking: "low",
  network: false,
  web: false,
  maxToolCalls: 8,
  maxMinutes: 1,
  maxCost: 1,
};

const editPolicy: HarnessPolicy = {
  ...readPolicy,
  trust: "workspace",
  sandbox: "workspace-write",
  tools: "edit",
};

beforeEach(() => {
  oldMemDir = process.env.VICBOT_MEMORY_DIR;
  oldWikiDir = process.env.VICBOT_WIKI_DIR;
  root = mkdtempSync(join(tmpdir(), "vic-mem-codemode-"));
  process.env.VICBOT_MEMORY_DIR = join(root, "memory");
  process.env.VICBOT_WIKI_DIR = join(root, "wiki");
  useStore(new Store(join(root, "vicbot.db")));
  ensureMemory();
});

afterEach(() => {
  db().close();
  if (oldMemDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = oldMemDir;
  if (oldWikiDir === undefined) delete process.env.VICBOT_WIKI_DIR;
  else process.env.VICBOT_WIKI_DIR = oldWikiDir;
  rmSync(root, { recursive: true, force: true });
});

test("Code Mode exposes unified memory_find, memory_read and memory_verify inside QuickJS sandbox", async () => {
  const task = createTask({
    goal: "Check cohort survey note via Code Mode",
    route: "explore",
    role: "chat",
    effort: "quick",
    cwd: root,
    meta: { actorScope: "full", actorDevice: "local" },
  });
  const attempt = openAttempt(task);
  markRunning(attempt.attemptId, null);

  remember(task.id, {
    key: "cohort-counts",
    subject: "Cohort Counts",
    text: "sent 220, received 136, invalid 9",
    scope: "long",
    origin: "person",
    visibility: "global",
    sourceRef: "row:1",
  });
  const note = longNote("cohort-counts")!;
  const artifactRef = versionRef(memoryObjectId("artifact", "cohort-summary"), 1);
  bindResultDependencies(artifactRef, "global", [{ kind: "note", id: note.id, version: String(note.version) }]);

  const gw = memoryGateway(db().task(task.id)!, attempt.attemptId, readPolicy, () => false, {
    recipient: "pi",
    harnessId: "pi",
  })!;
  expect(gw).toBeTruthy();
  expect(gw.names).toContain("memory_find");
  expect(gw.names).toContain("memory_read");
  expect(gw.names).toContain("memory_verify");
  // Chat/host role must never receive proposal/write tools.
  expect(gw.names).not.toContain("memory_write");
  expect(gw.names).not.toContain("memory_edit");

  const readers = hostReaders(gw.names, readPolicy);
  expect(readers).toContain("memory_find");
  expect(readers).toContain("memory_read");
  expect(readers).toContain("memory_verify");

  const tool = codeTool(
    readers.filter((name) => name !== "read"),
    async () => {},
    async (_parent, name, args) => {
      validateReader(name, args, true);
      const raw = gw.call(name, args);
      expect(readStatus(name, raw)).not.toBe("text");
      return JSON.parse(raw);
    },
  );

  const out = await tool.execute(
    "call_mem_1",
    {
      code: `
        const sig = await api("memory_find");
        const found = await tools.memory_find({ query: "Cohort Counts", kind: "note" });
        const hit = found.result.hits[0];
        const detail = await tools.memory_read({ id: hit.id, kind: "note", version: hit.version });
        const dep = await tools.memory_verify({ resultRef: ${JSON.stringify(artifactRef)} });
        const head = await tools.memory_verify({ kind: "note", id: hit.id });
        return { hasSig: Boolean(sig), id: detail.result.id, version: detail.result.version, depOk: dep.result.ok, headRef: head.result.ref };
      `,
    },
    undefined,
    undefined,
    {} as never,
  );
  const parsed = JSON.parse((out.content[0] as { text: string }).text);
  expect(parsed).toEqual({
    hasSig: true,
    id: note.id,
    version: 1,
    depOk: true,
    headRef: versionRef(memoryObjectId("note", note.id), 1),
  });

  // After correcting the note, memory_verify via a fresh gateway reflects stale dependency immediately.
  correctMemory(note.id, "sent 220, received 136, invalid 7", actor);
  const gw2 = memoryGateway(db().task(task.id)!, attempt.attemptId, readPolicy, () => false, {
    recipient: "pi",
    harnessId: "pi",
  })!;
  const after = JSON.parse(gw2.call("memory_verify", { resultRef: artifactRef }));
  expect(after.result).toMatchObject({ ok: false, status: "stale" });
});

test("Code Mode admits governed memory_write and memory_edit proposals only for authorized coder/edit runs without breaking deliver_file isolation", async () => {
  const task = createTask({
    goal: "Organize durable memory candidates",
    route: "build",
    role: "build",
    effort: "quick",
    cwd: root,
    meta: { knowledgeMaintenance: "1", actorScope: "full", actorDevice: "local", project: "Alpha", projectLabel: "Alpha" },
  });
  const attempt = openAttempt(task);
  markRunning(attempt.attemptId, null);

  remember(task.id, {
    key: "lab-protocol",
    subject: "Lab Protocol",
    text: "temperature 37C",
    scope: "long",
    origin: "person",
    visibility: "project",
    sourceRef: "row:2",
  });
  const note = longNotes().find((n) => n.key === "lab-protocol")!;

  const gw = memoryGateway(db().task(task.id)!, attempt.attemptId, editPolicy, () => false, {
    recipient: "pi",
    harnessId: "pi",
  })!;
  expect(gw.names).toContain("memory_write");
  expect(gw.names).toContain("memory_edit");

  const editReaders = hostReaders(gw.names, editPolicy);
  expect(editReaders).toContain("memory_write");
  expect(editReaders).toContain("memory_edit");
  // Mixing deliver_file with private memory tools stays strictly forbidden.
  expect(hostReaders(["deliver_file", "memory_write"], editPolicy)).toEqual([]);

  const tool = codeTool(
    editReaders,
    async () => {},
    async (_parent, name, args) => {
      validateReader(name, args, true);
      const raw = gw.call(name, args);
      expect(readStatus(name, raw)).not.toBe("text");
      return JSON.parse(raw);
    },
  );

  const out = await tool.execute(
    "call_mem_2",
    {
      code: `
        const w = await tools.memory_write({ key: "new-fact", text: "pH 7.4 buffer", visibility: "project", sourceRef: "task:${task.id}" });
        const e = await tools.memory_edit({ id: ${JSON.stringify(note.id)}, expectedVersion: 1, text: "temperature 38C" });
        return { writeStatus: w.result.status, editStatus: e.result.status };
      `,
    },
    undefined,
    undefined,
    {} as never,
  );
  const parsed = JSON.parse((out.content[0] as { text: string }).text);
  expect(parsed).toEqual({ writeStatus: "pending_review", editStatus: "pending" });
  // Neither proposal may directly mutate authoritative memory without human approval.
  expect(longNote("new-fact")).toBeNull();
  expect(longNote(note.id)?.text).toBe("temperature 37C");
});

test("memory_verify blocks external stdio and cross-scope dependency reads and rejects unknown resultRefs", () => {
  const privTask = createTask({
    goal: "Private global note",
    route: "explore",
    role: "chat",
    effort: "quick",
    cwd: root,
    meta: { actorScope: "full", actorDevice: "local" },
  });
  remember(privTask.id, {
    key: "secret-diary",
    subject: "Secret Diary",
    text: "private global note body",
    scope: "long",
    origin: "person",
    visibility: "global",
    sourceRef: "row:9",
  });
  const privNote = longNote("secret-diary")!;
  const globalArtifact = versionRef(memoryObjectId("artifact", "private-report"), 1);
  bindResultDependencies(globalArtifact, "global", [{ kind: "note", id: privNote.id, version: String(privNote.version) }]);

  const stdioTask = createTask({
    goal: "External project research",
    route: "explore",
    role: "explore",
    effort: "quick",
    cwd: root,
    meta: { actorScope: "full", actorDevice: "local", project: "Beta", projectLabel: "Beta", projectBound: "1" },
  });
  const stdioAttempt = openAttempt(stdioTask);
  markRunning(stdioAttempt.attemptId, null);
  const stdioGw = memoryGateway(db().task(stdioTask.id)!, stdioAttempt.attemptId, readPolicy, () => false, {
    recipient: "stdio",
    harnessId: "stdio",
  })!;
  // External stdio agent must not inspect global dependencies or unknown refs.
  expect(() => stdioGw.call("memory_verify", { resultRef: globalArtifact })).toThrow(/no such memory record/);
  expect(() => stdioGw.call("memory_verify", { resultRef: "artifact:does-not-exist@v1" })).toThrow(/no such memory record/);
  // Empty memory_find on Pi gateway reports 'empty' status cleanly.
  const piGw = memoryGateway(db().task(stdioTask.id)!, stdioAttempt.attemptId, readPolicy, () => false, {
    recipient: "pi",
    harnessId: "pi",
  })!;
  const emptyFind = piGw.call("memory_find", { query: "nonexistent-xyz-term", kind: "note" });
  expect(readStatus("memory_find", emptyFind)).toBe("empty");
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForContext, grantForTask } from "../src/context/scope";
import { addKnowledgeEvidence, putKnowledgeClaim } from "../src/knowledge/graph";
import { personalScope, refreshTopic } from "../src/recent-topic";
import { Store, db, useStore } from "../src/store";
import { ensureMemory, longNotes, remember, runPendingMemoryEffects, setInstructions } from "../src/wake/memory";
import { collectPersonalEvidence, verifyPersonalEvidence, type PersonalEvidenceProposal } from "../src/answer/personal-evidence";
import type { SavedSource, Task } from "../src/types";

let home = "";
const ORIGINAL_MEMORY_DIR = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-personal-evidence-"));
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  if (ORIGINAL_MEMORY_DIR === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY_DIR;
  rmSync(home, { recursive: true, force: true });
});

function task(overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "t_evidence",
    title: "Personal evidence test",
    goal: "Decide how to analyse the cohort",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "working",
    statusReason: null,
    rootId: "t_evidence",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "pi",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 20, minutes: 10, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function say(t: Task, author: "person" | "host", text: string) {
  return db().addThread({
    author,
    kind: author === "host" ? "report" : "say",
    text,
    taskId: t.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
  });
}

function source(id: string): SavedSource {
  const row: SavedSource = {
    id,
    url: `https://example.org/${id}`,
    title: "Matched sampling in cohort studies",
    note: "A saved source about matched sampling.",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: 100,
    updatedAt: 100,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
  };
  db().putSavedSource(row);
  return row;
}

function claim(label: string, attribution: "user" | "host" | "inferred", role: "observation" | "question" = "observation") {
  const node = putKnowledgeClaim({
    label,
    statement: {
      subject: "person",
      predicate: "prefers",
      object: "matched sampling",
      role,
      attribution,
    },
    access: { scope: personalScope("local"), ownerId: "local" },
    verification: "confirmed",
  });
  addKnowledgeEvidence({ nodeId: node.id, sourceKind: "external", sourceId: `test:${node.id}`, sourceVersion: "1" });
  return node;
}

function flush(): void {
  runPendingMemoryEffects();
}

function collect(grant: ReturnType<typeof grantForTask>, text: string, terms: string[], limit = 30) {
  return collectPersonalEvidence({ grant, allowTask: () => true, text, terms, limit });
}

test("profile, user writing, assistant guesses, saves and inferred conclusions keep their own provenance", async () => {
  const t = task();
  db().putTask(t);
  setInstructions("Keep answers concise and evidence-first.");
  remember(t.id, { key: "matched-sampling", subject: "Matched sampling", text: "I prefer matched sampling for this cohort.", scope: "long", visibility: "global", area: "research", origin: "person" });
  remember(t.id, { key: "old-guess", subject: "Old guess", text: "The assistant guessed matched sampling was needed.", scope: "long", visibility: "global", area: "general", origin: "model" });
  flush();
  say(t, "person", "I think matched sampling is the right choice.");
  say(t, "host", "Conclusion: matched sampling is the right choice.");
  source("lib_evidence");
  claim("I prefer matched sampling for cohort studies", "user");
  claim("An inferred preference for matched sampling", "inferred");

  const grant = grantForTask(t);
  const evidence = await collect(grant, "matched sampling", ["matched", "sampling"]);
  const ids = evidence.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);

  const profile = evidence.find((entry) => entry.record === "profile");
  expect(profile?.basis).toBe("explicit");
  expect(profile?.kind).toBe("profile");

  const personNote = evidence.find((entry) => entry.id === "note:matched-sampling");
  expect(personNote?.basis).toBe("explicit");
  expect(personNote?.author).toBe("user");
  expect(personNote?.kind).toBe("opinion");

  const modelNote = evidence.find((entry) => entry.id === "note:old-guess");
  expect(modelNote?.basis).toBe("derived");
  expect(modelNote?.author).toBe("model");

  const personMessage = evidence.find((entry) => entry.record === "message" && entry.author === "user");
  expect(personMessage?.basis).toBe("explicit");
  const hostMessage = evidence.find((entry) => entry.record === "message" && entry.author === "vicbot");
  expect(hostMessage?.basis).toBe("derived");

  const saved = evidence.find((entry) => entry.record === "source");
  expect(saved?.basis).toBe("observed");
  expect(saved?.activity).toBe("saved");
  expect(saved?.saved).toBe(true);

  const userClaim = evidence.find((entry) => entry.record === "graph" && entry.author === "user");
  expect(userClaim?.basis).toBe("explicit");
  const inferredClaim = evidence.find((entry) => entry.record === "graph" && entry.author === "inferred");
  expect(inferredClaim?.basis).toBe("derived");
  expect(inferredClaim?.origin).toBe("inferred");
});

test("a personal question is marked from the record's own basis, not from its punctuation", async () => {
  const t = task();
  db().putTask(t);
  say(t, "person", "Should we use matched sampling for this cohort?");
  say(t, "person", "Use matched sampling for the alpha cohort.");
  say(t, "host", "Conclusion: matched sampling is the right choice.");
  refreshTopic(t.id, { eventId: "question-test" });

  const evidence = await collect(grantForTask(t), "matched sampling", ["matched", "sampling"]);
  const question = evidence.find((entry) => entry.record === "topic" && entry.question === true);
  expect(question?.kind).toBe("question");
  expect(question?.role).toBe("mention");
  expect(question?.basis).toBe("explicit");

  const statement = evidence.find((entry) => entry.record === "topic" && entry.question !== true && entry.author === "user");
  expect(statement?.kind).toBe("opinion");
  expect(statement?.assertive).toBe(true);
});

test("recommendations from a host report are derived suggestions, not the person's reading", async () => {
  const t = task();
  db().putTask(t);
  say(t, "host", "推荐以下论文：\n- Smith et al. 2020 Matched sampling in cohort studies\n- Doe et al. 2019 Sampling methods");
  const grant = grantForTask(t);
  const evidence = await collect(grant, "你推荐了哪些论文", ["推荐", "论文"]);
  const recommendation = evidence.find((entry) => entry.record === "recommendation");
  expect(recommendation?.kind).toBe("recommendation");
  expect(recommendation?.basis).toBe("derived");
  expect(recommendation?.author).toBe("vicbot");
  expect(recommendation?.activity).toBe("recommended");
  expect(recommendation?.text).toContain("Smith");

  db().patchTask(t.id, { status: "cancelled" });
  const checked = verifyPersonalEvidence(recommendation!, { grant, allowTask: () => true, text: "你推荐了哪些论文", terms: ["推荐", "论文"] });
  expect(checked.ok).toBe(false);
});

test("a task result is a derived report and its version is rechecked", async () => {
  const t = task({ result: "Conclusion: matched sampling is the right choice." });
  db().putTask(t);
  const grant = grantForTask(t);
  const evidence = await collect(grant, "matched sampling", ["matched", "sampling"]);
  const result = evidence.find((entry) => entry.record === "task");
  expect(result?.basis).toBe("derived");
  expect(result?.author).toBe("vicbot");
  expect(result?.text).toContain("matched sampling");
  expect(verifyPersonalEvidence(result!, { grant, allowTask: () => true }).ok).toBe(true);

  db().patchTask(t.id, { result: "Conclusion: stratified sampling is the right choice." });
  expect(verifyPersonalEvidence(result!, { grant, allowTask: () => true }).ok).toBe(false);
});

test("a note version and a grant revision are both part of revalidation", async () => {
  const t = task();
  db().putTask(t);
  remember(t.id, { key: "matched-sampling", subject: "Matched sampling", text: "I prefer matched sampling for this cohort.", scope: "long", visibility: "global", area: "research", origin: "person" });
  flush();
  const grant = grantForTask(t);
  const before = await collect(grant, "matched sampling", ["matched", "sampling"]);
  const note = before.find((entry) => entry.id === "note:matched-sampling");
  expect(note).toBeDefined();
  expect(verifyPersonalEvidence(note!, { grant, allowTask: () => true }).ok).toBe(true);

  remember(t.id, { key: "matched-sampling", subject: "Matched sampling", text: "I now prefer stratified sampling.", scope: "long", visibility: "global", area: "research", origin: "person" });
  flush();
  expect(verifyPersonalEvidence(note!, { grant, allowTask: () => true }).ok).toBe(false);

  const changedGrant = { ...grant, revision: grant.revision + 1 };
  const fresh = await collect(grant, "stratified sampling", ["stratified", "sampling"]);
  const freshNote = fresh.find((entry) => entry.id === "note:matched-sampling");
  expect(freshNote).toBeDefined();
  expect(verifyPersonalEvidence(freshNote!, { grant: changedGrant, allowTask: () => true }).ok).toBe(false);
});

test("semantic recall can propose an id, but the current record is the only thing returned", async () => {
  const t = task();
  db().putTask(t);
  remember(t.id, { key: "matched-sampling", subject: "Matched sampling", text: "I prefer matched sampling for this cohort.", scope: "long", visibility: "global", area: "research", origin: "person" });
  flush();
  const note = longNotes().find((entry) => entry.key === "matched-sampling")!;
  const grant = grantForTask(t);
  const proposed: PersonalEvidenceProposal[] = [
    { id: `note:${note.id}` },
    {
      id: `note:${note.id}`,
      text: "A stale copy.",
      basis: "explicit",
      source: "semantic",
      version: String(note.version + 1),
    },
    {
      id: "note:missing",
      text: "No such note.",
      basis: "explicit",
      source: "semantic",
    },
  ];
  const semantic = { id: "test-semantic", recall: () => proposed };
  const evidence = await collectPersonalEvidence(
    { grant, allowTask: () => true, text: "matched sampling", terms: ["matched", "sampling"], limit: 10 },
    { retrievers: [], semantic },
  );

  expect(evidence).toHaveLength(1);
  expect(evidence[0]?.id).toBe(`note:${note.id}`);
  expect(evidence[0]?.text).toContain("I prefer matched sampling");
  expect(evidence[0]?.basis).toBe("explicit");
  expect(evidence[0]?.author).toBe("user");

  const idOnly = verifyPersonalEvidence({ id: `note:${note.id}` }, { grant });
  expect(idOnly.ok).toBe(true);
  expect(idOnly.current?.text).toContain("I prefer matched sampling");
});

test("a project note is invisible to a personal-only grant and visible to the project's conversation", async () => {
  const t = task({ meta: { project: "Alpha", projectLabel: "Alpha" } });
  db().putTask(t);
  remember(t.id, { key: "alpha-note", subject: "Alpha note", text: "The Alpha cohort uses matched sampling.", scope: "long", visibility: "project", project: "Alpha", area: "research", origin: "person" });
  flush();

  const noteId = `note:${longNotes().find((entry) => entry.key === "alpha-note")!.id}`;
  const homeGrant = grantForContext(null, "full");
  const hidden = await collect(homeGrant, "matched sampling", ["matched", "sampling"]);
  expect(hidden.some((entry) => entry.id === noteId)).toBe(false);

  const projectGrant = grantForTask(t);
  const visible = await collect(projectGrant, "matched sampling", ["matched", "sampling"]);
  expect(visible.some((entry) => entry.id === noteId)).toBe(true);
});

test("a grant without read capability returns no personal evidence and collects do not write notes", async () => {
  const t = task();
  db().putTask(t);
  setInstructions("Keep answers concise.");
  remember(t.id, { key: "matched-sampling", subject: "Matched sampling", text: "I prefer matched sampling.", scope: "long", visibility: "global", area: "research", origin: "person" });
  flush();
  const before = longNotes().map((entry) => `${entry.id}:${entry.version}`);
  const noRead = { ...grantForTask(t), caps: { ...grantForTask(t).caps, read: false } };
  expect(await collect(noRead, "matched sampling", ["matched", "sampling"])).toEqual([]);
  await collect(grantForTask(t), "matched sampling", ["matched", "sampling"]);
  expect(longNotes().map((entry) => `${entry.id}:${entry.version}`)).toEqual(before);
});

test("limit is applied after ids are deduplicated", async () => {
  const t = task();
  db().putTask(t);
  for (const key of ["alpha", "beta", "gamma"]) {
    remember(t.id, { key: `note-${key}`, subject: `Note ${key}`, text: `Matched sampling note ${key}.`, scope: "long", visibility: "global", area: "research", origin: "person" });
  }
  flush();
  const evidence = await collect(grantForTask(t), "matched sampling", ["matched", "sampling"], 2);
  expect(evidence).toHaveLength(2);
  expect(new Set(evidence.map((entry) => entry.id)).size).toBe(2);
});

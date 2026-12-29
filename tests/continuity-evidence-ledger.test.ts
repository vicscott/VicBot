import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { grantForTask, permissionDigest } from "../src/context/scope";
import {
  answerFromEvidenceChecklist,
  evidenceChecklistForBundle,
  evidenceSourceFromResearchSource,
  evidenceChecklistResume,
  forgetEvidenceChecklistSource,
  forgetEvidenceChecklistTasks,
  latestPersonRequest,
  readEvidenceChecklist,
  recordBudgetExtension,
  recordFinalEvidence,
  recordTurnEvidence,
  refreshEvidenceChecklist,
} from "../src/continuity/evidence-ledger";
import { answerCard } from "../src/engine/tasks";
import { openCard } from "../src/engine/host";
import { sessionGrantKey, strictResume } from "../src/engine/session";
import type { Installed } from "../src/harness/registry";
import { closeDb, db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { SavedSource, Task } from "../src/types";

let dir = "";
let previousMemory: string | undefined;

beforeEach(() => {
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  dir = mkdtempSync(join(tmpdir(), "vicbot-evidence-"));
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  closeDb();
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(dir, { recursive: true, force: true });
});

const cursorHarness = { manifest: { id: "pi", capabilities: { resume: "cursor" } } } as unknown as Installed;

function task(over: Partial<Task> & { id: string }): Task {
  const now = Date.now();
  return {
    title: over.id,
    goal: "比较这三篇论文的方法、样本量和结论",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "standard",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    rootId: over.id,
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
    meta: { research: "1" },
    budget: { toolCalls: 20, minutes: 10, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    ...over,
  } as Task;
}

function saved(id: string, over: Partial<SavedSource> = {}): SavedSource {
  const now = 100;
  return {
    id,
    url: `https://example.org/${id}`,
    title: `Paper ${id}`,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: now,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...over,
  };
}

function seed(over: Partial<Task> = {}, sources: SavedSource[] = [saved("lib_a", {
  doi: "10.1000/a",
  articlePaper: {
    doi: "10.1000/a", pmid: "1234567", arxiv: null, title: "Alpha trial", authors: ["Ada", "Bo"], year: 2024,
    venue: "Journal A", type: "article", url: "https://doi.org/10.1000/a", volume: null, issue: null, pages: null,
    firstAuthor: "Ada", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
  },
  articleEvidence: [{ id: "e1", section: "paper:methods", text: "We enrolled 42 adults and used a randomized design.", sourceUrl: "https://doi.org/10.1000/a" }],
})]): Task {
  const t = task({ id: "t_evidence", ...over });
  db().putTask(t);
  db().addThread({ author: "person", kind: "say", text: t.goal, taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  for (const source of sources) {
    db().putSavedSource(source);
    db().addThread({
      author: "host", kind: "report", text: `Report for ${source.articlePaper?.title ?? source.title}\nDOI: ${source.doi ?? source.articlePaper?.doi ?? ""}\n资料库 ${source.id}`,
      taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent",
    }, source.id);
  }
  return t;
}

function seedCursor(t: Task): void {
  db().putSession({
    id: "s_1",
    taskId: t.id,
    harness: "pi",
    nativeId: "native-1",
    cwd: t.cwd,
    state: "live",
    lostReason: null,
    createdAt: Date.now(),
    usedAt: Date.now(),
    grantKey: sessionGrantKey(t, grantForTask(t), { harness: "pi", model: t.meta.model ?? null }),
    permissionKey: permissionDigest(grantForTask(t)),
  });
}

test("an old research task migrates into a durable checklist with its sources and versions", () => {
  const t = seed();
  const bundle = buildBundle({ task: db().task(t.id)!, template: pick("explore"), kind: "bundle", ask: "continue" });
  const ledger = readEvidenceChecklist(t)!;

  expect(ledger).not.toBeNull();
  expect(ledger.migrated).toBe(true);
  expect(ledger.question).toBe(t.goal);
  expect(ledger.sources.length).toBeGreaterThan(0);
  expect(ledger.sources[0]?.sourceId).toBe("lib_a");
  expect(ledger.sources[0]?.doi).toBe("10.1000/a");
  expect(ledger.sources[0]?.version).toBe("100");
  expect(ledger.sources[0]?.snippets[0]?.text).toContain("enrolled 42 adults");

  expect(bundle.volatile).toContain("Durable task evidence checklist");
  expect(bundle.volatile).toContain("10.1000/a");
  expect(bundle.volatile).toContain("enrolled 42 adults");
  expect(bundle.volatile).toContain("do not ask for the DOI or full text again");
  expect(bundle.volatile).toContain("Do not turn the set into an interpretation of one article");
  expect(bundle.provided.evidenceChecklist).toContain("lib:lib_a@v100");
  // The existing session read ledger sees the same source version; a later change invalidates the
  // native session through the path that already exists.
  expect(bundle.obtained.library).toContain("lib_a@v100");
});

test("completed search events are persisted and a restart reads the same checklist", () => {
  const file = join(dir, "restart.sqlite");
  closeDb();
  useStore(new Store(file));
  seedTemplates();
  ensureMemory();
  const t = seed();
  const runId = "r_search_1";
  db().putRun({
    id: runId, taskId: t.id, harness: "pi", sessionId: null, purpose: "work", effort: "standard", trust: "read",
    status: "running", outcome: null, initiator: "person", toolCalls: 1, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    templateRole: "explore", templateVersion: 1, templateHash: "x", promptKind: "bundle", verdict: null, verdictSource: null,
    final: null, startedAt: Date.now(), endedAt: null,
  });
  db().event(t.id, runId, { kind: "tool", id: "1", name: "web_search", input: '{"query":"randomized trial 42 adults"}', phase: "start" });
  db().event(t.id, runId, { kind: "tool", id: "1", name: "web_search", input: "", phase: "end", ok: true });

  const first = refreshEvidenceChecklist(t)!;
  expect(first.searches.some((search) => search.query.includes("randomized trial 42 adults"))).toBe(true);
  const revision = first.revision;

  closeDb();
  useStore(new Store(file));
  seedTemplates();
  ensureMemory();
  const reopened = db().task(t.id)!;
  const second = readEvidenceChecklist(reopened)!;
  expect(second.revision).toBe(revision);
  expect(second.sources[0]?.sourceId).toBe("lib_a");
  expect(second.searches.some((search) => search.query.includes("randomized trial 42 adults"))).toBe(true);

  const bundle = buildBundle({ task: reopened, template: pick("explore"), kind: "bundle", ask: "continue" });
  expect(bundle.volatile).toContain("Searches already completed");
  expect(bundle.volatile).toContain("randomized trial 42 adults");
});

test("a changed source is rechecked, a live cursor is refused, and the prompt carries the new version", () => {
  const t = seed({ goal: "比较这篇论文的方法" });
  evidenceChecklistForBundle(t, "比较这篇论文的方法");
  seedCursor(t);
  expect(evidenceChecklistResume(t).ok).toBe(true);

  db().putSavedSource(saved("lib_a", {
    updatedAt: 101,
    title: "Alpha trial (corrected)",
    doi: "10.1000/a",
    articlePaper: {
      doi: "10.1000/a", pmid: "1234567", arxiv: null, title: "Alpha trial (corrected)", authors: ["Ada", "Bo"], year: 2024,
      venue: "Journal A", type: "article", url: "https://doi.org/10.1000/a", volume: null, issue: null, pages: null,
      firstAuthor: "Ada", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    },
    articleEvidence: [{ id: "e2", section: "paper:results", text: "The corrected analysis included 44 adults.", sourceUrl: "https://doi.org/10.1000/a" }],
  }));

  const refused = evidenceChecklistResume(t);
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.reason).toContain("changed");
  const plan = strictResume(t, cursorHarness, true);
  expect(plan.kind).toBe("recovery");
  expect(plan.resume).toBeNull();
  expect(plan.note).toContain("saved source lib_a");

  const bundle = buildBundle({ task: db().task(t.id)!, template: pick("explore"), kind: "recovery", ask: "continue" });
  const ledger = readEvidenceChecklist(t)!;
  expect(ledger.sources[0]?.version).toBe("101");
  expect(ledger.sources[0]?.status).toBe("rechecked");
  expect(ledger.sources[0]?.previousVersion).toBe("100");
  expect(ledger.sources[0]?.snippets[0]?.text).toContain("corrected analysis");
  expect(bundle.volatile).toContain("rechecked from v100");
  expect(bundle.volatile).not.toContain("We enrolled 42 adults");
  expect(evidenceChecklistResume(t).ok).toBe(true);
});

test("a request that changes from one article to a set forces a fresh session context", () => {
  const t = seed({ goal: "比较这篇论文的方法" });
  evidenceChecklistForBundle(t, "比较这篇论文的方法", { intent: "single", latestIntent: "single" });
  seedCursor(t);
  db().addThread({ author: "person", kind: "say", text: "这些论文的 DOI 和期刊分别是什么？", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });

  const refused = evidenceChecklistResume(t, "list");
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.reason).toContain("request changed from single to list");
  // The structured decision is recorded on the checklist before the session layer sees it.
  refreshEvidenceChecklist(t, { latestIntent: "list" });
  const plan = strictResume(t, cursorHarness, true);
  expect(plan.kind).toBe("recovery");
  expect(plan.note).toContain("request changed");

  refreshEvidenceChecklist(t, { latestIntent: "list", contextReset: true });
  const bundle = buildBundle({ task: db().task(t.id)!, template: pick("explore"), kind: "recovery", ask: "continue" });
  expect(bundle.volatile).toContain("judged: list");
  expect(evidenceChecklistResume(t, "list").ok).toBe(true);
});

test("narrowing a list request to one paper keeps the same session", () => {
  const t = seed({ goal: "比较这些论文" });
  evidenceChecklistForBundle(t, "这些论文的 DOI 分别是什么？", { latestIntent: "list" });
  seedCursor(t);
  db().addThread({ author: "person", kind: "say", text: "这篇论文的方法是什么？", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  expect(evidenceChecklistResume(t, "single").ok).toBe(true);
  expect(strictResume(t, cursorHarness, true).kind).toBe("delta");
});

test("a checklist built without a structured intent stays neutral instead of guessing from text", () => {
  const t = seed({ goal: "比较这些论文的 DOI 和方法" });
  const ledger = refreshEvidenceChecklist(t)!;
  expect(ledger.intent).toBe("answer");
  expect(ledger.latestIntent).toBe("answer");
  expect(evidenceChecklistResume(t).ok).toBe(true);
});

test("a removed source is named as removed and its old citation is not presented as current", () => {
  const t = seed();
  evidenceChecklistForBundle(t, t.goal);
  recordFinalEvidence(t, {
    answer: "结论：资料库 lib_a 报告 42 人。",
    verdict: { decision: "pass", reason: "answered", brief: { goal: t.goal, done_when: "", constraints: [], artifacts: [], tried: [], open_questions: ["随访表尚未核对"] } },
  });
  expect(readEvidenceChecklist(t)!.citations.length).toBeGreaterThan(0);
  expect(readEvidenceChecklist(t)!.open).toContain("随访表尚未核对");

  db().deleteSavedSource("lib_a");
  // Before the next bundle refreshes the row, the live session is refused: the source it read is gone.
  expect(evidenceChecklistResume(t).ok).toBe(false);
  const bundle = buildBundle({ task: db().task(t.id)!, template: pick("explore"), kind: "bundle", ask: "continue" });
  const ledger = readEvidenceChecklist(t)!;
  expect(ledger.sources.find((source) => source.sourceId === "lib_a")?.status).toBe("removed");
  expect(bundle.volatile).toContain("REMOVED — do not quote");
  expect(bundle.volatile).toContain("older version, re-verify before reusing");
  // After the fresh bundle records the removal, a new session can be resumed; it will not quote it.
  expect(evidenceChecklistResume(t).ok).toBe(true);
});

test("an ordinary coding turn with no evidence creates no checklist row", () => {
  const t = seed({ goal: "修复构建脚本", route: "build", meta: {} }, []);
  buildBundle({ task: db().task(t.id)!, template: pick("explore"), kind: "bundle", ask: "continue" });
  expect(readEvidenceChecklist(t)).toBeNull();
});

test("a metadata-only set is answered directly, while a content question is not turned into one article", () => {
  const t = seed({ goal: "比较这些论文" }, [
    saved("lib_a", {
      doi: "10.1000/a",
      articlePaper: {
        doi: "10.1000/a", pmid: null, arxiv: null, title: "Alpha trial", authors: ["Ada"], year: 2024,
        venue: "Journal A", type: "article", url: "https://doi.org/10.1000/a", volume: null, issue: null, pages: null,
        firstAuthor: "Ada", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
      },
    }),
    saved("lib_b", {
      doi: "10.1000/b",
      articlePaper: {
        doi: "10.1000/b", pmid: null, arxiv: null, title: "Beta cohort", authors: ["Cy"], year: 2023,
        venue: "Journal B", type: "article", url: "https://doi.org/10.1000/b", volume: null, issue: null, pages: null,
        firstAuthor: "Cy", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
      },
    }),
  ]);
  const grant = grantForTask(t);
  const direct = answerFromEvidenceChecklist(
    { text: "这些论文的 DOI 和期刊分别是什么？", language: "zh", fields: ["doi", "venue"] },
    t,
    grant,
  );
  expect(direct).not.toBeNull();
  expect(direct!.reply).toContain("10.1000/a");
  expect(direct!.reply).toContain("10.1000/b");
  expect(direct!.reply).toContain("Journal A");
  expect(direct!.reply).toContain("2 条相关题录");
  expect(direct!.reply).toContain("https://doi.org/10.1000/a");
  expect(direct!.reply).not.toContain("lib_");
  expect(direct!.reply).not.toContain("Alpha trial 的方法");

  const content = answerFromEvidenceChecklist(
    { text: "这些论文的方法分别是什么？", language: "zh", fields: ["methods"] },
    t,
    grant,
  );
  expect(content).not.toBeNull();
  expect(content!.reply).toContain("不在题录里");
  expect(content!.reply).toContain("不会把题录当成原文结论");

  // Once the conversation has an excerpt, the ordinary per-object research path owns the content
  // question; the direct metadata answer must not shadow it.
  db().putSavedSource(saved("lib_a", {
    doi: "10.1000/a",
    articleEvidence: [{ id: "e1", section: "paper:methods", text: "We used a randomized trial.", sourceUrl: "https://doi.org/10.1000/a" }],
  }));
  expect(answerFromEvidenceChecklist(
    { text: "这些论文的方法分别是什么？", language: "zh", fields: ["methods"] },
    t,
    grant,
  )).toBeNull();
  // Empty fields ask for the default identity answer; the caller decides the request is about a set.
  const identity = answerFromEvidenceChecklist({ text: "这些论文是什么？", language: "zh", fields: [] }, t, grant);
  expect(identity!.reply).toContain("Paper lib_a");
  // Language is a trusted caller field, not a guess from the text.
  const english = answerFromEvidenceChecklist({ text: "these papers", language: "en", fields: ["doi"] }, t, grant);
  expect(english!.reply).toContain("I found");
  const denied = { ...grant, knowledge: false };
  expect(answerFromEvidenceChecklist(
    { text: "这些论文的 DOI 分别是什么？", language: "zh", fields: ["doi"] },
    t,
    denied,
  )).toBeNull();
});

test("budget extension records the evidence-first next step for the next run", () => {
  const t = seed();
  recordBudgetExtension(t, "budget extended by you");
  const ledger = readEvidenceChecklist(t)!;
  expect(ledger.next[0]).toContain("Continue from the evidence already collected");
  const bundle = buildBundle({ task: db().task(t.id)!, template: pick("explore"), kind: "bundle", ask: "continue" });
  expect(bundle.volatile).toContain("Next steps already recorded");
  expect(bundle.volatile).toContain("do not repeat completed searches");
  expect(bundle.volatile).toContain("10.1000/a");
});

test("the budget card's extend action is a real resume path, not a separate ledger write", () => {
  const t = seed({ status: "blocked", statusReason: "the run reached its budget" });
  const card = openCard({
    taskId: t.id,
    kind: "budget",
    title: "Budget spent",
    body: "Extend the budget?",
    options: [{ id: "extend", label: "Extend" }],
    allowText: false,
  });
  const before = db().task(t.id)!.budget.toolCalls;
  answerCard(card.id, "extend", null, { device: "test", scope: "full" });
  const after = db().task(t.id)!;
  expect(after.budget.toolCalls).toBeGreaterThan(before);
  expect(after.status).toBe("queued");
  const ledger = readEvidenceChecklist(t)!;
  expect(ledger.recovered.some((item) => item.kind === "budget")).toBe(true);
  expect(ledger.next[0]).toContain("Continue from the evidence already collected");
  const note = db().notes(t.id, "queued").find((item) => item.text.includes("evidence checklist"));
  expect(note?.text).toContain("Do not repeat completed or unsuccessful searches");
});

test("a numbered final citation resolves to the checklist only after the prompt actually provided it", () => {
  const t = seed();
  const bundle = buildBundle({ task: db().task(t.id)!, template: pick("explore"), kind: "bundle", ask: "continue" });
  recordTurnEvidence(t, bundle.provided.evidenceChecklist);
  recordFinalEvidence(t, { answer: "结论：干预组 42 人 [1]。", verdict: { decision: "pass", reason: "answered" } });
  const ledger = readEvidenceChecklist(t)!;
  const numbered = ledger.citations.find((citation) => citation.locator.startsWith("[1]"));
  expect(numbered).toBeDefined();
  expect(numbered?.snippet).toContain("enrolled 42 adults");
});

test("the read-only Evidence Service view can feed the checklist without importing its worktree", () => {
  const t = seed({}, []);
  db().patchTask(t.id, { meta: { ...t.meta, articleSourceId: "lib_view" } });
  const view = {
    id: "lib_view",
    version: "9",
    identity: { kind: "doi", value: "10.2000/view", verified: true },
    catalog: {
      title: "View paper", authors: ["Dana"], year: 2025, venue: "Journal V",
      doi: "10.2000/view", pmid: null, arxiv: null, savedUrl: "https://doi.org/10.2000/view",
    },
    materials: [{
      kind: "paper-fulltext", text: "The view reports a sample of 88 participants.", evidenceIds: ["e9"],
      locator: { evidenceId: "e9", section: "paper:results" },
    }],
    availability: { local: "content", state: "available", gaps: [] },
  };
  const entry = evidenceSourceFromResearchSource(view);
  expect(entry.sourceId).toBe("lib_view");
  expect(entry.doi).toBe("10.2000/view");
  expect(entry.fields).toContain("full-text");
  expect(entry.snippets[0]?.text).toContain("sample of 88 participants");

  const ledger = refreshEvidenceChecklist(db().task(t.id)!, {
    readSource: (id) => ({ ok: id === "lib_view", source: id === "lib_view" ? view : null }),
  })!;
  expect(ledger.sources[0]?.sourceId).toBe("lib_view");
  expect(ledger.sources[0]?.version).toBe("9");
  expect(ledger.sources[0]?.coverage).toBe("full");
});

test("permanent forget removes source excerpts and whole-conversation checklist rows", () => {
  const t = seed();
  evidenceChecklistForBundle(t, t.goal);
  recordFinalEvidence(t, { answer: "结论：资料库 lib_a 报告 42 人。", verdict: { decision: "pass", reason: "answered" } });
  expect(readEvidenceChecklist(t)!.citations.length).toBeGreaterThan(0);
  expect(forgetEvidenceChecklistSource("lib_a")).toBe(1);
  const afterSource = readEvidenceChecklist(t)!;
  expect(afterSource.sources.some((source) => source.sourceId === "lib_a")).toBe(false);
  expect(afterSource.citations.some((citation) => citation.key === "lib:lib_a")).toBe(false);
  expect(forgetEvidenceChecklistTasks([t.id])).toBe(1);
  expect(readEvidenceChecklist(t)).toBeNull();
});

test("the latest request is the newest person message, not a host report", () => {
  const t = seed();
  db().addThread({ author: "host", kind: "report", text: "Host report about a later search", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  db().addThread({ author: "person", kind: "say", text: "这些论文的 DOI 分别是什么？", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  expect(latestPersonRequest(t)).toBe("这些论文的 DOI 分别是什么？");
});

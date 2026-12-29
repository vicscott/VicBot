import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsForAnswer } from "../src/citations";
import { buildBundle } from "../src/context/bundle";
import { propose } from "../src/engine/contract";
import { createTask } from "../src/engine/create";
import { runLibrarySaveAsync } from "../src/engine/library-intent";
import { finish } from "../src/engine/loop";
import { defaultTrust, lowerTrust } from "../src/engine/policy";
import { researchContract, researchPlan } from "../src/engine/research";
import { rememberRoutingKeywords } from "../src/engine/routing-index";
import { settle } from "../src/engine/settle";
import { answerCard, intake } from "../src/engine/tasks";
import { buildTriageContextText, collectTriageCandidates, resolveDispatchPlan, TRIAGE_MAX_CANDIDATES, upgradeTargetTask } from "../src/engine/triage";
import { explicitFileNames, findWorkspaceMatches, recordWorkspaceFiles, strongIdentifiers } from "../src/engine/workspace-index";
import { loadHarnesses } from "../src/harness/registry";
import { saveSource } from "../src/library";
import { autoTagsFor, enrichSavedSource, extractAcademicId } from "../src/library-enrich";
import { clearLookupCache } from "../src/lookup";
import { extractHtmlMeta } from "../src/retrieval";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { idle, startWorker, stopWorker } from "../src/wake/worker";

const me = { device: "test", scope: "full" as const };
const tempDirs: string[] = [];

function makeTempWorkspace(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
  startWorker();
});

afterAll(() => {
  stopWorker();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  clearLookupCache();
});

// ── P0-1: Per-turn Deep Research citations contract & meta-discourse filter ──

test("P0-1: meta-discourse signposts are skipped by citation extraction without hiding real claims", () => {
  const answer = [
    "下面是一版可直接粘贴的英文审稿回复草稿：",
    "Here is a ready-to-paste draft:",
    "The following table summarizes the options:",
    "Key takeaways:",
    "Single-cell scVI preserves rare plasma cells better than Harmony in multi-kit cohorts ([scIB](https://example.org/scib)).",
    "Unverified claim about cohort size without any source.",
  ].join("\n\n");
  const found = claimsForAnswer(answer);
  expect(found.claims).toHaveLength(2);
  expect(found.claims[0]).toMatchObject({ cited: true, sources: ["https://example.org/scib"] });
  expect(found.claims[1]).toMatchObject({ cited: false });
});

test("P0-1: upgradeTargetTask relaxes auto research contract and resets per-turn rework counters on follow-ups", () => {
  const task = createTask({
    goal: "Deep research single-cell batch integration methods",
    route: "explore",
    effort: "deep",
    web: true,
    contract: researchContract(),
    contractTier: "auto",
    meta: { research: "1", researchTurnActive: "1", synthesized: "1" },
  });
  // Simulate Turn 1 failing citations once, reworking, then passing and settling done.
  db().addCheck({ taskId: task.id, runId: null, checkId: "citations", kind: "citations", ok: false, detail: "below 70%", attempt: 1 });
  db().addCheck({ taskId: task.id, runId: null, checkId: "citations", kind: "citations", ok: true, detail: "80% ok", attempt: 2 });
  db().patchTask(task.id, { reworks: 1 });
  settle(task.id, "done", "checks passed", { result: "Final cited report." });
  const finished = db().task(task.id)!;
  expect(finished.meta.researchTurnActive).toBe("0");

  // Turn 2: non-research quick follow-up ("condense into 5 SOP rules").
  const sopPlan = resolveDispatchPlan(finished, { mode: "dispatch", route: "explore", effort: "quick", web: false, research: false });
  const retuned = upgradeTargetTask(
    finished,
    sopPlan,
    (r) => lowerTrust(finished.ceiling, defaultTrust(r)),
    (g, r, e, res) => (res ? researchContract() : propose(g, r, e)),
    "把前面两轮浓缩成 5 条 Confluence SOP",
  );
  expect(retuned.effort).toBe("quick");
  expect(retuned.web).toBe(false);
  expect(retuned.reworks).toBe(0);
  expect(retuned.meta.turnCheckOffset).toBe("2");
  expect(retuned.meta.researchTurnActive).toBe("0");
  expect(retuned.contract.acceptance.some((c) => c.kind === "citations")).toBe(false);

  // Person-edited contracts are never overwritten by automatic follow-up retuning.
  const edited = createTask({
    goal: "Edited contract research",
    route: "explore",
    effort: "deep",
    web: true,
    contract: researchContract(),
    contractTier: "edited",
    meta: { research: "1", researchTurnActive: "0" },
  });
  settle(edited.id, "done", "ok", { result: "ok" });
  const kept = upgradeTargetTask(
    db().task(edited.id)!,
    sopPlan,
    (r) => lowerTrust(edited.ceiling, defaultTrust(r)),
    (g, r, e, res) => (res ? researchContract() : propose(g, r, e)),
    "summarize",
  );
  expect(kept.contract.acceptance.some((c) => c.kind === "citations")).toBe(true);
});

test("P0-1: end-to-end follow-up on a completed deep-research task succeeds without sticky citations block", async () => {
  const first = intake("Deep research single-cell batch integration #null:triage=dispatch:explore:deep:research #null:cite", {}, me);
  await idle(15_000);
  const after1 = db().task(first.task!.id)!;
  expect(after1.status).toBe("done");
  expect(after1.meta.research).toBe("1");
  expect(after1.meta.researchTurnActive).toBe("0");
  // Simulate Turn 1 having already consumed 1 failed citations rework.
  db().addCheck({ taskId: after1.id, runId: null, checkId: "citations", kind: "citations", ok: false, detail: "prior turn fail", attempt: 1 });

  // Direct follow-up on the finished research task without URLs (e.g. writing 5 SOP bullets or a draft).
  intake("Condense our previous discussion into 5 short SOP bullets.", { taskId: after1.id }, me);
  await idle(15_000);
  const after2 = db().task(after1.id)!;
  expect(after2.status).toBe("done");
  expect(after2.contract.acceptance.some((c) => c.kind === "citations")).toBe(false);
});

// ── P0-2: Triage recall window (12), single-identifier/workspace recall & rich context ──

test("P0-2: triage recall offers up to 12 candidates and surfaces older workspace files by single filename", () => {
  const bedDir = makeTempWorkspace("vicbot-bedkit-", { "bedkit.py": "# bedkit", "test_bedkit.py": "# tests" });
  const bedTask = createTask({
    title: "Write zero-dependency BED toolkit",
    goal: "Build bedkit.py with O(N log N) sweep-line merge and intersect",
    route: "build",
    effort: "standard",
    cwd: bedDir,
  });
  rememberRoutingKeywords(bedTask, ["bedkit", "bedtools", "interval merge", "区间合并"], "worker");
  settle(bedTask.id, "done", "ok", { result: "Implemented bedkit.py with 54 passing tests." });
  // Make bedTask older than 14 newer interleaved topics so a pure recency window of 12 would evict it.
  const baseTime = Date.now() - 2 * 60 * 60_000;
  db().patchTask(bedTask.id, { updatedAt: baseTime });

  for (let i = 0; i < 14; i++) {
    const filler = createTask({
      title: `Interleaved topic ${i}`,
      goal: `Unrelated topic number ${i}`,
      route: "explore",
      effort: "quick",
    });
    settle(filler.id, "done", "ok", { result: `Done topic ${i}` });
    db().patchTask(filler.id, { updatedAt: baseTime + (i + 1) * 60_000 });
  }

  expect(TRIAGE_MAX_CANDIDATES).toBe(12);
  expect(explicitFileNames("帮我核对一下 bedkit.py 的 book-ended 边界逻辑")).toContain("bedkit.py");
  expect(strongIdentifiers("给 sc_de_analysis.py 加上 --min-pct 参数")).toEqual(
    expect.arrayContaining(["sc_de_analysis.py", "sc_de_analysis", "--min-pct"]),
  );

  const candidates = collectTriageCandidates("帮我核对一下 bedkit.py 的 book-ended 边界逻辑");
  expect(candidates).toHaveLength(12);
  expect(candidates[0]!.id).toBe(bedTask.id);
  expect(candidates[0]!.route).toBe("build");
  expect(candidates[0]!.files).toContain("bedkit.py");
  expect(candidates[0]!.keywords).toContain("区间合并");

  const ctx = buildTriageContextText(bedTask, candidates);
  expect(ctx).toContain("build");
  expect(ctx).toContain("bedkit.py");
  expect(ctx).toContain("区间合并");
});

// ── P0-3: Build read-only data guardrail & anti-silent-workspace-split card ──

test("P0-3: build template carries read-only data and anti-split rules under the 2600-char stable prefix cap", () => {
  const tpl = pick("build");
  expect(tpl.text.length).toBeLessThan(2600);
  expect(tpl.text).toContain("data/");
  expect(tpl.text).toContain("read-only");
  expect(tpl.text).toContain("$HOME");
  expect(tpl.text).toContain("bilingual");
});

test("P0-3: triage build dispatch pauses with workspace-pick card instead of silently splitting an existing file", async () => {
  const deDir = makeTempWorkspace("vicbot-scrna-", { "sc_de_analysis.py": "# scRNA DE script" });
  const orig = createTask({
    title: "Debug sc_de_analysis.py",
    goal: "Fix 4 bugs in sc_de_analysis.py #null:write=sc_de_analysis.py",
    route: "build",
    effort: "standard",
    cwd: deDir,
  });
  recordWorkspaceFiles(orig);
  settle(orig.id, "done", "fixed", { result: "Fixed sc_de_analysis.py." });
  expect(findWorkspaceMatches("帮我给 sc_de_analysis.py 加一个 --min-pct 过滤参数")[0]?.task.id).toBe(orig.id);

  // Simulate triage missing frameTarget and dispatching a new build task into an empty folder.
  const follow = intake("帮我给 sc_de_analysis.py 加一个 --min-pct 参数 #null:triage=dispatch:build:standard", {}, me);
  await idle(10_000);
  const paused = db().task(follow.task!.id)!;
  expect(paused.status).toBe("waiting_input");
  const card = db().cards({ taskId: paused.id, open: true })[0]!;
  expect(card.kind).toBe("approval");
  expect(card.data?.triageWorkspacePick).toBe("1");
  expect(card.options.map((o) => o.id)).toContain(`use:${orig.id}`);
  expect(card.options.map((o) => o.id)).toContain("fresh");

  // Picking the existing workspace cancels the duplicate task and runs the follow-up on `orig`.
  answerCard(card.id, `use:${orig.id}`, null, me);
  await idle(10_000);
  expect(db().task(paused.id)!.status).toBe("cancelled");
  expect(db().task(paused.id)!.meta.mergedInto).toBe(orig.id);
  const origAfter = db().task(orig.id)!;
  expect(origAfter.status, origAfter.statusReason ?? "").toBe("done");
  expect(db().notes(orig.id).some((n) => n.text.includes("--min-pct"))).toBe(true);
});

test("P0-3: a brand-new build task naming a non-existent file dispatches immediately with no workspace prompt", async () => {
  const fresh = intake("Create brand_new_tool.py with unit tests #null:write=brand_new_tool.py #null:triage=dispatch:build:standard", {}, me);
  await idle(10_000);
  const t = db().task(fresh.task!.id)!;
  expect(t.status, t.statusReason ?? "").toBe("done");
  expect(t.route).toBe("build");
});

// ── P1-4: Research stratified layout & soft web convergence ──

test("P1-4: explore template and research contracts enforce stratified output and web convergence", () => {
  const explore = pick("explore");
  expect(explore.text).toContain("three parts");
  expect(explore.text).toContain("12–18 web calls");
  expect(explore.text).toContain("bilingual");
  expect(explore.text).toContain("No preamble.");

  const contract = researchContract();
  expect(contract.constraints.some((c) => c.includes("decision table"))).toBe(true);
  const plan = researchPlan({ goal: "deep research single-cell integration", meta: { research: "1" } });
  expect(plan.find((p) => p.key === "evidence")!.contract!.constraints.some((c) => c.includes("10–15 web calls"))).toBe(true);
});

// ── P1-5: Library academic URL metadata extraction & enrichment ──

test("P1-5: academic URLs resolve DOIs/PMIDs, HTML meta extracts title/DOI, and Library enrichment fills blanks only", async () => {
  expect(extractAcademicId("https://www.nature.com/articles/s41592-021-01336-8")).toEqual({
    kind: "doi",
    doi: "10.1038/s41592-021-01336-8",
  });
  expect(extractAcademicId("https://arxiv.org/abs/2401.12345v2")).toEqual({
    kind: "doi",
    doi: "10.48550/arxiv.2401.12345",
  });
  expect(extractAcademicId("https://www.biorxiv.org/content/10.1101/2024.05.01.592001v1.full")).toEqual({
    kind: "doi",
    doi: "10.1101/2024.05.01.592001",
  });
  expect(extractAcademicId("https://pubmed.ncbi.nlm.nih.gov/34949812/")).toEqual({
    kind: "pmid",
    pmid: "34949812",
  });
  expect(extractAcademicId("https://www.nejm.org/doi/full/10.1056/NEJMoa2301234")).toEqual({
    kind: "doi",
    doi: "10.1056/nejmoa2301234",
  });

  const htmlMeta = extractHtmlMeta(
    '<html><head><meta name="citation_title" content="Benchmarking atlas-level data integration"><meta name="citation_doi" content="10.1038/s41592-021-01336-8"><title>Fallback</title></head></html>',
  );
  expect(htmlMeta).toEqual({
    title: "Benchmarking atlas-level data integration",
    doi: "10.1038/s41592-021-01336-8",
  });

  expect(autoTagsFor({ url: "https://www.nature.com/articles/s41592-021-01336-8", venue: "Nature Methods", isAcademic: true })).toEqual([
    "paper",
    "nature-methods",
  ]);

  const fakeLookupHost = async () => [{ address: "93.184.216.34" }];
  const fakeRequest = async (url: string) => {
    if (url.includes("api.openalex.org")) {
      return new Response(
        JSON.stringify({
          id: "https://openalex.org/W1",
          doi: "https://doi.org/10.1038/s41592-021-01336-8",
          title: "Benchmarking atlas-level data integration in single-cell genomics",
          publication_year: 2021,
          authorships: [{ author: { display_name: "Malte D. Luecken" } }, { author: { display_name: "Fabian J. Theis" } }],
          primary_location: { source: { display_name: "Nature Methods" } },
          type: "article",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const reply = await runLibrarySaveAsync(
    { kind: "save", url: "https://www.nature.com/articles/s41592-021-01336-8", wechat: false, text: "save scIB" },
    me,
    { request: fakeRequest, lookupHost: fakeLookupHost },
  );
  expect(reply).toContain("Benchmarking atlas-level data integration in single-cell genomics");
  expect(reply).toContain("Nature Methods, 2021");

  const stored = db().savedSourceByUrl("https://www.nature.com/articles/s41592-021-01336-8")!;
  expect(stored.title).toBe("Benchmarking atlas-level data integration in single-cell genomics");
  expect(stored.venue).toBe("Nature Methods");
  expect(stored.year).toBe(2021);
  expect(stored.doi).toBe("10.1038/s41592-021-01336-8");
  expect(stored.authors).toEqual(["Malte D. Luecken", "Fabian J. Theis"]);
  expect(stored.tags).toEqual(expect.arrayContaining(["paper", "nature-methods"]));

  // Enrichment fills blanks only and never overwrites a person-supplied custom title.
  const custom = saveSource({
    url: "https://example.org/custom-doc",
    title: "My Custom Title",
    tags: ["custom"],
  });
  const afterCustom = await enrichSavedSource(custom.item.id, {
    lookupHost: fakeLookupHost,
    request: async () => new Response("<html><head><title>Server Title</title></head><body>Hi</body></html>", { status: 200, headers: { "content-type": "text/html" } }),
  });
  expect(afterCustom!.title).toBe("My Custom Title");
});

// ── P1-6: Recent conversations & workspaces roster in worker context bundle ──

test("P1-6: worker bundles include bounded recent tasks & workspaces in volatile; reviewers/chairs/triage do not", () => {
  const nfDir = makeTempWorkspace("vicbot-nf-", { "main.nf": "// nf", "nextflow.config": "// cfg" });
  const nfTask = createTask({
    title: "Build somatic Nextflow DSL2 pipeline",
    goal: "Create main.nf and nextflow.config",
    route: "build",
    effort: "standard",
    cwd: nfDir,
  });
  rememberRoutingKeywords(nfTask, ["nextflow", "somatic", "体细胞变异"], "worker");
  settle(nfTask.id, "done", "ok", { result: "Nextflow pipeline passed 29 tests." });

  const general = createTask({
    title: "Weekly synthesis overview",
    goal: "Summarize all recent projects and workspace paths",
    route: "explore",
    effort: "standard",
  });
  const outside = buildBundle({ task: general, template: pick("explore"), kind: "bundle", ask: "summarize" });
  expect(outside.volatile).not.toContain(nfTask.id);
  expect(outside.volatile).not.toContain(nfDir);

  const overview = createTask({
    title: "Weekly synthesis overview",
    goal: "Summarize recent work in this workspace",
    cwd: nfDir,
    route: "explore",
    effort: "standard",
  });

  const a = buildBundle({ task: overview, template: pick("explore"), kind: "bundle", ask: "summarize" });
  const b = buildBundle({ task: overview, template: pick("explore"), kind: "bundle", ask: "summarize" });
  // Cacheable prefixes stay byte-identical; roster lives in volatile.
  expect(a.stable).toBe(b.stable);
  expect(a.task).toBe(b.task);
  expect(a.task).not.toContain("Recent conversations and workspaces");
  expect(a.volatile).toContain("Recent conversations and workspaces");
  expect(a.volatile).toContain(nfTask.id);
  expect(a.volatile).toContain(nfDir);
  expect(a.volatile).toContain("main.nf");
  expect(a.volatile).toContain("体细胞变异");

  for (const role of ["verify", "chair", "triage"] as const) {
    const other = buildBundle({ task: overview, template: pick(role), kind: "bundle", ask: "check" });
    expect(other.volatile).not.toContain("Recent conversations and workspaces");
    expect(other.task).not.toContain("Recent conversations and workspaces");
  }
});

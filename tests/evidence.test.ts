import { beforeEach, expect, test } from "bun:test";
import { bibtexForSources, bibUrl, citationKey, evidenceBibTeX, risForSources } from "../src/bibliography";
import { evidence, evidenceMarkdown, normalizeUrl, scanUrls, sourcesFor } from "../src/evidence";
import { routes } from "../src/server";
import { Store, useStore } from "../src/store";
import type { Run, SourceRef, Task } from "../src/types";

const NOW = Date.now();

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t_root",
    title: "Research question",
    goal: "What is known?",
    contract: { acceptance: [], constraints: [], artifacts: ["notes.md"] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "standard",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    rootId: "t_root",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "omp",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 30, minutes: 20, cost: 2 },
    used: { toolCalls: 3, minutes: 1, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function run(over: Partial<Run> = {}): Run {
  return {
    id: "r_work",
    taskId: "t_root",
    harness: "omp",
    sessionId: null,
    purpose: "work",
    effort: "standard",
    trust: "read",
    status: "ended",
    outcome: "pass",
    initiator: "engine",
    toolCalls: 3,
    usage: { input: 10, output: 5, cacheRead: 0, cost: 0 },
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: NOW - 2_000,
    endedAt: NOW - 1_000,
    ...over,
  };
}

function source(over: Partial<SourceRef> = {}): SourceRef {
  const url = over.url ?? "https://example.com/paper";
  return {
    url,
    citationKey: citationKey(url),
    host: "example.com",
    title: "A paper",
    cited: false,
    consulted: false,
    partial: false,
    firstSeen: NOW,
    lastSeen: NOW,
    taskIds: ["t_root"],
    tools: [],
    excerpt: null,
    reported: false,
    reportedBy: [],
    reports: [],
    ...over,
  };
}

test("URLs are normalized, deduplicated and kept honest about truncation", () => {
  expect(normalizeUrl("HTTPS://Example.COM/Paper?q=1#section")).toBe("https://example.com/Paper?q=1");
  expect(normalizeUrl("http://example.com:80/a")).toBe("http://example.com/a");
  expect(normalizeUrl("javascript:alert(1)")).toBeNull();
  expect(normalizeUrl("file:///etc/passwd")).toBeNull();
  expect(normalizeUrl("mailto:a@b.c")).toBeNull();
  expect(normalizeUrl("http://localhost:3000/private")).toBeNull();
  expect(normalizeUrl("http://127.0.0.1/x")).toBeNull();
  expect(normalizeUrl("http://127.0.0.2/x")).toBeNull();
  expect(normalizeUrl("http://localhost./x")).toBeNull();
  expect(normalizeUrl("not a url")).toBeNull();
  expect(normalizeUrl("https://example.com/路径。")).toBe("https://example.com/%E8%B7%AF%E5%BE%84%E3%80%82");

  const found = scanUrls("See [A paper](https://Example.com/a#x), then https://example.com/b. Also https://example.com/a/very/long/path/that/was/cut… and **https://example.com/bold**，见 https://example.com/cn。");
  expect(found.map((c) => c.url)).toEqual(["https://Example.com/a#x", "https://example.com/b", "https://example.com/a/very/long/path/that/was/cut", "https://example.com/bold", "https://example.com/cn"]);
  expect(found[0]!.title).toBe("A paper");
  expect(found[2]!.partial).toBe(true);
});

test("bibliography keys come from the normalized URL, not order or conversation", () => {
  const a = source({ url: "https://example.com/a", title: "A" });
  const b = source({ url: "https://example.com/b", title: "B" });
  expect(a.citationKey).toBe(citationKey("https://example.com/a"));
  expect(a.citationKey).toMatch(/^vicbot[0-9a-f]{12}$/);

  const keys = (bib: string) => [...bib.matchAll(/@misc\{(vicbot[0-9a-f]{12})/g)].map((m) => m[1]!);
  const first = keys(bibtexForSources([a, b]));
  const second = keys(bibtexForSources([b, a]));
  expect(first.sort()).toEqual(second.sort());
  expect(first).toContain(a.citationKey);

  const store = useStore(new Store(":memory:"));
  store.putTask(task({ result: "See https://example.com/b." }));
  store.putRun(run({ final: "See https://example.com/b." }));
  const bundled = evidence("t_root").sources.find((s) => s.url === "https://example.com/b")!;
  expect(bundled.citationKey).toBe(citationKey("https://example.com/b"));
});

test("bibliography exports complete sources only and escapes hostile titles and URLs", () => {
  const complete = source({
    title: "A {paper} 100% & more_#1\\\nsecond line",
    firstSeen: Date.UTC(2024, 0, 2),
    cited: true,
    consulted: true,
    tools: ["read"],
    reported: true,
    reportedBy: ["omp"],
    reports: [{ at: NOW, accessedAt: NOW - 1000, span: "quoted", tool: "read", harness: "omp", runId: "r_work" }],
  });
  const partial = source({ url: "https://example.com/cut", title: "Cut", partial: true });
  const weird = source({ url: "https://example.com/a?x={y}#z", title: "Weird" });

  const bib = bibtexForSources([complete, partial, weird], { conversationId: "t_root" });
  expect(bib).toContain(`@misc{${complete.citationKey},`);
  expect(bib).toContain("A \\textbraceleft{}paper\\textbraceright{} 100\\% \\& more\\_\\#1\\textbackslash{} second line");
  expect(bib).toContain("\\url{https://example.com/paper}");
  expect(bib).toContain("\\url{https://example.com/a?x=%7By%7D%23z}");
  expect(bib).not.toContain("https://example.com/cut");
  expect(bib).toContain("1 source(s) omitted");
  expect(bib).toContain("First seen in the record 2024-01-02");
  expect(bib).toContain("Harness-reported access");
  expect(bib).toContain("(unverified)");
  expect(bib).toContain("Conversation task(s): \\#t\\_root.");

  const ris = risForSources([complete, partial, weird]);
  expect(ris).toContain(`ID  - ${complete.citationKey}`);
  expect(ris).toContain("UR  - https://example.com/paper");
  expect(ris).not.toContain("https://example.com/cut");
  expect(ris.endsWith("\r\n")).toBe(true);

  expect(bibtexForSources([partial])).toContain("No complete source URLs were recorded");
  expect(risForSources([partial])).toBe("");
});

test("bibliography serialization cannot be broken by braces, controls or a bad key", () => {
  const hostile = source({
    title: "Code { quality } @misc{evil, title={pwn}\u0001\u0085UR  - https://evil.example",
    citationKey: "evil}\n@misc{x",
    tools: ["read\nname"],
    reported: true,
    reportedBy: ["omp\u0085TY  - JOUR"],
  });

  expect(bibUrl("https://example.com/\u0085x")).toBe("https://example.com/%C2%85x");

  const bib = bibtexForSources([hostile], { conversationId: "t_root\n@misc{x" });
  expect(bib).toContain("\\textbraceleft{}");
  expect(bib).toContain("\\textbraceright{}");
  expect(bib.match(/^@misc\{/gm)).toHaveLength(1);
  expect(bib).toContain(`@misc{${citationKey(hostile.url)},`);
  expect(bib.replace(/\n/g, "")).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);

  const ris = risForSources([hostile]);
  expect(ris).toContain(`ID  - ${citationKey(hostile.url)}`);
  expect(ris.replace(/\r\n/g, "")).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
  expect(ris.split("\r\n").filter((line) => line.startsWith("UR  - "))).toHaveLength(1);
  expect(ris).toContain("TI  - Code { quality } @misc{evil, title={pwn} UR - https://evil.example");
});

test("the ledger aggregates a conversation and folds a truncated URL into the complete one", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task({ id: "t_root", harness: "omp" }));
  store.putTask(task({ id: "t_child", parentId: "t_root", depth: 1, planKey: "p1:1", harness: "pi", status: "done", result: "Read [The source](https://example.org/a/very/long/path/that/gets/cut-here)." }));
  store.putRun(run({ id: "r_work", taskId: "t_root", final: "Answer." }));
  store.putRun(run({ id: "r_child", taskId: "t_child", harness: "pi", final: "Answer." }));
  store.event("t_root", "r_work", { kind: "tool", id: "w1", name: "web_search", input: '{"url":"https://EXAMPLE.org/a/very/long/path/that/gets/cut…"}', phase: "start" });
  store.event("t_root", "r_work", { kind: "tool", id: "w2", name: "read", input: "https://example.org/other?x=1", phase: "start" });
  store.patchTask("t_root", { result: "As shown at https://example.org/other?x=1." });

  const view = sourcesFor("t_child");
  expect(view.rootId).toBe("t_root");
  const cut = view.sources.find((s) => s.url.includes("gets/cut-here"))!;
  expect(cut.title).toBe("The source");
  expect(cut.cited).toBe(true);
  expect(cut.consulted).toBe(true);
  expect(cut.partial).toBe(false);
  expect(cut.tools).toEqual(["web_search"]);
  expect(cut.taskIds.sort()).toEqual(["t_child", "t_root"]);

  const other = view.sources.find((s) => s.url.includes("/other"))!;
  expect(other.cited).toBe(true);
  expect(other.consulted).toBe(true);
  expect(other.tools).toEqual(["read"]);
  expect(view.toolCalls).toBe(2);
});

test("an empty ledger still reports tool activity without inventing a source", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task());
  store.event("t_root", null, { kind: "tool", id: "w1", name: "bash", input: "ls -la", phase: "start" });
  store.event("t_root", null, { kind: "tool", id: "w1", name: "bash", input: "ls -la", phase: "end", ok: true });
  // Tool ids are per task, not global; the same id in a child is a second call.
  store.putTask(task({ id: "t_child", parentId: "t_root", depth: 1, planKey: "p1:1" }));
  store.event("t_child", null, { kind: "tool", id: "w1", name: "bash", input: "pwd", phase: "start" });
  const view = sourcesFor("t_root");
  expect(view.sources).toEqual([]);
  expect(view.toolCalls).toBe(2);
});

test("bibliography follows the bundle's 500-source cap instead of exporting more", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task());
  store.putRun(run());
  for (let i = 0; i < 505; i++) store.event("t_root", "r_work", { kind: "tool", id: `w${i}`, name: "read", input: `https://example.com/p/${i}`, phase: "start" });

  const bundle = evidence("t_root");
  expect(bundle.sources).toHaveLength(500);
  expect(bundle.sourcesTruncated).toBe(true);
  const bib = evidenceBibTeX(bundle);
  expect([...bib.matchAll(/@misc\{/g)]).toHaveLength(500);
  expect(bib).toContain("Incomplete export: the source ledger hit its 500-source cap");
});

test("a task with no source URLs says so instead of inventing evidence", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task({ result: "No links here." }));
  store.putRun(run());
  const view = sourcesFor("t_root");
  expect(view.sources).toEqual([]);

  const b = evidence("t_root");
  expect(b.sources).toEqual([]);
  const md = evidenceMarkdown(b);
  expect(md).toContain("No source URLs were recorded");
  expect(md).toContain("fetch and verify nothing themselves");
});

test("harness reports stay separate, merge with observations, and keep structured URLs intact", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task({ result: "See https://example.com/paper." }));
  store.putRun(run());
  store.event("t_root", "r_work", { kind: "tool", id: "w1", name: "web_fetch", input: "https://example.com/paper", phase: "start" });
  store.event("t_root", "r_work", { kind: "source", url: "https://EXAMPLE.com/paper#x", title: "The paper", span: "Results: 42%", accessedAt: NOW - 5_000, tool: "web_fetch" });
  store.event("t_root", "r_work", { kind: "source", url: "https://example.com/paper", span: "A second passage.", accessedAt: NOW - 4_000, tool: "browser" });
  store.event("t_root", "r_work", { kind: "source", url: "https://example.org/other", span: "another quoted span", accessedAt: 1 });
  store.event("t_root", "r_work", { kind: "source", url: "https://example.com/ends-with-a-period." });
  store.event("t_root", "r_work", { kind: "source", url: "javascript:alert(1)" });
  store.event("t_root", "r_work", { kind: "source", url: "http://127.0.0.1/private" });

  const view = sourcesFor("t_root");
  expect(view.sources).toHaveLength(3);
  const paper = view.sources.find((s) => s.url === "https://example.com/paper")!;
  expect(paper).toMatchObject({
    title: "The paper",
    reported: true,
    reportedBy: ["omp"],
    cited: true,
    consulted: true,
    tools: ["web_fetch"],
  });
  expect(paper.reports).toHaveLength(2);
  expect(paper.reports[0]).toMatchObject({ accessedAt: NOW - 5_000, span: "Results: 42%", tool: "web_fetch", harness: "omp", runId: "r_work" });
  expect(paper.reports[1]).toMatchObject({ accessedAt: NOW - 4_000, span: "A second passage.", tool: "browser" });

  const other = view.sources.find((s) => s.url === "https://example.org/other")!;
  expect(other.reportedBy).toEqual(["omp"]);
  expect(other.reports).toHaveLength(1);
  expect(other.reports[0]!.accessedAt).toBeNull();
  expect(view.sources.some((s) => s.url === "https://example.com/ends-with-a-period.")).toBe(true);

  const md = evidenceMarkdown(evidence("t_root"));
  expect(md).toContain("reported fetched by omp (unverified)");
  expect(md).toContain("report: access ");
  expect(md).toContain("report: no access time");
  expect(md).toContain("> Results: 42%");
  expect(md).toContain("> A second passage.");
  expect(md).toContain("fetch and verify nothing themselves");
});

test("source reports per URL are capped", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task());
  store.putRun(run());
  for (let i = 0; i < 7; i++) {
    store.event("t_root", "r_work", { kind: "source", url: "https://example.com/paper", span: `passage ${i}`, accessedAt: NOW - i * 1000 });
  }
  const paper = sourcesFor("t_root").sources[0]!;
  expect(paper.reports).toHaveLength(5);
  expect(paper.reports.map((r) => r.span)).toEqual(["passage 0", "passage 1", "passage 2", "passage 3", "passage 4"]);
});

test("the bundle reads verdict, checks, reviewer independence and files from the record", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task({
    result: "The answer cites [A paper](https://example.com/paper).",
    contract: { acceptance: [{ id: "review", kind: "judge", rubric: "check it" }], constraints: [], artifacts: ["notes.md", "data.csv"] },
  }));
  store.putRun(run({ id: "r_work", final: "The answer." }));
  store.putRun(run({ id: "r_verify", harness: "codex", purpose: "verify", templateRole: "verify", outcome: "pass", startedAt: NOW - 900, endedAt: NOW - 800 }));
  store.event("t_root", "r_work", { kind: "verdict", decision: "pass", reason: "meets the goal", source: "file" });
  store.addCheck({ taskId: "t_root", runId: "r_work", checkId: "review", kind: "judge", ok: true, detail: "codex: solid, source matches", attempt: 1 });

  const b = evidence("t_root");
  expect(b.format).toBe("vicbot.evidence/1.2");
  expect(b.conversation.id).toBe("t_root");
  expect(b.verdict).toMatchObject({ decision: "pass", reason: "meets the goal", source: "file", runId: "r_work", purpose: "work" });
  expect(b.review.recorded).toBe(true);
  expect(b.review.independent).toBe(true);
  expect(b.review.note).toContain("codex");
  expect(b.checks[0]).toMatchObject({ checkId: "review", reviewerHarness: "codex", reviewerRunId: "r_verify", independent: true });
  expect(b.files).toEqual({ declared: ["notes.md", "data.csv"], changed: null });
  expect(b.sources[0]).toMatchObject({ url: "https://example.com/paper", title: "A paper", cited: true, consulted: false });

  const md = evidenceMarkdown(b);
  expect(md).toContain("## Sources (1)");
  expect(md).toContain("<https://example.com/paper>");
  expect(md).toContain(citationKey("https://example.com/paper"));
  expect(md).toContain("reviewer codex (independent)");
  expect(md).toContain("Changed files: not recorded");
});

test("a contract without a judge check is reported as unreviewed, not as passed verification", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task({ status: "done", result: "done" }));
  store.putRun(run());
  const b = evidence("t_root");
  expect(b.verdict).toBeNull();
  expect(b.review.recorded).toBe(false);
  expect(b.review.independent).toBeNull();
  expect(b.review.note).toContain("No judge check");
});

test("the evidence routes answer JSON and Markdown, and 404 an unknown task", async () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(task({ id: "t_root", result: "Answer with [a source](https://example.com/x)." }));
  store.putRun(run());
  const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const sources = routes()["/v1/tasks/:id/sources"] as unknown as (req: Request, server: never) => Promise<Response>;
  const ev = routes()["/v1/tasks/:id/evidence"] as unknown as (req: Request, server: never) => Promise<Response>;
  const req = (path: string, id: string) =>
    Object.assign(new Request(`http://127.0.0.1:7420${path}`, { headers: { host: "127.0.0.1:7420" } }), { params: { id } });

  const s = await sources(req("/v1/tasks/t_root/sources", "t_root"), server);
  expect(s.status).toBe(200);
  expect(await s.json()).toMatchObject({
    rootId: "t_root",
    sources: [{ url: "https://example.com/x", cited: true, citationKey: citationKey("https://example.com/x") }],
  });

  const j = await ev(req("/v1/tasks/t_root/evidence", "t_root"), server);
  expect(j.headers.get("content-type")).toContain("application/json");
  expect(await j.json()).toMatchObject({ format: "vicbot.evidence/1.2", requested: "t_root" });

  const m = await ev(req("/v1/tasks/t_root/evidence?format=md", "t_root"), server);
  expect(m.status).toBe(200);
  expect(m.headers.get("content-type")).toContain("text/markdown");
  expect(m.headers.get("content-disposition")).toContain("vicbot-evidence-t_root.md");
  expect(await m.text()).toContain("fetch and verify nothing themselves");

  const html = await ev(req("/v1/tasks/t_root/evidence?format=html", "t_root"), server);
  expect(html.status).toBe(200);
  expect(html.headers.get("content-type")).toContain("text/html");
  expect(html.headers.get("content-disposition")).toContain("vicbot-evidence-t_root.html");
  expect(html.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(html.headers.get("x-content-type-options")).toBe("nosniff");
  const copy = await html.text();
  expect(copy).toContain("<!doctype html>");
  expect(copy).toContain("VicBot evidence reading copy");
  expect(copy).toContain("https://example.com/x");

  const bib = await ev(req("/v1/tasks/t_root/evidence?format=bibtex", "t_root"), server);
  expect(bib.status).toBe(200);
  expect(bib.headers.get("content-type")).toContain("application/x-bibtex");
  expect(bib.headers.get("content-disposition")).toContain("vicbot-evidence-t_root.bib");
  expect(await bib.text()).toContain(`@misc{${citationKey("https://example.com/x")}`);

  const ris = await ev(req("/v1/tasks/t_root/evidence?format=ris", "t_root"), server);
  expect(ris.status).toBe(200);
  expect(ris.headers.get("content-type")).toContain("application/x-research-info-systems");
  expect(ris.headers.get("content-disposition")).toContain("vicbot-evidence-t_root.ris");

  const bad = await ev(req("/v1/tasks/t_root/evidence?format=xml", "t_root"), server);
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ error: "format must be json, md, html, bibtex or ris" });

  for (const h of [sources, ev]) {
    const missing = await h(req("/v1/tasks/nope/sources", "nope"), server);
    expect(missing.status).toBe(404);
  }
});

test("a support check is attributed to its verify run in the bundle", () => {
  const store = useStore(new Store(":memory:"));
  store.putTask(
    task({
      result: "The policy took effect in 2024 ([Official record](https://example.com/policy)).",
      contract: { acceptance: [{ id: "support", kind: "support", minSupport: 0.6, maxClaims: 6, maxPages: 8 }], constraints: [], artifacts: [] },
    }),
  );
  store.putRun(run({ id: "r_support", harness: "codex", purpose: "verify", templateRole: "verify", outcome: "support-pass", verdict: null, verdictSource: null, startedAt: NOW - 900, endedAt: NOW - 800 }));
  store.addCheck({ taskId: "t_root", runId: null, checkId: "support", kind: "support", ok: true, detail: "1/1 selected claim(s) supported (100%); Model-judged support, not proof; reviewed by codex", attempt: 1 });

  const b = evidence("t_root");
  expect(b.review).toMatchObject({ recorded: true, independent: true });
  expect(b.review.note).toContain("codex");
  expect(b.checks[0]).toMatchObject({ checkId: "support", kind: "support", reviewerHarness: "codex", reviewerRunId: "r_support", independent: true });
  const md = evidenceMarkdown(b);
  expect(md).toContain("reviewer codex (independent)");
  expect(md).toContain("(support");
  expect(md).toContain("Model-judged support, not proof");
});

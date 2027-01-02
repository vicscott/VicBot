import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessPolicy } from "../src/harness/types";
import type { Task } from "../src/types";

const home = mkdtempSync(join(tmpdir(), "vicbot-source-tools-"));
const ORIGINAL = {
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
  VICBOT_OWNER: process.env.VICBOT_OWNER,
};
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = join(home, "memory");
delete process.env.VICBOT_OWNER;

const { Store, db, useStore } = await import("../src/store");
const { ensureMemory } = await import("../src/wake/memory");
const { endAttemptById, openAttempt } = await import("../src/engine/attempt");
const { memoryGateway } = await import("../src/knowledge/gateway");
const { saveSource, updateArticleSource, updateSource } = await import("../src/library");
const { storeArticleContent } = await import("../src/article-store");
const { hostSay } = await import("../src/engine/host");
const { AGENT_TOOLS } = await import("../src/knowledge/agent-tools");
const { piToolNames, wireSpec } = await import("../src/harness/pi-protocol");
const { touchKnowledgeEpoch } = await import("../src/knowledge/graph");

afterAll(() => {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  touchKnowledgeEpoch("source tool test setup");
});

function task(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "t_alpha",
    title: "Alpha source work",
    goal: "Check the Alpha sources",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    rootId: "t_alpha",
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
    meta: { project: "Alpha", projectLabel: "Alpha" },
    budget: { toolCalls: 20, minutes: 10, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

const policy = (maxToolCalls = 20): HarnessPolicy => ({
  trust: "read", sandbox: "read-only", tools: "read", approvals: "never", thinking: "low",
  network: false, web: false, maxToolCalls, maxMinutes: 10, maxCost: 1,
});

function parse(value: string): Record<string, any> {
  return JSON.parse(value) as Record<string, any>;
}

function bridge(t: Task, attemptId: string, recipient: "pi" | "stdio" = "pi", p = policy()) {
  const made = memoryGateway(t, attemptId, p, () => false, { recipient, harnessId: recipient === "pi" ? "pi" : "codex" });
  if (!made) throw new Error("bridge not available");
  return made;
}

function wechatSource(t: Task) {
  const url = "https://mp.weixin.qq.com/s/source-tools-demo?sign=secret-signature&token=secret-token";
  const saved = saveSource({
    url,
    articleUrl: "https://mp.weixin.qq.com/s/source-tools-demo",
    title: "公众号：Alpha 的泛基因组研究",
    note: "PRIVATE-NOTE-ALPHA",
    taskId: t.id,
    doi: "10.1234/alpha.2024",
    authors: ["A. Author"],
    year: 2024,
    venue: "Journal of Alpha",
    articleMetadata: {
      title: "公众号：Alpha 的泛基因组研究",
      accountName: "Alpha 公众号",
      accountAlias: null,
      author: "作者",
      description: "公众号描述：泛基因组和结构变异。",
      publishedAt: "2024-01-01",
      coverImage: "https://example.org/cover?sign=secret-cover",
      articleType: "post",
      copyright: false,
      source: "page",
      affiliations: [],
    },
    articlePaper: {
      doi: "10.1234/alpha.2024",
      pmid: "12345678",
      arxiv: null,
      title: "Alpha pangenome paper",
      authors: ["A. Author"],
      year: 2024,
      venue: "Journal of Alpha",
      type: "article",
      url: "https://doi.org/10.1234/alpha.2024?token=secret-doi",
      volume: null,
      issue: null,
      pages: null,
      firstAuthor: "A. Author",
      correspondingAuthors: [],
      affiliations: [],
      firstAffiliation: null,
    },
    articleEvidence: [
      { id: "wechat-e1", section: "wechat:body", text: "公众号正文摘录：Alpha 的泛基因组研究介绍了结构变异。", sourceUrl: url },
      { id: "paper-p1", section: "paper:Results", text: "The paper reports a pangenome with structural variants in 153 samples.", sourceUrl: "https://doi.org/10.1234/alpha.2024?sign=secret-evidence" },
    ],
  }).item;
  const artifacts = storeArticleContent(saved.id, "公众号正文第一段。\n\n公众号正文第二段：泛基因组结构变异。".repeat(40), "", saved.url);
  return updateArticleSource(saved.id, { articleContentPath: artifacts.textPath });
}

function paperSource(t: Task) {
  const saved = saveSource({
    url: "https://example.org/alpha-paper?sign=secret-paper",
    title: "Alpha paper landing page",
    note: "PRIVATE-NOTE-PAPER",
    taskId: t.id,
    doi: "10.1234/paper.only",
    articlePaper: {
      doi: "10.1234/paper.only",
      pmid: null,
      arxiv: null,
      title: "Alpha pangenome paper",
      authors: ["A. Author"],
      year: 2024,
      venue: "Journal of Alpha",
      type: "article",
      url: "https://example.org/alpha-paper?token=secret-paper",
      volume: null,
      issue: null,
      pages: null,
      firstAuthor: "A. Author",
      correspondingAuthors: [],
      affiliations: [],
      firstAffiliation: null,
    },
    articleEvidence: [
      { id: "p1", section: "Results", text: "A pangenome uncovered structural variants in 153 samples.", sourceUrl: "https://example.org/alpha-paper?sign=secret-paper" },
    ],
  }).item;
  const artifacts = storeArticleContent(saved.id, "Paper page text: abstract and full text excerpt about a pangenome.", "", saved.url);
  return updateArticleSource(saved.id, { articleContentPath: artifacts.textPath });
}

function attachAbstract(t: Task, source: { id: string; doi?: string | null }) {
  const preview = hostSay("公众号速览", t.id, "say", source.id);
  const abstractUrl = "https://pubmed.ncbi.nlm.nih.gov/12345678/";
  const abstract = hostSay(`论文原文摘要 · PubMed\nAlpha pangenome paper\n\nA pangenome uncovered structural variants in 153 samples.\n\n${abstractUrl}`, t.id, "say", source.id);
  const current = db().task(t.id)!;
  db().patchTask(t.id, {
    meta: {
      ...current.meta,
      articleSourceId: source.id,
      readingDoi: source.doi ?? "",
      previewRequestId: "req",
      previewRowId: String(preview.id),
      readingAbstractRequest: "req",
      readingAbstractRow: String(abstract.id),
      readingAbstractUrl: abstractUrl,
    },
  });
}

test("the seven source tools are registered and travel through the host tool protocol", () => {
  const sourceTools = AGENT_TOOLS.filter((tool) => tool.group === "source").map((tool) => tool.name);
  expect(sourceTools).toEqual([
    "source_search", "source_get", "source_metadata", "source_read",
    "source_evidence", "source_history", "source_availability",
  ]);
  const run = {
    runId: "r", cwd: "/tmp", system: null, prompt: "q", policy: policy(),
    resume: null, sessionDir: "/tmp/s",
  };
  const wire = wireSpec(run, sourceTools);
  expect(wire).toMatchObject({ knowledge: true, tools: sourceTools });
  expect(piToolNames("knowledge", wire.tools!)).toEqual(sourceTools);
  expect(piToolNames("read", ["source_search"])).toEqual(["read", "ls", "grep", "find", "source_search"]);
  for (const name of sourceTools) {
    const spec = AGENT_TOOLS.find((tool) => tool.name === name)!;
    expect(spec.roles).toEqual(["host", "researcher", "coder"]);
    expect(spec.disclosure).toBe("project");
  }
  const read = AGENT_TOOLS.find((tool) => tool.name === "source_read")!;
  expect(read.params.find((param) => param.name === "part")?.enum).toEqual(["auto", "wechat", "paper"]);
  expect(read.params.find((param) => param.name === "maxChars")?.max).toBe(16_000);
});

test("source search finds saved DOI and text, and get/read keep WeChat and paper parts distinct", () => {
  const t = task();
  db().putTask(t);
  const wechat = wechatSource(t);
  const paper = paperSource(t);
  attachAbstract(t, paper);
  const current = db().task(t.id)!;
  const attempt = openAttempt(current);
  const tools = bridge(current, attempt.attemptId);
  expect(tools.names).toContain("source_search");
  expect(tools.names).toContain("source_read");

  const byDoi = parse(tools.call("source_search", { query: "10.1234/paper.only" }));
  expect(byDoi.result.sources).toHaveLength(1);
  expect(byDoi.result.sources[0]).toMatchObject({ id: paper.id, kind: "paper", doi: "10.1234/paper.only" });

  const byText = parse(tools.call("source_search", { query: "pangenome" }));
  expect(byText.result.sources.some((source: any) => source.id === wechat.id)).toBe(true);
  expect(byText.result.sources.some((source: any) => source.id === paper.id)).toBe(true);

  const get = parse(tools.call("source_get", { id: paper.id }));
  expect(get.result.doi).toBe("10.1234/paper.only");
  expect(get.result.identities).toContainEqual({ kind: "doi", value: "10.1234/paper.only", verified: true });
  expect(get.result.abstract).toContain("pangenome");
  expect(get.result.note).toBe("PRIVATE-NOTE-PAPER");
  expect(get.result.kind).toBe("paper");
  expect(get.result.fullText).toMatchObject({ stored: true, parts: { wechat: false, paper: true, web: false }, abstract: true });

  const metadata = parse(tools.call("source_metadata", { id: paper.id }));
  expect(metadata.result.doi).toBe("10.1234/paper.only");
  expect(metadata.result.abstract).toBeUndefined();
  expect(metadata.result.note).toBeUndefined();
  expect(metadata.result.abstractAvailable).toBe(true);

  const paperRead = parse(tools.call("source_read", { id: paper.id, part: "auto", maxChars: 500 }));
  expect(paperRead.result.kind).toBe("paper");
  expect(paperRead.result.parts).toHaveLength(1);
  expect(paperRead.result.parts[0]).toMatchObject({ part: "paper", basis: "saved-page-text" });
  expect(paperRead.result.parts[0].text.length).toBeLessThanOrEqual(500);

  const mixed = parse(tools.call("source_read", { id: wechat.id, part: "auto", maxChars: 600 }));
  expect(mixed.result.kind).toBe("wechat-paper");
  expect(mixed.result.parts.map((part: any) => part.part)).toEqual(["wechat", "paper"]);
  expect(mixed.result.parts.find((part: any) => part.part === "wechat")?.basis).toBe("saved-article-text");
  expect(mixed.result.parts.find((part: any) => part.part === "paper")?.basis).toBe("evidence-excerpts");
  expect(mixed.result.usedChars).toBeLessThanOrEqual(600);

  const onlyPaper = parse(tools.call("source_read", { id: paper.id, part: "wechat" }));
  expect(onlyPaper.result.parts).toEqual([]);
  expect(onlyPaper.result.omitted).toEqual(["wechat"]);

  const evidence = parse(tools.call("source_evidence", { id: wechat.id, limit: 2 }));
  expect(evidence.result.evidence.map((item: any) => item.kind).sort()).toEqual(["paper", "wechat"]);
  expect(evidence.result.evidence.every((item: any) => item.sourceUrl === null || !item.sourceUrl.includes("?"))).toBe(true);

  const availability = parse(tools.call("source_availability", { id: wechat.id }));
  expect(availability.result.wechat).toMatchObject({ content: true });
  expect(availability.result.paper).toMatchObject({ pageText: false, evidence: 1 });
  expect(availability.result.evidence).toMatchObject({ total: 2, wechat: 1, paper: 1 });

  const history = parse(tools.call("source_history", { id: wechat.id }));
  expect(history.result.events.some((event: any) => event.action === "saved")).toBe(true);
  expect(history.result.version).toBe(String(db().savedSource(wechat.id)!.updatedAt));
});

test("a private note is neither searched nor sent to an external recipient, and signed URLs and local paths never leave", () => {
  const t = task();
  db().putTask(t);
  const source = wechatSource(t);
  const current = db().task(t.id)!;
  const attempt = openAttempt(current);

  const piTools = bridge(current, attempt.attemptId, "pi");
  const piGet = parse(piTools.call("source_get", { id: source.id }));
  expect(piGet.result.note).toBe("PRIVATE-NOTE-ALPHA");

  const privateSearch = parse(piTools.call("source_search", { query: "PRIVATE-NOTE-ALPHA" }));
  expect(privateSearch.result.sources).toEqual([]);

  const externalAttempt = openAttempt(current);
  const external = bridge(current, externalAttempt.attemptId, "stdio");
  expect(external.names).toContain("source_get");
  const externalGet = parse(external.call("source_get", { id: source.id }));
  expect(externalGet.result.note).toBeUndefined();
  expect(externalGet.result.noteWithheld).toBe(true);
  const externalHistory = parse(external.call("source_history", { id: source.id }));
  expect(externalHistory.result.memory).toBeUndefined();
  expect(externalHistory.result.memoryWithheld).toBe(true);
  expect(externalHistory.result.events.every((event: any) => !event.action.startsWith("memory:"))).toBe(true);

  const externalRead = parse(external.call("source_read", { id: source.id, maxChars: 600 }));
  for (const result of [externalGet, externalHistory, externalRead]) {
    const text = JSON.stringify(result);
    expect(text).not.toContain("PRIVATE-NOTE-ALPHA");
    expect(text).not.toContain("secret-signature");
    expect(text).not.toContain("secret-token");
    expect(text).not.toContain("secret-evidence");
    expect(text).not.toContain("secret-paper");
    expect(text).not.toContain("secret-cover");
    expect(text).not.toContain(home);
    expect(text).not.toContain("articleContentPath");
  }
});

test("a stdio Agent Host receives the source tool names and its source_search request reaches the gateway", async () => {
  const t = task();
  db().putTask(t);
  wechatSource(t);
  const attempt = openAttempt(db().task(t.id)!);
  const tools = bridge(db().task(t.id)!, attempt.attemptId, "stdio");
  const fixture = join(home, "stdio-source.ts");
  writeFileSync(fixture, `import { createInterface } from "node:readline";
const write = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const m = JSON.parse(line);
  if (m.t === "hello") write({ t: "ready", session: "stdio-source-1" });
  if (m.t === "turn") {
    write({ t: "text", d: "tools:" + m.tools.join(",") });
    write({ t:'tool_request',id:'s1',name:'codemode',input:{code:'return await tools.source_search({query:"pangenome"})'} });
  }
  if (m.t === "tool_result") {
    write({ t: "text", d: "result:" + (m.ok ? m.result : m.error) });
    write({ t: "done", text: "" });
  }
}
`);
  const { create: createStdio } = await import("../src/harness/stdio");
  const { parseManifest } = await import("../src/harness/manifest");
  const manifest = parseManifest({
    id: "stdio-source",
    name: "stdio source fixture",
    protocol: "1.4",
    entry: { kind: "stdio", cmd: [process.execPath, "run", fixture] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
  const run = createStdio(manifest).spawn({
    runId: "r_stdio_source",
    cwd: home,
    system: null,
    prompt: "ask",
    policy: policy(),
    resume: null,
    sessionDir: join(home, "stdio-source-session"),
    hostTools: tools,
  });
  const texts: string[] = [];
  for await (const event of run.events) if (event.kind === "text") texts.push(event.text);
  expect(texts[0]).toBe('tools:codemode');
  const result = texts.find((text) => text.startsWith("result:")) ?? "";
  expect(result).toContain('"tool":"source_search"');
  expect(result).toContain('"ok":true');
});

test("an unauthorized source is indistinguishable from a missing one, and budget, revocation and epoch still apply", () => {
  const alpha = task();
  db().putTask(alpha);
  const alphaSource = wechatSource(alpha);
  const beta = task({ id: "t_beta", rootId: "t_beta", title: "Beta source work", goal: "Beta", meta: { project: "Beta", projectLabel: "Beta" } });
  db().putTask(beta);
  const betaSource = saveSource({ url: "https://example.org/beta-paper", title: "Beta source", taskId: beta.id, doi: "10.1234/beta" }).item;

  const attempt = openAttempt(db().task(alpha.id)!);
  const tools = bridge(db().task(alpha.id)!, attempt.attemptId);
  const search = parse(tools.call("source_search", { query: "Beta" }));
  expect(search.result.sources).toEqual([]);
  expect(() => tools.call("source_get", { id: betaSource.id })).toThrow(/no such saved source/);

  const tightAttempt = openAttempt(db().task(alpha.id)!);
  const tight = bridge(db().task(alpha.id)!, tightAttempt.attemptId, "pi", policy(1));
  tight.call("source_search", { query: "Alpha" });
  expect(() => tight.call("source_search", { query: "Alpha" })).toThrow(/tool calls/);

  const revokedAttempt = openAttempt(db().task(alpha.id)!);
  const revoked = bridge(db().task(alpha.id)!, revokedAttempt.attemptId);
  endAttemptById(revokedAttempt.attemptId, "revoked", "test revocation");
  expect(() => revoked.call("source_get", { id: alphaSource.id })).toThrow(/revoked/);

  const versionedAttempt = openAttempt(db().task(alpha.id)!);
  const versioned = bridge(db().task(alpha.id)!, versionedAttempt.attemptId);
  expect(parse(versioned.call("source_get", { id: alphaSource.id })).ok).toBe(true);
  updateSource(alphaSource.id, { title: "Alpha source updated" });
  expect(() => versioned.call("source_get", { id: alphaSource.id })).toThrow(/memory changed/);
});

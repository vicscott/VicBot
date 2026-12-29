import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { retrievedReads } from "../src/governance/read-ledger";
import { projectPassages } from "../src/knowledge/project-passages";
import { saveSource } from "../src/library";
import { personalScope } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import type { ArticleEvidence, SavedSource, Task } from "../src/types";

/**
 * Real, disposable rows: two project conversations, a host grant that also holds personal memory,
 * saved papers reached through a root, a save-time task and an old article-message binding, plus the
 * sources that must stay out (another project, the global Library, disabled recall, WeChat-only text
 * and an ambiguous root/task pair). No network and no live store are used.
 */

const WECHAT = "https://mp.weixin.qq.com/s/project-passages";
const ALPHA_PAPER = "https://example.org/alpha-paper";
const ALPHA_TEXT = "Alpha reported a 42-sample cohort with 7% attrition.";
const LONG_TEXT = "Alpha methods used a calibrated protocol and a second reading session. ".repeat(24);

let home = "";
let savedHome: string | undefined;
let savedMemory: string | undefined;

beforeEach(() => {
  savedHome = process.env.VICBOT_HOME;
  savedMemory = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-project-passages-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
});

afterEach(() => {
  useStore(new Store(":memory:"));
  rmSync(home, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = savedHome;
  if (savedMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = savedMemory;
});

function task(project: string | null, title: string, role: Task["role"] = "explore"): Task {
  return createTask({
    title,
    goal: title,
    route: "explore",
    effort: "quick",
    role,
    ...(project ? { meta: { project } } : {}),
  });
}

function paper(doi: string, title: string, url: string) {
  return {
    doi,
    pmid: null,
    arxiv: null,
    title,
    authors: ["Ada Lovelace"],
    year: 2026,
    venue: "Journal of Tests",
    type: "article",
    url,
    volume: null,
    issue: null,
    pages: null,
    firstAuthor: "Ada Lovelace",
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  };
}

function evidence(id: string, section: string, text: string, sourceUrl: string): ArticleEvidence {
  return { id, section, text, sourceUrl };
}

function savedPaper(input: {
  url: string;
  title: string;
  doi: string;
  taskId?: string;
  articleEvidence: ArticleEvidence[];
  articleMemory?: SavedSource["articleMemory"];
}): SavedSource {
  return saveSource({
    url: input.url,
    title: `${input.title} landing page`,
    doi: input.doi,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.articleMemory ? { articleMemory: input.articleMemory } : {}),
    articlePaper: paper(input.doi, input.title, input.url),
    articleEvidence: input.articleEvidence,
  }).item;
}

interface World {
  alpha: Task;
  beta: Task;
  host: Task;
  alphaGrant: ReturnType<typeof grantForTask>;
  betaGrant: ReturnType<typeof grantForTask>;
  hostGrant: ReturnType<typeof grantForTask>;
  alphaPaper: SavedSource;
  alphaPlain: SavedSource;
  alphaRootOnly: SavedSource;
  alphaBound: SavedSource;
  betaPaper: SavedSource;
  globalPaper: SavedSource;
  disabledPaper: SavedSource;
  wechatOnly: SavedSource;
  conflict: SavedSource;
}

function world(): World {
  const alpha = task("alpha", "Alpha project");
  const beta = task("beta", "Beta project");
  const host = task("alpha", "Alpha host", "chat");

  const alphaPaper = savedPaper({
    url: ALPHA_PAPER,
    title: "Alpha paper",
    doi: "10.1234/alpha.paper",
    taskId: alpha.id,
    articleEvidence: [
      evidence("p1", "paper:Results", ALPHA_TEXT, ALPHA_PAPER),
      evidence("p2", "paper:Methods", LONG_TEXT, ALPHA_PAPER),
      evidence("wechat-e1", "wechat:body", "公众号正文不应当作论文证据。", WECHAT),
    ],
  });
  const alphaPlain = savedPaper({
    url: "https://example.org/alpha-plain",
    title: "Alpha plain",
    doi: "10.1234/alpha.plain",
    taskId: alpha.id,
    articleEvidence: [evidence("p3", "Results", "Plain Results text from a saved paper.", "https://example.org/alpha-plain")],
  });
  const rootOnlySaved = savedPaper({
    url: "https://example.org/alpha-root",
    title: "Alpha root only",
    doi: "10.1234/alpha.root",
    taskId: alpha.id,
    articleEvidence: [evidence("p4", "paper:Results", "Root-linked result.", "https://example.org/alpha-root")],
  });
  const alphaRootOnly = db().putSavedSource({ ...rootOnlySaved, taskId: null });

  const boundSaved = savedPaper({
    url: "https://example.org/alpha-bound",
    title: "Alpha bound",
    doi: "10.1234/alpha.bound",
    articleEvidence: [evidence("p5", "paper:Results", "Task-linked result.", "https://example.org/alpha-bound")],
  });
  const alphaBound = db().putSavedSource({ ...boundSaved, rootId: null, taskId: alpha.id });
  hostSay("A saved paper imported before roots were recorded.", alpha.id, "say", alphaBound.id);

  const betaPaper = savedPaper({
    url: "https://example.org/beta-paper",
    title: "Beta paper",
    doi: "10.1234/beta.paper",
    taskId: beta.id,
    articleEvidence: [evidence("b1", "paper:Results", "Beta-only result.", "https://example.org/beta-paper")],
  });
  const globalPaper = savedPaper({
    url: "https://example.org/global-paper",
    title: "Global paper",
    doi: "10.1234/global.paper",
    articleEvidence: [evidence("g1", "paper:Results", "Personal Library result.", "https://example.org/global-paper")],
  });
  const disabledPaper = savedPaper({
    url: "https://example.org/disabled-paper",
    title: "Disabled paper",
    doi: "10.1234/disabled.paper",
    taskId: alpha.id,
    articleEvidence: [evidence("d1", "paper:Results", "Recall is disabled for this paper.", "https://example.org/disabled-paper")],
    articleMemory: { status: "disabled", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null },
  });
  const wechatOnly = saveSource({
    url: WECHAT,
    title: "WeChat discussion",
    taskId: alpha.id,
    articleEvidence: [evidence("wechat-e1", "wechat:body", "公众号讨论了 Alpha 论文。", WECHAT)],
  }).item;
  const conflictSaved = savedPaper({
    url: "https://example.org/alpha-conflict",
    title: "Alpha conflict",
    doi: "10.1234/alpha.conflict",
    taskId: alpha.id,
    articleEvidence: [evidence("c1", "paper:Results", "Ambiguous project link.", "https://example.org/alpha-conflict")],
  });
  const conflict = db().putSavedSource({ ...conflictSaved, taskId: beta.id });

  return {
    alpha,
    beta,
    host,
    alphaGrant: grantForTask(alpha),
    betaGrant: grantForTask(beta),
    hostGrant: grantForTask(host),
    alphaPaper,
    alphaPlain,
    alphaRootOnly,
    alphaBound,
    betaPaper,
    globalPaper,
    disabledPaper,
    wechatOnly,
    conflict,
  };
}

test("only authorized paper excerpts from the exact project are returned", () => {
  const w = world();
  const passages = projectPassages(w.alphaGrant, "proj:alpha");
  const ids = passages.map((entry) => entry.id);

  expect(passages.length).toBeGreaterThan(5);
  expect(new Set(ids).size).toBe(passages.length);
  expect(ids).toContain(`source:${w.alphaPaper.id}:p1`);
  expect(ids).toContain(`source:${w.alphaPaper.id}:p2`);
  expect(ids).toContain(`source:${w.alphaPlain.id}:p3`);
  expect(ids).toContain(`source:${w.alphaRootOnly.id}:p4`);
  expect(ids).toContain(`source:${w.alphaBound.id}:p5`);

  const first = passages.find((entry) => entry.id === `source:${w.alphaPaper.id}:p1`)!;
  expect(first.text).toBe(ALPHA_TEXT);
  expect(first.hit).toMatchObject({
    id: `source:${w.alphaPaper.id}`,
    kind: "source",
    title: "Alpha paper",
    snippet: ALPHA_TEXT,
    scope: "proj:alpha",
  });
  expect(first.hit.ref).toContain(w.alphaPaper.id);
  expect(first.hit.ref).toContain("paper:Results");
  expect(first.hit.ref).toContain("p1");
  expect(first.hit.evidence).toMatchObject({ layer: "source", record: "source", origin: "external", version: w.alphaPaper.updatedAt });
  expect(first.hit.evidence?.layer).toBe("source");
  expect(first.hit.evidence && "version" in first.hit.evidence ? first.hit.evidence.version : undefined).toBe(db().savedSource(w.alphaPaper.id)!.updatedAt);
  expect(retrievedReads(passages.map((entry) => entry.hit))).toContainEqual({
    kind: "source",
    id: w.alphaPaper.id,
    version: String(w.alphaPaper.updatedAt),
  });

  const long = passages.find((entry) => entry.id === `source:${w.alphaPaper.id}:p2`)!;
  expect(long.text.length).toBe(600);
  expect(long.hit.snippet).toBe(long.text);
  expect(LONG_TEXT.startsWith(long.text)).toBe(true);
  const chunks = passages.filter(p => p.id.startsWith(long.id));
  expect(chunks.length).toBeGreaterThan(1);
  const stored = db().savedSource(w.alphaPaper.id)!.articleEvidence!.find(item=>item.id==='p2')!.text;
  expect(chunks.map((p,i)=>p.text.slice(i ? 48 : 0)).join('')).toBe(stored);
  for (const chunk of chunks) {
    const offsets = /:chars=(\d+)-(\d+)$/.exec(chunk.hit.ref)!;
    expect(stored.slice(Number(offsets[1]),Number(offsets[2]))).toBe(chunk.hit.snippet);
  }

  expect(passages.some((entry) => entry.hit.id === `source:${w.betaPaper.id}`)).toBe(false);
  expect(passages.some((entry) => entry.hit.id === `source:${w.globalPaper.id}`)).toBe(false);
  expect(passages.some((entry) => entry.hit.id === `source:${w.disabledPaper.id}`)).toBe(false);
  expect(passages.some((entry) => entry.hit.id === `source:${w.wechatOnly.id}`)).toBe(false);
  expect(passages.some((entry) => entry.hit.id === `source:${w.conflict.id}`)).toBe(false);
  expect(passages.some((entry) => entry.id === `source:${w.alphaPaper.id}:wechat-e1`)).toBe(false);
});

test("an exact project scope held by the grant is required, and read access is rechecked", () => {
  const w = world();

  expect(projectPassages(w.betaGrant, "proj:alpha")).toEqual([]);
  expect(projectPassages(w.betaGrant, "proj:beta").map((entry) => entry.hit.id)).toEqual([`source:${w.betaPaper.id}`]);
  expect(projectPassages(w.alphaGrant, personalScope(w.alphaGrant.userId))).toEqual([]);
  expect(projectPassages(w.alphaGrant, "proj:")).toEqual([]);
  expect(projectPassages(w.alphaGrant, "alpha")).toEqual([]);
  expect(projectPassages({ ...w.alphaGrant, caps: { ...w.alphaGrant.caps, read: false } }, "proj:alpha")).toEqual([]);
});

test("global, disabled-recall, WeChat-only and ambiguous sources stay out even for a host grant", () => {
  const w = world();
  const passages = projectPassages(w.hostGrant, "proj:alpha");
  const sources = new Set(passages.map((entry) => entry.hit.id));

  expect(w.hostGrant.scopes).toContain(personalScope(w.hostGrant.userId));
  expect(sources.has(`source:${w.alphaPaper.id}`)).toBe(true);
  expect(sources.has(`source:${w.globalPaper.id}`)).toBe(false);
  expect(sources.has(`source:${w.disabledPaper.id}`)).toBe(false);
  expect(sources.has(`source:${w.wechatOnly.id}`)).toBe(false);
  expect(sources.has(`source:${w.conflict.id}`)).toBe(false);
  expect(sources.has(`source:${w.betaPaper.id}`)).toBe(false);
  expect(passages.every((entry) => entry.hit.scope === "proj:alpha")).toBe(true);
});

test("entry ids and the evidence shape are stable across repeated reads", () => {
  const w = world();
  const first = projectPassages(w.alphaGrant, "proj:alpha");
  const second = projectPassages(w.alphaGrant, "proj:alpha");

  expect(second.map((entry) => entry.id)).toEqual(first.map((entry) => entry.id));
  expect(second.map((entry) => entry.hit)).toEqual(first.map((entry) => entry.hit));
});

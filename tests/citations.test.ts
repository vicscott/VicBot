import { beforeEach, expect, test } from "bun:test";
import { citationsFor, claimsForAnswer } from "../src/citations";
import { validateContract } from "../src/engine/contract";
import { editContract } from "../src/engine/tasks";
import { runDeterministic } from "../src/engine/verify";
import { evidence, evidenceMarkdown } from "../src/evidence";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import type { Run, Task } from "../src/types";

const NOW = Date.now();

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t_root",
    title: "Research question",
    goal: "What is known?",
    contract: { acceptance: [], constraints: [], artifacts: [] },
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
    used: { toolCalls: 0, minutes: 0, cost: 0 },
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
    toolCalls: 1,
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

test("claims carry only citations attached to the same sentence", () => {
  const answer = [
    "**Conclusion:** The treatment works ([NEJM](https://Example.com/trial#results)).",
    "",
    "The trial found a 20% reduction in symptoms ([NEJM](https://example.com/trial)).",
    "The effect was consistent across age groups (https://example.com/cohort).",
    "Insurance coverage varies by country.",
  ].join("\n");
  const found = claimsForAnswer(answer, "t_root");
  expect(found.claims).toHaveLength(4);
  expect(found.claims[0]!.text).toBe("The treatment works ([NEJM](https://Example.com/trial#results)).");
  expect(found.claims[0]).toMatchObject({ cited: true, via: "link", sources: ["https://example.com/trial"] });
  expect(found.claims[2]).toMatchObject({ cited: true, via: "url", sources: ["https://example.com/cohort"] });
  expect(found.claims[3]).toMatchObject({ cited: false, via: null, reason: "no citation in the sentence" });
  expect(found.claims.filter((c) => c.cited)).toHaveLength(3);
});

test("numeric markers count only when the answer defines them", () => {
  const answer = [
    "The policy took effect in 2024 [1].",
    "A second source disagrees [2].",
    "A claim with a missing marker [7] stays unresolved.",
    "",
    "## Sources",
    "",
    "[1] Official record — https://example.com/policy",
    "[2] Review — https://example.com/review",
  ].join("\n");
  const found = claimsForAnswer(answer);
  expect(found.claims).toHaveLength(3);
  expect(found.claims[0]).toMatchObject({ cited: true, via: "marker", sources: ["https://example.com/policy"] });
  expect(found.claims[0]!.markers).toEqual([{ marker: "1", url: "https://example.com/policy" }]);
  expect(found.claims[2]).toMatchObject({ cited: false });
  expect(found.claims[2]!.reason).toContain("no matching Sources entry");
  expect(found.unresolved).toBe(1);
  expect(found.markers).toContainEqual({ marker: "7", url: null });
});

test("a source list without a heading is still definitions, not claims", () => {
  const found = claimsForAnswer("The policy took effect [1].\n\n[1] Official record — https://example.com/policy");
  expect(found.claims).toHaveLength(1);
  expect(found.claims[0]).toMatchObject({ cited: true, via: "marker", sources: ["https://example.com/policy"] });
});

test("code, tables, headings, questions and source entries are not claims", () => {
  const answer = [
    "# Findings",
    "",
    "```js",
    'const url = "https://example.com/code";',
    "```",
    "",
    "| Source | Claim |",
    "| --- | --- |",
    "| https://example.com/table | thing |",
    "",
    "Is the effect real? [1]",
    "",
    "The measured effect was 20% in the trial [1].",
    "",
    "## Sources",
    "[1] Trial — https://example.com/trial",
  ].join("\n");
  const found = claimsForAnswer(answer);
  expect(found.claims).toHaveLength(1);
  expect(found.claims[0]).toMatchObject({ cited: true, via: "marker", sources: ["https://example.com/trial"] });
});

test("CJK sentences split without spaces and keep their citation", () => {
  const answer = "结论：该政策已于2024年生效（[官方](https://example.com/cn)）。另一份报告给出了不同的数字；这一句没有来源。";
  const found = claimsForAnswer(answer);
  expect(found.claims.length).toBeGreaterThanOrEqual(2);
  expect(found.claims[0]).toMatchObject({ cited: true, sources: ["https://example.com/cn"] });
  expect(found.claims.some((c) => !c.cited)).toBe(true);
});

test("an answer with no claim-like sentences reports that, not 100%", () => {
  const found = claimsForAnswer("# Findings\n\n```\nhttps://example.com/code\n```\n\n## Sources\n[1] A — https://example.com/a");
  expect(found.claims).toEqual([]);
  expect(found.truncated).toBe(false);
});

test("the view reads the conversation root's final answer", () => {
  const store = db();
  store.putTask(task({ id: "t_child", parentId: "t_root", rootId: "t_root", result: "A child answer cites [x](https://example.com/child)." }));
  store.putTask(task({ id: "t_root", result: "The root answer cites [y](https://example.com/root)." }));
  const view = citationsFor("t_child");
  expect(view).toMatchObject({ taskId: "t_child", rootId: "t_root", answerTaskId: "t_root", cited: 1, total: 1, coverage: 1 });
  expect(view.claims[0]!.sources).toEqual(["https://example.com/root"]);
});

test("an unfinished conversation says the answer is current, not final", () => {
  const store = db();
  store.putTask(task({ id: "t_live", status: "working", result: "A sourced claim ([a](https://example.com/a))." }));
  const view = citationsFor("t_live");
  expect(view.answerPresent).toBe(true);
  expect(view.note).toContain("current answer, not a final one");
});

test("a no-change statement is excluded from the view only when the contract opts in", () => {
  const result = "No material changes. I checked [the official page](https://example.com/x).";
  const contract = { acceptance: [{ id: "cite", kind: "citations" as const, minCoverage: 0.6, allowEmpty: true }], constraints: [], artifacts: [] };
  db().putTask(task({ id: "t_watch", rootId: "t_watch", result, contract }));
  const watch = citationsFor("t_watch");
  expect(watch).toMatchObject({ cited: 1, total: 1, exempt: 1, coverage: 1 });
  expect(watch.claims.find((c) => c.noChange)?.text).toContain("No material changes");
  expect(watch.note).toContain("not counted");
  const md = evidenceMarkdown(evidence("t_watch"));
  expect(md).toContain("1 no-change statement(s) not counted");
  expect(md).toContain("**no change**");

  db().putTask(task({ id: "t_plain", rootId: "t_plain", result }));
  const plain = citationsFor("t_plain");
  expect(plain).toMatchObject({ cited: 1, total: 2, exempt: 0, coverage: 0.5 });
  expect(plain.claims.every((c) => !c.noChange)).toBe(true);
});

test("the citations check is deterministic and fails closed when nothing can be checked", async () => {
  const mixed = task({ result: "One claim has a source ([a](https://example.com/a)). Another claim has none." });
  const half = await runDeterministic(mixed, { id: "cite", kind: "citations", minCoverage: 0.5 });
  expect(half).toMatchObject({ ok: true });
  expect(half!.detail).toContain("1/2 claims");

  const strict = await runDeterministic(mixed, { id: "cite", kind: "citations", minCoverage: 0.9 });
  expect(strict).toMatchObject({ ok: false });
  expect(strict!.detail).toContain("below the 90% minimum");
  expect(strict!.detail).toContain("Another claim has none");

  const empty = await runDeterministic(task({ result: "# Findings\n\n```\ncode\n```" }), { id: "cite", kind: "citations", minCoverage: 0.5 });
  expect(empty).toMatchObject({ ok: false });
  expect(empty!.detail).toContain("cannot be checked");

  const allowed = await runDeterministic(task({ result: "# Findings\n\n| check | result |\n|---|---|\n| official page | unchanged |" }), { id: "cite", kind: "citations", minCoverage: 0.5, allowEmpty: true });
  expect(allowed).toMatchObject({ ok: true });
  expect(allowed!.detail).toContain("allows an empty");

  const noChange = task({ result: "No material changes. I checked [the official page](https://example.com/x)." });
  const discounted = await runDeterministic(noChange, { id: "cite", kind: "citations", minCoverage: 0.7, allowEmpty: true });
  expect(discounted).toMatchObject({ ok: true });
  expect(discounted!.detail).toContain("1/1 claims");
  expect(discounted!.detail).toContain("no-change statement");
  expect(await runDeterministic(noChange, { id: "cite", kind: "citations", minCoverage: 0.7 })).toMatchObject({ ok: false });

  const bare = await runDeterministic(task({ result: "No material changes." }), { id: "cite", kind: "citations", minCoverage: 0.7, allowEmpty: true });
  expect(bare).toMatchObject({ ok: false });
  expect(bare!.detail).toContain("names and cites");
});

test('research rejects a 25-claim report with only a bibliography before judge review', async () => {
  const { researchContract } = await import('../src/engine/research');
  const { verify } = await import('../src/engine/verify');
  const report = (withCitations: boolean) => Array.from({length:25}, (_,i) =>
    `Station ${i+1} recorded a peak of ${30+i} degrees${withCitations ? ' [source](https://example.org/weather)' : ''}.`).join(' ')
    + '\n\n## Sources\n\n- [Weather records](https://example.org/weather)';
  const contract = researchContract();
  const result = await verify(task({result:report(false),contract}), async () => { throw Error('judge must not run'); });
  expect(result.outcomes[0]).toMatchObject({ok:false});
  expect(result.outcomes[0]!.detail).toContain('0/25');
  const cited = await runDeterministic(task({result:report(true),contract}),contract.acceptance[0]!);
  expect(cited?.ok).toBeTrue();
  expect(cited?.detail).toContain('25/25');
});

test("contracts validate the citation threshold strictly", () => {
  const d = validateContract({ acceptance: [{ id: "cite", kind: "citations" }] });
  expect(d.acceptance[0]).toEqual({ id: "cite", kind: "citations", minCoverage: 0.8 });
  expect(() => validateContract({ acceptance: [{ id: "cite", kind: "citations", minCoverage: -0.1 }] })).toThrow("between 0 and 1");
  expect(() => validateContract({ acceptance: [{ id: "cite", kind: "citations", minCoverage: 1.1 }] })).toThrow("between 0 and 1");
  expect(validateContract({ acceptance: [{ id: "cite", kind: "citations", allowEmpty: true }] }).acceptance[0]).toEqual({ id: "cite", kind: "citations", minCoverage: 0.8, allowEmpty: true });
  expect(() => validateContract({ acceptance: [{ id: "cite", kind: "citations", allowEmpty: "yes" }] })).toThrow("allowEmpty");
  expect(() => validateContract({ acceptance: [{ id: "cite", kind: "citations", minCoverage: "0.5" }] })).toThrow("between 0 and 1");
});

test("a standard device may set a citations check because it runs no command", () => {
  const store = db();
  store.putTask(task({ status: "done", contract: { acceptance: [], constraints: [], artifacts: [] } }));
  const updated = editContract("t_root", { acceptance: [{ id: "cite", kind: "citations", minCoverage: 0.7 }], constraints: [], artifacts: [] }, { device: "phone", scope: "standard" });
  expect(updated.contract.acceptance[0]).toEqual({ id: "cite", kind: "citations", minCoverage: 0.7 });
});

test("the citations route and evidence bundle expose coverage and uncited claims", async () => {
  const store = db();
  store.putTask(task({ result: "The first claim has a source ([a](https://example.com/a)). The second claim has none." }));
  store.putRun(run());
  const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const handler = routes()["/v1/tasks/:id/citations"] as unknown as (req: Request, server: never) => Promise<Response>;
  const req = (id: string) => Object.assign(new Request(`http://127.0.0.1:7420/v1/tasks/${id}/citations`, { headers: { host: "127.0.0.1:7420" } }), { params: { id } });
  const res = await handler(req("t_root"), server);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ rootId: "t_root", answerTaskId: "t_root", cited: 1, total: 2, coverage: 0.5 });
  expect((await handler(req("nope"), server)).status).toBe(404);

  const b = evidence("t_root");
  expect(b.format).toBe("vicbot.evidence/1.2");
  expect(b.citations).toMatchObject({ cited: 1, total: 2 });
  const md = evidenceMarkdown(b);
  expect(md).toContain("## Claim citations");
  expect(md).toContain("- Coverage: 1/2 claims carry a citation (50%).");
  expect(md).toContain("**uncited** — The second claim has none.");
  expect(md).toContain("not whether the cited page supports the claim");
});

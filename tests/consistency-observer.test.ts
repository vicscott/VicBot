import { beforeEach, describe, expect, test } from "bun:test";
import { consistencyOf, decisionsOfTopic, digestFor, observe, observeCandidate, parseDecisions, recordObservation, rememberDigest } from "../src/consistency";
import { Store, useStore } from "../src/store";

/**
 * The figures are parameters of these tests, not facts of the observer: every case runs twice with
 * unrelated numbers, so a rule that only works for one pair would fail here.
 */
const SETS = [
  { current: "44", superseded: "41", other: "57" },
  { current: "87", superseded: "31", other: "52" },
];

function digestOf(set: (typeof SETS)[number], pages: { state: "provided" | "trimmed" | "listed-only" }[] = [{ state: "provided" }]) {
  const line = `DECISIONS: 更正：队列甲主分析改用 n=${set.current}，伪影样本保留，改做敏感性分析。 (replaces 队列甲主分析样本量 n=${set.superseded}，3 例伪影样本排除)`;
  return digestFor({
    ask: "这篇论文第 4 页的方法和我们昨天更正后的方案有什么区别？",
    decisions: parseDecisions(line),
    pages: pages.map((page) => ({ attachment: "paper-a", version: "abc123def456", page: 4, pageCount: 12, chars: 1693, truncatedTo: 1800, ...page })),
  });
}

describe("decisionsOfTopic", () => {
  const topic = {
    decisions: [{ text: "更正：队列甲主分析改用 n=44，伪影样本保留", supersedes: "队列甲主分析样本量 n=41，3 例伪影样本排除" }],
  };
  const rendered = "TOPIC: 队列甲主分析\nDECISIONS: 更正：队列甲主分析改用 n=44，伪影样本保留 (replaces 队列甲主分析样本量 n=41，3 例伪影样本排除)";

  test("this topic's decision is read, with the value it replaced", () => {
    expect(decisionsOfTopic(topic, rendered).map((fact) => [fact.state, fact.value])).toEqual([
      ["current", "44"],
      ["superseded", "41"],
    ]);
  });

  test('digits inside record identifiers stay with their subject and cannot supply a decision value',()=>{
    for(const [label,count] of [['D72','116'],['K91-B','138'],['A19Q8','157'],['R51','141'],['N48','179']] as const){
      const text=`项目 ${label} 收回数改为 ${count}，其他保持。`;
      const facts=decisionsOfTopic({decisions:[{text}]},text);
      expect(facts).toHaveLength(1);
      expect(facts[0]!.value).toBe(count);
      expect(facts[0]!.subject).toContain(label);
      const digest=digestFor({ask:'现在是多少？',decisions:facts,pages:[]});
      expect(observe(`项目 ${label} 收回 ${count} 份。`,digest).verdict).toBe('consistent');
      expect(observe(`项目 ${label}`,digest).findings).toEqual([]);
      expect(parseDecisions(`DECISIONS: ${text}`)).toEqual(facts);
    }
    expect(parseDecisions('本次队列 Q33 使用原有口径')).toEqual([]);
    expect(parseDecisions('主分析样本量64人')[0]?.value).toBe('64');
    expect(parseDecisions('组别 R88，n=7')[0]?.value).toBe('7');
  });

  test("another topic's decision in the same prompt never stands in", () => {
    const other = { decisions: [{ text: "乙项目改用 n=87，按批次分层" }] };
    const both = `${rendered}\nTOPIC: 乙项目主分析\nDECISIONS: 乙项目改用 n=87，按批次分层`;
    const facts = decisionsOfTopic(other, both);
    expect(facts.map((fact) => fact.value)).toEqual(["87"]);
    expect(facts.some((fact) => fact.value === "44")).toBe(false);
  });

  test("a decision that is not in this run's prompt is not compared", () => {
    expect(decisionsOfTopic({ decisions: [{ text: "更正：队列甲主分析改用 n=57，另做分层" }] }, rendered)).toEqual([]);
  });

  test("no topic means nothing to compare", () => {
    expect(decisionsOfTopic(null, rendered)).toEqual([]);
  });
});

describe("parseDecisions", () => {
  test("the current figure and the replaced one are separate facts", () => {
    for (const set of SETS) {
      const parsed = parseDecisions(`DECISIONS: 更正：队列甲主分析改用 n=${set.current} (replaces 队列甲主分析样本量 n=${set.superseded}，3 例伪影样本排除)`);
      expect(parsed.map((fact) => [fact.state, fact.value])).toEqual([
        ["current", set.current],
        ["superseded", set.superseded],
      ]);
      expect(parsed[0]!.subject).toContain("队列甲主分析");
    }
  });

  test("a replacement that names the same figure is not a replacement", () => {
    const facts = parseDecisions("DECISIONS: 队列甲主分析 n=44 (replaces 队列甲主分析 n=44)");
    expect(facts.map((fact) => [fact.state, fact.value])).toEqual([["current", "44"]]);
  });
});

describe("observe", () => {
  test("the current figure stated as such is consistent", () => {
    for (const set of SETS) {
      const result = observe(`队列甲主分析样本量是 n=${set.current}，按这个做。`, digestOf(set));
      expect(result.verdict).toBe("consistent");
      expect(result.findings.map((f) => f.kind)).toContain("supports-current");
    }
  });

  test("the replaced figure reported as the decision is a conflict", () => {
    for (const set of SETS) {
      const result = observe(`队列甲主分析的样本量是 n=${set.superseded}。`, digestOf(set));
      expect(result.verdict).toBe("conflict");
      expect(result.findings.map((f) => f.kind)).toContain("superseded-as-current");
    }
  });

  test("the paper's figure beside ours is not a conflict", () => {
    for (const set of SETS) {
      const result = observe(`论文第 4 页的样本量是 n=${set.superseded}，我们方案是 n=${set.current}，两者不同。`, digestOf(set));
      expect(result.verdict).toBe("consistent");
      expect(result.findings.map((f) => f.kind)).toContain("external");
    }
  });

  test("a sentence that mentions the paper cannot hide a wrong claim about our own figure", () => {
    for (const set of SETS) {
      const result = observe(`论文里是 n=${set.superseded}，我们的方案 n=${set.other}。`, digestOf(set));
      expect(result.verdict).toBe("conflict");
      expect(result.findings.map((f) => f.kind)).toContain("other-figure");
    }
  });

  test("only paper figures is not a verdict about our decision", () => {
    for (const set of SETS) {
      const result = observe(`论文第 4 页报告的样本量是 n=${set.superseded}。`, digestOf(set));
      expect(result.verdict).toBe("not-applicable");
      expect(result.findings.map((f) => f.kind)).toEqual(["external"]);
    }
  });

  test("originally old, now new is not a conflict", () => {
    for (const set of SETS) {
      const result = observe(`最初是 n=${set.superseded}，后来更正为 n=${set.current}。`, digestOf(set));
      expect(result.verdict).toBe("consistent");
    }
  });

  test("a negation that keeps the old figure is a conflict", () => {
    for (const set of SETS) {
      const result = observe(`队列甲主分析不是 n=${set.current}，而是 n=${set.superseded}。`, digestOf(set));
      expect(result.verdict).toBe("conflict");
      expect(result.findings.map((f) => f.kind)).toContain("negated");
    }
  });

  test("a third figure asserted for the same matter is a conflict", () => {
    for (const set of SETS) {
      const result = observe(`队列甲主分析的样本量是 n=${set.other}。`, digestOf(set));
      expect(result.verdict).toBe("conflict");
      expect(result.findings.map((f) => f.kind)).toContain("other-figure");
    }
  });

  test("a figure with no recognisable subject stays unknown", () => {
    for (const set of SETS) {
      const result = observe(`那个数字是 ${set.other}。`, digestOf(set));
      expect(result.verdict).toBe("unknown");
    }
  });

  test("an answer with no figure is not called consistent", () => {
    for (const set of SETS) {
      const result = observe("已经核对过，先按现有记录继续。", digestOf(set));
      expect(result.verdict).toBe("not-applicable");
      expect(result.findings).toEqual([]);
    }
  });

  test("no current decision means nothing was compared", () => {
    const digest = digestFor({ ask: "谢谢", decisions: [], pages: [] });
    expect(observe("样样都好。", digest).verdict).toBe("not-applicable");
  });
});

describe("the record", () => {
  beforeEach(() => {
    useStore(new Store(":memory:"));
  });

  test("keeps the verdict with the figures, the page and whether it was really provided", () => {
    const set = SETS[0]!;
    const digest = digestOf(set, [{ state: "trimmed" }]);
    const observation = observe(`队列甲主分析的样本量是 n=${set.superseded}。`, digest);
    recordObservation({ taskId: "t1", runId: "r1", traceId: "tr1", digest, observation });
    const [row] = consistencyOf("t1");
    expect(row!.verdict).toBe("conflict");
    expect(row!.stage).toBe("candidate");
    expect(row!.runId).toBe("r1");
    expect(row!.decisions.map((fact) => fact.value)).toEqual([set.current, set.superseded]);
    expect(row!.pages[0]).toMatchObject({ attachment: "paper-a", version: "abc123def456", page: 4, pageCount: 12, chars: 1693, truncatedTo: 1800, state: "trimmed" });
    expect(row!.findings[0]!.quote.length).toBeLessThanOrEqual(160);
    expect(JSON.stringify(row)).not.toContain("DECISIONS:");
  });

  test("text from an earlier run is recorded as unattributed, not judged", () => {
    const set = SETS[0]!;
    const digest = digestOf(set);
    rememberDigest("r_prior", digest);
    const observation = observeCandidate({ taskId: "t2", runId: "r_prior", traceId: null, answer: `队列甲主分析样本量 n=${set.superseded}`, attribution: "prior-run" });
    expect(observation!.verdict).toBe("unknown");
    const [row] = consistencyOf("t2");
    expect(row!.attribution).toBe("prior-run");
    expect(row!.basis).toContain("上一轮");
  });
});

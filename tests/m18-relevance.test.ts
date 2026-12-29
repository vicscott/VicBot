import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags } from "../src/flags";
import { grantForContext } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { ensureMemory, remember } from "../src/wake/memory";
import { renderRetrievalAnswer } from "../src/continuity/answer";
import type { RetrievalHit } from "../src/knowledge/retrieve";

/**
 * What L2 must not do: answer a question with a record that only shares its name.
 *
 * The case is the one a week of study leaves behind. A project's sample-size chain has dropped out of
 * both windows, and the only thing retrieval still finds is a person-wide note whose subject is the
 * project's title and whose body is about something else. "记录里有这些" over that note reads as an
 * answer to a question it does not answer, and the person has no way to tell.
 */

// A fixture home belongs to this file. Leaving it in the environment pointed later files at a
// directory this one had already used, which is how the same mistake made nine memory tests fail
// only when another file ran first.
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-m18-r-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  resetFlags();
  ensureMemory();
});

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

const QUESTION = "青梧项目主分析样本量最初是怎么定的，为什么？";
const RULE = "记住：以后我的科研分析统一用双侧 α=0.05，多重校正默认 Holm，方法部分写明。";
const PROJECT = "青梧项目主分析";

/** The structured decision continuity now receives; no test below infers it from wording. */
function recallIntent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
}

/** A sample-size question answered from the person's record, never from a keyword in the title. */
function recordAnswer(question = QUESTION): string {
  const decision = decideContinuity({
    text: question,
    intent: recallIntent({ quantity: "sample" }),
    grant: grantForContext(null, "full"),
    language: "zh",
  });
  expect(decision.path).toBe("L2");
  return decision.path === "L2" ? decision.text : "";
}

function hit(over: Partial<RetrievalHit>): RetrievalHit {
  return { id: "x", kind: "message", title: PROJECT, snippet: "", at: 0, state: "verbatim", scope: "conv:t", why: [], score: 1, ref: "1", ...over };
}

/** The person's own rule, saved the ordinary way, in a note whose subject is the project's title. */
function saveRule(text: string, key = "person-rule"): void {
  remember("t-root", { key, subject: PROJECT, text, scope: "long", visibility: "global", origin: "person", area: "research" });
}

test("the same words from a note and from the message that wrote it are shown once, with both sources", () => {
  const answer = renderRetrievalAnswer([
    hit({ kind: "note", snippet: RULE, ref: "person-f63bba66", score: 9 }),
    hit({ kind: "message", snippet: RULE, ref: "20", score: 5 }),
  ], "zh");
  // One quotation, because it is one sentence. Not two entries that make it look like two facts.
  expect(answer.split("记住：").length - 1).toBe(1);
  // Both places stay readable: the note, and the message it came from.
  expect(answer).toContain("person-f63bba66");
  expect(answer).toContain("20");
});

test("two different sentences are not merged, even when they share almost every word", () => {
  const answer = renderRetrievalAnswer([
    hit({ kind: "note", snippet: "单侧 α=0.025，多重校正默认 BH，方法部分写明。", ref: "person-old", score: 9 }),
    hit({ kind: "note", snippet: "双侧 α=0.05，多重校正默认 Holm，方法部分写明。", ref: "person-new", score: 8 }),
  ], "zh");
  expect(answer.split("方法部分写明").length - 1).toBe(2);
  expect(answer).toContain("person-old");
  expect(answer).toContain("person-new");
});

test("a sample-size question is not answered with a note that only carries the project's name", () => {
  saveRule(RULE);
  const text = recordAnswer();
  // It has to answer: silence is a worse failure than an admission.
  expect(text.length).toBeGreaterThan(0);
  // But not with the confident frame over a record that says nothing about sample size.
  expect(text).not.toContain("记录里有这些，不是我凭印象说的");
  expect(text).toContain("没有能回答");
  // The nearest record is still named, with its identifier, so the person can see what was found.
  expect(text).toContain("来源：");
});

test("the same question is answered when the record does carry the sample size", () => {
  saveRule("决定：主分析样本量定为 n=41，因为按排除标准剔除了 3 例伪影。", "n41");
  const text = recordAnswer();
  expect(text).toContain("n=41");
  expect(text).toContain("记录里有这些");
});

test("a record that states how many were enrolled is evidence, even without the word", () => {
  saveRule("决定：共纳入 46 例，剔除了 3 例伪影。", "count-only");
  const text = recordAnswer();
  expect(text).toContain("记录里有这些");
  expect(text).toContain("46 例");
});

test("a count of what was removed is not the sample size", () => {
  saveRule("决定：剔除了 3 例伪影之后重新统计。", "removed-only");
  const text = recordAnswer();
  expect(text).not.toContain("记录里有这些，不是我凭印象说的");
  expect(text).toContain("没有能回答");
});

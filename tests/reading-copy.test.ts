import { expect, test } from "bun:test";
import { evidenceReadingCopy } from "../src/reading-copy";
import type { EvidenceBundle } from "../src/types";

function bundle(over: Partial<EvidenceBundle> = {}): EvidenceBundle {
  const now = 1764200000000;
  return {
    format: "vicbot.evidence/1.2",
    generatedAt: now,
    requested: "t_root",
    conversation: {
      id: "t_root",
      title: "A <script>alert(1)</script> title",
      goal: "What is **bold**? [bad](javascript:alert(9)) [ok](https://example.org/a?x=1&y=2) <img src=x onerror=alert(2)>",
      status: "done",
      result:
        "# Answer\n\n**Bold** claim with [a source](https://example.org/a?x=1&y=2).\n\n- one\n- two\n\n```\n<script>alert(3)</script>\n```\n\n<iframe src=\"https://evil.test\"></iframe>",
    },
    tasks: [
      {
        id: "t_root",
        parentId: null,
        depth: 0,
        title: "A <task>",
        goal: "Do it",
        role: "explore",
        route: "explore",
        effort: "quick",
        harness: "null",
        status: "done",
        planKey: null,
        statusReason: null,
        result: "answer",
        createdAt: now,
        updatedAt: now,
      },
    ],
    runs: [],
    checks: [
      {
        id: 1,
        taskId: "t_root",
        runId: null,
        checkId: "c1",
        kind: "judge",
        ok: false,
        detail: "<b>failed</b> because <script>alert(4)</script>",
        attempt: 1,
        ts: now,
        reviewerHarness: "codex",
        reviewerRunId: null,
        independent: true,
      },
    ],
    sources: [
      {
        url: "https://example.org/a?x=1&y=2",
        citationKey: "vicbot123",
        host: "example.org",
        title: "</a><script>alert(5)</script>",
        cited: true,
        consulted: true,
        partial: false,
        firstSeen: now,
        lastSeen: now,
        taskIds: ["t_root"],
        tools: ["web_fetch"],
        excerpt: null,
        reported: true,
        reportedBy: ["null"],
        reports: [{ at: now, accessedAt: now, span: "<script>span</script>", tool: "fetch", harness: "null", runId: null }],
      },
      {
        url: "https://example.org/cut…",
        citationKey: "vicbot-cut",
        host: "example.org",
        title: null,
        cited: false,
        consulted: false,
        partial: true,
        firstSeen: now,
        lastSeen: now,
        taskIds: ["t_root"],
        tools: [],
        excerpt: null,
        reported: false,
        reportedBy: [],
        reports: [],
      },
    ],
    sourcesTruncated: true,
    tasksTruncated: true,
    citations: {
      taskId: "t_root",
      rootId: "t_root",
      answerTaskId: "t_root",
      answerPresent: true,
      claims: [
        {
          id: "c1",
          taskId: "t_root",
          text: "Bold claim <script> with [a source](https://example.org/a?x=1&y=2)",
          cited: true,
          via: "link",
          sources: ["https://example.org/a?x=1&y=2"],
          markers: [],
          reason: "citation attached to the same sentence",
        },
        { id: "c2", taskId: "t_root", text: "Uncited <img src=x>", cited: false, via: null, sources: [], markers: [], reason: "no citation in the sentence" },
      ],
      cited: 1,
      total: 2,
      exempt: 0,
      coverage: 0.5,
      markers: [],
      unresolved: 1,
      note: "A citation is a marker in the same sentence; <script>note</script>",
      truncated: true,
    },
    files: { declared: ["<script>file</script>"], changed: null },
    verdict: { decision: "pass", reason: "<script>reason</script>", source: "file", runId: null, purpose: null, at: now },
    review: { recorded: true, independent: true, note: "Review by <script>reviewer</script>" },
    openQuestions: ["<script>question</script>"],
    ...over,
  };
}

test("the reading copy is self-contained, escapes record text and links only HTTP(S)", () => {
  const html = evidenceReadingCopy(bundle());
  expect(html.startsWith("<!doctype html>")).toBe(true);
  expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
  expect(html).toContain("<style>");
  expect(html).toContain("@media print");
  // The print block resets the palette, so a dark-mode viewer does not carry light text into paper.
  expect(html).toContain("--ink:#000;--muted:#333;--line:#999;--panel:#f2f2f2;--accent:#000");
  expect(html).toContain("Print");
  expect(html).toContain("not a generated PDF");
  expect(html).toContain("reported fetched by null (unverified)");
  expect(html).toContain("Coverage: <strong>50% (1/2)</strong>");
  expect(html).toContain("The source list was cut at the 500-source scan cap");
  expect(html).toContain("The task tree was cut at the 60-task scan cap");
  expect(html).toContain("Only the first 2 claims were checked");
  expect(html).toContain("Citation key vicbot123");
  expect(html).toContain('href="https://example.org/a?x=1&amp;y=2"');
  expect(html).toContain('target="_blank" rel="noopener noreferrer"');

  // Record-derived HTML is text, never markup.
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<iframe");
  expect(html).not.toContain("<b>");
  expect(html).not.toContain('href="javascript:');
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
  expect(html).toContain("&lt;script&gt;span&lt;/script&gt;");
  expect(html).toContain("javascript:alert(9)");
});

test("an empty bundle says what is missing instead of inventing content", () => {
  const html = evidenceReadingCopy(
    bundle({
      conversation: { id: "t_empty", title: "", goal: "", status: "done", result: null },
      tasks: [],
      runs: [],
      checks: [],
      sources: [],
      sourcesTruncated: false,
      tasksTruncated: false,
      citations: {
        taskId: "t_empty",
        rootId: "t_empty",
        answerTaskId: "t_empty",
        answerPresent: false,
        claims: [],
        cited: 0,
        total: 0,
        exempt: 0,
        coverage: 0,
        markers: [],
        unresolved: 0,
        note: "There is no answer recorded.",
        truncated: false,
      },
      files: { declared: [], changed: null },
      verdict: null,
      review: { recorded: false, independent: null, note: "No review." },
      openQuestions: [],
    }),
  );
  expect(html).toContain("No question recorded.");
  expect(html).toContain("No answer recorded.");
  expect(html).toContain("No claim-like sentences were available to check.");
  expect(html).toContain("No source URLs were recorded");
  expect(html).toContain("No checks were recorded");
  expect(html).toContain("None recorded.");
  expect(html).toContain("None declared.");
  expect(html).toContain("Verdict: none recorded");
  expect(html).toContain("Coverage: <strong>not available</strong>");
});

test("a very long answer is cut with a visible note", () => {
  const html = evidenceReadingCopy(
    bundle({
      conversation: { id: "t_root", title: "Long", goal: "Q", status: "done", result: `# Long\n\n${"word ".repeat(50_000)}` },
    }),
  );
  expect(html).toContain("The rest of this text was cut from the reading copy");
  expect(html.length).toBeLessThan(400_000);
});

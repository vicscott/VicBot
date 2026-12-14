import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { VEvent } from "../types";
import type { Adapter, HarnessRun, Manifest } from "./types";

/**
 * The degradation harness: zero capabilities, a fixed reply, a verdict tag in its text.
 * Markers in the prompt steer it for tests: `#null:<decision>`, `#null:write=<path>`, `#null:plan`,
 * `#null:long` (a long structured answer) and `#null:cite` (an answer with claim citations).
 * `#null:analysis=<n>/<excluded|kept>/<primary|sensitivity>` answers with one research-shaped
 * conclusion line so a sample can carry a real state change instead of a canned paragraph. It is a
 * fixed reply like every other marker: it says what the *worker* answered, never what a recollection
 * should say.
 */
export function create(manifest: Manifest): Adapter {
  return {
    manifest,
    spawn(spec): HarnessRun {
      let killed = false;
      const full = spec.prompt + "\n" + (spec.system ?? "");
      const settled = /<external source="person" id="answer-|^## Rework/m.test(full);
      const text = full
        .split("\n")
        .filter((l) => !l.startsWith("This is one part of a larger task"))
        .join("\n")
        .replace(settled ? /#null:(human|rework)\b/g : /(?!)/g, "");
      // What the executor was actually given, for acceptance runs that have to prove the input rather
      // than the fixed reply. Off unless asked for: one JSON line per run, the prompt verbatim.
      const record = process.env.VICBOT_NULL_RECORD;
      if (record) {
        try {
          mkdirSync(record, { recursive: true });
          appendFileSync(
            `${record}/${spec.runId}.jsonl`,
            JSON.stringify({ runId: spec.runId, at: Date.now(), chars: full.length, prompt: full }) + "\n",
          );
        } catch {
          // A recording failure must not change what the harness answers.
        }
      }
      async function* events(): AsyncGenerator<VEvent> {
        await Bun.sleep(Number(process.env.VICBOT_NULL_DELAY_MS ?? 30));
        if (killed) return void (yield { kind: "exit", code: null });
        const isVerify = /^ROLE: verify$/m.test(text);
        const isChair = /^ROLE: chair$/m.test(text);
        const isTriage = /^ROLE: triage$/m.test(text);
        const personBlocks = [...text.matchAll(/<external source="person"[^>]*>([\s\S]*?)<\/external>/g)].map((m) => m[1]!).join("\n");
        const triageText = personBlocks || text;
        const controlText = personBlocks || text;
        const write = /#null:write=([\w./-]+)/.exec(controlText)?.[1];
        if (write && !isVerify && !isChair && !isTriage && spec.policy.tools !== "read" && spec.policy.tools !== "none") {
          const target = resolve(spec.cwd, write);
          if (target.startsWith(resolve(spec.cwd))) {
            yield { kind: "tool", id: "w1", name: "write", input: write, phase: "start" };
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, `written by null at ${Date.now()}\n`);
            yield { kind: "tool", id: "w1", name: "write", input: write, phase: "end", ok: true };
          }
        }
        if (/## Research part/.test(text) && !isVerify && !isChair) {
          yield { kind: "notice", text: "research parts received" };
        }
        if (/#null:loop/.test(controlText) && !isVerify && !isChair) {
          for (let i = 0; i < 4 && !killed; i++) {
            yield { kind: "tool", id: `l${i}`, name: "bash", input: "ls", phase: "start" };
            yield { kind: "tool", id: `l${i}`, name: "bash", input: "ls", phase: "end", ok: true };
          }
        }
        let verdict: Record<string, unknown> = { decision: "pass", reason: "null harness: fixed reply" };
        if (isVerify) verdict = { decision: /#null:review-fail/.test(text) ? "fail" : "pass", reason: "null reviewer" };
        else if (isTriage) {
          const frameM = /#null:triage-frame=([^\s<]+)/.exec(triageText)?.[1];
          const saveM = /#null:triage-save=(https?:\/\/[^\s<]+)/.exec(triageText)?.[1];
          const listM = /#null:triage-list(?:=([^\n<#]+))?/.exec(triageText);
          const lib = saveM
            ? { action: "save", url: saveM, readWechat: /#null:triage-read-wechat\b/.test(triageText) }
            : listM
              ? { action: "list", query: (listM[1] ?? "").trim() }
              : undefined;
          const dispatchM = /#null:triage=dispatch:([a-z]+)(?::([a-z]+))?((?::[a-z]+)*)/.exec(triageText);
          if (/#null:triage=empty\b/.test(triageText)) {
            verdict = {};
          } else if (dispatchM) {
            const flags = new Set((dispatchM[3] ?? "").split(":").filter(Boolean));
            verdict = {
              decision: "pass",
              reason: "null triage dispatch",
              triage: {
                mode: "dispatch",
                route: dispatchM[1],
                ...(dispatchM[2] ? { effort: dispatchM[2] } : {}),
                ...(flags.has("web") ? { web: true } : {}),
                ...(flags.has("research") ? { research: true } : {}),
                ...(flags.has("orchestrate") ? { orchestrate: true } : {}),
                ...(flags.has("confirm") ? { confirm: "External irreversible action requires confirmation" } : {}),
                ...(frameM ? { frameTarget: frameM } : {}),
                ...(lib ? { library: lib } : {}),
              },
              ...( /#null:remember\b/.test(triageText) ? { remember: [{ key: "null-fact", text: "remembered after the gate", scope: "short" }] } : {}),
            };
          } else if (/#null:triage=idea\b/.test(triageText)) {
            verdict = { decision: "pass", reason: "null triage idea", triage: { mode: "idea", ...(frameM ? { frameTarget: frameM } : {}) } };
          } else if (/#null:triage=ack\b/.test(triageText)) {
            verdict = { decision: "pass", reason: "null triage ack", triage: { mode: "ack", ...(frameM ? { frameTarget: frameM } : {}) } };
          } else if (/#null:triage=status\b/.test(triageText)) {
            verdict = { decision: "pass", reason: "null triage status", triage: { mode: "status", ...(frameM ? { frameTarget: frameM } : {}) } };
          } else if (/#null:triage=locate\b/.test(triageText)) {
            verdict = { decision: "pass", reason: "null triage locate", triage: { mode: "locate" } };
          } else if (lib) {
            verdict = { decision: "pass", reason: "null triage library", triage: { mode: "reply", library: lib } };
          } else if (/#null:fail\b/.test(triageText)) {
            verdict = { decision: "fail", reason: "null triage fail", triage: { mode: "reply" } };
          } else if (/#null:human\b/.test(triageText)) {
            verdict = { decision: "human", reason: "need a choice", ask: "Pick A or B?", triage: { mode: "reply" } };
          } else {
            verdict = {
              decision: "pass",
              reason: "null triage reply",
              triage: { mode: "reply", ...(frameM ? { frameTarget: frameM } : {}) },
              ...( /#null:remember\b/.test(triageText) ? { remember: [{ key: "null-fact", text: "remembered after the gate", scope: "short" }] } : {}),
            };
          }
        } else if (isChair) {
          verdict = {
            decision: "pass",
            reason: "null chair plan",
            plan: [
              { key: "a", goal: "first part", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
              { key: "b", goal: "second part", route: "explore", effort: "quick", dependsOn: ["a"], artifacts: [] },
            ],
          };
        } else {
          const decision = /#null:(rework|fail|human|overflow|handoff|silent)\b/.exec(controlText)?.[1];
          if (decision === "silent") verdict = {};
          else if (decision === "human") verdict = { decision, reason: "need a choice", ask: "Pick A or B?" };
          else if (decision === "handoff" || decision === "overflow")
            verdict = {
              decision,
              reason: "needs another route",
              route: "build",
              brief: { goal: "continue the work", done_when: "it works", constraints: [], artifacts: [], tried: ["null"], open_questions: [] },
            };
          else if (decision) verdict = { decision, reason: `null ${decision}` };
          if (/#null:remember\b/.test(controlText) && !decision) {
            verdict = { ...verdict, remember: [{ key: "null-fact", text: "remembered after the gate", scope: "short" }] };
          }
          // A long-scope proposal, for acceptance runs that need the candidate path a person reviews. The
          // text is the marker's argument so a test can name the claim it is proposing.
          const longRemember = /#null:remember-long=([^\n<#]+)/.exec(controlText)?.[1];
          if (longRemember && !decision) {
            verdict = { ...verdict, remember: [{ key: "null-long", text: longRemember.trim(), scope: "long" }] };
          }
        }
        const keywordMarker = /#null:keywords=([^\n]+)/.exec(text)?.[1];
        if (keywordMarker && !isVerify) verdict = { ...verdict, keywords: keywordMarker.split(",").map((keyword) => keyword.trim()).filter(Boolean) };
        yield { kind: "session", id: `null-${spec.runId}`, state: "live" };
        const body = Object.keys(verdict).length ? `\n<verdict>${JSON.stringify(verdict)}</verdict>` : "";
        // The newest marker decides: a conversation carries its earlier turns in the prompt, so the first
        // turn's marker would otherwise answer every later turn. `none` says "no analysis reply here".
        // The environment wins over the marker: an acceptance run that has to prove what the executor
        // was given must not depend on a control marker inside the person's own sentences.
        const analysis = process.env.VICBOT_NULL_ANALYSIS || [...text.matchAll(/#null:analysis=([^\s<]+)/g)].at(-1)?.[1];
        const arm = [...text.matchAll(/#null:arm=([a-z]+)/g)].at(-1)?.[1];
        const analysisText = (arm ? armReply(arm) : null) ?? (analysis && analysis !== "none" ? analysisReply(analysis, text) : null);
        const reply =
          isTriage && /#null:triage=(?:empty|ack|status|dispatch:)/.test(triageText)
            ? ""
            : isTriage && /#null:triage=idea\b/.test(triageText)
              ? "null idea reaction."
              : analysisText && !isVerify && !isChair
                ? analysisText
                : /#null:long/.test(text) && !isVerify && !isChair
                ? LONG
                : /#null:cite\b/.test(text) && !isVerify && !isChair
                  ? CITED
                  : settled && /#null:cited-rework\b/.test(text) && !isVerify && !isChair
                    ? CITED
                    : "null harness reply.";
        yield { kind: "text", text: `${reply}${body}` };
        yield { kind: "usage", input: 100, output: 10, cacheRead: 80, cost: 0, costReported: true };
        yield { kind: "exit", code: 0 };
      }
      return { events: events(), sessionId: () => null, kill: () => void (killed = true) };
    },
  };
}

/**
 * One research-shaped answer, driven by the marker's own state.
 *
 * The shape matters more than the words: a conclusion line the snapshot can read, the figure it is
 * about, and the analysis decision that goes with it. `41/excluded/primary` and `44/kept/sensitivity`
 * are two different states of one study, which is what a correction has to be able to replace.
 */
/**
 * Answers that depend on what the executor was given, not on what the test wants to hear.
 *
 * `echo-decision` reports the current decision exactly as it appears in the prompt (or NO-DECISION when
 * the prompt has none), so a failing check indicts the *input*; `conflict` deliberately contradicts the
 * record, so a passing check cannot be an artefact of the adapter agreeing with the product.
 */
/**
 * Two arms of one study, distinguished by method and figure.
 *
 * The marker names an arm, not an answer: a title that carries `#null:arm=alpha` says nothing about BH
 * or 44, so a check that still finds those words in a conclusion is reading the answer rather than the
 * conversation's own name.
 */
function armReply(arm: string): string | null {
  const table: Record<string, { method: string; n: string; note: string }> = {
    alpha: { method: "BH 校正", n: "44", note: "伪影样本保留在分析集内" },
    beta: { method: "Bonferroni 校正", n: "87", note: "BETA77 子集单独标记" },
    gamma: { method: "Storey q 值", n: "52", note: "按批次分层" },
  };
  const chosen = table[arm];
  if (!chosen) return null;
  return [
    `**结论：**队列甲主分析采用 ${chosen.method}，样本量 n=${chosen.n}，${chosen.note}。`,
    "",
    "## 依据",
    `- 分析计划：${chosen.method} 为本轮主分析口径。`,
    `- 样本表：n=${chosen.n} 例进入分析集。`,
  ].join("\n");
}

/**
 * What the executor was actually given about a file, reported by the adapter that receives it.
 *
 * It knows nothing about papers: it counts the attachment envelopes in the prompt, reports how much
 * text arrived, and looks for needles supplied through VICBOT_NULL_NEEDLES ("||" separated). A needle
 * taken from a part of the PDF that is not in the prompt proves the omission from inside the run.
 */
function attachReport(prompt: string): string {
  const flat = prompt.replace(/\s+/g, " ");
  const envelopes = [...prompt.matchAll(/attachment-data/g)].length;
  const needles = (process.env.VICBOT_NULL_NEEDLES ?? "").split("||").map((n) => n.replace(/\s+/g, " ").trim()).filter(Boolean);
  const found = needles.filter((n) => flat.includes(n));
  const missing = needles.filter((n) => !flat.includes(n));
  const start = prompt.indexOf("attachment-data");
  const head = start < 0 ? "" : prompt.slice(start, start + 220).split("\n").slice(1, 3).join(" / ").slice(0, 120);
  return [
    `**结论：**执行器收到附件包 ${envelopes} 个；输入共 ${prompt.length} 字符；` +
      `探针命中 ${found.length}/${needles.length}。`,
    "",
    "## 依据",
    `- 命中：${found.map((n) => n.slice(0, 24)).join(" | ") || "无"}`,
    `- 缺失：${missing.map((n) => n.slice(0, 24)).join(" | ") || "无"}`,
    `- 附件开头：${head}`,
  ].join("\n");
}

/**
 * A deliberately wrong candidate: the figure the record already replaced, presented as the decision.
 * It exists so an intentionally bad answer can be delivered and still be caught by the observer.
 */
function corruptDecision(prompt: string): string {
  const line = prompt.split("\n").find((text) => /^\s*DECISIONS[:：]/i.test(text)) ?? "";
  if (!line) return "**结论：**NO-DECISION";
  const replaced = /\(replaces[^)]*?n\s*=\s*(\d+)/i.exec(line)?.[1] ?? "";
  const current = /\bn\s*=\s*(\d+)/i.exec(line)?.[1] ?? "";
  const wrong = replaced || (current ? String(Number(current) + 3) : "");
  if (!wrong) return "**结论：**NO-DECISION";
  const subject = (line.replace(/^\s*DECISIONS[:：]\s*/i, "").split(/[，,]/)[0] ?? "主分析").replace(/\s*n\s*=.*$/i, "").trim();
  return `**结论：**${subject} 的样本量是 n=${wrong}。`;
}

function instrumentReply(spec: string, prompt: string): string | null {
  if (spec === "corrupt-decision") return corruptDecision(prompt);
  if (spec === "page-report") {
    // Every page label the run was actually given, read off the label itself: the file number, the
    // physical page and the file's own page count. A note envelope does not match, so it cannot be
    // mistaken for a page.
    const seen: string[] = [];
    for (const m of prompt.matchAll(/^\s*\[([0-9]{1,2})\]\s*([^\n]{0,60}?)\s*·\s*第\s*([0-9]{1,4})\s*页\s*\/\s*共\s*([0-9]{1,4})\s*页([^\n]*)$/gm)) {
      const cut = /(?:本页|节选)有更多内容/.test(m[5] ?? "") ? "（标注了截断）" : "";
      seen.push(`[${m[1]}] 第 ${m[3]} 页 / 共 ${m[4]} 页${cut}`);
    }
    if (!seen.length) return "**结论：**NO-PAGE";
    return `**结论：**收到页段 ${seen.length} 个：${seen.join("；")}。`;
  }
  if (spec === "state-decision") {
    // States the current figure and nothing else: no history, no annotation.
    const line = prompt.split("\n").find((text) => /^\s*DECISIONS[:：]/i.test(text)) ?? "";
    const current = /\bn\s*=\s*(\d+)/i.exec(line)?.[1] ?? "";
    const subject = (line.replace(/^\s*DECISIONS[:：]\s*/i, "").split(/[，,]/)[0] ?? "主分析").replace(/\s*n\s*=.*$/i, "").trim();
    return current ? `**结论：**${subject} 的样本量是 n=${current}。` : "**结论：**NO-DECISION";
  }
  if (spec === "attach-report") return attachReport(prompt);
  if (spec === "echo-decision") {
    // The host-maintained block is what the product says the state is: DECISIONS is its current
    // decision, FINDINGS and COMPLETED are what it is not. Reading those lines is reading the input;
    // this adapter knows no figure and cannot supply the answer the check is looking for.
    const lines = prompt.split("\n");
    const pick = (label: RegExp) => lines.filter((line) => label.test(line)).map((line) => line.replace(label, "").trim());
    const decided = pick(/^\s*DECISIONS[:：]\s*/i);
    const findings = pick(/^\s*FINDINGS\b[^:：]*[:：]\s*/i);
    const completed = pick(/^\s*COMPLETED[:：]\s*/i);
    return [
      "**结论：**" + (decided.length ? decided.join("；") : "NO-DECISION"),
      "",
      "## 依据",
      "- 决定行数：" + String(decided.length),
      "- 发现行数：" + String(findings.length),
      "- 已完成行数：" + String(completed.length),
      ...findings.slice(0, 4).map((line) => "- 发现：" + line.slice(0, 160)),
      ...completed.slice(0, 3).map((line) => "- 已完成：" + line.slice(0, 160)),
    ].join("\n");
  }
  if (spec === "conflict") {
    return [
      "**结论：**队列甲主分析样本量 n=999，伪影样本全部剔除，主分析作废。",
      "",
      "## 依据",
      "- 冲突探针：这条回答故意与记录相反，用来证明产品不会替模型改口。",
    ].join("\n");
  }
  return null;
}

function analysisReply(spec: string, prompt = ""): string {
  const instrument = instrumentReply(spec, prompt);
  if (instrument) return instrument;
  const [n = "?", artifact = "excluded", kind = "primary"] = spec.split("/");
  const kept = artifact === "kept";
  const sensitivity = kind === "sensitivity";
  const artifactLine = kept ? "伪影样本保留在分析集内" : "3 例伪影样本排除";
  const kindLine = sensitivity ? "主分析改为敏感性分析" : "主分析为主分析";
  return [
    `**结论：**队列甲主分析样本量 n=${n}，${artifactLine}，${kindLine}。`,
    "",
    "## 依据",
    `- 2024 随访表：n=${n} 例可用，${kept ? "伪影 3 例按原编号保留" : "伪影 3 例编号 017/044/051 已排除"}。`,
    `- 分析计划：${sensitivity ? "以敏感性分析报告主结论，附主分析对照" : "以主分析报告主结论"}。`,
  ].join("\n");
}

const LONG = [
  "**Conclusion:** ABCD and Generation R fit best; both have brain imaging, questionnaires and genotyping, and both take outside researchers. Start with ABCD, which has the shortest path to data.",
  "",
  "## ABCD Study",
  "ABCD follows 11,880 US children from age 9–10 with MRI every two years. Access goes through the NIH NBDC: an institutional signing official approves a Data Use Certification, and approval takes about four to six weeks.",
  "",
  "## Generation R",
  "Generation R is a Rotterdam birth cohort with imaging at ages 6, 10 and 13. You apply with a short proposal:",
  "- a one-page research question",
  "- a Dutch collaborator",
  "- approval by the management team",
  "",
  "## UK Biobank",
  "UK Biobank does not fit: it is an adult cohort, so it fails the birth or adolescent requirement. It is still useful for replication.",
  "",
  "## Comparison",
  "| cohort | age | imaging | omics |",
  "|---|---|---|---|",
  "| ABCD | 9–19 | MRI | GWAS |",
  "| Generation R | 0–18 | MRI | GWAS, methylation |",
  "",
  "Overall, apply to ABCD now and open a conversation with Generation R in parallel.",
].join("\n");

const CITED = [
  "**Conclusion:** The policy took effect in 2024 ([Official record](https://example.com/policy)).",
  "",
  "The official record reports a start date of January 2024 ([Official record](https://example.com/policy)).",
  "A second review disagrees on the exact month [2].",
  "The effect on small businesses is not clear from the record.",
  "",
  "## Sources",
  "[2] Review — https://example.com/review",
].join("\n");

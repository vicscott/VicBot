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
        // The management roles: a branch Chair and the Host planning template share this shape.
        const isChair = /^ROLE: (?:chair|plan)$/m.test(text);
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
          // A fixed proposal keeps its number out of the follow-up message being tested.
          const longRemember = /#null:sample-note\b/.test(controlText)
            ? "队列甲主分析样本量 n=44，伪影样本保留在分析集内。"
            : /#null:remember-long=([^\n<#]+)/.exec(controlText)?.[1];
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
        // Only when the environment asked for a measurement reply: unset means every branch below
        // behaves exactly as it did before this existed.
        const xlong = xlongReply();
        const reply =
          isTriage && /#null:triage=(?:empty|ack|status|dispatch:)/.test(triageText)
            ? ""
            : isTriage && /#null:triage=idea\b/.test(triageText)
              ? "null idea reaction."
              : analysisText && !isVerify && !isChair
                ? analysisText
                : xlong && !isVerify && !isChair
                  ? xlong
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

/**
 * Two fixed, very long replies, for measurement runs and nothing else.
 *
 * Off unless `VICBOT_NULL_XLONG` is exactly `a` or `b`. The body is one literal of fixed length and
 * the only difference between the two is the closing paragraph, so a run can hand the engine two
 * answers that share a prefix and differ at the end — without either of them coming from the person's
 * words, and without the default reply changing for anyone who has not set the variable.
 *
 * This is a fixture, not an answer: it says nothing about the task it is attached to.
 */
const XLONG_LINES = [
  "**结论：**本轮为超长回复测量，内容固定，与任务无关；以下小节的编号、口径与措辞均为预置文本。",
  "",
  "## 一、范围",
  "- 这份文本由测试用的固定回复产生，不含任何来自用户输入的内容。",
  "- 每一节都只描述同一件事：一个长度固定的字符串，被完整地保存、截断、取回。",
  "- 小节之间没有依赖关系，任何一段被截掉都不影响其余段落的含义。",
  "",
  "## 二、口径",
  "- 长度以字符计，包含标点与换行，不含围栏标记。",
  "- 摘要以完整正文计算；展示截断不改变摘要。",
  "- 行与行的顺序固定，重复运行得到逐字相同的文本。",
  "",
  "## 三、检查项",
  "- 检查项 A：正文完整时，长度等于正文自身的字符数。",
  "- 检查项 B：正文被截断时，长度等于截断后的字符数，摘要仍是完整正文的摘要。",
  "- 检查项 C：重启之后，长度与摘要都不应变化。",
  "- 检查项 D：两次运行共用同一段前缀，只在结尾处不同。",
  "- 检查项 E：结尾不同意味着摘要不同，但前缀相同意味着肉眼很难分辨。",
  "- 检查项 F：展示层只保留开头的一小段，其余以省略号收束。",
  "- 检查项 G：展示层不参与摘要计算，也不改变运行记录。",
  "- 检查项 H：任何一处失败都不应让这份正文变成另一份正文。",
  "",
  "## 四、记录",
  "- 记录 01：这份正文只用于测量，不进入任何长期知识。",
  "- 记录 02：这条运行结束后，正文仍按运行编号保存。",
  "- 记录 03：任务结果保存的是去掉判决块之后的正文。",
  "- 记录 04：判决块本身很短，但它让原始文本与任务结果长度不同。",
  "- 记录 05：两次运行的前缀完全一致，结尾段落不同。",
  "- 记录 06：结尾段落同样不来自用户输入。",
  "- 记录 07：每次运行只写一行报告，报告是正文的截断展示。",
  "- 记录 08：报告行的长度由展示上限决定，与正文长度无关。",
  "",
  "## 五、复述",
  "- 复述 01：长度、摘要、编号三者互不替代。",
  "- 复述 02：长度告诉你多大，摘要告诉你是不是同一份。",
  "- 复述 03：编号告诉你去哪里把它整份取回。",
  "- 复述 04：展示只回答「我看到了什么」，不回答「原文有多长」。",
  "- 复述 05：把这四件事混为一谈，就会出现「看起来一样、其实不同」的判断。",
  "- 复述 06：反过来，也会出现「长度一样、内容不同」的误认。",
  "",
  "## 六、边角",
  "- 边角 01：标点按全角计一个字符。",
  "- 边角 02：换行计一个字符。",
  "- 边角 03：段落之间保留一个空行。",
  "- 边角 04：正文末尾不加多余空白。",
  "- 边角 05：结尾段落之前保留一个空行。",
  "",
  "## 七、说明",
  "- 本节的每一行都可以被删除而不影响其余小节，这正是长度可调的原因。",
  "- 预置文本的存在只为让「超过某个上限」成为一个可重复的事实。",
  "- 它不代表产品的任何判断，也不构成对任何结论的支持。",
  "- 它不包含数字形式的结论，因此不会被当作对某项决定的陈述。",
  "- 它不引用任何来源，因此不会被当作对某条证据的引用。",
  "",
  "## 八、补充甲",
  "- 补充 01：这一节只为增加长度，内容与前七节同质。",
  "- 补充 02：同一件事换一种说法，长度增加，含义不变。",
  "- 补充 03：把这一段单独拿出来看，它不指向任何具体任务。",
  "- 补充 04：把它放回全文，它只贡献了几十个字符。",
  "- 补充 05：长度是可数的，含义不是。",
  "- 补充 06：因此这里的每一行都只服务于长度这一个目的。",
  "",
  "## 九、补充乙",
  "- 补充 07：这一段同样不引用任何来源，也不陈述任何数字结论。",
  "- 补充 08：它与上下文无关，删掉不会让别的段落失去意义。",
  "- 补充 09：保留它是为了让正文越过某个上限，仅此而已。",
  "- 补充 10：越过上限之后，展示层只会留下开头的一小段。",
  "- 补充 11：那一小段与全文共享同一个开头，因此看起来一样。",
  "- 补充 12：结尾不同则摘要不同，这一点不会因为展示而改变。",
  "",
  "## 十、补充丙",
  "- 补充 13：这一段继续重复同一种结构：一句陈述，一句限定。",
  "- 补充 14：陈述部分固定，限定部分也固定，因此可重复。",
  "- 补充 15：重复运行不会产生新的字符，也不会少一个字符。",
  "- 补充 16：这正是它可以被用来测量长度的原因。",
  "- 补充 17：如果它每次都不同，长度就不再是一个可比的量。",
  "- 补充 18：如果它总是相同，摘要也就失去了区分能力。",
  "",
  "## 十一、补充丁",
  "- 补充 19：所以这份正文刻意做成两段：前缀一致，结尾不同。",
  "- 补充 20：前缀负责让两份看起来一样，结尾负责让摘要不同。",
  "- 补充 21：两者都不来自用户输入，也不随任务变化。",
  "- 补充 22：它们唯一的区别就是最后那几行预置文字。",
  "- 补充 23：这几行文字的长度接近，因此两份正文的长度也接近。",
  "- 补充 24：长度接近而摘要不同，正是需要被区分的场景。",
  "",
  "## 十二、补充戊",
  "- 补充 25：这一段之后还有一段，用来把正文推过上限。",
  "- 补充 26：上限是多少并不重要，重要的是正文确实越过了它。",
  "- 补充 27：越过之后，整份正文仍然按运行编号保存。",
  "- 补充 28：展示层截断它，记录层保留它，两者互不影响。",
  "- 补充 29：把这两层混为一谈，就会得出错误的结论。",
  "- 补充 30：这一段到此为止，下一段仍然同质。",
  "",
  "## 十三、补充己",
  "- 补充 31：最后一段补充，内容与前面保持一致。",
  "- 补充 32：它不引入新的名词，也不引入新的判断。",
  "- 补充 33：它的存在只为让长度落在预期的区间内。",
  "- 补充 34：区间是约数，不是精确值，这一点已经说明过。",
  "- 补充 35：在这之后就是结尾段落，两者之间留一行空行。",
  "- 补充 36：结尾段落决定这一份与另一份的区别。",
  "",
  "## 十四、补充庚",
  "- 补充 37：这一段把正文的长度推到预期的量级。",
  "- 补充 38：量级是约数，具体到个位没有意义。",
  "- 补充 39：重要的是它确实越过了展示上限。",
  "- 补充 40：也确实越过了长期知识的单页正文上限。",
  "- 补充 41：前者决定人看到多少，后者决定沉淀多少。",
  "- 补充 42：两者都不是这份正文能决定的。",
  "- 补充 43：它只提供长度，其余由产品决定。",
  "- 补充 44：产品的决定可以被测量，正文本身不能。",
  "- 补充 45：所以测的是产品的处理，而不是这段文字。",
  "- 补充 46：这句话同样不指向任何具体任务。",
  "- 补充 47：它也不构成对任何结论的支持或反对。",
  "- 补充 48：这一段之后只剩结尾，两者之间一个空行。",
  "- 补充 49：结尾段落很短，但它决定了摘要。",
  "",
  "## 十五、补充辛",
  "- 补充 50：最后一节，用来把长度补到约数上。",
  "- 补充 51：补到之后不再增加，以免越过预期的量级。",
  "- 补充 52：这一段与前面所有段落保持相同的语气。",
  "- 补充 53：它同样不引用、不判断、不指向任何任务。",
  "- 补充 54：它的每一行都可以被删除而不改变含义。",
  "- 补充 55：正因为如此，它才适合用来测量长度。",
  "- 补充 56：到这里，正文的长度已经落在约三千字符的量级上。",
  "- 补充 57：再增加会让它偏离这个量级，因此到此为止。",
];
const XLONG_ENDS: Record<string, string> = {
  a: "## 结尾 A\n- 这是预置的结尾 A：它只说明这份正文到此结束，不涉及任务内容。\n- 结尾 A 与结尾 B 的差别仅在措辞，长度接近。",
  b: "## 结尾 B\n- 这是预置的结尾 B：它同样只说明正文到此结束，不涉及任务内容。\n- 结尾 B 的措辞与结尾 A 不同，因此两份正文的摘要不同，而前缀相同。",
};
const XLONG_BODY = XLONG_LINES.join("\n");

/** The long reply the environment asked for, or null when it asked for none. */
function xlongReply(): string | null {
  const which = process.env.VICBOT_NULL_XLONG;
  if (!which) return null;
  const end = XLONG_ENDS[which];
  return end ? `${XLONG_BODY}\n\n${end}` : null;
}

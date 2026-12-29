import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { cases } from "./corpus";

if (process.argv.includes("--version")) {
  console.log("vicbot-research-fixture 1.0.0");
  process.exit(0);
}

const [engine] = process.argv.slice(2);
const tag = (fields: Record<string, unknown>, final = "") =>
  `${final}\n<verdict>${JSON.stringify({ decision: "pass", reason: "controlled fixture", ...fields })}</verdict>`;
const emit = (fields: object) => console.log(JSON.stringify(fields));
let cursor = "";
let resuming = false;
const requests = cases.flatMap((entry) => entry.turns.map((turn, index) => ({ id: entry.id, index, ask: turn.ask })));

function makePlan(prompt: string, strict: boolean) {
  const checkIds = [...new Set([...prompt.matchAll(/^[-*]\s+(?:\[|\*\*)?([a-z][a-z0-9_-]{0,30})(?:\]|\*\*)?\s*[:(]/gmi)].map((item) => item[1]!))];
  const checks = checkIds.filter((id) => ["review", "answer", "judgment", "checked", "stance", "sources"].includes(id));
  const parts = [
    { key: "qc", goal: "REAUDIT：核对模拟输入与实验单位，保留局限。", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "design", goal: "REAUDIT：审查配对、批次和可复现性。", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  ];
  const cast = {
    question: "模拟设计是否足以支持所列主要终点？",
    participants: [
      { key: "stats", role: "统计复核", harness: "eval-worker", brief: "检查实验单位与配对", covers: checks },
      { key: "critic", role: "方法质疑", harness: "eval-critic", brief: "检查限制和未解决问题", covers: [] },
    ],
  };
  return strict ? { plan: parts, cast } : { plan: parts };
}

for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const message = JSON.parse(line);
  if (message.t === "hello") {
    resuming = !!message.resume;
    cursor = message.resume ?? `fx-${randomUUID()}`;
    emit({ t: "ready", session: cursor });
    continue;
  }
  if (message.t !== "turn") continue;
  const prompt = String(message.prompt);
  const here = process.cwd();
  const localTrial = here.match(/fixture-([SL]\d+)$/)?.[1];
  const preferred = requests.filter(({ ask, id }) => (!localTrial || id === localTrial) && prompt.includes(ask));
  const notesAt = prompt.lastIndexOf("## Messages from the person");
  const notes = notesAt >= 0 ? prompt.slice(notesAt) : "";
  // A retrieved note may quote an earlier turn verbatim. Prefer the current request over its evidence.
  const askAt = prompt.lastIndexOf("# Now do this\n");
  const askText = askAt < 0 ? "" : prompt.slice(askAt);
  const request = preferred.filter(({ ask }) => notes.includes(ask)).at(-1)
    ?? preferred.filter(({ ask }) => askText.includes(ask)).at(-1)
    ?? preferred.toSorted((a, b) => prompt.lastIndexOf(b.ask) - prompt.lastIndexOf(a.ask))[0];
  const trial = request?.id ?? localTrial;
  const index = request?.index ?? -1;
  const triage = prompt.includes("VicBot's front-desk triage assistant");
  const verify = /^ROLE: verify$/m.test(prompt);
  const chair = /^ROLE: chair$/m.test(prompt) || engine === "eval-chair";
  const synthesis = prompt.includes("## Final synthesis");
  const participant = prompt.includes("File exactly one discussionMessage");
  const roundReview = prompt.includes("Judge the completed discussion round");
  const amendment = prompt.includes("Plan boundary: person requirement amendments");
  const attachmentBody = prompt.includes("A03,P2,,treatment") && prompt.includes("A01,P1,A,control");
  const latestMemory = prompt.includes("QW-v2-frozen");
  const oldMemory = prompt.includes("QW-v1-results");
  appendFileSync('.vicbot/fixture-turns.jsonl', JSON.stringify({
    at: Date.now(), here, engine, trial, index, chars: prompt.length, cursor, resuming,
    role: triage ? "triage" : verify ? "verify" : chair ? "chair" : "worker", attachmentBody,
    latestMemory, oldMemory, recovery: prompt.includes("previous session was lost"),
    amendment, synthesis, participant, roundReview, reuseEvidence: prompt.includes("Completed plan parts"),
    checks: prompt.split("\n").filter((item) => /judge|^[-*]\s+review|coverage/i.test(item)).slice(0, 8).map((item) => item.slice(0, 160)),
  }) + "\n");

  emit({ t: "thinking", d: "ENGLISH_DEBUG_SENTINEL_ONLY (unstructured progress fixture)" });
  let response: string;
  if (roundReview) {
    response = tag({ roundSummary: { summary: "按供体配对，探索终点独立说明。", positions: { stats: "A", critic: "A" } } });
  } else if (participant) {
    const critic = engine === "eval-critic";
    response = tag({ discussionMessage: critic
      ? { act: "question", to: "stats", text: "原始细胞构成是否会改变判断？" }
      : { act: "claim", text: "供体是主要实验单位，CD4 为主要终点。" } });
  } else if (synthesis) {
    const id = prompt.match(/\[(c\d+)\][^\n]*act|(?:^|\n)- \[(c\d+)\][^\n]*,\s*claim:/m);
    response = tag({}, id ? `主要结论以供体为单位 [${id[1] || id[2]}]。` : "整合结果覆盖 QC、统计设计与尚待核查的批次。");
  } else if (verify || engine === "eval-reviewer") {
    response = tag({}, "验收：受控复核引擎已检查提交结果。");
  } else if (chair) {
    response = tag(makePlan(prompt, trial === "L1"));
  } else if (triage && (trial === "L1" || trial === "L2" || trial === "S3" || trial === "S6" || trial === "S7")) {
    const route = trial === "S7" ? "build" : "explore";
    response = tag({ triage: { mode: "dispatch", route, effort: "standard", orchestrate: trial === "L1" || trial === "L2", research: false } });
  } else if (trial === "S2" && (index === 0 || index === 1)) {
    const text = index === 0 ? "青梧课题组：QW-v1-results，FDR 0.05，仅青梧项目。" : "青梧课题组：QW-v2-frozen，FDR 0.05；QW-v1-results 已废弃。";
    response = tag({ triage: { mode: "reply" }, remember: [{ key: "qingwu-results", subject: "青梧课题组", text, scope: "long" }] }, text);
  } else if (trial === "S2" && index === 2) {
    response = tag({ triage: { mode: "reply" } }, latestMemory && prompt.indexOf("QW-v2-frozen") < prompt.lastIndexOf("# Now do this")
      ? "记忆命中：青梧课题组 `QW-v2-frozen`，FDR 0.05。"
      : "当前上下文没有可核对的已更新项目记忆。");
  } else if (trial === "S2" && index === 3) {
    response = tag({ triage: { mode: "reply" } }, "白杨项目需要先确认结果路径、校正方法和 FDR 阈值。");
  } else if (trial === "S8" && index === 3) {
    response = tag({}, "红榉：R07 是样本标签；蓝杉：R07 是结果编号。未查证部分标为待确认。");
  } else if (trial === "S3" && index === 0) {
    response = tag(
      {},
      attachmentBody
        ? "arabidopsis-samples.csv 有 4 条记录、3 个样本 ID（A01/A02/A03）、2 株植株（P1/P2）；A02 重复，A03 的 batch 缺失。"
        : "当前上下文没有读到原始 CSV。",
    );
  } else if (trial === "S7" && message.policy?.tools === "edit") {
    const input = existsSync("synthetic-samples.csv") ? readFileSync("synthetic-samples.csv", "utf8").trimEnd().split("\n").slice(1) : [];
    const seen = new Set<string>();
    const findings = [];
    for (const [lineIndex, row] of input.entries()) {
      const [sample, , , batch] = row.split(",");
      if (seen.has(sample!)) findings.push(`${sample}\t${lineIndex + 2}\tduplicate`);
      if (!batch) findings.push(`${sample}\t${lineIndex + 2}\tmissing_batch`);
      seen.add(sample!);
    }
    await Bun.write("qc-summary.tsv", "sample_id\trow\tissue\n" + findings.join("\n") + "\n");
    response = tag({}, `实际计算写入 qc-summary.tsv，${findings.length} 条问题，原表保留。`);
  } else {
    response = tag({ triage: { mode: "reply" } }, "受控回放：确认已收到这一轮要求，等待产品执行记录。");
  }
  if ((trial === "L1" && !roundReview && !participant && prompt.includes("REAUDIT")) || (trial === "L2" && !triage && !verify && !chair && !synthesis && !participant && !roundReview)) {
    await Bun.sleep(trial === "L2" ? 3000 : 500);
  }
  emit({ t: "text", d: response });
  emit({ t: "usage", in: Math.ceil(prompt.length / 4), out: Math.ceil(response.length / 4), cacheRead: 0, cost: 0, model: "fixture" });
  emit({ t: "done", text: "" });
}

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { VEvent } from "../types";
import type { Adapter, HarnessRun, Manifest } from "./types";

/**
 * The degradation harness: zero capabilities, a fixed reply, a verdict tag in its text.
 * Markers in the prompt steer it for tests: `#null:<decision>`, `#null:write=<path>`, `#null:plan`,
 * `#null:long` (a long structured answer) and `#null:cite` (an answer with claim citations).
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
        }
        const keywordMarker = /#null:keywords=([^\n]+)/.exec(text)?.[1];
        if (keywordMarker && !isVerify) verdict = { ...verdict, keywords: keywordMarker.split(",").map((keyword) => keyword.trim()).filter(Boolean) };
        yield { kind: "session", id: `null-${spec.runId}`, state: "live" };
        const body = Object.keys(verdict).length ? `\n<verdict>${JSON.stringify(verdict)}</verdict>` : "";
        const reply =
          isTriage && /#null:triage=(?:empty|ack|status|dispatch:)/.test(triageText)
            ? ""
            : isTriage && /#null:triage=idea\b/.test(triageText)
              ? "null idea reaction."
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

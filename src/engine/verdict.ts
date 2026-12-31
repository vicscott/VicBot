import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { LIMITS } from "../config";
import { DECISIONS, EFFORTS, ROUTES, type Brief, type PlanItem, type Verdict, type VerdictSource } from "../types";
import { normalizeDiscussionCast, normalizeDiscussionMessage, normalizeDiscussionRoundSummary } from "./discussion";
import { normalizeKeywords } from "./lexicon";
import { normalizeTriage } from "./triage";
import { readCoverage } from './delivery-coverage';
import { stripVerdictMarkers } from "../answer/presentation";

export const VERDICT_PATH = ".vicbot/verdict.json";

const cap = (v: unknown, n: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
const list = (v: unknown, n: number, each = 300): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, n).map((x: string) => x.slice(0, each)) : []);

export function parseBrief(v: unknown): Brief | undefined {
  if (!v || typeof v !== "object") return undefined;
  const b = v as Record<string, unknown>;
  // Missing optional legacy fields are normalized. Never shorten a path, acceptance
  // condition or restriction to make a handoff fit the wire budget.
  if (typeof b.goal !== 'string' || b.goal.trim().length > 600 ||
      (b.done_when != null && (typeof b.done_when !== 'string' || b.done_when.trim().length > 400))) return undefined;
  for (const values of [b.constraints,b.artifacts]) {
    if (values != null && (!Array.isArray(values) || values.length > 10 ||
      values.some(item => typeof item !== 'string' || !item.trim() || item.length > 200))) return undefined;
  }
  const goal = cap(b.goal, 600);
  if (!goal) return undefined;
  const brief: Brief = {
    goal,
    done_when: cap(b.done_when, 400) ?? "",
    constraints: list(b.constraints, 10, 200),
    artifacts: list(b.artifacts, 10, 200),
    tried: list(b.tried, 10, 200),
    open_questions: list(b.open_questions, 10, 200),
    ...(b.browser === true ? { browser: true } : {}),
  };
  while (JSON.stringify(brief).length > LIMITS.briefChars) {
    const longest = (["tried", "open_questions"] as const).find((k) => brief[k].length);
    if (!longest) return undefined;
    brief[longest].pop();
  }
  return brief;
}

function parsePlan(v: unknown): PlanItem[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.slice(0, LIMITS.planChildren + 2).flatMap((x): PlanItem[] => {
    const p = (x ?? {}) as Record<string, unknown>;
    const key = cap(p.key, 24);
    const goal = cap(p.goal, 1200);
    if (!key || !goal) return [];
    const route = ROUTES.includes(p.route as never) ? (p.route as PlanItem["route"]) : "explore";
    const effort = EFFORTS.includes(p.effort as never) ? (p.effort as PlanItem["effort"]) : "standard";
    const covers = Array.isArray(p.covers)
      ? [...new Set(p.covers.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 200))]
      : [];
    return [
      {
        key,
        goal,
        route,
        effort,
        dependsOn: list(p.dependsOn, 6, 24),
        artifacts: list(p.artifacts, 10, 200),
        ...(covers.length ? { covers } : {}),
        ...(p.previousPart != null ? { previousPart: typeof p.previousPart === 'string' && p.previousPart.length <= 24 ? p.previousPart : '' } : {}),
        ...(p.web === true ? { web: true } : {}),
        ...(p.browser === true ? { browser: true } : {}),
      },
    ];
  });
}

/** Validates and caps every field. Returns null when the decision or reason is missing. */
export function normalize(raw: unknown): Verdict | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (!DECISIONS.includes(v.decision as never)) return null;
  // A complete handoff already states its purpose in the brief. Never infer a
  // successful completion or authorize an operation from free-form prose.
  const reason = cap(v.reason, LIMITS.verdictReason) ?? (v.decision === "handoff" && ROUTES.includes(v.route as never)
    ? cap(parseBrief(v.brief)?.goal, LIMITS.verdictReason) : undefined);
  if (!reason) return null;
  const out: Verdict = { decision: v.decision as Verdict["decision"], reason };
  if (Object.hasOwn(v,'communication')) out.communication = v.communication;
  // Some reviewers close coverage one brace early. Accept a single explicit
  // missing list in either position, never infer an empty list or merge two.
  const nested = v.coverage;
  const coverage = !Object.hasOwn(v, 'missing') ? readCoverage(nested)
    : nested && typeof nested === 'object' && !Array.isArray(nested) && !Object.hasOwn(nested, 'missing')
      ? readCoverage({ ...nested, missing: v.missing })
      : undefined;
  if (coverage) out.coverage = coverage;
  const ask = cap(v.ask, LIMITS.verdictAsk);
  if (ask) out.ask = ask;
  const brief = parseBrief(v.brief);
  if (brief) out.brief = brief;
  if (ROUTES.includes(v.route as never)) out.route = v.route as Verdict["route"];
  if (Array.isArray(v.findings))
    out.findings = v.findings.slice(0, LIMITS.findings).map((f) => {
      const r = (f ?? {}) as Record<string, unknown>;
      return { title: cap(r.title, 200) ?? "", severity: cap(r.severity, 20) ?? "info", evidence: cap(r.evidence, 600) ?? "" };
    });
  if (v.stateProposal !== undefined) out.stateProposal=v.stateProposal;
  if (Array.isArray(v.remember))
    out.remember = v.remember.slice(0, 10).flatMap((m) => {
      const r = (m ?? {}) as Record<string, unknown>;
      const key = cap(r.key, 120);
      const text = cap(r.text, 2000);
      const visibility = r.visibility === "global" ? ("global" as const) : r.visibility === "project" ? ("project" as const) : undefined;
      return key && text
        ? [{
            key,
            text,
            scope: r.scope === "long" ? ("long" as const) : ("short" as const),
            subject: cap(r.subject, 120),
            ...(visibility ? { visibility } : {}),
            ...(cap(r.project, 80) ? { project: cap(r.project, 80) } : {}),
            ...(r.area === "research" || r.area === "life" || r.area === "general" ? { area: r.area } : {}),
            ...(r.recall === false ? { recall: false } : {}),
          }]
        : [];
    });
  const wake = v.wake as Record<string, unknown> | undefined;
  if (wake && typeof wake.afterMinutes === "number" && wake.afterMinutes > 0) out.wake = { afterMinutes: Math.min(wake.afterMinutes, 7 * 24 * 60), note: cap(wake.note, 500) ?? "follow up" };
  const plan = parsePlan(v.plan);
  if (plan?.length) {
    out.plan = plan;
    if (v.exchanges!==undefined) out.exchanges=v.exchanges as Verdict['exchanges'];
    const brief=v.description as Record<string,unknown>|undefined;
    const goal=cap(brief?.goal,1200);
    if(brief && goal){
      const list=(key:string):string[]=>Array.isArray(brief[key])?brief[key].slice(0,12).flatMap(value=>cap(value,500)??[]):[];
      out.description={goal,requirements:list('requirements'),assumptions:list('assumptions'),constraints:list('constraints'),questions:list('questions'),deliverables:list('deliverables'),acceptance:list('acceptance')};
    }
  }
  const cast = normalizeDiscussionCast(v.cast);
  if (cast) out.cast = cast;
  const discussionMessage = normalizeDiscussionMessage(v.discussionMessage);
  if (discussionMessage) out.discussionMessage = discussionMessage;
  const roundSummary = normalizeDiscussionRoundSummary(v.roundSummary);
  if (roundSummary) out.roundSummary = roundSummary;
  const keywords = normalizeKeywords(v.keywords);
  if (keywords.length) out.keywords = keywords;
  const policy = cap(v.policy, 4000);
  if (policy) out.policy = policy;
  const triage = normalizeTriage(v.triage);
  if (triage) out.triage = triage;
  if (out.decision === "human" && !out.ask) out.ask = out.reason.slice(0, LIMITS.verdictAsk);
  return out;
}

export function verdictFile(cwd: string): string {
  return join(resolve(cwd), VERDICT_PATH);
}

/** Removes a stale verdict before a run starts, so only this run's file counts. */
export function clearVerdict(cwd: string): void {
  const file = verdictFile(cwd);
  mkdirSync(join(resolve(cwd), ".vicbot"), { recursive: true });
  if (existsSync(file)) rmSync(file);
}

export function readVerdict(cwd: string | null, since: number, finalText: string | null): { verdict: Verdict | null; source: VerdictSource; note?: string } {
  if (cwd === null) return fromTag(finalText, "read-only shared workspace requires a verdict tag");
  const file = verdictFile(cwd);
  if (existsSync(file) && statSync(file).mtimeMs >= since - 1000) {
    try {
      const v = normalize(JSON.parse(readFileSync(file, "utf8")));
      if (v) return { verdict: v, source: "file" };
      return fromTag(finalText, "verdict.json was invalid");
    } catch {
      return fromTag(finalText, "verdict.json was not JSON");
    }
  }
  return fromTag(finalText, "no verdict.json");
}

// Review-only framing repair. A complete JSON object can have a redundant
// closing delimiter or an escaped slash on the closing tag. Never create missing fields,
// accept untagged text, alter a verdict file, or skip coverage validation.
export function readReviewVerdict(cwd:string|null,since:number,text:string|null) {
  const read=readVerdict(cwd,since,text);
  if(read.verdict || !text || !text.trim().startsWith('<verdict>')) return read;
  const escaped=text.trim().endsWith('<\\/verdict>');
  if(!escaped && !text.trim().endsWith('</verdict>')) return read;
  const raw=text.trim().slice(9,escaped?-11:-10).trim();
  const suffix=escaped ? '' : ['</coverage>}', '</coverage>', '}'].find(end=>raw.endsWith('}'+end));
  if(suffix===undefined || !raw.startsWith('{') || raw.includes('<verdict>') || raw.includes('</verdict>')) return read;
  try {
    const verdict=normalize(JSON.parse(raw.slice(0,raw.length-suffix.length)));
    if(verdict?.coverage && (verdict.decision==='pass'||verdict.decision==='fail'))
      return {verdict,source:'tag' as const,note:escaped?'Unescaped the review closing tag.':`Removed a redundant ${suffix} after the complete review object.`};
  } catch { /* other malformed payloads remain unverified */ }
  return read;
}

function fromTag(text: string | null, why: string): { verdict: Verdict | null; source: VerdictSource; note?: string } {
  const matches = [...(text ?? "").matchAll(/<verdict>([\s\S]*?)<\/verdict>/g)];
  const last = matches.at(-1)?.[1];
  if (last) {
    try {
      const v = normalize(JSON.parse(last.trim()));
      if (v) return { verdict: v, source: "tag", note: `${why}; used the <verdict> tag` };
    } catch {}
  }
  return { verdict: null, source: "missing", note: why };
}

/**
 * Strips the verdict tag, a leaked inline verdict phrase (for example `` `verdict: pass` `` or
 * `verdict: pass（部分完成）`) and harness directives such as `::browser-complete{...}`.
 *
 * Fenced code is kept: a person who asked what the protocol looks like must still see the quotation.
 * Protocol blocks themselves are handled by `sanitizeDeliveredText`, which knows whether the request
 * was about the protocol.
 */
export function stripVerdict(text: string): string {
  return stripVerdictMarkers(text ?? "");
}

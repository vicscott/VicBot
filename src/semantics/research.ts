/**
 * The research shape the semantic decision returns and the host re-validates.
 *
 * The plan names the evidence layout; sub-questions are copied from the person's explicit list,
 * never inferred from prose. The service bounds the output structurally; the engine only fans out
 * a general plan when there are two or three substantive sub-questions, so a malformed detail
 * degrades to the ordinary single-evidence plan instead of changing or blocking the request.
 */

export const SEMANTIC_RESEARCH_PLANS = ["general", "comparison", "quantitative"] as const;
export type SemanticResearchPlan = (typeof SEMANTIC_RESEARCH_PLANS)[number];

export interface SemanticResearchRouting {
  plan: SemanticResearchPlan;
  /** Explicit sub-questions in the person's own words; an empty list means none were named. */
  subquestions: string[];
}

/** The service accepts a bounded list; the host requires exactly two or three to fan out. */
export const SEMANTIC_RESEARCH_MAX_SUBQUESTIONS = 8;
export const RESEARCH_FANOUT_MIN_SUBQUESTIONS = 2;
export const RESEARCH_FANOUT_MAX_SUBQUESTIONS = 3;
export const RESEARCH_SUBQUESTION_MIN_CHARS = 6;
export const RESEARCH_SUBQUESTION_MAX_CHARS = 300;

const URL = /https?:\/\//i;
const SUBSTANTIVE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * One sub-question must be a bounded phrase, not a source entry or a bare word. This is a
 * structural check on an already-decided value; it does not decide whether the person asked for a
 * research plan or what language they used.
 */
export function validResearchSubquestion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").replace(/^[-–—•]\s+/, "").trim();
  if (text.length < RESEARCH_SUBQUESTION_MIN_CHARS || text.length > RESEARCH_SUBQUESTION_MAX_CHARS) return null;
  if (URL.test(text)) return null;
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words < 2 && !SUBSTANTIVE_SCRIPT.test(text)) return null;
  return text;
}

/** Validate a general-plan fan-out; any other count or a bad item means no fan-out. */
export function validResearchFanout(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length < RESEARCH_FANOUT_MIN_SUBQUESTIONS || raw.length > RESEARCH_FANOUT_MAX_SUBQUESTIONS) return null;
  const items: string[] = [];
  for (const item of raw) {
    const clean = validResearchSubquestion(item);
    if (!clean) return null;
    items.push(clean);
  }
  return items;
}

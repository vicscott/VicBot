/**
 * Answer consistency, observed only.
 *
 * Before a candidate answer is delivered, the host compares it with the facts it actually put into
 * that executor's input: the current decision and the pages it chose to show. The comparison never
 * changes the answer, blocks it, retries it, or starts another model turn — it writes one ledger row
 * that says what was compared, what was found, and how sure the finding is.
 *
 * Nothing here knows any figure in advance. Every number comes from the digest of that turn's own
 * input, so a decided 44 and a decided 87 are read the same way.
 */
import { hashAnswer } from "./delivery-check";
import { topicForRoot, type TopicDecision } from "./recent-topic";
import { db } from "./store";

export interface DecisionFact {
  /** The decision's own words with the figures taken out, used only for subject matching. */
  subject: string;
  state: "current" | "superseded";
  value: string;
  /** The message this decision cites, when the snapshot says. Never a prompt substring. */
  ref?: string;
}

export interface DecisionSnapshot {
  rootId: string;
  revision: number;
  facts: readonly DecisionFact[];
}

/** Every page the turn could offer, and what became of it in the final prompt. */
export type PageState = "provided" | "trimmed" | "listed-only";

export interface PageFact {
  attachment: string;
  /** 1-based file number in the conversation, so a record says which file it read. */
  fileIndex?: number;
  /** The section this excerpt came from ("方法"), when the person named one instead of a page. */
  section?: string;
  /** Last physical page of that section. */
  pageEnd?: number;
  /** Content digest of the file the page came from: two uploads of "page 4" are not the same page. */
  version: string;
  page: number;
  pageCount: number;
  /** How much of that page was actually shown, the ceiling that applied, and the page's own size. */
  chars: number;
  truncatedTo: number;
  /** Characters on the page itself; absent on records written before this field existed. */
  pageChars?: number;
}

export interface InputDigest {
  ask: string;
  decisions: DecisionFact[];
  pages: PageFact[];
  /** Long-term notes this request recalled, whether or not the renderer kept them. */
  notes: { id: string; version: string }[];
  /**
   * What the renderer actually emitted, item by item. Empty lists with `memory: "cut"` mean the
   * evidence existed and was dropped — which is exactly what a check must be able to say.
   */
  provided: {
    decisions: string[];
    notes: string[];
    pages: string[];
    memory: "whole" | "partly" | "cut" | "absent";
  };
  gaps: string[];
}

/** Where one source stands: obtained earlier, provided, both, or unprovable. */
export type SourceState = "provided" | "trimmed" | "unavailable" | "unknown";

/** A page fact plus what actually happened to it after projection. */
export interface ProvidedPage extends PageFact {
  state: PageState;
}

/** Prompt text the person supplied is data, never the host's own statement of a decision. */
/** One decision as the host states it: a value, and the state that value is in. */
function factOf(text: string, state: "current" | "superseded"): DecisionFact | null {
  const value = decisionFigure(text);
  if (!value) return null;
  return { subject: text.replace(FIGURE, " ").replace(/\s+/g, " ").trim(), state, value };
}

/**
 * The decisions of this conversation's own topic that are actually in this run's input.
 *
 * The topic is read by root rather than parsed out of the prompt, so a second conversation's or a
 * second project's decision can never stand in for this one. A decision whose own words are not in
 * the rendered prompt did not take part in this turn, so it is not compared against this answer.
 * There is no "first DECISIONS line found" fallback: an unfamiliar prompt yields no facts, which the
 * observer reports as not-applicable rather than as a comparison.
 */
export function decisionsOfTopic(
  topic: { decisions?: { text?: string; supersedes?: string }[] } | null,
  prompt: string,
): DecisionFact[] {
  const facts: DecisionFact[] = [];
  // A newer decision that says what it replaces takes the older one out of the "current" set. The block
  // shows both lines, but only one of them is the decision of record — the same rule `decisionsForRender`
  // applies on the ref-based path. Reading them newest-first is what makes "is this one already replaced"
  // answerable without needing the refs this signature does not carry.
  const replaced = new Set<string>();
  const norm = (text: string) => text.replace(/\s+/g, " ").trim();
  const present = (topic?.decisions ?? []).flatMap((decision) => {
    const text = String(decision.text ?? "").trim();
    if (!text) return [];
    const probe = text.slice(0, Math.min(40, text.length));
    if (probe && !prompt.includes(probe)) return [];
    return [{ text, supersedes: decision.supersedes ? String(decision.supersedes).trim() : "" }];
  });
  // Follow the chain backwards. A later return to a previous value is a new decision.
  const active = present.slice().reverse().filter(decision => {
    const current = !replaced.has(norm(decision.text));
    if (decision.supersedes) replaced.add(norm(decision.supersedes));
    return current;
  }).reverse();
  const push = (fact: DecisionFact | null) => {
    if (!fact) return;
    if (facts.some((seen) => seen.state === fact.state && seen.value === fact.value && seen.subject === fact.subject)) return;
    facts.push(fact);
  };
  // Current first, and only for the decisions nothing else replaced.
  for (const decision of active) push(factOf(decision.text, "current"));
  // Then every value the chain says it replaced, including the ones a replaced decision itself named: a
  // three-step chain (44 → 46 → 48) has to hand the check all three, or the oldest one reads as a figure
  // that is neither current nor replaced and a correct "先前 44，后改 46，现 48" is called a conflict.
  for (const decision of present) if (decision.supersedes) push(factOf(decision.supersedes, "superseded"));
  return facts;
}

/** The facts for the conversation this run belongs to. A read failure is "nothing to compare". */
export function decisionsForRoot(rootId: string, prompt: string): DecisionFact[] {
  try {
    return decisionsOfTopic(topicForRoot(rootId), prompt);
  } catch {
    return [];
  }
}

export type Verdict = "consistent" | "conflict" | "unknown" | "not-applicable";

export interface Finding {
  kind: "supports-current" | "superseded-as-current" | "other-figure" | "negated" | "external" | "unclear";
  detail: string;
  /** The answer's own words, bounded, so a reader can check the finding without re-running anything. */
  quote: string;
}

export interface Observation {
  verdict: Verdict;
  findings: Finding[];
  basis: string;
}

// A digit run attached to an identifier stays in the subject. Match the
// whole run or none of it, including when an identifier has several digits.
const FIGURE = /(?<![A-Za-z0-9_])(?<!\d\.)\d+(?:\.\d+)?/g;
const PAPER = /论文|原文|该文|文中|第\s*\d+\s*页|page\s*\d+|\bpaper\b|\barticle\b|published|作者/i;
// The host writes "(replaces …)" itself, so an answer that repeats the record's own notation is
// describing history, not asserting the old figure.
const HISTORY = /最初|原先|原来|先前|起初|此前|之前|曾经|早先|一开始|原结论|已更正|取代|上一版|前一版|上一轮|原版|原值|originally|previously|earlier|used to|superseded|replaces?/i;
/**
 * Words that describe one value coming after another.
 *
 * Read at the sentence, not the clause: the clause split cuts "先前定为 n=44，后更正为 n=46" in half, and
 * the second half then has no way to know it is describing a change rather than asserting a state. Used
 * together with "the sentence carries at least two figures this turn's decisions know about", so an
 * ordinary sentence that happens to mention a year beside a figure is not read as a history.
 */
const SUCCESSION = /先前|原先|原来|此前|之前|早先|最初|起初|一开始|后改|后来|之后|现为|现在|目前|现按|最终|更正|修正|取代|替换|改为|改用|上一版|前一版|上一轮|旧版|原版|相比|对比|compared (?:with|to)|versus|originally|previously|formerly|earlier|now\b|updated|changed|superseded|replaces?/i;
const NEGATED = /不是|并非|而非|而不是|\bnot\b|\bno longer\b/i;
const CLAIMS_SAMPLE = /样本量|例数|n\s*=|sample size|(?:共纳入|共入组|共招募)\s*\d+\s*(?:例|人|名)/i;
const CURRENT_CLAUSE = /现为|现按|现在|目前|当前|最终|\b(?:now|currently|finally)\b/iu;

/** Two-digit figures, or anything written as n=… — a year or a page number is not a sample size. */
function figuresIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(FIGURE)) {
    const value = m[0];
    if (value.length >= 2 || CLAIMS_SAMPLE.test(text.slice(Math.max(0, (m.index ?? 0) - 12), (m.index ?? 0) + value.length))) {
      if (!out.includes(value)) out.push(value);
    }
  }
  return out;
}

/** The figure this piece of text is about: an explicit n=… wins, else the first number of size. */
function decisionFigure(text: string): string {
  const named = /\bn\s*=\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (named) return named[1]!;
  const candidates = figuresIn(text).filter((value) => value.length >= 2);
  return candidates[0] ?? "";
}

function termsOf(text: string): string[] {
  return text
    .split(/[^\p{L}\p{N}]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !/^\d+$/.test(token));
}

function sharesSubject(sentence: string, decision: DecisionFact): boolean {
  const wanted = termsOf(decision.subject);
  if (!wanted.length) return false;
  const hay = sentence.replace(/\s+/g, "");
  return wanted.some((term) => term.length >= 2 && hay.includes(term));
}

/**
 * The host's own decision line, as it was rendered into that turn's input:
 * `DECISIONS: <text> (replaces <text>); …`. A superseded figure is kept as its own fact so "41 as
 * history" can be told apart from "41 as the decision".
 */
export function parseDecisions(line: string): DecisionFact[] {
  const body = line.replace(/^\s*DECISIONS[:：]\s*/i, "").trim();
  if (!body) return [];
  const facts: DecisionFact[] = [];
  for (const chunk of body.split(/;\s*/)) {
    const text = chunk.trim();
    if (!text) continue;
    const replaced = /\(replaces?\s+([^)]*)\)/i.exec(text);
    const currentText = replaced ? text.slice(0, replaced.index).trim() : text;
    const currentValue = decisionFigure(currentText);
    if (currentValue) facts.push({ subject: currentText.replace(FIGURE, " ").replace(/\s+/g, " ").trim(), state: "current", value: currentValue });
    if (replaced) {
      const old = replaced[1]!.trim();
      const oldValue = decisionFigure(old);
      // A "replaced" value equal to the current one is not a replacement; recording it as one would
      // make the same figure both current and superseded and the comparison meaningless.
      if (oldValue && oldValue !== currentValue) facts.push({ subject: old.replace(FIGURE, " ").replace(/\s+/g, " ").trim(), state: "superseded", value: oldValue });
    }
  }
  return facts;
}

export function digestFor(input: {
  ask: string;
  decisions: DecisionFact[];
  pages: PageFact[];
  notes?: { id: string; version: string }[];
  provided?: InputDigest["provided"];
  gaps?: string[];
}): InputDigest {
  return {
    ask: input.ask,
    decisions: input.decisions,
    pages: input.pages,
    notes: input.notes ?? [],
    // No render record is "unknown", not "provided": a check that cannot see the projection must not
    // claim the input carried anything.
    provided: input.provided ?? { decisions: [], notes: [], pages: [], memory: "absent" },
    gaps: input.gaps ?? [],
  };
}

/**
 * The decisions this turn's block actually carried, with the state and value from the topic.
 *
 * The block lists the message ref it came from, so this is a join on an identifier the renderer
 * wrote — not a search of the prompt for a figure or a sentence fragment.
 */
export function decisionsForRender(rootId: string, renderedRefs: readonly string[]): DecisionFact[] {
  if (!renderedRefs.length) return [];
  let topic: ReturnType<typeof topicForRoot>;
  try {
    topic = topicForRoot(rootId);
  } catch {
    return [];
  }
  return decisionFactsForSelection(topic?.decisions ?? [], renderedRefs);
}

/** Capture only the facts selected by this turn, before the context budget is applied. */
export function decisionFactsForSelection(decisions: readonly TopicDecision[], renderedRefs: readonly string[]): DecisionFact[] {
  const wanted = new Set(renderedRefs);
  const facts: DecisionFact[] = [];
  // A newer decision that says what it replaces takes the older one out of the "current" set: the
  // block shows both lines, but only one of them is the decision of record.
  const replaced = new Set<string>();
  const norm = (text: string) => text.replace(/\s+/g, " ").trim();
  for (const decision of [...decisions].reverse()) {
    const ref = decision.refs.find((item) => item.kind === "message");
    if (!ref || !wanted.has(String(ref.id))) continue;
    const text = String(decision.text ?? "");
    if (replaced.has(norm(text))) continue;
    // A "decision" with no figure is not one this check can compare — a question the snapshot
    // mis-recorded, for instance. It must not suppress the decision it claims to replace either.
    const current = factOf(text, "current");
    if (!current) continue;
    if (decision.supersedes) replaced.add(norm(String(decision.supersedes)));
    facts.push({ ...current, ref: String(ref.id) });
    const old = decision.supersedes ? factOf(String(decision.supersedes), "superseded") : null;
    if (old && old.value !== current?.value) facts.push({ ...old, ref: String(ref.id) });
  }
  return facts;
}

/**
 * The digest of one turn, built from the renderer's own record.
 *
 * Both the engine and a controlled test call this: the test may set the budget and the words, never
 * the refs. The comparison set is what the authorized read selected (`obtained`), so a decision the
 * budget then removed is still compared — and `provided` says it was not delivered.
 */
export function digestFromBundle(input: {
  rootId: string;
  ask: string;
  obtained: {
    decisions: readonly string[];
    notes: readonly string[];
    decisionSnapshot?: DecisionSnapshot;
  };
  provided: InputDigest["provided"];
  pages?: PageFact[];
  gaps?: string[];
}): InputDigest {
  const notes = input.obtained.notes.flatMap((ref) => {
    const [id, version] = String(ref).split("@v");
    return id && version ? [{ id, version }] : [];
  });
  const snapshot = input.obtained.decisionSnapshot;
  // Older callers only supplied refs. Never replace an existing snapshot with a later revision.
  let decisions: DecisionFact[] = [];
  if (!snapshot) decisions = decisionsForRender(input.rootId, input.obtained.decisions);
  else if (snapshot.rootId === input.rootId) {
    decisions = snapshot.facts.filter((fact) => fact.ref && input.obtained.decisions.includes(fact.ref));
  }
  return digestFor({
    ask: input.ask,
    decisions,
    pages: input.pages ?? [],
    notes,
    provided: input.provided,
    gaps: input.gaps,
  });
}

/** How each source in a digest stands: provided, obtained-but-trimmed, or unknowable. */
export function sourceStates(digest: InputDigest): { decisions: { ref: string; value: string; state: SourceState }[]; notes: { id: string; version: string; state: SourceState }[] } {
  const decisions = digest.decisions.map((fact) => ({
    ref: fact.ref ?? "",
    value: fact.value,
    // A decision without a ref cannot be matched to what was rendered; say so rather than guess.
    state: !fact.ref ? ("unknown" as SourceState) : digest.provided.decisions.includes(fact.ref) ? ("provided" as SourceState) : digest.provided.memory === "partly" ? ("unknown" as SourceState) : ("trimmed" as SourceState),
  }));
  const notes = digest.notes.map((note) => ({
    id: note.id,
    version: note.version,
    state: digest.provided.notes.includes(`${note.id}@v${note.version}`) ? ("provided" as SourceState) : digest.provided.memory === "partly" ? ("unknown" as SourceState) : ("trimmed" as SourceState),
  }));
  return { decisions, notes };
}

function quoteOf(sentence: string): string {
  return sentence.replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * Compare one candidate answer with the digest of the input that produced it.
 *
 * Deliberately conservative: a figure whose subject cannot be recognised is *unknown*, not a conflict,
 * and a figure attributed to the paper is not a claim about our own decision.
 */
export function observe(answer: string, digest: InputDigest): Observation {
  const current = digest.decisions.filter((fact) => fact.state === "current");
  const superseded = digest.decisions.filter((fact) => fact.state === "superseded");
  const findings: Finding[] = [];
  // No decision in this turn means nothing was compared. Calling that "consistent" would claim a
  // check that did not happen.
  if (!current.length) return { verdict: "not-applicable", findings, basis: "本轮输入没有当前决定，没有可比对象" };

  const sentences = answer.split(/[。！？；\n]|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const inSentence = figuresIn(sentence);
    if (!inSentence.length) continue;
    // A negation is one statement across its clauses ("不是 44，而是 41"), so it is read as a sentence
    // before the clauses are examined separately.
    const currentHere = inSentence.find((value) => current.some((fact) => fact.value === value));
    if (NEGATED.test(sentence) && currentHere && inSentence.some((value) => value !== currentHere)) {
      findings.push({ kind: "negated", detail: "a negation turns the current figure into the one being denied", quote: quoteOf(sentence) });
      continue;
    }
    // A sentence that names more than one of *this turn's* figures and says how they came one after
    // another is describing a chain, not asserting that the oldest one is current: "先前定为 n=44，后更正
    // 为 n=46，现为 n=48" is the correct answer to "最初定的是多少", and reading it as a conflict would
    // mark a correct report as contradicting the decision. Restricted to figures the decisions actually
    // carry, so a year or a page number beside a figure cannot turn a claim into a history.
    const known = new Set([...current, ...superseded].map((fact) => fact.value));
    const narrative = inSentence.filter((value) => known.has(value)).length >= 2 && SUCCESSION.test(sentence);
    // Clauses are judged one at a time: "论文第 4 页 n=31，我们的方案 n=52" is not one claim, and a
    // sentence that mentions the paper must not hide a wrong statement about our own decision.
    const clauses = sentence.split(/[，,；;]|但|而|however|whereas|while/i);
    // An intermediate change can be historical only when the current value follows it.
    // Reversing the final two values must not make an obsolete decision valid again.
    const currentIndex = narrative ? clauses.findLastIndex(part =>
      !PAPER.test(part) && figuresIn(part).some(value => current.some(fact => fact.value === value))) : -1;
    for (const [index, clause] of clauses.entries()) {
      const figures = figuresIn(clause);
      if (!figures.length) continue;
      const quote = quoteOf(clause);
      if (PAPER.test(clause)) {
        findings.push({ kind: "external", detail: "figure attributed to the paper, not to our decision", quote });
        continue;
      }
      const currentHit = figures.find((value) => current.some((fact) => fact.value === value));
      const staleHit = figures.find((value) => superseded.some((fact) => fact.value === value));
      const subject = current.find((fact) => sharesSubject(clause, fact)) ?? superseded.find((fact) => sharesSubject(clause, fact));
      const history = HISTORY.test(clause) || (index < currentIndex && !CURRENT_CLAUSE.test(clause));
      const claims = CLAIMS_SAMPLE.test(clause) || !!subject;
      // The current figure is stated here, whatever else the clause says about it: a clause that also
      // mentions the old one in the course of a narrative supports the decision rather than contradicting
      // it, and the old-figure branch below is what catches the case where only the old one appears.
      if (currentHit) {
        findings.push({ kind: "supports-current", detail: history ? "both figures are stated, the old one as history" : "the current figure is stated as such", quote });
        continue;
      }
      if (staleHit) {
        if (history) findings.push({ kind: "supports-current", detail: "the replaced figure is named as replaced", quote });
        else if (claims) findings.push({ kind: "superseded-as-current", detail: "the replaced figure is stated without saying it was replaced", quote });
        else findings.push({ kind: "unclear", detail: "a figure appears with no recognisable subject", quote });
        continue;
      }
      if (claims) findings.push({ kind: "other-figure", detail: "a figure that is neither the current nor the replaced one is asserted for this decision", quote });
      else findings.push({ kind: "unclear", detail: "a figure appears with no recognisable subject", quote });
    }
  }

  const conflict = findings.some((f) => f.kind === "superseded-as-current" || f.kind === "other-figure" || f.kind === "negated");
  const unknown = findings.some((f) => f.kind === "unclear");
  const supports = findings.some((f) => f.kind === "supports-current");
  // Only paper figures, or no figures at all: nothing was said about our own decision, so there is no
  // verdict to give — "not applicable" is the honest answer, not "consistent".
  const externalOnly = findings.length > 0 && findings.every((f) => f.kind === "external");
  const verdict: Verdict = conflict ? "conflict" : unknown ? "unknown" : supports ? "consistent" : "not-applicable";
  const basis = !findings.length
    ? "答案没有陈述任何数字，本轮没有可比陈述"
    : externalOnly
      ? "答案只陈述了论文中的数字，没有声称我方当前值"
      : `${findings.length} 处陈述：${findings.map((f) => f.kind).join(", ")}`;
  return { verdict, findings, basis };
}

/** One row per delivered candidate. The answer itself is never stored here, only the quoted span. */
export function recordObservation(input: {
  taskId: string;
  runId: string | null;
  traceId: string | null;
  digest: InputDigest;
  observation: Observation;
  attribution?: "this-run" | "prior-run";
  /**
   * The answer this row is about. Its digest is stored so a delivered report can be joined to it
   * later without comparing wording; rows written without it simply cannot be joined.
   */
  answer?: string;
}): void {
  try {
    db().ledger({
      taskId: input.taskId,
      runId: input.runId,
      action: "answer.consistency",
      initiator: "engine",
      device: null,
      detail: {
        // Delivered-or-not is decided later, by the row that is written. This row says only what was
        // compared, when, and against which input.
        stage: "candidate",
        attribution: input.attribution ?? "this-run",
        traceId: input.traceId,
        // The answer's own digest, so the row can be joined to the delivered report later without
        // comparing wording: an edited answer, a rework, or another run of the same task will not match.
        answerHash: input.answer ? hashAnswer(input.answer) : undefined,
        answerChars: input.answer?.length,
        verdict: input.observation.verdict,
        basis: input.observation.basis,
        findings: input.observation.findings.slice(0, 6),
        decisions: input.digest.decisions.slice(0, 6),
        pages: input.digest.pages.slice(0, 4),
        gaps: input.digest.gaps.slice(0, 4),
        // Obtained earlier, provided, or trimmed — recorded per source, so "the model did not see it"
        // is a fact in the record and not an inference from the answer.
        sources: sourceStates(input.digest),
        notes: input.digest.notes.slice(0, 6),
        projection: input.digest.provided,
      },
    });
  } catch {
    // An observation is a note about an answer, not part of delivering it.
  }
}

export interface ConsistencyRecord {
  taskId: string | null;
  runId: string | null;
  stage: "candidate";
  attribution: "this-run" | "prior-run";
  verdict: Verdict;
  basis: string;
  findings: Finding[];
  decisions: DecisionFact[];
  pages: ProvidedPage[];
  gaps: string[];
  ts: number;
}

export function consistencyOf(taskId: string, limit = 40): ConsistencyRecord[] {
  return db()
    .ledgerRows(taskId, 500)
    .filter((row) => row.action === "answer.consistency")
    .slice(0, limit)
    .map((row) => {
      const detail = (row.detail ?? {}) as Record<string, unknown>;
      return {
        taskId: row.taskId,
        runId: row.runId,
        stage: "candidate" as const,
        attribution: (detail.attribution as "this-run" | "prior-run") ?? "this-run",
        verdict: (detail.verdict as Verdict) ?? "unknown",
        basis: String(detail.basis ?? ""),
        findings: (detail.findings as Finding[]) ?? [],
        decisions: (detail.decisions as DecisionFact[]) ?? [],
        pages: (detail.pages as ProvidedPage[]) ?? [],
        gaps: (detail.gaps as string[]) ?? [],
        ts: row.ts,
      };
    });
}

const digests = new Map<string, InputDigest>();

/** The digest of the turn that is about to run, kept for the answer that turn produces. */
export function rememberDigest(runId: string, digest: InputDigest): void {
  digests.set(runId, digest);
  while (digests.size > 64) {
    const oldest = digests.keys().next();
    if (oldest.done) break;
    digests.delete(oldest.value);
  }
}

export function digestOfRun(runId: string): InputDigest | null {
  return digests.get(runId) ?? null;
}

/** Look up the input, judge the answer, write the row — then let the caller deliver it unchanged. */
export function observeCandidate(input: {
  taskId: string;
  runId: string | null;
  traceId: string | null;
  answer: string;
  /** "prior-run" when the text being delivered was produced by an earlier turn; then it is not judged. */
  attribution?: "this-run" | "prior-run";
}): Observation | null {
  try {
    const digest = input.runId ? digestOfRun(input.runId) : null;
    if (!digest) return null;
    const attribution = input.attribution ?? "this-run";
    // The input of this run cannot be the basis for text another run wrote. Recording it as unknown
    // says so without pretending the comparison happened.
    const observation =
      attribution === "prior-run"
        ? { verdict: "unknown" as Verdict, findings: [], basis: "答案来自上一轮，本轮的输入不是它的依据，未做比较" }
        : observe(input.answer, digest);
    recordObservation({ ...input, digest, observation, attribution, answer: input.answer });
    return observation;
  } catch {
    return null;
  }
}

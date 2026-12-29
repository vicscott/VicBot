/**
 * An explicit version statement in a person's own message.
 *
 * A correction is only a correction when the person says so: the input is at v2, corrected to v3,
 * changed to v4. Ordinary conversation, a question about a version, and a reference to what an older
 * message said are not version statements, and recording them as one would park work on a question
 * nobody asked.
 *
 * The parser reads clauses, not the whole message. A correction and a question about it commonly share
 * a sentence ("更正为 v3，可以吗？"), so a question clause is dropped while the correction clause is
 * kept. Negation, quotation and historical references ("之前是 v2", "原 v2", "was v2") are dropped for
 * the opposite reason: they describe a version that is no longer the input.
 */

export interface StatedVersion {
  /** The number the person stated. It is the version identity, not an inference. */
  version: number;
  /** A statement without a change verb (`数据 v2`) or an explicit correction (`更正为 v3`). */
  kind: "stated" | "corrected";
  /** The clause it came from, whitespace-normalized. Used as the digest, never the whole message. */
  text: string;
}

/** A subject the person is versioning. Deliberately narrow: this is the research input, not any noun. */
const SUBJECT = /(?:数据集|数据|资料|输入|dataset|data\s*set|data|input)/i;
const VERSION = /v\s*(\d{1,3})/i;
/** An explicit correction verb pointing at the version to use from now on. */
const CORRECTION = /(?:更正|修正|更新|修改|改)(?:为|成|到)?\s*(?:版本\s*)?v\s*(\d{1,3})/i;
/** "from v2 to v3": the target is the second number. */
const FROM_TO =
  /(?:从|from)\s*v\s*(\d{1,3})[\s\S]{0,12}?(?:更正|修正|更新|修改|改|corrected|changed|updated|revised|switched|converted)\s*(?:为|成|到|to)\s*(?:版本\s*)?v\s*(\d{1,3})/i;
const EN_CORRECTION = /(?:corrected|changed|updated|revised|switched|converted|bumped)\s+(?:to\s+)?v\s*(\d{1,3})/i;
/** A stated version next to its subject, optionally through "version", "is" or "：". */
const SUBJECT_VERSION = /(?:数据集|数据|资料|输入|dataset|data\s*set|data|input)\s*(?:版本\s*|version\s*)?(?:为|是|[:：]|is\s+)?\s*v\s*(\d{1,3})/i;

const QUESTION = /[?？]|(?:吗|呢|什么|怎么|为什么|是否|多少|如何|请问|哪(?:个|一)|几)/i;
const QUESTION_EN = /\b(?:what|which|why|how|when|where|who|is|are|was|were|does|did|do|can|could|should|would)\b/i;
const HISTORICAL = /(?:之前|以前|原先|原来|最初|先前|上次|上一次|曾经|早先|旧的|旧版|原来那)/;
const HISTORICAL_EN = /\b(?:was|were|originally|previously|earlier|prior|used\s+to|old(?:er)?)\b/i;
const NEGATION = /(?:不要|不用|别用|别改|不是|并非|没有)/;
const NEGATION_EN = /\b(?:not|never|don't|do\s+not|isn't|wasn't|no\s+longer)\b/i;
const QUOTED = /^\s*[>》]/;

/** Clause terminators. A question mark makes the clause it ends a question. */
const CLAUSE_BREAK = /([。！？!?；;，,\n])/;

function clauseList(text: string): { text: string; question: boolean }[] {
  const out: { text: string; question: boolean }[] = [];
  let buffer = "";
  let question = false;
  const flush = () => {
    const trimmed = buffer.trim();
    if (trimmed) out.push({ text: trimmed, question });
    buffer = "";
    question = false;
  };
  for (const piece of text.split(CLAUSE_BREAK)) {
    if (!piece) continue;
    if (/^[。！？!?；;，,\n]$/.test(piece)) {
      if (piece === "？" || piece === "?") question = true;
      flush();
      continue;
    }
    buffer += piece;
  }
  flush();
  return out;
}

/** Every distinct version number in a clause. Two of them is a comparison, not a statement. */
function versionsIn(text: string): number[] {
  return [...new Set([...text.matchAll(/v\s*(\d{1,3})/gi)].map((match) => Number(match[1])))].filter((value) => Number.isInteger(value) && value > 0 && value <= 99);
}

function versionOf(raw: string | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value <= 99 ? value : null;
}

/**
 * The version statement this message makes, or null.
 *
 * A question clause, a negated clause, a quoted line and a historical reference all return null. An
 * explicit correction wins over the historical markers it often carries ("更正为 v3（原 v2）"): the
 * target is what the person is telling us to use.
 */
export function parseInputVersion(text: string): StatedVersion | null {
  for (const clause of clauseList(text)) {
    if (QUOTED.test(clause.text)) continue;
    if (NEGATION.test(clause.text) || NEGATION_EN.test(clause.text)) continue;
    const normalized = clause.text.replace(/\s+/g, " ");
    const fromTo = FROM_TO.exec(normalized);
    if (fromTo) {
      const target = versionOf(fromTo[2]);
      if (target !== null) return { version: target, kind: "corrected", text: normalized };
    }
    const correction = CORRECTION.exec(normalized) ?? EN_CORRECTION.exec(normalized);
    if (correction) {
      const target = versionOf(correction[1]);
      // A correction that is itself a question ("更正为 v3 吗？") asks rather than records.
      if (target !== null) return clause.question || (QUESTION.test(normalized) && !SUBJECT.test(normalized)) ? null : { version: target, kind: "corrected", text: normalized };
    }
    if (clause.question) continue;
    if (QUESTION.test(normalized) || (QUESTION_EN.test(normalized) && !SUBJECT.test(normalized))) continue;
    const historical = HISTORICAL.test(normalized) || HISTORICAL_EN.test(normalized);
    if (historical) continue;
    // A clause that names several versions ("数据 v2 和 v3 的区别") compares them; it does not state
    // which one the work is on.
    const mentioned = versionsIn(normalized);
    if (mentioned.length > 1) continue;
    const stated = SUBJECT_VERSION.exec(normalized);
    const version = versionOf(stated?.[1]) ?? (SUBJECT.test(normalized) ? versionOf(VERSION.exec(normalized)?.[1]) : null);
    if (version !== null) return { version, kind: "stated", text: normalized };
  }
  return null;
}

/**
 * Words that carry no requirement of their own when they accompany a version statement.
 *
 * A message is "only a version statement" when every clause either states a version or is one of these.
 * Anything else is also a requirement, and the caller keeps capturing it as a plan amendment.
 */
const FILLER = /^(?:好(?:的)?|嗯+|ok(?:ay)?|please|谢谢|thanks?(?: you)?|已确认|确认(?:了|过)?|冻结(?:了)?|先别冻结|暂不冻结|请更新|更新(?:了)?|收到(?:了)?|明白|了解|注意)$/i;

/**
 * True when the message does nothing but state or correct the input version.
 *
 * Such a message is not a requirement change: re-planning the whole plan on "data is now v3" would
 * throw away the parts that already ran, while the honest effect is that the step which would consume
 * the older result waits for the person. A message that says more than that still becomes an amendment.
 */
export function versionStatementOnly(text: string): boolean {
  const clauses = clauseList(text).filter((clause) => clause.text.trim());
  if (!clauses.length) return false;
  let stated = false;
  for (const clause of clauses) {
    if (parseInputVersion(clause.text)) {
      stated = true;
      continue;
    }
    if (FILLER.test(clause.text.replace(/[。！？!?；;，,、\s]/g, ""))) continue;
    return false;
  }
  return stated;
}

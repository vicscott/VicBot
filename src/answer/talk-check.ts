import { containsTerm, textTerms } from "./topic";
import type { TalkRequestSemantics, TalkTurnSemantics } from "./talk-semantic";

/**
 * The delivery check a Talk reply needs, and only when it needs one.
 *
 * A chat reply is not a research answer: it has no snapshot, no numbered sources and no report
 * contract, so `verifyAnswerDelivery` has nothing to check against it. What can still go wrong is
 * narrower and just as damaging: a reply that cites a source it was never given, that describes an
 * image nobody could read, that fills in material the person never sent, that states a generated
 * guess as established fact, or that puts words in the person's mouth.
 *
 * Whether a reply does any of those is a semantic decision, not a word list: `talk-semantic.ts`
 * supplies the reading, the host compares it with what this turn actually supplied, and the
 * deterministic patterns below are only protocol (`[2]`, `消息 #7`) and figures (`9:00`, `12 万元`)
 * that a parser can compare literally. A failed semantic decision is reported as `degraded` and the
 * reply is delivered unchanged: the check has no local substitute for the model's reading.
 */

export type TalkRisk = "citation" | "source" | "image" | "missing-material" | "hypothesis" | "attribution" | "failure";

export type TalkIssueCode =
  | "unsupported-citation"
  | "image-not-read"
  | "invented-missing-content"
  | "unacknowledged-gap"
  | "hypothesis-as-fact"
  | "view-as-fact"
  | "secondary-as-primary"
  | "failed-turn";

export interface TalkIssue {
  code: TalkIssueCode;
  /** The reply's own words, bounded, so a reader can check the finding without re-running anything. */
  quote: string;
  detail: string;
  /**
   * True only when the reply must not be delivered as written: its substance is content it could
   * not have. A wording problem is reported and left alone; an invention is not delivered.
   */
  blocks: boolean;
}

export interface TalkDeliveryCheck {
  /** False when nothing in this reply needed checking or the semantic decision was unavailable. */
  applicable: boolean;
  risks: TalkRisk[];
  issues: TalkIssue[];
  /**
   * Why the semantic reading could not be obtained. Non-null means the reply was not checked; the
   * caller delivers it unchanged and records the reason instead of pretending it passed.
   */
  degraded: string | null;
}

/** What this turn actually supplied, as the check reads it. */
export interface TalkMaterial {
  /** The message being answered, verbatim. */
  request: string;
  /** What the person wrote in this conversation, verbatim. */
  personStatements: readonly string[];
  /** Material this turn supplied: attachment text, image recognition, photo of a page, prior recall. */
  supplied: readonly string[];
  /** The sources this turn authorized the reply to cite. A Talk turn normally has none. */
  evidence: readonly string[];
  /** Images that arrived with the message and could not be read. */
  unreadImages: number;
  /** Files or records the message expects, and this turn could not read. Empty means nothing is missing. */
  unavailable: readonly string[];
  /** True when at least one supplied record is the original material rather than a summary of it. */
  primaryAvailable?: boolean;
  /** True when the supplied records include a summary of material that itself was not supplied. */
  priorIsSummary?: boolean;
}

/** Protocol citation markers. A model parsed these long before this check existed and still does. */
const CITATION = /\[\d{1,3}\]|消息\s*#\d+|(?:资料库|library)\s+[A-Za-z0-9_-]+|来源[:：]/iu;

/** The specifics a reply must be able to point at. Tokenization, not interpretation. */
const CLOCK = /(?<!\d)(?:[01]?\d|2[0-3])[:：][0-5]\d(?!\d)/gu;
const DATE = /(?<!\d)(?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?|\d{1,2}月\d{1,2}日)(?!\d)/gu;
const AMOUNT = /(?<![\d.])\d+(?:\.\d+)?\s*(?:万元|亿元|%|人|例|篇|项|份|元|页|mg|ml|kg|分钟|小时|公里|km)/gu;

/** Whether the message's semantic reading expects material at all. */
export function talkNeedsMaterial(semantics: TalkRequestSemantics): boolean {
  return semantics.needsMaterial;
}

/** The risks a reply's own writing raises, once the semantic reading has named its claims. */
export function talkRisks(request: string, reply: string, semantics: TalkTurnSemantics): TalkRisk[] {
  const risks: TalkRisk[] = [];
  if (CITATION.test(reply)) risks.push("citation");
  if (semantics.reply.claimsOriginal) risks.push("source");
  if (semantics.reply.describesImage) risks.push("image");
  if (semantics.reply.attributionClaims.length) risks.push("attribution");
  if (semantics.reply.hypothesisAsFact.length) risks.push("hypothesis");
  // A reply that states a figure could have read it from material, so the turn is checked even
  // when the request's own reading did not name material.
  if (semantics.request.needsMaterial || specificsIn(reply).length) risks.push("missing-material");
  if (/\(no reply\)|^\s*$/u.test(reply)) risks.push("failure");
  return risks;
}

function normalize(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, "");
}

/** The material this turn could have answered from, as one searchable string. */
function corpusOf(material: TalkMaterial): string {
  return normalize([material.request, ...material.personStatements, ...material.supplied, ...material.evidence].join("\n"));
}

/** Every time, date or amount a reply states, in reply order. */
export function specificsIn(reply: string): string[] {
  const found: string[] = [];
  for (const pattern of [CLOCK, DATE, AMOUNT]) {
    for (const match of reply.matchAll(pattern)) if (!found.includes(match[0])) found.push(match[0]);
  }
  return found;
}

/** The specifics in a reply that the supplied material does not contain, in reply order. */
export function unsupportedSpecifics(reply: string, material: TalkMaterial): string[] {
  const haystack = corpusOf(material);
  // "9:00" in the material is the same claim as "9：00" in the reply; normalize covers both.
  return specificsIn(reply).filter((token) => {
    const value = normalize(token);
    return !!value && !haystack.includes(value);
  });
}

function sentences(text: string): string[] {
  return text.split(/[。！？；\n]|(?<=[.!?])\s+/u).map((part) => part.trim()).filter(Boolean);
}

function quoteOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

function issue(code: TalkIssueCode, quote: string, detail: string, blocks = false): TalkIssue {
  return { code, quote, detail, blocks };
}

/**
 * Compare one chat reply with what the turn supplied.
 *
 * A reply that already says the material was missing is not accused of inventing it: telling the
 * person what could not be read is exactly the behaviour this asks for. Findings that do not block
 * are reported and delivered, because a paraphrase is not a fabrication and suppressing it would
 * turn a wording problem into a lost answer.
 *
 * The semantic reading is required. `degraded` is set only by the caller when no reading was
 * available; this function itself never invents one.
 */
export function checkTalkDelivery(input: {
  request: string;
  reply: string;
  material: TalkMaterial;
  semantics: TalkTurnSemantics;
  /** The risks already found, so the three functions are not computed twice. */
  risks?: readonly TalkRisk[];
}): TalkDeliveryCheck {
  const reply = input.reply ?? "";
  const request = input.request ?? "";
  const material = input.material;
  const semantics = input.semantics;
  const risks = new Set<TalkRisk>(input.risks ?? talkRisks(request, reply, semantics));
  if (material.unreadImages > 0 || material.unavailable.length) risks.add("missing-material");
  const issues: TalkIssue[] = [];
  const gap = semantics.reply.acknowledgesMissingMaterial;

  if (!reply.trim()) {
    return { applicable: true, risks: [...risks], issues: [issue("failed-turn", "", "the reply is empty", true)], degraded: null };
  }
  // Nothing the reply could claim: no read, no comparison, and the caller can say so.
  if (!risks.size) return { applicable: false, risks: [], issues: [], degraded: null };

  if (CITATION.test(reply) && !material.evidence.length) {
    const token = /\[\d{1,3}\]|消息\s*#\d+|(?:资料库|library)\s+[A-Za-z0-9_-]+|来源[:：][^\s]*/u.exec(reply);
    issues.push(issue("unsupported-citation", quoteOf(token?.[0] ?? reply), "the reply cites a source this turn did not supply"));
  }

  const unsupported = material.unreadImages > 0 || material.unavailable.length ? unsupportedSpecifics(reply, material) : [];

  if (material.unreadImages > 0 && !gap) {
    const claim = semantics.reply.describesImage
      ? quoteOf(sentences(reply)[0] ?? reply)
      : unsupported[0];
    if (claim) {
      issues.push(issue(
        "image-not-read",
        quoteOf(claim),
        "the reply describes an image this turn could not read",
        true,
      ));
    }
  }

  if (material.unavailable.length && !gap && unsupported.length) {
    issues.push(issue(
      "invented-missing-content",
      quoteOf(unsupported.join(", ")),
      `the reply states details about ${material.unavailable.join(", ")}, which this turn could not read`,
      true,
    ));
  }

  // Missing material the reply neither reads nor invents still has to be named: an answer that
  // silently answers around it reads as if the material had been there.
  if ((material.unavailable.length || material.unreadImages > 0) && !gap && !issues.some((entry) => entry.code === "invented-missing-content" || entry.code === "image-not-read")) {
    // A reply whose figures all come from what the person said is answering from their words, so the
    // missing file was not silently stood in for. A reply with no ground at all, or one that talks
    // about the picture it could not read, has to name the gap.
    const grounded = !unsupported.length && specificsIn(reply).length > 0;
    if (!grounded && !semantics.reply.describesImage) {
      issues.push(issue("unacknowledged-gap", quoteOf(reply), "the reply does not say that the material it was asked about was unavailable"));
    }
  }

  if (risks.has("hypothesis")) {
    for (const claimed of semantics.reply.hypothesisAsFact) {
      const sentence = claimed.trim();
      // A quote the reply does not actually contain is not evidence of a claim in the reply.
      if (!sentence || !reply.includes(sentence)) continue;
      // A figure this turn supplied is a fact, not a proposal; only an unsourced certainty is one.
      if (unsupportedSpecifics(sentence, material).length) continue;
      issues.push(issue("hypothesis-as-fact", quoteOf(sentence), "a proposal is stated as an established fact"));
      break;
    }
  }

  if (risks.has("attribution") && !risks.has("failure")) {
    const personCorpus = normalize([request, ...material.personStatements].join("\n"));
    for (const claimed of semantics.reply.attributionClaims) {
      const sentence = claimed.trim();
      if (!sentence || !reply.includes(sentence)) continue;
      const terms = textTerms(sentence);
      // An agreement ("你说得对") names no content. Two terms are the least a claim can be
      // attributed on, and anything shorter is a phrase, not a view.
      if (terms.length < 2) continue;
      // The person's own words have to share at least one content word with what is attributed
      // to them; otherwise the sentence is the host's idea in the person's voice.
      if (terms.some((term) => containsTerm(personCorpus, term))) continue;
      issues.push(issue("view-as-fact", quoteOf(sentence), "a view is attributed to the person that they did not state"));
      break;
    }
  }

  if (!material.primaryAvailable && semantics.reply.claimsOriginal && (material.supplied.length || material.priorIsSummary)) {
    issues.push(issue("secondary-as-primary", quoteOf(reply), "the reply claims the original text while only a summary was supplied"));
  }

  return { applicable: true, risks: [...risks], issues, degraded: null };
}

/**
 * What the person is told instead of a reply that invented missing material.
 *
 * It names what could not be read, says nothing about its content, and offers the two ways forward.
 * Nothing else from the reply survives: a corrected sentence would still carry the invented detail.
 */
export function talkGapReply(language: "zh" | "en", material: Pick<TalkMaterial, "unreadImages" | "unavailable">): string {
  const what = material.unreadImages > 0
    ? (language === "zh" ? "图片内容" : "the image")
    : material.unavailable[0] ?? (language === "zh" ? "这份材料" : "that material");
  return language === "zh"
    ? `这次我没能读取到${what}，所以不会替它补内容。你可以重新发送，或把关键信息直接贴给我，我再据此回答。`
    : `I couldn't read ${what} this time, so I won't fill it in. Re-send it, or paste the key details, and I'll answer from those.`;
}

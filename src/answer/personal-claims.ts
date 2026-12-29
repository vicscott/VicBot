/**
 * Claim-level grounding for personal synthesis.
 *
 * The semantic `answer` operation still returns one reply and one set of used candidate ids. No
 * second model call is affordable, so the host defines the reply's claim structure and verifies it
 * locally: each line names the offered candidate id(s) it uses, optionally with one relation, and
 * the host assigns all public numbering. A line is accepted only when every cited id is offered,
 * every cited id is bound by a verbatim span from that record, and the declared relation is legal
 * for the record's own metadata.
 *
 * This is not entailment. A quotation proves that the cited record contains those words, not that
 * the surrounding synthesis is logically complete. It does, however, stop the failure modes that
 * matter for personal answers: an invented reference, a paraphrase presented as the person's own
 * words, a save or a recommendation presented as a reading, an inferred preference presented as a
 * recorded fact, and a disputed record used as if it were settled.
 *
 * A provider that predates the claim-line protocol is handled conservatively: a single used id may
 * carry one plain claim, and the claim must still contain an exact span from that record. A plain
 * reply that names several ids is rejected because the host cannot bind its sentences to records.
 */
import type { SnapshotItem } from "./types";
import type { PersonalEvidence } from "./personal-evidence";

export const PERSONAL_CLAIM_RELATIONS = [
  "fact",
  "read",
  "saved",
  "forwarded",
  "discussed",
  "recommendation",
  "comparison",
  "stance",
  "question",
] as const;
export type PersonalClaimRelation = (typeof PERSONAL_CLAIM_RELATIONS)[number];

const RELATIONS: ReadonlySet<string> = new Set(PERSONAL_CLAIM_RELATIONS);
const MAX_CLAIMS = 16;
const MAX_CLAIM_CHARS = 900;
const MAX_IDS_PER_CLAIM = 8;

/** A leftover host prefix is dropped, but if normalisation missed one the claim is refused. */
const CLAIM_PROTOCOL_RESIDUE = /^(?:(?:[wp][1-9]\d*|correction)\s*[:：]|[:：]?\s*(?:fact|read|saved|forwarded|discussed|recommendation|comparison|stance|question)(?![A-Za-z])\s*[:：])/iu;

/** What a text in a candidate can establish. `record` is the record's description of the work. */
export type PersonalClaimTextUse = "record" | "personal" | "activity";

export interface PersonalClaimText {
  value: string;
  use: PersonalClaimTextUse;
}

/** One already-authorized candidate the model may cite, with the record text a claim may quote. */
export interface PersonalClaimCandidate {
  /** The offered candidate id (`w1`, `p2`, `correction`). */
  id: string;
  kind: "work" | "record" | "correction";
  /** A readable subject for diagnostics and renderers, never a new synthesis. */
  subject: string;
  /** The exact candidate text the model was shown. Kept for diagnostics only. */
  text: string;
  /** A more exact locator than the candidate id, when the host already holds one (e.g. a row id). */
  evidenceId?: string;
  /** Stored texts the host is willing to verify a quotation against. */
  texts: readonly PersonalClaimText[];
  item?: SnapshotItem;
  evidence?: PersonalEvidence;
}

export interface PersonalClaimCitation {
  /** 1-based source number assigned by this host, never supplied by the model. */
  number: number;
  candidateId: string;
  kind: PersonalClaimCandidate["kind"];
  subject: string;
  /** The stable record locator: source id, evidence id, or the current correction. */
  evidenceId: string;
}

export type PersonalClaimUncertainty =
  | "partial-record"
  | "unverified-identity"
  | "inferred"
  | "unconfirmed";

export interface GroundedPersonalClaim {
  /** Host claim id in answer order (`c1`, `c2`, ...). */
  id: string;
  /** 1-based claim position; the model never supplies this number. */
  ordinal: number;
  text: string;
  relation: PersonalClaimRelation;
  subject: string;
  subjectIds: string[];
  evidenceIds: string[];
  /** Host source numbers, in first-use order across the answer. */
  citations: number[];
  /** The longest verified quotation or exact span, when one was required. */
  quote: string | null;
  basis: "explicit" | "observed" | "derived" | "record";
  /**
   * The kind of stored text that bound each cited candidate. This is the per-record provenance a
   * renderer or a caller needs to tell the person's own note from a work's description, a paper's
   * reported reading, or an activity.
   */
  textUses: Record<string, PersonalClaimTextUse[]>;
  /**
   * True when at least one verified span is the person's own explicit words (a note, message,
   * correction or standing instruction). A work's description or an assistant record is never
   * personal text, so an opinion answer cannot be built from them alone.
   */
  personalBasis: boolean;
  uncertainty: PersonalClaimUncertainty[];
}

export interface PersonalClaimRejection {
  text: string;
  ids: string[];
  reason: string;
}

export interface PersonalClaimGrounding {
  claims: GroundedPersonalClaim[];
  sources: PersonalClaimCitation[];
  rejected: PersonalClaimRejection[];
  /** Used ids that no accepted or rejected claim line named. */
  unboundUsedIds: string[];
  uncertainties: string[];
  contradictions: string[];
  usedIds: string[];
  /** True only when every claim bound and every used id was cited. */
  complete: boolean;
  /** One line per claim with host-assigned `[n]` source numbers. */
  text: string;
}

export interface GroundPersonalClaimsInput {
  reply: string;
  usedIds: readonly string[];
  candidates: readonly PersonalClaimCandidate[];
}

interface ParsedClaim {
  ids: string[];
  relation: PersonalClaimRelation;
  text: string;
  prefixed: boolean;
}

interface QuoteScan {
  spans: string[];
  unclosed: boolean;
}

/** A quotation the host could bind to one stored text of one cited candidate. */
interface VerifiedQuote {
  candidate: PersonalClaimCandidate;
  quote: string;
  use: PersonalClaimTextUse;
}

const ID = /^(?:[wp][1-9]\d*|correction)$/u;
const ALNUM = /[\p{L}\p{N}]/gu;
const CJK = /[\u3400-\u9fff]/u;
const BAD_EVIDENCE = new Set(["disputed", "rejected", "superseded"]);

function normalize(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function anchorLength(value: string): number {
  return [...value.matchAll(ALNUM)].length;
}

function minimumAnchor(value: string): number {
  return CJK.test(value) ? 4 : 12;
}

function scanQuotes(value: string): QuoteScan {
  const pairs: readonly (readonly [string, string])[] = [
    ['"', '"'],
    ["“", "”"],
    ["「", "」"],
    ["『", "』"],
    ["‘", "’"],
  ];
  const spans: string[] = [];
  let index = 0;
  while (index < value.length) {
    let matched = false;
    for (const pair of pairs) {
      const open = pair[0];
      if (!value.startsWith(open, index)) continue;
      matched = true;
      const close = value.indexOf(pair[1], index + open.length);
      if (close < 0) return { spans, unclosed: true };
      const span = value.slice(index + open.length, close).trim();
      if (span) spans.push(span);
      index = close + pair[1].length;
      break;
    }
    if (!matched) index += 1;
  }
  return { spans, unclosed: false };
}

/** Longest exact substring, used only for a legacy single-candidate reply without claim lines. */
function longestExactSpan(left: string, right: string): string {
  const a = [...left];
  const b = [...right];
  if (!a.length || !b.length) return "";
  let previous = new Uint16Array(b.length + 1);
  let best = 0;
  let end = 0;
  for (let i = 1; i <= a.length; i++) {
    const current = new Uint16Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] !== b[j - 1]) continue;
      const length = (previous[j - 1] ?? 0) + 1;
      current[j] = length;
      if (length > best) {
        best = length;
        end = i;
      }
    }
    previous = current;
  }
  return a.slice(end - best, end).join("");
}

function parsePrefix(idsPart: string): { ids: string[]; relation: PersonalClaimRelation | null; reason: string | null } {
  const ids: string[] = [];
  let relation: PersonalClaimRelation | null = null;
  const tokens = idsPart.split(",").map((token) => token.trim()).filter(Boolean);
  if (!tokens.length || tokens.length > MAX_IDS_PER_CLAIM) {
    return { ids, relation, reason: "a claim must cite 1 to 8 offered ids" };
  }
  for (const token of tokens) {
    if (token.indexOf(":") !== token.lastIndexOf(":")) {
      return { ids, relation, reason: "a claim prefix has more than one relation separator" };
    }
    const colon = token.indexOf(":");
    const id = (colon < 0 ? token : token.slice(0, colon)).trim();
    const declared = colon < 0 ? "" : token.slice(colon + 1).trim();
    if (!ID.test(id)) return { ids, relation, reason: `"${id}" is not a candidate id` };
    if (ids.includes(id)) return { ids, relation, reason: `the claim cites ${id} twice` };
    if (declared) {
      if (!RELATIONS.has(declared)) return { ids, relation, reason: `"${declared}" is not a claim relation` };
      if (relation && relation !== declared) return { ids, relation, reason: "one claim may declare only one relation" };
      relation = declared as PersonalClaimRelation;
    }
    ids.push(id);
  }
  return { ids, relation, reason: null };
}

/** A host citation or candidate id inside claim prose would collide with the numbering the host owns. */
const CLAIM_PROTOCOL_TOKEN = /\[\s*(?:[wp][1-9]\d*|correction|\d{1,3})(?:\s*[,，]\s*(?:[wp][1-9]\d*|correction|\d{1,3}))*\s*\]/iu;

/** True when text carries a token the host owns. Ordinary brackets in a record's own note are not. */
export function hasClaimProtocolToken(text: string): boolean {
  return CLAIM_PROTOCOL_TOKEN.test(text);
}

function claimText(text: string): string | null {
  if (!text || text.length > MAX_CLAIM_CHARS) return null;
  if (hasClaimProtocolToken(text)) return null;
  if (text.includes("://")) return null;
  const clean = text.trim();
  if (!clean || CLAIM_PROTOCOL_RESIDUE.test(clean)) return null;
  return clean;
}

/**
 * Remove only the host's own claim prefix residue. A provider sometimes closes the candidate
 * bracket before its relation (`[p1]: stance ...`) or repeats the id (`p1: fact ...`). Publishing
 * that fragment would expose the internal protocol, so the accepted claim text begins after it.
 * A relation word followed by ordinary prose is left alone: it is not a protocol token.
 */
function stripClaimPrefixResidue(value: string): { text: string; relation: PersonalClaimRelation | null } {
  let rest = value.trim();
  let relation: PersonalClaimRelation | null = null;
  for (let pass = 0; pass < 4; pass += 1) {
    const before = rest;
    const declared = (token: string): PersonalClaimRelation | null => {
      const lower = token.toLowerCase();
      return RELATIONS.has(lower) ? lower as PersonalClaimRelation : null;
    };
    const colonRelation = /^[:：]\s*([A-Za-z]+)(?![A-Za-z])(?:\s*[:：])?\s*/u.exec(rest);
    const leading = colonRelation && declared(colonRelation[1]!);
    if (leading) {
      relation ??= leading;
      rest = rest.slice(colonRelation[0]!.length);
      continue;
    }
    rest = rest.replace(/^[\s:：,，;；]+/u, "");
    const id = /^((?:[wp][1-9]\d*|correction))(?=$|[:：]|\s+(?:[A-Za-z]+\s*[:：]|["“「『']))/iu.exec(rest);
    if (id) {
      rest = rest.slice(id[0]!.length);
      continue;
    }
    const relationColon = /^([A-Za-z]+)(?![A-Za-z])\s*[:：]\s*/u.exec(rest);
    const declaredHere = relationColon && declared(relationColon[1]!);
    if (declaredHere) {
      relation ??= declaredHere;
      rest = rest.slice(relationColon[0]!.length);
      continue;
    }
    const beforeQuote = /^([A-Za-z]+)(?![A-Za-z])\s+(?=["“「『'])/u.exec(rest);
    const quoteRelation = beforeQuote && declared(beforeQuote[1]!);
    if (quoteRelation) {
      relation ??= quoteRelation;
      rest = rest.slice(beforeQuote[0]!.length);
      continue;
    }
    if (rest === before) break;
  }
  return { text: rest.trim(), relation };
}

function parseReply(reply: string): { claims: ParsedClaim[]; error: string | null } {
  const lines = reply.replaceAll("\r", "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return { error: "the answer has no claim", claims: [] };
  const prefixed = lines[0]!.startsWith("[");
  if (!prefixed) {
    // A legacy provider returned prose. It can be bound only when the answer names one candidate.
    const normalized = stripClaimPrefixResidue(lines.join(" "));
    const text = claimText(normalized.text);
    return text
      ? { claims: [{ ids: [], relation: normalized.relation ?? "fact", text, prefixed: false }], error: null }
      : { error: "the answer is not a bounded claim", claims: [] };
  }
  if (lines.length > MAX_CLAIMS) return { error: `the answer has more than ${MAX_CLAIMS} claims`, claims: [] };
  const claims: ParsedClaim[] = [];
  for (const line of lines) {
    if (!line.startsWith("[")) return { error: "every claim line must start with its candidate id", claims: [] };
    const close = line.indexOf("]");
    if (close < 2) return { error: "a claim line has no closed candidate prefix", claims: [] };
    const parsed = parsePrefix(line.slice(1, close));
    if (parsed.reason) return { error: parsed.reason, claims: [] };
    const normalized = stripClaimPrefixResidue(line.slice(close + 1));
    if (parsed.relation && normalized.relation && parsed.relation !== normalized.relation) {
      return { error: "a claim declares two different relations", claims: [] };
    }
    const text = claimText(normalized.text);
    if (!text) return { error: "a claim line has no bounded claim text", claims: [] };
    claims.push({
      ids: parsed.ids,
      relation: parsed.relation ?? normalized.relation ?? "fact",
      text,
      prefixed: true,
    });
  }
  return { claims, error: null };
}

function stableEvidenceId(candidate: PersonalClaimCandidate): string {
  if (candidate.kind === "correction") return candidate.evidenceId ?? "correction:current";
  if (candidate.kind === "record") return candidate.evidence?.id ?? candidate.id;
  const sourceIds = [...new Set(candidate.item?.activities.map((activity) => activity.sourceId).filter((id): id is string => !!id) ?? [])];
  if (sourceIds.length === 1) return `source:${sourceIds[0]}`;
  // A merged item can represent several saved copies. Its key often happens to start with
  // `source:` for the first copy, which would make a renderer link the whole claim to that copy;
  // the `item:` namespace keeps the locator neutral until a caller resolves it.
  if (sourceIds.length > 1) return `item:${candidate.item?.key ?? candidate.id}`;
  return candidate.item?.key ?? candidate.id;
}

function hasUserActivity(item: SnapshotItem, kind: SnapshotItem["activities"][number]["kind"]): boolean {
  return item.activities.some((activity) => activity.kind === kind && activity.actor === "user");
}

function activityMatches(candidate: PersonalClaimCandidate, relation: PersonalClaimRelation): boolean {
  if (relation === "read") {
    if (candidate.kind !== "work" || !candidate.item) return false;
    if (candidate.item.objectKind === "recommendation") return false;
    return hasUserActivity(candidate.item, "confirmed-read");
  }
  if (candidate.kind === "work") {
    if (!candidate.item) return false;
    return hasUserActivity(candidate.item, relation as "saved" | "forwarded" | "discussed");
  }
  if (candidate.kind !== "record") return false;
  const evidence = candidate.evidence;
  if (!evidence) return false;
  // A save, forward, discussion or read is the person's act. A bot that saved a source or a host
  // that discussed a record may have produced the record, but it cannot prove the person did it.
  if (evidence.author !== "user") return false;
  if (relation === "saved") return evidence.activity === "saved" || evidence.saved === true;
  return evidence.activity === relation;
}

function allowedUses(relation: PersonalClaimRelation, candidate: PersonalClaimCandidate): ReadonlySet<PersonalClaimTextUse> {
  if (relation === "stance" || relation === "question") return new Set(["personal"]);
  if (relation === "fact" || relation === "comparison") {
    // A work record speaks through its own description, and a manually saved source can also carry
    // the person's note. Both are exact stored text; an inferred work note is never offered with
    // the `personal` use, so it cannot become a factual personal claim here.
    return new Set(candidate.kind === "work" ? ["record", "personal"] : ["personal"]);
  }
  if (relation === "recommendation") return new Set(["record", "personal", "activity"]);
  return new Set(candidate.kind === "work" ? ["record", "personal", "activity"] : ["personal", "activity"]);
}

function isExplicitPersonal(evidence: PersonalEvidence | undefined): boolean {
  return !!evidence && evidence.author === "user" && evidence.basis === "explicit" && evidence.question !== true;
}

function isExplicitQuestion(evidence: PersonalEvidence | undefined): boolean {
  return !!evidence && evidence.author === "user" && evidence.basis === "explicit" && evidence.question === true;
}

/**
 * The stored text is the person's own voice. A work's `personal` text is the note the person wrote;
 * its description, tags and summary are the record's, and an assistant's derived record is not the
 * person's either.
 */
function isPersonText(candidate: PersonalClaimCandidate): boolean {
  if (candidate.kind === "correction" || candidate.kind === "work") return true;
  const evidence = candidate.evidence;
  return !!evidence && evidence.author === "user" && evidence.basis === "explicit";
}

function uncertaintyOf(candidate: PersonalClaimCandidate): PersonalClaimUncertainty[] {
  const out: PersonalClaimUncertainty[] = [];
  if (candidate.kind === "work") {
    if (candidate.item?.state === "partial") out.push("partial-record");
    if (candidate.item?.identity.verified === false) out.push("unverified-identity");
  }
  if (candidate.kind === "record") {
    const evidence = candidate.evidence;
    if (evidence?.verification === "unconfirmed") out.push("unconfirmed");
    if (evidence?.basis === "derived" || evidence?.verification === "inferred" ||
        evidence?.verification === "proposed" || evidence?.verification === "synthesized") out.push("inferred");
  }
  return [...new Set(out)];
}

function conflictsWith(left: SnapshotItem, right: SnapshotItem): string | null {
  if (left.identity.kind !== right.identity.kind) return null;
  if (normalize(left.identity.value).toLowerCase() !== normalize(right.identity.value).toLowerCase()) return null;
  if (left.year != null && right.year != null && left.year !== right.year) {
    return `two cited records share ${left.identity.kind}=${left.identity.value} but disagree on the year`;
  }
  const leftVenue = normalize(left.venue ?? "").toLowerCase();
  const rightVenue = normalize(right.venue ?? "").toLowerCase();
  if (leftVenue && rightVenue && leftVenue !== rightVenue) {
    return `two cited records share ${left.identity.kind}=${left.identity.value} but disagree on the venue`;
  }
  return null;
}

function evidenceConflict(candidate: PersonalClaimCandidate): string | null {
  if (candidate.kind !== "record") return null;
  const verification = candidate.evidence?.verification;
  return verification && BAD_EVIDENCE.has(verification)
    ? `the cited record is marked ${verification}`
    : null;
}

function verifyQuote(
  quote: string,
  candidates: readonly PersonalClaimCandidate[],
  relation: PersonalClaimRelation,
): VerifiedQuote | null {
  const text = normalize(quote);
  if (!text) return null;
  for (const candidate of candidates) {
    const uses = allowedUses(relation, candidate);
    for (const item of candidate.texts) {
      if (!uses.has(item.use)) continue;
      if (normalize(item.value).includes(text)) return { candidate, quote, use: item.use };
    }
  }
  return null;
}

function reject(parsed: ParsedClaim, reason: string): PersonalClaimRejection {
  return { text: parsed.text, ids: parsed.ids, reason };
}

/**
 * Validate one parsed answer against its offered records and assign the host's numbers.
 * Rejections are per claim; the caller may publish only when `complete` is true.
 */
export function groundPersonalClaims(input: GroundPersonalClaimsInput): PersonalClaimGrounding {
  const candidates = new Map(input.candidates.map((candidate) => [candidate.id, candidate]));
  const usedIds = [...new Set(input.usedIds)];
  const parsed = parseReply(input.reply ?? "");
  const rejected: PersonalClaimRejection[] = [];
  const uncertainties: string[] = [];
  const contradictions: string[] = [];
  const claims: GroundedPersonalClaim[] = [];
  const sources: PersonalClaimCitation[] = [];
  const sourceNumbers = new Map<string, PersonalClaimCitation>();

  if (parsed.error) {
    rejected.push({ text: "", ids: [], reason: parsed.error });
    return {
      claims, sources, rejected, unboundUsedIds: [], uncertainties, contradictions, usedIds,
      complete: false, text: "",
    };
  }

  const cited = new Set<string>();
  for (const claim of parsed.claims) {
    const ids = claim.ids.length ? claim.ids : usedIds;
    for (const id of ids) cited.add(id);
  }
  const unboundUsedIds: string[] = [];
  for (const id of usedIds) {
    if (!candidates.has(id)) unboundUsedIds.push(id);
    else if (!cited.has(id)) unboundUsedIds.push(id);
  }
  if (unboundUsedIds.length) {
    rejected.push({
      text: "",
      ids: unboundUsedIds,
      reason: "usedIds names an id that no claim cites or that was not offered",
    });
  }

  for (const claim of parsed.claims) {
    const ids = claim.ids.length ? claim.ids : usedIds;
    if (!claim.prefixed && ids.length !== 1) {
      rejected.push(reject(claim, "a plain reply cannot be bound when it names several evidence ids"));
      continue;
    }
    if (!ids.length) {
      rejected.push(reject(claim, "the claim cites no offered evidence id"));
      continue;
    }
    const citedCandidates: PersonalClaimCandidate[] = [];
    let missing = "";
    for (const id of ids) {
      const candidate = candidates.get(id);
      if (!candidate) {
        missing = `the cited id ${id} was not offered`;
        break;
      }
      if (!usedIds.includes(id)) {
        missing = `the claim cites ${id}, which usedIds does not name`;
        break;
      }
      citedCandidates.push(candidate);
    }
    if (missing) {
      rejected.push(reject(claim, missing));
      continue;
    }

    let contradiction: string | null = null;
    for (const candidate of citedCandidates) {
      contradiction ??= evidenceConflict(candidate);
      if (candidate.kind === "work" && candidate.item?.state === "withdrawn") {
        contradiction = "the cited work is withdrawn";
      }
    }
    for (let i = 0; i < citedCandidates.length && !contradiction; i++) {
      for (let j = i + 1; j < citedCandidates.length; j++) {
        const left = citedCandidates[i];
        const right = citedCandidates[j];
        if (left?.item && right?.item) contradiction = conflictsWith(left.item, right.item);
        if (contradiction) break;
      }
    }
    if (contradiction) {
      contradictions.push(contradiction);
      rejected.push(reject(claim, contradiction));
      continue;
    }

    const questionRecord = citedCandidates.some((candidate) =>
      candidate.kind === "record" && candidate.evidence?.question === true);
    if (questionRecord && claim.relation !== "question") {
      rejected.push(reject(claim, claim.relation === "stance"
        ? "a question cannot be the person's stance"
        : claim.relation === "fact"
          ? "a question record supports a question claim, not a factual claim"
          : "a question record supports only the person's question claim"));
      continue;
    }

    if (claim.relation === "stance") {
      // A saved work's own person-authored note is personal text, not the work's description. A
      // work without such a note cannot establish what the person thinks; the exact personal
      // quotation is still checked below.
      const workWithPersonalText = citedCandidates.some((candidate) =>
        candidate.kind === "work" && candidate.texts.some((text) => text.use === "personal"));
      if (citedCandidates.some((candidate) => candidate.kind === "work") && !workWithPersonalText) {
        rejected.push(reject(claim, "a work record cannot establish the person's own stance"));
        continue;
      }
      if (!citedCandidates.some((candidate) => candidate.kind === "correction" ||
          (candidate.kind === "work" && isPersonText(candidate)) ||
          (candidate.kind === "record" && isExplicitPersonal(candidate.evidence)))) {
        rejected.push(reject(claim, "a stance needs an explicit first-person record or correction"));
        continue;
      }
      if (citedCandidates.some((candidate) => candidate.kind === "record" && !isExplicitPersonal(candidate.evidence))) {
        rejected.push(reject(claim, "a derived record cannot establish the person's own stance"));
        continue;
      }
    }
    if (claim.relation === "question" &&
        citedCandidates.some((candidate) => candidate.kind !== "record" || !isExplicitQuestion(candidate.evidence))) {
      rejected.push(reject(claim, "a question claim needs a record the person asked, in their own words"));
      continue;
    }
    if (claim.relation === "fact" && citedCandidates.some((candidate) =>
      candidate.kind === "record" && !isExplicitPersonal(candidate.evidence))) {
      rejected.push(reject(claim, "a factual personal claim needs an explicit record"));
      continue;
    }
    if (claim.relation === "comparison" && new Set(ids).size < 2) {
      rejected.push(reject(claim, "a comparison needs at least two cited records"));
      continue;
    }
    if (["read", "saved", "forwarded", "discussed"].includes(claim.relation) &&
        citedCandidates.some((candidate) => !activityMatches(candidate, claim.relation))) {
      rejected.push(reject(claim,
        claim.relation === "read"
          ? "only a user-confirmed read supports a reading claim; a save, discussion, recommendation or bot access is not a read"
          : `the cited record does not contain the ${claim.relation} activity this claim declares`));
      continue;
    }

    const uncertainty = [...new Set(citedCandidates.flatMap(uncertaintyOf))];
    for (const entry of uncertainty) {
      const label = `${entry}: ${claim.text}`;
      if (!uncertainties.includes(label)) uncertainties.push(label);
    }
    if ((claim.relation === "fact" || claim.relation === "stance" || claim.relation === "question") &&
        uncertainty.some((entry) => entry === "inferred" || entry === "unconfirmed")) {
      rejected.push(reject(claim, claim.relation === "fact"
        ? "an inferred or unconfirmed record cannot support a factual claim"
        : claim.relation === "question"
          ? "an inferred or unconfirmed record cannot support the person's own question"
          : "an inferred or unconfirmed record cannot support the person's stance"));
      continue;
    }

    const scan = scanQuotes(claim.text);
    if (scan.unclosed) {
      rejected.push(reject(claim, "a quotation in the claim is not closed"));
      continue;
    }
    let verified: VerifiedQuote[] = [];
    if (scan.spans.length) {
      let failed: string | null = null;
      for (const span of scan.spans) {
        const hit = verifyQuote(span, citedCandidates, claim.relation);
        if (!hit) {
          failed = `the quotation "${span.slice(0, 80)}" is not in the cited record`;
          break;
        }
        if (!verified.some((entry) => entry.candidate.id === hit.candidate.id && entry.quote === span && entry.use === hit.use)) {
          verified.push({ candidate: hit.candidate, quote: span, use: hit.use });
        }
      }
      if (failed) {
        rejected.push(reject(claim, failed));
        continue;
      }
    } else if (claim.prefixed) {
      rejected.push(reject(claim, "a grounded claim needs an exact quotation from every cited record"));
      continue;
    } else {
      // Legacy prose: accept one exact contiguous span, in the record's own words.
      for (const candidate of citedCandidates) {
        let best = "";
        let use: PersonalClaimTextUse = "record";
        for (const item of candidate.texts) {
          if (!allowedUses(claim.relation, candidate).has(item.use)) continue;
          const span = longestExactSpan(normalize(claim.text), normalize(item.value));
          if (anchorLength(span) > anchorLength(best)) {
            best = span;
            use = item.use;
          }
        }
        if (best) verified.push({ candidate, quote: best, use });
      }
    }

    for (const candidate of citedCandidates) {
      const matches = verified.filter((entry) => entry.candidate.id === candidate.id);
      const enough = matches.some((entry) => anchorLength(entry.quote) >= minimumAnchor(entry.quote));
      if (!enough) {
        rejected.push(reject(claim,
          candidate.kind === "record" && isExplicitPersonal(candidate.evidence)
            ? "an explicit personal claim needs the person's exact quoted words"
            : "the claim has no exact quotation from every cited record"));
        break;
      }
    }
    if (rejected.some((entry) => entry.text === claim.text && entry.ids.join(",") === claim.ids.join(","))) continue;
    // A work's description and an activity quote are not the person's voice. Even when a work is
    // cited, a stance must bind to a personal text from that record (its saved note) or to an
    // explicit personal record/correction.
    if (claim.relation === "stance" &&
        !verified.some((entry) => entry.use === "personal" && isPersonText(entry.candidate))) {
      rejected.push(reject(claim, "a stance needs the person's own exact words from a note, correction or explicit record"));
      continue;
    }

    const textUses: Record<string, PersonalClaimTextUse[]> = {};
    for (const entry of verified) {
      const uses = (textUses[entry.candidate.id] ??= []);
      if (!uses.includes(entry.use)) uses.push(entry.use);
    }
    const quote = verified
      .map((entry) => entry.quote)
      .sort((left, right) => anchorLength(right) - anchorLength(left))[0] ?? null;
    const personalBasis = verified.some((entry) => entry.use === "personal" && isPersonText(entry.candidate));
    const citations: number[] = [];
    for (const candidate of citedCandidates) {
      let source = sourceNumbers.get(candidate.id);
      if (!source) {
        source = {
          number: sources.length + 1,
          candidateId: candidate.id,
          kind: candidate.kind,
          subject: candidate.subject,
          evidenceId: stableEvidenceId(candidate),
        };
        sourceNumbers.set(candidate.id, source);
        sources.push(source);
      }
      citations.push(source.number);
    }
    const ordinal = claims.length + 1;
    claims.push({
      id: `c${ordinal}`,
      ordinal,
      text: claim.text,
      relation: claim.relation,
      subject: citedCandidates[0]?.subject ?? "",
      subjectIds: [...ids],
      evidenceIds: citedCandidates.map(stableEvidenceId),
      citations,
      quote,
      basis: claimBasis(claim.relation, citedCandidates, new Set(verified.map((entry) => entry.use))),
      textUses,
      personalBasis,
      uncertainty,
    });
  }

  const complete = rejected.length === 0 && unboundUsedIds.length === 0 && claims.length > 0;
  const text = claims.map((claim) => `${claim.text}${claim.citations.map((number) => ` [${number}]`).join("")}`).join("\n");
  return {
    claims, sources, rejected, unboundUsedIds, uncertainties, contradictions, usedIds,
    complete, text,
  };
}

function claimBasis(
  relation: PersonalClaimRelation,
  candidates: readonly PersonalClaimCandidate[],
  uses: ReadonlySet<PersonalClaimTextUse>,
): GroundedPersonalClaim["basis"] {
  if (relation === "read" || relation === "saved" || relation === "forwarded" || relation === "discussed") {
    return "observed";
  }
  if (relation === "question") return "explicit";
  if (candidates.some((candidate) => candidate.kind === "record" && candidate.evidence?.basis === "derived")) {
    return "derived";
  }
  if (uses.has("record")) return "record";
  if (candidates.some((candidate) => candidate.kind === "work")) {
    // A work quoted only through the person's own note or an activity is not the work's description.
    return uses.has("personal") ? "explicit" : "observed";
  }
  if (candidates.some((candidate) => candidate.evidence?.basis === "observed")) return "observed";
  return "explicit";
}

/** The claims and sources that survived a post-inference selection. */
export interface PersonalClaimSelection {
  claims: GroundedPersonalClaim[];
  sources: PersonalClaimCitation[];
  text: string;
  dropped: GroundedPersonalClaim[];
}

/**
 * Keep only the claims a later check still supports and reassign host source numbers.
 *
 * A post-inference revalidation may invalidate one record after the model wrote several claims. The
 * remaining claims keep their text and evidence, but `[n]` is rebuilt in first-use order so a
 * citation never points at a source that was removed from the answer.
 */
export function selectGroundedPersonalClaims(
  claims: readonly GroundedPersonalClaim[],
  sources: readonly PersonalClaimCitation[],
  keep: (claim: GroundedPersonalClaim) => boolean,
): PersonalClaimSelection {
  const previousSources = new Map(sources.map((source) => [source.candidateId, source]));
  const numbers = new Map<string, PersonalClaimCitation>();
  const keptSources: PersonalClaimCitation[] = [];
  const kept: GroundedPersonalClaim[] = [];
  const dropped: GroundedPersonalClaim[] = [];
  for (const claim of claims) {
    if (!keep(claim)) {
      dropped.push(claim);
      continue;
    }
    const citations: number[] = [];
    let usable = true;
    for (const id of claim.subjectIds) {
      let source = numbers.get(id);
      if (!source) {
        const previous = previousSources.get(id);
        if (!previous) {
          usable = false;
          break;
        }
        source = { ...previous, number: keptSources.length + 1 };
        numbers.set(id, source);
        keptSources.push(source);
      }
      citations.push(source.number);
    }
    if (!usable) {
      dropped.push(claim);
      continue;
    }
    const ordinal = kept.length + 1;
    kept.push({ ...claim, id: `c${ordinal}`, ordinal, citations });
  }
  const text = kept.map((claim) =>
    `${claim.text}${claim.citations.map((number) => ` [${number}]`).join("")}`).join("\n");
  return { claims: kept, sources: keptSources, text, dropped };
}

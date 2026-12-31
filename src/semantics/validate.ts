import { PERSONAL_QUERY_NEUTRAL_DEFAULTS, type PersonalQuery } from "../answer/personal-query";
import {
  SEMANTIC_RESEARCH_MAX_SUBQUESTIONS,
  SEMANTIC_RESEARCH_PLANS,
  type SemanticResearchRouting,
} from "./research";
import {
  CONVERSATION_REQUEST_ACTIONS,
  CONVERSATION_REQUEST_MAX_ORDINAL,
  CONVERSATION_REQUEST_MAX_ORDINALS,
  CONVERSATION_REQUEST_SUBJECTS,
  CONVERSATION_REQUEST_TARGET_KINDS,
  SEMANTIC_ENTITY_TYPES,
  SEMANTIC_INTENTS,
  SEMANTIC_OPERATIONS,
  SEMANTIC_RELATIONS,
  type ConversationRequest,
  type SemanticCandidate,
  type SemanticAnswer,
  type SemanticClassification,
  type SemanticConversationTargets,
  type SemanticExtraction,
  type SemanticField,
  type SemanticRanking,
  type SemanticRelevance,
  type SemanticRequest,
  type SemanticResolution,
  type SemanticSimilarity,
  type SemanticSufficiency,
  type SemanticUnderstanding,
} from "./types";

export interface OutputProblem {
  ok: false;
  detail: string;
  unknownId: boolean;
}

import { independentStorageSpans } from './storage-spans';
import { talkNeeds } from './talk-needs';
export type Validated<T> = { ok: true; value: T } | OutputProblem;

const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const CANDIDATE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

const PERSONAL_QUERY_OPERATIONS = ["list", "count", "search", "history", "detail", "compare", "reread", "profile", "opinion", "recommend"] as const;
const PERSONAL_QUERY_SCOPES = ["all", "previous"] as const;
const PERSONAL_QUERY_COMBINES = ["any", "all"] as const;
const PERSONAL_QUERY_ACTIVITIES = ["any", "saved", "read", "discussed"] as const;
const PERSONAL_QUERY_KINDS = ["any", "paper", "original", "review", "tutorial"] as const;
const PERSONAL_QUERY_FORMATS = ["brief", "normal", "detailed", "titles", "table"] as const;
const PERSONAL_QUERY_DISCOVERIES = ["timeline", "connections", "open-questions", "recap", "gaps"] as const;
const PERSONAL_QUERY_HOST_ACTIONS = ["collect", "select", "expand"] as const;
const PERSONAL_QUERY_HOST_ACTION_KEYS = new Set(["kind", "ordinal"]);
const PERSONAL_QUERY_PREFERENCE_SCOPES = ["answer", "evidence", "list", "detail", "recommendation"] as const;
const PERSONAL_QUERY_MAX_GROUPS = 8;
const PERSONAL_QUERY_MAX_TERMS = 8;
const PERSONAL_QUERY_MAX_TERM_CHARS = 120;
const PERSONAL_QUERY_MAX_TOTAL_TERMS = 48;
const PERSONAL_QUERY_MAX_ORDINAL = 40;
const PERSONAL_QUERY_MAX_VIEW = 4;
const PERSONAL_QUERY_MAX_FIELDS = 8;
const PERSONAL_QUERY_MAX_FIELD_CHARS = 80;
const PERSONAL_QUERY_MAX_EXCLUDED_ORDINALS = 20;
const PERSONAL_QUERY_MAX_ASSUMPTIONS = 8;
const PERSONAL_QUERY_MAX_ASSUMPTION_CHARS = 400;
const PERSONAL_QUERY_MAX_RELATION_REFS = 12;
const PERSONAL_QUERY_MAX_RELATION_KIND_CHARS = 80;
const PERSONAL_QUERY_MAX_GOAL_CHARS = 600;
const PERSONAL_QUERY_MAX_EVIDENCE_NEEDS = 8;
const PERSONAL_QUERY_MAX_EVIDENCE_NEED_CHARS = 400;
const PERSONAL_QUERY_MAX_ANSWER_PREFERENCES = 6;
const PERSONAL_QUERY_MAX_PREFERENCE_CHARS = 300;
const CONVERSATION_MAX_VIEWS = 4;
const CONVERSATION_MAX_SUBJECT_CHARS = 200;
const CONVERSATION_MAX_COUNT = 2_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function validCandidateId(value: unknown): value is string {
  return typeof value === "string" && CANDIDATE_ID.test(value);
}

function invalid(detail: string, unknownId = false): OutputProblem {
  return { ok: false, detail, unknownId };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Only an absent JSON key is defaulted; an explicit invalid value is still rejected. */
function omitted(value: Record<string, unknown>, key: string): boolean {
  return !Object.prototype.hasOwnProperty.call(value, key);
}

function text(value: unknown, max: number, min = 1): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length >= min && clean.length <= max ? clean : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function score(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function stringList(value: unknown, maxItems: number, maxChars: number, minChars = 1): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const out: string[] = [];
  for (const item of value) {
    const clean = text(item, maxChars, minChars);
    if (clean === null) return null;
    out.push(clean);
  }
  return out;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : null;
}

/**
 * A personal query is model-authored shape, not a retrieval decision: this checks bounds and enums
 * only. Fields added after the first provider contract are optional; absence means "not asked" and
 * stays absent rather than becoming a host default. The validator never reads the library and never
 * decides which saved item a term matches; the host revalidates every field against authorized
 * evidence.
 */
function personalTermGroups(value: unknown, path: string): Validated<string[][]> {
  if (!Array.isArray(value) || value.length > PERSONAL_QUERY_MAX_GROUPS) {
    return invalid(`${path} must be an array of at most ${PERSONAL_QUERY_MAX_GROUPS} clauses`);
  }
  const groups: string[][] = [];
  let total = 0;
  for (const [index, group] of value.entries()) {
    if (!Array.isArray(group) || group.length < 1 || group.length > PERSONAL_QUERY_MAX_TERMS) {
      return invalid(`${path}[${index}] must be a non-empty array of at most ${PERSONAL_QUERY_MAX_TERMS} equivalent terms`);
    }
    const terms: string[] = [];
    for (const [termIndex, term] of group.entries()) {
      const clean = text(term, PERSONAL_QUERY_MAX_TERM_CHARS);
      if (clean === null) {
        return invalid(`${path}[${index}][${termIndex}] must be a non-empty string of at most ${PERSONAL_QUERY_MAX_TERM_CHARS} characters`);
      }
      if (terms.includes(clean)) continue;
      terms.push(clean);
      total += 1;
      if (total > PERSONAL_QUERY_MAX_TOTAL_TERMS) {
        return invalid(`${path} must contain at most ${PERSONAL_QUERY_MAX_TOTAL_TERMS} terms in total`);
      }
    }
    groups.push(terms);
  }
  return { ok: true, value: groups };
}

function personalQueryFields(value: unknown): Validated<string[]> {
  if (!Array.isArray(value) || value.length > PERSONAL_QUERY_MAX_FIELDS) {
    return invalid(`personalQuery.fields must be an array of at most ${PERSONAL_QUERY_MAX_FIELDS} names`);
  }
  const names: string[] = [];
  for (const [index, item] of value.entries()) {
    const clean = text(item, PERSONAL_QUERY_MAX_FIELD_CHARS);
    if (clean === null) {
      return invalid(`personalQuery.fields[${index}] must be a non-empty string of at most ${PERSONAL_QUERY_MAX_FIELD_CHARS} characters`);
    }
    if (!names.includes(clean)) names.push(clean);
  }
  return { ok: true, value: names };
}

function personalQueryExcludedOrdinals(value: unknown): Validated<number[]> {
  if (!Array.isArray(value) || value.length > PERSONAL_QUERY_MAX_EXCLUDED_ORDINALS) {
    return invalid(`personalQuery.excludeOrdinals must be an array of at most ${PERSONAL_QUERY_MAX_EXCLUDED_ORDINALS} positions`);
  }
  const ordinals: number[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > PERSONAL_QUERY_MAX_ORDINAL) {
      return invalid(`personalQuery.excludeOrdinals[${index}] must be an integer from 1 to ${PERSONAL_QUERY_MAX_ORDINAL}`);
    }
    if (!ordinals.includes(item)) ordinals.push(item);
  }
  return { ok: true, value: ordinals };
}

function personalStringList(value: unknown, path: string, maxItems: number, maxChars: number): Validated<string[]> {
  if (!Array.isArray(value) || value.length > maxItems) {
    return invalid(`${path} must be an array of at most ${maxItems} strings`);
  }
  const items: string[] = [];
  for (const [index, item] of value.entries()) {
    const clean = text(item, maxChars);
    if (clean === null) {
      return invalid(`${path}[${index}] must be a non-empty string of at most ${maxChars} characters`);
    }
    if (!items.includes(clean)) items.push(clean);
  }
  return { ok: true, value: items };
}

function personalQueryRelationRefs(value: unknown): Validated<PersonalQuery["relationRefs"]> {
  if (!Array.isArray(value) || value.length > PERSONAL_QUERY_MAX_RELATION_REFS) {
    return invalid(`personalQuery.relationRefs must be an array of at most ${PERSONAL_QUERY_MAX_RELATION_REFS} references`);
  }
  const refs: NonNullable<PersonalQuery["relationRefs"]> = [];
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (!record(item)) return invalid(`personalQuery.relationRefs[${index}] must be an object`);
    for (const key of ["from", "to"] as const) {
      const position = item[key];
      if (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > PERSONAL_QUERY_MAX_ORDINAL) {
        return invalid(`personalQuery.relationRefs[${index}].${key} must be an integer from 1 to ${PERSONAL_QUERY_MAX_ORDINAL}`);
      }
    }
    if (item.from === item.to) return invalid(`personalQuery.relationRefs[${index}] must relate two different positions`);
    let kind: string | undefined;
    if (item.kind !== undefined && item.kind !== null) {
      const clean = text(item.kind, PERSONAL_QUERY_MAX_RELATION_KIND_CHARS);
      if (clean === null) {
        return invalid(`personalQuery.relationRefs[${index}].kind must be a non-empty string of at most ${PERSONAL_QUERY_MAX_RELATION_KIND_CHARS} characters`);
      }
      kind = clean;
    }
    const key = `${item.from}:${item.to}:${kind ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(kind === undefined ? { from: item.from as number, to: item.to as number } : { from: item.from as number, to: item.to as number, kind });
  }
  return { ok: true, value: refs };
}

function isoDate(value: unknown): string | null {
  const clean = text(value, 10, 10);
  if (!clean || !ISO_DATE.test(clean)) return null;
  const parsed = new Date(`${clean}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === clean ? clean : null;
}

function personalQueryDateWindow(value: unknown): Validated<NonNullable<PersonalQuery["dateWindow"]>> {
  if (!record(value)) return invalid("personalQuery.dateWindow must be an object");
  let from: string | null = null;
  if (value.from !== undefined && value.from !== null) {
    from = isoDate(value.from);
    if (from === null) return invalid("personalQuery.dateWindow.from must be an ISO date (YYYY-MM-DD)");
  }
  let to: string | null = null;
  if (value.to !== undefined && value.to !== null) {
    to = isoDate(value.to);
    if (to === null) return invalid("personalQuery.dateWindow.to must be an ISO date (YYYY-MM-DD)");
  }
  if (from === null && to === null) return invalid("personalQuery.dateWindow must name from or to");
  if (from !== null && to !== null && from > to) return invalid("personalQuery.dateWindow.from must not be after to");
  return { ok: true, value: { from, to } };
}

function personalQueryAnswerPreferences(value: unknown): Validated<PersonalQuery["answerPreferences"]> {
  if (!Array.isArray(value) || value.length > PERSONAL_QUERY_MAX_ANSWER_PREFERENCES) {
    return invalid(`personalQuery.answerPreferences must be an array of at most ${PERSONAL_QUERY_MAX_ANSWER_PREFERENCES} preferences`);
  }
  const preferences: NonNullable<PersonalQuery["answerPreferences"]> = [];
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (!record(item)) return invalid(`personalQuery.answerPreferences[${index}] must be an object`);
    const scope = oneOf(item.scope, PERSONAL_QUERY_PREFERENCE_SCOPES);
    if (!scope) {
      return invalid(`personalQuery.answerPreferences[${index}].scope must be one of: ${PERSONAL_QUERY_PREFERENCE_SCOPES.join(", ")}`);
    }
    const clean = text(item.text, PERSONAL_QUERY_MAX_PREFERENCE_CHARS);
    if (clean === null) {
      return invalid(`personalQuery.answerPreferences[${index}].text must be a non-empty string of at most ${PERSONAL_QUERY_MAX_PREFERENCE_CHARS} characters`);
    }
    const key = `${scope}:${clean}`;
    if (seen.has(key)) continue;
    seen.add(key);
    preferences.push({ scope, text: clean });
  }
  return { ok: true, value: preferences };
}

/**
 * The model may ask the host to act on a displayed result, but may not choose an internal row,
 * snapshot or task id. Extra keys are rejected instead of ignored so an id cannot arrive through
 * this field even when a provider adds one by habit. Selection uses the position in the visible view;
 * the host resolves that view and rechecks its authorization before offering a confirmation.
 */
function personalQueryHostAction(
  value: unknown,
  scope: PersonalQuery["scope"],
  ordinal: number | null,
): Validated<NonNullable<PersonalQuery["hostAction"]>> {
  if (!record(value)) return invalid("personalQuery.hostAction must be an object");
  for (const key of Object.keys(value)) {
    if (!PERSONAL_QUERY_HOST_ACTION_KEYS.has(key)) {
      return invalid(`personalQuery.hostAction.${key} is not a host-action field; the host chooses row, snapshot and task ids`);
    }
  }
  const kind = oneOf(value.kind, PERSONAL_QUERY_HOST_ACTIONS);
  if (!kind) return invalid(`personalQuery.hostAction.kind must be one of: ${PERSONAL_QUERY_HOST_ACTIONS.join(", ")}`);
  let position: number | null = null;
  if (value.ordinal !== undefined && value.ordinal !== null) {
    if (typeof value.ordinal !== "number" || !Number.isInteger(value.ordinal) || value.ordinal < 1 || value.ordinal > PERSONAL_QUERY_MAX_ORDINAL) {
      return invalid(`personalQuery.hostAction.ordinal must be null or an integer from 1 to ${PERSONAL_QUERY_MAX_ORDINAL}`);
    }
    position = value.ordinal;
  }
  if (kind === "select") {
    if (scope !== "previous") return invalid("personalQuery.hostAction=select requires personalQuery.scope=previous");
    const selected = position ?? ordinal;
    if (selected === null) return invalid("personalQuery.hostAction=select requires an ordinal");
    if (position !== null && ordinal !== null && position !== ordinal) {
      return invalid("personalQuery.hostAction.ordinal must match personalQuery.ordinal");
    }
    return { ok: true, value: { kind, ordinal: selected } };
  }
  if (position !== null) return invalid(`personalQuery.hostAction=${kind} must not name a position`);
  if (ordinal !== null) return invalid(`personalQuery.ordinal is only valid with personalQuery.hostAction=select`);
  if (kind === "expand" && scope !== "previous") return invalid("personalQuery.hostAction=expand requires personalQuery.scope=previous");
  return { ok: true, value: { kind } };
}

/**
 * A sparse plan that names a displayed view, position or host action is necessarily a previous-view
 * query; otherwise its absence means the person is asking about a new subject. This inference only
 * narrows the scope and never invents a position, view or filter.
 */
function personalScopeFor(value: Record<string, unknown>): PersonalQuery["scope"] {
  // A detail operation is read-only; a contradictory action attached to it must not decide the
  // scope after the action is discarded.
  const action = value.operation === "detail" ? null : record(value.hostAction) ? value.hostAction.kind : null;
  const previous = (value.ordinal !== undefined && value.ordinal !== null)
    || (value.view !== undefined && value.view !== null)
    || (Array.isArray(value.excludeOrdinals) && value.excludeOrdinals.length > 0)
    || (Array.isArray(value.relationRefs) && value.relationRefs.length > 0)
    || action === "select"
    || action === "expand";
  return previous ? "previous" : "all";
}

function validatePersonalQuery(value: unknown, selectionRequest: boolean): Validated<PersonalQuery> {
  if (!record(value)) return invalid("personalQuery must be null or an object");
  const operation = oneOf(value.operation, PERSONAL_QUERY_OPERATIONS);
  if (!operation) return invalid(`personalQuery.operation must be one of: ${PERSONAL_QUERY_OPERATIONS.join(", ")}`);
  const scope = oneOf(omitted(value, "scope") ? personalScopeFor(value) : value.scope, PERSONAL_QUERY_SCOPES);
  if (!scope) return invalid(`personalQuery.scope must be one of: ${PERSONAL_QUERY_SCOPES.join(", ")}`);
  const combine = oneOf(omitted(value, "combine") ? PERSONAL_QUERY_NEUTRAL_DEFAULTS.combine : value.combine, PERSONAL_QUERY_COMBINES);
  if (!combine) return invalid(`personalQuery.combine must be one of: ${PERSONAL_QUERY_COMBINES.join(", ")}`);
  const include = personalTermGroups(omitted(value, "include") ? PERSONAL_QUERY_NEUTRAL_DEFAULTS.include : value.include, "personalQuery.include");
  if (!include.ok) return include;
  // A wholly absent inclusion/exclusion pair is the neutral "no concepts" plan. A provider that
  // did emit an inclusion must also emit its exclusions, so an omitted hard filter is never guessed.
  if (omitted(value, "exclude") && !omitted(value, "include")) {
    return invalid("personalQuery.exclude must be an explicit array; use [] when nothing is negated");
  }
  const exclude = personalTermGroups(omitted(value, "include") && omitted(value, "exclude") ? [] : value.exclude, "personalQuery.exclude");
  if (!exclude.ok) return exclude;
  const activity = oneOf(omitted(value, "activity") ? PERSONAL_QUERY_NEUTRAL_DEFAULTS.activity : value.activity, PERSONAL_QUERY_ACTIVITIES);
  if (!activity) return invalid(`personalQuery.activity must be one of: ${PERSONAL_QUERY_ACTIVITIES.join(", ")}`);
  const kind = oneOf(omitted(value, "kind") ? PERSONAL_QUERY_NEUTRAL_DEFAULTS.kind : value.kind, PERSONAL_QUERY_KINDS);
  if (!kind) return invalid(`personalQuery.kind must be one of: ${PERSONAL_QUERY_KINDS.join(", ")}`);
  let ordinal: number | null = null;
  if (!omitted(value, "ordinal") && value.ordinal !== null) {
    if (typeof value.ordinal !== "number" || !Number.isInteger(value.ordinal) || value.ordinal < 1 || value.ordinal > PERSONAL_QUERY_MAX_ORDINAL) {
      return invalid(`personalQuery.ordinal must be null or an integer from 1 to ${PERSONAL_QUERY_MAX_ORDINAL}`);
    }
    ordinal = value.ordinal;
  }
  if (ordinal !== null && scope !== "previous") return invalid("personalQuery.ordinal requires personalQuery.scope=previous");

  let view: number | undefined;
  if (value.view !== undefined && value.view !== null) {
    if (typeof value.view !== "number" || !Number.isInteger(value.view) || value.view < 1 || value.view > PERSONAL_QUERY_MAX_VIEW) {
      return invalid(`personalQuery.view must be an integer from 1 to ${PERSONAL_QUERY_MAX_VIEW}`);
    }
    view = value.view;
  }
  if (view !== undefined && scope !== "previous") return invalid("personalQuery.view requires personalQuery.scope=previous");

  let format: PersonalQuery["format"] | undefined;
  if (value.format !== undefined && value.format !== null) {
    const parsed = oneOf(value.format, PERSONAL_QUERY_FORMATS);
    if (!parsed) return invalid(`personalQuery.format must be one of: ${PERSONAL_QUERY_FORMATS.join(", ")}`);
    format = parsed;
  }

  let fields: string[] | undefined;
  if (value.fields !== undefined && value.fields !== null) {
    const parsed = personalQueryFields(value.fields);
    if (!parsed.ok) return parsed;
    fields = parsed.value;
  }

  let excludeOrdinals: number[] | undefined;
  if (value.excludeOrdinals !== undefined && value.excludeOrdinals !== null) {
    const parsed = personalQueryExcludedOrdinals(value.excludeOrdinals);
    if (!parsed.ok) return parsed;
    excludeOrdinals = parsed.value;
  }
  if (excludeOrdinals?.length && scope !== "previous") return invalid("personalQuery.excludeOrdinals requires personalQuery.scope=previous");

  let correction: boolean | undefined;
  if (value.correction !== undefined && value.correction !== null) {
    const parsed = bool(value.correction);
    if (parsed === null) return invalid("personalQuery.correction must be a boolean");
    correction = parsed;
  }

  let clues: string[][] | undefined;
  if (value.clues !== undefined && value.clues !== null) {
    const parsed = personalTermGroups(value.clues, "personalQuery.clues");
    if (!parsed.ok) return parsed;
    clues = parsed.value;
  }

  let assumptions: string[] | undefined;
  if (value.assumptions !== undefined && value.assumptions !== null) {
    const parsed = personalStringList(value.assumptions, "personalQuery.assumptions", PERSONAL_QUERY_MAX_ASSUMPTIONS, PERSONAL_QUERY_MAX_ASSUMPTION_CHARS);
    if (!parsed.ok) return parsed;
    assumptions = parsed.value;
  }

  let relationRefs: PersonalQuery["relationRefs"];
  if (value.relationRefs !== undefined && value.relationRefs !== null) {
    const parsed = personalQueryRelationRefs(value.relationRefs);
    if (!parsed.ok) return parsed;
    relationRefs = parsed.value;
  }
  if (relationRefs?.length && scope !== "previous") return invalid("personalQuery.relationRefs requires personalQuery.scope=previous");

  let goal: string | undefined;
  if (value.goal !== undefined && value.goal !== null) {
    const parsed = text(value.goal, PERSONAL_QUERY_MAX_GOAL_CHARS);
    if (parsed === null) return invalid(`personalQuery.goal must be a non-empty string of at most ${PERSONAL_QUERY_MAX_GOAL_CHARS} characters`);
    goal = parsed;
  }

  let evidenceNeeds: string[] | undefined;
  if (value.evidenceNeeds !== undefined && value.evidenceNeeds !== null) {
    const parsed = personalStringList(value.evidenceNeeds, "personalQuery.evidenceNeeds", PERSONAL_QUERY_MAX_EVIDENCE_NEEDS, PERSONAL_QUERY_MAX_EVIDENCE_NEED_CHARS);
    if (!parsed.ok) return parsed;
    evidenceNeeds = parsed.value;
  }

  let dateWindow: PersonalQuery["dateWindow"];
  if (value.dateWindow !== undefined && value.dateWindow !== null) {
    const parsed = personalQueryDateWindow(value.dateWindow);
    if (!parsed.ok) return parsed;
    dateWindow = parsed.value;
  }

  let answerPreferences: PersonalQuery["answerPreferences"];
  if (value.answerPreferences !== undefined && value.answerPreferences !== null) {
    const parsed = personalQueryAnswerPreferences(value.answerPreferences);
    if (!parsed.ok) return parsed;
    answerPreferences = parsed.value;
  }

  let discovery: PersonalQuery["discovery"];
  if (value.discovery !== undefined && value.discovery !== null) {
    const parsed = oneOf(value.discovery, PERSONAL_QUERY_DISCOVERIES);
    if (!parsed) return invalid(`personalQuery.discovery must be one of: ${PERSONAL_QUERY_DISCOVERIES.join(", ")}`);
    discovery = parsed;
  }

  let hostAction: PersonalQuery["hostAction"];
  // A detail question is read-only. Preserve a requested selection solely for a host
  // preview of the same previous position. The host must still authorize the view.
  const selection = selectionRequest && scope === "previous" && ordinal !== null && record(value.hostAction)
    && value.hostAction.kind === "select";
  if ((operation !== "detail" || selection) && value.hostAction !== undefined && value.hostAction !== null) {
    const parsed = personalQueryHostAction(value.hostAction, scope, ordinal);
    if (!parsed.ok) return parsed;
    hostAction = parsed.value;
  }

  const query: PersonalQuery = { operation, scope, combine, include: include.value, exclude: exclude.value, activity, kind, ordinal };
  if (view !== undefined) query.view = view;
  if (format !== undefined) query.format = format;
  if (fields !== undefined) query.fields = fields;
  if (excludeOrdinals !== undefined) query.excludeOrdinals = excludeOrdinals;
  if (correction !== undefined) query.correction = correction;
  if (clues !== undefined) query.clues = clues;
  if (assumptions !== undefined) query.assumptions = assumptions;
  if (relationRefs !== undefined) query.relationRefs = relationRefs;
  if (goal !== undefined) query.goal = goal;
  if (value.recordSource != null) {
    if (value.recordSource !== 'own-messages' && value.recordSource !== 'mixed') return invalid('invalid personalQuery.recordSource');
    query.recordSource = value.recordSource;
  }
  if (evidenceNeeds !== undefined) query.evidenceNeeds = evidenceNeeds;
  if (dateWindow !== undefined) query.dateWindow = dateWindow;
  if (answerPreferences !== undefined) query.answerPreferences = answerPreferences;
  if (discovery !== undefined) query.discovery = discovery;
  if (hostAction !== undefined) query.hostAction = hostAction;
  return { ok: true, value: query };
}

function candidateIds(request: SemanticRequest): Set<string> {
  return new Set((request.candidates ?? []).map((candidate) => candidate.id));
}

function unknownId(path: string, value: unknown): OutputProblem {
  return invalid(`${path} names "${String(value)}", which was not offered`, true);
}

const CONVERSATION_REQUEST_KEYS = new Set(["action", "target", "ordinals", "all", "subject"]);

/**
 * The model chooses an action and a per-turn candidate code, nothing else. The host resolves that
 * code against the projection it built and rechecks authorization; this validator only proves the
 * code was offered, the shape is bounded, and the action cannot be mixed with a capability that
 * would answer for it. Media positions are one-based and only exist where the host offered them.
 */
function validateConversationRequest(
  request: SemanticRequest,
  value: unknown,
  intents: SemanticUnderstanding["intents"],
): Validated<ConversationRequest> {
  if (!record(value)) return invalid("conversationRequest must be null or an object");
  for (const key of Object.keys(value)) {
    if (!CONVERSATION_REQUEST_KEYS.has(key)) {
      return invalid(`conversationRequest.${key} is not a request field; the host resolves targets and never accepts ids, urls or credentials here`);
    }
  }
  const action = oneOf(value.action, CONVERSATION_REQUEST_ACTIONS);
  if (!action) return invalid(`conversationRequest.action must be one of: ${CONVERSATION_REQUEST_ACTIONS.join(", ")}`);
  const offered = candidateIds(request);
  let target: string | null = null;
  if (value.target !== undefined && value.target !== null) {
    if (typeof value.target !== "string" || !offered.has(value.target)) return unknownId("conversationRequest.target", value.target);
    const candidate = request.candidates?.find((entry) => entry.id === value.target);
    if (!candidate?.kind || !(CONVERSATION_REQUEST_TARGET_KINDS as readonly string[]).includes(candidate.kind)) {
      return invalid("conversationRequest.target must name an offered conversation, task or post candidate; a capability or an unnamed candidate is not an executable target");
    }
    target = value.target;
  }
  let ordinals: number[] = [];
  if (value.ordinals !== undefined && value.ordinals !== null) {
    if (!Array.isArray(value.ordinals) || value.ordinals.length > CONVERSATION_REQUEST_MAX_ORDINALS) {
      return invalid(`conversationRequest.ordinals must be an array of at most ${CONVERSATION_REQUEST_MAX_ORDINALS} positions`);
    }
    for (const [index, ordinal] of value.ordinals.entries()) {
      if (typeof ordinal !== "number" || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > CONVERSATION_REQUEST_MAX_ORDINAL) {
        return invalid(`conversationRequest.ordinals[${index}] must be an integer from 1 to ${CONVERSATION_REQUEST_MAX_ORDINAL}`);
      }
      if (ordinals.includes(ordinal)) return invalid(`conversationRequest.ordinals[${index}] is duplicated`);
      ordinals.push(ordinal);
    }
  }
  let all = false;
  if (value.all !== undefined && value.all !== null) {
    const parsed = bool(value.all);
    if (parsed === null) return invalid("conversationRequest.all must be a boolean");
    all = parsed;
  }
  // `subject` is the one non-target status subject. An explicit null is absence and may accompany
  // any action; a real subject is only meaningful on a bare status, where a target or a media
  // option would silently combine two different operations.
  let subject: ConversationRequest["subject"] | undefined;
  if (value.subject !== undefined) {
    if (value.subject !== null && !(CONVERSATION_REQUEST_SUBJECTS as readonly unknown[]).includes(value.subject)) {
      return invalid(`conversationRequest.subject must be null or one of: ${CONVERSATION_REQUEST_SUBJECTS.join(", ")}`);
    }
    if (value.subject !== null) {
      if (action !== "status") return invalid("conversationRequest.subject is only valid with action=status");
      if (target !== null) return invalid("conversationRequest.subject names no target; use a targetless status");
      if (ordinals.length || all) return invalid("conversationRequest.subject cannot be combined with media positions");
    }
    subject = value.subject as ConversationRequest["subject"];
  }
  const media = action === "media" || action === "retry-images";
  if (ordinals.length && !media) return invalid("conversationRequest.ordinals is only valid for media or retry-images");
  if (all && !media) return invalid("conversationRequest.all is only valid for media or retry-images");
  if (all && ordinals.length) return invalid("conversationRequest.all and conversationRequest.ordinals are mutually exclusive");
  if (action === "confirm" && !intents.some((intent) => intent.kind === "confirmation")) {
    return invalid("conversationRequest=confirm requires an explicit confirmation intent");
  }
  if (action === "decline" && !intents.some((intent) => intent.kind === "cancellation")) {
    return invalid("conversationRequest=decline requires an explicit cancellation intent");
  }
  // With a host projection present, a completely empty target list proves this turn authorized no
  // conversation target. A named target then cannot be a legacy candidate or an invented id.
  if (target !== null && request.conversationTargets !== undefined && request.conversationTargets.codes.length === 0) {
    return invalid("conversationRequest.target names no target authorized for this turn");
  }
  return {
    ok: true,
    value: {
      action,
      target,
      ordinals,
      all,
      ...(value.subject === undefined ? {} : { subject }),
    },
  };
}

function maxItems(request: SemanticRequest): number {
  return Math.max(1, Math.min(40, request.maxItems ?? 20));
}

import { outputRequest } from '../answer/output-request';

function validateResearch(value: unknown): Validated<SemanticResearchRouting> {
  if (!record(value)) return invalid("research must be an object");
  const plan = oneOf(value.plan, SEMANTIC_RESEARCH_PLANS);
  if (!plan) return invalid(`research.plan must be one of: ${SEMANTIC_RESEARCH_PLANS.join(", ")}`);
  if (omitted(value, "subquestions") || value.subquestions === null) return { ok: true, value: { plan, subquestions: [] } };
  if (!Array.isArray(value.subquestions) || value.subquestions.length > SEMANTIC_RESEARCH_MAX_SUBQUESTIONS) {
    return invalid(`research.subquestions must be an array of at most ${SEMANTIC_RESEARCH_MAX_SUBQUESTIONS} explicit sub-questions`);
  }
  const subquestions: string[] = [];
  for (const [index, item] of value.subquestions.entries()) {
    const clean = text(item, 300);
    if (!clean) return invalid(`research.subquestions[${index}] must be a bounded non-empty string`);
    subquestions.push(clean);
  }
  return { ok: true, value: { plan, subquestions } };
}

function validateUnderstanding(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticUnderstanding> {
  const rawLang = typeof value.language === "string" ? value.language.trim().replace(/_/g, "-").split(/[/,\s]+/u)[0] ?? "" : "";
  const language = rawLang && LANGUAGE.test(rawLang) ? rawLang : text(value.language, 40);
  if (!language || !LANGUAGE.test(language)) return invalid("language must be a BCP-47-like tag");
  if (!Array.isArray(value.intents) || value.intents.length < 1 || value.intents.length > 8) return invalid("intents must contain 1 to 8 items");
  const intents: SemanticUnderstanding["intents"] = [];
  for (const [index, item] of value.intents.entries()) {
    if (!record(item)) return invalid(`intents[${index}] must be an object`);
    if (typeof item.kind !== "string" || !(SEMANTIC_INTENTS as readonly string[]).includes(item.kind)) return invalid(`intents[${index}].kind is not a known intent`);
    // A sparse intent without a score is neutral, never a stronger claim about the person's meaning.
    const confidence = omitted(item, "confidence") ? 0.5 : score(item.confidence);
    if (confidence === null) return invalid(`intents[${index}].confidence must be between 0 and 1`);
    intents.push({ kind: item.kind as SemanticUnderstanding["intents"][number]["kind"], confidence });
  }
  const entityItems = omitted(value, "entities") ? [] : value.entities;
  if (!Array.isArray(entityItems) || entityItems.length > 32) return invalid("entities must be an array of at most 32 items");
  const entities: SemanticUnderstanding["entities"] = [];
  for (const [index, item] of entityItems.entries()) {
    if (!record(item)) return invalid(`entities[${index}] must be an object`);
    const label = text(item.text, 300);
    if (!label) return invalid(`entities[${index}].text must be a bounded non-empty string`);
    const entityType = typeof item.type === "string" && (SEMANTIC_ENTITY_TYPES as readonly string[]).includes(item.type)
      ? item.type
      : (typeof item.type === "string" && item.type.trim() ? "other" : null);
    if (!entityType) return invalid(`entities[${index}].type is not a known entity type`);
    entities.push({ text: label, type: entityType as SemanticUnderstanding["entities"][number]["type"] });
  }
  const referenceItems = omitted(value, "references") ? [] : value.references;
  if (!Array.isArray(referenceItems) || referenceItems.length > 16) return invalid("references must be an array of at most 16 items");
  const offered = candidateIds(request);
  const references: SemanticUnderstanding["references"] = [];
  for (const [index, item] of referenceItems.entries()) {
    if (!record(item)) return invalid(`references[${index}] must be an object`);
    const label = text(item.text, 300);
    if (!label) return invalid(`references[${index}].text must be a bounded non-empty string`);
    if (item.targetId !== null && item.targetId !== undefined) {
      if (typeof item.targetId !== "string" || !offered.has(item.targetId)) return unknownId(`references[${index}].targetId`, item.targetId);
      const candidate = request.candidates?.find(entry => entry.id === item.targetId);
      if (candidate?.kind !== "conversation") return invalid(`references[${index}].targetId must name a conversation candidate; a capability or other id is not a conversation`);
      references.push({ text: label, targetId: item.targetId });
    } else references.push({ text: label, targetId: null });
  }
  if (typeof value.relation !== "string" || !(SEMANTIC_RELATIONS as readonly string[]).includes(value.relation)) return invalid("relation is not a known relation");
  const informationNeed = text(value.informationNeed, 2000);
  if (informationNeed === null) return invalid("informationNeed must be a non-empty bounded string");
  const freshness = omitted(value, "freshness") ? "none" : value.freshness;
  if (typeof freshness !== "string" || !["none", "recent", "live"].includes(freshness)) return invalid("freshness is not none, recent or live");
  const conditions = stringList(value.conditions ?? [], 16, 500, 0);
  if (conditions === null) return invalid("conditions must be an array of at most 16 strings");
  const capabilityItems = omitted(value, "capabilityIds") ? [] : value.capabilityIds;
  if (!Array.isArray(capabilityItems) || capabilityItems.length > 8) return invalid("capabilityIds must be an array of at most 8 items");
  const capabilityIds: string[] = [];
  for (const [index, item] of capabilityItems.entries()) {
    if (typeof item !== "string" || !offered.has(item)) return unknownId(`capabilityIds[${index}]`, item);
    const candidate = request.candidates?.find(entry => entry.id === item);
    if (candidate?.kind !== "capability") return invalid(`capabilityIds[${index}] is not a capability candidate; use [] or an offered id whose kind is capability`);
    if (!capabilityIds.includes(item)) capabilityIds.push(item);
  }
  let conversationRequest: ConversationRequest | null = null;
  if (value.conversationRequest !== undefined && value.conversationRequest !== null) {
    const parsed = validateConversationRequest(request, value.conversationRequest, intents);
    if (!parsed.ok) return parsed;
    conversationRequest = parsed.value;
  }
  // Research routing is optional detail: the service validates its shape, while the engine keeps
  // the general plan whenever it is absent, an unexpected sub-question count, or not a general plan.
  let research: SemanticResearchRouting | null = null;
  if (value.research !== undefined && value.research !== null) {
    const parsed = validateResearch(value.research);
    if (!parsed.ok) return parsed;
    research = parsed.value;
  }
  // A generic status capability would answer before the host can resolve the actual delivered post
  // or task. The model must choose one: a conversation follow-up, or an independent capability.
  if (conversationRequest && capabilityIds.length) {
    return invalid("conversationRequest must not be combined with capabilityIds; a status capability cannot preempt the conversation follow-up");
  }
  let memory: SemanticUnderstanding["memory"] = null;
  if (value.memory !== undefined && value.memory !== null) {
    if (!record(value.memory)) return invalid("memory must be null or an object");
    const scope = value.memory.scope === "short" || value.memory.scope === "long" ? value.memory.scope : null;
    if (!scope) return invalid("memory.scope must be short or long");
    const area = value.memory.area === "research" || value.memory.area === "life" || value.memory.area === "general" ? value.memory.area : null;
    if (!area) return invalid("memory.area must be research, life or general");
    const visibility = value.memory.visibility === "project" || value.memory.visibility === "global" ? value.memory.visibility : null;
    if (!visibility) return invalid("memory.visibility must be project or global");
    const memoryText = text(value.memory.text, 2_000);
    if (!memoryText) return invalid("memory.text must be the person's own bounded words");
    const normalize = (input: string) => input.replace(/\s+/g, " ").trim();
    if (!normalize(request.text).includes(normalize(memoryText))) return invalid("memory.text must be copied from the person's message");
    const correction = value.memory.correction === undefined ? false : bool(value.memory.correction);
    if (correction === null) return invalid("memory.correction must be a boolean");
    const storage = text(value.memory.storageRequest, 300);
    const storageRequest = storage && request.text.includes(storage) && independentStorageSpans(request.text,storage,memoryText) ? storage : null;
    memory = { text: memoryText, scope, area, visibility, ...(storageRequest ? {storageRequest} : {}), ...(correction ? { correction: true } : {}) };
  }
  let personalQuery: PersonalQuery | null = null;
  if (value.personalQuery !== undefined && value.personalQuery !== null) {
    const parsed = validatePersonalQuery(value.personalQuery,
      intents.some(({ kind }) => kind === "request" || kind === "command") &&
      !intents.some(({ kind }) => kind === "question" || kind === "recall" || kind === "correction"));
    if (!parsed.ok) return parsed;
    personalQuery = parsed.value;
  }
  if (capabilityIds.includes("task.status") && !personalQuery && !intents.some(({ kind }) => kind === "status")) {
    return invalid("task.status requires a status intent about execution progress. Questions about a work's content or findings require a record query, not task status.");
  }
  if (!record(value.execution)) return invalid("execution must be an object");
  const execution = value.execution;
  if (typeof execution.route !== "string" || !["explore", "build", "operate"].includes(execution.route)) return invalid("execution.route is not valid");
  if (typeof execution.effort !== "string" || !["quick", "standard", "deep"].includes(execution.effort)) return invalid("execution.effort is not valid");
  if (typeof execution.shape !== "string" || !["single", "orchestrated"].includes(execution.shape)) return invalid("execution.shape is not valid");
  for (const key of ["web", "research", "chat"] as const) if (bool(execution[key]) === null) return invalid(`execution.${key} must be a boolean`);
  const knowledgeOnly = execution.knowledgeOnly === undefined ? false : bool(execution.knowledgeOnly);
  if (knowledgeOnly === null) return invalid("execution.knowledgeOnly must be a boolean");
  // Only a chat acknowledgement can be bound to the incoming turn. A task
  // or team synthesis must produce its own checked deliverable.
  let output=outputRequest(value.output, execution.chat && execution.shape==='single' ? request.text : '',request.text);
  // A recap copies every numeric literal in this message. A correction must
  // instead retire the old value and may need numbers from the previous turn.
  if (output?.repeatNumbers && (value.correctionScope === 'conversation' || value.correctionScope === 'turn')) {
    const { repeatNumbers: _, ...limits } = output;
    output = Object.keys(limits).length ? limits : undefined;
  }
  const rawCandidate = typeof value.candidateReply === "string" ? value.candidateReply.trim() : value.candidateReply;
  const candidateReply = rawCandidate === undefined || rawCandidate === null || rawCandidate === "" ? undefined : text(rawCandidate, 4_000);
  if (rawCandidate !== undefined && rawCandidate !== null && rawCandidate !== "" && !candidateReply) return invalid("candidateReply must be null or a bounded non-empty string");
  const needs = talkNeeds(value.talkNeeds,request.text);
  const correctionScope = oneOf(value.correctionScope, ['turn','conversation','project','long','unclear'] as const)
    ?? (value.correctionScope != null ? 'unclear' : undefined);
  const needsClarification = omitted(value, "needsClarification") ? false : bool(value.needsClarification);
  if (needsClarification === null) return invalid("needsClarification must be a boolean");
  const clarification = value.clarification === null || value.clarification === undefined ? null : text(value.clarification, 1000);
  if (value.clarification !== null && value.clarification !== undefined && clarification === null) return invalid("clarification must be null or a bounded string");
  if (needsClarification && !clarification) return invalid("needsClarification requires a clarification question");
  return {
    ok: true,
    value: {
      language,
      intents,
      entities,
      references,
      relation: value.relation as SemanticUnderstanding["relation"],
      informationNeed,
      freshness: freshness as SemanticUnderstanding["freshness"],
      conditions,
      ...(needs ? {talkNeeds:needs} : {}),
      ...(candidateReply ? {candidateReply} : {}),
      ...(output?.quantityOnly && (value.numericOperation==='integer' || value.numericOperation==='quantity')
        ? {numericOperation:value.numericOperation as 'integer'|'quantity'} : {}),
      ...(candidateReply && Array.isArray(value.candidateClaims) && value.candidateClaims.length===0 ? {candidateNoClaims:true as const} : {}),
      ...(correctionScope ? {correctionScope} : {}),
      ...(correctionScope==='conversation' && (value.relation==='correction' || (value.relation==='followup' &&
        intents.some(i=>i.kind==='request') && intents.some(i=>i.kind==='correction'))) &&
        (execution.route==='explore' || (execution.route==='build' && execution.chat && execution.shape==='orchestrated')) &&
        !execution.web && !execution.research && typeof value.revisitSource==='string' && value.revisitSource.trim() &&
        value.revisitSource.length<=300 && request.text.includes(value.revisitSource) &&
        request.text.indexOf(value.revisitSource)===request.text.lastIndexOf(value.revisitSource)
        ? {revisitSource:value.revisitSource} : {}),
      ...(value.memoryOnly === true && value.memory ? {memoryOnly:true} : {}),
      ...(value.taskSourceRequest===request.text.trim() && request.text.trim().length<=300 && execution.chat && execution.shape==='single'
        ? {taskSourceRequest:request.text.trim()} : {}),
      ...(output ? {output} : {}),
      needsClarification,
      clarification,
      capabilityIds,
      memory,
      ...(value.personalQuery === undefined ? {} : { personalQuery }),
      ...(value.conversationRequest === undefined ? {} : { conversationRequest }),
      ...(value.research === undefined ? {} : { research }),
      execution: {
        route: execution.route as SemanticUnderstanding["execution"]["route"],
        effort: execution.effort as SemanticUnderstanding["execution"]["effort"],
        shape: execution.shape as SemanticUnderstanding["execution"]["shape"],
        web: execution.web as boolean,
        research: execution.research as boolean,
        chat: execution.chat as boolean,
        knowledgeOnly,
      },
    },
  };
}

function validateClassification(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticClassification> {
  if (!request.labels?.length) return invalid("classify requires the caller's allowed labels");
  const label = text(value.label, 80);
  if (!label || !request.labels.includes(label)) return invalid(`label must be one of: ${request.labels.join(", ")}`);
  const labels = value.labels === undefined ? [label] : stringList(value.labels, 12, 80);
  if (labels === null || !labels.length) return invalid("labels must be a bounded string array");
  for (const item of labels) if (!request.labels.includes(item)) return invalid(`label "${item}" was not offered`);
  const confidence = value.confidence === null || value.confidence === undefined ? null : score(value.confidence);
  if (value.confidence !== null && value.confidence !== undefined && confidence === null) return invalid("confidence must be between 0 and 1");
  return { ok: true, value: { label, labels: [...new Set(labels)], confidence } };
}

function validateResolution(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticResolution> {
  const offered = candidateIds(request);
  if (!offered.size) return invalid("resolve requires candidates");
  let id: string | null = null;
  if (value.id !== null && value.id !== undefined) {
    if (typeof value.id !== "string" || !offered.has(value.id)) return unknownId("id", value.id);
    id = value.id;
  }
  const alternatives = value.alternatives === undefined ? [] : stringList(value.alternatives, offered.size, 128);
  if (alternatives === null) return invalid("alternatives must be a bounded string array");
  for (const item of alternatives) if (!offered.has(item)) return unknownId("alternatives", item);
  const confidence = value.confidence === null || value.confidence === undefined ? null : score(value.confidence);
  if (value.confidence !== null && value.confidence !== undefined && confidence === null) return invalid("confidence must be between 0 and 1");
  return { ok: true, value: { id, alternatives: [...new Set(alternatives)], confidence } };
}

function validateSimilarity(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticSimilarity> {
  const offered = candidateIds(request);
  if (!offered.size) return invalid("similarity requires candidates");
  if (!Array.isArray(value.items) || value.items.length > maxItems(request)) return invalid("items must be a bounded array");
  const seen = new Set<string>();
  const items: SemanticSimilarity["items"] = [];
  for (const [index, item] of value.items.entries()) {
    if (!record(item)) return invalid(`items[${index}] must be an object`);
    if (typeof item.id !== "string" || !offered.has(item.id)) return unknownId(`items[${index}].id`, item.id);
    if (seen.has(item.id)) return invalid(`items[${index}].id is duplicated`);
    seen.add(item.id);
    const valueScore = score(item.score);
    if (valueScore === null) return invalid(`items[${index}].score must be between 0 and 1`);
    items.push({ id: item.id, score: valueScore });
  }
  return { ok: true, value: { items } };
}

function validateRanking(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticRanking> {
  const offered = candidateIds(request);
  if (!offered.size) return invalid("rank requires candidates");
  if (!Array.isArray(value.order) || value.order.length < 1 || value.order.length > maxItems(request)) return invalid("order must be a bounded non-empty array");
  const seen = new Set<string>();
  const order: string[] = [];
  for (const [index, item] of value.order.entries()) {
    if (typeof item !== "string" || !offered.has(item)) return unknownId(`order[${index}]`, item);
    if (seen.has(item)) return invalid(`order[${index}] is duplicated`);
    seen.add(item);
    order.push(item);
  }
  return { ok: true, value: { order } };
}

function validateRelevance(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticRelevance> {
  const offered = candidateIds(request);
  if (!offered.size) return invalid("relevance requires candidates");
  if (!Array.isArray(value.items) || value.items.length > maxItems(request)) return invalid("items must be a bounded array");
  const seen = new Set<string>();
  const items: SemanticRelevance["items"] = [];
  for (const [index, item] of value.items.entries()) {
    if (!record(item)) return invalid(`items[${index}] must be an object`);
    if (typeof item.id !== "string" || !offered.has(item.id)) return unknownId(`items[${index}].id`, item.id);
    if (seen.has(item.id)) return invalid(`items[${index}].id is duplicated`);
    seen.add(item.id);
    const relevant = bool(item.relevant);
    if (relevant === null) return invalid(`items[${index}].relevant must be a boolean`);
    const reason = item.reason === null || item.reason === undefined ? null : text(item.reason, 400);
    if (item.reason !== null && item.reason !== undefined && reason === null) return invalid(`items[${index}].reason must be null or a bounded string`);
    items.push({ id: item.id, relevant, reason });
  }
  return { ok: true, value: { items } };
}

function validateSufficiency(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticSufficiency> {
  const sufficient = bool(value.sufficient);
  if (sufficient === null) return invalid("sufficient must be a boolean");
  const gaps = stringList(value.gaps ?? [], 16, 600, 0);
  if (gaps === null) return invalid("gaps must be a bounded string array");
  const followUps = stringList(value.followUps ?? [], 8, 600, 0);
  if (followUps === null) return invalid("followUps must be a bounded string array");
  if (sufficient && gaps.length) return invalid("sufficient cannot be true while gaps are named");
  return { ok: true, value: { sufficient, gaps, followUps } };
}

function validateAnswer(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticAnswer> {
  const offered = candidateIds(request);
  if (!offered.size) return invalid("answer requires evidence candidates");
  const format = typeof value.format === "string" && ["answer", "list", "gap"].includes(value.format) ? value.format as SemanticAnswer["format"] : null;
  if (!format) return invalid("format must be answer, list or gap");
  const reply = text(value.reply, 12_000, 1);
  if (reply === null) return invalid("reply must be a non-empty bounded string");
  const confident = bool(value.confident);
  if (confident === null) return invalid("confident must be a boolean");
  const used = value.usedIds === undefined ? [] : stringList(value.usedIds, maxItems(request), 128);
  if (used === null) return invalid("usedIds must be a bounded string array");
  const usedIds: string[] = [];
  for (const id of used) {
    if (!offered.has(id)) return unknownId("usedIds", id);
    if (!usedIds.includes(id)) usedIds.push(id);
  }
  const gaps = value.gaps === undefined ? [] : stringList(value.gaps, 16, 800, 0);
  if (gaps === null) return invalid("gaps must be a bounded string array");
  if (confident && !usedIds.length) return invalid("a confident answer must name at least one used evidence id");
  if (confident && gaps.length) return invalid("a confident answer cannot leave gaps");
  if (format === "gap" && confident) return invalid("format=gap must not be confident");
  return { ok: true, value: { format, reply, usedIds, gaps, confident } };
}

function validateExtraction(request: SemanticRequest, value: Record<string, unknown>): Validated<SemanticExtraction> {
  const fields = request.fields ?? [];
  if (!fields.length) return invalid("extract requires fields");
  if (!record(value.values)) return invalid("values must be an object");
  const keys = Object.keys(value.values);
  const allowed = new Set(fields.map((field) => field.name));
  for (const key of keys) if (!allowed.has(key)) return invalid(`values contains the unrequested field "${key}"`);
  const values: SemanticExtraction["values"] = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(value.values, field.name)) {
      // An optional field is a decision the provider may not have made. Absence stays absent and
      // is never turned into a guessed value; a required field remains a malformed response.
      if (field.optional === true) continue;
      return invalid(`values is missing "${field.name}"`);
    }
    const item = value.values[field.name];
    if (item === null) {
      values[field.name] = null;
      continue;
    }
    if (field.type === "string") {
      const clean = text(item, 4000, 0);
      if (clean === null) return invalid(`${field.name} must be a string`);
      values[field.name] = clean;
    } else if (field.type === "number") {
      if (typeof item !== "number" || !Number.isFinite(item)) return invalid(`${field.name} must be a finite number`);
      values[field.name] = item;
    } else if (field.type === "boolean") {
      const itemValue = bool(item);
      if (itemValue === null) return invalid(`${field.name} must be a boolean`);
      values[field.name] = itemValue;
    } else {
      const list = stringList(item, 32, 4000, 0);
      if (list === null) return invalid(`${field.name} must be a string array`);
      values[field.name] = list;
    }
  }
  return { ok: true, value: { values } };
}

export function validateSemanticOutput(request: SemanticRequest, raw: unknown): Validated<unknown> {
  if (!record(raw)) return invalid("the provider output must be a JSON object");
  switch (request.operation) {
    case "understand": return validateUnderstanding(request, raw);
    case "classify": return validateClassification(request, raw);
    case "resolve": return validateResolution(request, raw);
    case "similarity": return validateSimilarity(request, raw);
    case "rank": return validateRanking(request, raw);
    case "relevance": return validateRelevance(request, raw);
    case "sufficiency": return validateSufficiency(request, raw);
    case "extract": return validateExtraction(request, raw);
    case "answer": return validateAnswer(request, raw);
  }
}

const CONVERSATION_KEYS = new Set(["taskId", "relation", "intents", "subject", "views"]);
const CONVERSATION_VIEW_KEYS = new Set(["view", "count", "focus", "subject"]);

/** Reject anything that is not structured state, so a caller cannot smuggle a hidden transcript. */
function validateConversationContext(value: unknown): string | null {
  if (!record(value)) return "conversation must be an object";
  for (const key of Object.keys(value)) {
    if (!CONVERSATION_KEYS.has(key)) return `conversation.${key} is not supported; raw history is not accepted`;
  }
  if (value.taskId !== undefined) {
    if (typeof value.taskId !== "string" || !value.taskId.trim() || value.taskId.length > 128) return "conversation.taskId must be a bounded non-empty string";
  }
  if (value.relation !== undefined) {
    if (typeof value.relation !== "string" || !(SEMANTIC_RELATIONS as readonly string[]).includes(value.relation)) return "conversation.relation is not a known relation";
  }
  if (value.intents !== undefined) {
    if (!Array.isArray(value.intents) || value.intents.length > 8) return "conversation.intents must be an array of at most 8 intents";
    const seen = new Set<string>();
    for (const [index, intent] of value.intents.entries()) {
      if (typeof intent !== "string" || !(SEMANTIC_INTENTS as readonly string[]).includes(intent)) return `conversation.intents[${index}] is not a known intent`;
      if (seen.has(intent)) return `conversation.intents[${index}] is duplicated`;
      seen.add(intent);
    }
  }
  if (value.subject !== undefined) {
    if (typeof value.subject !== "string" || !value.subject.trim() || value.subject.length > CONVERSATION_MAX_SUBJECT_CHARS) return `conversation.subject must be a bounded non-empty string of at most ${CONVERSATION_MAX_SUBJECT_CHARS} characters`;
  }
  if (value.views !== undefined) {
    if (!Array.isArray(value.views) || value.views.length > CONVERSATION_MAX_VIEWS) return `conversation.views must be an array of at most ${CONVERSATION_MAX_VIEWS} views`;
    const seen = new Set<number>();
    for (const [index, view] of value.views.entries()) {
      if (!record(view)) return `conversation.views[${index}] must be an object`;
      for (const key of Object.keys(view)) {
        if (!CONVERSATION_VIEW_KEYS.has(key)) return `conversation.views[${index}].${key} is not supported; raw history is not accepted`;
      }
      if (typeof view.view !== "number" || !Number.isInteger(view.view) || view.view < 1 || view.view > PERSONAL_QUERY_MAX_VIEW) return `conversation.views[${index}].view must be an integer from 1 to ${PERSONAL_QUERY_MAX_VIEW}`;
      if (seen.has(view.view)) return `conversation.views[${index}].view is duplicated`;
      seen.add(view.view);
      if (typeof view.count !== "number" || !Number.isInteger(view.count) || view.count < 0 || view.count > CONVERSATION_MAX_COUNT) return `conversation.views[${index}].count must be an integer from 0 to ${CONVERSATION_MAX_COUNT}`;
      if (view.focus !== null && view.focus !== undefined) {
        if (typeof view.focus !== "number" || !Number.isInteger(view.focus) || view.focus < 1 || view.focus > PERSONAL_QUERY_MAX_ORDINAL) return `conversation.views[${index}].focus must be null or an integer from 1 to ${PERSONAL_QUERY_MAX_ORDINAL}`;
        if (view.focus > view.count) return `conversation.views[${index}].focus must not exceed its count`;
      }
      if (view.subject !== undefined) {
        if (typeof view.subject !== "string" || !view.subject.trim() || view.subject.length > CONVERSATION_MAX_SUBJECT_CHARS) return `conversation.views[${index}].subject must be a bounded non-empty string of at most ${CONVERSATION_MAX_SUBJECT_CHARS} characters`;
      }
    }
  }
  return null;
}

const CONVERSATION_TARGET_KEYS = new Set(["codes", "current", "previous", "delivered"]);

/**
 * The host's per-turn target contract is code-shaped, bounded and drawn only from the candidates
 * the same request offers. It is not a second candidate list and never carries a task id.
 */
function validateConversationTargets(value: unknown, offered: ReadonlySet<string>): string | null {
  if (!record(value)) return "conversationTargets must be an object";
  for (const key of Object.keys(value)) {
    if (!CONVERSATION_TARGET_KEYS.has(key)) return `conversationTargets.${key} is not a target field`;
  }
  if (!Array.isArray(value.codes) || value.codes.length > 40) return "conversationTargets.codes must be an array of at most 40 codes";
  const codes: string[] = [];
  for (const [index, code] of value.codes.entries()) {
    if (!validCandidateId(code)) return `conversationTargets.codes[${index}] is not a valid candidate id`;
    if (!offered.has(code)) return `conversationTargets.codes[${index}] is not an offered candidate`;
    if (codes.includes(code)) return `conversationTargets.codes[${index}] is duplicated`;
    codes.push(code);
  }
  for (const key of ["current", "previous"] as const) {
    const code = value[key];
    if (code === undefined) continue;
    if (code !== null && (typeof code !== "string" || !codes.includes(code))) {
      return `conversationTargets.${key} must be null or one of its codes`;
    }
  }
  if (value.delivered !== undefined) {
    if (!Array.isArray(value.delivered) || value.delivered.length > codes.length) {
      return "conversationTargets.delivered must be an array drawn from its codes";
    }
    const delivered = new Set<string>();
    for (const [index, code] of value.delivered.entries()) {
      if (typeof code !== "string" || !codes.includes(code)) return `conversationTargets.delivered[${index}] is not one of its codes`;
      if (delivered.has(code)) return `conversationTargets.delivered[${index}] is duplicated`;
      delivered.add(code);
    }
  }
  return null;
}

/** Input checks that do not depend on a provider or a model. */
export function validateSemanticRequest(request: SemanticRequest): string | null {
  if (!(SEMANTIC_OPERATIONS as readonly string[]).includes(request.operation)) return "operation is not a known semantic operation";
  if (!request.requestId || request.requestId.length > 128) return "requestId must be a bounded non-empty string";
  if (!request.authorization || typeof request.authorization !== "object") return "authorization is required";
  const auth = request.authorization;
  if (!auth.taskId || auth.taskId.length > 128) return "authorization.taskId must be a bounded non-empty string";
  if (auth.requestId !== null && (typeof auth.requestId !== "string" || auth.requestId.length > 128)) return "authorization.requestId must be null or a bounded string";
  if (!["full", "standard", "notify"].includes(auth.scope)) return "authorization.scope must be full, standard or notify";
  if (!Array.isArray(auth.kinds) || auth.kinds.length < 1 || auth.kinds.length > 16 || auth.kinds.some((kind) => typeof kind !== "string" || !kind || kind.length > 40)) return "authorization.kinds must contain 1 to 16 bounded strings";
  if (auth.allowedSourceIds !== undefined && (!Array.isArray(auth.allowedSourceIds) || auth.allowedSourceIds.length > 200 || auth.allowedSourceIds.some((id) => typeof id !== "string" || !id || id.length > 128))) return "authorization.allowedSourceIds must be a bounded string array";
  if (typeof request.text !== "string" || !request.text.trim() || request.text.length > 24_000) return "text must be a non-empty string of at most 24000 characters";
  if (request.language !== undefined && request.language !== null && (typeof request.language !== "string" || !LANGUAGE.test(request.language))) return "language must be null or a BCP-47-like tag";
  if (request.conversation !== undefined) {
    const problem = validateConversationContext(request.conversation);
    if (problem) return problem;
  }
  if (request.candidates !== undefined) {
    if (!Array.isArray(request.candidates) || request.candidates.length > 40) return "candidates must be an array of at most 40 items";
    const seen = new Set<string>();
    let chars = 0;
    for (const [index, candidate] of request.candidates.entries()) {
      if (!candidate || typeof candidate !== "object") return `candidates[${index}] must be an object`;
      if (!validCandidateId(candidate.id)) return `candidates[${index}].id is not a valid candidate id`;
      if (seen.has(candidate.id)) return `candidates[${index}].id is duplicated`;
      seen.add(candidate.id);
      if (candidate.title !== undefined && (typeof candidate.title !== "string" || candidate.title.length > 500)) return `candidates[${index}].title must be a bounded string`;
      if (candidate.text !== undefined && (typeof candidate.text !== "string" || candidate.text.length > 8000)) return `candidates[${index}].text must be a bounded string`;
      if (candidate.sourceId !== undefined && (typeof candidate.sourceId !== "string" || candidate.sourceId.length > 128)) return `candidates[${index}].sourceId must be a bounded string`;
      if (candidate.sourceId && auth.allowedSourceIds && !auth.allowedSourceIds.includes(candidate.sourceId)) return `candidates[${index}].sourceId is not authorized`;
      for (const key of ["requestTarget", "current", "previous", "delivered"] as const) {
        if (candidate[key] !== undefined && typeof candidate[key] !== "boolean") return `candidates[${index}].${key} must be a boolean`;
      }
      chars += (candidate.title?.length ?? 0) + (candidate.text?.length ?? 0);
      if (chars > 40_000) return "candidates exceed the 40000 character prompt budget";
    }
  }
  if (request.conversationTargets !== undefined) {
    if (request.operation !== "understand") return "conversationTargets is only valid for understand";
    const problem = validateConversationTargets(request.conversationTargets, new Set((request.candidates ?? []).map((candidate) => candidate.id)));
    if (problem) return problem;
  }
  if (request.labels !== undefined && (!Array.isArray(request.labels) || request.labels.length < 1 || request.labels.length > 40 || request.labels.some((label) => typeof label !== "string" || !label.trim() || label.length > 80))) return "labels must contain 1 to 40 bounded strings";
  if (request.fields !== undefined) {
    if (!Array.isArray(request.fields) || request.fields.length < 1 || request.fields.length > 32) return "fields must contain 1 to 32 items";
    const seen = new Set<string>();
    for (const [index, field] of request.fields.entries()) {
      if (!field || typeof field !== "object" || !field.name || field.name.length > 80) return `fields[${index}].name is not valid`;
      if (seen.has(field.name)) return `fields[${index}].name is duplicated`;
      seen.add(field.name);
      if (!["string", "number", "boolean", "string[]"].includes(field.type)) return `fields[${index}].type is not valid`;
    }
  }
  if (request.maxItems !== undefined && (!Number.isInteger(request.maxItems) || request.maxItems < 1 || request.maxItems > 40)) return "maxItems must be an integer from 1 to 40";
  if (request.timeoutMs !== undefined && (!Number.isFinite(request.timeoutMs) || request.timeoutMs < 1_000 || request.timeoutMs > 120_000)) return "timeoutMs must be from 1000 to 120000";
  if (request.operation === "classify" && !request.labels?.length) return "classify requires labels";
  if (request.operation === "extract" && !request.fields?.length) return "extract requires fields";
  if (["resolve", "similarity", "rank", "relevance", "sufficiency", "answer"].includes(request.operation) && !request.candidates?.length) return `${request.operation} requires candidates`;
  return null;
}

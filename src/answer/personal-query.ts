import type { AnswerLanguage, SnapshotItem } from "./types";

export type PersonalQueryOperation =
  | "list"
  | "count"
  | "search"
  | "history"
  | "detail"
  | "compare"
  | "reread"
  | "profile"
  | "opinion"
  | "recommend";

export type PersonalQueryFormat = "brief" | "normal" | "detailed" | "titles" | "table";

/** A discovery view over the selected records; it does not replace the query operation. */
export type PersonalQueryDiscovery = "timeline" | "connections" | "open-questions" | "recap" | "gaps";

/** One reference between positions in the selected previous view. */
export interface PersonalQueryRelationRef {
  /** One-based position of the source result in the selected previous view. */
  from: number;
  /** One-based position of the target result in the selected previous view. */
  to: number;
  /** The relation the person asked to check, in bounded words; absent means unspecified. */
  kind?: string;
}

/** An inclusive calendar window; a missing side is open. Dates are ISO YYYY-MM-DD. */
export interface PersonalQueryDateWindow {
  from?: string | null;
  to?: string | null;
}

export type PersonalQueryPreferenceScope = "answer" | "evidence" | "list" | "detail" | "recommendation";

/** A preference that applies only to the named part of the answer. */
export interface PersonalQueryAnswerPreference {
  scope: PersonalQueryPreferenceScope;
  text: string;
}

/**
 * A trusted host operation on something the person has already seen. The model may name the
 * operation and a position in a visible list; it never names a report row, snapshot, task or source
 * id. The host binds the request to authorized candidates and requires an explicit confirmation
 * before anything is written or started.
 */
export type PersonalQueryHostAction =
  | { kind: "collect" }
  | { kind: "select"; ordinal: number }
  | { kind: "expand" };

/**
 * Each clause is a concept with equivalent terms; exclusions always take precedence. Optional
 * fields added after the first provider contract are absent from older output and stay absent; a
 * missing optional field is not a guessed filter.
 */
export interface PersonalQuery {
  operation: PersonalQueryOperation;
  /** A sparse plan with no previous-view reference is `all`; a named view, position or action implies `previous`. */
  scope: "all" | "previous";
  /** An omitted value is read as `all`: every named concept must still be kept, never ORed into a wider search. */
  combine: "any" | "all";
  /** An omitted value means no concept terms; a provider never invents a topic to fill it. */
  include: string[][];
  /** Hard exclusions; this field stays required so an omitted negation is never guessed away. */
  exclude: string[][];
  /** An omitted value means no activity filter was stated. */
  activity: "any" | "saved" | "read" | "discussed";
  /** An omitted value means no material-type filter was stated. */
  kind: "any" | "paper" | "original" | "review" | "tutorial";
  /** One-based position in the authorized previous answer; omitted means no position. */
  ordinal: number | null;
  /**
   * One-based index of a still-authorized recent result list, where 1 is the newest. Only valid
   * with scope=previous; the host resolves it against the current channel and authorization.
   */
  view?: number;
  /** Requested presentation; absence means the host's normal format. */
  format?: PersonalQueryFormat;
  /** Bounded, model-authored aspects the person asked about; never used as topic matches. */
  fields?: string[];
  /** One-based positions to leave out of the selected previous list. Only valid with scope=previous. */
  excludeOrdinals?: number[];
  /** The person is correcting an earlier interpretation or selection, not a source's content. */
  correction?: boolean;
  /**
   * Optional soft clues in priority order. Each group is one signal, and a miss never removes an
   * item; this is deliberately separate from include/exclude, which are hard filters.
   */
  clues?: string[][];
  /** Uncertain readings of the request; never presented as a recorded fact. */
  assumptions?: string[];
  /**
   * Links between results in the selected previous view. Positions are revalidated by the host;
   * an absent kind means the person asked about a relation without naming it.
   */
  relationRefs?: PersonalQueryRelationRef[];
  /** What the person wants this answer to settle, in bounded words. */
  goal?: string;
  /** Evidence that would settle the goal; the host checks it against authorized records. */
  evidenceNeeds?: string[];
  recordSource?: 'own-messages' | 'mixed';
  /** An explicit inclusive date window; never inferred from the question or the record. */
  dateWindow?: PersonalQueryDateWindow;
  /** Preferences scoped to one part of the answer, not a rewrite of format or fields. */
  answerPreferences?: PersonalQueryAnswerPreference[];
  /** Requested discovery view; operation keeps its own meaning. */
  discovery?: PersonalQueryDiscovery;
  /**
   * An action on a visible result: collect a previous report's links, select one displayed item, or
   * expand a displayed list. Absence means no host action was requested. `select` carries a one-based
   * position and requires scope=previous; collect and expand never name an id or position. A detail
   * query is read-only, so an action attached to it is discarded rather than turned into work.
   */
  hostAction?: PersonalQueryHostAction;
}

/**
 * Neutral values for a required field a sparse provider omitted. They are the absence of a filter,
 * not a substitute for one: no term, exclusion, position or explicit filter is invented. The
 * validator applies them only when the key is absent; an invalid explicit value still fails.
 */
export const PERSONAL_QUERY_NEUTRAL_DEFAULTS: Pick<PersonalQuery, "combine" | "include" | "activity" | "kind" | "ordinal"> = {
  combine: "all",
  include: [],
  activity: "any",
  kind: "any",
  ordinal: null,
};

export interface PersonalDisplay {
  query: PersonalQuery;
  language: AnswerLanguage;
  /** Already filtered and authorized, in final display order. */
  items: SnapshotItem[];
  total: number;
  /** Empty authorized library, not merely a filter with zero matches. */
  emptyLibrary: boolean;
  partial: boolean;
}
